import vscode = require('vscode');
import fs = require('fs');
import path = require('path');
import { GpuService, Adapter, Snapshot, ProcessRow } from './gpuService';
import { GpuDashboardPanel } from './panel';
import { UNSAFE_CHARS } from './wsl';

// Processes the dashboard refuses to end: killing these crashes or logs off Windows,
// and vmwp/vmmem/vmmemWSL/wslservice would take every WSL distribution down with them.
// logonui and consent draw the sign-in and UAC screens, and wudfhost hosts user-mode
// drivers, some of them for display hardware.
export const PROTECTED = new Set(['system', 'idle', 'registry', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass',
  'lsaiso', 'svchost', 'dwm', 'fontdrvhost', 'memory compression', 'vmwp', 'vmmem', 'vmmemwsl', 'vmcompute', 'wslservice',
  'secure system', 'logonui', 'consent', 'wudfhost']);

interface Conf {
  statusBar: boolean;
  detailed: boolean;
  adapters: 'all' | 'discrete' | 'integrated';
  pauseOnBattery: boolean;
  unfocusedDelay: number;
  tempLimit: number;
  vramLimit: number;
}

let service: GpuService | undefined;
let statusItem: vscode.StatusBarItem | undefined;
let manualPause = false;
let conf: Conf;
let lastText = '';
let lastTip = '';
let lastTipAt = 0;
const alertState = new Map<string, 'pending' | 'shown'>();

function readConfig(): void {
  const c = vscode.workspace.getConfiguration('gpuMonitor');
  const n = (key: string, def: number, lo: number, hi: number) => {
    const v = Number(c.get(key, def));
    return Math.max(lo, Math.min(hi, isFinite(v) ? v : def));
  };
  const which = c.get<string>('statusBar.adapters', 'all');
  conf = {
    statusBar: c.get<boolean>('statusBar.enabled', true) !== false,
    detailed: c.get<string>('statusBar.format', 'compact') === 'detailed',
    adapters: which === 'discrete' || which === 'integrated' ? which : 'all',
    pauseOnBattery: c.get<boolean>('pauseOnBatteryWhenUnfocused', true) !== false,
    unfocusedDelay: n('unfocusedDelayMs', 15000, 0, 3600000),
    tempLimit: n('alerts.temperatureC', 0, 0, 150),
    vramLimit: n('alerts.vramPercent', 0, 0, 100)
  };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && isFinite(v);

function shortLabel(a: Adapter): string {
  return a.integrated ? 'iGPU' : (a.vendor === 'nvidia' || a.vendor === 'amd' || a.vendor === 'intel' ? 'dGPU' : 'GPU');
}

function statusText(snap: Snapshot): string {
  const shown = snap.adapters.filter(a => conf.adapters === 'all' || (conf.adapters === 'integrated') === !!a.integrated);
  if (shown.length === 0) {
    return '$(pulse) GPU: n/a';
  }
  return '$(pulse) ' + shown.map(a => {
    if (a.sensors === 'asleep') {
      return `${shortLabel(a)} asleep`;
    }
    let s = `${shortLabel(a)} ${isNum(a.util) ? a.util.toFixed(0) + '%' : '-'}`;
    if (isNum(a.tempC)) {
      s += ` ${a.tempC.toFixed(0)}°`;
    }
    if (conf.detailed) {
      if (isNum(a.memUsedMB) && a.memTotalMB) {
        s += ` ${(a.memUsedMB / 1024).toFixed(1)}/${(a.memTotalMB / 1024).toFixed(1)}GB`;
      }
      if (isNum(a.powerW)) {
        s += ` ${a.powerW.toFixed(0)}W`;
      }
    }
    return s;
  }).join(' · ');
}

/** Names from drivers and other programs, made safe for Markdown: no control characters, no markup. */
function md(s: unknown): string {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>~=:]/g, c => '\\' + c);
}

/**
 * Names shown in notifications. VS Code turns [text](target) in a notification into a
 * clickable link, including command links, so brackets and parentheses are removed.
 */
function plain(s: unknown): string {
  return String(s ?? '').replace(UNSAFE_CHARS, ' ').replace(/[[\]()<>`]/g, '').trim().slice(0, 80);
}

/** The status bar tooltip. Exported for the tests. */
export function tooltipText(snap: Snapshot): string {
  let t = '';
  for (const a of snap.adapters) {
    t += `**${md(a.name)}** (${a.integrated ? 'integrated' : 'discrete'})\n\n`;
    const rows = [`Load: ${isNum(a.util) ? a.util.toFixed(1) + '%'
      : snap.noCounters ? 'not available'
        : a.unmatched ? "not available (without DXGI, it could not be matched to Windows' GPU counters)" : 'n/a'}`];
    if (isNum(a.memUsedMB)) {
      rows.push(`VRAM: ${a.memUsedMB} MB${a.memTotalMB ? ` / ${a.memTotalMB} MB` : ''}`);
    }
    if (a.memSharedMB) {
      rows.push(`Shared: ${a.memSharedMB} MB`);
    }
    if (isNum(a.tempC)) {
      rows.push(`Temperature: ${a.tempC}°C`);
    }
    if (isNum(a.powerW)) {
      rows.push(`Power: ${a.powerW.toFixed(0)} W${a.powerLimitW ? ` / ${a.powerLimitW.toFixed(0)} W` : ''}`);
    }
    if (isNum(a.coreClockMHz)) {
      rows.push(`Core: ${a.coreClockMHz} MHz${a.memClockMHz ? `, memory ${a.memClockMHz} MHz` : ''}`);
    }
    if (a.limits?.length) {
      rows.push(`Clocks limited by: ${md(a.limits.join(', '))}`);
    }
    if (a.top && isNum(a.top.util)) {
      rows.push(`Busiest process: ${md(a.top.title || a.top.name)} ${a.top.util.toFixed(1)}%`);
    }
    if (a.sensors === 'asleep') {
      rows.push('Asleep. Sensors are not read, so that it stays asleep.');
    }
    else if (a.sensors === 'resting') {
      rows.push('Idle. Sensors are paused so that it can go to sleep.');
    }
    t += rows.map(r => `- ${r}`).join('\n') + '\n\n';
  }
  if (snap.noCounters) {
    t += "_Load, per-process figures and memory use are not available: Windows' GPU performance counters could not be read. Restart Collector tries again._\n\n";
  }
  const top = (snap.processes ?? []).filter(p => p.util! > 0.5).slice(0, 3);
  if (top.length) {
    t += 'Top processes: ' + top.map(p => `${md(p.title || p.name)} ${p.util!.toFixed(0)}%`).join(', ') + '\n\n';
  }
  if (service?.slow) {
    t += `_Window in background: sampling every ${Math.round(service.intervalMs / 1000)} s._\n\n`;
  }
  return t + '_Click to open the dashboard_';
}

/**
 * One alert per crossing. It fires when the value reaches the limit and is armed again
 * once the value has dropped below limit - band. Every window runs its own collector, so
 * only the focused window shows the message; a crossing that happens in the background
 * stays pending and is shown when the window is focused, if it still holds.
 */
function check(key: string, value: number, limit: number, band: number, message: string): boolean {
  let st = alertState.get(key);
  if (st && value < limit - band) {
    alertState.delete(key);
    return false;
  }
  if (!st && value >= limit) {
    st = 'pending';
    alertState.set(key, st);
  }
  if (st === 'pending' && value >= limit && vscode.window.state.focused) {
    alertState.set(key, 'shown');
    vscode.window.showWarningMessage(`GPU Monitor: ${message}`);
  }
  return !!st;
}

function alerts(snap: Snapshot): boolean {
  let active = false;
  const live = new Set<string>();
  for (const a of snap.adapters) {
    const name = plain(a.name);
    if (conf.tempLimit > 0 && isNum(a.tempC)) {
      live.add(`${a.id}:t`);
      active = check(`${a.id}:t`, a.tempC, conf.tempLimit, 5, `${name} is at ${a.tempC.toFixed(0)}°C (limit ${conf.tempLimit}°C).`) || active;
    }
    if (conf.vramLimit > 0 && isNum(a.memUsedMB) && a.memTotalMB) {
      const pct = 100 * a.memUsedMB / a.memTotalMB;
      live.add(`${a.id}:v`);
      active = check(`${a.id}:v`, pct, conf.vramLimit, 3, `${name} VRAM is ${pct.toFixed(0)}% full (limit ${conf.vramLimit}%).`) || active;
    }
  }
  // An alert whose reading is gone (limit turned off, GPU asleep or removed) is dropped.
  for (const k of Array.from(alertState.keys())) {
    if (!live.has(k)) {
      alertState.delete(k);
    }
  }
  return active;
}

/** A row of the process table: a Windows process, or a Linux process under vmwp. */
type Row = Pick<ProcessRow, 'pid' | 'name' | 'title' | 'start' | 'path'>;

function findProcess(snap: Snapshot | undefined, pid: number, distro: string | undefined): Row | undefined {
  for (const p of snap?.processes ?? []) {
    if (!distro && p.pid === pid) {
      return p;
    }
    for (const c of p.children ?? []) {
      if (distro && c.distro === distro && c.pid === pid) {
        return c;
      }
    }
  }
  return undefined;
}

/**
 * Why the newest snapshot cannot be trusted to name the process that is running under
 * a PID now, or nothing. A paused monitor keeps showing its last list, and the table
 * can be minutes old by the time someone clicks End in it.
 */
function staleReason(): string | undefined {
  if (!service || service.mode === 'paused') {
    return 'monitoring is paused, so the list may be out of date. Resume it and try again';
  }
  const snap = service.lastSnapshot;
  // Math.abs: a snapshot dated in the future (the clock stepped back) is not current either.
  if (!snap || !isNum(snap.ts) || Math.abs(Date.now() - snap.ts) > Math.max(15000, service.intervalMs * 3)) {
    return 'the process list is out of date. Try again in a moment';
  }
  return undefined;
}

/**
 * Linux: whether pid is a parent, grandparent and so on of the extension host, such as
 * the VS Code server and the program that started it. Read from /proc when End is asked.
 */
function isAncestor(pid: number): boolean {
  if (process.platform !== 'linux') {
    return false;
  }
  let p = process.ppid;
  for (let i = 0; i < 64 && p > 1; i++) {
    if (p === pid) {
      return true;
    }
    try {
      // The ppid is the second field after the name, which can hold spaces and parentheses.
      const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
      p = parseInt(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1], 10);
    }
    catch {
      return false;
    }
  }
  return false;
}

/**
 * A VS Code server's node, or that of an editor built on VS Code: a program named node
 * under a .<name>-server folder (.vscode-server, .vscode-server-insiders, .cursor-server,
 * .windsurf-server and the like) or under cli/servers/<name>/server, where the VS Code
 * CLI keeps the servers it starts. Exported for the tests.
 */
export function isVsCodeServerNode(file: unknown): boolean {
  if (typeof file !== 'string' || !/(^|\/)node$/.test(file)) {
    return false;
  }
  return /(^|\/)\.[A-Za-z0-9_-]+-server[^/]*\//.test(file) || /(^|\/)cli\/servers\/[^/]+\/server\//.test(file);
}

function sameFile(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a || !b) {
    return false;
  }
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function endProcess(msg: any): Promise<void> {
  const pid = Number(msg?.pid) | 0;
  const distro = typeof msg?.distro === 'string' ? msg.distro : undefined;
  // Only a process the dashboard is showing right now can be ended.
  const p = findProcess(service?.lastSnapshot, pid, distro);
  if (!p || pid <= 4) {
    return;
  }
  const label = `${plain(p.title || p.name)} (PID ${pid}${distro ? ` in ${plain(distro)}` : ''})`;
  if (!distro && isProtected(p.name, p.path)) {
    vscode.window.showWarningMessage(`GPU Monitor will not end ${label}: it is part of Windows or WSL.`);
    return;
  }
  // The extension host, the editor window behind it, and any other process running the
  // editor's own executable, such as its GPU process. When the extension runs inside WSL
  // that executable is the VS Code server's node, so its server, extension hosts and other
  // helpers are all refused, and so is every process the extension host descends from.
  if (!distro && (pid === process.pid || pid === process.ppid || sameFile(p.path, process.execPath) || isAncestor(pid))) {
    vscode.window.showWarningMessage(`GPU Monitor will not end ${label}: VS Code itself runs in it.`);
    return;
  }
  // Any VS Code server's node, also one of another window or another distribution: ending
  // it would close those windows' connection.
  if (isVsCodeServerNode(p.path)) {
    vscode.window.showWarningMessage(`GPU Monitor will not end ${label}: it is a VS Code server, or that of an editor built on VS Code.`);
    return;
  }
  const stale = staleReason();
  if (stale) {
    vscode.window.showWarningMessage(`GPU Monitor cannot end ${label} now: ${stale}.`);
    return;
  }
  const choice = await vscode.window.showWarningMessage(`End ${label}? Unsaved work in it will be lost.`, { modal: true }, 'End process');
  if (choice !== 'End process') {
    return;
  }
  try {
    // The dialog may have been open for a while. The process must still be listed, as
    // the same process, in the newest snapshot.
    const now = findProcess(service?.lastSnapshot, pid, distro);
    if (!now || now.name !== p.name || now.start !== p.start) {
      throw new Error('it is no longer running');
    }
    const late = staleReason();
    if (late) {
      throw new Error(late);
    }
    if (distro) {
      await service!.killWsl(distro, pid, p.start);
    }
    else {
      await service!.kill(pid, p.start);
    }
  }
  catch (e: any) {
    vscode.window.showErrorMessage(`Could not end ${label}: ${plain(e?.message ?? e)}`);
  }
}

/**
 * Whether the dashboard refuses to end a process. The name is looked up in PROTECTED
 * ignoring case, surrounding spaces and an .exe suffix. Any program can take one of
 * these names, so a name on the list counts only for the system's own copy: a program
 * file directly in System32 or SysWOW64, or WSL's service in its folder under Program
 * Files. A process without a known Windows path stays protected: the pseudo processes
 * (System, Registry, vmmem) have none, and the collector reports none for a process it
 * cannot open, which it could not end either.
 */
export function isProtected(name: unknown, file?: unknown): boolean {
  if (!PROTECTED.has(String(name ?? '').trim().toLowerCase().replace(/\.exe$/, ''))) {
    return false;
  }
  const full = windowsPath(file);
  if (!full) {
    return true;
  }
  return systemFolders().includes(path.win32.dirname(full).toLowerCase());
}

/** An absolute Windows path (drive letter or UNC), normalised, or nothing. */
function windowsPath(file: unknown): string | undefined {
  if (typeof file !== 'string') {
    return undefined;
  }
  let p = file.trim();
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    p = '\\\\' + p.slice(8);
  }
  else if (/^\\\\\?\\[A-Za-z]:\\/.test(p)) {
    p = p.slice(4);
  }
  if (!/^[A-Za-z]:[\\/]/.test(p) && !/^\\\\[^\\?.]/.test(p)) {
    return undefined;
  }
  return path.win32.normalize(p);
}

/** The folders protected programs run from, in lower case. Only administrators can write to them. */
function systemFolders(): string[] {
  const root = path.win32.normalize(process.env.SystemRoot || process.env.windir || 'C:\\Windows').replace(/\\+$/, '');
  const programs = path.win32.normalize(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files').replace(/\\+$/, '');
  return [`${root}\\System32`, `${root}\\SysWOW64`, `${programs}\\WSL`].map(d => d.toLowerCase());
}

export function activate(context: vscode.ExtensionContext): void {
  readConfig();
  service = new GpuService(context);
  context.subscriptions.push(service);
  statusItem = vscode.window.createStatusBarItem('gpuMonitor.status', vscode.StatusBarAlignment.Right, 90);
  statusItem.name = 'GPU Monitor';
  statusItem.command = 'gpuMonitor.showDashboard';
  statusItem.text = '$(pulse) GPU';
  context.subscriptions.push(statusItem);
  if (conf.statusBar) {
    statusItem.show();
  }
  const panel = () => GpuDashboardPanel.current;
  service.onState = (state) => {
    if (state === 'building' && statusItem) {
      lastText = '';
      lastTip = '';
      statusItem.text = '$(sync~spin) GPU: building collector';
      statusItem.tooltip = 'GPU Monitor is building its collector on this machine, since the bundled one cannot be used. This happens once per version and can take a minute or two.';
    }
  };
  const showPaused = (why: string) => {
    lastText = '';
    lastTip = '';
    if (statusItem) {
      statusItem.text = '$(debug-pause) GPU: paused';
      statusItem.tooltip = why;
      statusItem.backgroundColor = undefined;
    }
    panel()?.state({ paused: true, manual: manualPause });
  };
  // Focused: full rate. In the background for unfocusedDelayMs: slow rate, or nothing on
  // battery. A dashboard that is visible keeps the full rate whatever the focus, since
  // someone may be watching it on another monitor.
  let unfocusTimer: ReturnType<typeof setTimeout> | undefined;
  const clearUnfocusTimer = () => {
    if (unfocusTimer) {
      clearTimeout(unfocusTimer);
      unfocusTimer = undefined;
    }
  };
  const watching = () => panel()?.visible === true;
  // With the status bar item hidden, no dashboard open and no alert set, nothing uses
  // the readings, so nothing is collected at all.
  const wanted = () => conf.statusBar || !!panel() || conf.tempLimit > 0 || conf.vramLimit > 0;
  const syncWanted = () => {
    if (manualPause) {
      return;
    }
    if (!wanted()) {
      clearUnfocusTimer();
      service?.setMode('paused');
    }
    else if (service?.mode === 'paused') {
      applyFocus(true);
      if (!vscode.window.state.focused) {
        applyFocus(false);
      }
    }
  };
  const backgroundMode = () => conf.pauseOnBattery && service?.onBattery === true && !watching() ? 'paused' : 'slow';
  const applyFocus = (focused: boolean) => {
    clearUnfocusTimer();
    if (manualPause || !wanted()) {
      return;
    }
    if (focused) {
      service?.setMode('normal');
      panel()?.state({ paused: false });
      return;
    }
    unfocusTimer = setTimeout(() => {
      unfocusTimer = undefined;
      if (vscode.window.state.focused || manualPause || !wanted()) {
        return;
      }
      service?.setMode(backgroundMode());
      if (service?.mode === 'paused') {
        showPaused('Paused while this window is in the background on battery. It resumes when you return.');
      }
    }, conf.unfocusedDelay);
  };
  const onPanelVisibility = () => {
    service?.setWatched(watching());
    service?.setProcessDetail(!!panel(), watching());
    if (!vscode.window.state.focused && !manualPause) {
      // Shown while paused in the background: start again. Hidden: fall back to the
      // background behaviour after the usual delay.
      if (watching() && service?.mode === 'paused') {
        service.setMode('slow');
        panel()?.state({ paused: false });
      }
      else if (!watching()) {
        applyFocus(false);
      }
    }
  };
  const togglePause = () => {
    manualPause = !manualPause;
    if (manualPause) {
      clearUnfocusTimer();
      service?.setMode('paused');
      showPaused('Paused. Run "GPU Monitor: Pause/Resume" or click Resume in the dashboard to continue.');
    }
    else {
      service?.setMode('normal');
      panel()?.state({ paused: false });
      if (!vscode.window.state.focused) {
        applyFocus(false);
      }
    }
  };
  const onPanelMessage = (msg: any) => {
    if (msg?.type === 'kill') {
      endProcess(msg);
    }
    else if (msg?.type === 'pause') {
      togglePause();
    }
    else if (msg?.type === 'log') {
      service?.showLog();
    }
  };
  context.subscriptions.push(vscode.window.onDidChangeWindowState(e => applyFocus(e.focused)), { dispose: clearUnfocusTimer });
  if (!vscode.window.state.focused) {
    applyFocus(false);
  }
  context.subscriptions.push(vscode.commands.registerCommand('gpuMonitor.showDashboard', () => {
    GpuDashboardPanel.createOrShow({
      initial: service?.lastSnapshot,
      onMessage: onPanelMessage,
      onVisibility: onPanelVisibility,
      onClosed: () => {
        onPanelVisibility();
        syncWanted();
      }
    });
    syncWanted();
    onPanelVisibility();
    if (manualPause || service?.mode === 'paused') {
      panel()?.state({ paused: true, manual: manualPause });
    }
  }), vscode.commands.registerCommand('gpuMonitor.restart', () => {
    manualPause = false;
    if (service?.mode === 'paused') {
      service.setMode('normal');
    }
    else {
      service?.restart();
    }
    panel()?.state({ paused: false });
  }), vscode.commands.registerCommand('gpuMonitor.togglePause', togglePause), vscode.commands.registerCommand('gpuMonitor.showLog', () => service?.showLog()), vscode.workspace.onDidChangeConfiguration(e => {
    if (!e.affectsConfiguration('gpuMonitor')) {
      return;
    }
    const eco = service?.conf.eco;
    const aot = service?.conf.aot;
    readConfig();
    service?.readConfig();
    if (service && (service.conf.eco !== eco || service.conf.aot !== aot)) {
      service.restart();
    }
    else {
      service?.applyRates();
    }
    if (conf.statusBar) {
      statusItem?.show();
    }
    else {
      statusItem?.hide();
    }
    lastText = '';
    lastTip = '';
    syncWanted();
  }), service.onSnapshot(snap => {
    GpuDashboardPanel.record(snap);
    // Unplugged while sampling slowly in the background: stop altogether.
    if (service?.mode === 'slow' && !vscode.window.state.focused && backgroundMode() === 'paused') {
      service.setMode('paused');
      showPaused('Paused while this window is in the background on battery. It resumes when you return.');
      return;
    }
    const alerting = alerts(snap);
    if (statusItem && conf.statusBar) {
      // The status bar is only touched when what it shows has changed.
      const text = statusText(snap);
      // The no-counters state changes the tooltip but not the text, and counts as a change.
      const key = (alerting ? text + '!' : text) + (snap.noCounters ? '\u0000' : '');
      const changed = key !== lastText;
      if (changed) {
        lastText = key;
        statusItem.text = text;
        statusItem.backgroundColor = alerting ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      }
      // The tooltip carries finer numbers that move on every sample. It is rebuilt
      // when the visible text changed, and otherwise at most every five seconds.
      const now = Date.now();
      if (changed || now - lastTipAt >= 5000) {
        lastTipAt = now;
        const tip = tooltipText(snap);
        if (tip !== lastTip) {
          lastTip = tip;
          statusItem.tooltip = new vscode.MarkdownString(tip);
        }
      }
    }
    panel()?.post(snap);
  }));
  if (wanted()) {
    service.start();
  }
  else {
    service.setMode('paused');
  }
}

export function deactivate(): void {
  GpuDashboardPanel.reset();
  service?.dispose();
}
