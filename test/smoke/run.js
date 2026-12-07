#!/usr/bin/env node
'use strict';
// Smoke test of a packaged .vsix in real VS Code (CI: each runner with its package):
//
//   node test/smoke/run.js <package.vsix | folder>
//
// Given a folder (CI: the downloaded packages), it takes the package for this runner from
// it: gpu-monitor-win32-<arch>-<version>.vsix on Windows, the universal one elsewhere.
// Downloads VS Code (VSCODE_VERSION) into .vscode-test/, installs the package into a
// profile of its own there (extensions, user data, logs) and starts VS Code with
// suite.js as its test. On Windows the package must be the one for this CPU, and the
// bundled helper must start, give its second snapshot, the first that counts as
// working, and a snapshot with GPU counter data. On macOS and Linux the universal package must activate and poll. Prints the
// extension's log and what was seen, and adds a line to the job summary in CI. Linux
// needs a display: run it under xvfb-run.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { downloadAndUnzipVSCode, runVSCodeCommand, runTests } = require('@vscode/test-electron');

const ROOT = path.join(__dirname, '..', '..');
const LIMIT_MS = 5 * 60 * 1000;
// The VS Code the packages are tested in: the version the smoke test last passed with.
// Raise it on purpose, and check the result, rather than following each release.
const VSCODE_VERSION = '1.149.0';

/** What the test expects for this package on this runner, or why it cannot run here. */
function expectFor(file) {
  const kind = /^gpu-monitor-(win32-x64|win32-arm64)-\d/.exec(path.basename(file))?.[1] ?? 'universal';
  if (process.platform === 'win32') {
    return kind === `win32-${process.arch}` ? { kind, expect: { collector: 'bundled', rid: kind.replace('win32-', 'win-') } }
      : { error: `${path.basename(file)} is not the package for this runner (win32-${process.arch})` };
  }
  return kind === 'universal' ? { kind, expect: { collector: 'poll', platform: process.platform } }
    : { error: `${path.basename(file)} is a Windows package; ${process.platform} uses the universal one` };
}

/** The package in this folder for this runner. */
function packageFor(dir, name, version) {
  const kind = process.platform === 'win32' ? `win32-${process.arch}` : 'universal';
  return path.join(dir, kind === 'universal' ? `${name}-${version}.vsix` : `${name}-${kind}-${version}.vsix`);
}

/** Problems with the installed copy: its helper folder must be as packaged. */
function installedProblems(dir, expect) {
  const bin = path.join(dir, 'bin');
  const list = (d) => fs.existsSync(d) ? fs.readdirSync(d).sort() : null;
  if (!expect.rid) {
    return list(bin) ? [`the installed universal package has a bin folder: ${list(bin).join(', ')}`] : [];
  }
  const problems = [];
  if (JSON.stringify(list(bin)) !== JSON.stringify([expect.rid])) {
    problems.push(`installed bin holds ${list(bin)?.join(', ') ?? 'nothing'}, expected ${expect.rid} only`);
  }
  if (JSON.stringify(list(path.join(bin, expect.rid))) !== JSON.stringify(['gpumon.exe'])) {
    problems.push(`installed bin/${expect.rid} holds ${list(path.join(bin, expect.rid))?.join(', ') ?? 'nothing'}, expected gpumon.exe only`);
  }
  return problems;
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
      }
      else {
        out.push(path.relative(dir, p));
      }
    }
  };
  walk(dir);
  return out;
}

async function main(argv) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  let vsix = argv[0] && path.resolve(argv[0]);
  if (vsix && fs.existsSync(vsix) && fs.statSync(vsix).isDirectory()) {
    vsix = packageFor(vsix, pkg.name, pkg.version);
  }
  if (!vsix || argv.length !== 1 || !fs.existsSync(vsix)) {
    console.error(`usage: node test/smoke/run.js <package.vsix | folder>${vsix ? ` (${vsix} not found)` : ''}`);
    return 2;
  }
  console.log(`package: ${vsix}`);
  const id = `${pkg.publisher}.${pkg.name}`;
  const { kind, expect, error } = expectFor(vsix);
  if (error) {
    console.error(error);
    return 1;
  }
  // The package is checked against SHA256SUMS next to it, when there is one.
  const sums = path.join(path.dirname(vsix), 'SHA256SUMS');
  if (fs.existsSync(sums)) {
    const want = fs.readFileSync(sums, 'utf8').split(/\r?\n/).map(l => /^([0-9a-f]{64}) [ *](.+)$/.exec(l)).find(m => m?.[2] === path.basename(vsix))?.[1];
    const got = crypto.createHash('sha256').update(fs.readFileSync(vsix)).digest('hex');
    if (want !== got) {
      console.error(`${path.basename(vsix)}: SHA-256 ${got} does not match SHA256SUMS (${want ?? 'not listed'})`);
      return 1;
    }
    console.log(`${path.basename(vsix)}: SHA-256 matches SHA256SUMS`);
  }

  // The Linux `code` script asks before it runs inside WSL; this answers it.
  process.env.DONT_PROMPT_WSL_INSTALL = '1';
  const cache = path.join(ROOT, '.vscode-test');
  const profile = path.join(cache, 'smoke');
  fs.rmSync(profile, { recursive: true, force: true });
  const dirs = { extensionsDir: path.join(profile, 'extensions'), userDataDir: path.join(profile, 'user-data'), logsDir: path.join(profile, 'logs') };
  for (const d of Object.values(dirs)) {
    fs.mkdirSync(d, { recursive: true });
  }
  const profileArgs = [`--extensions-dir=${dirs.extensionsDir}`, `--user-data-dir=${dirs.userDataDir}`];
  const resultFile = path.join(profile, 'result.json');
  let installed;
  let failure;

  const report = () => {
    let r;
    try {
      r = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    }
    catch {
      r = undefined;
    }
    if (r) {
      console.log(`\nVS Code ${r.vscode} (${r.platform}-${r.arch}), extension ${r.version ?? '?'} from ${r.extensionPath ?? '?'}`);
      console.log(`snapshots published: ${r.snapshots ?? '?'}; with GPU counter data from the bundled helper: ${r.counterSnapshots ?? '?'}; sources seen: ${(r.sources ?? []).map(String).join(', ') || 'none'}`);
      console.log(`latest: ${JSON.stringify(r.latest ?? null)}`);
      console.log(`log file: ${r.logFile ?? 'not found'}\n--- GPU Monitor log ---\n${(r.log ?? '').trim()}\n--- end of log ---`);
      console.log(r.problems.length ? `PROBLEMS:\n${r.problems.join('\n')}` : 'no problems');
    }
    else {
      console.log(`no result from inside VS Code; files under ${profile}:\n${listFiles(profile).filter(f => !f.startsWith('extensions')).join('\n')}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const ok = !failure && r && !r.problems.length;
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`### Smoke test: ${path.basename(vsix)} on ${process.platform}-${process.arch}`, '',
        `- VS Code: ${r?.vscode ?? '?'}`, `- Installed as: ${installed ?? '?'}`, `- Snapshots published: ${r?.snapshots ?? '?'}`,
        `- With GPU counter data from the bundled helper: ${r?.counterSnapshots ?? '?'}`,
        `- Latest snapshot: ${r?.latest ? `${r.latest.collector} collector, source ${r.latest.source}, adapters: ${r.latest.adapters.join(', ') || 'none'}` : 'none'}`,
        `- Status line: ${(r?.log ?? '').split(/\r?\n/).filter(l => /\] collector: /.test(l)).pop()?.replace(/^\[[^\]]*\] /, '') ?? 'none'}`,
        `- Result: ${ok ? 'passed' : `failed: ${[failure, ...(r?.problems ?? [])].filter(Boolean).join('; ')}`}`, ''].join('\n') + '\n');
    }
  };

  const watchdog = setTimeout(() => {
    failure = `no result within ${LIMIT_MS / 60000} minutes`;
    console.error(failure);
    report();
    process.exit(1);
  }, LIMIT_MS);
  try {
    const exe = await downloadAndUnzipVSCode({ version: VSCODE_VERSION, cachePath: cache });
    const out = await runVSCodeCommand([...profileArgs, '--install-extension', vsix], { version: VSCODE_VERSION, cachePath: cache });
    console.log(out.stdout.trim());
    installed = fs.readdirSync(dirs.extensionsDir).find(n => n.toLowerCase().startsWith(`${id.toLowerCase()}-`));
    if (!installed) {
      throw new Error(`${id} is not in ${dirs.extensionsDir} after the install: ${fs.readdirSync(dirs.extensionsDir).join(', ')}`);
    }
    console.log(`installed as ${installed} (${kind} package)`);
    const bad = installedProblems(path.join(dirs.extensionsDir, installed), expect);
    if (bad.length) {
      throw new Error(bad.join('\n'));
    }
    await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: path.join(__dirname, 'host'),
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: [...profileArgs, `--logsPath=${dirs.logsDir}`],
      extensionTestsEnv: {
        GPU_MONITOR_SMOKE: JSON.stringify({
          id, version: pkg.version, expect, waitMs: 60000, resultFile,
          extensionsDir: dirs.extensionsDir, logsDirs: [dirs.logsDir, path.join(dirs.userDataDir, 'logs')]
        })
      }
    });
  }
  catch (e) {
    failure = e?.message ?? String(e);
    console.error(failure);
  }
  finally {
    clearTimeout(watchdog);
  }
  report();
  return failure ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { console.error(e); process.exitCode = 1; });
}

module.exports = { expectFor, packageFor, installedProblems };
