'use strict';
// The bundled helper (bin/<rid>/gpumon.exe): the check made before every start, and the
// order the collectors are tried in on Windows. The order is driven here with small
// shell scripts standing in for gpumon.exe, so those tests run on Linux only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { service, sleep, OUT } = require('./support/load');
const stub = require('./support/vscode');

const linux = process.platform === 'linux';
const RID = process.arch === 'arm64' ? 'win-arm64' : 'win-x64';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const { bundledHelper } = require(path.join(OUT, 'helper.js'));

const dirs = [];
const services = [];
test.after(() => {
  for (const svc of services) {
    svc.dispose();
  }
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-helper-'));
  dirs.push(d);
  return d;
}

/** An extension folder whose bin/<RID> holds these files (name -> content). */
function pkg(files) {
  const root = tmp();
  const dir = path.join(root, 'bin', RID);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, { mode: 0o755 });
  }
  return { root, bin: path.join(root, 'bin'), exe: path.join(dir, 'gpumon.exe') };
}

// ---------------------------------------------------------------- the check

test('no hash pinned for this CPU: the bundled helper is not used, whatever is on disk', async () => {
  const p = pkg({ 'gpumon.exe': 'helper' });
  for (const pinned of [{}, { [RID]: '' }, { [RID]: sha('helper').toUpperCase() }, { [RID]: sha('helper').slice(1) }, { other: sha('helper') }]) {
    const r = await bundledHelper(p.bin, RID, pinned);
    assert.equal(r.exe, undefined, JSON.stringify(pinned));
    assert.match(r.reason, new RegExp(`no bundled helper for ${RID}`));
  }
});

test('pinned and matching: the helper is used, by its full path', async () => {
  const p = pkg({ 'gpumon.exe': 'helper' });
  assert.deepStrictEqual(await bundledHelper(p.bin, RID, { [RID]: sha('helper') }), { exe: p.exe });
});

test('a file that does not match the pinned hash is refused', async () => {
  const p = pkg({ 'gpumon.exe': 'changed helper' });
  const r = await bundledHelper(p.bin, RID, { [RID]: sha('helper') });
  assert.equal(r.exe, undefined);
  assert.match(r.reason, /does not match/);
});

test('the helper folder must hold the helper and nothing else', async () => {
  const pinned = { [RID]: sha('helper') };
  const cases = [
    [{ 'gpumon.exe': 'helper', 'version.dll': 'x' }, /version\.dll/],
    [{ 'gpumon.exe': 'helper', 'gpumon.exe.config': 'x' }, /gpumon\.exe\.config/],
    [{ 'GPUMON.EXE': 'helper' }, /GPUMON\.EXE/],
    [{}, /missing/]
  ];
  for (const [files, why] of cases) {
    const r = await bundledHelper(pkg(files).bin, RID, pinned);
    assert.equal(r.exe, undefined, JSON.stringify(files));
    assert.match(r.reason, why);
  }
  const sub = pkg({ 'gpumon.exe': 'helper' });
  fs.mkdirSync(path.join(path.dirname(sub.exe), 'sub'));
  assert.match((await bundledHelper(sub.bin, RID, pinned)).reason, /sub/);
  const dir = pkg({});
  fs.mkdirSync(dir.exe);
  assert.match((await bundledHelper(dir.bin, RID, pinned)).reason, /not a plain file/);
  assert.match((await bundledHelper(path.join(tmp(), 'bin'), RID, pinned)).reason, new RegExp(`bin.${RID}`));
});

test('a link in place of the helper is refused', { skip: process.platform === 'win32' }, async () => {
  const real = pkg({ 'gpumon.exe': 'helper' });
  const p = pkg({});
  fs.symlinkSync(real.exe, p.exe);
  const r = await bundledHelper(p.bin, RID, { [RID]: sha('helper') });
  assert.equal(r.exe, undefined);
  assert.match(r.reason, /not a plain file/);
});

// ---------------------------------------------------------------- the order

// Stands in for gpumon.exe: a counter-free first snapshot, a second one, then it waits
// for stdin to close, as the real helper does.
const RUNS = '#!/bin/sh\nprintf \'%s\\n\' \'{"ts":1,"platform":"win32","adapters":[],"processes":[],"source":"dxgi"}\'\n'
  + 'printf \'%s\\n\' \'{"ts":2,"platform":"win32","adapters":[],"processes":[]}\'\nexec cat > /dev/null\n';
const EXITS = '#!/bin/sh\nexit 3\n';

/**
 * A service whose package holds this bundled helper, pinned to `pinned` (default: its
 * own hash), with the on-machine build answered by a stand-in helper of its own.
 */
function make(bundled, { pinned, built = RUNS, mode = 0o755 } = {}) {
  const p = pkg({ 'gpumon.exe': bundled });
  fs.chmodSync(p.exe, mode);
  const builtExe = path.join(tmp(), 'gpumon.exe');
  fs.writeFileSync(builtExe, built, { mode: 0o755 });
  const mod = service();
  mod.vscode.config.set('pollIntervalMs', 500);
  const ctx = stub.context(p.root);
  ctx.globalStorageUri = { fsPath: path.join(p.root, 'storage') };
  const svc = new mod.GpuService(ctx);
  services.push(svc);
  svc.backend = 'native';
  svc.hashes = { [RID]: pinned ?? sha(bundled) };
  let builds = 0;
  svc.ensureCollector = async () => {
    builds++;
    return builtExe;
  };
  const snaps = [];
  svc.onSnapshot(s => snaps.push(s));
  const log = () => mod.vscode.log;
  const count = (re) => log().filter(l => re.test(l)).length;
  return { svc, p, snaps, log, count, builds: () => builds, builtExe };
}

async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < ms) {
    await sleep(20);
  }
  return fn();
}

const BUNDLED_STARTED = /bundled helper started \(pid \d+/;
const BUILT_STARTED = /helper built on this machine started \(pid \d+/;

test('order: the bundled helper runs when its hash matches, and Show Log names it', { skip: !linux }, async () => {
  const t = make(RUNS);
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.snaps.length >= 2), t.log().join('\n'));
  assert.equal(t.count(BUNDLED_STARTED), 1);
  assert.equal(t.builds(), 0, 'nothing is built');
  assert.equal(t.svc.child.spawnfile, t.p.exe);
  t.svc.showLog();
  assert.match(t.log().at(-1), /collector: bundled helper/);
  assert.doesNotMatch(t.log().at(-1), /not used/);
  t.svc.dispose();
});

test('order: a bundled helper that does not match is skipped for the one built on this machine', { skip: !linux }, async () => {
  const t = make(RUNS, { pinned: sha('the released helper') });
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.snaps.length >= 2), t.log().join('\n'));
  assert.equal(t.count(BUNDLED_STARTED), 0);
  assert.equal(t.count(BUILT_STARTED), 1);
  assert.equal(t.count(/bundled helper not used: .*does not match/), 1);
  assert.equal(t.svc.child.spawnfile, t.builtExe);
  t.svc.showLog();
  assert.match(t.log().at(-1), /collector: helper built on this machine.*bundled helper not used: .*does not match/);
  t.svc.dispose();
});

test('order: without a pinned hash (a build from source) the helper is built on this machine, as before', { skip: !linux }, async () => {
  const t = make(RUNS);
  t.svc.hashes = {};
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.equal(t.count(BUNDLED_STARTED), 0);
  assert.equal(t.count(new RegExp(`bundled helper not used: this package has no bundled helper for ${RID}`)), 1);
  t.svc.dispose();
});

test('order: a bundled helper that exits at once is not tried again, and the next one starts at once', { skip: !linux }, async () => {
  const t = make(EXITS);
  const t0 = Date.now();
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.ok(Date.now() - t0 < 2000, 'no restart delay');
  assert.equal(t.count(BUNDLED_STARTED), 1);
  assert.equal(t.count(/bundled helper exited before its first reading \(code 3\)/), 1);
  // Not counted as a failure, so the built helper keeps its own two tries.
  assert.equal(t.svc.failures, 0);
  assert.ok(await until(() => t.snaps.length >= 2));
  // A later start (here: as after the built helper exited) goes straight to the built one.
  t.svc.stop();
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 2), t.log().join('\n'));
  await sleep(300);
  assert.equal(t.count(BUNDLED_STARTED), 1);
  t.svc.showLog();
  assert.match(t.log().at(-1), /collector: helper built on this machine.*bundled helper not used: it exited before its first reading/);
  t.svc.dispose();
});

test('order: a bundled helper that cannot be started (blocked) falls through the same way', { skip: !linux || process.getuid?.() === 0 }, async () => {
  const t = make(RUNS, { mode: 0o644 });
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.equal(t.count(/bundled helper could not be started \(EACCES\)/), 1);
  assert.equal(t.svc.failures, 0);
  await sleep(300);
  assert.equal(t.count(BUILT_STARTED), 1, 'no restart loop');
  t.svc.dispose();
});

/**
 * Make cp.spawn of this file throw, as Node does for every failure to create a process
 * except ENOENT, EACCES, EAGAIN, EMFILE and ENFILE. On Windows a file that is not a
 * program gives UNKNOWN this way.
 */
function refuse(file, code) {
  const cp = require('child_process');
  const real = cp.spawn;
  cp.spawn = function (cmd, ...rest) {
    if (cmd === file) {
      const e = new Error(`spawn ${code}`);
      e.code = code;
      e.syscall = 'spawn';
      throw e;
    }
    return real.call(this, cmd, ...rest);
  };
  return () => { cp.spawn = real; };
}

test('order: a bundled helper that Windows refuses to start (spawn throws) falls through at once', { skip: !linux }, async () => {
  const t = make(RUNS);
  const undo = refuse(t.p.exe, 'UNKNOWN');
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.count(/bundled helper could not be started \(UNKNOWN\)/), 1);
  assert.equal(t.svc.failures, 0);
  assert.ok(await until(() => t.snaps.length >= 2));
  await sleep(300);
  assert.equal(t.count(BUILT_STARTED), 1, 'no restart loop');
  t.svc.dispose();
});

test('a PowerShell collector that Windows refuses to start is retried later, not left dead', async () => {
  const t = make(RUNS);
  t.svc.backend = 'legacy';
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  t.svc.powershellPath = () => ps;
  const undo = refuse(ps, 'EPERM');
  try {
    await t.svc.startWindows(t.svc.epoch);
  }
  finally {
    undo();
  }
  assert.equal(t.count(/PowerShell collector could not be started \(EPERM\); restarting in 3 s/), 1, t.log().join('\n'));
  assert.ok(t.svc.restartTimer, 'a restart is planned');
  t.svc.dispose();
});

test('order: the check runs again before every start, so a helper changed since is refused', { skip: !linux }, async () => {
  const t = make(RUNS);
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.snaps.length >= 2));
  assert.equal(t.count(BUNDLED_STARTED), 1);
  fs.writeFileSync(t.p.exe, RUNS + '# changed\n');
  // The helper exits after working for a while; the restart is taken here at once.
  const child = t.svc.child;
  const gone = new Promise(r => child.on('exit', r));
  child.kill();
  await gone;
  await sleep(20);
  clearTimeout(t.svc.restartTimer);
  t.svc.restartTimer = undefined;
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.equal(t.count(BUNDLED_STARTED), 1);
  assert.equal(t.count(/bundled helper not used: .*does not match/), 1);
  t.svc.dispose();
});

test('order: with no helper that can run, the PowerShell collector is next, with no restart loop', { skip: !linux }, async () => {
  const t = make(RUNS, { pinned: sha('the released helper') });
  t.svc.ensureCollector = async () => { throw new Error('the .NET SDK was not found'); };
  await t.svc.startWindows(t.svc.epoch);
  assert.equal(t.svc.backend, 'legacy');
  assert.equal(t.count(/helper could not be built on this machine \(the \.NET SDK was not found\); using the PowerShell collector/), 1);
  // There is no Windows PowerShell here, so nothing runs, and nothing is retried.
  assert.equal(t.count(/Windows PowerShell was not found/), 1);
  assert.equal(t.svc.restartTimer, undefined);
  t.svc.showLog();
  assert.match(t.log().at(-1), /collector: PowerShell collector/);
  t.svc.dispose();
});

test('order: nothing is started when the collector was stopped during the check', { skip: !linux }, async () => {
  const t = make(RUNS);
  const starting = t.svc.startWindows(t.svc.epoch);
  t.svc.stop();
  await starting;
  await sleep(100);
  assert.equal(t.svc.child, undefined);
  assert.equal(t.count(/started \(pid/), 0);
  t.svc.dispose();
});

test('a service checks against the hash table compiled into the extension', () => {
  const mod = service();
  const svc = new mod.GpuService(stub.context(tmp()));
  services.push(svc);
  // Loaded by the service itself, so this is the same object it uses.
  assert.strictEqual(svc.hashes, require(path.join(OUT, 'helperHashes.js')).HELPER_SHA256);
  svc.dispose();
});

test('a restart by hand tries the bundled helper again', () => {
  const mod = service();
  const svc = new mod.GpuService(stub.context(tmp()));
  services.push(svc);
  svc.bundledFailed = 'it could not be started (UNKNOWN)';
  svc.start = () => { };
  svc.restart();
  assert.equal(svc.bundledFailed, undefined);
  svc.dispose();
});
