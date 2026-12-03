import * as vscode from 'vscode';
import { GpuService } from './gpuService';
import { GpuDashboardPanel } from './panel';
import { GpuAdapter, GpuSnapshot } from './types';

let service: GpuService | undefined;
let statusItem: vscode.StatusBarItem | undefined;

function shortLabel(a: GpuAdapter): string {
  if (a.integrated) { return 'iGPU'; }
  if (a.vendor === 'nvidia' || a.vendor === 'amd') { return 'dGPU'; }
  return 'GPU';
}

function statusText(snap: GpuSnapshot, format: string): string {
  if (snap.adapters.length === 0) { return '$(pulse) GPU: n/a'; }
  const parts = snap.adapters.map(a => {
    let s = `${shortLabel(a)} ${(a.util ?? 0).toFixed(0)}%`;
    if (a.tempC !== null) { s += ` ${a.tempC.toFixed(0)}°`; }
    if (format === 'detailed') {
      if (a.memUsedMB !== null && a.memTotalMB) {
        s += ` ${(a.memUsedMB / 1024).toFixed(1)}/${(a.memTotalMB / 1024).toFixed(1)}GB`;
      }
      if (a.coreClockMHz !== null) { s += ` ${a.coreClockMHz}MHz`; }
    }
    return s;
  });
  return '$(pulse) ' + parts.join(' · ');
}

function tooltip(snap: GpuSnapshot): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown('**GPU Monitor**\n\n');
  for (const a of snap.adapters) {
    md.appendMarkdown(`**${a.name}** (${a.integrated ? 'integrated' : 'discrete'})\n\n`);
    const rows: string[] = [`Utilization: ${(a.util ?? 0).toFixed(1)}%`];
    if (a.memUsedMB !== null) {
      rows.push(`VRAM: ${a.memUsedMB} MB${a.memTotalMB ? ` / ${a.memTotalMB} MB` : ''}`);
    }
    if (a.memSharedMB !== null) { rows.push(`Shared: ${a.memSharedMB} MB`); }
    if (a.tempC !== null) { rows.push(`Temp: ${a.tempC}°C`); }
    if (a.powerW !== null) { rows.push(`Power: ${a.powerW.toFixed(0)} W${a.powerLimitW ? ` / ${a.powerLimitW.toFixed(0)} W` : ''}`); }
    if (a.coreClockMHz !== null) { rows.push(`Core: ${a.coreClockMHz} MHz`); }
    if (a.memClockMHz !== null) { rows.push(`Memory: ${a.memClockMHz} MHz`); }
    md.appendMarkdown(rows.map(r => `- ${r}`).join('\n') + '\n\n');
  }
  md.appendMarkdown('_Click to open the dashboard_');
  return md;
}

export function activate(context: vscode.ExtensionContext): void {
  service = new GpuService(context);
  context.subscriptions.push(service);

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusItem.name = 'GPU Monitor';
  statusItem.command = 'gpuMonitor.showDashboard';
  statusItem.text = '$(pulse) GPU: …';
  context.subscriptions.push(statusItem);

  const cfg = () => vscode.workspace.getConfiguration('gpuMonitor');
  if (cfg().get<boolean>('statusBar.enabled', true)) { statusItem.show(); }

  // ---- Background throttling ----
  // Focused: normal rate. In the background for unfocusedDelayMs: slow rate, or
  // no collector at all on battery. The delay matters: each mode change restarts
  // the collector, which re-enumerates the GPU counters (~30 s of work), so
  // reacting to every Alt-Tab would cost more than it saves.
  let unfocusTimer: ReturnType<typeof setTimeout> | undefined;
  const clearUnfocusTimer = () => { if (unfocusTimer) { clearTimeout(unfocusTimer); unfocusTimer = undefined; } };
  const backgroundMode = (): 'slow' | 'paused' =>
    cfg().get<boolean>('pauseOnBatteryWhenUnfocused', true) && service?.onBattery === true ? 'paused' : 'slow';
  const showPaused = () => {
    if (!statusItem) { return; }
    statusItem.text = '$(debug-pause) GPU: paused';
    statusItem.tooltip = 'GPU Monitor is paused while this window is in the background on battery. It resumes when you return.';
  };
  const applyFocus = (focused: boolean) => {
    clearUnfocusTimer();
    if (focused) { service?.setMode('normal'); return; }
    const delay = Math.max(0, cfg().get<number>('unfocusedDelayMs', 60000));
    unfocusTimer = setTimeout(() => {
      unfocusTimer = undefined;
      if (vscode.window.state.focused) { return; }
      service?.setMode(backgroundMode());
      if (service?.mode === 'paused') { showPaused(); }
    }, delay);
  };
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(e => applyFocus(e.focused)),
    { dispose: clearUnfocusTimer }
  );
  if (!vscode.window.state.focused) { applyFocus(false); }

  context.subscriptions.push(
    vscode.commands.registerCommand('gpuMonitor.showDashboard', () => {
      // Per-process counters are the expensive part of a sample, and only the
      // dashboard shows them, so they are collected only while it is open.
      // The last snapshot is handed over so the adapter cards render at once;
      // the process-detail collector warm-swaps in behind the scenes.
      GpuDashboardPanel.createOrShow(() => service?.setProcessDetail(false), service?.lastSnapshot);
      service?.setProcessDetail(true);
    }),
    vscode.commands.registerCommand('gpuMonitor.restart', () => service?.restart()),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('gpuMonitor.pollIntervalMs')) { service?.restart(); }
      if (e.affectsConfiguration('gpuMonitor.unfocusedPollIntervalMs') && service?.mode === 'slow') { service.restart(); }
      if (e.affectsConfiguration('gpuMonitor.statusBar.enabled')) {
        if (cfg().get<boolean>('statusBar.enabled', true)) { statusItem?.show(); } else { statusItem?.hide(); }
      }
    }),
    service.onSnapshot(snap => {
      // Unplugged while sampling slowly in the background: stop altogether.
      if (service?.mode === 'slow' && !vscode.window.state.focused && backgroundMode() === 'paused') {
        service.setMode('paused');
        showPaused();
        return;
      }
      if (statusItem) {
        statusItem.text = statusText(snap, cfg().get<string>('statusBar.format', 'compact'));
        const tip = tooltip(snap);
        if (service?.mode === 'slow') {
          tip.appendMarkdown(`\n\n_Window in background: sampling every ${Math.round((service.intervalMs) / 1000)} s._`);
        }
        statusItem.tooltip = tip;
      }
      GpuDashboardPanel.current?.post(snap);
    })
  );

  service.start();
}

export function deactivate(): void {
  service?.dispose();
}
