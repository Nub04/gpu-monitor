'use strict';
// The load history kept for the dashboard: a fixed ring of tenths of a percent.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const stub = require('./support/vscode');
const { OUT } = require('./support/load');

function load() {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(OUT + path.sep)) {
      delete require.cache[k];
    }
  }
  const vscode = stub.install();
  const mod = require(path.join(OUT, 'panel.js'));
  return { ...mod, vscode };
}

/** What the dashboard receives when it opens. */
function replay(m) {
  m.GpuDashboardPanel.createOrShow({ initial: { adapters: [], processes: [] } });
  const panel = m.vscode.panels[m.vscode.panels.length - 1];
  panel.receive({ type: 'ready' });
  const msg = panel.posted.find(x => x.type === 'snap');
  panel.dispose();
  return msg.hist;
}

test('history rounds to 0.1 and clamps to 0..100, as plain numbers', () => {
  const m = load();
  const P = m.GpuDashboardPanel;
  P.reset();
  const vals = [33.3, 12.345, 100.04, 100.05, 6553.6, 65536, -1, -0.04, 0.05, 1e300, -1e300, 99.95];
  for (const v of vals) {
    P.record({ adapters: [{ id: 0, util: v }], processes: [] });
  }
  const expect = vals.map(v => Math.max(0, Math.min(100, Math.round(v * 10) / 10)));
  const hist = replay(m);
  assert.deepStrictEqual(hist, [[0, expect]]);
  assert.ok(Array.isArray(hist[0][1]));
  assert.ok(Object.is(hist[0][1][7], 0), 'no negative zero');
  P.reset();
});

test('history keeps the newest 120 samples, oldest first, across the wrap', () => {
  const m = load();
  const P = m.GpuDashboardPanel;
  P.reset();
  for (let i = 0; i < 300; i++) {
    P.record({ adapters: [{ id: 3, util: (i % 1000) / 10 }], processes: [] });
  }
  const expect = [];
  for (let i = 180; i < 300; i++) {
    expect.push(i / 10);
  }
  assert.deepStrictEqual(replay(m), [[3, expect]]);
  P.reset();
  assert.deepStrictEqual(replay(m), []);
});

test('history skips non-numeric loads and drops adapters that are gone', () => {
  const m = load();
  const P = m.GpuDashboardPanel;
  P.reset();
  P.record({ adapters: [{ id: 1, util: 10 }, { id: 2, util: 20 }], processes: [] });
  // A missing reading keeps the adapter and adds no sample.
  P.record({ adapters: [{ id: 1, util: null }, { id: 2, util: NaN }, { id: 4, util: '50' }], processes: [] });
  assert.deepStrictEqual(replay(m), [[1, [10]], [2, [20]]]);
  P.record({ adapters: [{ id: 2, util: 21 }], processes: [] });
  assert.deepStrictEqual(replay(m), [[2, [20, 21]]]);
  P.record({ adapters: [], processes: [] });
  assert.deepStrictEqual(replay(m), []);
});

test('the ring alone matches the old array for random input', () => {
  const m = load();
  const ring = new m.LoadRing();
  const ref = [];
  let s = 5;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 1000; i++) {
    const v = rnd() * 140 - 20;
    ring.push(v);
    ref.push(Math.max(0, Math.min(100, Math.round(v * 10) / 10)));
    if (ref.length > 120) {
      ref.shift();
    }
    assert.strictEqual(ring.length, ref.length);
    if (i % 37 === 0 || i > 990) {
      assert.deepStrictEqual(ring.toArray(), ref);
    }
  }
});
