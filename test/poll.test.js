'use strict';
// When the Linux/WSL poll backend publishes, and with which nvidia-smi. Driven against
// the fake nvidia-smi; nothing here ends a process.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { service, fakeSmi, sleep } = require('./support/load');
const stub = require('./support/vscode');

// The Linux poll backend: nvidia-smi in loop mode drives the samples. macOS reads ioreg
// and Windows runs a collector, so this backend runs only on Linux. The fake nvidia-smi's
// time stamps also need GNU date.
const ONLY_LINUX = process.platform !== 'linux' && 'tests the Linux poll backend, which runs only on Linux';
const linux = !ONLY_LINUX;
const smi = linux ? fakeSmi() : undefined;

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
  svc.onSnapshot(s => snaps.push({ ...s, at: Date.now() }));
  return { svc, snaps };
}

async function until(cond, ms) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) {
    await sleep(10);
  }
  return Date.now() - t0;
}

/** Run with these extra environment variables for the fake nvidia-smi. */
async function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  }
  finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) {
        delete process.env[k];
      }
      else {
        process.env[k] = v;
      }
    }
  }
}

// The fake writes the time it printed a row into the power field.
const age = (s) => s.ts - s.adapters[0].powerW;

test('background: each snapshot carries the reading just taken, not one a whole interval old', { skip: ONLY_LINUX }, async () => {
  await withEnv({ FAKE_SMI_STAMP: '1' }, async () => {
    const { svc, snaps } = make({ pollIntervalMs: 500, unfocusedPollIntervalMs: 1500 });
    svc.setMode('slow');
    svc.start();
    await sleep(6000);
    svc.dispose();
    const read = snaps.filter(s => s.adapters.length);
    assert.ok(read.length >= 3, `${read.length} snapshots`);
    const ages = read.map(age);
    assert.ok(ages.every(a => a >= 0 && a < 750), `reading ages in ms: ${ages.join(', ')}`);
  });
});

test('focused: one snapshot per reading, not a second one from a timer', { skip: ONLY_LINUX }, async () => {
  await withEnv({ FAKE_SMI_STAMP: '1' }, async () => {
    const { svc, snaps } = make({ pollIntervalMs: 500 });
    svc.start();
    await until(() => snaps.length, 3000);
    const n0 = snaps.length;
    await sleep(3000);
    svc.dispose();
    const n = snaps.length - n0;
    assert.ok(n >= 4 && n <= 8, `${n} snapshots in 3 s at a 500 ms interval`);
    const ages = snaps.slice(n0).map(age);
    assert.ok(ages.every(a => a >= 0 && a < 250), `reading ages in ms: ${ages.join(', ')}`);
  });
});

test('the first snapshot already has the NVIDIA adapter', { skip: ONLY_LINUX }, async () => {
  for (const mode of ['normal', 'slow']) {
    const { svc, snaps } = make();
    svc.setMode(mode);
    svc.start();
    await until(() => snaps.length, 3000);
    svc.dispose();
    assert.ok(snaps.length, `no snapshot (${mode})`);
    assert.equal(snaps[0].adapters.length, 1, `first snapshot in ${mode} mode has no adapter`);
  }
});

test('a failing nvidia-smi still lets a snapshot through soon', { skip: ONLY_LINUX }, async () => {
  await withEnv({ FAKE_SMI_FAIL: '1' }, async () => {
    const { svc, snaps } = make({ pollIntervalMs: 2000 });
    const t0 = Date.now();
    svc.start();
    const ms = await until(() => snaps.length, 4000);
    svc.dispose();
    assert.ok(snaps.length, 'no snapshot at all');
    assert.ok(ms < 2500, `first snapshot after ${Date.now() - t0} ms`);
    assert.equal(snaps[0].adapters.filter(a => a.nvidia).length, 0);
  });
});

test('the process list uses the nvidia-smi that was found, also when it is not on PATH', { skip: ONLY_LINUX }, async () => {
  smi.apps(['4321, /usr/bin/python3, 100']);
  const { svc, snaps } = make();
  svc.start();
  await until(() => snaps.some(s => s.adapters.length), 3000);
  // As in WSL, where nvidia-smi can live in /usr/lib/wsl/lib without being on PATH.
  const saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  try {
    svc.setProcessDetail(true, true);
    await until(() => snaps.some(s => s.processes.length), 3000);
  }
  finally {
    process.env.PATH = saved;
    svc.dispose();
  }
  const last = snaps[snaps.length - 1];
  assert.equal(last.processes.length, 1);
  assert.equal(last.processes[0].pid, 4321);
});

test('showing the dashboard again brings process rows at once, not after an interval', { skip: ONLY_LINUX }, async () => {
  smi.apps(['4321, /usr/bin/python3, 100']);
  const { svc, snaps } = make({ pollIntervalMs: 3000 });
  svc.start();
  svc.setProcessDetail(true, false);
  await until(() => snaps.some(s => s.adapters.length), 3000);
  await sleep(200);
  const n0 = snaps.length;
  const t0 = Date.now();
  svc.setProcessDetail(true, true);
  const ms = await until(() => snaps.slice(n0).some(s => s.processes.length), 4000);
  svc.dispose();
  assert.ok(snaps.slice(n0).some(s => s.processes.length), 'no process rows');
  assert.ok(ms < 1000, `process rows after ${Date.now() - t0} ms`);
});

test('a restart while a one-shot call is running leaves one polling loop, not two', { skip: ONLY_LINUX }, async () => {
  const { svc } = make({ pollIntervalMs: 500, unfocusedPollIntervalMs: 1000 });
  // setMode starts the service, and start() at once restarts it while the first
  // one-shot nvidia-smi is still out.
  svc.setMode('slow');
  svc.start();
  await sleep(1000);
  const n0 = smi.starts().length;
  await sleep(4000);
  svc.dispose();
  const n = smi.starts().length - n0;
  assert.ok(n >= 3 && n <= 5, `${n} one-shot calls in 4 s at a 1 s interval`);
});
