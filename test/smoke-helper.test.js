'use strict';
// scripts/smoke-helper.js, which CI runs on each Windows runner against the gpumon.exe it
// has just built. Here a small Node script stands in for the helper, so these tests run
// on every platform.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const smoke = require('../scripts/smoke-helper');

const made = [];
test.after(() => {
  for (const dir of made) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-smoke-'));
  made.push(dir);
  return dir;
}

// Behaves as the mode given first says; the rest of its arguments are what the helper
// would get. Snapshot lines carry those arguments, so a test can see them.
const STAND_IN = `'use strict';
const [mode, ...args] = process.argv.slice(2);
const snap = (source) => JSON.stringify({ ts: Date.now(), platform: 'windows', source, args, adapters: [{ id: 0, name: 'Basic Display Adapter' }], processes: [] });
const out = (line) => process.stdout.write(line + '\\n');
const onEnd = (code) => { process.stdin.on('end', () => process.exit(code)); process.stdin.resume(); };
switch (mode) {
  case 'good': out(snap('dxgi')); setTimeout(() => out(snap('dxgi')), 100); onEnd(0); break;
  case 'diag': out(JSON.stringify({ diag: { dxgi: [] } })); out('not json'); out(snap('dxgi')); setTimeout(() => out(snap('pdh')), 100); onEnd(0); break;
  case 'one': out(snap('dxgi')); onEnd(0); break;
  case 'garbage': out('hello'); out('{"no":"adapters"}'); onEnd(0); break;
  case 'code3': out(snap('dxgi')); out(snap('pdh')); onEnd(3); break;
  case 'stays': out(snap('dxgi')); out(snap('pdh')); setInterval(() => { }, 1000); process.stdin.resume(); break;
  case 'quits': out(snap('dxgi')); process.exit(0); break;
  case 'stderr': process.stderr.write('a warning\\n'); out(snap('dxgi')); out(snap('dxgi')); onEnd(0); break;
}
`;

let standIn;
function helper(mode, opts) {
  if (!standIn) {
    standIn = path.join(tmp(), 'stand-in.js');
    fs.writeFileSync(standIn, STAND_IN);
  }
  return smoke.runHelper(process.execPath, [standIn, mode, ...smoke.HELPER_ARGS], opts);
}

test('the helper is started as the extension starts it', () => {
  assert.deepStrictEqual(smoke.HELPER_ARGS, ['--interval', '1000', '--rows', '5', '--processes']);
});

test('a helper that sends two snapshots and exits with 0 once its stdin closes passes', async () => {
  const r = await helper('good');
  assert.deepStrictEqual(r.problems, []);
  assert.equal(r.snapshots.length, 2);
  assert.deepStrictEqual(r.snapshots[0].args, smoke.HELPER_ARGS);
  assert.deepStrictEqual(r.snapshots[0].adapters, ['Basic Display Adapter']);
  assert.deepStrictEqual(r.snapshots.map(s => s.source), ['dxgi', 'dxgi']);
  assert.equal(r.exitCode, 0);
  assert.ok(r.exitAfterMs < 2000, `${r.exitAfterMs} ms`);
});

test('lines that are not snapshots are counted, not taken for one', async () => {
  const r = await helper('diag');
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.snapshots.map(s => s.source), ['dxgi', 'pdh']);
  assert.equal(r.otherLines, 2);
});

test('only one snapshot in the time allowed fails: the extension needs a second one', async () => {
  const r = await helper('one', { snapshotMs: 3000 });
  assert.equal(r.snapshots.length, 1);
  assert.match(r.problems.join('\n'), /1 snapshot within 3 s, 2 needed/);
  // Its stdin is closed anyway, and it exits as it should.
  assert.equal(r.exitCode, 0);
});

test('no snapshot at all fails', async () => {
  const r = await helper('garbage', { snapshotMs: 3000 });
  assert.equal(r.snapshots.length, 0);
  assert.match(r.problems.join('\n'), /0 snapshots within 3 s/);
  assert.equal(r.otherLines, 2);
});

test('an exit code other than 0 fails', async () => {
  const r = await helper('code3');
  assert.match(r.problems.join('\n'), /exited with code 3/);
});

test('a helper still running after its stdin closed fails and is ended', async () => {
  const r = await helper('stays', { exitMs: 500 });
  assert.match(r.problems.join('\n'), /still running 0\.5 s after its stdin was closed/);
  assert.equal(r.exitCode, null);
});

test('a helper that exits before its stdin is closed fails', async () => {
  const r = await helper('quits');
  assert.match(r.problems.join('\n'), /exited before its stdin was closed/);
});

test('a program that cannot be started fails', async () => {
  const r = await smoke.runHelper(path.join(tmp(), 'missing.exe'), []);
  assert.match(r.problems.join('\n'), /could not be started/);
});

test('error output is kept for the report but is not a failure', async () => {
  const r = await helper('stderr');
  assert.deepStrictEqual(r.problems, []);
  assert.match(r.stderr, /a warning/);
});

test('the output folder must hold gpumon.exe and nothing else', () => {
  const only = tmp();
  fs.writeFileSync(path.join(only, 'gpumon.exe'), 'x');
  assert.equal(smoke.folderProblem(only), null);
  const extra = tmp();
  fs.writeFileSync(path.join(extra, 'gpumon.exe'), 'x');
  fs.writeFileSync(path.join(extra, 'gpumon.pdb'), 'x');
  assert.match(smoke.folderProblem(extra), /gpumon\.pdb/);
  assert.match(smoke.folderProblem(tmp()), /holds nothing/);
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'gpumon.exe'));
  assert.match(smoke.folderProblem(dir), /not a plain file/);
  assert.match(smoke.folderProblem(path.join(tmp(), 'none')), /cannot be read/);
});

/** The start of a PE file for this machine type. */
function pe(machine) {
  const b = Buffer.alloc(0x100);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(machine, 0x84);
  return b;
}

test('the CPU a program is built for is read from its PE header', () => {
  assert.equal(smoke.peMachine(pe(0x8664)), 'x64');
  assert.equal(smoke.peMachine(pe(0xaa64)), 'arm64');
  assert.equal(smoke.peMachine(pe(0x014c)), 'x86');
  assert.equal(smoke.peMachine(pe(0x1234)), '0x1234');
  assert.equal(smoke.peMachine(Buffer.from('#!/bin/sh\n')), null);
  assert.equal(smoke.peMachine(Buffer.from('MZ')), null);
});

test('main: checks the folder and the CPU before starting anything, and reports to the job summary', async () => {
  const dir = tmp();
  const exe = pe(0x8664);
  fs.writeFileSync(path.join(dir, 'gpumon.exe'), exe);
  const summary = path.join(tmp(), 'summary.md');
  const lines = [];
  const started = [];
  const run = async (cmd, args) => {
    started.push([cmd, args]);
    return { problems: [], snapshots: [{ ms: 200, source: 'dxgi', adapters: [] }, { ms: 1300, source: 'dxgi', adapters: [] }], otherLines: 0, exitCode: 0, exitAfterMs: 20, stderr: '' };
  };
  const env = { GITHUB_STEP_SUMMARY: summary };
  // Built for x64 but meant for Arm: refused, nothing started.
  assert.equal(await smoke.main([dir, 'win-arm64'], { run, env, print: l => lines.push(l) }), 1);
  assert.equal(started.length, 0);
  assert.match(lines.join('\n'), /built for x64, not arm64/);
  // Right CPU: started with the extension's arguments, and passes.
  assert.equal(await smoke.main([dir, 'win-x64'], { run, env, print: l => lines.push(l) }), 0);
  assert.deepStrictEqual(started, [[path.join(dir, 'gpumon.exe'), smoke.HELPER_ARGS]]);
  const text = fs.readFileSync(summary, 'utf8');
  assert.ok(text.includes(crypto.createHash('sha256').update(exe).digest('hex')), text);
  assert.match(text, /win-x64/);
  // A stray file in the folder fails before the start.
  fs.writeFileSync(path.join(dir, 'gpumon.pdb'), 'x');
  assert.equal(await smoke.main([dir, 'win-x64'], { run, env, print: l => lines.push(l) }), 1);
  assert.equal(started.length, 1);
  assert.equal(await smoke.main([], { run, env, print: l => lines.push(l) }), 2);
});
