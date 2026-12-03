'use strict';
// Measures what the extension costs on Linux and WSL, where it polls nvidia-smi.
//
//   node bench/poll-cost.js [outDir] [scenario] [seconds]
//
// scenario: focused (status bar only), background (window unfocused), dashboard
// (dashboard visible) or hidden-dashboard (dashboard open in a background tab).
// Prints one JSON line: activation time, processes started per minute, CPU of the
// host process and of the processes it started, and memory.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { performance } = require('perf_hooks');
const stub = require('../test/support/vscode');

const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'out'));
const scenario = process.argv[3] || 'focused';
const seconds = Number(process.argv[4] || 30);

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
    commands: Array.from(new Set(spawned.map(s => path.basename(s.cmd)))).join(',')
  };
  console.log(JSON.stringify(result));
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
