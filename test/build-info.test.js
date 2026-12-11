'use strict';
// scripts/build-info.js, which CI runs on each Windows runner after it has built gpumon.exe,
// to record what the build used. Here a made-up build folder stands in for the runner's,
// and the programs it runs (dotnet, link.exe) are answered by the test.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const info = require('../scripts/build-info');

const made = [];
test.after(() => {
  for (const dir of made) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-buildinfo-'));
  made.push(dir);
  return dir;
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sha512 = (b) => crypto.createHash('sha512').update(b).digest('base64');

const LINKER = 'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\VC\\Tools\\MSVC\\14.44.35207\\bin\\HostX64\\x64\\link.exe';
// As MSBuild writes the linker's command line to a detailed log.
const LOG = [
  'Target "LinkNative" in file "C:\\nuget\\microsoft.dotnet.ilcompiler\\11.0.0\\build\\Microsoft.NETCore.Native.targets":',
  '  Task "Exec"',
  `    "${LINKER}" @"obj\\Release\\net11.0\\win-x64\\native\\link.rsp"`,
  '  Done executing task "Exec".'
].join('\r\n');

/** A package in a NuGet packages folder, as a restore leaves it. */
function nupkg(dir, id, version, { content = `${id} ${version}`, recorded } = {}) {
  const folder = path.join(dir, id, version);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${id}.${version}.nupkg`), content);
  fs.writeFileSync(path.join(folder, `${id}.${version}.nupkg.sha512`), recorded ?? sha512(content));
}

const rec = (work) => path.join(path.dirname(work), 'record');
const at = (work) => ({ work, record: rec(work) });

/**
 * A build folder as the helper job leaves it. The build log and the packages folder are in
 * a folder beside it (rec), outside the project folder, where the SDK's default item globs
 * would reach them.
 */
function build({ log = LOG, packages = true } = {}) {
  const root = tmp();
  const work = path.join(root, 'build');
  fs.mkdirSync(path.join(work, 'out'), { recursive: true });
  fs.mkdirSync(rec(work));
  fs.writeFileSync(path.join(work, 'out', 'gpumon.exe'), 'MZ helper');
  fs.writeFileSync(path.join(work, 'gpumon.cs'), 'class P {}');
  fs.writeFileSync(path.join(work, 'gpumon.csproj'), '<Project />');
  fs.writeFileSync(path.join(work, 'global.json'), '{ "sdk": { "version": "11.0.100", "rollForward": "disable" } }\r\n');
  fs.writeFileSync(path.join(work, 'NuGet.config'), '<configuration><packageSources><clear />\n<add key="nuget.org" value="https://api.nuget.org/v3/index.json" protocolVersion="3" />\n</packageSources></configuration>');
  if (log !== null) {
    fs.writeFileSync(path.join(rec(work), 'build.log'), log);
  }
  if (packages) {
    nupkg(path.join(rec(work), 'packages'), 'runtime.win-x64.microsoft.dotnet.ilcompiler', '11.0.0');
    nupkg(path.join(rec(work), 'packages'), 'microsoft.dotnet.ilcompiler', '11.0.0');
  }
  return work;
}

const ENV = {
  GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567', GITHUB_REF: 'refs/heads/build/0.4.0', GITHUB_EVENT_NAME: 'push',
  GITHUB_RUN_ID: '123456', GITHUB_RUN_ATTEMPT: '1', ImageOS: 'win25', ImageVersion: '20261130.1', RUNNER_OS: 'Windows', RUNNER_ARCH: 'X64',
  BUILDINFO_RUNS_ON: 'windows-latest'
};

/** Answers dotnet and the linker as the runner would, and keeps what was run. */
function runner({ dotnet = '11.0.100\r\n', banner = 'Microsoft (R) Incremental Linker Version 14.44.35217.0\r\nCopyright (C) Microsoft Corporation.  All rights reserved.\r\n', fileVersion = '' } = {}) {
  const calls = [];
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, cwd: opts.cwd, ...(opts.env?.BUILDINFO_LINKER ? { linkerEnv: opts.env.BUILDINFO_LINKER } : {}) });
    if (cmd === 'dotnet') {
      return dotnet === null ? { status: 1, stdout: '', stderr: 'not found' } : { status: 0, stdout: dotnet, stderr: '' };
    }
    if (cmd === 'pwsh') {
      return { status: fileVersion ? 0 : 1, stdout: fileVersion, stderr: '' };
    }
    return { status: 1100, stdout: banner, stderr: '' };
  };
  return { run, calls };
}

const lines = (text) => text.split('\n');

test('the linker is the one on the command line MSBuild logged for the link step', () => {
  assert.equal(info.linkerFromLog(LOG), LINKER);
  const arm = LOG.replace('HostX64\\x64', 'HostARM64\\arm64');
  assert.equal(info.linkerFromLog(arm), LINKER.replace('HostX64\\x64', 'HostARM64\\arm64'));
  // The compiler, or a bare "link" from PATH, is not a linker path.
  assert.equal(info.linkerFromLog(LOG.replace('link.exe"', 'cl.exe"')), undefined);
  assert.equal(info.linkerFromLog('    "link" @"obj\\link.rsp"'), undefined);
  assert.equal(info.linkerFromLog(''), undefined);
});

test('the linker lookup the build caches names the tools folder and Visual Studio', () => {
  const cache = [
    'VSInstallationPath=C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise',
    'VSInstallationVersion=17.14.36717.8',
    `_FindVCVarsallOutput=${path.win32.dirname(LINKER)}\\#C:\\lib1;C:\\lib2`
  ].join('\r\n');
  assert.deepStrictEqual(info.linkerFromCache(cache), {
    linker: LINKER, vsVersion: '17.14.36717.8', vsPath: 'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise'
  });
  // MSBuild writes the file as UTF-8 with a byte order mark, before the first line.
  assert.deepStrictEqual(info.linkerFromCache('\ufeff' + cache), info.linkerFromCache(cache));
  assert.equal(info.linkerFromCache('VSInstallationVersion=17.14.36717.8'), undefined);
});

test('every package in the packages folder is listed with its .nupkg.sha512, checked against the .nupkg', () => {
  const dir = tmp();
  nupkg(dir, 'microsoft.net.illink.tasks', '11.0.0');
  nupkg(dir, 'microsoft.dotnet.ilcompiler', '11.0.0');
  const good = info.nugetPackages(dir);
  assert.deepStrictEqual(good.problems, []);
  assert.deepStrictEqual(good.packages.map(p => `${p.id} ${p.version} ${p.sha512}`), [
    `microsoft.dotnet.ilcompiler 11.0.0 ${sha512('microsoft.dotnet.ilcompiler 11.0.0')}`,
    `microsoft.net.illink.tasks 11.0.0 ${sha512('microsoft.net.illink.tasks 11.0.0')}`
  ]);
  // A .nupkg that does not match its recorded SHA-512 is a problem.
  nupkg(dir, 'changed.package', '1.0.0', { recorded: sha512('something else') });
  assert.match(info.nugetPackages(dir).problems.join('\n'), /changed\.package 1\.0\.0: the \.nupkg does not match its \.nupkg\.sha512/);
  // No packages at all is a problem: a Native AOT build restores the ILCompiler.
  assert.match(info.nugetPackages(path.join(dir, 'none')).problems.join('\n'), /no NuGet packages/);
});

test('BUILDINFO names the source, the runner, the SDK, the linker and every package, and the helper', () => {
  const work = build();
  const { run, calls } = runner();
  const r = info.buildInfo({ work, record: rec(work), rid: 'win-x64', env: ENV, run, osInfo: 'Test OS 1.0' });
  assert.deepStrictEqual(r.problems, []);
  const l = lines(r.text);
  for (const want of [
    'BUILDINFO: gpumon.exe for win-x64',
    `commit: ${ENV.GITHUB_SHA}`,
    'ref: refs/heads/build/0.4.0',
    'event: push',
    'run: 123456, attempt 1',
    'runner image: win25 20261130.1',
    'runner: Windows X64, Test OS 1.0',
    'runs-on: windows-latest',
    `gpumon.exe sha256: ${sha256('MZ helper')}`,
    `gpumon.exe size: ${'MZ helper'.length} bytes`,
    `gpumon.cs sha256: ${sha256('class P {}')}`,
    `gpumon.csproj sha256: ${sha256('<Project />')}`,
    'global.json: { "sdk": { "version": "11.0.100", "rollForward": "disable" } }',
    'NuGet sources: nuget.org https://api.nuget.org/v3/index.json',
    'dotnet --version: 11.0.100',
    `linker: ${LINKER}`,
    "linker found in: build.log, on the link step's command line",
    'linker version: 14.44.35217.0',
    `  microsoft.dotnet.ilcompiler 11.0.0 ${sha512('microsoft.dotnet.ilcompiler 11.0.0')}`,
    `  runtime.win-x64.microsoft.dotnet.ilcompiler 11.0.0 ${sha512('runtime.win-x64.microsoft.dotnet.ilcompiler 11.0.0')}`
  ]) {
    assert.ok(l.includes(want), `missing line: ${want}\n${r.text}`);
  }
  assert.ok(r.text.endsWith('\n') && !r.text.includes('\r'), 'plain lines with LF endings');
  // dotnet ran in the build folder, so that its global.json pins the SDK.
  assert.deepStrictEqual(calls.find(c => c.cmd === 'dotnet'), { cmd: 'dotnet', args: ['--version'], cwd: work });
  assert.ok(calls.some(c => c.cmd === LINKER), 'the linker itself is run for its version');
});

test('on a pull request BUILDINFO also names the head commit, since GITHUB_SHA is the test merge', () => {
  const head = 'fedcba9876543210fedcba9876543210fedcba98';
  const pr = { ...ENV, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/7/merge', BUILDINFO_HEAD_SHA: head };
  const r = info.buildInfo({ ...at(build()), rid: 'win-x64', env: pr, run: runner().run, osInfo: 'Test OS 1.0' });
  assert.deepStrictEqual(r.problems, []);
  const l = lines(r.text);
  assert.deepStrictEqual(l.slice(1, 4), [`commit: ${ENV.GITHUB_SHA}`, `head commit: ${head}`, 'ref: refs/pull/7/merge'], r.text);
  // CI passes the head commit on every event; it is empty outside a pull request.
  for (const env of [ENV, { ...ENV, BUILDINFO_HEAD_SHA: '' }]) {
    const p = info.buildInfo({ ...at(build()), rid: 'win-x64', env, run: runner().run, osInfo: 'Test OS 1.0' });
    assert.deepStrictEqual(p.problems, []);
    assert.ok(!p.text.includes('head commit'), p.text);
  }
  const none = info.buildInfo({ ...at(build()), rid: 'win-x64', env: { ...pr, BUILDINFO_HEAD_SHA: '' }, run: runner().run, osInfo: 'Test OS 1.0' });
  assert.match(none.problems.join('\n'), /the pull request's head commit is not set/, none.text);
  assert.ok(lines(none.text).includes('head commit: (not set)'), none.text);
});

test('BUILDINFO takes the linker from the cached lookup when the log has no link line, and names Visual Studio', () => {
  const work = build({ log: 'nothing about linking' });
  const native = path.join(work, 'obj', 'Release', 'net11.0', 'win-x64', 'native');
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, 'findvcvarsall.x64.txt'),
    `VSInstallationPath=C:\\VS\r\nVSInstallationVersion=17.14.36717.8\r\n_FindVCVarsallOutput=${path.win32.dirname(LINKER)}\\#C:\\lib\r\n`);
  const r = info.buildInfo({ work, record: rec(work), rid: 'win-x64', env: ENV, run: runner().run, osInfo: 'Test OS 1.0' });
  assert.deepStrictEqual(r.problems, []);
  assert.ok(lines(r.text).includes(`linker: ${LINKER}`), r.text);
  assert.ok(lines(r.text).includes('linker found in: the linker lookup cached under obj/'), r.text);
  assert.ok(lines(r.text).includes('Visual Studio: 17.14.36717.8 at C:\\VS'), r.text);
});

test('what BUILDINFO cannot name is a problem, so the job fails rather than ship an unlabelled helper', () => {
  const check = (opts, env, rx, runOpts) => {
    const r = info.buildInfo({ ...at(build(opts)), rid: 'win-arm64', env, run: runner(runOpts).run, osInfo: 'Test OS 1.0' });
    assert.match(r.problems.join('\n'), rx, r.text);
  };
  check({}, { ...ENV, GITHUB_SHA: undefined }, /GITHUB_SHA is not set/);
  check({ log: 'no linker here' }, ENV, /no linker in build\.log or in the build's linker lookup/);
  check({ log: null }, ENV, /no linker in build\.log or in the build's linker lookup/);
  check({ packages: false }, ENV, /no NuGet packages/);
  check({}, ENV, /dotnet --version failed/, { dotnet: null });
  check({}, ENV, /the linker's version could not be read from its banner or its file/, { banner: 'nothing' });
  // A linker that prints no banner: its file version, read by PowerShell, is used.
  const quiet = runner({ banner: '', fileVersion: '14.44.35217.0\r\n' });
  const q = info.buildInfo({ ...at(build()), rid: 'win-x64', env: ENV, run: quiet.run, osInfo: 'Test OS 1.0' });
  assert.deepStrictEqual(q.problems, []);
  assert.ok(lines(q.text).includes('linker version: 14.44.35217.0 (file version)'), q.text);
  assert.equal(quiet.calls.find(c => c.cmd === 'pwsh').linkerEnv, LINKER, 'the path goes to PowerShell in the environment, not in the command');
  // A runner image that does not say what it is: noted, not a problem.
  const r = info.buildInfo({ ...at(build()), rid: 'win-arm64', env: { ...ENV, ImageOS: undefined, ImageVersion: undefined }, run: runner().run, osInfo: 'Test OS 1.0' });
  assert.deepStrictEqual(r.problems, []);
  assert.ok(lines(r.text).includes('runner image: (not set) (not set)'), r.text);
  assert.ok(lines(r.text).includes('runs-on: windows-latest'), 'the runner label still says which image it was');
});

test('main writes BUILDINFO-<rid>.txt in the build folder and adds it to the job summary', () => {
  const work = build();
  const summary = path.join(tmp(), 'summary.md');
  const out = [];
  const code = info.main([work, 'win-x64', rec(work)], { env: { ...ENV, GITHUB_STEP_SUMMARY: summary }, run: runner().run, print: (s) => out.push(s), osInfo: 'Test OS 1.0' });
  assert.equal(code, 0, out.join('\n'));
  const text = fs.readFileSync(path.join(work, 'BUILDINFO-win-x64.txt'), 'utf8');
  assert.match(text, /^BUILDINFO: gpumon\.exe for win-x64\n/);
  assert.ok(out.join('\n').includes(text.trim()));
  assert.equal(fs.readFileSync(summary, 'utf8'), `### BUILDINFO-win-x64.txt\n\n\`\`\`\n${text}\`\`\`\n`);
  // Problems: the file is still written, with them at the end, and the exit code is 1.
  const bare = build({ log: 'none' });
  assert.equal(info.main([bare, 'win-x64', rec(bare)], { env: ENV, run: runner().run, print: () => { }, osInfo: 'Test OS 1.0' }), 1);
  assert.match(fs.readFileSync(path.join(bare, 'BUILDINFO-win-x64.txt'), 'utf8'), /PROBLEMS:\n.*no linker/);
  // Usage.
  assert.equal(info.main([work], { env: ENV, run: runner().run, print: () => { } }), 2);
  assert.equal(info.main([work, 'win-x64'], { env: ENV, run: runner().run, print: () => { } }), 2, 'the folder with the log and packages is required');
  assert.equal(info.main([work, 'win-x86'], { env: ENV, run: runner().run, print: () => { } }), 2);
});
