'use strict';
// When the Linux/WSL poll backend publishes, and with which nvidia-smi. Driven against
// the fake nvidia-smi; nothing here ends a process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { service, fakeSmi, sleep } = require('./support/load');
const stub = require('./support/vscode');

// The Linux poll backend: nvidia-smi in loop mode drives the samples. macOS reads ioreg
// and Windows runs a collector, so this backend runs only on Linux.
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

/**
 * Readings numbered by the fake nvidia-smi. It counts the rows it prints in a file, across
 * calls, and puts each row's number in the power field. It writes the number before it
 * prints the row. The test notes when each number first appears in the file, on Node's
 * monotonic clock, so the age of a published reading needs neither the wall clock nor a
 * second clock.
 */
function numbered() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-seq-'));
  const file = path.join(dir, 'count');
  const firstSeen = new Map();
  let top = 0;
  const look = () => {
    let n = NaN;
    try {
      n = parseInt(fs.readFileSync(file, 'utf8'), 10);
    }
    catch { /* not written yet */ }
    // A number passed over between two looks counts from this look. That only makes its
    // age look smaller, so the bound below can fail only for a reading that is really old.
    for (let i = top + 1; i <= n; i++) {
      firstSeen.set(i, performance.now());
    }
    top = Math.max(top, n || 0);
  };
  const timer = setInterval(look, 5);
  const got = [];
  return {
    file,
    got,
    /** Notes the number of a snapshot's NVIDIA reading and how long ago it first appeared. */
    note(s) {
      const nv = s.adapters.find(a => a.nvidia);
      if (!nv) {
        return;
      }
      look();
      const at = firstSeen.get(nv.powerW);
      got.push({ seq: nv.powerW, age: at === undefined ? NaN : performance.now() - at });
    },
    done() {
      clearInterval(timer);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Each snapshot carries a reading that no earlier snapshot carried, and none repeats. */
function eachNew(got) {
  const seqs = got.map(g => g.seq);
  assert.ok(seqs.every((n, i) => Number.isInteger(n) && n > 0 && (i === 0 || n > seqs[i - 1])),
    `reading numbers: ${seqs.join(', ')}`);
}

const ages = (got) => got.map(g => Math.round(g.age)).join(', ');

test('background: each snapshot carries the reading just taken, not one a whole interval old', { skip: ONLY_LINUX }, async () => {
  const r = numbered();
  try {
    await withEnv({ FAKE_SMI_STAMP: r.file }, async () => {
      const { svc } = make({ pollIntervalMs: 500, unfocusedPollIntervalMs: 1500 });
      svc.onSnapshot(s => r.note(s));
      svc.setMode('slow');
      svc.start();
      await sleep(6000);
      svc.dispose();
      assert.ok(r.got.length >= 3, `${r.got.length} snapshots`);
      eachNew(r.got);
      assert.ok(r.got.every(g => g.age >= 0 && g.age < 750), `reading ages in ms: ${ages(r.got)}`);
    });
  }
  finally {
    r.done();
  }
});

test('focused: one snapshot per reading, not a second one from a timer', { skip: ONLY_LINUX }, async () => {
  const r = numbered();
  try {
    await withEnv({ FAKE_SMI_STAMP: r.file }, async () => {
      const { svc, snaps } = make({ pollIntervalMs: 500 });
      svc.onSnapshot(s => r.note(s));
      svc.start();
      await until(() => snaps.length, 3000);
      const n0 = snaps.length;
      await sleep(3000);
      svc.dispose();
      const n = snaps.length - n0;
      assert.ok(n >= 4 && n <= 8, `${n} snapshots in 3 s at a 500 ms interval`);
      eachNew(r.got);
      assert.ok(r.got.every(g => g.age >= 0 && g.age < 250), `reading ages in ms: ${ages(r.got)}`);
    });
  }
  finally {
    r.done();
  }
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

test('stop() leaves no timer of the polling loop behind', { skip: ONLY_LINUX }, () => {
  const { svc } = make();
  // Every timeout made between start() and stop(), run with nothing in between, so no
  // other test's timer can be counted. stop() must have cleared them all.
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  const pending = new Map();
  global.setTimeout = function (fn, ms, ...args) {
    const t = realSet(function (...a) {
      pending.delete(t);
      return fn.apply(this, a);
    }, ms, ...args);
    pending.set(t, ms);
    return t;
  };
  global.clearTimeout = function (t) {
    pending.delete(t);
    return realClear(t);
  };
  let before;
  try {
    svc.start();
    before = Array.from(pending.values());
    svc.stop();
  }
  finally {
    global.setTimeout = realSet;
    global.clearTimeout = realClear;
  }
  const left = Array.from(pending.values());
  for (const t of pending.keys()) {
    realClear(t);
  }
  svc.dispose();
  // The wait for the first reading was made, so the fake nvidia-smi was found and the
  // check below is not empty for want of it.
  assert.ok(before.includes(1500), `timeouts pending before stop(), by delay in ms: ${before.join(', ')}`);
  assert.deepStrictEqual(left, [], `timeouts still pending after stop(), by delay in ms: ${left.join(', ')}`);
});

test('the process list is let go when the dashboard is closed or hidden', { skip: ONLY_LINUX }, async () => {
  const apps = process.env.FAKE_SMI_APPS;
  smi.apps(['4321, /usr/bin/python3, 100', '4322, /usr/bin/python3, 200']);
  const { svc, snaps } = make();
  try {
    svc.start();
    // Closed (setProcessDetail(false)), then hidden in a background tab (open, not visible).
    for (const [open, visible] of [[false, false], [true, false]]) {
      svc.setProcessDetail(true, true);
      const n0 = snaps.length;
      await until(() => snaps.slice(n0).some(s => s.processes.length === 2), 4000);
      assert.ok(snaps.slice(n0).some(s => s.processes.length === 2), `no process rows (open ${open}, visible ${visible})`);
      svc.setProcessDetail(open, visible);
      // Only the dashboard shows the rows, and they are read again when it is shown.
      const kept = svc.procs.length;
      assert.equal(kept, 0, `${kept} process rows kept with the dashboard ${open ? 'hidden' : 'closed'}`);
    }
    const n1 = snaps.length;
    svc.setProcessDetail(true, true);
    await until(() => snaps.slice(n1).some(s => s.processes.length === 2), 4000);
    assert.ok(snaps.slice(n1).some(s => s.processes.length === 2), 'no process rows after showing the dashboard again');
  }
  finally {
    svc.dispose();
    if (apps === undefined) {
      delete process.env.FAKE_SMI_APPS;
    }
    else {
      process.env.FAKE_SMI_APPS = apps;
    }
  }
});

test('a process list that arrives after the dashboard was closed is not kept', { skip: ONLY_LINUX }, async () => {
  const { svc, snaps } = make();
  // The nvidia-smi query for the process list is held until the dashboard has closed.
  let answer;
  svc.linuxProcesses = () => new Promise(r => {
    answer = () => r([{ pid: 4321, name: 'python3', title: 'python3', detail: null, path: '/usr/bin/python3', util: null, memMB: 100, sharedMB: 0, gpu: 0, start: null }]);
  });
  try {
    svc.start();
    svc.setProcessDetail(true, true);
    await until(() => answer, 4000);
    assert.ok(answer, 'the process list was not asked for');
    svc.setProcessDetail(false);
    const n0 = snaps.length;
    answer();
    await until(() => snaps.length > n0, 2000);
    // The snapshot from that query is published as before; the rows are not kept.
    assert.equal(snaps[n0]?.processes.length, 1);
    assert.equal(svc.procs.length, 0, `${svc.procs.length} process rows kept with the dashboard closed`);
  }
  finally {
    svc.dispose();
  }
});

test('nvidia-smi rows take their name and detail by the same rule as the /proc rows', { skip: ONLY_LINUX }, async () => {
  // Real processes, so their /proc entries are real: a shell started through a link named
  // python3 is "python3 <script>" in /proc. Each script waits on its stdin, which this
  // test holds, so none outlives the test.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-label-'));
  fs.symlinkSync('/bin/sh', path.join(dir, 'python3'));
  const marked = 'run\u202etxt.py';
  for (const f of ['secret_token', marked]) {
    fs.writeFileSync(path.join(dir, f), 'read x\n');
  }
  const cp = require('child_process');
  const kids = ['secret_token', marked].map(f => cp.spawn(path.join(dir, 'python3'), [f], { cwd: dir, stdio: ['pipe', 'ignore', 'ignore'] }));
  // A PID no process has (above Linux's highest), so nothing of it can be read from /proc.
  const gone = 99999999;
  const apps = process.env.FAKE_SMI_APPS;
  // The names nvidia-smi gives: a long one, and one with a direction mark in it.
  smi.apps([`${kids[0].pid}, /opt/app/my_inference_server, 100`, `${kids[1].pid}, /usr/bin/py\u202ethon3, 50`, `${gone}, /opt/py\u0085thon\u202e, 10`]);
  const { svc, snaps } = make();
  try {
    await until(() => kids.every(k => {
      try {
        return fs.readFileSync(`/proc/${k.pid}/cmdline`, 'utf8').includes('\0');
      }
      catch {
        return false;
      }
    }), 3000);
    svc.start();
    svc.setProcessDetail(true, true);
    const has = (s) => [kids[0].pid, kids[1].pid, gone].every(pid => s.processes.some(p => p.pid === pid));
    await until(() => snaps.some(has), 4000);
    const last = snaps.filter(has).pop();
    assert.ok(last, 'no snapshot with the three rows');
    const row = (pid) => last.processes.find(p => p.pid === pid);
    // The name is nvidia-smi's file name, whole: not comm, which Linux cuts at 15
    // characters and a process can change.
    assert.equal(row(kids[0].pid).name, 'my_inference_server');
    assert.equal(row(kids[0].pid).title, 'my_inference_server');
    // Not a script file name: an interpreter's argument may be a key, so no detail, as
    // for a /proc row.
    assert.equal(row(kids[0].pid).detail, null);
    // A direction mark becomes a space, in the name and in the argument, so "run txt.py"
    // is no script name either.
    assert.equal(row(kids[1].pid).name, 'py thon3');
    assert.equal(row(kids[1].pid).detail, null);
    // Without /proc, the name nvidia-smi gives, without controls or direction marks.
    assert.equal(row(gone).name, 'py thon');
    assert.equal(row(gone).title, 'py thon');
    assert.equal(row(gone).detail, null);
    assert.equal(row(gone).memMB, 10);
  }
  finally {
    svc.dispose();
    for (const k of kids) {
      k.stdin.end();
      k.kill();
    }
    if (apps === undefined) {
      delete process.env.FAKE_SMI_APPS;
    }
    else {
      process.env.FAKE_SMI_APPS = apps;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
