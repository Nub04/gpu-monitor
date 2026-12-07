'use strict';
// The protected-name check must not be bypassed by case, spacing or an .exe suffix, and
// a name on the list protects only the system's own copy of that program.
const test = require('node:test');
const assert = require('node:assert');
const { extension, sleep } = require('./support/load');

/** Set variables for the length of fn, then put the old values back. */
function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) {
      delete process.env[k];
    }
    else {
      process.env[k] = v;
    }
  }
  try {
    return fn();
  }
  finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) {
        delete process.env[k];
      }
      else {
        process.env[k] = v;
      }
    }
  }
}

/** withEnv for an async fn: the variables stay set until it has finished. */
async function withEnvAsync(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) {
      delete process.env[k];
    }
    else {
      process.env[k] = v;
    }
  }
  try {
    return await fn();
  }
  finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) {
        delete process.env[k];
      }
      else {
        process.env[k] = v;
      }
    }
  }
}

const WINDOWS = { SystemRoot: 'C:\\Windows', windir: undefined, ProgramW6432: 'C:\\Program Files', ProgramFiles: 'C:\\Program Files' };

test('protected names match regardless of case, spaces and .exe', () => {
  const { ext } = extension();
  for (const name of ['svchost', 'SVCHOST', 'svchost.exe', 'Csrss.EXE', ' dwm', 'vmmem ', 'Vmwp.exe']) {
    assert.equal(ext.isProtected(name), true, name);
  }
  for (const name of ['python', 'Code', 'svchost2', '', null, undefined]) {
    assert.equal(ext.isProtected(name), false, String(name));
  }
});

test('a protected name counts for the system copy of the program, or when the path is unknown', () => {
  const { ext } = extension();
  withEnv(WINDOWS, () => {
    const yes = [
      ['svchost', 'C:\\Windows\\System32\\svchost.exe'],
      ['SVCHOST.EXE', 'c:\\windows\\system32\\SvcHost.exe'],
      ['dwm', 'C:\\Windows\\SysWOW64\\dwm.exe'],
      ['svchost', 'C:/Windows/System32/svchost.exe'],
      ['svchost', '\\\\?\\C:\\Windows\\System32\\svchost.exe'],
      ['wslservice', 'C:\\Program Files\\WSL\\wslservice.exe'],
      // No path: pseudo processes, and processes the collector cannot open.
      ['svchost', null], ['svchost', undefined], ['svchost', ''], ['registry', null],
      // Not a Windows path at all, as for a process listed on Linux: kept protected.
      ['registry', 'Registry'], ['svchost', '/x/svchost'], ['csrss', '\\Device\\HarddiskVolume3\\Windows\\System32\\csrss.exe']
    ];
    for (const [name, file] of yes) {
      assert.equal(ext.isProtected(name, file), true, `${name} at ${file}`);
    }
    const no = [
      ['svchost', 'C:\\Users\\someone\\Downloads\\svchost.exe'],
      ['dwm', 'D:\\Windows\\System32\\dwm.exe'],
      ['svchost', 'C:\\Windows\\System32\\..\\..\\Temp\\svchost.exe'],
      ['svchost', 'C:\\Windows\\System32x\\svchost.exe'],
      ['svchost', 'C:\\Windows\\System32\\spool\\drivers\\color\\svchost.exe'],
      ['svchost', '\\\\server\\share\\svchost.exe'],
      ['svchost', '\\\\?\\UNC\\server\\share\\svchost.exe'],
      ['wslservice', 'C:\\Users\\someone\\WSL\\wslservice.exe'],
      ['dwm', 'C:\\Program Files\\WSL\\Sub\\dwm.exe'],
      ['python', 'C:\\Windows\\System32\\python.exe']
    ];
    for (const [name, file] of no) {
      assert.equal(ext.isProtected(name, file), false, `${name} at ${file}`);
    }
  });
  // The system folder is the one Windows is installed in.
  withEnv({ ...WINDOWS, SystemRoot: 'D:\\Win\\' }, () => {
    assert.equal(ext.isProtected('svchost', 'D:\\Win\\System32\\svchost.exe'), true);
    assert.equal(ext.isProtected('svchost', 'C:\\Windows\\System32\\svchost.exe'), false);
  });
});

test('the End button passes the row path to the check', async () => {
  const r = extension();
  // Paused by hand and with nothing that wants readings, so no collector or nvidia-smi
  // runs. The protected check comes before the paused check, so the two messages tell
  // which way the check went.
  r.vscode.config.set('statusBar.enabled', false);
  r.ext.activate(r.context);
  try {
    await r.vscode.commands.executeCommand('gpuMonitor.togglePause');
    await r.vscode.commands.executeCommand('gpuMonitor.showDashboard');
    const svc = r.context.subscriptions[0];
    const panel = r.vscode.panels[0];
    const end = async (file) => {
      svc.publish({ ts: Date.now(), platform: 'win32', adapters: [], processes: [{ pid: 4242, name: 'svchost', path: file, start: '1', util: 1, memMB: 1 }] });
      r.vscode.messages.length = 0;
      panel.receive({ type: 'kill', pid: 4242 });
      await sleep(50);
      return r.vscode.messages.map(m => m.text).join('\n');
    };
    await withEnvAsync(WINDOWS, async () => {
      assert.match(await end('C:\\Windows\\System32\\svchost.exe'), /will not end .*part of Windows/);
      assert.match(await end('C:\\Users\\someone\\svchost.exe'), /cannot end .*paused/);
    });
  }
  finally {
    r.ext.deactivate();
  }
});
