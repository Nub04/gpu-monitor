'use strict';
// What the status bar tooltip and the dashboard show when the helper runs but Windows'
// GPU performance counters could not be read (Snapshot.noCounters): that load is not
// available and why, instead of "-" or "n/a" with nothing, and instead of "Waiting for
// counter data" for ever.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const stub = require('./support/vscode');
const webview = require('./support/webview');
const { extension, OUT } = require('./support/load');

const adapter = { id: 0, name: 'Example GPU', vendor: 'intel', integrated: true, util: null, engines: {}, power: 'D0' };
const snap = (more) => ({ ts: 1, platform: 'windows', collector: 'native', source: 'dxgi', adapters: [{ ...adapter }], processes: [], ...more });

test('the tooltip says that load is not available, and why once for all GPUs', () => {
  const { ext } = extension();
  const two = snap({ noCounters: true });
  two.adapters.push({ ...adapter, id: 1, name: 'Example GPU 2', vendor: 'nvidia', integrated: false });
  const tip = ext.tooltipText(two);
  assert.equal(tip.match(/- Load: not available\n/g).length, 2);
  assert.equal(tip.match(/Windows' GPU performance counters could not be read/g).length, 1);
  assert.doesNotMatch(tip, /Load: n\/a/);
});

test('without the state the tooltip is as before', () => {
  const { ext } = extension();
  const tip = ext.tooltipText(snap({}));
  assert.match(tip, /Load: n\/a/);
  assert.doesNotMatch(tip, /could not be read/);
});

function dashboard() {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(OUT + path.sep)) {
      delete require.cache[k];
    }
  }
  const vscode = stub.install();
  const mod = require(path.join(OUT, 'panel.js'));
  mod.GpuDashboardPanel.reset();
  mod.GpuDashboardPanel.createOrShow({ initial: undefined });
  const panel = vscode.panels[vscode.panels.length - 1];
  return { mod, panel, ...attach(panel) };
}

/** A webview on this panel with messages passed both ways, as in webview.test.js. */
function attach(panel) {
  const view = webview.load(panel.webview.html);
  let sent = panel.posted.length;
  const pump = () => {
    for (const msg of view.posted.splice(0)) {
      panel.receive(msg);
    }
    for (; sent < panel.posted.length; sent++) {
      view.send(panel.posted[sent]);
    }
  };
  pump();
  return { view, pump };
}

/** A sample as the extension handles it: recorded, then posted to the dashboard. */
function live(d, s) {
  d.mod.GpuDashboardPanel.record(s);
  d.mod.GpuDashboardPanel.current.post(s);
  d.pump();
}

test('the dashboard says that load is not available and why, not "Waiting for counter data", also after it is shown again', () => {
  const d = dashboard();
  live(d, snap({}));
  live(d, snap({ noCounters: true }));
  for (const view of [d.view, attach(d.panel).view]) {
    const stats = view.card(0).stats;
    assert.doesNotMatch(stats, /Waiting for counter data/);
    assert.match(stats, /Load not available: Windows' GPU performance counters could not be read/);
    assert.match(view.procs(), /Per-process figures not available/);
    assert.match(view.foot(), /GPU performance counters could not be read/);
    assert.doesNotMatch(view.foot(), /performance counters \(PDH\)/);
  }
  d.panel.dispose();
});

const host = (d, id) => (d.mod.GpuDashboardPanel.historyEntries().find(e => e[0] === id) ?? [id, []])[1];
const reading = (util) => ({ ...snap({}), source: 'pdh', adapters: [{ ...adapter, util }] });

test('the message replaces a graph left from earlier counter readings, which is dropped', () => {
  const d = dashboard();
  live(d, reading(20));
  live(d, reading(30));
  live(d, snap({ noCounters: true }));
  assert.match(d.view.card(0).stats, /Load not available/);
  assert.deepStrictEqual(d.view.card(0).points, []);
  assert.deepStrictEqual(host(d, 0), []);
  // Shown again: the replay draws no graph either.
  const again = attach(d.panel);
  assert.match(again.view.card(0).stats, /Load not available/);
  assert.deepStrictEqual(again.view.card(0).points, []);
  // Readings come back: the graph starts again from them, not joined to the old ones.
  live(d, reading(70));
  again.pump();
  assert.deepStrictEqual(host(d, 0), [70]);
  assert.match(d.view.card(0).stats, /\(last 1 samples\)$/);
  d.panel.dispose();
});

test('until the limit the dashboard still waits for counter data', () => {
  const d = dashboard();
  live(d, snap({}));
  assert.match(d.view.card(0).stats, /Waiting for counter data/);
  assert.match(d.view.foot(), /performance counters \(PDH\)/);
  d.panel.dispose();
});

test('the tooltip changes as soon as the state is published, not up to 5 s later', async () => {
  // The real extension.js, as activated by VS Code, with the service's start held back.
  const r = extension();
  const gs = require(path.join(OUT, 'gpuService.js'));
  let svc;
  const orig = gs.GpuService.prototype.start;
  gs.GpuService.prototype.start = function () { svc = this; };
  let item;
  const mk = r.vscode.window.createStatusBarItem;
  r.vscode.window.createStatusBarItem = (...a) => (item = mk(...a));
  try {
    r.ext.activate(r.context);
    assert.ok(svc, 'service created');
    const tip = () => String(item.tooltip?.value ?? item.tooltip ?? '');
    svc.publish(snap({}));
    assert.doesNotMatch(tip(), /not available/);
    // Within 5 s of the last rebuild, with the same status bar text.
    svc.publish(snap({ noCounters: true }));
    assert.match(tip(), /Load: not available/);
    svc.publish(snap({}));
    assert.doesNotMatch(tip(), /not available/);
  }
  finally {
    gs.GpuService.prototype.start = orig;
    r.ext.deactivate();
  }
});
