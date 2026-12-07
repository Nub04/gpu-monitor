'use strict';
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const { WslResolver, KILL_SCRIPT } = require('../out/wsl');
const { linuxStart } = require('./support/load').service();

test('parses process rows with their start time and joins memory from nvidia-smi', () => {
  const w = new WslResolver(() => { });
  const out = [
    'P\t812\t4410\tpython3\t/usr/bin/python3 train.py --token=secret',
    'P\t900\t5000\tollama\t/usr/local/bin/ollama serve',
    'P\t901\t\tnode\tnode',
    'P\tabc\t1\tbad\tbad',
    'M, 812, 2048',
    'M, 999, 1'
  ].join('\n');
  const procs = w.parse(out);
  assert.deepEqual(procs.map(p => [p.pid, p.name, p.detail, p.memMB, p.start]), [
    [812, 'python3', 'train.py', 2048, '4410'],
    [900, 'ollama', 'serve', null, '5000'],
    [901, 'node', null, null, null]
  ]);
});

test('a forged tab in a process name cannot add a row', () => {
  const w = new WslResolver(() => { });
  assert.equal(w.parse('P\t5\t1\ta\tb\tc').length, 0);
});

test('kill without a start time is refused before anything runs', async () => {
  const w = new WslResolver(() => { });
  await assert.rejects(w.kill('Ubuntu', 1234, undefined));
});

// The script that runs inside the distribution, run here against a process this test
// started itself.
function runKillScript(pid, start) {
  return cp.spawnSync('sh', ['-s', String(pid), String(start)], { input: KILL_SCRIPT }).status;
}

function sleeper() {
  const child = cp.spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise(r => child.on('exit', (code, signal) => r(signal)));
  return { child, exited };
}

test('the WSL kill script refuses a PID whose start time differs', { skip: process.platform !== 'linux' && 'the WSL kill script reads /proc, which only Linux has' }, async () => {
  const { child, exited } = sleeper();
  try {
    const start = linuxStart(child.pid);
    assert.match(start, /^\d+$/);
    assert.equal(runKillScript(child.pid, Number(start) + 1), 3);
    assert.equal(runKillScript(child.pid, ''), 3);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  }
  finally {
    child.kill('SIGKILL');
    await exited;
  }
});

test('the WSL kill script ends the process it was given', { skip: process.platform !== 'linux' && 'the WSL kill script reads /proc, which only Linux has' }, async () => {
  const { child, exited } = sleeper();
  const start = linuxStart(child.pid);
  assert.equal(runKillScript(child.pid, start), 0);
  assert.equal(await exited, 'SIGTERM');
});

test('a kill inside WSL that is not permitted says so', { skip: process.platform !== 'linux' && 'the WSL kill script reads /proc, which only Linux has' }, async () => {
  // A stand-in for wsl.exe that fails the way `kill` does for another user's process.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-wsl-'));
  try {
    const exe = path.join(dir, 'wsl.exe');
    fs.writeFileSync(exe, '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
    const w = new WslResolver(() => { });
    w.exe = exe;
    await assert.rejects(w.kill('Ubuntu', 1234, '5678'), /not permitted.*another user/);
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
