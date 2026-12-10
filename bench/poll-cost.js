'use strict';
// Measures what the extension costs on Linux and WSL, where it polls nvidia-smi.
//
//   node bench/poll-cost.js [outDir] [scenario] [seconds]
//
// scenario: focused (status bar only), background (window unfocused), dashboard
// (dashboard visible) or hidden-dashboard (dashboard open in a background tab), or scan
// (the /proc walk for /dev/dxg alone; see scanBench below).
// Prints one JSON line: activation time, processes started per minute, CPU of the
// host process and of the processes it started, and memory.
//
// nvidia-smi is the tests' stand-in (test/support/fake-nvidia-smi), put first on PATH,
// so the bench never wakes a real GPU; the line names it under "smi". Set
// BENCH_REAL_SMI=1 to measure with the real one instead.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { performance } = require('perf_hooks');
const stub = require('../test/support/vscode');

const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'out'));
const scenario = process.argv[3] || 'focused';
const seconds = Number(process.argv[4] || 30);
const smi = process.env.BENCH_REAL_SMI === '1' ? 'real' : 'stand-in';
let smiLog;
if (smi === 'stand-in') {
  const { fakeSmi } = require('../test/support/load');
  fakeSmi();
  smiLog = process.env.FAKE_SMI_LOG;
}

const spawned = [];
for (const name of ['spawn', 'execFile', 'exec', 'fork']) {
  const orig = cp[name];
  cp[name] = function (...args) {
    spawned.push({ name, cmd: String(args[0]), at: performance.now() });
    return orig.apply(this, args);
  };
}

// cutime and cstime of /proc/self/stat: CPU used by children that have been waited for.
function childCpuMs() {
  const f = fs.readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /, '').split(' ');
  return (Number(f[13]) + Number(f[14])) * 10;
}

async function main() {
  const vscode = stub.install();
  vscode.config.set('unfocusedDelayMs', 0);
  const root = path.dirname(outDir);
  const t0 = performance.now();
  const ext = require(path.join(outDir, 'extension.js'));
  const t1 = performance.now();
  const ctx = stub.context(root);
  ext.activate(ctx);
  const t2 = performance.now();
  if (scenario === 'background') {
    vscode.setFocused(false);
  }
  if (scenario === 'dashboard' || scenario === 'hidden-dashboard') {
    await vscode.commands.executeCommand('gpuMonitor.showDashboard');
    if (scenario === 'hidden-dashboard') {
      vscode.panels[0].setVisible(false);
    }
  }
  // Settle: the first second includes start-up work, which is not the steady state.
  await new Promise(r => setTimeout(r, 1000));
  const spawnsBefore = spawned.length;
  const cpu0 = process.cpuUsage();
  const child0 = childCpuMs();
  const wall0 = performance.now();
  await new Promise(r => setTimeout(r, seconds * 1000));
  const wall = performance.now() - wall0;
  const cpu = process.cpuUsage(cpu0);
  const spawns = spawned.length - spawnsBefore;
  const mem = process.memoryUsage();
  ext.deactivate();
  for (const d of ctx.subscriptions) {
    try { d.dispose(); } catch { /* already gone */ }
  }
  // Let killed children exit and be reaped, so their CPU time is counted.
  await new Promise(r => setTimeout(r, 1500));
  const childMs = childCpuMs() - child0;
  const result = {
    scenario,
    seconds,
    requireMs: +(t1 - t0).toFixed(2),
    activateMs: +(t2 - t1).toFixed(2),
    spawnsPerMin: +(spawns * 60000 / wall).toFixed(1),
    hostCpuMsPerMin: +((cpu.user + cpu.system) / 1000 * 60000 / wall).toFixed(0),
    childCpuMsPerMin: +(childMs * 60000 / wall).toFixed(0),
    rssMB: +(mem.rss / 1048576).toFixed(1),
    heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    commands: Array.from(new Set(spawned.map(s => path.basename(s.cmd)))).join(','),
    smi,
    smiStarts: smiLog ? fs.readFileSync(smiLog, 'utf8').split('\n').filter(Boolean).length : undefined
  };
  console.log(JSON.stringify(result));
  process.exit(0);
}

/**
 * scenario "scan": the /proc walk for /dev/dxg (DxgScanner in src/wsl.ts) on this
 * machine's real /proc, as the dashboard runs it inside WSL.
 *
 *   node --expose-gc bench/poll-cost.js [outDir] scan [scans] [sleepers]
 *
 * sleepers: that many `sleep` processes started first, as this user, so that the walk
 * has more processes to read; they are ended when the bench ends. Prints per-scan wall
 * and CPU time, the longest the walk held the event loop (the largest gap between two
 * setImmediate turns during a scan), and heap and resident set before and after the
 * scans, after a forced GC.
 */
async function scanBench() {
  const scans = Number(process.argv[4] || 1000);
  const count = Number(process.argv[5] || 0);
  const { DxgScanner } = require(path.join(outDir, 'wsl.js'));
  const sleepers = [];
  const end = () => {
    for (const c of sleepers) {
      try { c.kill('SIGKILL'); } catch { /* gone */ }
    }
  };
  process.on('exit', end);
  try {
    for (let i = 0; i < count; i++) {
      sleepers.push(cp.spawn('sleep', ['900'], { stdio: 'ignore' }));
    }
    await new Promise(r => setTimeout(r, 500 + count));
    const s = new DxgScanner();
    const inside = s.isInside();
    s.inside = true;
    const gc = global.gc ?? (() => { });
    const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const p95 = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length * 0.95)];
    const pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n));
    const uid = process.getuid();
    let own = 0;
    for (const p of pids) {
      try {
        if (fs.statSync(`/proc/${p}`).uid === uid) {
          own++;
        }
      }
      catch { /* gone */ }
    }
    let found = 0;
    for (let i = 0; i < 10; i++) {
      found = (await s.scan()).length;
    }
    gc();
    await new Promise(r => setTimeout(r, 100));
    gc();
    const m0 = process.memoryUsage();
    const wall = [];
    const cpu = [];
    // Resident set at each tenth of the run, to tell growth from a level it settles at.
    const rssAt = [];
    for (let i = 0; i < scans; i++) {
      if (i % Math.max(1, Math.floor(scans / 10)) === 0) {
        rssAt.push(+(process.memoryUsage().rss / 1048576).toFixed(1));
      }
      const c0 = process.cpuUsage();
      const t0 = performance.now();
      await s.scan();
      wall.push(performance.now() - t0);
      const c = process.cpuUsage(c0);
      cpu.push((c.user + c.system) / 1000);
    }
    gc();
    await new Promise(r => setTimeout(r, 100));
    gc();
    const m1 = process.memoryUsage();
    // The longest slice, measured apart from the timings above, since the measuring adds
    // a turn of its own after every slice.
    let longest = 0;
    let slices = 0;
    for (let i = 0; i < 50; i++) {
      let on = true;
      let last = performance.now();
      const tick = () => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
        slices++;
        if (on) {
          setImmediate(tick);
        }
      };
      setImmediate(tick);
      await s.scan();
      on = false;
      await new Promise(r => setImmediate(r));
    }
    console.log(JSON.stringify({
      scenario: 'scan', insideWsl: inside, scans, sleepers: count, processes: pids.length, ownProcesses: own, holders: found,
      wallMsMedian: +median(wall).toFixed(2), wallMsP95: +p95(wall).toFixed(2), wallMsMax: +Math.max(...wall).toFixed(2),
      cpuMsMedian: +median(cpu).toFixed(2), cpuMsP95: +p95(cpu).toFixed(2),
      longestSliceMs: +longest.toFixed(2), slicesPerScan: +(slices / 50).toFixed(1),
      heapUsedMB: [+(m0.heapUsed / 1048576).toFixed(2), +(m1.heapUsed / 1048576).toFixed(2)],
      rssMB: [+(m0.rss / 1048576).toFixed(1), +(m1.rss / 1048576).toFixed(1)], rssMBDuring: rssAt
    }));
  }
  finally {
    end();
  }
  process.exit(0);
}

(scenario === 'scan' ? scanBench() : main()).catch(e => { console.error(e); process.exit(1); });
