'use strict';
// NvidiaSource against the fake nvidia-smi when things go wrong: a field the driver
// does not know, a run of failures that have nothing to do with the fields, a binary
// that cannot be started, loop mode going silent without exiting, and a first reading
// that is slow to come. Every process here is a fake nvidia-smi this test started. The
// fake is a #!/bin/sh script started directly, which Windows cannot do, so these tests
// are skipped on Windows.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NvidiaSource } = require('../out/nvidia');
const { sleep } = require('./support/load');

const NO_SHELL = process.platform === 'win32' && 'Windows cannot start the #!/bin/sh fake nvidia-smi directly';
const FAKE = path.join(__dirname, 'support', 'fake-nvidia-smi');

const made = [];
test.after(() => {
  for (const nv of made) {
    nv.stop();
  }
});

function source(exe = FAKE) {
  const lines = [];
  const nv = new NvidiaSource(m => lines.push(m));
  nv.exe = exe;
  made.push(nv);
  return { nv, lines };
}

async function until(cond, ms) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) {
    await sleep(20);
  }
  return cond();
}

function withEnv(vars) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    }
    else {
      process.env[k] = v;
    }
  }
  return () => withEnv(old);
}

test('a field the driver does not know moves to a smaller field set, and it stays there', { skip: NO_SHELL }, async () => {
  const restore = withEnv({ FAKE_SMI_REJECT: 'clocks_event_reasons.active' });
  try {
    const { nv } = source();
    nv.start(500, true);
    assert.ok(await until(() => nv.latest(5000).length > 0, 3000), 'no reading');
    assert.ok(nv.fields.includes('clocks_throttle_reasons.active'), nv.fields.join(','));
    assert.ok(nv.fields.includes('pstate'));
    nv.stop();
  }
  finally {
    restore();
  }
});

test('failures that every field set shares do not give up the full field set', { skip: NO_SHELL }, async () => {
  const restore = withEnv({ FAKE_SMI_FAIL: '1' });
  let nv, lines;
  try {
    ({ nv, lines } = source());
    nv.start(500, true);
    // All three field sets fail; then it waits before trying again.
    assert.ok(await until(() => lines.some(l => /retrying in/.test(l)), 3000), lines.join('\n'));
  }
  finally {
    restore();
  }
  // The driver is back (as after a resume from sleep). A restart now must ask for
  // the full field set again, not the basic one.
  nv.stop();
  nv.start(500, true);
  assert.ok(await until(() => nv.latest(5000).length > 0, 3000), 'no reading after recovery');
  assert.ok(nv.fields.includes('pstate'), `fields after recovery: ${nv.fields.join(',')}`);
  assert.strictEqual(nv.latest(5000)[0].pstate, 'P2');
  nv.stop();
});

test('a binary that cannot be started is retried, and readings come once it can', { skip: NO_SHELL }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smi-'));
  const exe = path.join(dir, 'nvidia-smi');
  try {
    fs.copyFileSync(FAKE, exe);
    fs.chmodSync(exe, 0o644);
    const { nv, lines } = source(exe);
    nv.start(500, true);
    assert.ok(await until(() => lines.some(l => /retrying in/.test(l)), 3000), `no retry planned: ${lines.join('\n')}`);
    fs.chmodSync(exe, 0o755);
    assert.ok(await until(() => nv.latest(5000).length > 0, 8000), `no reading: ${lines.join('\n')}`);
    nv.stop();
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loop mode that goes silent without exiting is stopped and started again', { skip: NO_SHELL }, async () => {
  const restore = withEnv({ FAKE_SMI_HANG: '1' });
  try {
    const { nv, lines } = source();
    nv.start(500, true);
    assert.ok(await until(() => nv.latest(5000).length > 0, 3000), 'no first reading');
    const child = nv.child;
    assert.ok(child && child.exitCode === null && child.signalCode === null);
    // Readings older than three intervals plus 5 s are no longer shown, so by then
    // the loop has failed and is replaced.
    const exited = await until(() => child.exitCode !== null || child.signalCode !== null, 9000);
    assert.ok(exited, 'the silent nvidia-smi is still running');
    assert.ok(await until(() => lines.some(l => /retrying in/.test(l)), 1000), lines.join('\n'));
    nv.stop();
  }
  finally {
    restore();
  }
});

test('a first reading that takes a while to come is waited for, not stopped', { skip: NO_SHELL }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smi-'));
  const log = path.join(dir, 'starts');
  const restore = withEnv({ FAKE_SMI_DELAY: '8', FAKE_SMI_LOG: log });
  try {
    const { nv, lines } = source();
    nv.start(500, true);
    // NVML can take seconds to start, far longer than the gap allowed between two
    // readings once they flow (6.5 s at this interval).
    assert.ok(await until(() => nv.latest(5000).length > 0, 12000), `no reading: ${lines.join('\n')}`);
    const starts = fs.readFileSync(log, 'utf8').split('\n').filter(l => /-lms/.test(l));
    assert.strictEqual(starts.length, 1, starts.join('\n'));
    assert.ok(starts[0].includes('clocks_event_reasons.active'), starts[0]);
    assert.ok(nv.fields.includes('clocks_event_reasons.active'), nv.fields.join(','));
    assert.ok(!lines.some(l => /smaller field set|retrying in/.test(l)), lines.join('\n'));
    nv.stop();
  }
  finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loop mode stopped before its first reading keeps its field set', { skip: NO_SHELL }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smi-'));
  const log = path.join(dir, 'starts');
  const restore = withEnv({ FAKE_SMI_SILENT: '1', FAKE_SMI_LOG: log });
  try {
    const { nv, lines } = source();
    // Down to the limit between readings (6.5 s here), so the test need not wait the
    // full first-reading allowance.
    nv.firstReadingMs = 0;
    nv.start(500, true);
    // A hang says nothing about the fields asked for, so it is a plain failure: one
    // start, then a wait before the next, with the same fields.
    assert.ok(await until(() => lines.some(l => /retrying in/.test(l)), 25000), lines.join('\n'));
    nv.stop();
    const starts = fs.readFileSync(log, 'utf8').split('\n').filter(l => /-lms/.test(l));
    assert.strictEqual(starts.length, 1, starts.join('\n'));
    assert.ok(starts[0].includes('clocks_event_reasons.active'), starts[0]);
    assert.ok(!lines.some(l => /smaller field set/.test(l)), lines.join('\n'));
    assert.ok(nv.fields.includes('clocks_event_reasons.active'), nv.fields.join(','));
  }
  finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loop mode that hangs on the basic field set still goes back to the set the failures began with', { skip: NO_SHELL }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smi-'));
  const log = path.join(dir, 'starts');
  // Both larger sets name pstate and are refused at once; the basic set does not, and
  // hangs without a reading, as NVML does while a GPU is not answering.
  const restore = withEnv({ FAKE_SMI_REJECT: 'pstate', FAKE_SMI_SILENT: '1', FAKE_SMI_LOG: log });
  try {
    const { nv, lines } = source();
    nv.firstReadingMs = 0;
    nv.start(500, true);
    const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n').filter(l => /-lms/.test(l));
    // Full set, throttle set, basic set (hangs and is stopped), then the next attempt.
    assert.ok(await until(() => starts().length >= 4, 25000), `${starts().join('\n')}\n${lines.join('\n')}`);
    nv.stop();
    const s = starts();
    assert.ok(s[0].includes('clocks_event_reasons.active'), s[0]);
    assert.ok(s[1].includes('clocks_throttle_reasons.active'), s[1]);
    assert.ok(!s[2].includes('pstate'), s[2]);
    // The hang on the basic set says nothing about the fields, so the next attempt asks
    // for the full set again, as after any failure of the basic set.
    assert.ok(s[3].includes('clocks_event_reasons.active'), s[3]);
  }
  finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
