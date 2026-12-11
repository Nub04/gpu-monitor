// Resolves what is behind vmwp.exe.
//
// Windows attributes all GPU work of a WSL 2 distribution to the VM worker process,
// so the process table shows "vmwp" instead of the program actually using the GPU.
// This lists the running distributions and, inside each, the processes holding
// /dev/dxg (the GPU paravirtualization device every D3D12, DirectML and CUDA client
// in WSL opens). Only running distributions are queried, so WSL is never started,
// and only while the dashboard is open and the VM is using the GPU.

//
// When the extension itself runs inside WSL (installed only there, or moved there with
// remote.extensionKind; a local install runs on Windows even in a WSL window), DxgScanner
// finds the same processes directly in /proc, since nvidia-smi does not list compute
// processes in WSL.

import cp = require('child_process');
import fs = require('fs');
import path = require('path');
import { performance } from 'perf_hooks';
import type { ProcessRow, Snapshot } from './gpuService';

/** A Linux process found inside a distribution. */
export interface WslProcess {
  pid: number;
  name: string;
  title: string;
  detail: string | null;
  memMB: number | null;
  /** Start time from /proc/<pid>/stat, checked again before the process is ended. */
  start: string | null;
}

interface Distro {
  name: string;
  procs: WslProcess[];
}

export const LOOKUP_SCRIPT = [
  'for p in $(find /proc/[0-9]*/fd -maxdepth 1 -lname /dev/dxg 2>/dev/null | cut -d/ -f3 | sort -un); do',
  '  [ -r /proc/$p/comm ] || continue',
  // Control characters become spaces: a tab or newline in a process name or argument
  // must not be able to forge another row. The NULs between the command line's
  // arguments are kept, as \037 (which the first tr has already taken out of the
  // arguments themselves), so that parse() sees the real argument list.
  '  c=$(tr "\\001-\\037" " " < /proc/$p/comm 2>/dev/null)',
  '  a=$(tr "\\001-\\037" " " < /proc/$p/cmdline 2>/dev/null | tr "\\000" "\\037" | cut -c1-240)',
  // Field 22, counted after the name, which can hold spaces and parentheses.
  '  t=$(sed "s/.*) //" /proc/$p/stat 2>/dev/null | cut -d" " -f20)',
  '  printf "P\\t%s\\t%s\\t%s\\t%s\\n" "$p" "$t" "$c" "$a"',
  'done',
  's=$(command -v nvidia-smi 2>/dev/null); [ -z "$s" ] && [ -x /usr/lib/wsl/lib/nvidia-smi ] && s=/usr/lib/wsl/lib/nvidia-smi',
  '[ -n "$s" ] && "$s" --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null | sed "s/^/M,/"',
  'exit 0',
  ''
].join('\n');

// Distribution names are passed to wsl.exe as an argument, so only plain names are used.
const DISTRO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROW = /^P\t(\d{1,10})\t(\d{0,20})\t([^\t]{0,64})\t([^\t]*)$/;

// Ends $1 only if it still has the start time $2 that the dashboard listed, so a PID
// that has been reused inside the distribution is refused. Exit code 3: gone.
export const KILL_SCRIPT = [
  't=$(sed "s/.*) //" /proc/"$1"/stat 2>/dev/null | cut -d" " -f20)',
  '[ -n "$t" ] && [ "$t" = "$2" ] || exit 3',
  'kill -TERM "$1"',
  ''
].join('\n');
const INTERPRETERS = new Set(['python', 'python3', 'node', 'java', 'ruby', 'perl', 'php', 'bash', 'sh', 'deno', 'bun', 'julia', 'lua']);

function wslExe(): string | null {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const p = path.join(root, 'System32', 'wsl.exe');
  return fs.existsSync(p) ? p : null;
}

function decode(buf: Buffer): string {
  // wsl.exe writes UTF-16LE unless WSL_UTF8 is honoured (newer builds).
  const text = buf.length > 1 && buf.indexOf(0) !== -1 ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

function run(exe: string, args: string[], input: string, timeoutMs: number): Promise<{ code: number; out: Buffer }> {
  return new Promise(resolve => {
    let out: Buffer[] = [];
    let size = 0;
    let done = false;
    const child = cp.spawn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } });
    const finish = (code: number) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out) });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(-1); }, timeoutMs);
    child.stdout.on('data', d => { if (size < 262144) { out.push(d); size += d.length; } });
    child.on('error', () => finish(-1));
    child.on('close', code => finish(code ?? -1));
    child.stdin.on('error', () => { });
    child.stdin.end(input ?? '');
  });
}

/**
 * Characters a process name or path must not carry into the table, a dialog or the log:
 * C0 and C1 controls and DEL (a tab or newline must not be able to forge another row or
 * log line), the line and paragraph separators, and the marks and embeddings that change
 * the direction of text (which can make one name read as another).
 */
export const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

/**
 * Name and detail for a Linux process from its comm and cmdline (arguments separated by
 * NULs), with the rules of LOOKUP_SCRIPT: comm is cut at 64 characters and the command
 * line at 240, UNSAFE_CHARS within a name or argument become spaces, and only label()'s
 * short detail is kept of it. null without a name. Used for the rows read by wsl.exe and
 * for the ones read from /proc inside WSL, so both follow the same rules.
 */
export function procLabel(comm: string, cmdline: string): { name: string; detail: string | null } | null {
  const c = comm.replace(UNSAFE_CHARS, ' ').trim().slice(0, 64);
  if (!c) {
    return null;
  }
  const args = cmdline.slice(0, 240).split('\0').map(a => a.replace(UNSAFE_CHARS, ' ').trim()).filter(Boolean);
  // A process that wrote its command line as one string ("nginx: master process ...")
  // has no argument list left: its words stand in for one.
  return label(c, args.length === 1 ? args[0].split(/\s+/) : args);
}

/**
 * Interpreter options after which the program's code itself follows, not a file: -c, -e,
 * -p, alone or among other one-letter options (bash -lc, node -pe, python3 -uc), and
 * --eval or --print.
 */
const INLINE_CODE = /^(--eval|--print)(=|$)|^-[A-Za-z]*[cep][A-Za-z]*$/;
/**
 * Per interpreter, the options whose next argument is code or a library rather than the
 * script, alone or ending a cluster: perl's and julia's -E (code), php's -r (code), and
 * node's and ruby's -r (a library), with node's long forms of it: --require, --import,
 * --loader and --experimental-loader. Other interpreters' -E or -r take no argument
 * (python -E) or are not these options, and java -jar names the program itself. Another
 * option's value is passed over only when it is no script file name (SCRIPT_NAME).
 */
const CODE_ARG: Record<string, RegExp> = {
  perl: /^-[A-Za-z]*E$/,
  julia: /^-[A-Za-z]*E$/,
  php: /^-[A-Za-z]*r$/,
  node: /^-[A-Za-z]*r$|^--(require|import|loader|experimental-loader)$/,
  ruby: /^-[A-Za-z]*r$/
};
/**
 * A detail shown for an interpreter: a script file name with a known script extension
 * (train.py, app.js, run.pl, app.jar), without spaces, quotes, = or the like, so that an
 * option's value such as a key is not taken for one. It is cut at 60.
 */
const SCRIPT_NAME = /^[A-Za-z0-9_@+][A-Za-z0-9_@+.-]{0,200}\.(py|pyw|js|mjs|cjs|ts|mts|pl|php|rb|jl|r|R|sh|bash|lua|tcl|ps1|jar|java)$/;
/** A module run with -m, such as http.server. */
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,254}$/;

function label(comm: string, argv: string[]): { name: string; detail: string | null } {
  const base = (s: string) => s.replace(/^.*\//, '');
  const exe = argv.length ? base(argv[0]) : comm;
  // A versioned binary is still that interpreter: python3.12, perl5.36, node-26.
  const key = exe.replace(/[-_]?\d+(\.\d+)*$/, '');
  if (INTERPRETERS.has(exe) || INTERPRETERS.has(key)) {
    // Only a script file name with an extension, or a module after -m. Code given on the
    // command line can hold anything, keys included, and an option's argument is not the
    // program, so neither is shown; without a script name there is no detail.
    const codeArg = CODE_ARG[key] ?? CODE_ARG[exe];
    for (let i = 1; i < argv.length; i++) {
      if (INLINE_CODE.test(argv[i])) {
        return { name: comm || exe, detail: null };
      }
      if (argv[i] === '-m') {
        const mod = argv[i + 1];
        return { name: comm || exe, detail: mod && MODULE_NAME.test(mod) ? `-m ${mod}`.slice(0, 60) : null };
      }
      if (codeArg?.test(argv[i])) {
        i++;
        continue;
      }
      if (!argv[i].startsWith('-')) {
        const file = base(argv[i]);
        if (SCRIPT_NAME.test(file)) {
          return { name: comm || exe, detail: file.slice(0, 60) };
        }
      }
    }
    return { name: comm || exe, detail: null };
  }
  // Other programs: only a leading sub-command such as "serve". Full argument lists can
  // hold tokens and paths, so they are not shown.
  const sub = argv[1] && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(argv[1]) ? argv[1] : null;
  return { name: comm || exe, detail: sub };
}

export class WslResolver {
  private readonly exe: string | null;
  private at = 0;
  private inflight = false;
  private result: { running: string[]; distros: Distro[] } = { running: [], distros: [] };
  /** 'off', 'user' (the distribution's default user) or 'root' (also sees other users' processes). */
  lookup: 'off' | 'user' | 'root' = 'user';
  constructor(private readonly log: (m: string) => void) {
    this.exe = process.platform === 'win32' ? wslExe() : null;
  }
  /**
   * Annotate the vmwp row of a process-detail snapshot with the Linux processes behind
   * it. vmwp.exe is the worker of any Hyper-V VM (WSL, Docker Desktop, Windows Sandbox),
   * so the row is only called WSL when the lookup found GPU clients in a distribution.
   *
   * The lookup runs wsl.exe inside each running distribution, which counts as activity
   * and would keep an otherwise idle distribution from shutting down. It therefore runs
   * only while the VM is doing GPU work, and no more often than minAgeMs.
   */
  apply(snap: Snapshot, minAgeMs: number): void {
    if (!this.exe || !snap.procDetail || this.lookup === 'off') {
      return;
    }
    let host: ProcessRow | undefined;
    for (const p of snap.processes) {
      if (String(p.name).toLowerCase() === 'vmwp' && (!host || p.util! > host.util! || (p.util === host.util && p.memMB! > host.memMB!))) {
        host = p;
      }
    }
    if (!host) {
      return;
    }
    if (host.util! >= 1 && !this.inflight && Date.now() - this.at >= minAgeMs) {
      this.refresh();
    }
    const withGpu = this.result.distros.filter(d => d.procs.length);
    if (Date.now() - this.at > Math.max(90000, minAgeMs * 3) || withGpu.length === 0) {
      return;
    }
    host.title = 'WSL 2';
    host.detail = withGpu.map(d => d.name).join(', ');
    host.children = [];
    for (const d of withGpu) {
      for (const c of d.procs) {
        host.children.push({ ...c, distro: d.name });
      }
    }
  }
  private async refresh(): Promise<void> {
    this.inflight = true;
    try {
      const list = await run(this.exe!, ['-l', '--running', '-q'], '', 4000);
      const running = list.code === 0
        ? decode(list.out).split(/\r?\n/).map(s => s.replace(/\0/g, '').trim()).filter(s => DISTRO.test(s) && s !== 'docker-desktop-data')
        : [];
      const distros: Distro[] = [];
      const user = this.lookup === 'root' ? ['-u', 'root'] : [];
      for (const name of running.slice(0, 6)) {
        const r = await run(this.exe!, ['-d', name, ...user, '-e', 'sh', '-s'], LOOKUP_SCRIPT, 6000);
        distros.push({ name, procs: r.code === 0 ? this.parse(decode(r.out)) : [] });
      }
      this.result = { running, distros };
    }
    catch (e: any) {
      this.log(`WSL lookup failed: ${e?.message ?? e}`);
    }
    finally {
      this.at = Date.now();
      this.inflight = false;
    }
  }
  parse(text: string): WslProcess[] {
    const procs = new Map<number, WslProcess>();
    const mem = new Map<number, number>();
    for (const line of text.split('\n')) {
      const m = ROW.exec(line);
      if (m) {
        const n = parseInt(m[1], 10);
        const l = procLabel(m[3], m[4].replace(/\x1f/g, '\0'));
        if (n > 0 && l) {
          procs.set(n, { pid: n, name: l.name, title: l.name, detail: l.detail, memMB: null, start: m[2] || null });
        }
      }
      else if (/^M,\s*\d{1,10},\s*\d{1,7}\s*$/.test(line)) {
        const f = line.split(',');
        mem.set(parseInt(f[1], 10), parseInt(f[2], 10));
      }
    }
    for (const [pid, m] of mem) {
      const p = procs.get(pid);
      if (p) {
        p.memMB = m;
      }
    }
    return Array.from(procs.values()).sort((a, b) => (b.memMB ?? 0) - (a.memMB ?? 0) || a.pid - b.pid).slice(0, 20);
  }
  /** End a process inside a distribution (the dashboard confirms first). */
  kill(distro: string, pid: number, start: unknown): Promise<void> {
    if (!this.exe || !DISTRO.test(String(distro)) || !(pid > 1)) {
      return Promise.reject(new Error('WSL is not available'));
    }
    if (!/^\d{1,20}$/.test(String(start ?? ''))) {
      return Promise.reject(new Error('this process cannot be ended from here'));
    }
    return run(this.exe, ['-d', distro, '-e', 'sh', '-s', String(pid | 0), String(start)], KILL_SCRIPT, 5000).then(r => {
      if (r.code === 3) {
        throw new Error('it is no longer running');
      }
      if (r.code === 1) {
        // kill itself failed, which for a listed process means it belongs to another
        // user: the list can be read as root, but the kill runs as the default user.
        throw new Error('it was not permitted, or it exited just now. It may belong to another user in the distribution');
      }
      if (r.code !== 0) {
        throw new Error(`kill exited with code ${r.code}`);
      }
    });
  }
}

/**
 * Start time of a Linux process (field 22 of /proc/<pid>/stat, in clock ticks since
 * boot), or null. With the PID it names one process: a reused PID has a later start.
 */
export function linuxStart(pid: number, root = '/proc'): string | null {
  try {
    // The name in field 2 can hold spaces and parentheses, so fields are counted from
    // the last ')'.
    const stat = fs.readFileSync(`${root}/${pid | 0}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return /^\d+$/.test(f[19] ?? '') ? f[19] : null;
  }
  catch {
    return null;
  }
}

/** The first max bytes of a file, so that a command line of megabytes is not read whole. */
function readHead(file: string, max: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(max);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, max, 0));
  }
  finally {
    fs.closeSync(fd);
  }
}

const pause = () => new Promise<void>(r => setImmediate(r));

/**
 * The longest fd list read in one call (see DxgScanner.walk). Listing 4,096 entries of
 * /proc/<pid>/fd took about 2 ms on WSL2; longer lists are read entry by entry.
 */
export const FD_LIST_MAX = 4096;

/**
 * The processes holding /dev/dxg open, read from /proc when the extension itself runs
 * inside WSL (installed only there, or by remote.extensionKind). nvidia-smi lists no
 * compute processes there, so without this the process table would stay empty while
 * programs use the GPU.
 * WSL gives no per-process GPU memory or load, so the rows carry neither.
 *
 * Cost: everything runs in the extension host, with no shell and no child process. The
 * walk reads each PID's fd directory, and the links in it until the first /dev/dxg; a
 * directory it may not read (another user's process) ends that PID at once, and so does
 * any error, such as a process that exits during the walk. Kernel threads have no open
 * files, so they end with one empty directory read (and as the user they are not even
 * readable). Only for the processes found are comm, cmdline (its first 1 KB), stat and
 * the exe link read. Reads are synchronous, in slices of about sliceMs with a
 * setImmediate between them; a slice ends after the read that passes sliceMs, so it can
 * run a little longer (3.6 ms at most in bench/poll-cost.js with 1112 processes). An fd
 * folder of up to FD_LIST_MAX entries is listed in one call; a larger one is read entry
 * by entry, with the slice check every 32 entries. The count is the folder's size, which
 * Linux gives from 6.2 on; on an older kernel, which gives 0, FDSize from status (the
 * size of the file table) stands in for it, so a large list is read entry by entry there
 * too. Nothing is kept between scans; the
 * caller keeps the rows it shows.
 */
/**
 * FDSize from /proc/<pid>/status: the size of the process's file table, at least its
 * number of open files. 0 when it cannot be read.
 */
function fdTableSize(dir: string): number {
  try {
    const m = /^FDSize:\s*(\d{1,10})\s*$/m.exec(fs.readFileSync(`${dir}/status`, 'latin1'));
    return m ? parseInt(m[1], 10) : 0;
  }
  catch {
    return 0;
  }
}

export class DxgScanner {
  /** Where /proc is mounted. A field, so that tests can use a fake one. */
  root = DXG_DEFAULTS.root;
  /** The GPU paravirtualization device. A field, for the same reason. */
  dev = DXG_DEFAULTS.dev;
  /** Whether the extension runs inside WSL. Decided at the first scan, unless set. */
  inside: boolean | undefined;
  /** 'off' (no scan), 'user' (own processes only) or 'root' (all this process may read). */
  lookup: 'off' | 'user' | 'root' = 'user';
  /** The longest the walk holds the event loop before it yields (ms). */
  sliceMs = 2;
  /** The effective user ID; tests set another one. */
  uid: number = typeof process.getuid === 'function' ? process.getuid() : -1;
  private gen = 0;
  private running = false;

  /**
   * Inside WSL: /dev/dxg exists, and the kernel is WSL's ("microsoft" in its release, as
   * in "<version>-microsoft-standard-WSL2") or WSL set WSL_DISTRO_NAME. A Linux machine with
   * a /dev/dxg of its own is not taken for WSL without one of those markers.
   */
  isInside(): boolean {
    if (this.inside === undefined) {
      let release = '';
      try {
        release = fs.readFileSync(`${this.root}/sys/kernel/osrelease`, 'utf8');
      }
      catch { /* not Linux, or no /proc */ }
      this.inside = process.platform === 'linux' && fs.existsSync(this.dev)
        && (/microsoft|wsl/i.test(release) || !!process.env.WSL_DISTRO_NAME);
    }
    return this.inside;
  }
  /** Whether a scan is running. */
  get busy(): boolean { return this.running; }
  /** Stop a running scan at its next slice; it then returns undefined. */
  abort(): void {
    this.gen++;
  }
  /**
   * The processes holding /dev/dxg, at most max of them, in PID order. undefined when
   * nothing was scanned: a scan is already running (the caller skips this one), the
   * lookup is off, the extension is not inside WSL, or the scan was aborted.
   */
  async scan(max = 200): Promise<ProcessRow[] | undefined> {
    if (this.running || this.lookup === 'off' || !this.isInside()) {
      return undefined;
    }
    this.running = true;
    const gen = this.gen;
    try {
      const found = await this.walk(gen);
      if (!found) {
        return undefined;
      }
      const rows: ProcessRow[] = [];
      let t = performance.now();
      for (const pid of found) {
        if (rows.length >= max) {
          break;
        }
        if (performance.now() - t >= this.sliceMs) {
          await pause();
          if (gen !== this.gen) {
            return undefined;
          }
          t = performance.now();
        }
        const row = this.describe(pid);
        if (row) {
          rows.push(row);
        }
      }
      return gen === this.gen ? rows : undefined;
    }
    finally {
      this.running = false;
    }
  }
  /** The PIDs whose fd directory holds a link to the device, or undefined when aborted. */
  private async walk(gen: number): Promise<number[] | undefined> {
    let names: string[];
    try {
      names = fs.readdirSync(this.root);
    }
    catch {
      return [];
    }
    // As root, 'user' means root's own processes, which needs the owner of each PID. As
    // any other user, the fd directories of other users' processes cannot be read anyway.
    const own = this.lookup === 'user' && this.uid === 0;
    const found: number[] = [];
    let t = performance.now();
    for (const name of names) {
      if (!/^\d{1,10}$/.test(name)) {
        continue;
      }
      if (performance.now() - t >= this.sliceMs) {
        await pause();
        if (gen !== this.gen) {
          return undefined;
        }
        t = performance.now();
      }
      const dir = `${this.root}/${name}`;
      if (own) {
        try {
          if (fs.statSync(dir).uid !== this.uid) {
            continue;
          }
        }
        catch {
          continue;
        }
      }
      // The fd folder's size is the number of open files (Linux 6.2 and later). Older
      // kernels give 0; there FDSize from status, the size of the process's file table
      // and so at least its number of open files, is the bound. Up to FD_LIST_MAX the list is read in one call: fs.opendirSync would
      // allow stopping partway, but its directory handles, tracked by the garbage
      // collector, made V8 grow its young generation to about 50 MB over repeated scans.
      // A longer list (a process with up to a million files) is read entry by entry
      // through one handle, closed in the finally below, so the walk can yield within it.
      let fds: string[] | undefined;
      let handle: fs.Dir | undefined;
      try {
        const size = fs.statSync(`${dir}/fd`).size || fdTableSize(dir);
        if (size > FD_LIST_MAX) {
          handle = fs.opendirSync(`${dir}/fd`, { bufferSize: 128 });
        }
        else {
          fds = fs.readdirSync(`${dir}/fd`);
        }
      }
      catch {
        // EACCES (another user's process) or ENOENT (gone): this PID ends here.
        continue;
      }
      try {
        for (let k = 0; ; k++) {
          // A process with thousands of files yields within its own list too.
          if ((k & 31) === 31 && performance.now() - t >= this.sliceMs) {
            await pause();
            if (gen !== this.gen) {
              return undefined;
            }
            t = performance.now();
          }
          let fd: string | undefined;
          try {
            fd = fds ? fds[k] : handle!.readSync()?.name;
          }
          catch {
            break;
          }
          if (fd === undefined) {
            break;
          }
          let link: string;
          try {
            link = fs.readlinkSync(`${dir}/fd/${fd}`);
          }
          catch (e: any) {
            // ENOENT: this file was closed after the list was read; the others may still
            // be open. Any other error (the process is gone or may not be read) ends it.
            if (e?.code === 'ENOENT') {
              continue;
            }
            break;
          }
          if (link === this.dev) {
            found.push(Number(name));
            break;
          }
        }
      }
      finally {
        try {
          handle?.closeSync();
        }
        catch { /* already closed */ }
      }
    }
    // /proc lists PIDs in order; another file system may not.
    return found.sort((a, b) => a - b);
  }
  /** A table row for a process found holding the device, or null if it is gone. */
  private describe(pid: number): ProcessRow | null {
    const dir = `${this.root}/${pid}`;
    const label = readProcLabel(pid, this.root);
    const start = linuxStart(pid, this.root);
    if (!label || !start) {
      return null;
    }
    // The program file, which the dashboard compares with VS Code's own before it ends
    // anything. A file replaced while it runs (an updated VS Code server) reads
    // "<path> (deleted)".
    let file: string | null = null;
    try {
      file = fs.readlinkSync(`${dir}/exe`).replace(/ \(deleted\)$/, '');
    }
    catch { /* not readable */ }
    return { pid, name: label.name, title: label.name, detail: label.detail, path: file, util: null, memMB: null, sharedMB: null, gpu: null, start };
  }
}

/** Where new scanners look. The tests point these away from the real /proc. */
export const DXG_DEFAULTS = { root: '/proc', dev: '/dev/dxg' };

/**
 * Name and detail for the Linux process pid, from its comm and the first 1 KB of its
 * cmdline under root, by procLabel's rules. Used for the rows the /proc scan finds and
 * for the detail of the ones nvidia-smi lists, so a detail is the same whichever source
 * found the row. null
 * when they cannot be read (another user's process, or one that is gone) or give no name.
 */
export function readProcLabel(pid: number, root = '/proc'): { name: string; detail: string | null } | null {
  const dir = `${root}/${pid | 0}`;
  try {
    return procLabel(fs.readFileSync(`${dir}/comm`, 'utf8'), readHead(`${dir}/cmdline`, 1024));
  }
  catch {
    return null;
  }
}
