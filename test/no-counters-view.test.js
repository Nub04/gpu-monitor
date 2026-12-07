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

test('the tooltip says that load is not available and why', () => {
  const { ext } = extension();
  const tip = ext.tooltipText(snap({ noCounters: true }));
  assert.match(tip, /Load: not available/);
  assert.match(tip, /Windows' GPU performance counters could not be read/);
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

test('the message replaces a graph left from earlier counter readings', () => {
  const d = dashboard();
  live(d, { ...snap({}), source: 'pdh', adapters: [{ ...adapter, util: 20 }] });
  live(d, snap({ noCounters: true }));
  assert.match(d.view.card(0).stats, /Load not available/);
  d.panel.dispose();
});

test('until the limit the dashboard still waits for counter data', () => {
  const d = dashboard();
  live(d, snap({}));
  assert.match(d.view.card(0).stats, /Waiting for counter data/);
  assert.match(d.view.foot(), /performance counters \(PDH\)/);
  d.panel.dispose();
});
