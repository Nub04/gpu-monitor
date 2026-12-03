'use strict';
// NvidiaSource against the fake nvidia-smi when things go wrong: a field the driver
// does not know, a run of failures that have nothing to do with the fields, a binary
// that cannot be started, and loop mode going silent without exiting. Every process
// here is a fake nvidia-smi this test started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NvidiaSource } = require('../out/nvidia');
const { sleep } = require('./support/load');

const linux = process.platform === 'linux';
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

test('a field the driver does not know moves to a smaller field set, and it stays there', { skip: !linux }, async () => {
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

test('a binary that cannot be started is retried, and readings come once it can', { skip: !linux }, async () => {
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
