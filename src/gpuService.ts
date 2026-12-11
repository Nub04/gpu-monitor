import vscode = require('vscode');
import cp = require('child_process');
import crypto = require('crypto');
import fs = require('fs');
import path = require('path');
import readline = require('readline');
import { performance } from 'perf_hooks';
import { NvidiaSource, mergeNvidia, rowToAdapter } from './nvidia';
import { WslResolver, WslProcess, DxgScanner, linuxStart, readProcLabel, UNSAFE_CHARS } from './wsl';
import { HELPER_SHA256 } from './helperHashes';
import { bundledHelper } from './helper';

/** The busiest process on one adapter, as the collector reports it. */
export interface TopProcess {
  pid: number;
  name: string;
  title?: string | null;
  util: number;
}

export interface Adapter {
  id: number;
  /** The adapter's LUID as the helper prints it ("0x1a2b"); not set by other collectors. */
  luid?: string;
  name: string;
  vendor: 'nvidia' | 'amd' | 'intel' | 'other' | string;
  integrated: boolean;
  /** Load of the busiest engine, as Task Manager shows it. */
  util: number | null;
  engines: Record<string, number>;
  memUsedMB: number | null;
  memTotalMB: number | null;
  memSharedMB: number | null;
  /** DXGI shared-system-memory budget; the meaningful capacity for an iGPU. */
  memSharedTotalMB?: number | null;
  /** Device power state from Windows: 'D0' (awake) to 'D3'. */
  power?: string | null;
  /** Why NVIDIA sensors are not shown: the GPU is asleep, or idle with sensors paused. */
  sensors?: 'asleep' | 'resting';
  /**
   * From the PowerShell collector without DXGI: counter data came in, but none could be
   * tied to this GPU for certain, so its load is not available.
   */
  unmatched?: boolean;
  top?: TopProcess | null;
  // nvidia-smi extras
  nvidia?: boolean;
  nvmlUtil?: number | null;
  memUtil?: number | null;
  tempC?: number | null;
  powerW?: number | null;
  powerLimitW?: number | null;
  coreClockMHz?: number | null;
  maxCoreClockMHz?: number | null;
  memClockMHz?: number | null;
  fanPct?: number | null;
  pstate?: string | null;
  limits?: string[] | null;
  encUtil?: number | null;
  decUtil?: number | null;
  pcie?: string | null;
  driver?: string | null;
}

export interface ProcessRow {
  pid: number;
  name: string;
  /** Description from the executable, such as "Desktop Window Manager". */
  title?: string | null;
  /** What the process is doing: hosted services, Chromium role or script name. */
  detail?: string | null;
  path?: string | null;
  util: number | null;
  memMB: number | null;
  sharedMB?: number | null;
  gpu?: number | null;
  engine?: string | null;
  /** Process creation time (FILETIME), used to refuse a reused PID when ending it. */
  start?: string | number | null;
  /** Linux processes behind vmwp, filled in by the WSL lookup. */
  children?: (WslProcess & { distro: string; start?: string | number | null })[];
  distro?: string;
}

export interface Snapshot {
  ts: number;
  platform: string;
  adapters: Adapter[];
  processes: ProcessRow[];
  /** Whether per-process counters were part of this sample. */
  procDetail?: boolean;
  /** true on battery, false on AC, null when unknown. */
  onBattery?: boolean | null;
  /** 'dxgi' for the first, counter-less snapshot of the helper. */
  source?: string;
  sampleMs?: number;
  collector?: string;
  /**
   * true when the helper runs but Windows' GPU performance counters could not be read:
   * no load, per-process figures or memory use, only the GPU list and power states.
   */
  noCounters?: boolean;
  /**
   * From the PowerShell collector: why DXGI could not be read. Its adapters then come
   * from Win32_VideoController, and only those tied for certain to the counters' LUIDs
   * have a load and memory use. The extension logs it once and drops it.
   */
  dxgiNote?: string | null;
}

export type Mode = 'normal' | 'slow' | 'paused';

/**
 * How a collector process ended: it could not be started, it exited, or it was ended
 * because it sent no snapshot within its limit (ms), or no second snapshot, the first
 * with counter data, within its limit for that (stalled).
 */
interface End {
  why: 'refused' | 'exited' | 'silent' | 'stalled';
  code?: number | string | null;
  ms?: number;
}

/**
 * How late a limit may fire before it is taken as a sign that the computer was asleep, or
 * the event loop blocked. Such a limit is waited for once more before it ends the
 * collector, since a line the collector wrote meanwhile may not have been read yet.
 */
const LIMIT_LATE_MS = 5000;

/**
 * Text from other programs (process descriptions, GPU names, error output) on one line:
 * control characters and Unicode line breaks become a space, so the text cannot start
 * what looks like a new log line.
 */
export function oneLine(s: unknown): string {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
}

/**
 * The codes Node reports when Windows will not start a program, as libuv maps the
 * Windows errors: UNKNOWN for any error libuv has no name for, among them error 4551,
 * "An Application Control policy has blocked this file" (seen with Smart App Control in
 * Windows Sandbox); EPERM for access denied or a privilege not held, which an application
 * control policy, an antivirus program or the file's permissions can cause; EACCES for
 * elevation required or a file that cannot be accessed. Only UNKNOWN has been seen for a
 * blocked helper.
 */
const REFUSED = new Set(['UNKNOWN', 'EPERM', 'EACCES']);

/**
 * The adapters of a helper snapshot to list: the ones the PowerShell collector lists for
 * the same adapter set (Get-Snapshot in media/gpu-collector.ps1), in the same order.
 *
 * DXGI also lists copies of a GPU under its name, such as the display-only and Remote
 * Display adapters in Windows Sandbox. The GPU counters never name a copy. An adapter is
 * listed when its name is listed once, or when the counters name it (the helper gives it
 * a load then; it gives null for an adapter the counters did not name). Of several with
 * one name that the counters do not name, the one listed last time is listed again if it
 * is still there (last: name to LUID), else the first. So a GPU that drops out of the
 * counters for a sample keeps its id when a copy of it comes first. The helper itself
 * hides a copy once the counters name a same-named adapter, but not in its first
 * snapshot nor when the counters name no GPU at all, as in Windows Sandbox.
 *
 * The adapters keep the helper's ids. Their load is left as it is: see unreadToZero().
 */
export function listLikePowerShell(adapters: Adapter[], last?: ReadonlyMap<string, string>): Adapter[] {
  const live = (a: Adapter) => a.util !== null && a.util !== undefined;
  const count = new Map<string, number>();
  for (const a of adapters) {
    count.set(a.name, (count.get(a.name) ?? 0) + 1);
  }
  const keep = new Set<Adapter>();
  const names = new Set<string>();
  for (const a of adapters) {
    if (count.get(a.name) === 1 || live(a)) {
      keep.add(a);
      names.add(a.name);
    }
  }
  for (const a of adapters) {
    if (!names.has(a.name)) {
      const again = adapters.find(x => x.name === a.name && last?.get(a.name) === adapterKey(x));
      keep.add(again ?? a);
      names.add(a.name);
    }
  }
  return adapters.filter(a => keep.has(a));
}

/** What tells one of several same-named adapters apart: its LUID, or its id. */
function adapterKey(a: Adapter): string {
  return typeof a.luid === 'string' ? a.luid : `id ${a.id}`;
}

/**
 * In a snapshot with counter data, a listed adapter that neither the counters nor
 * nvidia-smi gave a load gets 0%, as the PowerShell collector gives it: it reads no engine
 * for it, starts from 0 and takes nvidia-smi's load when that is higher. Called after the
 * nvidia-smi readings are merged.
 */
export function unreadToZero(adapters: Adapter[]): void {
  for (const a of adapters) {
    if (a.util === null || a.util === undefined) {
      a.util = 0;
    }
  }
}

/** The files the on-machine build compiles, from media/. */
const BUILD_SOURCES = ['gpumon.cs', 'gpumon.csproj'];

/**
 * The only environment variables the on-machine build takes from the extension's own,
 * in capitals since Windows compares them without case. ProgramFiles,
 * ProgramFiles(x86) and the like are let through by their prefix. OS is not on the
 * list: buildEnv() sets it to Windows_NT itself.
 */
const BUILD_ENV = new Set(['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PATH',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']);

interface Conf {
  interval: number;
  slowInterval: number;
  rows: number;
  eco: boolean;
  aot: boolean;
  allowSleep: boolean;
}

// The start time of a Linux process, in src/wsl.ts so that the /proc scan there shares it.
export { linuxStart };

/**
 * Collects GPU snapshots.
 *
 * Windows: a helper program (gpumon.exe, from media/gpumon.cs) reads the GPU performance
 * counters through PDH and is steered over stdin, so interval and process-detail
 * changes never restart it. The collector is, in this order:
 *  1. the bundled helper, bin/<rid>/gpumon.exe, when its SHA-256 matches the one pinned
 *     in helperHashes.ts (checked right before every start);
 *  2. a helper built once per version with the installed .NET SDK (Native AOT where
 *     possible), when the bundled one is missing, refused, blocked or exits at once;
 *  3. the PowerShell collector, when no helper can be built or run.
 * NVIDIA extras come from nvidia-smi.
 *
 * Linux/macOS: nvidia-smi, amdgpu sysfs and ioreg, polled.
 */
export class GpuService implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Snapshot>();
  readonly onSnapshot = this.emitter.event;
  private channel: vscode.OutputChannel | undefined;
  private readonly nv: NvidiaSource;
  private readonly wsl: WslResolver;
  private child: cp.ChildProcess | undefined;
  private backend: 'native' | 'legacy' | 'poll' = process.platform === 'win32' ? 'native' : 'poll';
  private epoch = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  /** The polling loop's wait for its first nvidia-smi reading. stop() clears it. */
  private firstReadingTimer: ReturnType<typeof setTimeout> | undefined;
  /** Failures in a row, for the restart delay. */
  private failures = 0;
  /**
   * Ends in a row before a counter reading, for the switch from the helper built on this
   * machine to the PowerShell collector. An exit after the helper worked is not one.
   */
  private earlyEnds = 0;
  private disposed = false;
  private wantProcesses = false;
  private last: Snapshot | undefined;
  private macNames: string[] = [];
  private _mode: Mode = 'normal';
  private _onBattery: boolean | undefined;
  conf!: Conf;
  private building: Promise<string> | undefined;
  /** Which helper is running or starting: the bundled one, or the one built on this machine. */
  private helper: 'bundled' | 'built' | undefined;
  /** How the helper built on this machine was built, for Show Log. */
  private builtKind: string | undefined;
  /** Why the bundled helper is not in use, for Show Log. */
  private bundledSkip: string | undefined;
  /**
   * Set when the bundled helper could not be started (blocked by Smart App Control or
   * AppLocker, say), or ended before its first counter reading: it exited, or it sent
   * nothing within its limit. It is then not tried again until the collector is
   * restarted by hand, so a helper that does not work cannot cause a restart loop.
   */
  private bundledFailed: string | undefined;
  /**
   * Set when Windows refused to start the bundled helper, until another collector has
   * started: then the log says why Windows does that and which collector runs instead.
   */
  private refusedCode: string | undefined;
  /** Whether that has been said in this session. restart() leaves it set, so it is said once. */
  private refusalExplained = false;
  /** The DXGI reason last logged (Snapshot.dxgiNote), so each is said once. */
  private dxgiNoted: string | undefined;
  /**
   * Set when the helper kept sending snapshots without counter data past its second
   * limit: Windows' GPU performance counters could not be read. The helper keeps running
   * and every snapshot says so (Snapshot.noCounters), until a counter reading arrives
   * or the collector is restarted by hand.
   */
  private noCounters = false;
  /** The pinned SHA-256 of each bundled helper. A field, so that tests can pin their own. */
  private hashes: Readonly<Record<string, string>> = HELPER_SHA256;
  /**
   * How long a collector may take to send its first snapshot before it is ended and
   * counted as a failed start. Both helpers send it within about a second. The
   * PowerShell collector took 1.5 to 3.7 s in the readme's measurements and gets more
   * room: before its first snapshot it starts Windows PowerShell, reads DXGI and runs
   * nvidia-smi.
   */
  private firstSnapshotMs = { helper: 30000, powershell: 120000 };
  /**
   * How much longer than its first-snapshot limit a helper may take to send its second
   * snapshot, the first with counter data: two sampling intervals, and at least this
   * long. Both helpers send it about a second after the first. A helper that sends its
   * first snapshot and then nothing is ended and counted as a failed start, as a silent
   * one is. The PowerShell collector has no such limit, since its counter query can
   * take minutes to open.
   */
  private counterReadingMs = 30000;
  /**
   * The clock the limits are measured with. It is monotonic, so a change of the system
   * time does not move them. A field, so that tests can move it.
   */
  private clock = (): number => performance.now();
  /** Whether old builds have been removed in this window, which is done once. */
  private tidied = false;
  private polling = false;
  private pollAgain = false;
  private readonly kills = new Map<number, (err?: string) => void>();
  /** Told 'building' while the collector is being compiled, which can take a minute the first time. */
  onState?: (state: 'building') => void;
  /** A visible dashboard keeps the full rate even when the window is in the background. */
  private watched = false;
  // NVIDIA sensor state: 'on', or 'resting' while nvidia-smi is held back so the GPU can sleep.
  private nvState: 'on' | 'resting' = 'on';
  private nvIdleSince = 0;
  private nvRestAt = 0;
  private nvRestEnded = 0;
  private nvAwakeSince = 0;
  private nvAsleepSince = 0;
  private nvUnknownSince = 0;
  private nvStartedAt = 0;
  private nvPower: string | undefined;
  private nvPowerLogged = 0;
  private nvLastAt = 0;
  private nvTallyFrom = 0;
  private nvRunningBefore = false;
  private nvTally = { awake: 0, asleep: 0, unknown: 0, sensors: 0 };
  private readonly nvWakers = new Map<string, number>();
  private applied = 0;
  /** Of each GPU name, the helper's adapter listed in the last snapshot (its LUID). */
  private readonly listedLast = new Map<string, string>();
  // Linux: the process list (nvidia-smi's compute processes, and inside WSL the
  // processes holding /dev/dxg), and when it was read.
  private procs: ProcessRow[] = [];
  private procsAt = 0;
  /** Inside WSL: the processes holding /dev/dxg, read from /proc. */
  private readonly dxg = new DxgScanner();
  /**
   * The /dev/dxg rows of the table and when they were read. They are read at every
   * second refresh of the list (at most every 10 s; every 12 s with a sample every 2 s),
   * so a program shows up within two, and the
   * refresh in between keeps these. Let go with the rest of the list.
   */
  private dxgRows: ProcessRow[] = [];
  private dxgAt = 0;
  constructor(private readonly context: vscode.ExtensionContext) {
    const log = (m: string) => this.log(m);
    this.nv = new NvidiaSource(log);
    this.nv.onSpawn = (pid) => this.send(`guard ${pid}`);
    this.wsl = new WslResolver(log);
    this.readConfig();
  }
  get lastSnapshot(): Snapshot | undefined { return this.last; }
  get mode(): Mode { return this._mode; }
  get onBattery(): boolean | undefined { return this._onBattery; }
  /** Settings are read once and again when they change, not on every sample. */
  readConfig(): void {
    const c = vscode.workspace.getConfiguration('gpuMonitor');
    const n = (key: string, def: number, lo: number, hi: number) => {
      const v = Number(c.get(key, def));
      return Math.max(lo, Math.min(hi, isFinite(v) ? v : def));
    };
    this.conf = {
      interval: n('pollIntervalMs', 2000, 500, 600000),
      slowInterval: n('unfocusedPollIntervalMs', 30000, 500, 600000),
      rows: n('processes.maxRows', 30, 5, 200),
      eco: c.get<boolean>('collector.efficiencyMode', true) !== false,
      aot: c.get<boolean>('collector.nativeAot', true) !== false,
      allowSleep: c.get<boolean>('nvidia.allowSleep', true) !== false
    };
    const lookup = c.get<string>('wsl.processLookup', 'user');
    this.wsl.lookup = lookup === 'off' || lookup === 'root' ? lookup : 'user';
    if (this.dxg.lookup !== this.wsl.lookup) {
      // A scan under the old setting is dropped, and the list is read again at the next
      // sample, so turning the lookup off clears the rows at once.
      this.dxg.lookup = this.wsl.lookup;
      this.dxg.abort();
      this.dxgRows = [];
      this.dxgAt = 0;
      this.procsAt = 0;
    }
  }
  get normalIntervalMs(): number { return this.conf.interval; }
  get slow(): boolean { return this._mode === 'slow' && !this.watched; }
  get intervalMs(): number { return this.slow ? Math.max(this.conf.interval, this.conf.slowInterval) : this.conf.interval; }
  get rows(): number { return this.conf.rows; }
  setWatched(on: boolean): void {
    if (this.watched !== on) {
      this.watched = on;
      if (this._mode === 'slow') {
        this.applyRates();
      }
    }
  }
  private log(message: string): void {
    this.channel ??= vscode.window.createOutputChannel('GPU Monitor');
    this.channel.appendLine(`[${new Date().toISOString()}] ${oneLine(message)}`);
  }
  showLog(): void {
    const skipped = this.backend !== 'poll' && this.bundledSkip ? `; bundled helper not used: ${this.bundledSkip}` : '';
    this.log(`collector: ${this.collectorName()}${skipped}; mode ${this._mode}, interval ${this.intervalMs} ms, process detail ${this.wantProcesses}`);
    this.channel?.show(true);
  }
  /** The collector in use, as Show Log names it. */
  private collectorName(): string {
    if (this.backend === 'poll') {
      return `polling (${process.platform})`;
    }
    if (this.backend === 'legacy') {
      return 'PowerShell collector';
    }
    if (this.helper === 'bundled') {
      return `bundled helper (bin/${this.rid()}/gpumon.exe, SHA-256 checked before each start)`;
    }
    if (this.helper === 'built') {
      return `helper built on this machine${this.builtKind ? ` (${this.builtKind})` : ''}`;
    }
    return 'helper, not started yet';
  }
  // ---------------------------------------------------------------- control
  start(): void {
    if (this.disposed || this._mode === 'paused') {
      return;
    }
    this.stop();
    const epoch = ++this.epoch;
    this.applied = this.intervalMs;
    if (process.platform === 'win32') {
      this.startWindows(epoch).catch(e => this.log(`collector start failed: ${e?.message ?? e}`));
    }
    else {
      this.startPoll();
    }
  }
  restart(): void {
    this.failures = 0;
    this.earlyEnds = 0;
    // A restart by hand tries the bundled helper again, which may have been unblocked.
    this.bundledFailed = undefined;
    this.refusedCode = undefined;
    this.noCounters = false;
    if (process.platform === 'win32' && this.backend === 'legacy') {
      this.backend = 'native';
    }
    this.start();
  }
  stop(): void {
    this.epoch++;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    for (const k of this.kills.values()) {
      k('the collector stopped');
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.firstReadingTimer) {
      clearTimeout(this.firstReadingTimer);
      this.firstReadingTimer = undefined;
    }
    if (this.child) {
      const c = this.child;
      this.child = undefined;
      try { c.kill(); } catch { /* gone */ }
    }
    this.nv.stop();
    this.dxg.abort();
  }
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.emitter.dispose();
    this.channel?.dispose();
  }
  /** 'normal' (focused), 'slow' (background) or 'paused' (no collector at all). */
  setMode(mode: Mode): void {
    if (this.disposed || mode === this._mode) {
      return;
    }
    const previous = this._mode;
    this._mode = mode;
    const label = (m: Mode) => m === 'normal' ? 'focused' : m === 'slow' ? 'background' : 'paused';
    this.log(`window ${label(previous)} -> ${label(mode)}${mode === 'slow' ? (this.watched ? ', dashboard visible so the rate stays' : `, sampling every ${this.intervalMs} ms`) : ''}`);
    if (mode === 'paused') {
      this.stop();
    }
    else if (previous === 'paused' || !this.child && !this.pollTimer) {
      this.failures = 0;
      // Only a stay in pause starts the count toward PowerShell again. A focus change
      // during the restart delay keeps it, so a helper that keeps dying is still replaced.
      if (previous === 'paused') {
        this.earlyEnds = 0;
      }
      this.start();
    }
    else {
      this.applyRates();
    }
  }
  /**
   * Per-process detail is the most expensive part of a sample and only the dashboard
   * shows it, so it is collected while the dashboard is visible, not while it sits in
   * a background tab. The PowerShell collector has to be restarted for every change,
   * which is slow, so for it the dashboard only has to be open.
   */
  setProcessDetail(open: boolean, visible = open): void {
    const enabled = this.backend === 'legacy' ? open : open && visible;
    if (this.wantProcesses === enabled) {
      return;
    }
    this.wantProcesses = enabled;
    this.procsAt = 0;
    if (!enabled) {
      // The Linux rows are shown only on the dashboard and read again when it is shown.
      // A /proc scan still running stops at its next slice.
      this.procs = [];
      this.dxgRows = [];
      this.dxgAt = 0;
      this.dxg.abort();
    }
    if (this.backend === 'native') {
      this.send(`processes ${enabled ? 1 : 0}`);
    }
    else if (this.backend === 'poll' && enabled && this.pollTimer) {
      // A dashboard shown again would otherwise say "Collecting process data" until the
      // next sample, a whole interval later.
      this.pollOnce(this.epoch).catch(() => { });
    }
    else if (this.backend === 'legacy') {
      this.start();
    }
  }
  /** Re-read interval and row settings and pass them on without a restart. */
  applyRates(): void {
    if (this._mode === 'paused') {
      return;
    }
    if (this.backend === 'native') {
      this.send(`interval ${this.intervalMs}`);
      this.send(`rows ${this.rows}`);
      if (this.nv.isRunning) {
        this.nv.start(this.intervalMs, !this.slow);
      }
    }
    else if ((this.backend === 'legacy' || this.pollTimer) && this.applied !== this.intervalMs) {
      // These collectors take their interval at start, and restarting the PowerShell
      // one is slow, so it only happens when the interval really changed.
      this.start();
    }
    else if (this.pollTimer && this.nv.isRunning) {
      // Same interval in the background (throttling turned off): only switch nvidia-smi
      // between loop mode and one-shot calls.
      this.nv.start(this.intervalMs, !this.slow);
    }
  }
  private send(line: string): void {
    const c = this.child;
    if (c?.stdin?.writable) {
      c.stdin.write(line + '\n');
    }
  }
  killWsl(distro: string, pid: number, start: unknown): Promise<void> {
    return this.wsl.kill(distro, pid, start);
  }
  /**
   * End a process. The helper (gpumon.exe) does it by handle after checking the process
   * creation time from the snapshot, so a PID that has been reused since is refused. On
   * Linux the start time from /proc is compared the same way. The PowerShell fallback
   * has no creation time to compare, so it ends nothing.
   *
   * While the helper is not running (paused, or between restarts) nothing
   * can do that check, so nothing is ended.
   */
  kill(pid: number, start: unknown): Promise<void> {
    if (this.backend === 'poll') {
      if (process.platform !== 'linux' || start === undefined || start === null || linuxStart(pid) !== String(start)) {
        return Promise.reject(new Error('it is no longer running'));
      }
      process.kill(pid);
      return Promise.resolve();
    }
    if (this.backend === 'legacy') {
      return Promise.reject(new Error('the PowerShell collector cannot check that the PID still belongs to the listed process, so it ends nothing'));
    }
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('the collector is not running, so the process cannot be checked'));
    }
    if (!/^\d{1,20}$/.test(String(start ?? ''))) {
      return Promise.reject(new Error('this process cannot be ended from here'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => done('no answer from the collector'), 4000);
      const done = (err?: string) => {
        clearTimeout(timer);
        this.kills.delete(pid);
        if (err) {
          reject(new Error(err));
        }
        else {
          resolve();
        }
      };
      this.kills.get(pid)?.('superseded');
      this.kills.set(pid, done);
      this.send(`kill ${pid} ${start}`);
    });
  }
  // ---------------------------------------------------------------- Windows
  /**
   * Start the Windows collector: the bundled helper if it passes its check, else the
   * helper built on this machine, else the PowerShell collector. The bundled helper is
   * checked here, right before each start, restarts included; a result is never kept.
   */
  private async startWindows(epoch: number): Promise<void> {
    if (this.backend === 'native') {
      if (!this.bundledFailed) {
        const found = await bundledHelper(this.context.asAbsolutePath('bin'), this.rid(), this.hashes);
        if (epoch !== this.epoch) {
          return;
        }
        if (found.exe) {
          this.bundledSkip = undefined;
          this.helper = 'bundled';
          this.spawnNative(found.exe, epoch, 'bundled helper');
          return;
        }
        if (found.reason !== this.bundledSkip) {
          this.log(`bundled helper not used: ${found.reason}`);
        }
        this.bundledSkip = found.reason;
      }
      let exe: string | undefined;
      try {
        exe = await this.ensureCollector();
      }
      catch (e: any) {
        this.log(`helper could not be built on this machine (${e?.message ?? e}); using the PowerShell collector`);
        this.backend = 'legacy';
      }
      if (epoch !== this.epoch) {
        return;
      }
      if (exe) {
        this.helper = 'built';
        this.spawnNative(exe, epoch, 'helper built on this machine');
        return;
      }
    }
    this.helper = undefined;
    this.spawnLegacy(epoch);
  }
  /** dotnet.exe of the machine-wide .NET SDK, by absolute path, or nothing. */
  private dotnetPath(): string | null {
    for (const pf of [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']) {
      const p = pf && path.join(pf, 'dotnet', 'dotnet.exe');
      if (p && fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), 'sdk'))) {
        return p;
      }
    }
    return null;
  }
  private rid(): string { return process.arch === 'arm64' ? 'win-arm64' : 'win-x64'; }
  private exeName(): string { return 'gpumon.exe'; }
  /** One build per window at a time, shared by overlapping starts. */
  private ensureCollector(): Promise<string> {
    this.building ??= this.buildCollector().finally(() => { this.building = undefined; });
    return this.building;
  }
  private async sha(file: string): Promise<string> {
    return crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex');
  }
  /** Name and hash of every file in a folder, or nothing if it holds a subfolder. */
  private async manifest(folder: string): Promise<Record<string, string> | undefined> {
    const files: Record<string, string> = {};
    for (const e of await fs.promises.readdir(folder, { withFileTypes: true })) {
      if (!e.isFile()) {
        return undefined;
      }
      files[e.name] = await this.sha(path.join(folder, e.name));
    }
    return files;
  }
  /**
   * Build media/gpumon.cs with the installed .NET SDK, once per collector source and
   * SDK version, into a folder of its own in global storage.
   *
   * The folder is checked against a recorded manifest before every start: every file
   * must have the recorded hash and there must be no other file in it, so a library or
   * config file dropped next to the program makes the folder invalid and it is rebuilt.
   * That catches corruption, stale builds and stray files. It is not a defence against
   * another program running as the same user, which can rewrite this folder, the
   * manifest and the extension itself.
   */
  private async buildCollector(): Promise<string> {
    const dotnet = this.dotnetPath();
    if (!dotnet) {
      throw new Error('the .NET SDK was not found');
    }
    const media = this.context.asAbsolutePath('media');
    const tag = await this.buildTag(dotnet);
    const dir = this.context.globalStorageUri.fsPath;
    await fs.promises.mkdir(dir, { recursive: true });
    const home = path.join(dir, `collector-${tag}`);
    const exe = path.join(home, this.exeName());
    const stateKey = `gpumon.${tag}`;
    const valid = async () => {
      const expected = this.context.globalState.get<Record<string, string>>(stateKey);
      if (!expected || typeof expected !== 'object' || !fs.existsSync(exe)) {
        return false;
      }
      const actual = await this.manifest(home).catch(() => undefined);
      return !!actual && JSON.stringify(Object.entries(actual).sort()) === JSON.stringify(Object.entries(expected).sort());
    };
    // The build kept from before: a Native AOT build is the program alone, a .NET build
    // has gpumon.dll next to it.
    const reuse = () => {
      this.builtKind = 'gpumon.dll' in (this.context.globalState.get<Record<string, string>>(stateKey) ?? {}) ? '.NET' : 'Native AOT';
      return exe;
    };
    await this.tidy(dir, path.basename(home));
    if (await valid()) {
      return reuse();
    }
    // Several windows start together and would all build at once. The first one to
    // create the lock folder builds; the others wait for its result.
    const lock = path.join(dir, 'build.lock');
    let locked = false;
    this.onState?.('building');
    for (let i = 0; i < 1500 && !locked; i++) {
      try {
        await fs.promises.mkdir(lock);
        locked = true;
      }
      catch {
        const age = Date.now() - (await fs.promises.stat(lock).then(st => st.mtimeMs, () => 0));
        if (age > 720000) {
          await fs.promises.rmdir(lock).catch(() => { });
          continue;
        }
        await new Promise(r => setTimeout(r, 500));
        if (await valid()) {
          return reuse();
        }
      }
    }
    const work = path.join(dir, `work-${process.pid}-${Date.now()}`);
    try {
      if (await valid()) {
        return reuse();
      }
      const started = Date.now();
      await fs.promises.mkdir(work);
      for (const f of BUILD_SOURCES) {
        await fs.promises.copyFile(path.join(media, f), path.join(work, f));
      }
      // MSBuild and the SDK resolver look for these files from the project folder upward
      // and use the first one found, so files of our own here end that search inside the
      // build folder. NuGet is different: it merges every NuGet.config from here up to
      // the drive root with the user's and the machine-wide ones. The NuGet.config
      // written below clears the package sources and fallback folders and sets the
      // packages folder; other settings from those files still apply. MSBuild also still
      // imports the per-user ImportBefore and ImportAfter folders.
      await fs.promises.writeFile(path.join(work, 'Directory.Build.props'), '<Project />\n');
      await fs.promises.writeFile(path.join(work, 'Directory.Build.targets'), '<Project />\n');
      await fs.promises.writeFile(path.join(work, 'Directory.Packages.props'), '<Project />\n');
      await fs.promises.writeFile(path.join(work, 'Directory.Build.rsp'), '');
      await fs.promises.writeFile(path.join(work, 'global.json'), '{}\n');
      const out = path.join(work, 'out');
      const packages = path.join(work, 'packages');
      // No MSBuild node or compiler server is left running for later builds to reuse.
      const publish = (extra: string[]) => new Promise<string | undefined>(resolve => {
        cp.execFile(dotnet, ['publish', 'gpumon.csproj', '-c', 'Release', '-r', this.rid(), '-o', out, '--nologo', '-v', 'q',
          '-nodeReuse:false', '-p:UseSharedCompilation=false', ...extra],
        { timeout: 900000, windowsHide: true, cwd: work, env: this.buildEnv(work), maxBuffer: 8 << 20 },
        (e, stdout, stderr) => resolve(e ? `${stdout}\n${stderr}\n${e.message}`.trim().slice(-1200) : undefined));
      });
      let kind: string | undefined;
      let failure: string | undefined;
      if (this.conf.aot) {
        // Native AOT needs Microsoft's ILCompiler package, which the SDK fetches from
        // nuget.org the first time, and the C++ build tools for linking.
        await fs.promises.writeFile(path.join(work, 'NuGet.config'), this.nugetConfig(true, packages));
        failure = await publish(['-p:PublishAot=true']);
        if (!failure && fs.existsSync(path.join(out, this.exeName()))) {
          kind = 'Native AOT';
        }
        else {
          this.log(`Native AOT build failed, building a normal .NET program instead: ${failure ?? 'no output'}`);
          for (const d of ['out', 'obj', 'bin']) {
            await fs.promises.rm(path.join(work, d), { force: true, recursive: true }).catch(() => { });
          }
        }
      }
      if (!kind) {
        // Needs nothing beyond the SDK itself, so it is built with no package source.
        await fs.promises.writeFile(path.join(work, 'NuGet.config'), this.nugetConfig(false, packages));
        failure = await publish(['-p:PublishAot=false', '--self-contained', 'false']);
        if (failure || !fs.existsSync(path.join(out, this.exeName()))) {
          throw new Error(`the collector could not be built: ${failure ?? 'no output'}`);
        }
        kind = '.NET';
      }
      for (const e of await fs.promises.readdir(out, { withFileTypes: true })) {
        if (!e.isFile() || /\.(pdb|dbg|xml)$/i.test(e.name)) {
          await fs.promises.rm(path.join(out, e.name), { force: true, recursive: true });
        }
      }
      const files = await this.manifest(out);
      await fs.promises.rm(home, { force: true, recursive: true });
      await fs.promises.rename(out, home);
      await this.context.globalState.update(stateKey, files);
      // Manifests recorded for earlier builds are no longer needed.
      for (const k of this.context.globalState.keys?.() ?? []) {
        if (k.startsWith('gpumon.') && k !== stateKey) {
          await this.context.globalState.update(k, undefined);
        }
      }
      this.log(`collector built as ${kind} in ${Math.round((Date.now() - started) / 1000)} s`);
      this.builtKind = kind;
      return exe;
    }
    finally {
      await fs.promises.rm(work, { force: true, recursive: true }).catch(() => { });
      if (locked) {
        await fs.promises.rmdir(lock).catch(() => { });
      }
    }
  }
  /**
   * The name of the build for this collector source, SDK, CPU and Native AOT setting.
   * A new SDK means a new runtime to build for, so it gets a build of its own.
   */
  private async buildTag(dotnet: string): Promise<string> {
    const media = this.context.asAbsolutePath('media');
    const h = crypto.createHash('sha256');
    for (const f of BUILD_SOURCES) {
      h.update(await fs.promises.readFile(path.join(media, f)));
    }
    const sdks = (await fs.promises.readdir(path.join(path.dirname(dotnet), 'sdk')).catch(() => [] as string[])).sort().join(',');
    return h.update(`${sdks}|${this.rid()}|${this.conf.aot}`).digest('hex').slice(0, 16);
  }
  /**
   * Called once the bundled helper has given a counter reading. Builds made on this
   * machine for earlier versions are no longer needed, and buildCollector(), which
   * removes them otherwise, is not run while the bundled helper works. A build for this
   * version is kept if there is one, since it is the fallback.
   */
  private async tidyBuilds(): Promise<void> {
    const dotnet = this.dotnetPath();
    const tag = dotnet ? await this.buildTag(dotnet).catch(() => undefined) : undefined;
    await this.tidy(this.context.globalStorageUri.fsPath, tag && `collector-${tag}`);
    for (const k of this.context.globalState.keys?.() ?? []) {
      if (k.startsWith('gpumon.') && k !== `gpumon.${tag}`) {
        await this.context.globalState.update(k, undefined);
      }
    }
  }
  /**
   * NuGet settings for the build. Packages are unpacked into a folder inside the work
   * folder, not into the global packages folder that every other build of this user
   * shares, and no fallback package folder is used.
   */
  private nugetConfig(online: boolean, packages: string): string {
    const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n'
      + `  <config>\n    <add key="globalPackagesFolder" value="${attr(packages)}" />\n  </config>\n`
      + '  <packageSources>\n    <clear />\n'
      + (online ? '    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" protocolVersion="3" />\n' : '')
      + '  </packageSources>\n  <fallbackPackageFolders>\n    <clear />\n  </fallbackPackageFolders>\n'
      + '  <disabledPackageSources>\n    <clear />\n  </disabledPackageSources>\n</configuration>\n';
  }
  /**
   * Remove everything from global storage except the current collector folder (keep,
   * if any): builds for earlier versions, and build folders left by a window that was
   * closed mid-build.
   */
  private async tidy(dir: string, keep: string | undefined): Promise<void> {
    for (const f of await fs.promises.readdir(dir).catch(() => [] as string[])) {
      if (f === keep || f === 'build.lock') {
        continue;
      }
      const full = path.join(dir, f);
      const age = Date.now() - (await fs.promises.stat(full).then(st => st.mtimeMs, () => Date.now()));
      if (/^work-/.test(f) ? age > 1200000 : /^(collector-|gpumon-|build-)/.test(f)) {
        await fs.promises.rm(full, { force: true, recursive: true }).catch(() => { });
      }
    }
  }
  /**
   * The environment for the collector and its build, without the variables that make
   * .NET, MSBuild or NuGet load extra code or look elsewhere.
   */
  private cleanEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(COMPLUS_|COR_|CORECLR_|DOTNET_|APPDOMAIN_MANAGER_|MSBUILD|NUGET_)/i.test(k)) {
        env[k] = v;
      }
    }
    return env;
  }
  /**
   * The environment for the build: only the variables on BUILD_ENV. MSBuild turns every
   * environment variable into a property (DirectoryBuildPropsPath, RestoreSources,
   * CustomBeforeMicrosoftCommonTargets and many more), so no list of names to remove
   * could be complete. NuGet's download cache goes into the work folder, so that it is
   * not shared with other builds of this user. OS is MSBuild's $(OS) on Windows, and
   * without it the Native AOT targets stop with "Cross-OS native compilation is not
   * supported", so it is set to the value Windows gives it rather than passed on.
   */
  private buildEnv(work: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      const name = k.toUpperCase();
      if (v !== undefined && (BUILD_ENV.has(name) || name.startsWith('PROGRAMFILES'))) {
        env[k] = v;
      }
    }
    return {
      ...env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', DOTNET_CLI_UI_LANGUAGE: 'en',
      NUGET_HTTP_CACHE_PATH: path.join(work, 'nuget-http-cache'), OS: 'Windows_NT'
    };
  }
  private spawnNative(exe: string, epoch: number, what: string): void {
    const args = ['--interval', String(this.intervalMs), '--rows', String(this.rows)];
    if (this.wantProcesses) {
      args.push('--processes');
    }
    if (this.conf.eco) {
      args.push('--eco');
    }
    this.launch(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.cleanEnv(), cwd: path.dirname(exe) }, epoch, what,
      this.firstSnapshotMs.helper);
  }
  /** The system PowerShell by absolute path, or nothing. A bare name is never run. */
  private powershellPath(): string | null {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const p = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(p) ? p : null;
  }
  private spawnLegacy(epoch: number): void {
    const script = this.context.asAbsolutePath(path.join('media', 'gpu-collector.ps1'));
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-IntervalMs', String(this.intervalMs), '-ParentPid', String(process.pid)];
    if (this.wantProcesses) {
      args.push('-Processes');
    }
    const ps = this.powershellPath();
    if (!ps) {
      this.log('Windows PowerShell was not found; no collector can run');
      return;
    }
    this.launch(ps, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }, epoch, 'PowerShell collector', this.firstSnapshotMs.powershell);
  }
  /**
   * Start a collector process. Node emits an 'error' event for a few failures to create
   * the process (ENOENT, EACCES, EAGAIN, EMFILE, ENFILE) and throws from spawn() for all
   * others. On Windows a file that is not a program gives UNKNOWN, which is thrown, and
   * a program blocked by Smart App Control or AppLocker may be refused the same way.
   * Either way the next collector is tried, through ended().
   */
  private launch(file: string, args: string[], options: cp.SpawnOptions, epoch: number, what: string, firstMs: number): void {
    let child: cp.ChildProcess;
    try {
      child = cp.spawn(file, args, options);
    }
    catch (e: any) {
      this.log(`${what} error: ${e?.message ?? e}`);
      this.ended(epoch, what, this.backend === 'native' && this.helper === 'bundled', false, { why: 'refused', code: e?.code });
      return;
    }
    this.watch(child, epoch, what, firstMs);
  }
  /**
   * Follow a collector process until it ends. One that sends no snapshot within firstMs
   * (when given) is ended and counted as a failed start. So is a helper that sends no
   * second snapshot within firstMs plus counterReadingMs or two intervals, if longer.
   * Both limits run from the start on the monotonic clock. One that fires more than
   * LIMIT_LATE_MS late is waited for once more, and the second limit always leaves the
   * counterReadingMs or two intervals after the first snapshot. A helper that sent more
   * snapshots by then, all without counter data, is not ended: see keepWithoutCounters.
   */
  private watch(child: cp.ChildProcess, epoch: number, what: string, firstMs?: number): void {
    this.child = child;
    const bundled = this.backend === 'native' && this.helper === 'bundled';
    // The no-counters state belongs to the helpers. The PowerShell collector never had
    // its load hidden, so the state carried over to it is dropped without a word.
    if (this.backend !== 'native') {
      this.noCounters = false;
    }
    const extraMs = Math.max(this.counterReadingMs, 2 * this.intervalMs);
    // The same span from the interval in force now, which can have risen since the start
    // (the window went to the background): the helper spaces its lines by it.
    const windowMs = () => Math.max(this.counterReadingMs, 2 * this.intervalMs);
    const readingMs = firstMs && this.backend === 'native' ? firstMs + extraMs : 0;
    const spawnedAt = this.clock();
    let first = false;
    // Set at the second snapshot: the first has no counter data yet (see below).
    let working = false;
    // When a later line from the helper had no counter data either, on this.clock().
    let counterFreeAt = 0;
    let rl: readline.Interface | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    // Every way a process can end comes through here, once.
    const onEnd = (end: End) => {
      if (over) {
        return;
      }
      over = true;
      clearTimeout(limit);
      rl?.close();
      if (this.disposed || this.child !== child) {
        return;
      }
      this.child = undefined;
      this.ended(epoch, what, bundled, working, end);
    };
    // Ends the collector when ms have passed, unless the timer fires so late that the
    // computer was probably asleep: then it waits ms once more.
    const arm = (ms: number, end: End, kind: string, again = false) => {
      const due = this.clock() + ms;
      limit = setTimeout(() => {
        const late = this.clock() - due;
        if (!again && late > LIMIT_LATE_MS) {
          this.log(`${what} ${kind} limit fired ${Math.round(late / 1000)} s late (the computer was asleep or busy); waiting once more`);
          arm(ms, end, kind, true);
          return;
        }
        // A helper that sends counter-free lines is kept while it is still sending: at
        // once if its last line is recent, otherwise only if a line comes within one more
        // window, since a sleep or a raised interval can leave a long gap.
        if (end.why === 'stalled' && counterFreeAt) {
          if (this.clock() - counterFreeAt <= windowMs()) {
            keepWithoutCounters();
          }
          else {
            awaitLine(this.clock());
          }
          return;
        }
        // After a late limit the time really waited is longer than the limit.
        onEnd(again ? { ...end, ms: Math.round(this.clock() - spawnedAt) } : end);
        try { child.kill(); } catch { /* gone */ }
      }, ms);
    };
    // One more window for a line; a helper that sends none in it has hung. The helper is
    // asked for a sample first (gpumon.cs: "sample" wakes its wait and it samples at most
    // 250 ms after its last line), so the answer does not depend on what the interval was
    // before or whether the computer slept: a helper that is alive answers within the
    // window, which is at least counterReadingMs. A window that ends more than
    // LIMIT_LATE_MS late (the computer slept) starts another.
    const awaitLine = (since: number) => {
      try { child.stdin?.write('sample\n'); } catch { /* gone */ }
      const ms = windowMs();
      const due = this.clock() + ms;
      limit = setTimeout(() => {
        if (counterFreeAt > since) {
          keepWithoutCounters();
          return;
        }
        if (this.clock() - due > LIMIT_LATE_MS) {
          awaitLine(this.clock());
          return;
        }
        onEnd({ why: 'stalled', ms: Math.round(this.clock() - spawnedAt) });
        try { child.kill(); } catch { /* gone */ }
      }, ms);
    };
    // A helper that sent more lines, all without counter data, opened no GPU counters
    // (gpumon.cs: HasCounters). It still lists the GPUs and their power states, and no
    // other collector would do better on this machine, so it keeps running and the
    // snapshots say that load is not available. An exit after this is not a failed start.
    const keepWithoutCounters = () => {
      if (over || this.disposed || this.child !== child || epoch !== this.epoch) {
        return;
      }
      working = true;
      this.failures = 0;
      this.earlyEnds = 0;
      if (this.noCounters) {
        // Carried over from the helper before this one, which already said so.
        return;
      }
      this.noCounters = true;
      this.log(`${what} runs, but Windows' GPU performance counters could not be read (no counter reading within ${Math.round((this.clock() - spawnedAt) / 1000)} s of its start): load, per-process figures and memory use are not available. The GPU list and each GPU's power state are. Restart Collector tries again.`);
      // nvidia-smi may still run from a helper before this one. Nothing is merged from it
      // in this state, so it is stopped; the NVIDIA rules start it again once counter
      // readings return.
      if (this.nv.isRunning) {
        this.nv.stop();
        this.nv.clear();
      }
      // The tooltip and the dashboard learn it now, not at the next snapshot, which can
      // be up to an interval away.
      if (this.last && this.backend === 'native') {
        this.publish({ ...this.last, noCounters: true });
      }
    };
    // A process that could not be created reports 'error' and never 'exit'.
    child.on('error', (e: NodeJS.ErrnoException) => {
      this.log(`${what} error: ${e.message}`);
      if (child.pid === undefined) {
        onEnd({ why: 'refused', code: e.code });
      }
    });
    child.on('exit', code => onEnd({ why: 'exited', code }));
    if (child.pid === undefined || !child.stdout) {
      // Not started. Node reports why on the next tick, through 'error' above. Out of
      // file handles (EMFILE, ENFILE) it also sets up no pipes, so there is nothing to read.
      if (child.pid !== undefined) {
        onEnd({ why: 'refused', code: 'no output pipe' });
        try { child.kill(); } catch { /* gone */ }
      }
      return;
    }
    this.log(`${what} started (pid ${child.pid}${this.wantProcesses ? ', process detail' : ''})`);
    if (this.refusedCode && what !== 'bundled helper') {
      this.log(this.refusedCode === 'UNKNOWN'
        ? `Windows refused to start the bundled helper (UNKNOWN). Smart App Control or another application control policy, such as AppLocker, does this to programs that are not signed, and the helper in this package is not signed. The ${what} runs instead.`
        : this.refusedCode === 'EPERM'
          ? `Windows denied access to the bundled helper (EPERM). An application control policy, an antivirus program or the file's permissions can cause this. The helper in this package is not signed. The ${what} runs instead.`
          : `Windows did not allow the bundled helper to start (EACCES). Node gives this code when a program needs to run as administrator or Windows cannot open its file. The helper in this package is not signed. The ${what} runs instead.`);
      this.refusedCode = undefined;
      this.refusalExplained = true;
    }
    if (firstMs) {
      arm(firstMs, { why: 'silent', ms: firstMs }, 'first-snapshot');
    }
    child.stdin?.on('error', () => { });
    if (child.stderr) {
      let err = 0;
      child.stderr.on('data', d => {
        if (err < 4000) {
          err += d.length;
          this.log(`${what}: ${String(d).trim().slice(0, 1000)}`);
        }
      });
    }
    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', line => {
      if (epoch !== this.epoch) {
        return;
      }
      let obj: any;
      try {
        obj = JSON.parse(line);
      }
      catch {
        return;
      }
      if (obj?.diag) {
        this.log(`adapter mapping: ${JSON.stringify(obj.diag)}`);
        return;
      }
      if (typeof obj?.killed === 'number') {
        this.kills.get(obj.killed)?.(obj.error || undefined);
        return;
      }
      if (!obj || !Array.isArray(obj.adapters)) {
        return;
      }
      if (!first) {
        first = true;
        clearTimeout(limit);
        this.log(`first snapshot after ${Math.round(this.clock() - spawnedAt)} ms`);
        if (readingMs) {
          // Normally the limit stays where it was: readingMs from the start, which leaves
          // more than extraMs. Only a first snapshot that came after firstMs (after a
          // sleep, when the first limit waited once more) leaves less; then the limit is
          // extraMs from now instead.
          arm(Math.max(extraMs, spawnedAt + readingMs - this.clock()), { why: 'stalled', ms: readingMs }, 'counter-reading');
        }
      }
      else if (obj.source === 'dxgi') {
        // The helper prints every line counter-free when its GPU counters could not be
        // opened (gpumon.cs: HasCounters). Such a line is not a counter reading, so the
        // second limit still runs; see keepWithoutCounters.
        counterFreeAt = this.clock();
      }
      else {
        if (this.noCounters) {
          this.noCounters = false;
          this.log(`${what}: GPU counter readings arrived; load is shown again`);
        }
        if (!working) {
          // Only a second snapshot counts as working. Both collectors send a counter-free
          // first one before they open the counters, and a collector that then exits
          // because it cannot (no GPU counters on this machine) would otherwise be
          // restarted for good instead of giving way to the next one.
          working = true;
          clearTimeout(limit);
          this.failures = 0;
          this.earlyEnds = 0;
          if (bundled && !this.tidied) {
            this.tidied = true;
            this.tidyBuilds().catch(e => this.log(`old builds could not be removed: ${e?.message ?? e}`));
          }
        }
      }
      this.handle(this.normalize(obj));
    });
  }
  /**
   * A collector exited or could not be started: start the next one. "Working" means it
   * sent a second snapshot, the first one with counter data, or that it was kept running
   * without counter data at its second limit (keepWithoutCounters).
   *
   * A bundled helper that never worked (blocked by Smart App Control, AppLocker or
   * antivirus, or broken) is not tried again until a restart by hand, and the next
   * collector starts at once. The counts start again from zero, so the helper built on
   * this machine gets its own two tries before the PowerShell collector.
   * Anything else is restarted after a delay that doubles with each failure in a row.
   * The helper built on this machine gives way to the PowerShell collector after two
   * ends in a row before a counter reading; an exit after it worked is not one of them.
   */
  private ended(epoch: number, what: string, bundled: boolean, working: boolean, end: End): void {
    if (this.disposed) {
      return;
    }
    const restart = (delay: number) => {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (epoch === this.epoch && this._mode !== 'paused') {
          this.startWindows(epoch).catch(e => this.log(`collector start failed: ${e?.message ?? e}`));
        }
      }, delay);
    };
    const code = end.code ?? '?';
    const ms = end.ms ?? 0;
    const span = ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;
    const refused = bundled && end.why === 'refused' && REFUSED.has(String(code));
    const said = code === 'UNKNOWN' ? 'Windows refused to start it' : code === 'EPERM' ? 'Windows denied access to it' : 'Windows did not allow it to start';
    const how = end.why === 'refused' ? `could not be started (${code})${refused ? `: ${said}` : ''}`
      : end.why === 'silent' ? `sent no snapshot within ${span} and was ended`
        : end.why === 'stalled' ? `sent no counter reading within ${span} and was ended`
          : bundled && !working ? `exited before its first counter reading (code ${code})`
            : `exited (code ${code})`;
    if (bundled && !working) {
      this.bundledFailed = `it ${how}`;
      this.bundledSkip = this.bundledFailed;
      this.helper = undefined;
      this.failures = 0;
      this.earlyEnds = 0;
      this.log(`bundled helper ${how}; it is not tried again until the collector is restarted`);
      if (refused && !this.refusalExplained) {
        this.refusedCode = String(code);
      }
      restart(0);
      return;
    }
    this.failures++;
    if (!working) {
      this.earlyEnds++;
    }
    if (this.backend === 'native' && !working && this.earlyEnds >= 2) {
      this.log('helper built on this machine failed twice before its first counter reading; switching to the PowerShell collector');
      this.backend = 'legacy';
    }
    const delay = Math.min(3000 * 2 ** (this.failures - 1), 300000);
    this.log(`${what} ${how}; restarting in ${Math.round(delay / 1000)} s`);
    restart(delay);
  }
  private normalize(s: any): Snapshot {
    if (s.adapters && !Array.isArray(s.adapters)) {
      s.adapters = [s.adapters];
    }
    if (!Array.isArray(s.processes)) {
      s.processes = s.processes ? [s.processes] : [];
    }
    return s;
  }
  /** Merge nvidia-smi and WSL detail into a collector snapshot, then publish it. */
  private handle(snap: Snapshot): void {
    snap.collector = this.backend;
    if (typeof snap.dxgiNote === 'string' && snap.dxgiNote !== this.dxgiNoted) {
      this.dxgiNoted = snap.dxgiNote;
      // The collector makes it one line of at most 300 characters, and log() keeps it on
      // one line whatever it holds.
      const why = snap.dxgiNote.slice(0, 300);
      this.log(`PowerShell collector: DXGI could not be read (${why}); a GPU's load and memory are shown only when its tie to the Windows counters is certain, otherwise as not available`);
    }
    delete snap.dxgiNote;
    if (this.backend === 'native') {
      // Before the NVIDIA rules, so that a copy of the NVIDIA GPU does not reach them.
      snap.adapters = listLikePowerShell(snap.adapters, this.listedLast);
      this.listedLast.clear();
      for (const a of snap.adapters) {
        if (!this.listedLast.has(a.name)) {
          this.listedLast.set(a.name, adapterKey(a));
        }
      }
      const nvidia = snap.adapters.filter(a => a.vendor === 'nvidia');
      // The first snapshot has no counter data yet, so nothing can be decided from it.
      if (nvidia.length && snap.source !== 'dxgi') {
        this.nvidiaPolicy(nvidia);
        if (this.nvState === 'on') {
          mergeNvidia(snap.adapters, this.nv.latest(this.intervalMs * 3 + 5000));
        }
        else {
          for (const a of nvidia) {
            a.sensors = nvidia.some(x => x.power === 'D0') ? 'resting' : 'asleep';
          }
        }
      }
      else if (nvidia.length && !this.nv.isRunning) {
        for (const a of nvidia) {
          if (typeof a.power === 'string' && a.power !== 'D0') {
            a.sensors = 'asleep';
          }
        }
      }
    }
    if (this.backend === 'native' && snap.source !== 'dxgi') {
      unreadToZero(snap.adapters);
    }
    if (this.backend === 'native' && this.noCounters) {
      snap.noCounters = true;
    }
    if (snap.procDetail) {
      this.wsl.apply(snap, Math.max(20000, this.intervalMs * 2));
    }
    this.publish(snap);
  }
  /**
   * Decide whether nvidia-smi may run. Any NVML client wakes a sleeping discrete GPU, and
   * the GPU then stays awake for minutes before Windows powers it down again, so every
   * needless start is expensive. Load and memory come from the Windows counters
   * throughout, which is also how a return to work is noticed.
   *
   * Nothing here acts on a single power reading. The device power state changes on its
   * own schedule and the reading right after nvidia-smi starts or stops cannot be
   * trusted, so every decision is based on how long a state has held:
   *
   *  - Sensors on -> paused: after 30 s without load. If the GPU is already asleep and
   *    nvidia-smi is not running, it is simply not started. While nvidia-smi is running
   *    and delivering readings the GPU is awake by definition, whatever the device
   *    state says, so an "asleep" reading does not pause anything then.
   *  - Paused -> on: when the GPU does work. Or when it has been awake for five minutes
   *    without a break while paused, which is well past the point where Windows would
   *    have powered an idle GPU down: something else is holding it awake, the pause
   *    gains nothing, and it is not tried again for half an hour.
   *
   * Without a device power state there is no way to tell, and the sensors stay on.
   */
  private nvidiaPolicy(nvidia: Adapter[]): void {
    const now = Date.now();
    const known = nvidia.every(a => typeof a.power === 'string');
    const awake = known && nvidia.some(a => a.power === 'D0');
    const busy = nvidia.some(a => (a.util ?? 0) >= 1);
    const allow = this.conf.allowSleep;
    // How long each condition has held without a break.
    this.nvAwakeSince = awake ? (this.nvAwakeSince || now) : 0;
    this.nvAsleepSince = known && !awake ? (this.nvAsleepSince || now) : 0;
    this.nvUnknownSince = known ? 0 : (this.nvUnknownSince || now);
    this.nvIdleSince = busy || !known || !allow ? 0 : (this.nvIdleSince || now);
    const power = known ? nvidia.map(a => a.power).join(',') : 'unknown';
    if (power !== this.nvPower) {
      // Kept short: a state that flips often would otherwise fill the log.
      if (this.nvPowerLogged < 200) {
        this.nvPowerLogged++;
        const name = (p: string) => p === 'unknown' ? 'unknown' : p.split(',').map(x => x === 'D0' ? 'D0 (awake)' : `${x} (asleep)`).join(', ');
        this.log(this.nvPower === undefined
          ? `NVIDIA GPU power state at start: ${name(power)}`
          : `NVIDIA GPU power state ${name(this.nvPower)} -> ${name(power)} (sensors ${this.nvState === 'on' && this.nv.isRunning ? 'on' : 'paused'})`);
      }
      this.nvPower = power;
    }
    // Once an hour, how the time was spent, so that a GPU that never sleeps is visible.
    const bucket = known ? (awake ? 'awake' : 'asleep') : 'unknown';
    const step = this.nvLastAt ? Math.min(now - this.nvLastAt, 120000) : 0;
    this.nvLastAt = now;
    this.nvTally[bucket] += step;
    if (this.nvRunningBefore) {
      this.nvTally.sensors += step;
    }
    this.nvRunningBefore = this.nv.isRunning;
    if (!this.nvTallyFrom) {
      this.nvTallyFrom = now;
    }
    else if (now - this.nvTallyFrom >= 3600000) {
      const total = Math.max(1, now - this.nvTallyFrom);
      const pct = (ms: number) => `${Math.round(100 * ms / total)}%`;
      this.log(`NVIDIA GPU over the last hour: awake ${pct(this.nvTally.awake)}, asleep ${pct(this.nvTally.asleep)}${this.nvTally.unknown ? `, unknown ${pct(this.nvTally.unknown)}` : ''}; sensors read ${pct(this.nvTally.sensors)} of the time; ${this.nvWakers.size ? `used by ${Array.from(this.nvWakers.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, c]) => `${n} (${c}x)`).join(', ')}` : 'no process used it'}`);
      this.nvTally = { awake: 0, asleep: 0, unknown: 0, sensors: 0 };
      this.nvWakers.clear();
      this.nvTallyFrom = now;
    }
    const top: TopProcess | undefined = nvidia.map((a): any => a.top).filter((t: any) => t && typeof t.util === 'number').sort((a: any, b: any) => b.util - a.util)[0];
    const who = top ? oneLine(top.title || top.name).trim().slice(0, 60) : undefined;
    if (busy && who && this.nvWakers.size < 64) {
      this.nvWakers.set(who, (this.nvWakers.get(who) ?? 0) + 1);
    }
    const start = () => {
      if (this._mode !== 'paused') {
        if (!this.nv.isRunning) {
          this.nvStartedAt = now;
        }
        this.nv.start(this.intervalMs, !this.slow);
      }
    };
    if (this.nvState === 'on') {
      const reading = this.nv.isRunning && (now - this.nvStartedAt < 15000 || this.nv.latest(this.intervalMs * 2 + 3000).length > 0);
      const asleep = !!this.nvAsleepSince && !reading && now - this.nvAsleepSince >= (this.nv.isRunning ? 10000 : 0);
      const idle = !!this.nvIdleSince && now - this.nvIdleSince >= 30000 && now - this.nvRestEnded >= 1800000;
      if (allow && known && !busy && (asleep || idle)) {
        this.nvState = 'resting';
        this.nvRestAt = now;
        this.nv.stop();
        this.nv.clear();
        this.log(asleep ? 'NVIDIA GPU is asleep; sensors left off' : 'NVIDIA GPU idle for 30 s; sensors paused so it can sleep');
        return;
      }
      if (!this.nv.isRunning) {
        start();
      }
      return;
    }
    const heldAwake = !!this.nvAwakeSince && now - Math.max(this.nvAwakeSince, this.nvRestAt) >= 300000;
    const lost = !!this.nvUnknownSince && now - this.nvUnknownSince >= 10000;
    if (busy || lost || !allow || heldAwake) {
      if (heldAwake && !busy) {
        this.nvRestEnded = now;
        this.log('NVIDIA GPU has been awake for 5 minutes with the sensors paused; something else is using it, sensors resumed');
      }
      else if (busy) {
        this.log(`NVIDIA GPU is working${who ? ` (busiest: ${who}, PID ${top!.pid | 0}, ${top!.util.toFixed(1)}%)` : ''}; sensors resumed`);
      }
      this.nvState = 'on';
      this.nvIdleSince = 0;
      start();
    }
  }
  private publish(snap: Snapshot): void {
    this.last = snap;
    if (typeof snap.onBattery === 'boolean') {
      this._onBattery = snap.onBattery;
    }
    this.emitter.fire(snap);
  }
  // ---------------------------------------------------------------- Linux / macOS
  private startPoll(): void {
    if (process.platform === 'darwin') {
      this.loadMacNames();
    }
    const epoch = this.epoch;
    const tick = () => this.pollOnce(epoch).catch(() => { });
    const nvDriven = process.platform === 'linux' && this.nv.available;
    // When the last sample was driven by an nvidia-smi reading. The start counts as one,
    // so the timer leaves the first reading time to arrive.
    let rowsAt = nvDriven ? Date.now() : 0;
    let got = false;
    if (nvDriven) {
      // As on Windows: one nvidia-smi in loop mode while focused, one-shot calls in the
      // background. A sample then costs no process start in the focused window.
      // Samples follow the readings, so what is shown is never a whole interval older
      // than its timestamp. Loop mode prints one line per GPU; they make one sample.
      let queued = false;
      this.nv.onRows = () => {
        if (queued || epoch !== this.epoch) {
          return;
        }
        queued = true;
        setImmediate(() => {
          queued = false;
          if (epoch === this.epoch) {
            rowsAt = Date.now();
            got = true;
            tick();
          }
        });
      };
      this.nv.start(this.intervalMs, !this.slow);
      // The first sample waits for the first reading, so it is not published without
      // the GPU. If nvidia-smi gives nothing, the other adapters still show soon.
      this.firstReadingTimer = setTimeout(() => {
        this.firstReadingTimer = undefined;
        if (epoch === this.epoch && !got) {
          tick();
        }
      }, 1500);
    }
    else {
      tick();
    }
    // The timer only samples when no reading has done so lately: no nvidia-smi, or one
    // that fails and waits before trying again. Then the sysfs adapters keep updating
    // and old readings age out.
    this.pollTimer = setInterval(() => {
      if (Date.now() - rowsAt >= this.intervalMs * 1.5) {
        tick();
      }
    }, this.intervalMs);
  }
  private async pollOnce(epoch: number): Promise<void> {
    // A slow nvidia-smi must not let polls pile up behind each other. A sample asked for
    // meanwhile runs once afterwards, so a new reading is not left unpublished.
    if (this.polling) {
      this.pollAgain = true;
      return;
    }
    this.polling = true;
    try {
      await this.pollNow(epoch);
    }
    finally {
      this.polling = false;
    }
    if (this.pollAgain) {
      this.pollAgain = false;
      if (this.pollTimer) {
        await this.pollOnce(this.epoch);
      }
    }
  }
  private async pollNow(epoch: number): Promise<void> {
    const adapters: Adapter[] = [];
    let processes: ProcessRow[] = [];
    if (process.platform === 'linux') {
      this.nv.latest(this.intervalMs * 3 + 5000).forEach((r, i) => adapters.push(rowToAdapter(r, i)));
      // Inside WSL the /proc walk lists the programs using the GPU even when nvidia-smi
      // gives no readings (none installed, or a GPU it does not read).
      const smi = adapters.length > 0;
      if ((smi || (this.dxg.lookup !== 'off' && this.dxg.isInside())) && this.wantProcesses) {
        // A second nvidia-smi call, so it is made at most every 5 s, and inside WSL a walk
        // of /proc at every second of these. A walk still running is never overlapped:
        // the table stays as it is and the next sample tries again.
        if (Date.now() - this.procsAt >= 5000 && !this.dxg.busy) {
          this.procsAt = Date.now();
          const rows = await this.linuxProcesses(smi);
          // Kept only while the dashboard still wants them: it may have been closed or
          // hidden during the query. This sample still carries them, as before.
          if (this.wantProcesses) {
            this.procs = rows;
          }
          processes = rows;
        }
        else {
          processes = this.procs;
        }
      }
      adapters.push(...this.collectLinuxSysfs(adapters.length));
    }
    else if (process.platform === 'darwin') {
      adapters.push(...await this.collectMac());
    }
    if (epoch !== this.epoch) {
      return;
    }
    this.publish({ ts: Date.now(), platform: process.platform, adapters, processes, procDetail: this.wantProcesses, collector: 'poll' });
  }
  private exec(cmd: string, args: string[]): Promise<string> {
    return new Promise(resolve => {
      cp.execFile(cmd, args, { timeout: 8000, maxBuffer: 4 << 20 }, (err, stdout) => resolve(err ? '' : stdout));
    });
  }
  /**
   * The Linux process table: nvidia-smi's compute processes and, inside WSL, where
   * nvidia-smi lists none, the processes holding /dev/dxg, at most processes.maxRows of
   * them. For a PID in both, the nvidia-smi row is kept, with its memory figure.
   */
  /** The process table on Linux. nvidia-smi's compute query runs only when smi is set. */
  private async linuxProcesses(smi = true): Promise<ProcessRow[]> {
    const scan = Date.now() - this.dxgAt >= 10000;
    const [rows, found] = await Promise.all([smi ? this.computeApps() : Promise.resolve([]), scan ? this.dxg.scan(this.rows) : undefined]);
    let dxg = this.dxgRows;
    if (scan) {
      // undefined: not inside WSL, lookup off, or the scan was stopped. A stopped scan is
      // tried again at the next refresh.
      dxg = found ?? [];
      if (found && this.wantProcesses) {
        this.dxgRows = found;
        this.dxgAt = Date.now();
      }
    }
    if (dxg.length) {
      const listed = new Set(rows.map(r => r.pid));
      for (const r of dxg) {
        if (!listed.has(r.pid)) {
          rows.push(r);
        }
      }
    }
    return rows;
  }
  private async computeApps(): Promise<ProcessRow[]> {
    // The same nvidia-smi as the GPU query: WSL keeps it in /usr/lib/wsl/lib, which is
    // not always on PATH.
    const smi = this.nv.command;
    if (!smi) {
      return [];
    }
    const out = await this.exec(smi, ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits']);
    const rows: ProcessRow[] = [];
    for (const line of out.split('\n')) {
      const f = line.split(',').map(s => s.trim());
      if (f.length < 3 || !/^\d+$/.test(f[0])) {
        continue;
      }
      const pid = parseInt(f[0], 10);
      // The name is the file name nvidia-smi gives, cleaned as the /proc rows' names are:
      // comm would cut it at 15 characters, and a process can change its comm. The detail
      // follows the rule of the /proc rows, which this row replaces for the same PID, since
      // full argument lists can hold secrets; without /proc (another user's process, or
      // gone) there is none.
      const name = path.basename(f[1]).replace(UNSAFE_CHARS, ' ').trim().slice(0, 64);
      const detail = readProcLabel(pid)?.detail ?? null;
      rows.push({ pid, name, title: name, detail, path: f[1], util: null, memMB: parseFloat(f[2]) || 0, sharedMB: 0, gpu: 0, start: linuxStart(pid) });
    }
    return rows;
  }
  private collectLinuxSysfs(startId: number): Adapter[] {
    const adapters: Adapter[] = [];
    let cards: string[] = [];
    try {
      cards = fs.readdirSync('/sys/class/drm').filter(d => /^card\d+$/.test(d));
    }
    catch {
      return adapters;
    }
    for (const card of cards) {
      const dev = `/sys/class/drm/${card}/device`;
      const read = (f: string) => {
        try {
          return fs.readFileSync(path.join(dev, f), 'utf8').trim();
        }
        catch {
          return null;
        }
      };
      const vendorId = read('vendor');
      const isAmd = vendorId === '0x1002';
      const isIntel = vendorId === '0x8086';
      if (!isAmd && !isIntel) {
        continue;
      }
      const busy = read('gpu_busy_percent');
      const used = read('mem_info_vram_used');
      const total = read('mem_info_vram_total');
      let tempC: number | null = null;
      try {
        const hw = fs.readdirSync(path.join(dev, 'hwmon'));
        if (hw.length) {
          tempC = parseInt(fs.readFileSync(path.join(dev, 'hwmon', hw[0], 'temp1_input'), 'utf8'), 10) / 1000;
        }
      }
      catch { /* no sensor */ }
      let coreClockMHz: number | null = null;
      const m = read('pp_dpm_sclk')?.split('\n').find(l => l.includes('*'))?.match(/(\d+)\s*Mhz/i);
      if (m) {
        coreClockMHz = parseInt(m[1], 10);
      }
      adapters.push({
        id: startId + adapters.length, name: isAmd ? `AMD GPU (${card})` : `Intel GPU (${card})`,
        vendor: isAmd ? 'amd' : 'intel', integrated: isIntel, util: busy !== null ? parseFloat(busy) : null, engines: {},
        memUsedMB: used !== null ? Math.round(parseInt(used, 10) / 1048576) : null,
        memTotalMB: total !== null ? Math.round(parseInt(total, 10) / 1048576) : null,
        memSharedMB: null, tempC, coreClockMHz
      });
    }
    return adapters;
  }
  // macOS tools are run by absolute path, so a program of the same name earlier on PATH
  // is never run in their place.
  private loadMacNames(): void {
    cp.execFile('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 15000 }, (err, stdout) => {
      if (err) {
        return;
      }
      try {
        this.macNames = (JSON.parse(stdout).SPDisplaysDataType ?? []).map((d: any) => d.sppci_model ?? d._name ?? 'GPU');
      }
      catch { /* ignore */ }
    });
  }
  private async collectMac(): Promise<Adapter[]> {
    const out = await this.exec('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']);
    const adapters: Adapter[] = [];
    let i = 0;
    for (const b of out.split('+-o ').slice(1)) {
      const util = b.match(/"Device Utilization %"\s*=\s*(\d+)/) ?? b.match(/"GPU Activity\(%\)"\s*=\s*(\d+)/);
      const mem = b.match(/"In use system memory"\s*=\s*(\d+)/);
      if (!util && !mem) {
        continue;
      }
      adapters.push({
        id: i, name: this.macNames[i] ?? `GPU ${i}`, vendor: 'other', integrated: true,
        util: util ? parseInt(util[1], 10) : null, engines: {},
        memUsedMB: null, memTotalMB: null, memSharedMB: mem ? Math.round(parseInt(mem[1], 10) / 1048576) : null
      });
      i++;
    }
    return adapters;
  }
}
