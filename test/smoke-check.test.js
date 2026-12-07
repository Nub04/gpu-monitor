'use strict';
// test/smoke/check.js: what the smoke test in real VS Code (test/smoke/run.js, run by CI)
// requires of the extension's log and of the extension host's log.
const test = require('node:test');
const assert = require('node:assert');

const { checkLog, checkHostLog } = require('./smoke/check');

const at = (s) => `[2026-01-01T00:00:00.000Z] ${s}`;
const log = (...lines) => lines.map(at).join('\n') + '\n';
const X64 = { collector: 'bundled', rid: 'win-x64' };
const STATUS = 'collector: bundled helper (bin/win-x64/gpumon.exe, SHA-256 checked before each start); mode normal, interval 2000 ms, process detail false';

test('Windows: the bundled helper started once and Show Log names it', () => {
  const good = log('bundled helper started (pid 1234)', 'first snapshot after 180 ms', 'adapter mapping: {"dxgi":[]}', STATUS);
  assert.deepStrictEqual(checkLog(good, X64), []);
  // Arm: the folder named is the one for Arm.
  const arm = good.replace('bin/win-x64', 'bin/win-arm64');
  assert.deepStrictEqual(checkLog(arm, { collector: 'bundled', rid: 'win-arm64' }), []);
  assert.match(checkLog(arm, X64).join('\n'), /Show Log does not say/);
});

test('Windows: no start line, or a restart, fails', () => {
  assert.match(checkLog(log(STATUS), X64).join('\n'), /no "bundled helper started" line/);
  const twice = log('bundled helper started (pid 1)', 'bundled helper exited (code 1); restarting in 3 s', 'bundled helper started (pid 2)', STATUS);
  const problems = checkLog(twice, X64).join('\n');
  assert.match(problems, /started 2 times/);
  assert.match(problems, /restarting in 3 s/);
});

test('Windows: any fall-through to another collector fails, and says which line showed it', () => {
  const cases = [
    'bundled helper not used: this package has no bundled helper for win-x64',
    'bundled helper exited before its first counter reading (code 3); it is not tried again until the collector is restarted',
    'bundled helper sent no counter reading within 60 s and was ended; it is not tried again until the collector is restarted',
    'helper built on this machine started (pid 77)',
    'collector built as Native AOT in 40 s',
    'helper could not be built on this machine (the .NET SDK was not found); using the PowerShell collector',
    'PowerShell collector started (pid 88)',
    'bundled helper error: spawn UNKNOWN',
    'bundled helper: Unhandled exception',
    'collector start failed: boom'
  ];
  for (const line of cases) {
    const problems = checkLog(log('bundled helper started (pid 1)', line, STATUS), X64);
    assert.ok(problems.length >= 1, line);
    assert.ok(problems.some(p => p.includes(line)), `${line}\n${problems.join('\n')}`);
  }
});

test('macOS and Linux: polling, with nothing failed', () => {
  const poll = (p) => log(`collector: polling (${p}); mode normal, interval 2000 ms, process detail false`);
  assert.deepStrictEqual(checkLog(poll('linux'), { collector: 'poll', platform: 'linux' }), []);
  assert.deepStrictEqual(checkLog(poll('darwin'), { collector: 'poll', platform: 'darwin' }), []);
  assert.match(checkLog(poll('linux'), { collector: 'poll', platform: 'darwin' }).join('\n'), /Show Log does not say "collector: polling \(darwin\)"/);
  assert.match(checkLog(log('collector start failed: boom') + poll('linux'), { collector: 'poll', platform: 'linux' }).join('\n'), /collector start failed: boom/);
});

const host = (...entries) => entries.join('\n') + '\n';
const ts = '2026-01-01 00:00:00.000';

test('the extension host log: an error that names this extension fails, others do not', () => {
  const id = 'Nub04.gpu-monitor';
  assert.deepStrictEqual(checkHostLog(host(`${ts} [info] ExtensionService#_doActivateExtension Nub04.gpu-monitor, startup: false, activationEvent: 'onStartupFinished'`), id), []);
  // Another extension's error is not this one's.
  assert.deepStrictEqual(checkHostLog(host(`${ts} [error] Activating extension other.thing failed due to an error:`, 'Error: nope'), id), []);
  const failed = checkHostLog(host(`${ts} [error] Activating extension Nub04.gpu-monitor failed due to an error:`, 'Error: boom', `${ts} [info] later`), id);
  assert.equal(failed.length, 1);
  assert.match(failed[0], /Activating extension Nub04\.gpu-monitor failed/);
  // An error whose stack points into the installed extension, matched without case.
  const stack = checkHostLog(host(`${ts} [error] TypeError: x is undefined`, '    at y (c:\\ext\\nub04.gpu-monitor-0.4.0-win32-x64\\out\\extension.js:1:2)'), id);
  assert.equal(stack.length, 1);
  assert.match(stack[0], /TypeError/);
});

test('run.js: each runner tests its own package, and the installed helper folder must be as packaged', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { expectFor, packageFor, installedProblems } = require('./smoke/run');
  const own = `gpu-monitor-win32-${process.arch}-0.4.0.vsix`;
  // The package taken from a folder is the one this runner expects.
  const picked = packageFor('dist', 'gpu-monitor', '0.4.0');
  assert.equal(path.dirname(picked), 'dist');
  assert.equal(path.basename(picked), process.platform === 'win32' ? own : 'gpu-monitor-0.4.0.vsix');
  assert.ok(expectFor(picked).expect, JSON.stringify(expectFor(picked)));
  if (process.platform === 'win32') {
    assert.deepStrictEqual(expectFor(own).expect, { collector: 'bundled', rid: `win-${process.arch}` });
    assert.match(expectFor('gpu-monitor-0.4.0.vsix').error, /not the package for this runner/);
  }
  else {
    assert.deepStrictEqual(expectFor('gpu-monitor-0.4.0.vsix').expect, { collector: 'poll', platform: process.platform });
    assert.match(expectFor(own).error, /Windows package/);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-installed-'));
  try {
    assert.deepStrictEqual(installedProblems(dir, { collector: 'poll' }), []);
    fs.mkdirSync(path.join(dir, 'bin', 'win-x64'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'win-x64', 'gpumon.exe'), 'x');
    assert.match(installedProblems(dir, { collector: 'poll' }).join('\n'), /universal package has a bin folder/);
    assert.deepStrictEqual(installedProblems(dir, { collector: 'bundled', rid: 'win-x64' }), []);
    assert.match(installedProblems(dir, { collector: 'bundled', rid: 'win-arm64' }).join('\n'), /expected win-arm64 only/);
    fs.writeFileSync(path.join(dir, 'bin', 'win-x64', 'version.dll'), 'x');
    assert.match(installedProblems(dir, { collector: 'bundled', rid: 'win-x64' }).join('\n'), /gpumon\.exe, version\.dll, expected gpumon\.exe only/);
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
