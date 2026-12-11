'use strict';
// The dashboard's End button, end to end on Linux against a fake nvidia-smi. The only
// process ever ended is a `sleep` this test started.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const { extension, fakeSmi, sleep } = require('./support/load');

// The End button checks a process by its start time, which it reads from /proc on Linux.
// macOS has no /proc, and on Windows the start time comes from the collector.
const ONLY_LINUX = process.platform !== 'linux' && 'the End button reads process start times from /proc, which only Linux has';
const linux = !ONLY_LINUX;
const smi = linux ? fakeSmi() : undefined;

const running = [];
test.after(() => {
  for (const r of running) {
    r.ext.deactivate();
  }
});

/** Activate with the dashboard visible, listing these compute processes. */
async function open(rows) {
  smi.apps(rows);
  const r = extension();
  r.vscode.config.set('pollIntervalMs', 500);
  r.ext.activate(r.context);
  running.push(r);
  await r.vscode.commands.executeCommand('gpuMonitor.showDashboard');
  const panel = r.vscode.panels[0];
  const t0 = Date.now();
  while (Date.now() - t0 < 4000) {
    const snap = panel.posted.filter(m => m.type === 'snap').pop()?.snap;
    if (snap?.processes?.length) {
      break;
    }
    await sleep(50);
  }
  return { ...r, panel };
}

async function endFromDashboard(r, pid, answer) {
  r.vscode.answer = answer;
  r.panel.receive({ type: 'kill', pid });
  await sleep(150);
}

function sleeper() {
  const child = cp.spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise(r => child.on('exit', (code, signal) => r(signal)));
  return { child, exited };
}

test('the protected list covers Windows, WSL and the sign-in screens', () => {
  const { ext } = extension();
  for (const name of ['csrss', 'dwm', 'svchost', 'vmwp', 'vmmem', 'vmmemwsl', 'wslservice', 'logonui', 'consent']) {
    assert.ok(ext.PROTECTED.has(name), name);
  }
});

test('ends a listed process after the confirmation', { skip: ONLY_LINUX }, async () => {
  const { child, exited } = sleeper();
  try {
    const r = await open([`${child.pid}, /usr/bin/sleep, 64`]);
    await endFromDashboard(r, child.pid, 'End process');
    assert.equal(await exited, 'SIGTERM');
    assert.ok(r.vscode.messages.some(m => m.modal));
  }
  finally {
    child.kill('SIGKILL');
  }
});

test('nothing is ended when the confirmation is cancelled', { skip: ONLY_LINUX }, async () => {
  const { child, exited } = sleeper();
  try {
    const r = await open([`${child.pid}, /usr/bin/sleep, 64`]);
    await endFromDashboard(r, child.pid, undefined);
    assert.equal(child.signalCode, null);
  }
  finally {
    child.kill('SIGKILL');
    await exited;
  }
});

test('a protected name is refused without asking', { skip: ONLY_LINUX }, async () => {
  const r = await open(['4242, /x/svchost, 64']);
  const real = process.kill;
  const calls = [];
  process.kill = (...a) => { calls.push(a); };
  try {
    await endFromDashboard(r, 4242, 'End process');
  }
  finally {
    process.kill = real;
  }
  assert.equal(calls.length, 0);
  assert.ok(r.vscode.messages.some(m => /will not end/.test(m.text) && !m.modal));
  assert.ok(!r.vscode.messages.some(m => m.modal));
});

test('the extension host itself is refused', { skip: ONLY_LINUX }, async () => {
  const r = await open([`${process.pid}, /usr/bin/node, 64`]);
  await endFromDashboard(r, process.pid, 'End process');
  assert.ok(r.vscode.messages.some(m => /VS Code itself/.test(m.text)));
  assert.ok(!r.vscode.messages.some(m => m.modal));
});

test('while paused the stale list is not used to end anything', { skip: ONLY_LINUX }, async () => {
  const { child, exited } = sleeper();
  try {
    const r = await open([`${child.pid}, /usr/bin/sleep, 64`]);
    await r.vscode.commands.executeCommand('gpuMonitor.togglePause');
    await endFromDashboard(r, child.pid, 'End process');
    assert.equal(child.signalCode, null);
    assert.ok(r.vscode.messages.some(m => /paused/.test(m.text)));
  }
  finally {
    child.kill('SIGKILL');
    await exited;
  }
});

test("a process running VS Code's own executable is refused, whatever its PID", { skip: ONLY_LINUX }, async () => {
  // Stands for VS Code's GPU process: another PID, the same executable as the host.
  const { child, exited } = sleeper();
  try {
    const r = await open([`${child.pid}, ${process.execPath}, 64`]);
    await endFromDashboard(r, child.pid, 'End process');
    assert.equal(child.signalCode, null);
    assert.ok(r.vscode.messages.some(m => /VS Code itself/.test(m.text)));
    assert.ok(!r.vscode.messages.some(m => m.modal));
  }
  finally {
    child.kill('SIGKILL');
    await exited;
  }
});
