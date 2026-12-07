'use strict';
// Runs inside the VS Code that test/smoke/run.js starts, with the packaged extension
// installed in a profile of its own. It checks that the installed extension activates,
// collects, and on Windows runs the bundled helper until it counts as working and has
// sent a snapshot with GPU counter data (source pdh), then writes what it saw to a file
// for run.js to print. Nothing here is in the package.
//
// Snapshots are counted by GpuDashboardPanel.stamp, which the extension raises for every
// snapshot it publishes, from activation on. The module is the one the extension loaded
// (found in require.cache under the installed folder); it is only read, and its record()
// is wrapped to keep the latest snapshot for the report.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { checkLog, checkHostLog, snapshotsReady, snapshotProblems } = require('./check');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const inside = (dir, p) => {
  const rel = path.relative(dir, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Every file under these folders whose name matches re. */
function find(dirs, re, found = []) {
  for (const dir of dirs) {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        find([p], re, found);
      }
      else if (re.test(e.name)) {
        found.push(p);
      }
    }
  }
  return found;
}

async function until(fn, ms, step = 250) {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < ms) {
    await sleep(step);
  }
  return fn();
}

async function check(cfg, report) {
  const problems = report.problems;
  const ext = vscode.extensions.getExtension(cfg.id);
  if (!ext) {
    problems.push(`${cfg.id} is not installed in this VS Code`);
    return;
  }
  report.extensionPath = ext.extensionPath;
  report.version = ext.packageJSON.version;
  if (!inside(cfg.extensionsDir, ext.extensionPath)) {
    problems.push(`${cfg.id} was loaded from ${ext.extensionPath}, not from the installed package in ${cfg.extensionsDir}`);
  }
  if (report.version !== cfg.version) {
    problems.push(`version ${report.version} is installed, ${cfg.version} expected`);
  }
  try {
    await ext.activate();
  }
  catch (e) {
    problems.push(`activation failed: ${e?.stack ?? e}`);
    return;
  }
  if (!ext.isActive) {
    problems.push('the extension is not active after activate()');
    return;
  }
  // Node keys its module cache by real path, which may differ from the path VS Code gives.
  const roots = [ext.extensionPath, fs.realpathSync(ext.extensionPath)];
  const key = Object.keys(require.cache).find(k => path.basename(k) === 'panel.js' && roots.some(r => same(path.dirname(path.dirname(k)), r)));
  const P = key && require.cache[key].exports.GpuDashboardPanel;
  if (!P || typeof P.record !== 'function') {
    problems.push(`out/panel.js of the installed extension is not loaded; loaded: ${Object.keys(require.cache).filter(k => /gpu-monitor/i.test(k)).join(', ') || 'nothing'}`);
    return;
  }
  const record = P.record;
  let pdh = 0;
  const sources = new Set();
  P.record = function (snap) {
    report.latest = {
      collector: snap?.collector, source: snap?.source ?? null, sampleMs: snap?.sampleMs ?? null,
      adapters: (snap?.adapters ?? []).map(a => String(a?.name ?? '?'))
    };
    sources.add(report.latest.source);
    if (snap?.collector === 'native' && snap?.source === 'pdh') {
      pdh++;
    }
    return record.call(this, snap);
  };
  // On Windows: the second snapshot (working) and one with GPU counter data (check.js).
  const seen = () => ({ count: P.stamp, latest: report.latest, pdh, sources: [...sources] });
  await until(() => snapshotsReady(seen(), cfg.expect), cfg.waitMs);
  report.snapshots = P.stamp;
  report.counterSnapshots = pdh;
  report.sources = [...sources];
  problems.push(...snapshotProblems(seen(), cfg.expect, cfg.waitMs));
  await vscode.commands.executeCommand('gpuMonitor.showLog');
  // The output channel is written to a file in the logs folder, a little after the fact.
  let text = '';
  await until(() => {
    const file = find(cfg.logsDirs, /GPU Monitor\.log$/)[0];
    report.logFile = file;
    text = file ? fs.readFileSync(file, 'utf8') : '';
    return /\] collector: /.test(text);
  }, 20000, 500);
  report.log = text;
  if (!report.logFile) {
    problems.push(`no "GPU Monitor" log file under ${cfg.logsDirs.join(' or ')}; files there: ${find(cfg.logsDirs, /./).join(', ')}`);
    return;
  }
  problems.push(...checkLog(text, cfg.expect));
  const hostLogs = find(cfg.logsDirs, /^exthost\.log$/);
  if (!hostLogs.length) {
    problems.push(`no exthost.log under ${cfg.logsDirs.join(' or ')}`);
  }
  for (const f of hostLogs) {
    problems.push(...checkHostLog(fs.readFileSync(f, 'utf8'), cfg.id));
  }
}

exports.run = async function () {
  const cfg = JSON.parse(process.env.GPU_MONITOR_SMOKE || '{}');
  const report = { problems: [], arch: process.arch, platform: process.platform, vscode: vscode.version };
  try {
    await check(cfg, report);
  }
  catch (e) {
    report.problems.push(`the check itself failed: ${e?.stack ?? e}`);
  }
  fs.writeFileSync(cfg.resultFile, JSON.stringify(report, null, 2));
  if (report.problems.length) {
    throw new Error(report.problems.join('\n'));
  }
};
