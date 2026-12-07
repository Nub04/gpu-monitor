'use strict';
// scripts/write-helper-hashes.js, which a release build runs before compiling, to pin the
// SHA-256 of each bundled helper (bin/<rid>/gpumon.exe) into src/helperHashes.ts.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OUT } = require('./support/load');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'write-helper-hashes.js');
const COMMITTED = path.join(__dirname, '..', 'src', 'helperHashes.ts');
const TSC = path.join(__dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const made = [];
test.after(() => {
  for (const dir of made) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A temporary folder holding these files (relative path -> content). */
function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-hashes-'));
  made.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/**
 * Run the script on a folder, writing the table next to it. `args` replaces the
 * argument list; DIR and OUT in it stand for the folder and the output file.
 */
function run(dir, args = ['DIR', 'OUT']) {
  const out = path.join(dir, 'helperHashes.ts');
  const argv = args.map(a => a === 'DIR' ? dir : a === 'OUT' ? out : a);
  const r = cp.spawnSync(process.execPath, [SCRIPT, ...argv], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, text: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null };
}

const entries = (text) => Object.fromEntries(Array.from(text.matchAll(/'(win-[a-z0-9]+)': '([0-9a-f]{64})'/g), m => [m[1], m[2]]));

/** Type-check one file on its own, as tsc would compile it into the extension. */
function typeCheck(file) {
  const r = cp.spawnSync(process.execPath, [TSC, '--ignoreConfig', '--noEmit', '--strict', '--target', 'ES2022', '--module', 'commonjs', '--lib', 'ES2022', file],
    { encoding: 'utf8', cwd: path.dirname(file) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
}

test('the committed table is empty, and is what the script writes for a folder without helpers', () => {
  // A Windows checkout may have turned the line ends into CRLF; the script writes LF.
  const text = fs.readFileSync(COMMITTED, 'utf8').replace(/\r\n/g, '\n');
  assert.match(text, /^export const HELPER_SHA256: Readonly<Record<string, string>> = \{\};$/m);
  assert.deepStrictEqual(require(path.join(OUT, 'helperHashes.js')).HELPER_SHA256, {});
  const r = run(tree({}));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.text, text);
});

test('pins the SHA-256 of each bundled helper by rid, as valid TypeScript', () => {
  const dir = tree({ 'bin/win-x64/gpumon.exe': 'x64 helper', 'bin/win-arm64/gpumon.exe': 'arm64 helper' });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepStrictEqual(entries(r.text), { 'win-arm64': sha('arm64 helper'), 'win-x64': sha('x64 helper') });
  assert.match(r.text, /^export const HELPER_SHA256: Readonly<Record<string, string>> = \{$/m);
  // The hashes are printed too, for the build log.
  assert.match(r.stdout, new RegExp(`win-x64 ${sha('x64 helper')}`));
  typeCheck(r.out);
});

test('one helper is enough', () => {
  const r = run(tree({ 'bin/win-arm64/gpumon.exe': 'arm64 helper' }));
  assert.equal(r.status, 0, r.stderr);
  assert.deepStrictEqual(entries(r.text), { 'win-arm64': sha('arm64 helper') });
});

test('refuses a helper folder that holds anything else, and anything in bin that is not a known rid', () => {
  const cases = [
    { 'bin/win-x64/gpumon.exe': 'x', 'bin/win-x64/version.dll': 'y' },
    { 'bin/win-x64/gpumon.exe': 'x', 'bin/win-x64/sub/a.txt': 'y' },
    { 'bin/win-x64/other.exe': 'x' },
    { 'bin/win-x64/.keep': '' },
    { 'bin/linux-x64/gpumon.exe': 'x' },
    { 'bin/gpumon.exe': 'x' }
  ];
  for (const files of cases) {
    const r = run(tree(files));
    assert.equal(r.status, 1, `${JSON.stringify(files)}: ${r.stdout}`);
    assert.equal(r.text, null, 'nothing is written');
    assert.ok(r.stderr.trim(), 'says why');
  }
});

test('says how to use it when the folder is missing', () => {
  const r = cp.spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/i);
});

test('--require: a release fails, and writes nothing, when a helper it needs is missing', () => {
  const both = { 'bin/win-x64/gpumon.exe': 'x64 helper', 'bin/win-arm64/gpumon.exe': 'arm64 helper' };
  // Before or after the folder and output file.
  for (const args of [['--require', 'win-x64,win-arm64', 'DIR', 'OUT'], ['DIR', 'OUT', '--require', 'win-x64,win-arm64'], ['DIR', 'OUT', '--require=win-x64,win-arm64']]) {
    const r = run(tree(both), args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.deepStrictEqual(entries(r.text), { 'win-arm64': sha('arm64 helper'), 'win-x64': sha('x64 helper') });
  }
  const one = run(tree({ 'bin/win-x64/gpumon.exe': 'x64 helper' }), ['DIR', 'OUT', '--require', 'win-x64,win-arm64']);
  assert.equal(one.status, 1, one.stdout);
  assert.equal(one.text, null, 'nothing is written');
  assert.match(one.stderr, /win-arm64/);
  // The wrong folder: no bin at all.
  const none = run(tree({}), ['DIR', 'OUT', '--require', 'win-x64']);
  assert.equal(none.status, 1, none.stdout);
  assert.equal(none.text, null, 'nothing is written');
  assert.match(none.stderr, /win-x64/);
  // A package for one CPU needs only its own helper.
  const x64 = run(tree({ 'bin/win-x64/gpumon.exe': 'x64 helper' }), ['DIR', 'OUT', '--require', 'win-x64']);
  assert.equal(x64.status, 0, x64.stderr);
  assert.deepStrictEqual(entries(x64.text), { 'win-x64': sha('x64 helper') });
});

test('--require must name known rids', () => {
  for (const value of ['', 'win-x86', 'win-x64,', 'linux-x64']) {
    const r = run(tree({ 'bin/win-x64/gpumon.exe': 'x64 helper' }), ['DIR', 'OUT', '--require', value]);
    assert.equal(r.status, 2, `${JSON.stringify(value)}: ${r.stdout}`);
    assert.equal(r.text, null, 'nothing is written');
    assert.match(r.stderr, /usage|--require/i);
  }
  const bare = run(tree({ 'bin/win-x64/gpumon.exe': 'x64 helper' }), ['DIR', 'OUT', '--require']);
  assert.equal(bare.status, 2);
  assert.equal(bare.text, null);
});

test('--require given twice is refused, so one cannot replace the other', () => {
  // With only the x64 helper present, a second --require would otherwise drop win-arm64
  // from the list and let the release through.
  for (const args of [['--require', 'win-arm64', '--require', 'win-x64', 'DIR', 'OUT'], ['--require=win-arm64', 'DIR', 'OUT', '--require=win-x64'],
    ['--require', 'win-x64', '--require', 'win-x64', 'DIR', 'OUT']]) {
    const r = run(tree({ 'bin/win-x64/gpumon.exe': 'x64 helper' }), args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.text, null, 'nothing is written');
    assert.match(r.stderr, /^usage:/);
  }
});
