'use strict';
// The on-machine build of the helper. On Windows it runs `dotnet publish`; here the
// build is driven against a stand-in SDK folder with child_process.execFile replaced,
// so no build tool runs and every argument, variable and config file can be checked.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { service } = require('./support/load');
const stub = require('./support/vscode');

// The variables the build may see (finding 1), compared without case as Windows does.
const ALLOWED = new Set(['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PATH', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']);
// The ones the extension sets itself. OS is MSBuild's $(OS) on Windows, which the
// Native AOT targets check, so it is set to Windows_NT rather than passed on.
const SET = new Set(['DOTNET_CLI_TELEMETRY_OPTOUT', 'DOTNET_NOLOGO', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE', 'DOTNET_CLI_UI_LANGUAGE',
  'NUGET_HTTP_CACHE_PATH', 'OS']);
// Each of these changes what MSBuild or NuGet loads or where it looks.
const HOSTILE = {
  DirectoryBuildPropsPath: 'X:\\evil\\Directory.Build.props',
  CustomBeforeMicrosoftCommonTargets: 'X:\\evil\\before.targets',
  RestoreSources: 'X:\\evil\\feed',
  RestorePackagesPath: 'X:\\evil\\packages',
  NUGET_PACKAGES: 'X:\\evil\\packages',
  MSBuildExtensionsPath: 'X:\\evil\\ext',
  DOTNET_STARTUP_HOOKS: 'X:\\evil\\hook.dll'
};

/** Set variables for the length of fn, then put the old values back. */
async function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    process.env[k] = v;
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

/**
 * Run buildCollector() once. With aotWorks false the Native AOT publish fails, so the
 * normal .NET build follows. Returns every publish call with the NuGet.config it saw.
 */
async function build(aotWorks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-build-'));
  const pf = path.join(root, 'pf');
  fs.mkdirSync(path.join(pf, 'dotnet', 'sdk', '9.0.100'), { recursive: true });
  fs.writeFileSync(path.join(pf, 'dotnet', 'dotnet.exe'), '');
  const mod = service();
  const ctx = stub.context(path.join(__dirname, '..'));
  ctx.globalStorageUri = { fsPath: path.join(root, 'storage') };
  const svc = new mod.GpuService(ctx);
  const calls = [];
  const real = cp.execFile;
  cp.execFile = (cmd, args, opts, cb) => {
    const out = args[args.indexOf('-o') + 1];
    calls.push({ cmd, args, env: opts.env, cwd: opts.cwd, nuget: fs.readFileSync(path.join(opts.cwd, 'NuGet.config'), 'utf8') });
    if (args.includes('-p:PublishAot=true') && !aotWorks) {
      setImmediate(cb, new Error('link.exe was not found'), '', '');
      return;
    }
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'gpumon.exe'), 'built');
    setImmediate(cb, null, '', '');
  };
  try {
    // OS set to anything else must not reach the build.
    const extra = { ProgramW6432: pf, windir: 'C:\\Windows', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', OS: 'Unix', ...HOSTILE };
    const exe = await withEnv(extra, () => svc.buildCollector());
    return { exe, calls, log: mod.vscode.log };
  }
  finally {
    cp.execFile = real;
    svc.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A variable by name, ignoring case, as Windows does. */
const get = (env, name) => {
  const key = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
};

const inside = (dir, p) => {
  const rel = path.relative(dir, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

test('the build sees only the allowed variables', async () => {
  const { calls } = await build(false);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    for (const k of Object.keys(c.env)) {
      const u = k.toUpperCase();
      assert.ok(ALLOWED.has(u) || u.startsWith('PROGRAMFILES') || SET.has(u), `variable ${k} reached the build`);
    }
    for (const k of Object.keys(HOSTILE)) {
      assert.equal(get(c.env, k), undefined, k);
    }
    assert.equal(get(c.env, 'windir'), 'C:\\Windows');
    assert.equal(get(c.env, 'ProgramFiles(x86)'), 'C:\\Program Files (x86)');
    assert.equal(get(c.env, 'OS'), 'Windows_NT');
    assert.deepStrictEqual(Object.keys(c.env).filter(k => k.toUpperCase() === 'OS'), ['OS'], 'one OS variable');
    assert.equal(c.env.DOTNET_CLI_TELEMETRY_OPTOUT, '1');
  }
});

test('the build reuses no MSBuild node and no shared compiler server', async () => {
  const { calls } = await build(false);
  for (const c of calls) {
    assert.ok(c.args.includes('-nodeReuse:false'), c.args.join(' '));
    assert.ok(c.args.includes('-p:UseSharedCompilation=false'), c.args.join(' '));
  }
});

test('the build keeps its NuGet packages and download cache inside its own work folder', async () => {
  const { calls, log } = await build(false);
  const [aot, plain] = calls;
  assert.match(aot.nuget, /<add key="nuget\.org" value="https:\/\/api\.nuget\.org\/v3\/index\.json"/);
  assert.doesNotMatch(plain.nuget, /nuget\.org/);
  for (const c of calls) {
    const folder = /<config>\s*<add key="globalPackagesFolder" value="([^"]+)" \/>\s*<\/config>/.exec(c.nuget);
    assert.ok(folder, c.nuget);
    assert.ok(inside(c.cwd, folder[1]), `packages go to ${folder[1]}`);
    assert.match(c.nuget, /<fallbackPackageFolders>\s*<clear \/>\s*<\/fallbackPackageFolders>/);
    assert.match(c.nuget, /<packageSources>\s*<clear \/>/);
    assert.ok(inside(c.cwd, get(c.env, 'NUGET_HTTP_CACHE_PATH')), `download cache at ${get(c.env, 'NUGET_HTTP_CACHE_PATH')}`);
  }
  assert.ok(log.some(l => /collector built as \.NET/.test(l)), log.join('\n'));
});

test('a Native AOT build that works is the one kept', async () => {
  const { exe, calls, log } = await build(true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('-p:PublishAot=true'));
  assert.equal(path.basename(exe), 'gpumon.exe');
  assert.ok(log.some(l => /collector built as Native AOT/.test(l)), log.join('\n'));
});
