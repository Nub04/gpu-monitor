'use strict';
// A simulated day of use, replayed in rounds against the built extension (out/), to find
// memory or resources that grow with use or stay held after use. It runs under plain
// Node with the tests' vscode stand-in and fake nvidia-smi (test/support), not in VS Code,
// and starts no real GPU tool. It is not part of npm test, and the package leaves out
// this folder.
//
//   npm run soak [-- options]          (compiles first)
//   node --expose-gc scripts/soak.js [options]
//   GPU_MONITOR_OUT=<folder> ...       another build of out/, as for the tests
//
//   --variants a,b       days to replay: linux, helper, idle, idle-helper (default: all)
//   --rounds <n>         rounds for linux and helper (default 200); with far fewer, the
//                        heap is still warming up in the second half and can fail
//   --idle-rounds <n>    rounds for idle and idle-helper (default 72)
//   --no-footprint       skip the heap after activation, after first use and after close
//   --out <file>         also write the results as JSON
//   --median <files>     print the median of earlier --out files, run nothing
//   --plant-leak         self-check: every round keep twice the heap limit, a listener and
//                        an interval, and every 20 rounds a process; the run must then fail
//
// Days:
//   linux        this machine's own path: nvidia-smi (the fake one) in loop mode while
//                focused and one-shot calls in the background, and as inside WSL the
//                scan for processes holding /dev/dxg, over a fake /proc whose holders
//                change every round (the run fails if none is ever listed).
//   helper       the Windows path, through stand-ins for gpumon.exe, the helper built on
//                the machine, the PowerShell collector and wsl.exe, as the tests drive it.
//   idle         linux, with an idle stretch every round: throttled in the background,
//                nothing visible (no collector), or the dashboard in a background tab.
//   idle-helper  helper, with the same idle stretches plus pause on battery, and an idle
//                GPU whose sensors are paused.
// Every round of linux and helper opens the dashboard, shows its process table, hides it
// and shows it again, and closes it. Rounds also lose and regain focus, change settings,
// pause and resume, run Restart Collector, end a listed process (only stand-ins), kill
// the collector so that it is restarted, and (helper) make the bundled helper fail so
// that the next collector takes over. Short settings stand in for the long delays: 50 ms
// before throttling instead of 15 s, a 1 s background interval instead of 30 s.
//
// After each round: forced GC, then heap used, external memory, array buffers, timers,
// other handles, child processes not exited, processes left in the process group,
// listeners on the stand-in, commands, the extension's tables and the extension's
// entries in require.cache. For each: first, median and last value, and the slope per
// round over the second half (least squares), so warm-up does not count. A measure whose
// slope is above its limit grows; the exit code is then 1.
//
// Limits (see MEASURES), set from five runs with Node 26 on Linux, each about twice the
// largest slope seen: heap used 3 KB per round (5 KB on the idle days, whose second
// half is only 36 rounds), old space 0.5 KB, and 0.02 per round for the counts (one
// more every 50 rounds). Heap used still rises by 1 to 3 KB per round in those runs:
// heap snapshots taken halfway and at the end show V8's compiled code and its metadata
// growing while the extension's objects, arrays and strings stay the same, so heap used
// is checked loosely and old space, where a leak of objects lands, tightly.

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');

const ROOT = path.resolve(__dirname, '..');
// The built extension, as test/support/load.js finds it.
const OUT = path.resolve(process.env.GPU_MONITOR_OUT || path.join(ROOT, 'out'));
const RID = process.arch === 'arm64' ? 'win-arm64' : 'win-x64';
const realSetTimeout = setTimeout;
const sleep = (ms) => new Promise(r => realSetTimeout(r, ms));

// ---------------------------------------------------------------- measures

/**
 * What is recorded after each round. limit: the largest slope per round (in the raw
 * unit: bytes or a count) that still counts as flat, for every day or per day ('*' for
 * the others). null: shown, not checked.
 */
const MEASURES = [
  { key: 'heapUsed', label: 'heap used', unit: 'KB', div: 1024, limit: { '*': 3072, idle: 5120, 'idle-helper': 5120 } },
  { key: 'external', label: 'external memory', unit: 'KB', div: 1024, limit: 1024 },
  { key: 'arrayBuffers', label: 'array buffers', unit: 'KB', div: 1024, limit: 1024 },
  { key: 'rss', label: 'resident set', unit: 'MB', div: 1048576, limit: null },
  { key: 'oldSpace', label: '  of the heap: old space', unit: 'KB', div: 1024, limit: 512 },
  { key: 'codeSpace', label: '  of the heap: compiled code', unit: 'KB', div: 1024, limit: null },
  { key: 'trustedSpace', label: '  of the heap: bytecode and metadata', unit: 'KB', div: 1024, limit: null },
  { key: 'timeouts', label: 'timeouts pending (extension)', limit: 0.02 },
  { key: 'intervals', label: 'intervals running (extension)', limit: 0.02 },
  { key: 'timers', label: 'timers active (all)', limit: 0.02 },
  { key: 'handles', label: 'other handles active', limit: 0.02 },
  { key: 'children', label: 'child processes not exited', limit: 0.02 },
  { key: 'group', label: 'processes in the process group', limit: 0.02 },
  { key: 'listeners', label: 'listeners on the stand-in', limit: 0.02 },
  { key: 'commands', label: 'commands registered', limit: 0.02 },
  { key: 'subscriptions', label: 'context subscriptions', limit: 0.02 },
  { key: 'panels', label: 'dashboards open', limit: 0.02 },
  { key: 'history', label: 'load history samples', limit: 0.02 },
  { key: 'historyGpus', label: 'load histories (GPUs)', limit: 0.02 },
  { key: 'rows', label: 'process rows in the last snapshot', limit: 0.02 },
  { key: 'rowsMax', label: 'largest process table in the round', limit: 0.02 },
  { key: 'procs', label: 'Linux process list kept', limit: 0.02 },
  { key: 'nvRows', label: 'nvidia-smi readings kept', limit: 0.02 },
  { key: 'kills', label: 'ends waiting for an answer', limit: 0.02 },
  { key: 'wakers', label: 'NVIDIA users counted', limit: 0.02 },
  { key: 'wsl', label: 'WSL processes kept', limit: 0.02 },
  { key: 'dxg', label: 'WSL /dev/dxg rows kept', limit: 0.02 },
  { key: 'dxgBusy', label: '/proc scans running', limit: 0.02 },
  { key: 'modules', label: 'extension modules loaded', limit: 0.02 },
  { key: 'logLines', label: 'log lines written in the round', limit: 0.1 }
];

function median(xs) {
  const s = Array.from(xs).filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) {
    return NaN;
  }
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Least-squares slope of ys against 0, 1, 2, ... */
function slope(ys) {
  const n = ys.length;
  if (n < 2) {
    return 0;
  }
  let my = 0;
  for (const y of ys) {
    my += y;
  }
  my /= n;
  const mx = (n - 1) / 2;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (i - mx) * (ys[i] - my);
    sxx += (i - mx) * (i - mx);
  }
  return sxy / sxx;
}

/** First, median and last value, and the slope over the second half. */
function summarize(ys) {
  const a = Array.from(ys);
  return { first: a[0], median: median(a), last: a[a.length - 1], slope: slope(a.slice(Math.floor(a.length / 2))) };
}

/** The limit of a measure on one day. */
function limitFor(m, variant) {
  if (m.limit === null || typeof m.limit === 'number') {
    return m.limit;
  }
  return m.limit[variant] ?? m.limit['*'];
}

/** 'flat', or 'grows' when the slope is above the limit. A null limit is not checked. */
function verdict(slopePerRound, limit) {
  if (limit === null || limit === undefined) {
    return 'not checked';
  }
  return slopePerRound > limit ? 'grows' : 'flat';
}

// ---------------------------------------------------------------- probes (child process)

const live = { timeouts: new Set(), intervals: new Set(), children: new Set() };
const spawned = new Map();
// What was there before anything was loaded (the pipe to a pager, say), left out of the counts.
const baseline = { group: new Set(), resources: [] };

/** Track the timers the extension starts, and the processes it starts. */
function instrument() {
  // Made on first use, so made here, before the baseline.
  void process.stdout;
  void process.stderr;
  baseline.group = new Set(groupMembers());
  baseline.resources = process.getActiveResourcesInfo();
  const st = global.setTimeout;
  const ct = global.clearTimeout;
  const si = global.setInterval;
  const ci = global.clearInterval;
  const debug = !!process.env.SOAK_DEBUG;
  global.setTimeout = function (fn, ms, ...args) {
    const t = st(function (...a) {
      live.timeouts.delete(t);
      return fn.apply(this, a);
    }, ms, ...args);
    live.timeouts.add(t);
    if (debug) {
      const at = (new Error().stack.split('\n').find(l => l.includes(OUT)) ?? '?').replace(/^.*[\\/]out[\\/]/, '').replace(/\)$/, '');
      t.soakWhere = `${at} (${ms} ms)`;
    }
    return t;
  };
  global.clearTimeout = function (t) {
    live.timeouts.delete(t);
    live.intervals.delete(t);
    return ct(t);
  };
  global.setInterval = function (fn, ms, ...args) {
    const t = si(fn, ms, ...args);
    live.intervals.add(t);
    return t;
  };
  global.clearInterval = function (t) {
    live.timeouts.delete(t);
    live.intervals.delete(t);
    return ci(t);
  };
  for (const name of ['spawn', 'execFile', 'exec', 'fork']) {
    const orig = cp[name];
    cp[name] = function (...args) {
      const c = orig.apply(this, args);
      live.children.add(c);
      if (process.env.SOAK_DEBUG) {
        for (const [k, st] of [['stdin', c.stdin], ['stdout', c.stdout], ['stderr', c.stderr]]) {
          if (st) {
            st.soakWhere = `${path.basename(String(args[0]))} ${k}`;
          }
        }
      }
      const base = path.basename(String(args[0])).split(' ')[0];
      spawned.set(base, (spawned.get(base) ?? 0) + 1);
      return c;
    };
  }
}

/** Child processes started and not exited. Those that never started are dropped. */
function childrenAlive() {
  let n = 0;
  for (const c of live.children) {
    if (c.pid === undefined || c.exitCode !== null || c.signalCode !== null) {
      live.children.delete(c);
    }
    else {
      n++;
    }
  }
  return n;
}

/**
 * Processes in this process group other than this one and its ancestors, zombies left
 * out: what was started from here and is still running, including processes whose parent
 * has already exited (which a walk down from this process would not find).
 */
function groupStrays() {
  return groupMembers().filter(pid => !baseline.group.has(pid)).length;
}

function groupMembers() {
  if (process.platform !== 'linux') {
    return [];
  }
  const t = new Map();
  for (const e of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) {
      continue;
    }
    try {
      const s = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      t.set(Number(e), { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]) });
    }
    catch { /* gone */ }
  }
  const me = t.get(process.pid);
  const up = new Set([process.pid]);
  for (let p = me.ppid; p && !up.has(p); p = t.get(p)?.ppid) {
    up.add(p);
  }
  const out = [];
  for (const [pid, r] of t) {
    if (r.pgrp === me.pgrp && !up.has(pid) && r.state !== 'Z') {
      out.push(pid);
    }
  }
  return out;
}

/** Active resources other than timers, without those that were there before. */
function handlesNow() {
  const rest = baseline.resources.slice();
  const out = [];
  for (const r of process.getActiveResourcesInfo()) {
    if (r === 'Timeout' || r === 'Immediate') {
      continue;
    }
    const k = rest.indexOf(r);
    if (k >= 0) {
      rest.splice(k, 1);
    }
    else {
      out.push(r);
    }
  }
  return out;
}

async function collect() {
  for (let k = 0; k < 4; k++) {
    global.gc();
    await new Promise(r => setImmediate(r));
  }
  return process.memoryUsage();
}

// ---------------------------------------------------------------- stand-ins

// gpumon.exe stand-in, and with -File the PowerShell collector's. Like the helper it reads
// interval, rows, processes and kill from stdin and exits when stdin closes; it sends a
// counter-free first snapshot, then one every interval divided by SOAK_PACE. Battery,
// NVIDIA power state and NVIDIA load come from the file SOAK_CTL ("<0|1> <D0|D3> <0|1>").
// The PowerShell collector has no stdin, so that one waits on SOAK_FIFO, which nothing
// writes to, and runs until it is stopped.
const HELPER = String.raw`#!/bin/bash
iv=2000; rows=30; procs=0; ps=0; i=0; k=0; bat=0; pow=D0; busy=1
while [ $# -gt 0 ]; do
  case "$1" in
    --interval|-IntervalMs) iv=$2; shift ;;
    --rows) rows=$2; shift ;;
    --processes|-Processes) procs=1 ;;
    -File) ps=1; shift ;;
  esac
  shift
done
pace=${'$'}{SOAK_PACE:-20}
[ "$ps" = 1 ] && exec 9<>"$SOAK_FIFO"
pool=('{"pid":4194398,"name":"svchost","title":"Host Process for Windows Services","detail":"Soak","path":"C:/Windows/System32/svchost.exe","util":0.5,"memMB":8,"sharedMB":0,"gpu":0,"engine":"3D","start":"133000000000000098"}'
  '{"pid":4194399,"name":"vmwp","title":"vmwp","detail":null,"path":"C:/Windows/System32/vmwp.exe","util":3.5,"memMB":512,"sharedMB":0,"gpu":1,"engine":"Compute_0","start":"133000000000000099"}')
for ((n = 1; n <= 60; n++)); do
  pool+=("{\"pid\":$((4194400 + n)),\"name\":\"soak-app-$n\",\"title\":\"Soak App $n\",\"detail\":null,\"path\":\"C:/Apps/soak-app-$n.exe\",\"util\":$(( (n * 7) % 50 )).5,\"memMB\":$((n * 16)),\"sharedMB\":$((n % 7)),\"gpu\":$((n % 2)),\"engine\":\"3D\",\"start\":\"$((133000000000000100 + n))\"}")
done
first() {
  t=${'$'}{EPOCHREALTIME/./}; t=${'$'}{t:0:-3}
  printf '{"ts":%s,"platform":"win32","source":"dxgi","onBattery":false,"adapters":[{"id":0,"name":"Soak Integrated GPU","vendor":"intel","integrated":true,"util":null,"engines":{},"memUsedMB":null,"memTotalMB":null,"memSharedMB":null,"power":"D0"},{"id":1,"name":"NVIDIA GeForce Test GPU","vendor":"nvidia","integrated":false,"util":null,"engines":{},"memUsedMB":null,"memTotalMB":8192,"memSharedMB":null,"power":"D0"}],"processes":[]}\n' "$t"
}
emit() {
  i=$((i + 1))
  if read -r xb xp xu < "$SOAK_CTL" && [ -n "$xu" ]; then bat=$xb; pow=$xp; busy=$xu; fi
  b=false; [ "$bat" = 1 ] && b=true
  pd=false; P=''
  if [ "$procs" = 1 ]; then pd=true; local IFS=,; P="${'$'}{pool[*]:0:rows}"; fi
  t=${'$'}{EPOCHREALTIME/./}; t=${'$'}{t:0:-3}
  u0=$(( (i * 37) % 100 )); u1=0; [ "$busy" = 1 ] && u1=$(( (i * 53) % 99 + 1 ))
  printf '{"ts":%s,"platform":"win32","onBattery":%s,"procDetail":%s,"sampleMs":3,"adapters":[{"id":0,"name":"Soak Integrated GPU","vendor":"intel","integrated":true,"util":%d.5,"engines":{"3D":%d.5,"Copy":1.0,"VideoDecode":0.0},"memUsedMB":null,"memTotalMB":null,"memSharedMB":%d,"memSharedTotalMB":8000,"power":"D0","top":{"pid":4194401,"name":"soak-app-1","title":"Soak App 1","util":%d.5}},{"id":1,"name":"NVIDIA GeForce Test GPU","vendor":"nvidia","integrated":false,"util":%d,"engines":{"3D":%d,"Compute_0":0.0},"memUsedMB":%d,"memTotalMB":8192,"memSharedMB":64,"power":"%s","top":{"pid":4194402,"name":"soak-app-2","title":"Soak App 2","util":%d}}],"processes":[%s]}\n' \
    "$t" "$b" "$pd" "$u0" "$u0" $((300 + i % 50)) "$u0" "$u1" "$u1" $((1000 + i % 64)) "$pow" "$u1" "$P"
}
first
while :; do
  ms=$((iv / pace)); [ $ms -lt 5 ] && ms=5
  printf -v to '%d.%03d' $((ms / 1000)) $((ms % 1000))
  if [ "$ps" = 1 ]; then
    read -r -t "$to" -u 9 line
    emit
    continue
  fi
  if IFS= read -r -t "$to" line; then
    case "$line" in
      'interval '*) iv=${'$'}{line#interval } ;;
      'rows '*) rows=${'$'}{line#rows } ;;
      'processes 1') procs=1 ;;
      'processes 0') procs=0 ;;
      'kill '*)
        set -- $line; k=$((k + 1))
        if [ $((k % 2)) = 1 ]; then printf '{"killed":%s,"error":null}\n' "$2"; else printf '{"killed":%s,"error":"it is no longer running"}\n' "$2"; fi ;;
    esac
  elif [ $? -gt 128 ]; then
    emit
  else
    exit 0
  fi
done
`;
const EXITS = '#!/bin/bash\nexit 3\n';
const DXGI_THEN_EXITS = '#!/bin/bash\nprintf \'%s\\n\' \'{"ts":1,"platform":"win32","source":"dxgi","adapters":[],"processes":[]}\'\nexit 3\n';
// wsl.exe stand-in: one running distribution with two GPU clients; a kill finds the
// process gone (exit code 3), as when it ended meanwhile.
const WSL = String.raw`#!/bin/bash
case " $* " in
  *' -l '*) printf 'Soak-Distro\n'; exit 0 ;;
esac
while IFS= read -r _; do :; done
for a in "$@"; do last=$a; done
[ "$last" = "-s" ] || exit 3
printf 'P\t4101\t123456\tpython3\tpython3 train.py --epochs 3\n'
printf 'P\t4102\t123457\tsoak-render\t/usr/bin/soak-render serve\n'
printf 'M, 4101, 2048\n'
`;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Write the stand-ins into dir; returns their paths and a way to change the bundled one. */
function standIns(dir) {
  const bin = path.join(dir, 'pkg', 'bin', RID);
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(dir, 'built'));
  fs.mkdirSync(path.join(dir, 'ps'));
  fs.mkdirSync(path.join(dir, 'storage'));
  const s = {
    pkg: path.join(dir, 'pkg'),
    bundled: path.join(bin, 'gpumon.exe'),
    built: path.join(dir, 'built', 'gpumon.exe'),
    builtFails: path.join(dir, 'built', 'fails.exe'),
    ps: path.join(dir, 'ps', 'powershell.exe'),
    wsl: path.join(dir, 'wsl.exe'),
    ctl: path.join(dir, 'ctl'),
    fifo: path.join(dir, 'fifo'),
    storage: path.join(dir, 'storage')
  };
  fs.writeFileSync(s.bundled, HELPER, { mode: 0o755 });
  fs.writeFileSync(s.built, HELPER, { mode: 0o755 });
  fs.writeFileSync(s.builtFails, DXGI_THEN_EXITS, { mode: 0o755 });
  fs.writeFileSync(s.ps, HELPER, { mode: 0o755 });
  fs.writeFileSync(s.wsl, WSL, { mode: 0o755 });
  fs.writeFileSync(s.ctl, '0 D0 1\n');
  cp.execFileSync('mkfifo', [s.fifo]);
  process.env.SOAK_CTL = s.ctl;
  process.env.SOAK_FIFO = s.fifo;
  process.env.SOAK_PACE = '20';
  /** Put this content in place of the bundled helper, with this file mode. */
  s.setBundled = (content, mode = 0o755) => {
    fs.rmSync(s.bundled, { force: true });
    fs.writeFileSync(s.bundled, content, { mode });
  };
  s.ctlSet = (battery, power, busy) => {
    fs.writeFileSync(s.ctl + '.new', `${battery ? 1 : 0} ${power} ${busy ? 1 : 0}\n`);
    fs.renameSync(s.ctl + '.new', s.ctl);
  };
  return s;
}

/** Compute-app rows for the fake nvidia-smi. PIDs above pid_max, so none can exist. */
function appRows(n) {
  const rows = [];
  for (let k = 1; k <= n; k++) {
    rows.push(`${4194400 + k}, /usr/bin/soak-app-${k}, ${k * 32}`);
  }
  return rows;
}

/**
 * The linux days run as inside WSL, with the /proc scan for /dev/dxg pointed at this fake
 * /proc: twenty processes without the device and five PIDs of which three hold it in
 * each round, a different three from round to round. PIDs above pid_max, as above.
 */
const DXG_BASE = 4194500;
function dxgProc(dir) {
  const root = path.join(dir, 'proc');
  fs.mkdirSync(path.join(root, 'sys', 'kernel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sys', 'kernel', 'osrelease'), 'soak-microsoft-standard-WSL2\n');
  const put = (pid, holds) => {
    const d = path.join(root, String(pid));
    fs.mkdirSync(path.join(d, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(d, 'comm'), `soak-gpu-${pid - DXG_BASE}\n`);
    fs.writeFileSync(path.join(d, 'cmdline'), `/usr/bin/soak-gpu\0serve\0--token=x\0`);
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (soak-gpu) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${pid} 1000 100\n`);
    const fds = ['/dev/null', 'socket:[1]', 'pipe:[2]', holds ? '/dev/dxg' : '/dev/null', 'anon_inode:[eventfd]'];
    fds.forEach((t, k) => fs.symlinkSync(t, path.join(d, 'fd', String(k))));
  };
  for (let k = 0; k < 20; k++) {
    put(DXG_BASE + 100 + k, false);
  }
  return {
    root,
    churn(i) {
      for (let k = 0; k < 5; k++) {
        const pid = DXG_BASE + k;
        const want = (i + k) % 5 < 3;
        const has = fs.existsSync(path.join(root, String(pid)));
        if (want && !has) {
          put(pid, true);
        }
        else if (!want && has) {
          fs.rmSync(path.join(root, String(pid)), { recursive: true, force: true });
        }
      }
    }
  };
}
const isDxg = (p) => p.pid >= DXG_BASE && p.pid < DXG_BASE + 200;

// ---------------------------------------------------------------- the day

class Day {
  constructor(kind, rounds, opts) {
    this.kind = kind;
    this.rounds = rounds;
    this.opts = opts;
    this.helper = kind === 'helper' || kind === 'idle-helper';
    this.samplesSeen = 0;
    this.act = {
      samples: 0, opens: 0, shows: 0, focus: 0, battery: 0, settings: 0, pauses: 0, restarts: 0, dies: 0, diesWaited: 0,
      fallbacks: 0, ends: 0, idle: 0, logLines: 0, logBytes: 0, dxgSamples: 0
    };
    this.series = {};
    for (const m of MEASURES) {
      this.series[m.key] = new Float64Array(rounds);
    }
    this.leak = [];
    this.leakChildren = [];
  }

  // --------------------------------------------------- set-up
  start(work) {
    const load = require('../test/support/load');
    this.stub = require('../test/support/vscode');
    process.env.FAKE_SMI_PACE = '10';
    this.smi = load.fakeSmi();
    this.smi.apps(appRows(40));
    const r = load.extension();
    this.vscode = r.vscode;
    this.ext = r.ext;
    const settings = {
      pollIntervalMs: 500, unfocusedPollIntervalMs: 1000, unfocusedDelayMs: 50, 'processes.maxRows': 30
    };
    for (const [k, v] of Object.entries(settings)) {
      r.vscode.config.set(k, v);
    }
    this.Panel = require(path.join(OUT, 'panel.js')).GpuDashboardPanel;
    let context = r.context;
    if (this.helper) {
      this.si = standIns(work);
      this.si.ctlSet(false, 'D0', this.kind === 'helper');
      this.routeToWindows(require(path.join(OUT, 'gpuService.js')).GpuService.prototype);
      context = this.stub.context(this.si.pkg);
    }
    context.globalStorageUri = { fsPath: path.join(work, 'storage') };
    this.context = context;
    r.ext.activate(context);
    this.svc = context.subscriptions[0];
    if (!this.helper) {
      this.dxgProc = dxgProc(work);
      this.dxgProc.churn(0);
      Object.assign(this.svc.dxg, { root: this.dxgProc.root, dev: '/dev/dxg', inside: true });
    }
    this.rowsMax = 0;
    this.svc.onSnapshot((snap) => {
      this.samplesSeen++;
      if (snap.processes.length > this.rowsMax) {
        this.rowsMax = snap.processes.length;
      }
      if (snap.processes.some(isDxg)) {
        this.act.dxgSamples++;
      }
    });
  }

  /**
   * The service takes the Windows path on Windows only. Here its start goes to the same
   * startWindows() the tests drive, with the collectors answered by the stand-ins, and
   * Restart Collector goes back from the PowerShell collector to the helpers, as it does
   * on Windows.
   */
  routeToWindows(proto) {
    const si = this.si;
    const day = this;
    const read = proto.readConfig;
    proto.readConfig = function () {
      if (!this.soak) {
        this.soak = true;
        this.backend = 'native';
        this.hashes = { [RID]: sha(HELPER) };
        this.ensureCollector = async () => day.builtPath ?? si.built;
        this.powershellPath = () => si.ps;
        this.wsl.exe = si.wsl;
      }
      return read.call(this);
    };
    proto.startPoll = function () {
      this.startWindows(this.epoch).catch(e => this.log(`collector start failed: ${e?.message ?? e}`));
    };
    const restart = proto.restart;
    proto.restart = function () {
      if (this.backend === 'legacy') {
        this.backend = 'native';
      }
      return restart.call(this);
    };
  }

  // --------------------------------------------------- helpers
  log() { return this.vscode.log; }
  logCount(re) {
    let n = 0;
    for (const l of this.vscode.log) {
      if (re.test(l)) {
        n++;
      }
    }
    return n;
  }
  async until(fn, what, ms = 8000) {
    const t0 = Date.now();
    while (!fn()) {
      if (Date.now() - t0 > ms) {
        throw new Error(`${this.kind}: ${what} did not happen within ${ms} ms. Last log lines:\n${this.vscode.log.slice(-15).join('\n')}`);
      }
      await sleep(5);
    }
  }
  async samples(n, ms = 8000) {
    const want = this.samplesSeen + n;
    await this.until(() => this.samplesSeen >= want, `${n} new sample(s)`, ms);
  }
  /** Samples until a collector that may just have started is giving counter readings. */
  async settle() {
    await this.samples(this.helper ? 2 : 1);
  }
  async open() {
    await this.vscode.commands.executeCommand('gpuMonitor.showDashboard');
    const panel = this.vscode.panels[this.vscode.panels.length - 1];
    // The webview reloads whenever it is shown and then says it is ready.
    panel.receive({ type: 'ready' });
    this.act.opens++;
    return panel;
  }
  async table() {
    await this.until(() => {
      const s = this.svc.lastSnapshot;
      return s?.procDetail === true && s.processes.length > 0;
    }, 'a snapshot with the process table');
  }
  async hideAndShow(panel) {
    panel.setVisible(false);
    await this.samples(1);
    panel.setVisible(true);
    panel.receive({ type: 'ready' });
    this.act.shows++;
    await this.table();
  }
  async background(panel) {
    panel?.setVisible(false);
    this.vscode.setFocused(false);
    await this.until(() => this.svc.mode === 'slow', 'background throttling');
    await this.samples(1, 5000);
    this.vscode.setFocused(true);
    await this.until(() => this.svc.mode === 'normal', 'full rate on focus');
    if (panel) {
      panel.setVisible(true);
      panel.receive({ type: 'ready' });
    }
    this.act.focus++;
    await this.settle();
  }
  async battery(panel, i) {
    const svc = this.svc;
    this.si.ctlSet(true, 'D0', this.kind === 'helper');
    await this.until(() => svc.onBattery === true, 'a snapshot on battery');
    panel?.setVisible(false);
    if (i % 2) {
      // Unplugged while already sampling slowly in the background.
      this.si.ctlSet(false, 'D0', this.kind === 'helper');
      await this.until(() => svc.onBattery === false, 'a snapshot on AC');
      this.vscode.setFocused(false);
      await this.until(() => svc.mode === 'slow', 'background throttling');
      this.si.ctlSet(true, 'D0', this.kind === 'helper');
    }
    else {
      this.vscode.setFocused(false);
    }
    await this.until(() => svc.mode === 'paused' && !svc.child, 'pause on battery');
    this.si.ctlSet(false, 'D0', this.kind === 'helper');
    this.vscode.setFocused(true);
    await this.until(() => svc.mode === 'normal', 'resume on focus');
    await this.settle();
    if (panel) {
      panel.setVisible(true);
      panel.receive({ type: 'ready' });
    }
    this.act.battery++;
  }
  async settings(i) {
    const list = [
      { pollIntervalMs: 600 }, { pollIntervalMs: 500 },
      { 'processes.maxRows': 5 }, { 'processes.maxRows': 30 },
      { 'statusBar.format': 'detailed' }, { 'statusBar.format': 'compact' },
      { 'alerts.temperatureC': 40 }, { 'alerts.temperatureC': 0 },
      { 'alerts.vramPercent': 5 }, { 'alerts.vramPercent': 0 },
      { 'statusBar.adapters': 'discrete' }, { 'statusBar.adapters': 'all' },
      { unfocusedPollIntervalMs: 500 }, { unfocusedPollIntervalMs: 1000 },
      { 'wsl.processLookup': 'root' }, { 'wsl.processLookup': 'user' },
      { 'nvidia.allowSleep': false }, { 'nvidia.allowSleep': true },
      { 'collector.efficiencyMode': false }, { 'collector.efficiencyMode': true }
    ];
    this.vscode.changeConfig(list[Math.floor(i / 3) % list.length]);
    this.act.settings++;
    await this.settle();
  }
  async pauseResume(panel, i) {
    const toggle = () => (i % 8 === 2 && panel ? panel.receive({ type: 'pause' }) : this.vscode.commands.executeCommand('gpuMonitor.togglePause'));
    await toggle();
    await this.until(() => this.svc.mode === 'paused', 'pause');
    await toggle();
    await this.until(() => this.svc.mode === 'normal', 'resume');
    this.act.pauses++;
    await this.settle();
  }
  async restart() {
    await this.vscode.commands.executeCommand('gpuMonitor.restart');
    this.act.restarts++;
    await this.settle();
  }
  /**
   * End a process listed in the dashboard, answering the confirmation with End process.
   * Only stand-ins are asked: on Linux the listed PIDs are above pid_max, so none can
   * exist and the start-time check refuses them before anything is sent.
   */
  async end(panel, pid, distro, refusedBeforeAsking = false) {
    const svc = this.svc;
    const name = distro ? 'killWsl' : 'kill';
    const proto = Object.getPrototypeOf(svc)[name];
    let call;
    svc[name] = (...a) => (call = proto.apply(svc, a));
    const before = this.vscode.messages.length;
    this.vscode.answer = 'End process';
    try {
      panel.receive({ type: 'kill', pid, distro });
      await this.until(() => (refusedBeforeAsking ? this.vscode.messages.length > before : !!call), 'the end of a listed process');
      if (call) {
        await call.catch(() => { });
        await sleep(0);
      }
    }
    finally {
      delete svc[name];
      this.vscode.answer = undefined;
    }
    this.act.ends++;
  }
  /** The collector dies. Its restart is waited for when real, else taken at once as the tests do. */
  async dies(real) {
    const svc = this.svc;
    if (this.helper) {
      const c = svc.child;
      process.kill(c.pid, 'SIGKILL');
      await this.until(() => !svc.child && svc.restartTimer, 'a restart planned after the collector died');
      if (real) {
        await this.until(() => !!svc.child, 'the planned restart', 10000);
        this.act.diesWaited++;
      }
      else {
        clearTimeout(svc.restartTimer);
        svc.restartTimer = undefined;
        svc.startWindows(svc.epoch).catch(() => { });
      }
    }
    else {
      const nv = svc.nv;
      process.kill(nv.child.pid, 'SIGKILL');
      await this.until(() => !nv.child && nv.timer, 'a retry planned after nvidia-smi died');
      if (real) {
        await this.until(() => !!nv.child, 'the planned retry', 15000);
        this.act.diesWaited++;
      }
      else {
        clearTimeout(nv.timer);
        nv.timer = undefined;
        if (nv.running) {
          nv.run();
        }
      }
    }
    this.act.dies++;
    await this.samples(2);
  }
  /** The bundled helper fails in one of five ways and the next collector takes over. */
  async fails(i) {
    const svc = this.svc;
    const si = this.si;
    const kind = Math.floor(i / 9) % 5;
    const started = (re) => this.logCount(re);
    const BUNDLED = /bundled helper started/;
    const BUILT = /helper built on this machine started/;
    const PS = /PowerShell collector started/;
    const built0 = started(BUILT);
    const ps0 = started(PS);
    if (kind === 0) {
      si.setBundled(EXITS);
      svc.hashes = { [RID]: sha(EXITS) };
    }
    else if (kind === 1) {
      si.setBundled(DXGI_THEN_EXITS);
      svc.hashes = { [RID]: sha(DXGI_THEN_EXITS) };
    }
    else if (kind === 2) {
      // Changed on disk: its hash no longer matches the pinned one.
      si.setBundled(HELPER + '# changed\n');
    }
    else if (kind === 3) {
      // Blocked: it cannot be started.
      si.setBundled(HELPER, 0o644);
    }
    else {
      // The built helper fails twice as well, so the PowerShell collector takes over.
      si.setBundled(EXITS);
      svc.hashes = { [RID]: sha(EXITS) };
      this.builtPath = si.builtFails;
    }
    await this.vscode.commands.executeCommand('gpuMonitor.restart');
    if (kind < 4) {
      await this.until(() => started(BUILT) > built0, 'the helper built on this machine to take over');
    }
    else {
      // Each planned restart is taken at once, as the tests do, until the switch.
      for (let n = 0; svc.backend !== 'legacy'; n++) {
        if (n > 4) {
          throw new Error('helper: no switch to the PowerShell collector');
        }
        await this.until(() => !svc.child && svc.restartTimer, 'the built helper to fail');
        clearTimeout(svc.restartTimer);
        svc.restartTimer = undefined;
        if (svc.backend !== 'legacy') {
          svc.startWindows(svc.epoch).catch(() => { });
        }
      }
      svc.startWindows(svc.epoch).catch(() => { });
      await this.until(() => started(PS) > ps0, 'the PowerShell collector to start');
    }
    await this.settle();
    // Back to the bundled helper, as after the next Restart Collector.
    this.builtPath = undefined;
    si.setBundled(HELPER);
    svc.hashes = { [RID]: sha(HELPER) };
    const bundled0 = started(BUNDLED);
    await this.vscode.commands.executeCommand('gpuMonitor.restart');
    await this.until(() => started(BUNDLED) > bundled0, 'the bundled helper again after Restart Collector');
    await this.settle();
    this.act.fallbacks++;
  }

  // --------------------------------------------------- rounds
  async round(i) {
    if (this.kind === 'idle' || this.kind === 'idle-helper') {
      return this.idleRound(i);
    }
    await this.settle();
    const panel = await this.open();
    await this.table();
    panel.receive({ type: 'log' });
    await this.hideAndShow(panel);
    if (i % 10 === 3) {
      if (this.helper) {
        await this.end(panel, 4194403);
        await this.end(panel, 4194398, undefined, true);
        const vm = this.svc.lastSnapshot.processes.find(p => p.children?.length);
        if (vm) {
          await this.end(panel, vm.children[0].pid, vm.children[0].distro);
        }
      }
      else {
        await this.end(panel, 4194403);
        // A /dev/dxg row: refused by the start-time check, which reads the real /proc.
        const g = this.svc.lastSnapshot.processes.find(isDxg);
        if (g) {
          await this.end(panel, g.pid);
        }
      }
    }
    if (i % 2 === 0) {
      await this.background(panel);
    }
    if (this.helper && i % 6 === 5) {
      await this.battery(panel, i);
    }
    if (i % 3 === 1) {
      await this.settings(i);
    }
    if (i % 4 === 2) {
      await this.pauseResume(panel, i);
    }
    if (i % 5 === 4) {
      await this.restart();
    }
    if (i % 7 === 6) {
      await this.dies(this.act.dies % 7 === 3);
    }
    if (this.helper && i % 9 === 8) {
      await this.fails(i);
    }
    panel.dispose();
    await this.settle();
  }

  /**
   * A little use, then an idle stretch that is measured at its end: throttled in the
   * background, nothing visible (no collector at all), the dashboard left open in a
   * background tab, or (helper) paused on battery. The next round starts by coming back.
   */
  async idleRound(i) {
    const svc = this.svc;
    if (this.resume) {
      await this.resume();
      this.resume = undefined;
    }
    await this.settle();
    const panel = await this.open();
    await this.table();
    const kinds = this.helper ? 4 : 3;
    const kind = i % kinds;
    if (kind === 2) {
      panel.setVisible(false);
    }
    else {
      panel.dispose();
    }
    if (kind === 1) {
      this.vscode.changeConfig({ 'statusBar.enabled': false });
    }
    if (kind === 3) {
      this.si.ctlSet(true, i % 8 < 4 ? 'D0' : 'D3', false);
      await this.until(() => svc.onBattery === true, 'a snapshot on battery');
    }
    this.vscode.setFocused(false);
    const want = kind === 1 || kind === 3 ? 'paused' : 'slow';
    await this.until(() => svc.mode === want, `the idle state (${want})`);
    await sleep(1000);
    this.act.idle++;
    this.act.focus++;
    if (kind === 3) {
      this.act.battery++;
    }
    this.resume = async () => {
      if (kind === 1) {
        this.vscode.changeConfig({ 'statusBar.enabled': true });
      }
      if (kind === 3) {
        this.si.ctlSet(false, i % 8 < 4 ? 'D0' : 'D3', false);
      }
      this.vscode.setFocused(true);
      await this.until(() => svc.mode === 'normal', 'the return from the idle stretch');
      if (kind === 2) {
        panel.dispose();
      }
    };
  }

  // --------------------------------------------------- measuring
  /** What the stand-in kept of this round, counted and then dropped. */
  trim() {
    const v = this.vscode;
    let bytes = 0;
    for (const l of v.log) {
      bytes += l.length + 1;
    }
    const lines = v.log.length;
    v.log.length = 0;
    if (this.svc.channel) {
      this.svc.channel.lines.length = 0;
    }
    v.messages.length = 0;
    const open = this.Panel.current?.panel;
    for (let k = v.panels.length - 1; k >= 0; k--) {
      v.panels[k].posted.length = 0;
      if (v.panels[k] !== open) {
        v.panels.splice(k, 1);
      }
    }
    return { lines, bytes };
  }
  plantLeak(i) {
    // Self-check only: twice the heap limit of this day in an array, a listener, an
    // interval and every 20 rounds a process.
    const bytes = 2 * limitFor(MEASURES.find(m => m.key === 'heapUsed'), this.kind);
    this.leak.push(new Array(Math.ceil(bytes / 8)).fill(i));
    this.vscode.window.onDidChangeWindowState(() => { });
    this.leak.push(setInterval(() => { }, 3600000));
    if (i % 20 === 0) {
      this.leakChildren.push(cp.spawn('sleep', ['600'], { stdio: 'ignore' }));
    }
  }
  async record(i, log) {
    const mem = await collect();
    const spaces = {};
    for (const sp of v8.getHeapSpaceStatistics()) {
      spaces[sp.space_name] = sp.space_used_size;
    }
    const res = process.getActiveResourcesInfo();
    const s = this.series;
    const svc = this.svc;
    let history = 0;
    for (const ring of this.Panel.history.values()) {
      history += ring.length;
    }
    let modules = 0;
    for (const k of Object.keys(require.cache)) {
      if (k.startsWith(OUT + path.sep)) {
        modules++;
      }
    }
    let wsl = 0;
    for (const d of svc.wsl.result.distros) {
      wsl += d.procs.length;
    }
    const dxg = svc.procs.filter(isDxg).length + (svc.dxgRows?.length ?? 0);
    const dxgBusy = svc.dxg?.busy ? 1 : 0;
    const v = {
      heapUsed: mem.heapUsed, external: mem.external, arrayBuffers: mem.arrayBuffers, rss: mem.rss,
      oldSpace: spaces.old_space ?? NaN, codeSpace: (spaces.code_space ?? 0) + (spaces.code_large_object_space ?? 0),
      trustedSpace: (spaces.trusted_space ?? 0) + (spaces.trusted_large_object_space ?? 0),
      timeouts: live.timeouts.size, intervals: live.intervals.size,
      timers: res.filter(r => r === 'Timeout').length,
      handles: handlesNow().length,
      children: childrenAlive(), group: groupStrays(),
      listeners: this.stub.liveListeners(), commands: this.vscode.commandCount(), subscriptions: this.context.subscriptions.length,
      panels: this.Panel.current ? 1 : 0, history, historyGpus: this.Panel.history.size,
      rows: svc.lastSnapshot?.processes?.length ?? 0, procs: svc.procs.length, nvRows: svc.nv.rows.size,
      kills: svc.kills.size, wakers: svc.nvWakers.size, wsl, dxg, dxgBusy, modules, logLines: log.lines, rowsMax: this.rowsMax
    };
    this.rowsMax = 0;
    for (const m of MEASURES) {
      s[m.key][i] = v[m.key];
    }
    if (process.env.SOAK_HEAP_AT?.split(',').includes(String(i + 1))) {
      // A heap snapshot after the GC above, for finding what grows (a debugging aid).
      const file = path.join(os.tmpdir(), `soak-${this.kind}-${i + 1}.heapsnapshot`);
      v8.writeHeapSnapshot(file);
      process.stderr.write(`[soak] heap snapshot: ${file}\n`);
    }
    if (process.env.SOAK_DEBUG && (i + 1) % 25 === 0) {
      const where = new Map();
      for (const t of live.timeouts) {
        where.set(t.soakWhere, (where.get(t.soakWhere) ?? 0) + 1);
      }
      process.stderr.write(`[soak] round ${i + 1} timeouts pending: ${Array.from(where).map(([w, n]) => `${n}x ${w}`).join('; ')}\n`);
    }
  }

  async run() {
    const t0 = Date.now();
    for (let i = 0; i < this.rounds; i++) {
      const before = this.samplesSeen;
      this.dxgProc?.churn(i);
      await this.round(i);
      if (this.samplesSeen - before < 1) {
        throw new Error(`${this.kind}: round ${i} saw no sample`);
      }
      if (this.opts.plantLeak) {
        this.plantLeak(i);
      }
      const log = this.trim();
      this.act.logLines += log.lines;
      this.act.logBytes += log.bytes;
      await this.record(i, log);
      if ((i + 1) % 20 === 0) {
        process.stderr.write(`[soak] ${this.kind}: round ${i + 1}/${this.rounds}, ${this.samplesSeen} samples, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
      }
    }
    if (this.resume) {
      await this.resume();
    }
    if (this.dxgProc && !this.act.dxgSamples) {
      throw new Error(`${this.kind}: no /dev/dxg row was ever listed, so the /proc scan was not exercised`);
    }
    this.act.samples = this.samplesSeen;
    const ms = Date.now() - t0;
    this.ext.deactivate();
    for (const d of this.context.subscriptions) {
      try { d.dispose(); } catch { /* already gone */ }
    }
    for (const t of this.leak) {
      if (typeof t === 'object' && t && 'hasRef' in t) {
        clearInterval(t);
      }
    }
    for (const c of this.leakChildren) {
      c.kill('SIGKILL');
    }
    // What is left once everything is closed: given up to 3 s to wind down.
    const t1 = Date.now();
    let left;
    do {
      await sleep(50);
      left = {
        timeouts: live.timeouts.size, intervals: live.intervals.size, children: childrenAlive(), group: groupStrays(),
        listeners: this.stub.liveListeners(), commands: this.vscode.commandCount(),
        resources: handlesNow().concat(process.getActiveResourcesInfo().filter(r => r === 'Timeout'))
      };
    } while (Date.now() - t1 < 3000 && (left.timeouts || left.intervals || left.children || left.group || left.resources.length));
    this.left = left;
    if (process.env.SOAK_DEBUG) {
      for (const h of process._getActiveHandles()) {
        process.stderr.write(`[soak] handle left: ${h.constructor?.name} ${h.soakWhere ?? ''} fd ${h._handle?.fd ?? h.fd ?? '?'} destroyed ${h.destroyed} readable ${h.readable} writable ${h.writable}\n`);
      }
    }
    return ms;
  }
}

// ---------------------------------------------------------------- footprint

/**
 * The heap the extension holds, as the difference from the heap before it was loaded,
 * with the settings at their defaults: right after activation (first reading in), after
 * first use (dashboard open with its process table, three samples), after everything is
 * closed and the window has been in the background past the throttling delay, and after
 * deactivation.
 */
async function footprint(work) {
  const stub = require('../test/support/vscode');
  const load = require('../test/support/load');
  const smi = load.fakeSmi();
  smi.apps(appRows(40));
  const vscode = stub.install();
  // As in the tests: the WSL /proc scan looks for a device that does not exist, so the
  // footprint does not depend on the programs running on this machine.
  require(path.join(OUT, 'wsl.js')).DXG_DEFAULTS.dev = path.join(work, 'no-such-device');
  // Heap used after GC, and the part of it in old space (objects and V8 metadata) rather than
  // compiled code and bytecode.
  const heap = async () => {
    const used = (await collect()).heapUsed;
    const sp = Object.fromEntries(v8.getHeapSpaceStatistics().map(x => [x.space_name, x.space_used_size]));
    return { used, objects: sp.old_space + sp.large_object_space, code: sp.code_space + sp.code_large_object_space + sp.trusted_space + sp.trusted_large_object_space };
  };
  // The stand-in keeps every log line and every message posted to a panel; VS Code keeps
  // neither in the extension host. Dropped before each measurement.
  const dropStandInCopies = () => {
    vscode.log.length = 0;
    vscode.messages.length = 0;
    for (const p of vscode.panels) {
      p.posted.length = 0;
    }
    const channel = context.subscriptions[0]?.channel;
    if (channel) {
      channel.lines.length = 0;
    }
  };
  const minus = (a, b) => {
    if (process.env.SOAK_HEAP_AT === 'footprint') {
      // A heap snapshot at each stage, for finding what is held (a debugging aid).
      const file = path.join(os.tmpdir(), `soak-footprint-${Date.now()}.heapsnapshot`);
      v8.writeHeapSnapshot(file);
      process.stderr.write(`[soak] heap snapshot: ${file}\n`);
    }
    return { used: a.used - b.used, objects: a.objects - b.objects, code: a.code - b.code };
  };
  const until = async (fn, ms) => {
    const t0 = Date.now();
    while (!fn()) {
      if (Date.now() - t0 > ms) {
        throw new Error('footprint: timed out');
      }
      await sleep(10);
    }
  };
  const base = await heap();
  const ext = require(path.join(OUT, 'extension.js'));
  const context = stub.context(ROOT);
  context.globalStorageUri = { fsPath: path.join(work, 'storage') };
  const close = () => {
    ext.deactivate();
    for (const d of context.subscriptions.splice(0)) {
      try { d.dispose(); } catch { /* already gone */ }
    }
  };
  try {
    ext.activate(context);
    const svc = context.subscriptions[0];
    let n = 0;
    let slow = 0;
    svc.onSnapshot(() => {
      n++;
      if (svc.mode === 'slow') {
        slow++;
      }
    });
    await until(() => svc.lastSnapshot?.adapters.length > 0, 5000);
    dropStandInCopies();
    const activated = minus(await heap(), base);
    await vscode.commands.executeCommand('gpuMonitor.showDashboard');
    const panel = vscode.panels[0];
    panel.receive({ type: 'ready' });
    const n0 = n;
    await until(() => n >= n0 + 3 && svc.lastSnapshot?.processes.length > 0, 15000);
    dropStandInCopies();
    const used = minus(await heap(), base);
    panel.dispose();
    vscode.panels.length = 0;
    vscode.setFocused(false);
    // The first sample at the background rate is taken when the rate changes.
    await until(() => slow > 0, 25000);
    panel.posted.length = 0;
    dropStandInCopies();
    const closed = minus(await heap(), base);
    // What the Linux process list kept after closing costs: dropped here by the script.
    const rows = svc.procs.length;
    svc.procs = [];
    const procsHeld = closed.used - minus(await heap(), base).used;
    close();
    await sleep(500);
    const deactivated = minus(await heap(), base);
    return { base, activated, used, closed, deactivated, procsHeld, procsRows: rows };
  }
  finally {
    close();
  }
}

// ---------------------------------------------------------------- orchestration

function parseArgs(argv) {
  const o = { variants: ['linux', 'helper', 'idle', 'idle-helper'], rounds: 200, idleRounds: 72, footprint: true, out: undefined, median: undefined, plantLeak: false };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--variants') {
      o.variants = argv[++k].split(',').filter(Boolean);
    }
    else if (a === '--rounds') {
      o.rounds = Number(argv[++k]);
    }
    else if (a === '--idle-rounds') {
      o.idleRounds = Number(argv[++k]);
    }
    else if (a === '--no-footprint') {
      o.footprint = false;
    }
    else if (a === '--out') {
      o.out = argv[++k];
    }
    else if (a === '--median') {
      o.median = argv.slice(k + 1);
      break;
    }
    else if (a === '--plant-leak') {
      o.plantLeak = true;
    }
    else if (a === '--child') {
      o.child = argv[++k];
    }
    else if (a === '--result') {
      o.result = argv[++k];
    }
    else {
      throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** Runs in the process started for one variant (or the footprint), and writes its result. */
async function runChild(o) {
  if (typeof global.gc !== 'function') {
    throw new Error('run with node --expose-gc');
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-soak-'));
  try {
    let result;
    if (o.child === 'footprint') {
      result = { footprint: await footprint(work) };
    }
    else {
      instrument();
      const rounds = o.child === 'idle' || o.child === 'idle-helper' ? o.idleRounds : o.rounds;
      const day = new Day(o.child, rounds, o);
      day.start(work);
      const ms = await day.run();
      const series = {};
      for (const m of MEASURES) {
        series[m.key] = Array.from(day.series[m.key]);
      }
      result = { variant: o.child, rounds, ms, activity: day.act, spawned: Object.fromEntries(spawned), left: day.left, series };
    }
    fs.writeFileSync(o.result, JSON.stringify(result));
  }
  finally {
    for (const c of live.children) {
      try { c.kill('SIGKILL'); } catch { /* gone */ }
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function fmt(v, m) {
  if (!Number.isFinite(v)) {
    return '-';
  }
  const x = m.div ? v / m.div : v;
  return Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2);
}

/** Summary per measure of one variant's result. */
function summaryOf(r) {
  const out = {};
  for (const m of MEASURES) {
    const s = summarize(r.series[m.key]);
    const limit = limitFor(m, r.variant);
    out[m.key] = { ...s, limit, verdict: verdict(s.slope, limit) };
  }
  return out;
}

function table(title, rows) {
  const lines = [title];
  lines.push(`  ${'measure'.padEnd(40)}${'first'.padStart(10)}${'median'.padStart(10)}${'last'.padStart(10)}${'slope/round'.padStart(13)}${'limit'.padStart(10)}  verdict`);
  for (const { m, s, extra } of rows) {
    const name = m.unit ? `${m.label} (${m.unit})` : m.label;
    const v = s.verdict === 'grows' ? `grows by ${fmt(s.slope, m)}${m.unit ? ' ' + m.unit : ''} per round` : s.verdict;
    lines.push(`  ${name.padEnd(40)}${fmt(s.first, m).padStart(10)}${fmt(s.median, m).padStart(10)}${fmt(s.last, m).padStart(10)}${fmt(s.slope, m).padStart(13)}${(s.limit === null ? '-' : fmt(s.limit, m)).padStart(10)}  ${v}${extra ?? ''}`);
  }
  return lines.join('\n');
}

function report(results, header) {
  const lines = [header];
  let grows = 0;
  for (const r of results) {
    if (r.footprint) {
      const f = r.footprint;
      const kb = (x) => `${(x.used / 1024).toFixed(0)} KB (old space ${(x.objects / 1024).toFixed(0)} KB, code and bytecode ${(x.code / 1024).toFixed(0)} KB)`;
      lines.push('', 'Heap held by the extension (heap used after GC, minus the heap before it was loaded; default settings):',
        `  after activation, first reading in           ${kb(f.activated)}`,
        `  after first use (dashboard, process table)   ${kb(f.used)}`,
        `  after closing, window past the idle delay    ${kb(f.closed)}`,
        `  after deactivation                           ${kb(f.deactivated)}`,
        `  (heap before loading: ${(f.base.used / 1024).toFixed(0)} KB; the Linux process list kept after closing, ${f.procsRows} rows: ${(f.procsHeld / 1024).toFixed(1)} KB)`);
      continue;
    }
    const sum = summaryOf(r);
    const a = r.activity;
    lines.push('', table(`Day "${r.variant}": ${r.rounds} rounds, ${a.samples} samples, ${(r.ms / 1000).toFixed(0)} s`,
      MEASURES.map(m => ({ m, s: sum[m.key] }))));
    lines.push(`  replayed: ${a.opens} dashboard opens, ${a.shows} hide and show, ${a.focus} focus lost and regained, ${a.battery} pauses on battery, ` +
      `${a.settings} settings changes, ${a.pauses} pause and resume, ${a.restarts} Restart Collector, ${a.dies} collector deaths ` +
      `(${a.diesWaited} restarts waited for in real time), ${a.fallbacks} helper failures, ${a.ends} ends from the table, ${a.idle} idle stretches` +
      (a.dxgSamples ? `, ${a.dxgSamples} samples with /dev/dxg rows` : ''));
    lines.push(`  processes started: ${Object.entries(r.spawned).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    lines.push(`  log: ${a.logLines} lines, ${(a.logBytes / 1024).toFixed(0)} KB over the run`);
    const l = r.left;
    lines.push(`  left after deactivate: ${l.timeouts} timeouts, ${l.intervals} intervals, ${l.children} child processes, ${l.group} processes in the group, ` +
      `${l.listeners} listeners, ${l.commands} commands; active resources: ${l.resources.join(', ') || 'none'}`);
    grows += MEASURES.filter(m => sum[m.key].verdict === 'grows').length;
  }
  lines.push('', grows ? `${grows} measure(s) grow beyond their limit.` : 'Every measure is flat.');
  return { text: lines.join('\n'), grows };
}

/** The median of several runs, measure by measure, with the spread of the slopes. */
function medianReport(runs) {
  const lines = [`Median of ${runs.length} runs.`];
  let grows = 0;
  const variants = new Map();
  for (const run of runs) {
    for (const r of run.results) {
      const key = r.footprint ? 'footprint' : r.variant;
      if (!variants.has(key)) {
        variants.set(key, []);
      }
      variants.get(key).push(r);
    }
  }
  for (const [key, rs] of variants) {
    if (key === 'footprint') {
      const part = (k, p) => median(rs.map(r => r.footprint[k][p])) / 1024;
      const kb = (k) => `${part(k, 'used').toFixed(0)} KB (old space ${part(k, 'objects').toFixed(0)} KB, code and bytecode ${part(k, 'code').toFixed(0)} KB); runs: ${rs.map(r => (r.footprint[k].used / 1024).toFixed(0)).join(', ')}`;
      lines.push('', 'Heap held by the extension (median, with each run):',
        `  after activation, first reading in           ${kb('activated')}`,
        `  after first use (dashboard, process table)   ${kb('used')}`,
        `  after closing, window past the idle delay    ${kb('closed')}`,
        `  after deactivation                           ${kb('deactivated')}`,
        `  the Linux process list kept after closing (${rs[0].footprint.procsRows} rows): ${(median(rs.map(r => r.footprint.procsHeld)) / 1024).toFixed(1)} KB; runs: ${rs.map(r => (r.footprint.procsHeld / 1024).toFixed(1)).join(', ')}`);
      continue;
    }
    const sums = rs.map(summaryOf);
    const rows = MEASURES.map(m => {
      const st = (f) => median(sums.map(s => s[m.key][f]));
      const slopes = sums.map(s => s[m.key].slope);
      const s = { first: st('first'), median: st('median'), last: st('last'), slope: st('slope'), limit: limitFor(m, key) };
      s.verdict = verdict(s.slope, s.limit);
      if (s.verdict === 'grows') {
        grows++;
      }
      return { m, s, extra: `   (slopes ${fmt(Math.min(...slopes), m)} to ${fmt(Math.max(...slopes), m)})` };
    });
    const samples = median(rs.map(r => r.activity.samples));
    lines.push('', table(`Day "${key}": ${rs[0].rounds} rounds, median ${samples} samples, ${(median(rs.map(r => r.ms)) / 1000).toFixed(0)} s`, rows));
  }
  lines.push('', grows ? `${grows} measure(s) grow beyond their limit.` : 'Every measure is flat.');
  return { text: lines.join('\n'), grows };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.child) {
    await runChild(o);
    // Whatever is still running here was reported already; it must not keep this process.
    process.exit(0);
  }
  if (o.median) {
    const { text, grows } = medianReport(o.median.map(f => JSON.parse(fs.readFileSync(f, 'utf8'))));
    console.log(text);
    return grows ? 1 : 0;
  }
  if (process.platform !== 'linux') {
    // The stand-ins for nvidia-smi, gpumon.exe and wsl.exe are shell scripts, and the
    // processes left behind are counted from /proc.
    console.error(`npm run soak needs Linux: it starts shell-script stand-ins (#!/bin/sh, #!/bin/bash) and reads /proc. This is ${process.platform}.`);
    return 2;
  }
  if (!fs.existsSync(path.join(OUT, 'extension.js'))) {
    throw new Error('out/ has no build: run npm run compile first');
  }
  const header = `GPU Monitor soak: Node ${process.version}, ${process.platform} ${process.arch}, the built extension in out/ with the tests' vscode stand-in and fake nvidia-smi (not VS Code).`;
  const jobs = (o.footprint ? ['footprint'] : []).concat(o.variants);
  const results = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-soak-run-'));
  try {
    for (const job of jobs) {
      const file = path.join(work, `${job}.json`);
      const args = ['--expose-gc', __filename, '--child', job, '--result', file, '--rounds', String(o.rounds), '--idle-rounds', String(o.idleRounds)];
      if (o.plantLeak) {
        args.push('--plant-leak');
      }
      const r = cp.spawnSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: 900000, killSignal: 'SIGKILL' });
      if (r.status !== 0 || !fs.existsSync(file)) {
        throw new Error(`${job} failed (exit ${r.status ?? r.signal})`);
      }
      results.push(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
  }
  finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const { text, grows } = report(results, header);
  console.log(text);
  if (o.out) {
    fs.writeFileSync(o.out, JSON.stringify({ node: process.version, date: new Date().toISOString(), results }));
  }
  return grows ? 1 : 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, e => {
    console.error(e?.stack ?? e);
    process.exit(2);
  });
}

module.exports = { median, slope, summarize, verdict, limitFor, MEASURES };
