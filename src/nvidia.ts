// NVIDIA telemetry from nvidia-smi.
//
// Focused windows keep one nvidia-smi running in loop mode (-lms), so NVML is
// initialised once instead of spawning a process every sample. Background windows
// poll with a one-shot call instead, so no NVML session stays open on a GPU that
// could otherwise drop into its low-power state.

import cp = require('child_process');
import fs = require('fs');
import path = require('path');
import readline = require('readline');
import type { Adapter } from './gpuService';

/** One nvidia-smi row, as parsed. */
export interface NvRow {
  index: number;
  at: number;
  name: string;
  util: number | null;
  memUtil: number | null;
  memUsedMB: number | null;
  memTotalMB: number | null;
  tempC: number | null;
  powerW: number | null;
  powerLimitW: number | null;
  coreClockMHz: number | null;
  memClockMHz: number | null;
  fanPct: number | null;
  pstate: string | null;
  limits: string[] | null;
  encUtil: number | null;
  decUtil: number | null;
  maxCoreClockMHz: number | null;
  pcie: string | null;
  driver: string | null;
}

const BASE = ['index', 'name', 'utilization.gpu', 'utilization.memory', 'memory.used', 'memory.total',
  'temperature.gpu', 'power.draw', 'power.limit', 'clocks.sm', 'clocks.mem', 'fan.speed'];
// Newer fields. A driver rejects the whole query if it does not know one field, so the
// query is tried with the current name of the clock-limit field, then with its older
// name (it was renamed around the 535 driver branch), then with the basic fields only.
const extra = (reasons: string) => ['pstate', reasons, 'utilization.encoder', 'utilization.decoder',
  'clocks.max.sm', 'pcie.link.gen.current', 'pcie.link.width.current', 'driver_version'];
const EXTRA_COUNT = extra('').length;
const TIERS = [BASE.concat(extra('clocks_event_reasons.active')), BASE.concat(extra('clocks_throttle_reasons.active')), BASE];
// nvmlClocksEventReason* bits from nvml.h. Bit 0x1 (GPU idle) is not a limit and is left out.
const REASONS: [number, string][] = [[0x4, 'power cap'], [0x8, 'HW slowdown'], [0x20, 'thermal (SW)'], [0x40, 'thermal (HW)'],
  [0x80, 'power brake'], [0x200, 'board limit'], [0x400, 'reliability'], [0x10, 'sync boost'],
  [0x2, 'app clocks'], [0x100, 'display clocks']];

// True for -?digits(.digits)?, the only form read as a number. A char-code scan,
// since this runs on every field of every sample.
function plainDecimal(t: string): boolean {
  const n = t.length;
  let i = t.charCodeAt(0) === 45 ? 1 : 0;
  const start = i;
  while (i < n && (t.charCodeAt(i) - 48 >>> 0) < 10) {
    i++;
  }
  if (i === start) {
    return false;
  }
  if (i === n) {
    return true;
  }
  if (t.charCodeAt(i) !== 46) {
    return false;
  }
  const frac = ++i;
  while (i < n && (t.charCodeAt(i) - 48 >>> 0) < 10) {
    i++;
  }
  return i > frac && i === n;
}

function num(v: string | undefined): number | null {
  if (v === undefined) {
    return null;
  }
  const t = v.trim();
  return plainDecimal(t) ? parseFloat(t) : null;
}

function pcie(gen: string | undefined, width: string | undefined): string | null {
  const g = num(gen);
  return g !== null ? `Gen${g} x${num(width) ?? '?'}` : null;
}

function str(v: string | undefined): string | null {
  const t = (v ?? '').trim();
  return t === '' || t.startsWith('[') ? null : t;
}

function limits(v: string | undefined): string[] | null {
  const t = str(v);
  if (!t || !/^0x[0-9a-f]+$/i.test(t)) {
    return null;
  }
  const bits = parseInt(t.slice(-8), 16);
  return REASONS.filter(([b]) => (bits & b) !== 0).map(([, n]) => n);
}

function smiPath(): string | null {
  if (process.platform !== 'win32') {
    // Looked up once, so that a machine without nvidia-smi starts no process for it at
    // all. WSL keeps it in /usr/lib/wsl/lib, which is not always on PATH.
    const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(d => path.isAbsolute(d));
    for (const d of [...dirs, '/usr/lib/wsl/lib']) {
      const p = path.join(d, 'nvidia-smi');
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      }
      catch { /* not here */ }
    }
    return null;
  }
  // Absolute paths only: resolving through PATH would let any user-writable PATH
  // entry substitute its own nvidia-smi.exe.
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const pf = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
  for (const p of [path.join(root, 'System32', 'nvidia-smi.exe'), path.join(pf, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')]) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

export class NvidiaSource {
  private exe: string | null | undefined;
  private tier = 0;
  get fields(): string[] { return TIERS[this.tier]; }
  /** Called with the PID of a long-running nvidia-smi, so it can be cleaned up if this host dies. */
  onSpawn?: (pid: number) => void;
  /** Called whenever a reading has arrived. */
  onRows?: () => void;
  private readonly rows = new Map<number, NvRow>();
  private child: cp.ChildProcess | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stall: ReturnType<typeof setTimeout> | undefined;
  // How long loop mode may take for its first reading before it counts as hung. The
  // limit after that is the much shorter one a reading stays current for.
  private firstReadingMs = 30000;
  private failures = 0;
  private intervalMs = 2000;
  private stream = false;
  private running = false;
  private disabled = false;
  // The field set a run of failures began with, while smaller ones are being tried.
  private fallbackFrom: number | undefined;
  // Bumped by stop(). A one-shot call or a loop-mode child from before a restart checks
  // it, so it cannot carry on as a second loop next to the new one.
  private gen = 0;
  constructor(private readonly log: (m: string) => void) {
  }
  get available(): boolean {
    if (this.exe === undefined) {
      this.exe = smiPath();
    }
    return !!this.exe && !this.disabled;
  }
  /** The nvidia-smi found at the first lookup, for other queries, or null. */
  get command(): string | null {
    return this.available ? this.exe! : null;
  }
  get isRunning(): boolean { return this.running; }
  /** Move to the next, smaller field set; false if already on the basic set. */
  nextFields(): boolean {
    if (this.tier >= TIERS.length - 1) {
      return false;
    }
    this.tier++;
    return true;
  }
  /** Forget the readings, so stale values are never shown for a GPU that is not being read. */
  clear(): void {
    this.rows.clear();
  }
  start(intervalMs: number, stream: boolean): void {
    if (!this.available) {
      return;
    }
    if (this.running && intervalMs === this.intervalMs && stream === this.stream) {
      return;
    }
    this.stop();
    this.running = true;
    this.intervalMs = intervalMs;
    this.stream = stream;
    this.run();
  }
  stop(): void {
    this.gen++;
    if (this.child) {
      this.onSpawn?.(0);
    }
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.stall) {
      clearTimeout(this.stall);
      this.stall = undefined;
    }
    if (this.child) {
      const c = this.child;
      this.child = undefined;
      try { c.kill(); } catch { /* gone */ }
    }
  }
  /** Rows no older than maxAgeMs, by GPU index. */
  latest(maxAgeMs: number): NvRow[] {
    const now = Date.now();
    return Array.from(this.rows.values()).filter(r => now - r.at <= maxAgeMs).sort((a, b) => a.index - b.index);
  }
  private run(): void {
    if (this.stream) {
      this.spawnStream();
    }
    else {
      this.poll();
    }
  }
  args(): string[] {
    return [`--query-gpu=${this.fields.join(',')}`, '--format=csv,noheader,nounits'];
  }
  private spawnStream(): void {
    const child = cp.spawn(this.exe!, [...this.args(), '-lms', String(this.intervalMs)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    if (child.pid) {
      this.onSpawn?.(child.pid);
    }
    let err = '';
    let got = false;
    let stalled = false;
    child.stderr!.on('data', d => { if (err.length < 2000) { err += d; } });
    const rl = readline.createInterface({ input: child.stdout! });
    const gen = this.gen;
    // Loop mode gives a reading every interval. One that has given none for as long as
    // a reading stays current (three intervals and 5 s) is hung, in NVML or the driver,
    // and would otherwise be left running with nothing shown. It is stopped, and its
    // exit is then retried like any other. One that cannot even be stopped is not
    // replaced, so hung ones never pile up. The first reading gets longer: starting
    // NVML can take many seconds on a GPU that is waking up or a busy machine.
    const stallMs = this.intervalMs * 3 + 5000;
    let stall!: ReturnType<typeof setTimeout>;
    const arm = (ms: number) => {
      const t = setTimeout(() => {
        if (this.stall === t) {
          this.stall = undefined;
        }
        if (this.child === child) {
          stalled = true;
          err += `no reading for ${Math.round(ms / 1000)} s\n`;
          try { child.kill(); } catch { /* gone */ }
        }
      }, ms);
      stall = t;
      this.stall = t;
    };
    arm(Math.max(this.firstReadingMs, stallMs));
    rl.on('line', line => {
      if (gen !== this.gen) {
        return;
      }
      if (this.parse(line)) {
        if (got) {
          stall.refresh();
        }
        else {
          clearTimeout(stall);
          arm(stallMs);
        }
        got = true;
        this.failures = 0;
        this.fallbackFrom = undefined;
        this.onRows?.();
      }
      else if (err.length < 2000) {
        err += line + '\n';
      }
    });
    let ended = false;
    const onEnd = (code: number | string | null | undefined) => {
      if (ended) {
        return;
      }
      ended = true;
      rl.close();
      clearTimeout(stall);
      if (this.stall === stall) {
        this.stall = undefined;
      }
      if (this.child !== child) {
        return;
      }
      this.child = undefined;
      if (this.running && !this.disabled) {
        this.retry(err, got, code, stalled);
      }
    };
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') {
        this.disabled = true;
      }
      err += e.message;
      // A process that could not be created at all (EACCES, EAGAIN under load) reports
      // only 'error', never 'exit', and would otherwise never be tried again.
      if (child.pid === undefined) {
        onEnd(e.code);
      }
    });
    child.on('exit', code => onEnd(code));
  }
  private poll(): void {
    const gen = this.gen;
    cp.execFile(this.exe!, this.args(), { timeout: 10000, windowsHide: true, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
      if (!this.running || gen !== this.gen) {
        return;
      }
      if (e) {
        if (e.code === 'ENOENT') {
          this.disabled = true;
          return;
        }
        this.retry(`${stdout}\n${stderr}`, false, e.code);
        return;
      }
      let got = false;
      for (const line of stdout.split('\n')) {
        got = this.parse(line) || got;
      }
      if (!got) {
        this.retry(stdout, false, 0);
        return;
      }
      this.failures = 0;
      this.fallbackFrom = undefined;
      this.onRows?.();
      this.timer = setTimeout(() => { this.timer = undefined; if (this.running) { this.poll(); } }, this.intervalMs);
    });
  }
  private retry(err: string, got: boolean, code: number | string | null | undefined, stalled = false): void {
    if (!got) {
      // No usable row at all with this field set: whatever the reason, try a smaller one.
      // Except for a loop stopped for hanging, which says nothing about the fields it was
      // asked for (NVML or the driver did not answer at all): that is a plain failure.
      const from = this.tier;
      if (!stalled && this.nextFields()) {
        this.fallbackFrom ??= from;
        this.log(`nvidia-smi gave no data${err ? ` (${err.trim().slice(0, 160)})` : ''}; trying a smaller field set`);
        this.timer = setTimeout(() => { this.timer = undefined; if (this.running) { this.run(); } }, 0);
        return;
      }
      // The basic set failed as well, or a set hung, so the fields were not the cause (no
      // driver yet, a GPU waking up, a process that could not start). Keeping a smaller set
      // would lose the extra fields for the rest of the session; the next attempt asks
      // for the set these failures began with.
      if (this.fallbackFrom !== undefined) {
        this.tier = this.fallbackFrom;
      }
    }
    this.fallbackFrom = undefined;
    this.failures++;
    const delay = Math.min(5000 * 2 ** (this.failures - 1), 300000);
    this.log(`nvidia-smi exited (code ${code ?? '?'}); retrying in ${Math.round(delay / 1000)} s${err ? `: ${err.trim().slice(0, 200)}` : ''}`);
    this.timer = setTimeout(() => { this.timer = undefined; if (this.running) { this.run(); } }, delay);
  }
  parse(line: string): boolean {
    const f = line.split(',');
    if (f.length < BASE.length) {
      return false;
    }
    const index = num(f[0]);
    if (index === null) {
      return false;
    }
    const ext = f.length >= BASE.length + EXTRA_COUNT;
    this.rows.set(index, {
      index, at: Date.now(), name: f[1].trim(),
      util: num(f[2]), memUtil: num(f[3]), memUsedMB: num(f[4]), memTotalMB: num(f[5]),
      tempC: num(f[6]), powerW: num(f[7]), powerLimitW: num(f[8]),
      coreClockMHz: num(f[9]), memClockMHz: num(f[10]), fanPct: num(f[11]),
      pstate: ext ? str(f[12]) : null,
      limits: ext ? limits(f[13]) : null,
      encUtil: ext ? num(f[14]) : null,
      decUtil: ext ? num(f[15]) : null,
      maxCoreClockMHz: ext ? num(f[16]) : null,
      pcie: ext ? pcie(f[17], f[18]) : null,
      driver: ext ? str(f[19]) : null
    });
    return true;
  }
}

const NV_KEYS = ['memUtil', 'tempC', 'powerW', 'powerLimitW', 'coreClockMHz', 'memClockMHz', 'fanPct',
  'pstate', 'limits', 'encUtil', 'decUtil', 'maxCoreClockMHz', 'pcie', 'driver'] as const;

function norm(s: unknown): string {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Attach nvidia-smi rows to NVIDIA adapters, matching by name and then by order.
 * Utilization stays the counter value (busiest engine, as Task Manager shows it);
 * NVML's own figure is kept as nvmlUtil, and used when no counter value exists yet.
 */
export function mergeNvidia(adapters: Adapter[], rows: NvRow[]): void {
  if (!rows.length) {
    return;
  }
  const used = new Set<number>();
  const free = (r: NvRow) => !used.has(r.index);
  for (const a of adapters) {
    if (a.vendor !== 'nvidia') {
      continue;
    }
    const n = norm(a.name);
    const r = rows.find(x => free(x) && norm(x.name) === n)
      ?? rows.find(x => free(x) && (n.includes(norm(x.name)) || norm(x.name).includes(n)))
      ?? rows.find(free);
    if (!r) {
      continue;
    }
    used.add(r.index);
    for (const k of NV_KEYS) {
      (a as any)[k] = r[k] ?? null;
    }
    a.nvmlUtil = r.util;
    if (a.util === null || a.util === undefined) {
      a.util = r.util;
    }
    if (r.memUsedMB !== null) {
      a.memUsedMB = r.memUsedMB;
    }
    if (r.memTotalMB !== null) {
      a.memTotalMB = r.memTotalMB;
    }
    a.nvidia = true;
  }
}

export function rowToAdapter(r: NvRow, id: number): Adapter {
  const a: Adapter = {
    id, name: r.name, vendor: 'nvidia', integrated: false, util: r.util, engines: {},
    memUsedMB: r.memUsedMB, memTotalMB: r.memTotalMB, memSharedMB: null, memSharedTotalMB: null
  };
  for (const k of NV_KEYS) {
    (a as any)[k] = r[k] ?? null;
  }
  a.nvmlUtil = r.util;
  a.nvidia = true;
  return a;
}
