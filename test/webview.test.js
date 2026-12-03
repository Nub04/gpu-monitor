'use strict';
// The dashboard's load graphs, as its own script draws them: the history replayed from
// the extension when the dashboard opens, then live samples on top of it.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const stub = require('./support/vscode');
const webview = require('./support/webview');
const { OUT } = require('./support/load');

function load() {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(OUT + path.sep)) {
      delete require.cache[k];
    }
  }
  const vscode = stub.install();
  const mod = require(path.join(OUT, 'panel.js'));
  mod.GpuDashboardPanel.reset();
  return { ...mod, vscode };
}

const snap = (utils) => ({ ts: 1, platform: 'linux', adapters: utils.map((u, id) => ({ id, name: `GPU ${id}`, util: u, engines: {} })), processes: [] });

/** Open the dashboard and run its script, with messages passed both ways. */
function open(m, initial) {
  m.GpuDashboardPanel.createOrShow({ initial });
  const panel = m.vscode.panels[m.vscode.panels.length - 1];
  return attach(panel);
}

/** A fresh webview on this panel, as after the tab was hidden and shown again. */
function attach(panel) {
  const view = webview.load(panel.webview.html);
  let sent = 0;
  const pump = () => {
    for (const msg of view.posted.splice(0)) {
      panel.receive(msg);
    }
    for (; sent < panel.posted.length; sent++) {
      view.send(panel.posted[sent]);
    }
  };
  pump();
  return { panel, view, pump };
}

/** A sample as the extension handles it: recorded, then posted to the dashboard. */
function live(m, d, s) {
  m.GpuDashboardPanel.record(s);
  m.GpuDashboardPanel.current.post(s);
  d.pump();
}

const tenths = (a) => a.map(v => Math.round(v * 10) / 10);
const host = (m, id) => (m.GpuDashboardPanel.historyEntries().find(e => e[0] === id) ?? [id, []])[1];

test('the replay draws the extension\'s history once, without adding the replayed sample again', () => {
  const m = load();
  let last;
  for (let i = 0; i < 130; i++) {
    last = snap([(i * 7) % 100 + 0.5]);
    m.GpuDashboardPanel.record(last);
  }
  const d = open(m, last);
  const c = d.view.card(0);
  assert.strictEqual(host(m, 0).length, 120);
  assert.deepStrictEqual(tenths(c.points), host(m, 0));
  assert.match(c.stats, /\(last 120 samples\)$/);
  m.GpuDashboardPanel.current.panel.dispose();
});

test('live samples after the replay add one each and drop the oldest past 120', () => {
  const m = load();
  let last;
  for (let i = 0; i < 118; i++) {
    last = snap([i % 50]);
    m.GpuDashboardPanel.record(last);
  }
  const d = open(m, last);
  for (let i = 0; i < 5; i++) {
    live(m, d, snap([90 + i]));
    const c = d.view.card(0);
    assert.deepStrictEqual(tenths(c.points), host(m, 0), `after live sample ${i + 1}`);
    assert.match(c.stats, new RegExp(`\\(last ${Math.min(120, 119 + i)} samples\\)$`));
  }
  m.GpuDashboardPanel.current.panel.dispose();
});

test('a dashboard shown again gets the whole history back', () => {
  const m = load();
  const d = open(m, undefined);
  for (let i = 0; i < 10; i++) {
    live(m, d, snap([i * 10, 50]));
  }
  // Hidden: the webview is torn down and nothing is posted to it.
  d.panel.visible = false;
  for (let i = 0; i < 3; i++) {
    live(m, d, snap([5, 60 + i]));
  }
  d.panel.visible = true;
  const again = attach(d.panel);
  for (const i of [0, 1]) {
    assert.strictEqual(host(m, i).length, 13);
    assert.deepStrictEqual(tenths(again.view.card(i).points), host(m, i), `adapter ${i}`);
  }
  m.GpuDashboardPanel.current.panel.dispose();
});

test('a replayed history is cut to 120, skips non-numbers and clamps to 0..100', () => {
  const m = load();
  const d = open(m, undefined);
  const values = [];
  for (let i = 0; i < 200; i++) {
    values.push(i % 100);
  }
  values.push('x', null, 150, -5, NaN, 42);
  d.view.send({ type: 'snap', snap: snap([42]), hist: [[0, values], ['junk'], null] });
  const want = values.filter(v => typeof v === 'number' && isFinite(v)).slice(-120).map(v => Math.max(0, Math.min(100, v)));
  const c = d.view.card(0);
  assert.deepStrictEqual(tenths(c.points), want);
  assert.match(c.stats, /\(last 120 samples\)$/);
  m.GpuDashboardPanel.current.panel.dispose();
});

test('an adapter that disappears loses its card and history; one that returns starts again', () => {
  const m = load();
  const d = open(m, undefined);
  for (let i = 0; i < 4; i++) {
    live(m, d, snap([10 + i, 20 + i]));
  }
  live(m, d, { ...snap([]), adapters: [{ id: 1, name: 'GPU 1', util: 30, engines: {} }] });
  assert.strictEqual(d.view.card(0).removed, true);
  assert.deepStrictEqual(tenths(d.view.card(1).points), [20, 21, 22, 23, 30]);
  live(m, d, snap([70, 31]));
  const back = d.view.cards().length - 1;
  assert.match(d.view.card(back).stats, /\(last 1 samples\)$/);
  assert.deepStrictEqual(host(m, 0), [70]);
  m.GpuDashboardPanel.current.panel.dispose();
});

test('a sample without a load adds nothing to the graph', () => {
  const m = load();
  const d = open(m, undefined);
  live(m, d, snap([10]));
  live(m, d, snap([20]));
  live(m, d, snap([null]));
  assert.deepStrictEqual(tenths(d.view.card(0).points), [10, 20]);
  assert.deepStrictEqual(host(m, 0), [10, 20]);
  m.GpuDashboardPanel.current.panel.dispose();
});
