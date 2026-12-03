import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { GpuAdapter, GpuProcess, GpuSnapshot } from './types';

const NV_QUERY =
  'index,name,utilization.gpu,utilization.memory,memory.used,memory.total,' +
  'temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem,fan.speed';

function num(v: string | undefined): number | null {
  if (v === undefined) { return null; }
  const t = v.trim();
  return /^[0-9]+(\.[0-9]+)?$/.test(t) ? parseFloat(t) : null;
}

export class GpuService implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<GpuSnapshot>();
  readonly onSnapshot = this.emitter.event;

  private child: cp.ChildProcess | undefined;
  /**
   * The collector being replaced during a warm handoff. It keeps streaming
   * until its successor produces a first snapshot, because a fresh collector
   * pays ~30 s of GPU-counter enumeration before it can say anything; killing
   * the old one first left the status bar and dashboard blind for that long.
   */
  private retiring: cp.ChildProcess | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private macNames: string[] = [];

  /** The most recent snapshot, replayed to the dashboard the moment it opens. */
  private last: GpuSnapshot | undefined;

  get lastSnapshot(): GpuSnapshot | undefined { return this.last; }

  /**
   * Diagnostics channel ("GPU Monitor" in the Output panel). A collector that
   * takes minutes to warm up or dies in a respawn loop used to be completely
   * indistinguishable from one that was never started.
   */
  private channel: vscode.OutputChannel | undefined;

  private log(message: string): void {
    this.channel ??= vscode.window.createOutputChannel('GPU Monitor');
    this.channel.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  /**
   * Consecutive collector exits. The collector is respawned with exponential
   * backoff rather than every 5 s flat: if it dies immediately — execution
   * policy, missing script, Constrained Language Mode — a fixed retry means a
   * PowerShell launch every 5 s for the whole session.
   */
  private failures = 0;

  /**
   * Whether to ask the collector for per-process counters.
   *
   * `\GPU Engine(*)` and `\GPU Process Memory(*)` expand to one instance per
   * PID per engine type — over a thousand on a busy machine — and that is the
   * dominant cost of a sample. Only the dashboard displays them, so they stay
   * off until it opens.
   */
  private wantProcesses = false;

  /**
   * 'normal' while this window is focused, 'slow' once it has been in the
   * background for a while, 'paused' (no collector at all) when it is in the
   * background on battery. Every VS Code window runs its own extension host and
   * therefore its own collector, so without this an unfocused window samples —
   * and wakes the dGPU via nvidia-smi — exactly as often as the one in use.
   */
  private _mode: 'normal' | 'slow' | 'paused' = 'normal';
  get mode(): 'normal' | 'slow' | 'paused' { return this._mode; }

  /** Last AC/battery state reported by the collector (undefined until known). */
  private _onBattery: boolean | undefined;
  get onBattery(): boolean | undefined { return this._onBattery; }

  constructor(private readonly context: vscode.ExtensionContext) {}

  private get normalIntervalMs(): number {
    const v = vscode.workspace.getConfiguration('gpuMonitor').get<number>('pollIntervalMs', 2000);
    return Math.max(1000, v);
  }

  get intervalMs(): number {
    const normal = this.normalIntervalMs;
    if (this._mode !== 'slow') { return normal; }
    const slow = vscode.workspace.getConfiguration('gpuMonitor').get<number>('unfocusedPollIntervalMs', 30000);
    return Math.max(normal, slow);
  }

  /**
   * Switch sampling mode. 'paused' stops the collector outright; 'normal' and
   * 'slow' (re)start it at the matching interval, with the usual warm handoff.
   * A restart costs a fresh counter enumeration, so the caller debounces focus
   * changes rather than calling this on every Alt-Tab.
   */
  setMode(mode: 'normal' | 'slow' | 'paused'): void {
    if (this.disposed || mode === this._mode) { return; }
    const previous = this._mode;
    this._mode = mode;
    this.log(`mode ${previous} -> ${mode}${mode === 'slow' ? ` (every ${this.intervalMs} ms)` : ''}`);
    if (mode === 'paused') { this.stop(); return; }
    this.failures = 0;
    this.start();
  }

  start(): void {
    if (process.platform === 'win32') {
      // Do NOT stop() here: the running collector keeps feeding snapshots
      // until its replacement warms up, then startWindows retires it.
      this.clearTimers();
      this.startWindows();
    } else {
      this.stop();
      if (process.platform === 'darwin') { this.loadMacNames(); }
      const tick = () => this.pollFallback().catch(() => { /* keep ticking */ });
      tick();
      this.timer = setInterval(tick, this.intervalMs);
    }
  }

  restart(): void {
    this.failures = 0;
    // A paused (background, on battery) window stays paused; focusing it resumes.
    if (this._mode !== 'paused') { this.start(); }
  }

  /**
   * Turn per-process GPU counters on or off, respawning the collector if the
   * setting actually changed. Called by the dashboard as it opens and closes.
   */
  setProcessDetail(enabled: boolean): void {
    if (this.wantProcesses === enabled) { return; }
    this.wantProcesses = enabled;
    // While paused the setting is just remembered; the next start() uses it.
    if (!this.disposed && process.platform === 'win32' && this._mode !== 'paused') { this.start(); }
  }

  private clearTimers(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    // Without this, a pending respawn fires after stop() and leaves a collector
    // running with nothing listening to it.
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined; }
  }

  stop(): void {
    this.clearTimers();
    if (this.retiring) {
      const retiring = this.retiring;
      this.retiring = undefined;
      try { retiring.kill(); } catch { /* ignore */ }
    }
    if (this.child) {
      const child = this.child;
      // Clear the field first so the exit handler cannot treat this as a crash.
      this.child = undefined;
      try { child.kill(); } catch { /* ignore */ }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.emitter.dispose();
    this.channel?.dispose();
  }

  /**
   * Absolute path to the system PowerShell.
   *
   * Spawning bare `powershell.exe` resolves through `PATH`, and on Windows the
   * process's own working directory is not on `PATH` but any user-writable
   * directory that *is* on it becomes a way to have this extension launch
   * someone else's binary with the extension host's privileges. Resolving
   * through `SystemRoot` removes the ambiguity; the bare name is kept only as
   * a fallback for an environment where that variable is missing.
   */
  private powershellPath(): string {
    const root = process.env.SystemRoot || process.env.windir;
    if (!root) { return 'powershell.exe'; }
    const absolute = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(absolute) ? absolute : 'powershell.exe';
  }

  // ---------- Windows: long-running PowerShell collector ----------
  private startWindows(): void {
    const script = this.context.asAbsolutePath(path.join('media', 'gpu-collector.ps1'));
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-IntervalMs', String(this.intervalMs),
      // So the collector exits if this extension host dies without killing it.
      '-ParentPid', String(process.pid)
    ];
    if (this.wantProcesses) { args.push('-Processes'); }

    // Warm handoff: the collector being replaced (if any) keeps streaming
    // until the new one emits its first snapshot. Two collectors overlap for
    // ~30 s; the alternative is a dashboard and status bar that show nothing
    // at all for that long.
    if (this.retiring) {
      const stale = this.retiring;
      this.retiring = undefined;
      try { stale.kill(); } catch { /* ignore */ }
    }
    const previous = this.child;
    this.retiring = previous;

    const child = cp.spawn(this.powershellPath(), args,
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    const spawnedAt = Date.now();
    let sawSnapshot = false;
    this.log(`collector spawned (pid ${child.pid ?? '?'}${this.wantProcesses ? ', with process detail' : ''})`);

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      try {
        const snap = JSON.parse(line) as GpuSnapshot;
        if (snap && Array.isArray(snap.adapters)) {
          if (!sawSnapshot) {
            sawSnapshot = true;
            this.log(`first snapshot after ${((Date.now() - spawnedAt) / 1000).toFixed(1)} s`);
          }
          // The replacement is producing data; the old collector can go.
          if (previous && this.retiring === previous) {
            this.retiring = undefined;
            try { previous.kill(); } catch { /* ignore */ }
          }
          // A snapshot arrived, so this collector is healthy.
          this.failures = 0;
          this.publish(this.normalize(snap));
        }
      } catch { /* partial line */ }
    });

    child.on('exit', (code) => {
      rl.close();
      if (this.disposed || this.child !== child) { return; }
      this.child = undefined;
      this.failures++;
      // 5s, 10s, 20s, 40s, capped at 5 min. A collector that cannot start is
      // retried occasionally rather than twelve times a minute forever.
      const delay = Math.min(5000 * 2 ** (this.failures - 1), 300000);
      this.log(`collector exited (code ${code ?? '?'}, failure #${this.failures}); respawning in ${Math.round(delay / 1000)} s`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (!this.disposed) { this.startWindows(); }
      }, delay);
    });
  }

  /** Remember the snapshot for instant dashboard replay, then broadcast it. */
  private publish(snap: GpuSnapshot): void {
    this.last = snap;
    if (typeof snap.onBattery === 'boolean') { this._onBattery = snap.onBattery; }
    this.emitter.fire(snap);
  }

  private normalize(snap: GpuSnapshot): GpuSnapshot {
    // ConvertTo-Json collapses single-element arrays in some shapes; be defensive.
    const anySnap = snap as unknown as { adapters: unknown; processes: unknown };
    if (anySnap.adapters && !Array.isArray(anySnap.adapters)) { anySnap.adapters = [anySnap.adapters]; }
    if (anySnap.processes && !Array.isArray(anySnap.processes)) { anySnap.processes = [anySnap.processes]; }
    if (!anySnap.processes) { anySnap.processes = []; }
    return snap;
  }

  // ---------- Linux / macOS fallbacks ----------
  private async pollFallback(): Promise<void> {
    const adapters: GpuAdapter[] = [];
    let processes: GpuProcess[] = [];

    if (process.platform === 'linux') {
      const nv = await this.collectNvidiaSmi();
      adapters.push(...nv.adapters);
      processes = nv.processes;
      adapters.push(...this.collectLinuxSysfs(nv.adapters.length));
    } else if (process.platform === 'darwin') {
      adapters.push(...await this.collectMac());
    }

    // nvidia-smi's process list is part of every fallback sample.
    this.publish({ ts: Date.now(), platform: process.platform, adapters, processes, procDetail: true });
  }

  private exec(cmd: string, args: string[]): Promise<string> {
    return new Promise((resolve) => {
      cp.execFile(cmd, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : stdout);
      });
    });
  }

  private async collectNvidiaSmi(): Promise<{ adapters: GpuAdapter[]; processes: GpuProcess[] }> {
    const out = await this.exec('nvidia-smi', [`--query-gpu=${NV_QUERY}`, '--format=csv,noheader,nounits']);
    const adapters: GpuAdapter[] = [];
    if (out) {
      for (const line of out.split('\n')) {
        const f = line.split(',').map(s => s.trim());
        if (f.length < 12) { continue; }
        adapters.push({
          id: adapters.length, name: f[1], vendor: 'nvidia', integrated: false,
          util: num(f[2]) ?? 0, engines: {},
          memUtil: num(f[3]), memUsedMB: num(f[4]), memTotalMB: num(f[5]),
          memSharedMB: null, tempC: num(f[6]), powerW: num(f[7]), powerLimitW: num(f[8]),
          coreClockMHz: num(f[9]), memClockMHz: num(f[10]), fanPct: num(f[11]),
          source: 'nvidia-smi'
        });
      }
    }
    const processes: GpuProcess[] = [];
    if (adapters.length > 0) {
      const pout = await this.exec('nvidia-smi',
        ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits']);
      for (const line of pout.split('\n')) {
        const f = line.split(',').map(s => s.trim());
        if (f.length < 3 || !/^\d+$/.test(f[0])) { continue; }
        processes.push({ pid: parseInt(f[0], 10), name: path.basename(f[1]), util: 0, memMB: num(f[2]) ?? 0 });
      }
    }
    return { adapters, processes };
  }

  private collectLinuxSysfs(startId: number): GpuAdapter[] {
    const adapters: GpuAdapter[] = [];
    let cards: string[] = [];
    try { cards = fs.readdirSync('/sys/class/drm').filter(d => /^card\d+$/.test(d)); } catch { return adapters; }
    for (const card of cards) {
      const dev = `/sys/class/drm/${card}/device`;
      const read = (f: string): string | null => {
        try { return fs.readFileSync(path.join(dev, f), 'utf8').trim(); } catch { return null; }
      };
      const vendorId = read('vendor');
      if (vendorId === '0x10de') { continue; } // NVIDIA covered by nvidia-smi
      const isAmd = vendorId === '0x1002';
      const isIntel = vendorId === '0x8086';
      if (!isAmd && !isIntel) { continue; }

      const busy = read('gpu_busy_percent');
      const vramUsed = read('mem_info_vram_used');
      const vramTotal = read('mem_info_vram_total');
      let tempC: number | null = null;
      try {
        const hw = fs.readdirSync(path.join(dev, 'hwmon'));
        if (hw.length > 0) {
          const t = fs.readFileSync(path.join(dev, 'hwmon', hw[0], 'temp1_input'), 'utf8').trim();
          tempC = parseInt(t, 10) / 1000;
        }
      } catch { /* no temp */ }
      let coreClock: number | null = null;
      const sclk = read('pp_dpm_sclk');
      if (sclk) {
        const m = sclk.split('\n').find(l => l.includes('*'));
        const mm = m?.match(/(\d+)\s*Mhz/i);
        if (mm) { coreClock = parseInt(mm[1], 10); }
      }
      adapters.push({
        id: startId + adapters.length,
        name: isAmd ? `AMD GPU (${card})` : `Intel GPU (${card})`,
        vendor: isAmd ? 'amd' : 'intel',
        integrated: isIntel,
        util: busy !== null ? parseFloat(busy) : 0,
        engines: {},
        memUsedMB: vramUsed !== null ? Math.round(parseInt(vramUsed, 10) / 1048576) : null,
        memTotalMB: vramTotal !== null ? Math.round(parseInt(vramTotal, 10) / 1048576) : null,
        memSharedMB: null, memUtil: null, tempC,
        powerW: null, powerLimitW: null, coreClockMHz: coreClock, memClockMHz: null, fanPct: null,
        source: 'sysfs'
      });
    }
    return adapters;
  }

  private loadMacNames(): void {
    cp.execFile('system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 15000 }, (err, stdout) => {
      if (err) { return; }
      try {
        const j = JSON.parse(stdout) as { SPDisplaysDataType?: Array<{ sppci_model?: string; _name?: string }> };
        this.macNames = (j.SPDisplaysDataType ?? []).map(d => d.sppci_model ?? d._name ?? 'GPU');
      } catch { /* ignore */ }
    });
  }

  private async collectMac(): Promise<GpuAdapter[]> {
    const out = await this.exec('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']);
    const adapters: GpuAdapter[] = [];
    if (!out) { return adapters; }
    const blocks = out.split('+-o ').slice(1);
    let i = 0;
    for (const b of blocks) {
      const util = b.match(/"Device Utilization %"\s*=\s*(\d+)/) ?? b.match(/"GPU Activity\(%\)"\s*=\s*(\d+)/);
      const mem = b.match(/"In use system memory"\s*=\s*(\d+)/);
      if (!util && !mem) { continue; }
      adapters.push({
        id: i, name: this.macNames[i] ?? `GPU ${i}`, vendor: 'other', integrated: true,
        util: util ? parseInt(util[1], 10) : 0, engines: {},
        memUsedMB: mem ? Math.round(parseInt(mem[1], 10) / 1048576) : null,
        memTotalMB: null, memSharedMB: null, memUtil: null, tempC: null,
        powerW: null, powerLimitW: null, coreClockMHz: null, memClockMHz: null, fanPct: null,
        source: 'ioreg'
      });
      i++;
    }
    return adapters;
  }
}
