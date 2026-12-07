#!/usr/bin/env node
'use strict';
// Records what a helper build used (CI, Windows x64 and Arm, after dotnet publish):
//
//   node scripts/build-info.js <build-folder> <rid> <record-folder>
//
// The record folder is beside the build folder, outside the project, where the SDK's
// default item globs cannot reach it. It holds build.log, the publish's detailed MSBuild
// log, and packages/, the build's NUGET_PACKAGES, empty before the build.
// It writes BUILDINFO-<rid>.txt in the build folder:
//   - the commit, ref, event and run (from GitHub Actions), and on a pull request the
//     head commit of its branch (BUILDINFO_HEAD_SHA), since GITHUB_SHA is the test merge
//   - the runner image and OS, and the runs-on label (BUILDINFO_RUNS_ON)
//   - the SHA-256 of gpumon.exe and of the two source files
//   - global.json and the NuGet sources
//   - `dotnet --version`, run in the build folder so that its global.json applies
//   - the linker: the link.exe on the command line in build.log, or else the one in the
//     linker lookup the Native AOT targets cache
//     under obj/, with its version from its banner, or else its file version
//   - every NuGet package in packages/, with its version and the SHA-512 from its
//     .nupkg.sha512, which is checked against the .nupkg
// It also prints it and adds it to the job summary when GITHUB_STEP_SUMMARY is set.
// Anything it cannot name is listed as a problem, and the exit code is 1.
// Plain Node, no dependencies.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RIDS = ['win-x64', 'win-arm64'];

const hash = (alg, enc, b) => crypto.createHash(alg).update(b).digest(enc);

function defaultRun(cmd, args, opts = {}) {
  const r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, ...opts });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

/** The linker on the link step's command line in an MSBuild log: "<dir>\link.exe" @"...". */
function linkerFromLog(text) {
  const m = /"([A-Za-z]:\\[^"\r\n]*\\link\.exe)"\s+@/i.exec(String(text));
  return m?.[1];
}

/**
 * The linker lookup the Native AOT targets cache in obj/.../native/findvcvarsall.<arch>.txt:
 * the Visual Studio found, and the tools folder (before the #) that link.exe is taken from.
 */
function linkerFromCache(text) {
  // MSBuild writes it as UTF-8 with a byte order mark.
  const body = String(text).replace(/^\ufeff/, '');
  const value = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(body)?.[1]?.trim();
  const tools = value('_FindVCVarsallOutput')?.split('#')[0];
  if (!tools) {
    return undefined;
  }
  return { linker: `${tools.replace(/\\?$/, '\\')}link.exe`, vsVersion: value('VSInstallationVersion'), vsPath: value('VSInstallationPath') };
}

function findFiles(dir, re, found = []) {
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      findFiles(p, re, found);
    }
    else if (re.test(e.name)) {
      found.push(p);
    }
  }
  return found.sort();
}

/** Every package in a NuGet packages folder (<id>/<version>/<id>.<version>.nupkg.sha512). */
function nugetPackages(dir) {
  const packages = [];
  const problems = [];
  const list = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() : [];
  for (const id of list(dir)) {
    for (const version of list(path.join(dir, id))) {
      const folder = path.join(dir, id, version);
      const file = path.join(folder, `${id}.${version}.nupkg.sha512`);
      if (!fs.existsSync(file)) {
        problems.push(`${id} ${version}: no .nupkg.sha512`);
        continue;
      }
      const sha512 = fs.readFileSync(file, 'utf8').trim();
      const nupkg = path.join(folder, `${id}.${version}.nupkg`);
      const checked = fs.existsSync(nupkg) ? hash('sha512', 'base64', fs.readFileSync(nupkg)) === sha512 : null;
      if (checked === false) {
        problems.push(`${id} ${version}: the .nupkg does not match its .nupkg.sha512`);
      }
      packages.push({ id, version, sha512, checked });
    }
  }
  if (!packages.length) {
    problems.push(`no NuGet packages in ${dir}; a Native AOT build restores the ILCompiler packages there`);
  }
  return { packages, problems };
}

function buildInfo({ work, rid, record = work, env = process.env, run = defaultRun, osInfo = `${os.version()} ${os.release()}` }) {
  const problems = [];
  const set = (v) => v === undefined || v === '' ? '(not set)' : String(v).replace(/[\r\n]+/g, ' ');
  const file = (name) => path.join(work, name);
  const sha = (name) => fs.existsSync(file(name)) ? hash('sha256', 'hex', fs.readFileSync(file(name))) : '(missing)';
  if (!env.GITHUB_SHA) {
    problems.push('GITHUB_SHA is not set; BUILDINFO is written by CI');
  }
  // On a pull request GITHUB_SHA is the merge GitHub makes for the test, not a commit on
  // the branch, so the branch's own commit is recorded too.
  const pr = /^pull_request/.test(env.GITHUB_EVENT_NAME ?? '');
  if (pr && !env.BUILDINFO_HEAD_SHA) {
    problems.push("the pull request's head commit is not set (BUILDINFO_HEAD_SHA)");
  }
  const lines = [
    `BUILDINFO: gpumon.exe for ${rid}`,
    `commit: ${set(env.GITHUB_SHA)}`,
    ...pr ? [`head commit: ${set(env.BUILDINFO_HEAD_SHA)}`] : [],
    `ref: ${set(env.GITHUB_REF)}`,
    `event: ${set(env.GITHUB_EVENT_NAME)}`,
    `run: ${set(env.GITHUB_RUN_ID)}, attempt ${set(env.GITHUB_RUN_ATTEMPT)}`,
    `runner image: ${set(env.ImageOS)} ${set(env.ImageVersion)}`,
    `runner: ${set(env.RUNNER_OS)} ${set(env.RUNNER_ARCH)}, ${osInfo}`,
    `runs-on: ${set(env.BUILDINFO_RUNS_ON)}`
  ];
  const exe = path.join('out', 'gpumon.exe');
  if (fs.existsSync(file(exe))) {
    lines.push(`gpumon.exe sha256: ${sha(exe)}`, `gpumon.exe size: ${fs.statSync(file(exe)).size} bytes`);
  }
  else {
    problems.push(`${exe} is missing`);
  }
  lines.push(`gpumon.cs sha256: ${sha('gpumon.cs')}`, `gpumon.csproj sha256: ${sha('gpumon.csproj')}`);
  const read = (name) => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '';
  lines.push(`global.json: ${read('global.json').replace(/\s*[\r\n]+\s*/g, ' ').trim() || '(missing)'}`);
  const sources = [...read('NuGet.config').matchAll(/<add\s+key="([^"]*)"\s+value="([^"]*)"/g)].map(m => `${m[1]} ${m[2]}`);
  lines.push(`NuGet sources: ${sources.join('; ') || '(none listed)'}`);

  const dotnet = run('dotnet', ['--version'], { cwd: work });
  const sdk = dotnet.status === 0 ? dotnet.stdout.trim() : '';
  if (!sdk) {
    problems.push(`dotnet --version failed: ${(dotnet.error?.message ?? dotnet.stderr ?? '').trim() || `exit code ${dotnet.status}`}`);
  }
  lines.push(`dotnet --version: ${sdk || '(failed)'}`);

  const caches = findFiles(file('obj'), /^findvcvarsall\..+\.txt$/i).map(f => linkerFromCache(fs.readFileSync(f, 'utf8'))).filter(Boolean);
  const log = path.join(record, 'build.log');
  const fromLog = linkerFromLog(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  const linker = fromLog ?? caches[0]?.linker;
  const vs = caches.find(c => c.vsVersion);
  if (vs) {
    lines.push(`Visual Studio: ${vs.vsVersion} at ${vs.vsPath ?? '(path not recorded)'}`);
  }
  let linkerVersion;
  if (linker) {
    const r = run(linker, []);
    linkerVersion = /Linker Version ([\d.]+)/.exec(`${r.stdout}\n${r.stderr}`)?.[1];
    if (!linkerVersion) {
      // The path goes in through the environment, so nothing in it is read as a command.
      const v = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:BUILDINFO_LINKER).VersionInfo.FileVersion'],
        { env: { ...process.env, BUILDINFO_LINKER: linker } });
      const fileVersion = v.status === 0 ? /^\s*([\d.]+)\s*$/.exec(v.stdout)?.[1] : undefined;
      linkerVersion = fileVersion && `${fileVersion} (file version)`;
    }
    if (!linkerVersion) {
      problems.push(`the linker's version could not be read from its banner or its file (${linker})`);
    }
  }
  else {
    problems.push("no linker in build.log or in the build's linker lookup under obj/");
  }
  lines.push(`linker: ${linker ?? '(not found)'}`);
  lines.push(`linker found in: ${fromLog ? 'build.log, on the link step\'s command line' : linker ? 'the linker lookup cached under obj/' : '(nowhere)'}`);
  lines.push(`linker version: ${linkerVersion ?? '(unknown)'}`);

  const nuget = nugetPackages(path.join(record, 'packages'));
  problems.push(...nuget.problems);
  const checked = nuget.packages.filter(p => p.checked).length;
  lines.push(`NuGet packages restored by this build (id, version, SHA-512 from its .nupkg.sha512; ${checked} of ${nuget.packages.length} checked against the .nupkg):`);
  lines.push(...nuget.packages.map(p => `  ${p.id} ${p.version} ${p.sha512}`));
  if (problems.length) {
    lines.push('PROBLEMS:', ...problems.map(p => `  ${p}`));
  }
  return { text: lines.join('\n') + '\n', problems };
}

function main(argv, { env = process.env, run = defaultRun, print = (l) => process.stdout.write(l + '\n'), osInfo } = {}) {
  const [work, rid, record] = argv;
  if (!work || !RIDS.includes(rid) || !record || argv.length !== 3) {
    print(`usage: node scripts/build-info.js <build-folder> <rid> <record-folder>  (rid: ${RIDS.join(', ')})`);
    return 2;
  }
  const r = buildInfo({ work, rid, record, env, run, ...(osInfo ? { osInfo } : {}) });
  const name = `BUILDINFO-${rid}.txt`;
  fs.writeFileSync(path.join(work, name), r.text);
  print(r.text.trimEnd());
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### ${name}\n\n\`\`\`\n${r.text}\`\`\`\n`);
  }
  return r.problems.length ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { linkerFromLog, linkerFromCache, nugetPackages, buildInfo, main };
