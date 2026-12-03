import * as vscode from 'vscode';
import { GpuSnapshot } from './types';

export class GpuDashboardPanel {
  static current: GpuDashboardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private lastSnap: GpuSnapshot | undefined;

  /** Invoked when the dashboard closes, so the collector can shed work. */
  private onClosed: (() => void) | undefined;

  static createOrShow(onClosed?: () => void, initial?: GpuSnapshot): void {
    if (GpuDashboardPanel.current) {
      GpuDashboardPanel.current.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'gpuMonitorDashboard', 'GPU Monitor', vscode.ViewColumn.Beside,
      // retainContextWhenHidden is off on purpose: keeping a hidden webview's Chromium
      // context alive is the single biggest RAM cost this extension could incur. We
      // re-send the last snapshot on reveal instead, so nothing is lost by tearing it down.
      //
      // The dashboard is a single self-contained string with no local assets, so
      // it is granted access to no local resources at all.
      { enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [] }
    );
    GpuDashboardPanel.current = new GpuDashboardPanel(panel, onClosed, initial);
  }

  private constructor(panel: vscode.WebviewPanel, onClosed?: () => void, initial?: GpuSnapshot) {
    this.panel = panel;
    this.onClosed = onClosed;
    // The status bar's collector has usually been running for a while, so the
    // dashboard can draw its adapter cards immediately instead of sitting on
    // "Waiting for first sample" while a process-detail collector warms up.
    this.lastSnap = initial;
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    // The webview announces when its script is live (both on first load and on
    // every reload after being hidden, since retainContextWhenHidden is off).
    // Posting before that is a race the message would lose.
    this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === 'ready' && this.lastSnap) { this.panel.webview.postMessage(this.lastSnap); }
    }, null, this.disposables);
    this.panel.onDidChangeViewState(() => {
      if (this.panel.visible && this.lastSnap) { this.panel.webview.postMessage(this.lastSnap); }
    }, null, this.disposables);
  }

  post(snap: GpuSnapshot): void {
    this.lastSnap = snap;
    if (this.panel.visible) { this.panel.webview.postMessage(snap); }
  }

  dispose(): void {
    GpuDashboardPanel.current = undefined;
    this.disposables.forEach(d => d.dispose());
    this.disposables = [];
    const closed = this.onClosed;
    this.onClosed = undefined;
    closed?.();
  }

  private html(): string {
    const nonce = Array.from({ length: 24 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 10px 14px; }
  h2 { font-size: 14px; margin: 14px 0 8px; font-weight: 600; }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 10px; }
  .card { border: 1px solid var(--vscode-panel-border, #444); border-radius: 6px; padding: 10px 12px;
          background: var(--vscode-editorWidget-background, transparent); }
  .hdr { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .name { font-weight: 600; font-size: 13px; }
  .tag { font-size: 10px; padding: 1px 6px; border-radius: 8px; border: 1px solid var(--vscode-badge-background, #555);
         color: var(--vscode-descriptionForeground); text-transform: uppercase; }
  .bigrow { display: flex; align-items: center; gap: 12px; margin: 8px 0 4px; }
  .big { font-size: 26px; font-weight: 700; min-width: 74px; }
  canvas { flex: 1; height: 44px; }
  .bar { height: 6px; border-radius: 3px; background: var(--vscode-progressBar-background, #0e70c0); }
  .track { background: var(--vscode-editorWidget-border, #333); border-radius: 3px; height: 6px; margin: 3px 0 1px; overflow: hidden; }
  .lbl { font-size: 11px; color: var(--vscode-descriptionForeground); display: flex; justify-content: space-between; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .chip { font-size: 11px; border: 1px solid var(--vscode-panel-border, #444); border-radius: 4px; padding: 2px 7px; }
  .chip b { font-weight: 600; }
  .eng { margin-top: 8px; }
  .engrow { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--vscode-descriptionForeground); }
  .engrow .track { flex: 1; height: 4px; margin: 2px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid var(--vscode-panel-border, #333); }
  th { color: var(--vscode-descriptionForeground); font-weight: 600; font-size: 11px; }
  td.num, th.num { text-align: right; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 10px; }
</style>
</head>
<body>
  <div id="cards" class="cards"><div class="muted">Waiting for first sample…</div></div>
  <h2>Processes using GPU</h2>
  <table>
    <thead><tr><th class="num">PID</th><th>Name</th><th class="num">GPU %</th><th class="num">VRAM (MB)</th></tr></thead>
    <tbody id="procs"></tbody>
  </table>
  <div id="foot" class="muted"></div>
<script nonce="${nonce}">
  const vscodeApi = acquireVsCodeApi();
  const hist = new Map();
  const MAXH = 120;

  // Adapter/process names come from hardware descriptors and OS process lists --
  // not from this extension. Escape before inserting into innerHTML so a
  // maliciously-named local process can't inject markup into the dashboard.
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmt(v, unit, digits) {
    if (v === null || v === undefined) return '—';
    return (digits !== undefined ? v.toFixed(digits) : v) + (unit || '');
  }

  // Every number below is inserted into markup, several of them into CSS
  // lengths. A NaN or a non-number from a malformed snapshot must not become
  // part of a style attribute, and .toFixed on a non-number throws and would
  // take the whole dashboard down with it.
  function num(v) {
    return typeof v === 'number' && isFinite(v) ? v : 0;
  }
  function pct(v) {
    return Math.max(0, Math.min(100, num(v)));
  }

  function spark(canvas, data) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 200, h = canvas.clientHeight || 44;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const style = getComputedStyle(document.body);
    const line = style.getPropertyValue('--vscode-charts-blue') || '#4fa8e0';
    ctx.strokeStyle = line.trim() || '#4fa8e0';
    ctx.fillStyle = ctx.strokeStyle + '33';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const n = data.length;
    for (let i = 0; i < n; i++) {
      const x = (i / Math.max(1, MAXH - 1)) * w;
      const y = h - (Math.min(100, data[i]) / 100) * (h - 4) - 2;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    if (n > 1) {
      ctx.lineTo(((n - 1) / Math.max(1, MAXH - 1)) * w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fill();
    }
  }

  function memBar(used, total, label) {
    const width = (used !== null && used !== undefined && total) ? pct(num(used) / num(total) * 100) : 0;
    const txt = (used === null || used === undefined) ? '—'
      : total ? (num(used) / 1024).toFixed(1) + ' / ' + (num(total) / 1024).toFixed(1) + ' GB'
              : (num(used) / 1024).toFixed(1) + ' GB';
    return '<div class="lbl"><span>' + esc(label) + '</span><span>' + txt + '</span></div>' +
           '<div class="track"><div class="bar" style="width:' + width + '%"></div></div>';
  }

  window.addEventListener('message', (e) => {
    const s = e.data;
    if (!s || !Array.isArray(s.adapters)) return;
    const cards = document.getElementById('cards');
    cards.innerHTML = '';
    // Sparkline history is keyed by adapter id; drop the series of any adapter
    // that is no longer reported (the ghost-adapter dedupe can remove one
    // mid-session) so the map cannot accumulate across a long session.
    const live = new Set(s.adapters.map(a => a.id));
    for (const id of Array.from(hist.keys())) {
      if (!live.has(id)) hist.delete(id);
    }
    for (const a of s.adapters) {
      let h = hist.get(a.id);
      if (!h) { h = []; hist.set(a.id, h); }
      h.push(pct(a.util));
      if (h.length > MAXH) h.shift();

      const card = document.createElement('div');
      card.className = 'card';
      const chips = [];
      const has = (v) => v !== null && v !== undefined;
      if (has(a.tempC)) chips.push('<div class="chip">🌡 <b>' + num(a.tempC).toFixed(0) + '°C</b></div>');
      if (has(a.powerW)) chips.push('<div class="chip">⚡ <b>' + num(a.powerW).toFixed(0) + (a.powerLimitW ? ' / ' + num(a.powerLimitW).toFixed(0) : '') + ' W</b></div>');
      if (has(a.coreClockMHz)) chips.push('<div class="chip">Core <b>' + num(a.coreClockMHz).toFixed(0) + ' MHz</b></div>');
      if (has(a.memClockMHz)) chips.push('<div class="chip">Mem <b>' + num(a.memClockMHz).toFixed(0) + ' MHz</b></div>');
      if (has(a.fanPct)) chips.push('<div class="chip">Fan <b>' + num(a.fanPct).toFixed(0) + '%</b></div>');
      if (has(a.memUtil)) chips.push('<div class="chip">Mem bus <b>' + num(a.memUtil).toFixed(0) + '%</b></div>');

      let eng = '';
      const engKeys = Object.keys(a.engines || {}).sort((x, y) => num(a.engines[y]) - num(a.engines[x])).slice(0, 5);
      if (engKeys.length) {
        // Engine names are parsed out of Windows performance-counter instance
        // strings, so they are attacker-adjacent in exactly the same way the
        // process names are: escape them, and never let one reach a CSS width.
        eng = '<div class="eng">' + engKeys.map(k =>
          '<div class="engrow"><span style="width:80px">' + esc(k) + '</span>' +
          '<div class="track"><div class="bar" style="width:' + pct(a.engines[k]) + '%"></div></div>' +
          '<span style="width:38px;text-align:right">' + num(a.engines[k]).toFixed(1) + '%</span></div>').join('') + '</div>';
      }

      // An integrated GPU has no dedicated VRAM worth showing — its working
      // memory is the shared system pool, so that gets the (only) bar, with
      // the DXGI shared budget as its capacity when known.
      const mem = a.integrated && !a.memTotalMB
        ? memBar(a.memSharedMB, a.memSharedTotalMB ?? null, 'Memory (shared)')
        : memBar(a.memUsedMB, a.memTotalMB, 'Dedicated VRAM') +
          (a.memSharedMB !== null && a.memSharedMB > 0 ? memBar(a.memSharedMB, null, 'Shared memory') : '');

      card.innerHTML =
        '<div class="hdr"><span class="name">' + esc(a.name) + '</span>' +
        '<span class="tag">' + (a.integrated ? 'integrated' : 'discrete') + '</span>' +
        '<span class="tag">' + esc(a.vendor) + '</span></div>' +
        '<div class="bigrow"><span class="big">' + num(a.util).toFixed(0) + '%</span>' +
        '<canvas></canvas></div>' +
        mem +
        (chips.length ? '<div class="chips">' + chips.join('') + '</div>' : '') +
        eng;
      cards.appendChild(card);
      spark(card.querySelector('canvas'), h);
    }

    const procs = document.getElementById('procs');
    // A snapshot taken without per-process counters (procDetail === false) is
    // not evidence of an idle GPU — the process-detail collector is still
    // warming up (~30 s of counter enumeration), so say that instead.
    const emptyRow = s.procDetail === false
      ? 'Collecting process data…'
      : 'No GPU activity detected';
    procs.innerHTML = (Array.isArray(s.processes) ? s.processes : []).map(p =>
      '<tr><td class="num">' + (p.pid | 0) + '</td><td>' + esc(p.name) + '</td>' +
      '<td class="num">' + num(p.util).toFixed(1) + '</td><td class="num">' + (p.memMB | 0) + '</td></tr>'
    ).join('') || '<tr><td colspan="4" style="color:var(--vscode-descriptionForeground)">' + emptyRow + '</td></tr>';

    document.getElementById('foot').textContent =
      'Source: ' + (s.adapters[0] ? (s.adapters[0].source || s.platform) : s.platform) +
      ' · Updated ' + new Date(s.ts).toLocaleTimeString();
  });

  // Ask for the last snapshot: the extension replays it the moment this
  // script is live, so the dashboard has content on open and after every
  // reveal (retainContextWhenHidden is off, so each reveal is a fresh load).
  vscodeApi.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
