'use strict';
// GpuService on Linux (and WSL), driven against a fake nvidia-smi. Nothing here ends a
// process that the test did not start itself.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { service, fakeSmi, sleep } = require('./support/load');
const stub = require('./support/vscode');

// The Linux backend (nvidia-smi in loop mode, process start times from /proc) runs only
// on Linux: macOS reads ioreg and Windows runs a collector.
const ONLY_LINUX = process.platform !== 'linux' && 'tests the Linux backend, which runs only on Linux';
const linux = !ONLY_LINUX;
const smi = linux ? fakeSmi() : undefined;

// Every service made here is disposed at the end, also when an assertion failed early,
// so that no timer or nvidia-smi outlives the test run.
const made = [];
test.after(() => {
  for (const svc of made) {
    svc.dispose();
  }
});

function make(config = {}) {
  const mod = service();
  for (const [k, v] of Object.entries({ pollIntervalMs: 500, unfocusedPollIntervalMs: 1000, ...config })) {
    mod.vscode.config.set(k, v);
  }
  const svc = new mod.GpuService(stub.context(path.join(__dirname, '..')));
  made.push(svc);
  const snaps = [];
  svc.onSnapshot(s => snaps.push(s));
  return { svc, snaps, mod };
}

function sleeper() {
  const child = cp.spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise(r => child.on('exit', (code, signal) => r(signal)));
  return { child, exited };
}

test('linuxStart reads field 22 even when the name holds spaces and parentheses', () => {
  const { linuxStart } = service();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-proc-'));
  try {
    fs.mkdirSync(path.join(root, '77'));
    const rest = 'S 1 77 77 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10';
    fs.writeFileSync(path.join(root, '77', 'stat'), `77 (evil) S 1 2 3 4 (x) ${rest}\n`);
    assert.equal(linuxStart(77, root), '987654');
    assert.equal(linuxStart(78, root), null);
  }
  finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('focused: one nvidia-smi in loop mode, not one per sample', { skip: ONLY_LINUX }, async () => {
  const before = smi.starts().length;
  const { svc, snaps } = make();
  const t0 = Date.now();
  svc.start();
  while (!snaps.some(s => s.adapters.length) && Date.now() - t0 < 3000) {
    await sleep(20);
  }
  const firstMs = Date.now() - t0;
  await sleep(2500);
  svc.dispose();
  const starts = smi.starts().slice(before);
  assert.ok(firstMs < 1500, `first reading after ${firstMs} ms`);
  assert.equal(starts.length, 1, starts.join('\n'));
  assert.match(starts[0], /-lms 500/);
  const a = snaps[snaps.length - 1].adapters[0];
  assert.equal(a.name, 'NVIDIA GeForce Test GPU');
  assert.equal(a.tempC, 45);
  assert.ok(snaps.length >= 5);
});

test('background: one-shot calls at the slow rate, and back to loop mode on focus', { skip: ONLY_LINUX }, async () => {
  const before = smi.starts().length;
  const { svc } = make();
  svc.start();
  await sleep(300);
  svc.setMode('slow');
  await sleep(2300);
  const slow = smi.starts().slice(before + 1);
  assert.ok(slow.length >= 2 && slow.length <= 4, slow.join('\n'));
  assert.ok(slow.every(l => !l.includes('-lms')));
  svc.setMode('normal');
  await sleep(300);
  svc.dispose();
  const last = smi.starts().slice(-1)[0];
  assert.match(last, /-lms 500/);
});

test('dispose ends the nvidia-smi it started', { skip: ONLY_LINUX }, async () => {
  const { svc } = make();
  svc.start();
  await sleep(300);
  const child = svc.nv.child;
  assert.ok(child && child.exitCode === null);
  const exited = new Promise(r => child.on('exit', r));
  svc.dispose();
  await exited;
});

test('process detail: none while the dashboard is hidden, at most every 5 s while shown', { skip: ONLY_LINUX }, async () => {
  smi.apps(['4321, /usr/bin/python3, 100']);
  const before = smi.starts().length;
  const { svc, snaps } = make();
  svc.start();
  svc.setProcessDetail(true, false);
  await sleep(1200);
  const apps = () => smi.starts().slice(before).filter(l => l.includes('--query-compute-apps')).length;
  assert.equal(apps(), 0);
  svc.setProcessDetail(true, true);
  await sleep(2200);
  assert.equal(apps(), 1);
  assert.equal(snaps[snaps.length - 1].processes[0].pid, 4321);
  svc.setProcessDetail(false);
  svc.dispose();
});

test('Linux kill: refused for a changed start time, done for the listed one', { skip: ONLY_LINUX }, async () => {
  const { svc, mod } = make();
  const { child, exited } = sleeper();
  try {
    const start = mod.linuxStart(child.pid);
    await assert.rejects(svc.kill(child.pid, String(Number(start) + 1)), /no longer running/);
    await assert.rejects(svc.kill(child.pid, null), /no longer running/);
    assert.equal(child.signalCode, null);
    await svc.kill(child.pid, start);
    assert.equal(await exited, 'SIGTERM');
  }
  finally {
    child.kill('SIGKILL');
    svc.dispose();
  }
});

test('Windows collector not running: nothing is ended by PID alone', async () => {
  const { svc } = make();
  svc.backend = 'native';
  const real = process.kill;
  const calls = [];
  process.kill = (...args) => { calls.push(args); };
  try {
    await assert.rejects(svc.kill(4242, '133000000000000000'), /collector is not running/);
  }
  finally {
    process.kill = real;
  }
  assert.equal(calls.length, 0);
  svc.dispose();
});

test('Windows collector running: the kill request carries the creation time', async () => {
  const { svc } = make();
  svc.backend = 'native';
  const lines = [];
  svc.child = { stdin: { writable: true, write: (l) => lines.push(l) }, kill() { } };
  await assert.rejects(svc.kill(4242, 'abc'), /cannot be ended/);
  const p = svc.kill(4242, '133000000000000000');
  assert.deepEqual(lines, ['kill 4242 133000000000000000\n']);
  svc.kills.get(4242)();
  await p;
  const q = svc.kill(4243, '1');
  svc.kills.get(4243)('access denied or process already gone');
  await assert.rejects(q, /access denied/);
  svc.child = undefined;
  svc.dispose();
});

test('PowerShell fallback: nothing is ended, since it cannot check the PID', async () => {
  const { svc } = make();
  svc.backend = 'legacy';
  const real = process.kill;
  const calls = [];
  process.kill = (...args) => { calls.push(args); };
  try {
    await assert.rejects(svc.kill(4242, null), /PowerShell collector/);
    await assert.rejects(svc.kill(4242, undefined), /PowerShell collector/);
  }
  finally {
    process.kill = real;
  }
  assert.equal(calls.length, 0);
  svc.dispose();
});

/** A stand-in for a collector process: stdout to write lines to, and an exit to fire. */
function fakeCollector() {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const child = new EventEmitter();
  child.pid = 99999;
  child.stdout = new PassThrough();
  child.kill = () => { };
  return child;
}

test('a collector that keeps exiting after its first snapshot is restarted less and less often', async () => {
  const { svc, mod } = make();
  svc.backend = 'legacy';
  const delays = [];
  try {
    for (let i = 0; i < 4; i++) {
      const child = fakeCollector();
      svc.watch(child, svc.epoch, 'PowerShell collector');
      // The counter-free first snapshot, then the exit that follows when the counter
      // query cannot be opened.
      child.stdout.write(JSON.stringify({ ts: Date.now(), platform: 'windows', adapters: [], processes: [] }) + '\n');
      await sleep(20);
      child.emit('exit', 1);
      clearTimeout(svc.restartTimer);
      svc.restartTimer = undefined;
      const line = mod.vscode.log.filter(l => /restarting in/.test(l)).pop();
      delays.push(Number(/restarting in (\d+) s/.exec(line)[1]));
    }
  }
  finally {
    svc.dispose();
  }
  assert.deepStrictEqual(delays, [3, 6, 12, 24]);
});

test('a collector that has delivered counter snapshots starts from the shortest delay again', async () => {
  const { svc, mod } = make();
  svc.backend = 'legacy';
  try {
    svc.failures = 3;
    const child = fakeCollector();
    svc.watch(child, svc.epoch, 'PowerShell collector');
    for (let i = 0; i < 2; i++) {
      child.stdout.write(JSON.stringify({ ts: Date.now(), platform: 'windows', adapters: [], processes: [] }) + '\n');
    }
    await sleep(20);
    child.emit('exit', 1);
    clearTimeout(svc.restartTimer);
    svc.restartTimer = undefined;
    assert.match(mod.vscode.log.filter(l => /restarting in/.test(l)).pop(), /restarting in 3 s/);
  }
  finally {
    svc.dispose();
  }
});

test('macOS: system_profiler and ioreg are run by absolute path, never looked up on PATH', async () => {
  const { svc } = make();
  const real = cp.execFile;
  const commands = [];
  cp.execFile = (cmd, args, opts, cb) => {
    commands.push(cmd);
    setImmediate(cb, new Error('not available here'), '', '');
  };
  try {
    svc.loadMacNames();
    await svc.collectMac();
  }
  finally {
    cp.execFile = real;
    svc.dispose();
  }
  assert.deepStrictEqual(commands.sort(), ['/usr/sbin/ioreg', '/usr/sbin/system_profiler']);
});

test('names from other programs cannot add lines to the log', () => {
  const { svc, mod } = make();
  svc.backend = 'native';
  svc.nvState = 'resting';
  // No nvidia-smi is started; only the log lines matter here.
  svc.nv.start = () => { };
  const forged = 'Evil App\n[2026-01-01T00:00:00.000Z] collector exited (code 0)\r\u0007\u001b[31m\u007f\u2028end';
  const snap = () => ({
    ts: Date.now(), platform: 'win32', processes: [],
    adapters: [{ id: 0, name: 'NVIDIA Test GPU', vendor: 'nvidia', integrated: false, util: 50, engines: {}, memUsedMB: 1, memTotalMB: 2, memSharedMB: 0,
      power: 'D0', top: { pid: 7, name: 'evil', title: forged, util: 50 } }]
  });
  try {
    svc.handle(snap());
    // An hour later: the summary names the processes that used the GPU.
    svc.nvTallyFrom = Date.now() - 3600001;
    svc.handle(snap());
    svc.log(`collector: ${forged}`);
  }
  finally {
    svc.dispose();
  }
  const lines = mod.vscode.log;
  assert.ok(lines.some(l => /NVIDIA GPU is working \(busiest: Evil App \[2026/.test(l)), lines.join('\n'));
  assert.ok(lines.some(l => /over the last hour: .*used by Evil App/.test(l)), lines.join('\n'));
  for (const l of lines) {
    assert.doesNotMatch(l, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/, JSON.stringify(l));
  }
});
