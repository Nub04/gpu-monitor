import vscode = require('vscode');
import crypto = require('crypto');
import type { Snapshot } from './gpuService';

const MAXH = 120;

/**
 * Load history of one adapter: a fixed ring of tenths of a percent (0..1000), so a
 * sample costs two bytes and no array is shifted.
 */
export class LoadRing {
  private readonly buf = new Uint16Array(MAXH);
  private head = 0;
  private n = 0;
  /** Number of the last record() call that saw this adapter. */
  seen = 0;
  /** Store a load in percent, rounded to 0.1 and clamped to 0..100. */
  push(util: number): void {
    const t = Math.round(util * 10);
    this.buf[this.head] = t > 1000 ? 1000 : t > 0 ? t : 0;
    this.head = this.head + 1 === MAXH ? 0 : this.head + 1;
    if (this.n < MAXH) {
      this.n++;
    }
  }
  get length(): number { return this.n; }
  /** The samples, oldest first, as plain numbers. */
  toArray(): number[] {
    const out: number[] = new Array(this.n);
    let i = this.head - this.n;
    if (i < 0) {
      i += MAXH;
    }
    for (let k = 0; k < this.n; k++) {
      out[k] = this.buf[i] / 10;
      if (++i === MAXH) {
        i = 0;
      }
    }
    return out;
  }
}

export interface PanelState {
  paused: boolean;
  manual?: boolean;
}

export interface PanelOptions {
  /** Replayed when the dashboard opens, so it is not empty until the next sample. */
  initial?: Snapshot;
  onMessage?: (msg: any) => void;
  onVisibility?: () => void;
  onClosed?: () => void;
}

export class GpuDashboardPanel {
  static current: GpuDashboardPanel | undefined;
  /**
   * Load history per adapter id. It is kept here, not in the webview, so the graphs
   * are already filled when the dashboard opens and survive the tab being hidden
   * (the webview is torn down whenever it is not visible).
   */
  private static readonly history = new Map<number, LoadRing>();
  private static stamp = 0;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private lastSnap: Snapshot | undefined;
  private lastState: PanelState = { paused: false };
  private opts: PanelOptions;
  static record(snap: Snapshot): void {
    const h = GpuDashboardPanel.history;
    // Without counter readings there is no load. The history is dropped, so that a graph
    // after readings return does not join old and new points across the gap.
    if (snap.noCounters) {
      h.clear();
      return;
    }
    const stamp = ++GpuDashboardPanel.stamp;
    for (const a of snap.adapters) {
      let ring = h.get(a.id);
      if (ring) {
        ring.seen = stamp;
      }
      if (typeof a.util !== 'number' || !isFinite(a.util)) {
        continue;
      }
      if (!ring) {
        h.set(a.id, ring = new LoadRing());
        ring.seen = stamp;
      }
      ring.push(a.util);
    }
    // Adapters missing from this sample are dropped.
    for (const [id, ring] of h) {
      if (ring.seen !== stamp) {
        h.delete(id);
      }
    }
  }
  /** The history as posted to the webview: [id, samples oldest first][]. */
  static historyEntries(): [number, number[]][] {
    const out: [number, number[]][] = [];
    for (const [id, ring] of GpuDashboardPanel.history) {
      out.push([id, ring.toArray()]);
    }
    return out;
  }
  static reset(): void {
    GpuDashboardPanel.history.clear();
  }
  static createOrShow(opts: PanelOptions): void {
    if (GpuDashboardPanel.current) {
      GpuDashboardPanel.current.panel.reveal();
      return;
    }
    // retainContextWhenHidden stays off: a hidden webview would otherwise keep a
    // whole renderer alive. State is replayed whenever it reloads.
    const panel = vscode.window.createWebviewPanel('gpuMonitorDashboard', 'GPU Monitor', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [] });
    GpuDashboardPanel.current = new GpuDashboardPanel(panel, opts);
  }
  private constructor(panel: vscode.WebviewPanel, opts: PanelOptions) {
    this.panel = panel;
    this.opts = opts;
    this.lastSnap = opts.initial;
    this.panel.webview.html = html();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.onDidChangeViewState(() => this.opts.onVisibility?.(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg: any) => {
      if (msg?.type === 'ready') {
        this.panel.webview.postMessage({ type: 'state', ...this.lastState });
        if (this.lastSnap) {
          this.panel.webview.postMessage({ type: 'snap', snap: this.lastSnap, hist: GpuDashboardPanel.historyEntries() });
        }
      }
      else {
        this.opts.onMessage?.(msg);
      }
    }, null, this.disposables);
  }
  get visible(): boolean { return this.panel.visible; }
  post(snap: Snapshot): void {
    this.lastSnap = snap;
    if (this.panel.visible) {
      this.panel.webview.postMessage({ type: 'snap', snap });
    }
  }
  state(s: PanelState): void {
    this.lastState = s;
    if (this.panel.visible) {
      this.panel.webview.postMessage({ type: 'state', ...s });
    }
  }
  dispose(): void {
    GpuDashboardPanel.current = undefined;
    this.disposables.forEach(d => d.dispose());
    this.disposables = [];
    const closed = this.opts.onClosed;
    this.opts = {};
    closed?.();
  }
}

function html(): string {
    const nonce = crypto.randomBytes(18).toString('base64');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 8px 14px 14px; }
  button { font: inherit; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground);
           border: none; border-radius: 3px; padding: 3px 10px; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  input { font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
          border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 3px 6px; width: 180px; }
  .bar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .sp { flex: 1; }
  .muted, .lbl, .ps, .stats { color: var(--vscode-descriptionForeground); }
  h2 { font-size: 13px; margin: 0; font-weight: 600; }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 10px; }
  .card { border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; padding: 10px 12px;
          background: var(--vscode-editorWidget-background, transparent); }
  .hdr { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .name { font-weight: 600; font-size: 13px; }
  .tag { font-size: 10px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--vscode-badge-background, #555);
         color: var(--vscode-descriptionForeground); text-transform: uppercase; }
  .bigrow { display: flex; align-items: center; gap: 12px; margin: 8px 0 2px; }
  .big { font-size: 26px; font-weight: 700; min-width: 76px; font-variant-numeric: tabular-nums; }
  canvas { flex: 1; height: 44px; min-width: 0; }
  .stats { font-size: 11px; margin-bottom: 6px; font-variant-numeric: tabular-nums; }
  .track { background: var(--vscode-editorWidget-border, #333); border-radius: 3px; height: 6px; margin: 3px 0 4px; overflow: hidden; }
  .fill { height: 100%; background: var(--vscode-progressBar-background, #0e70c0); }
  .fill.hot { background: var(--vscode-editorWarning-foreground, #cca700); }
  .lbl { font-size: 11px; display: flex; justify-content: space-between; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .chip { font-size: 11px; border: 1px solid var(--vscode-panel-border, #444); border-radius: 4px; padding: 1px 7px; }
  .chip b { font-weight: 600; }
  .chip.warn { border-color: var(--vscode-editorWarning-foreground, #cca700); color: var(--vscode-editorWarning-foreground, #cca700); }
  .eng { margin-top: 8px; display: grid; grid-template-columns: 92px 1fr 42px; gap: 1px 6px; align-items: center; font-size: 10px;
         color: var(--vscode-descriptionForeground); }
  .eng .track { height: 4px; margin: 0; }
  .eng .v { text-align: right; font-variant-numeric: tabular-nums; }
  .phead { display: flex; align-items: center; gap: 10px; margin: 16px 0 6px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid var(--vscode-panel-border, #333); vertical-align: top; }
  th { color: var(--vscode-descriptionForeground); font-weight: 600; font-size: 11px; cursor: pointer; user-select: none; white-space: nowrap; }
  th.on::after { content: attr(data-dir); padding-left: 4px; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .pt { font-weight: 600; }
  .ps { font-size: 11px; }
  tr.child td:first-child { padding-left: 22px; }
  tr.child .pt { font-weight: 500; }
  td.act { width: 1%; }
  .x { visibility: hidden; padding: 0 8px; }
  tr:hover .x { visibility: visible; }
</style>
</head>
<body>
  <div class="bar"><span id="status" class="muted">Waiting for the first sample</span><span class="sp"></span>
    <button id="pause">Pause</button><button id="log">Log</button></div>
  <div id="cards" class="cards"></div>
  <div class="phead"><h2>Processes</h2><span class="sp"></span><input id="filter" placeholder="Filter by name, PID or detail"></div>
  <table>
    <thead><tr>
      <th data-k="title">Process</th><th data-k="pid" class="num">PID</th><th data-k="gpu">GPU</th><th data-k="engine">Engine</th>
      <th data-k="util" class="num">GPU %</th><th data-k="memMB" class="num">Dedicated</th><th data-k="sharedMB" class="num">Shared</th><th></th>
    </tr></thead>
    <tbody id="procs"></tbody>
  </table>
  <div id="foot" class="muted" style="margin-top:8px"></div>
<script nonce="${nonce}">
(function () {
  const api = acquireVsCodeApi();
  const saved = api.getState() || {};
  let sort = saved.sort || { k: 'util', dir: -1 };
  let filter = saved.filter || '';
  let last = null;
  let paused = false;
  let replay = false;
  const MAXH = ${MAXH};
  const hist = new Map();
  const cards = new Map();
  let colors = null, colorAge = 0;
  const $ = (id) => document.getElementById(id);

  // Adapter, engine and process names come from drivers and from other programs, so
  // they are escaped before going into markup, and only clamped numbers reach CSS.
  // As UNSAFE_CHARS in wsl.ts: controls, separators and direction marks become spaces.
  const clean = (s) => String(s ?? '').replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\u2028\\u2029]/g, ' ');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const pct = (v) => isNum(v) ? Math.max(0, Math.min(100, v)) : 0;
  const f0 = (v) => isNum(v) ? v.toFixed(0) : '-';
  const mb = (v) => !isNum(v) ? '-' : v >= 1024 ? (v / 1024).toFixed(1) + ' GB' : v.toFixed(0) + ' MB';
  const engName = (k) => String(k).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^Cuda$/i, 'CUDA');
  const label = (a) => a.integrated ? 'iGPU' : 'dGPU';

  function save() { api.setState({ sort, filter }); }

  function spark(canvas, data) {
    if (!colors || ++colorAge > 30) {
      const st = getComputedStyle(document.body);
      const line = (st.getPropertyValue('--vscode-charts-blue') || '#4fa8e0').trim() || '#4fa8e0';
      colors = { line, fill: line.length === 7 ? line + '33' : 'rgba(79,168,224,0.2)' };
      colorAge = 0;
    }
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 200, h = canvas.clientHeight || 44;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const n = data.length;
    if (n < 2) return;
    const x = (i) => (i + MAXH - n) / (MAXH - 1) * w;
    const y = (v) => h - (v / 100) * (h - 4) - 2;
    ctx.beginPath();
    for (let i = 0; i < n; i++) { if (i === 0) ctx.moveTo(x(i), y(data[i])); else ctx.lineTo(x(i), y(data[i])); }
    ctx.strokeStyle = colors.line; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.lineTo(x(n - 1), h); ctx.lineTo(x(0), h); ctx.closePath();
    ctx.fillStyle = colors.fill; ctx.fill();
  }

  function bar(label, used, total) {
    const w = isNum(used) && isNum(total) && total > 0 ? pct(used / total * 100) : 0;
    const txt = !isNum(used) ? '-' : isNum(total) && total > 0 ? mb(used) + ' / ' + mb(total) : mb(used);
    return '<div class="lbl"><span>' + esc(label) + '</span><span>' + txt + '</span></div>' +
      '<div class="track"><div class="fill' + (w >= 90 ? ' hot' : '') + '" style="width:' + w.toFixed(1) + '%"></div></div>';
  }

  function chip(name, value, warn, title) {
    return '<span class="chip' + (warn ? ' warn' : '') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(name) + ' <b>' + esc(value) + '</b></span>';
  }

  function card(a) {
    let c = cards.get(a.id);
    if (!c) {
      const el = document.createElement('div');
      el.className = 'card';
      el.innerHTML = '<div class="hdr"><span class="name"></span><span class="tag t1"></span><span class="tag t2"></span></div>' +
        '<div class="bigrow"><span class="big"></span><canvas></canvas></div><div class="stats"></div>' +
        '<div class="mem"></div><div class="chips"></div><div class="eng"></div>';
      c = { el, name: el.querySelector('.name'), t1: el.querySelector('.t1'), t2: el.querySelector('.t2'), big: el.querySelector('.big'),
            canvas: el.querySelector('canvas'), stats: el.querySelector('.stats'), mem: el.querySelector('.mem'),
            chips: el.querySelector('.chips'), eng: el.querySelector('.eng') };
      cards.set(a.id, c);
      $('cards').appendChild(el);
    }
    return c;
  }

  function renderAdapter(a) {
    const c = card(a);
    let h = hist.get(a.id);
    if (!h) { h = []; hist.set(a.id, h); }
    // As the extension does: no graph without counter readings, and none kept for later.
    if (last && last.noCounters) h.length = 0;
    if (isNum(a.util) && !replay) { h.push(pct(a.util)); if (h.length > MAXH) h.shift(); }
    c.name.textContent = a.name;
    c.t1.textContent = a.integrated ? 'integrated' : 'discrete';
    c.t2.textContent = a.vendor || '';
    c.big.textContent = isNum(a.util) ? a.util.toFixed(0) + '%' : '-';
    spark(c.canvas, h);
    if (last && last.noCounters) {
      c.stats.textContent = "Load not available: Windows' GPU performance counters could not be read. Restart Collector tries again.";
    } else if (a.unmatched) {
      c.stats.textContent = "Load not available: without DXGI, this GPU could not be matched to Windows' GPU counters for certain. Show Log says why DXGI could not be read.";
    } else if (h.length) {
      let sum = 0, peak = 0;
      for (const v of h) { sum += v; if (v > peak) peak = v; }
      c.stats.textContent = 'Avg ' + (sum / h.length).toFixed(1) + '%   Peak ' + peak.toFixed(0) + '%   (last ' + h.length + ' samples)';
    } else {
      c.stats.textContent = 'Waiting for counter data';
    }
    c.mem.innerHTML = a.integrated && !a.memTotalMB
      ? bar('Shared memory', a.memSharedMB, a.memSharedTotalMB)
      : bar('Dedicated VRAM', a.memUsedMB, a.memTotalMB) + (isNum(a.memSharedMB) && a.memSharedMB > 0 ? bar('Shared memory', a.memSharedMB, null) : '');

    const ch = [];
    if (a.top && isNum(a.top.util)) ch.push(chip('Busiest', (a.top.title || a.top.name) + ' ' + a.top.util.toFixed(1) + '%', false, 'Process with the highest load on this GPU (PID ' + (a.top.pid | 0) + ')'));
    if (a.vendor === 'nvidia' && a.power === 'D0' && !a.sensors) ch.push(chip('Device', 'D0 awake', false, 'Device power state reported by Windows'));
    if (a.sensors === 'asleep') ch.push(chip('Asleep', a.power || '', false, 'The GPU is powered down. Its sensors are not read, because reading them would wake it.'));
    else if (a.sensors === 'resting') ch.push(chip('Sensors', 'paused', false, 'The GPU is idle. Its sensors are paused so that it can go to sleep. They return when it is used.'));
    else if (a.power && a.power !== 'D0') ch.push(chip('Power state', a.power));
    if (isNum(a.tempC)) ch.push(chip('Temp', a.tempC.toFixed(0) + '°C', a.tempC >= 87));
    if (isNum(a.powerW)) ch.push(chip('Power', a.powerW.toFixed(0) + (isNum(a.powerLimitW) && a.powerLimitW > 0 ? ' / ' + a.powerLimitW.toFixed(0) : '') + ' W'));
    if (isNum(a.coreClockMHz)) ch.push(chip('Core', a.coreClockMHz.toFixed(0) + (isNum(a.maxCoreClockMHz) ? ' / ' + a.maxCoreClockMHz.toFixed(0) : '') + ' MHz'));
    if (isNum(a.memClockMHz)) ch.push(chip('Mem', a.memClockMHz.toFixed(0) + ' MHz'));
    if (isNum(a.memUtil)) ch.push(chip('Mem bus', a.memUtil.toFixed(0) + '%'));
    if (isNum(a.nvmlUtil)) ch.push(chip('SM', a.nvmlUtil.toFixed(0) + '%', false, 'NVML utilization: share of time a kernel was running'));
    if (isNum(a.encUtil) && a.encUtil > 0) ch.push(chip('Enc', a.encUtil.toFixed(0) + '%'));
    if (isNum(a.decUtil) && a.decUtil > 0) ch.push(chip('Dec', a.decUtil.toFixed(0) + '%'));
    if (isNum(a.fanPct)) ch.push(chip('Fan', a.fanPct.toFixed(0) + '%'));
    if (a.pstate) ch.push(chip('State', a.pstate));
    if (a.pcie) ch.push(chip('PCIe', a.pcie));
    if (Array.isArray(a.limits) && a.limits.length) ch.push(chip('Limited by', a.limits.join(', '), a.limits.some(l => /thermal|slowdown|brake/.test(l))));
    if (a.driver) ch.push(chip('Driver', a.driver));
    c.chips.innerHTML = ch.join('');
    c.chips.style.display = ch.length ? '' : 'none';

    const keys = Object.keys(a.engines || {}).filter(k => isNum(a.engines[k])).sort((x, y) => a.engines[y] - a.engines[x]).slice(0, 6);
    c.eng.innerHTML = keys.map(k => '<span>' + esc(engName(k)) + '</span><div class="track"><div class="fill" style="width:' + pct(a.engines[k]).toFixed(1) +
      '%"></div></div><span class="v">' + a.engines[k].toFixed(1) + '%</span>').join('');
    c.eng.style.display = keys.length ? '' : 'none';
  }

  function cmp(k) {
    return (x, y) => {
      let a = x[k], b = y[k];
      if (k === 'title') { a = String(x.title || x.name).toLowerCase(); b = String(y.title || y.name).toLowerCase(); }
      if (a === b) return 0;
      if (a === null || a === undefined) return 1;
      if (b === null || b === undefined) return -1;
      return (a < b ? -1 : 1) * sort.dir;
    };
  }

  function matches(p, q) {
    return [p.title, p.name, p.detail, p.pid, p.distro].some(v => v !== null && v !== undefined && String(v).toLowerCase().includes(q));
  }

  function row(p, gpus, child) {
    const title = p.title || p.name;
    const sub = [];
    if (p.name && p.name !== title) sub.push(p.name + (child ? '' : '.exe'));
    if (p.detail) sub.push(p.detail);
    if (child && p.distro) sub.push(p.distro);
    const g = isNum(p.gpu) && gpus.has(p.gpu) ? gpus.get(p.gpu) : null;
    return '<tr' + (child ? ' class="child"' : '') + (p.path ? ' title="' + esc(clean(p.path)) + '"' : '') + '>' +
      '<td><div class="pt">' + esc(title) + '</div>' + (sub.length ? '<div class="ps">' + esc(sub.join(' | ')) + '</div>' : '') + '</td>' +
      '<td class="num">' + (p.pid | 0) + '</td>' +
      '<td' + (g ? ' title="' + esc(g.name) + '"' : '') + '>' + (g ? esc(g.label) : '') + '</td>' +
      '<td>' + (p.engine ? esc(engName(p.engine)) : '') + '</td>' +
      '<td class="num">' + (isNum(p.util) ? p.util.toFixed(1) : '') + '</td>' +
      '<td class="num">' + (isNum(p.memMB) ? mb(p.memMB) : '') + '</td>' +
      '<td class="num">' + (isNum(p.sharedMB) && p.sharedMB > 0 ? mb(p.sharedMB) : '') + '</td>' +
      '<td class="act"><button class="x" data-pid="' + (p.pid | 0) + '"' + (child ? ' data-distro="' + esc(p.distro) + '"' : '') + '>End</button></td></tr>';
  }

  function renderProcs() {
    const s = last;
    if (!s) return;
    const gpus = new Map();
    const counts = {};
    for (const a of s.adapters) counts[label(a)] = (counts[label(a)] || 0) + 1;
    s.adapters.forEach(a => gpus.set(a.id, { name: a.name, label: counts[label(a)] > 1 ? label(a) + ' ' + a.id : label(a) }));
    const q = filter.trim().toLowerCase();
    let list = (Array.isArray(s.processes) ? s.processes : []).slice();
    if (q) list = list.filter(p => matches(p, q) || (p.children || []).some(c => matches(c, q)));
    list.sort(cmp(sort.k));
    let out = '';
    for (const p of list) {
      out += row(p, gpus, false);
      for (const c of (p.children || [])) {
        if (!q || matches(c, q) || matches(p, q)) out += row({ ...c, gpu: p.gpu }, gpus, true);
      }
    }
    if (!out) {
      const msg = s.noCounters ? "Per-process figures not available: Windows' GPU performance counters could not be read"
        : s.procDetail === false ? 'Collecting process data' : q ? 'No process matches the filter' : 'No GPU activity';
      out = '<tr><td colspan="8" class="muted">' + msg + '</td></tr>';
    }
    $('procs').innerHTML = out;
    document.querySelectorAll('th[data-k]').forEach(th => {
      const on = th.dataset.k === sort.k;
      th.classList.toggle('on', on);
      th.dataset.dir = on ? (sort.dir < 0 ? 'v' : '^') : '';
    });
  }

  function render(s) {
    last = s;
    const live = new Set(s.adapters.map(a => a.id));
    for (const [id, c] of cards) if (!live.has(id)) { c.el.remove(); cards.delete(id); hist.delete(id); }
    for (const a of s.adapters) renderAdapter(a);
    if (!s.adapters.length) $('status').textContent = 'No GPU found';
    renderProcs();
    const src = s.noCounters ? "helper, GPU list only (Windows' GPU performance counters could not be read)"
      : s.collector === 'native' ? 'performance counters (PDH)' : s.collector === 'legacy' ? 'performance counters (PowerShell)' : s.platform;
    const nv = s.adapters.some(a => a.nvidia) ? ' + nvidia-smi' : '';
    $('foot').textContent = 'Source: ' + src + nv + (isNum(s.sampleMs) && s.sampleMs > 0 ? '   Sample cost ' + s.sampleMs + ' ms' : '') +
      '   Updated ' + new Date(s.ts).toLocaleTimeString();
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m) return;
    if (m.type === 'state') {
      paused = !!m.paused;
      $('pause').textContent = paused ? 'Resume' : 'Pause';
      $('status').textContent = m.paused ? (m.manual ? 'Paused' : 'Paused while in the background on battery') : (last ? '' : 'Waiting for the first sample');
      return;
    }
    if (m.type === 'snap' && m.snap && Array.isArray(m.snap.adapters)) {
      if (!paused) $('status').textContent = '';
      // A replay carries the history kept by the extension, which already includes this sample.
      replay = Array.isArray(m.hist);
      if (replay) {
        hist.clear();
        for (const e of m.hist) {
          if (Array.isArray(e) && Array.isArray(e[1])) hist.set(e[0], e[1].filter(isNum).slice(-MAXH).map(pct));
        }
      }
      render(m.snap);
      replay = false;
    }
  });

  $('pause').addEventListener('click', () => api.postMessage({ type: 'pause' }));
  $('log').addEventListener('click', () => api.postMessage({ type: 'log' }));
  const fi = $('filter');
  fi.value = filter;
  fi.addEventListener('input', () => { filter = fi.value; save(); renderProcs(); });
  document.querySelector('thead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-k]');
    if (!th) return;
    const k = th.dataset.k;
    sort = sort.k === k ? { k, dir: -sort.dir } : { k, dir: k === 'title' || k === 'gpu' || k === 'engine' ? 1 : -1 };
    save();
    renderProcs();
  });
  $('procs').addEventListener('click', (e) => {
    const b = e.target.closest('button.x');
    if (!b) return;
    api.postMessage({ type: 'kill', pid: Number(b.dataset.pid), distro: b.dataset.distro || undefined });
  });
  api.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}
