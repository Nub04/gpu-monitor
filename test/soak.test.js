'use strict';
// The arithmetic behind the soak script's verdicts (scripts/soak.js). The soak itself is
// run by hand with npm run soak; loading the script here runs nothing.
const test = require('node:test');
const assert = require('node:assert');
const { median, slope, summarize, verdict, limitFor, MEASURES } = require('../scripts/soak');

const near = (a, b) => Math.abs(a - b) < 1e-9;

test('the slope is the least-squares slope per round', () => {
  assert.equal(slope([5, 5, 5, 5, 5]), 0);
  assert.ok(near(slope([1, 3, 5, 7, 9]), 2));
  assert.ok(near(slope([10, 8, 6]), -2));
  // Noise around a flat line gives a small slope, not none.
  assert.ok(Math.abs(slope([0, 1, 0, 1, 0, 1, 0, 1, 0, 1])) < 0.07);
  assert.equal(slope([3]), 0);
});

test('the summary takes its slope from the second half, so warm-up does not count', () => {
  // Rises for 50 rounds, then stays.
  const ys = Array.from({ length: 100 }, (_, i) => Math.min(i, 50) * 1000);
  const s = summarize(ys);
  assert.equal(s.first, 0);
  assert.equal(s.last, 50000);
  assert.equal(s.median, 49500);
  assert.equal(s.slope, 0);
  // Growth that goes on is seen.
  assert.ok(near(summarize(Array.from({ length: 100 }, (_, i) => 7 * i)).slope, 7));
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([3, NaN, 1, 2]), 2);
});

test('a measure grows only when its slope is above its limit', () => {
  assert.equal(verdict(0.01, 0.02), 'flat');
  assert.equal(verdict(-5, 0.02), 'flat');
  assert.equal(verdict(0.03, 0.02), 'grows');
  assert.equal(verdict(1e9, null), 'not checked');
});

test('every measure has a limit or is marked as not checked, on every day', () => {
  for (const m of MEASURES) {
    for (const day of ['linux', 'helper', 'idle', 'idle-helper']) {
      const limit = limitFor(m, day);
      assert.ok(limit === null || (typeof limit === 'number' && limit > 0), `${m.key} on ${day}: ${limit}`);
    }
  }
  assert.ok(limitFor(MEASURES.find(m => m.key === 'heapUsed'), 'linux') > 0, 'heap used is checked');
});

test('on a system other than Linux the soak stops at once with a plain message', () => {
  const cp = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-soak-os-'));
  try {
    // Loaded before the script: it says the system is Windows, and if the script went on
    // to start its run anyway (its first step makes a work folder), it ends it there with
    // code 9, so nothing is replayed.
    const preload = path.join(dir, 'as-windows.js');
    fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n"
      + "require('fs').mkdtempSync = () => { console.error('the soak started'); process.exit(9); };\n");
    const r = cp.spawnSync(process.execPath, ['-r', preload, path.join(__dirname, '..', 'scripts', 'soak.js')], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /npm run soak needs Linux/);
    assert.match(r.stderr, /\/proc/);
    assert.doesNotMatch(r.stderr, /    at /, 'a plain message, not a stack trace');
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
