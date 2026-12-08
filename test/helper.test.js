'use strict';
// The bundled helper (bin/<rid>/gpumon.exe): the check made before every start, and the
// order the collectors are tried in on Windows. The order is driven here with small
// #!/bin/sh scripts standing in for gpumon.exe. The service starts them directly, as it
// starts the real helper, and Windows can start only real programs that way, so those
// tests are skipped on Windows. The tests that drive watch() with a stand-in process
// object run everywhere.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { service, sleep, OUT } = require('./support/load');
const stub = require('./support/vscode');

const NO_SHELL = process.platform === 'win32' && 'Windows cannot start the #!/bin/sh stand-ins for gpumon.exe directly';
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

test('a link in place of the helper is refused', { skip: process.platform === 'win32' && 'creating a symbolic link on Windows needs administrator rights or Developer Mode' }, async () => {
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
// Starts, then sends nothing and waits for stdin to close.
const SILENT = '#!/bin/sh\nexec cat > /dev/null\n';
// Sends the counter-free first snapshot, then exits: it never reaches a counter reading.
const DXGI_THEN_EXITS = '#!/bin/sh\nprintf \'%s\\n\' \'{"ts":1,"platform":"win32","adapters":[],"processes":[],"source":"dxgi"}\'\nexit 3\n';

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
  return { svc, p, snaps, log, count, builds: () => builds, builtExe, messages: () => mod.vscode.messages };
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

test('order: the bundled helper runs when its hash matches, and Show Log names it', { skip: NO_SHELL }, async () => {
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

test('order: a bundled helper that does not match is skipped for the one built on this machine', { skip: NO_SHELL }, async () => {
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

test('order: without a pinned hash (a build from source) the helper is built on this machine, as before', { skip: NO_SHELL }, async () => {
  const t = make(RUNS);
  t.svc.hashes = {};
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.equal(t.count(BUNDLED_STARTED), 0);
  assert.equal(t.count(new RegExp(`bundled helper not used: this package has no bundled helper for ${RID}`)), 1);
  t.svc.dispose();
});

test('order: a bundled helper that exits at once is not tried again, and the next one starts at once', { skip: NO_SHELL }, async () => {
  const t = make(EXITS);
  const t0 = Date.now();
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.ok(Date.now() - t0 < 2000, 'no restart delay');
  assert.equal(t.count(BUNDLED_STARTED), 1);
  assert.equal(t.count(/bundled helper exited before its first counter reading \(code 3\)/), 1);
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
  assert.match(t.log().at(-1), /collector: helper built on this machine.*bundled helper not used: it exited before its first counter reading/);
  t.svc.dispose();
});

test('order: a bundled helper that sends only its counter-free first snapshot and exits counts as failed', { skip: NO_SHELL }, async () => {
  const t = make(DXGI_THEN_EXITS);
  const t0 = Date.now();
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.ok(Date.now() - t0 < 2000, 'no restart delay');
  assert.equal(t.count(/bundled helper exited before its first counter reading \(code 3\)/), 1);
  assert.ok(t.svc.bundledFailed, 'not tried again');
  // The built helper keeps its own two tries.
  assert.equal(t.svc.failures, 0);
  assert.ok(await until(() => t.snaps.length >= 3));
  await sleep(300);
  assert.equal(t.count(BUNDLED_STARTED), 1, 'no restart loop');
  t.svc.showLog();
  assert.match(t.log().at(-1), /collector: helper built on this machine.*bundled helper not used: it exited before its first counter reading/);
  t.svc.dispose();
});

test('order: a built helper that twice sends only its first snapshot and exits gives way to PowerShell', { skip: NO_SHELL }, async () => {
  const t = make(RUNS, { built: DXGI_THEN_EXITS });
  t.svc.hashes = {};
  const EXITED = /helper built on this machine exited \(code 3\)/;
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(EXITED) === 1), t.log().join('\n'));
  assert.equal(t.svc.backend, 'native');
  assert.equal(t.svc.failures, 1);
  // The second try is taken here at once instead of after the 3 s delay.
  clearTimeout(t.svc.restartTimer);
  t.svc.restartTimer = undefined;
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(EXITED) === 2), t.log().join('\n'));
  assert.equal(t.svc.backend, 'legacy');
  assert.equal(t.count(/helper built on this machine failed twice before its first counter reading; switching to the PowerShell collector/), 1);
  t.svc.dispose();
});

test('order: an exit after the built helper worked does not count toward the switch to PowerShell', async () => {
  const t = make(RUNS);
  t.svc.helper = 'built';
  const what = 'helper built on this machine';
  const snap = (source) => JSON.stringify({ ts: 1, platform: 'windows', adapters: [], processes: [], source }) + '\n';
  // A restart is not waited for here: each one is taken by hand with a new process.
  const next = () => {
    clearTimeout(t.svc.restartTimer);
    t.svc.restartTimer = undefined;
  };
  // It works (a second snapshot), then exits.
  const worked = fakeChild();
  t.svc.watch(worked, t.svc.epoch, what);
  worked.stdout.write(snap('dxgi') + snap('pdh'));
  await sleep(50);
  worked.emit('exit', 1);
  assert.ok(await until(() => t.count(/helper built on this machine exited \(code 1\); restarting in 3 s/) === 1), t.log().join('\n'));
  next();
  // Then it exits once before a counter reading: not yet a reason to give up on it.
  const early = fakeChild();
  t.svc.watch(early, t.svc.epoch, what);
  early.stdout.write(snap('dxgi'));
  await sleep(50);
  early.emit('exit', 3);
  // The restart delay still grows with every failure in a row.
  assert.ok(await until(() => t.count(/helper built on this machine exited \(code 3\); restarting in 6 s/) === 1), t.log().join('\n'));
  assert.equal(t.svc.backend, 'native');
  assert.equal(t.count(/switching to the PowerShell collector/), 0);
  next();
  // A second one in a row is.
  const again = fakeChild();
  t.svc.watch(again, t.svc.epoch, what);
  again.emit('exit', 3);
  assert.ok(await until(() => t.svc.backend === 'legacy'), t.log().join('\n'));
  assert.equal(t.count(/helper built on this machine failed twice before its first counter reading; switching to the PowerShell collector/), 1);
  assert.equal(t.count(/restarting in 12 s/), 1);
  t.svc.dispose();
});

test('order: a counter reading starts the count of failures before a reading again', async () => {
  const t = make(RUNS);
  t.svc.helper = 'built';
  const what = 'helper built on this machine';
  const snap = (source) => JSON.stringify({ ts: 1, platform: 'windows', adapters: [], processes: [], source }) + '\n';
  const next = () => {
    clearTimeout(t.svc.restartTimer);
    t.svc.restartTimer = undefined;
  };
  const early = fakeChild();
  t.svc.watch(early, t.svc.epoch, what);
  early.emit('exit', 3);
  assert.ok(await until(() => t.count(/exited \(code 3\)/) === 1), t.log().join('\n'));
  next();
  // It works this time, and keeps running.
  const worked = fakeChild();
  t.svc.watch(worked, t.svc.epoch, what);
  worked.stdout.write(snap('dxgi') + snap('pdh'));
  await sleep(50);
  assert.equal(t.svc.failures, 0);
  t.svc.stop();
  // One early failure after that is the first again, not the second.
  const late = fakeChild();
  t.svc.watch(late, t.svc.epoch, what);
  late.emit('exit', 3);
  assert.ok(await until(() => t.count(/exited \(code 3\)/) === 2), t.log().join('\n'));
  assert.equal(t.svc.backend, 'native');
  t.svc.dispose();
});

test('order: a bundled helper that cannot be started (blocked) falls through the same way', { skip: NO_SHELL || (process.getuid?.() === 0 && 'relies on file permissions, which root can override') }, async () => {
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

test('order: a bundled helper that Windows refuses to start (spawn throws) falls through at once', { skip: NO_SHELL }, async () => {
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

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  }
  catch {
    return false;
  }
};
const pidOf = (line) => Number(/\(pid (\d+)/.exec(line)?.[1]);

test('a collector gets 30 s for its first snapshot if it is a helper, 120 s if it is the PowerShell collector', () => {
  const mod = service();
  const svc = new mod.GpuService(stub.context(tmp()));
  services.push(svc);
  assert.deepStrictEqual(svc.firstSnapshotMs, { helper: 30000, powershell: 120000 });
  svc.dispose();
});

test('order: a bundled helper that sends nothing is ended at its limit and counts as failed', { skip: NO_SHELL }, async () => {
  const t = make(SILENT);
  // Short limits stand in for 30 s and 120 s; the PowerShell one must not apply here.
  t.svc.firstSnapshotMs = { helper: 200, powershell: 60000 };
  // The built helper that follows gets the full limit, so a slow start on a loaded
  // machine cannot end it too.
  const ensure = t.svc.ensureCollector;
  t.svc.ensureCollector = async () => {
    t.svc.firstSnapshotMs = { helper: 30000, powershell: 60000 };
    return ensure();
  };
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  assert.equal(t.count(/bundled helper sent no snapshot within 200 ms and was ended; it is not tried again until the collector is restarted/), 1);
  assert.ok(t.svc.bundledFailed);
  assert.equal(t.svc.failures, 0);
  const pid = pidOf(t.log().find(l => BUNDLED_STARTED.test(l)));
  assert.ok(await until(() => !alive(pid)), 'the silent helper was ended');
  // The built helper sends its first snapshot in time and keeps running.
  assert.ok(await until(() => t.snaps.length >= 2));
  await sleep(400);
  assert.equal(t.count(/sent no snapshot/), 1);
  assert.equal(t.svc.child.spawnfile, t.builtExe);
  t.svc.dispose();
});

test('order: a built helper that sends nothing is ended at its limit, the same way as an early exit', { skip: NO_SHELL }, async () => {
  const t = make(RUNS, { built: SILENT });
  t.svc.hashes = {};
  t.svc.firstSnapshotMs = { helper: 200, powershell: 60000 };
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(/helper built on this machine sent no snapshot within 200 ms and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
  assert.equal(t.svc.failures, 1);
  clearTimeout(t.svc.restartTimer);
  t.svc.restartTimer = undefined;
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.svc.backend === 'legacy'), t.log().join('\n'));
  assert.equal(t.count(/switching to the PowerShell collector/), 1);
  t.svc.dispose();
});

test('a PowerShell collector that sends nothing is ended at its own limit and started again later', { skip: NO_SHELL }, async () => {
  const t = make(RUNS);
  t.svc.backend = 'legacy';
  const ps = path.join(tmp(), 'powershell.exe');
  fs.writeFileSync(ps, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  t.svc.powershellPath = () => ps;
  t.svc.firstSnapshotMs = { helper: 60000, powershell: 200 };
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.count(/PowerShell collector sent no snapshot within 200 ms and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
  const pid = pidOf(t.log().find(l => /PowerShell collector started/.test(l)));
  assert.ok(await until(() => !alive(pid)), 'the silent collector was ended');
  assert.ok(t.svc.restartTimer, 'a restart is planned');
  t.svc.dispose();
});

/** A collector process that sends only what the test writes to its stdout. */
function fakeChild() {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const child = new EventEmitter();
  child.pid = 99999;
  child.stdout = new PassThrough();
  child.killed = 0;
  child.kill = () => { child.killed++; };
  return child;
}

const DXGI = JSON.stringify({ ts: 1, platform: 'windows', adapters: [], processes: [], source: 'dxgi' }) + '\n';
const PDH = JSON.stringify({ ts: 2, platform: 'windows', adapters: [], processes: [], source: 'pdh' }) + '\n';

/**
 * A service with short limits: 100 ms for the first snapshot and, for a helper, 100 ms
 * more for the second, which also stands for two sampling intervals of 50 ms.
 */
function limited(helper) {
  const t = make(RUNS);
  t.svc.helper = helper;
  t.svc.conf = { ...t.svc.conf, interval: 50 };
  t.svc.counterReadingMs = 100;
  return t;
}

test('a built helper that sends its first snapshot and then nothing is ended at a second limit, as a failed start', async () => {
  const t = limited('built');
  const hung = fakeChild();
  t.svc.watch(hung, t.svc.epoch, 'helper built on this machine', 100);
  hung.stdout.write(DXGI);
  assert.ok(await until(() => t.count(/helper built on this machine sent no counter reading within 200 ms and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
  assert.equal(hung.killed, 1);
  assert.equal(t.svc.child, undefined);
  assert.equal(t.svc.failures, 1);
  assert.equal(t.svc.earlyEnds, 1, 'counts toward the switch to PowerShell');
  t.svc.dispose();
});

test('a bundled helper that sends its first snapshot and then nothing is ended at a second limit and not tried again', async () => {
  const t = limited('bundled');
  let starts = 0;
  t.svc.startWindows = async () => { starts++; };
  const hung = fakeChild();
  t.svc.watch(hung, t.svc.epoch, 'bundled helper', 100);
  hung.stdout.write(DXGI);
  assert.ok(await until(() => t.count(/bundled helper sent no counter reading within 200 ms and was ended; it is not tried again until the collector is restarted/) === 1), t.log().join('\n'));
  assert.equal(hung.killed, 1);
  assert.match(t.svc.bundledFailed, /sent no counter reading/);
  assert.ok(await until(() => starts === 1), 'the next collector starts at once');
  t.svc.dispose();
});

test('a helper that sends its second snapshot in time is left running past both limits', async () => {
  for (const helper of ['bundled', 'built']) {
    const t = limited(helper);
    const ok = fakeChild();
    t.svc.watch(ok, t.svc.epoch, helper === 'built' ? 'helper built on this machine' : 'bundled helper', 100);
    ok.stdout.write(DXGI);
    await sleep(50);
    ok.stdout.write(PDH);
    await sleep(400);
    assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
    assert.equal(ok.killed, 0);
    assert.strictEqual(t.svc.child, ok);
    t.svc.dispose();
  }
});

test('the PowerShell collector gets no second limit, since its counter query can take minutes to open', async () => {
  const t = limited(undefined);
  t.svc.backend = 'legacy';
  const ps = fakeChild();
  t.svc.watch(ps, t.svc.epoch, 'PowerShell collector', 100);
  ps.stdout.write(DXGI);
  await sleep(400);
  assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
  assert.equal(ps.killed, 0);
  assert.strictEqual(t.svc.child, ps);
  t.svc.dispose();
});

test('the second limit is two sampling intervals when that is longer than counterReadingMs', async () => {
  const t = limited('built');
  // Two intervals of 300 ms are longer than counterReadingMs (100 ms): the second limit
  // is 100 + 600 ms from the start.
  t.svc.conf = { ...t.svc.conf, interval: 300 };
  const what = 'helper built on this machine';
  // A second snapshot 350 ms after the first, past 100 + counterReadingMs, is in time.
  const slow = fakeChild();
  t.svc.watch(slow, t.svc.epoch, what, 100);
  slow.stdout.write(DXGI);
  await sleep(350);
  slow.stdout.write(PDH);
  await sleep(50);
  assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
  assert.equal(slow.killed, 0);
  t.svc.stop();
  // One that sends nothing more is ended at 700 ms.
  const hung = fakeChild();
  t.svc.watch(hung, t.svc.epoch, what, 100);
  hung.stdout.write(DXGI);
  assert.ok(await until(() => t.count(/helper built on this machine sent no counter reading within 700 ms and was ended/) === 1), t.log().join('\n'));
  assert.equal(hung.killed, 1);
  t.svc.dispose();
});

test('a jump of the wall clock does not end a helper: the limits run on a monotonic clock', async () => {
  for (const helper of ['bundled', 'built']) {
    const t = limited(helper);
    const ok = fakeChild();
    const wall = Date.now;
    try {
      t.svc.watch(ok, t.svc.epoch, helper === 'built' ? 'helper built on this machine' : 'bundled helper', 100);
      // The system clock is set an hour forward (a time sync, or by hand).
      Date.now = () => wall() + 3600000;
      ok.stdout.write(DXGI);
      await sleep(50);
      ok.stdout.write(PDH);
      await sleep(300);
    }
    finally {
      Date.now = wall;
    }
    assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
    assert.equal(ok.killed, 0);
    assert.strictEqual(t.svc.child, ok);
    assert.equal(t.count(/first snapshot after \d{1,3} ms$/), 1, t.log().join('\n'));
    t.svc.dispose();
  }
});

/**
 * Lets a test move the service's monotonic clock forward while a limit is waiting, as
 * when the computer sleeps: on resume the limit fires, later than it was set for.
 */
function sleeper(svc) {
  const { performance } = require('perf_hooks');
  let slept = 0;
  svc.clock = () => performance.now() + slept;
  return (ms) => { slept += ms; };
}
const LATE = /limit fired \d+ s late \(the computer was asleep or busy\); waiting once more/;

test('after a sleep, a first-snapshot limit waits once more, so a snapshot read on resume keeps the helper', async () => {
  for (const helper of ['bundled', 'built']) {
    const t = limited(helper);
    // Longer limits than the others here, so a slow runner has room to write the
    // snapshots within the second wait.
    t.svc.counterReadingMs = 400;
    const sleep10 = sleeper(t.svc);
    const what = helper === 'built' ? 'helper built on this machine' : 'bundled helper';
    const h = fakeChild();
    t.svc.watch(h, t.svc.epoch, what, 400);
    sleep10(10000);
    assert.ok(await until(() => t.count(LATE) === 1), t.log().join('\n'));
    assert.equal(t.count(new RegExp(`\\] ${what} first-snapshot limit fired 10 s late`)), 1, t.log().join('\n'));
    assert.equal(h.killed, 0);
    // The line it wrote before the sleep is read now.
    h.stdout.write(DXGI);
    await sleep(30);
    h.stdout.write(PDH);
    await sleep(300);
    assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
    assert.equal(h.killed, 0);
    assert.strictEqual(t.svc.child, h);
    t.svc.dispose();
  }
});

test('after a sleep, a helper that still sends nothing is ended when the second wait expires', async () => {
  const t = limited('built');
  const sleep10 = sleeper(t.svc);
  const silent = fakeChild();
  t.svc.watch(silent, t.svc.epoch, 'helper built on this machine', 100);
  sleep10(10000);
  assert.ok(await until(() => t.count(/helper built on this machine sent no snapshot within 10 s and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
  assert.equal(t.count(LATE), 1);
  assert.equal(silent.killed, 1);
  assert.equal(t.svc.child, undefined);
  t.svc.dispose();
});

test('after a sleep, a counter-reading limit waits once more: in time is kept, still nothing is ended', async () => {
  const what = 'helper built on this machine';
  {
    const t = limited('built');
    const sleep10 = sleeper(t.svc);
    const h = fakeChild();
    t.svc.watch(h, t.svc.epoch, what, 100);
    h.stdout.write(DXGI);
    await sleep(30);
    sleep10(10000);
    assert.ok(await until(() => t.count(new RegExp(`\\] ${what} counter-reading limit fired 10 s late`)) === 1), t.log().join('\n'));
    h.stdout.write(PDH);
    await sleep(300);
    assert.equal(t.count(/sent no/), 0, t.log().join('\n'));
    assert.equal(h.killed, 0);
    t.svc.dispose();
  }
  {
    const t = limited('built');
    const sleep10 = sleeper(t.svc);
    const h = fakeChild();
    t.svc.watch(h, t.svc.epoch, what, 100);
    h.stdout.write(DXGI);
    await sleep(30);
    sleep10(10000);
    assert.ok(await until(() => t.count(/sent no counter reading within 10 s and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
    assert.equal(t.count(LATE), 1);
    assert.equal(h.killed, 1);
    t.svc.dispose();
  }
});

test('a limit that fires less than 5 s late ends the helper at once, as one on time does', async () => {
  const t = limited('built');
  const sleep3 = sleeper(t.svc);
  const silent = fakeChild();
  t.svc.watch(silent, t.svc.epoch, 'helper built on this machine', 100);
  sleep3(3000);
  assert.ok(await until(() => t.count(/sent no snapshot within 100 ms and was ended/) === 1), t.log().join('\n'));
  assert.equal(t.count(LATE), 0);
  assert.equal(silent.killed, 1);
  t.svc.dispose();
});

test('a focus change during the restart delay keeps the count toward the switch to PowerShell', async () => {
  const t = make(RUNS);
  t.svc.helper = 'built';
  const what = 'helper built on this machine';
  const early = fakeChild();
  t.svc.watch(early, t.svc.epoch, what);
  early.emit('exit', 3);
  assert.ok(await until(() => t.count(/helper built on this machine exited \(code 3\); restarting in 3 s/) === 1), t.log().join('\n'));
  // The window loses focus while the restart waits, which starts the collector at once.
  let starts = 0;
  t.svc.start = () => { starts++; };
  t.svc.setMode('slow');
  assert.equal(starts, 1);
  clearTimeout(t.svc.restartTimer);
  t.svc.restartTimer = undefined;
  // A second end before a counter reading is still the second in a row.
  const again = fakeChild();
  t.svc.watch(again, t.svc.epoch, what);
  again.emit('exit', 3);
  assert.ok(await until(() => t.svc.backend === 'legacy'), t.log().join('\n'));
  assert.equal(t.count(/failed twice before its first counter reading; switching to the PowerShell collector/), 1);
  t.svc.dispose();
});

test('leaving pause starts both failure counts from zero', () => {
  const mod = service();
  const svc = new mod.GpuService(stub.context(tmp()));
  services.push(svc);
  svc.start = () => { };
  svc.setMode('paused');
  svc.failures = 3;
  svc.earlyEnds = 1;
  svc.setMode('normal');
  assert.equal(svc.failures, 0);
  assert.equal(svc.earlyEnds, 0, 'one more early end must not switch to PowerShell at once');
  svc.dispose();
});

test('the limit ends only a collector that has sent no snapshot', async () => {
  const t = make(RUNS);
  t.svc.backend = 'legacy';
  // One that sends its first snapshot at once is left running past its limit.
  const quick = fakeChild();
  t.svc.watch(quick, t.svc.epoch, 'PowerShell collector', 50);
  quick.stdout.write(JSON.stringify({ ts: 1, platform: 'windows', adapters: [], processes: [] }) + '\n');
  await sleep(150);
  assert.equal(t.count(/sent no snapshot/), 0, t.log().join('\n'));
  assert.equal(quick.killed, 0);
  assert.strictEqual(t.svc.child, quick);
  t.svc.stop();
  // One that sends nothing is ended at its limit.
  const silent = fakeChild();
  t.svc.watch(silent, t.svc.epoch, 'PowerShell collector', 50);
  assert.ok(await until(() => t.count(/PowerShell collector sent no snapshot within 50 ms and was ended; restarting in 3 s/) === 1), t.log().join('\n'));
  assert.equal(silent.killed, 1);
  assert.equal(t.svc.child, undefined);
  t.svc.dispose();
});

/**
 * Make cp.spawn of this file return what Node returns when it runs out of file handles
 * (EMFILE, ENFILE): a process object with no pid and no pipes, which reports the error
 * on the next tick and never exits. Checked against Node 26 under `ulimit -n`.
 */
function noPipes(file, code) {
  const cp = require('child_process');
  const { EventEmitter } = require('events');
  const real = cp.spawn;
  cp.spawn = function (cmd, ...rest) {
    if (cmd === file) {
      const child = new EventEmitter();
      Object.assign(child, { pid: undefined, stdin: undefined, stdout: undefined, stderr: undefined, spawnfile: cmd, kill: () => false });
      process.nextTick(() => {
        const e = new Error(`spawn ${cmd} ${code}`);
        e.code = code;
        e.syscall = `spawn ${cmd}`;
        child.emit('error', e);
      });
      return child;
    }
    return real.call(this, cmd, ...rest);
  };
  return () => { cp.spawn = real; };
}

test('order: a bundled helper started without pipes (out of file handles) falls through like any failed start', { skip: NO_SHELL }, async () => {
  const t = make(RUNS);
  const undo = noPipes(t.p.exe, 'EMFILE');
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.count(/bundled helper could not be started \(EMFILE\)/), 1);
  assert.equal(t.count(/bundled helper started/), 0, 'it is not reported as started');
  assert.equal(t.svc.failures, 0);
  assert.ok(await until(() => t.snaps.length >= 2));
  t.svc.dispose();
});

test('a PowerShell collector started without pipes is started again later, not left half set up', async () => {
  const t = make(RUNS);
  t.svc.backend = 'legacy';
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  t.svc.powershellPath = () => ps;
  const undo = noPipes(ps, 'ENFILE');
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(/PowerShell collector could not be started \(ENFILE\); restarting in 3 s/) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.svc.child, undefined);
  assert.ok(t.svc.restartTimer, 'a restart is planned');
  t.svc.dispose();
});

test('order: the check runs again before every start, so a helper changed since is refused', { skip: NO_SHELL }, async () => {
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

test('order: with no helper that can run, the PowerShell collector is next, with no restart loop', { skip: NO_SHELL }, async () => {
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

test('order: nothing is started when the collector was stopped during the check', { skip: NO_SHELL }, async () => {
  const t = make(RUNS);
  const starting = t.svc.startWindows(t.svc.epoch);
  t.svc.stop();
  await starting;
  await sleep(100);
  assert.equal(t.svc.child, undefined);
  assert.equal(t.count(/started \(pid/), 0);
  t.svc.dispose();
});

// ---------------------------------------------------------------- old builds

// Sends the counter-free first snapshot, then waits: it never reaches a counter reading.
const DXGI_THEN_WAITS = '#!/bin/sh\nprintf \'%s\\n\' \'{"ts":1,"platform":"win32","adapters":[],"processes":[],"source":"dxgi"}\'\nexec cat > /dev/null\n';

/**
 * A service as make() gives, whose global storage holds a helper built by
 * buildCollector() for this version (with the build tool replaced, as in
 * build.test.js), a build left by an earlier version, a build in progress and the lock.
 * With sdk false there is no .NET SDK.
 */
async function withBuilds(bundled, { sdk = true } = {}) {
  const t = make(bundled);
  fs.mkdirSync(path.join(t.p.root, 'media'));
  fs.writeFileSync(path.join(t.p.root, 'media', 'gpumon.cs'), '// helper source');
  fs.writeFileSync(path.join(t.p.root, 'media', 'gpumon.csproj'), '<Project />');
  const pf = tmp();
  fs.mkdirSync(path.join(pf, 'dotnet', 'sdk', '9.0.100'), { recursive: true });
  fs.writeFileSync(path.join(pf, 'dotnet', 'dotnet.exe'), '');
  t.svc.dotnetPath = () => path.join(pf, 'dotnet', 'dotnet.exe');
  const cp = require('child_process');
  const real = cp.execFile;
  cp.execFile = (cmd, args, opts, cb) => {
    const out = args[args.indexOf('-o') + 1];
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'gpumon.exe'), 'built');
    setImmediate(cb, null, '', '');
  };
  let current;
  try {
    current = path.dirname(await t.svc.buildCollector());
  }
  finally {
    cp.execFile = real;
  }
  if (!sdk) {
    t.svc.dotnetPath = () => null;
  }
  const storage = path.dirname(current);
  const old = path.join(storage, 'collector-0123456789abcdef');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'gpumon.exe'), 'old');
  await t.svc.context.globalState.update('gpumon.0123456789abcdef', { 'gpumon.exe': 'x' });
  const work = path.join(storage, `work-${process.pid}-1`);
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(storage, 'build.lock'));
  const key = `gpumon.${path.basename(current).slice('collector-'.length)}`;
  assert.ok(t.svc.context.globalState.get(key), 'buildCollector recorded its build');
  return { ...t, storage, current, old, work, key };
}

test('old builds: once the bundled helper gives a counter reading, builds of earlier versions are removed', { skip: NO_SHELL }, async () => {
  const t = await withBuilds(RUNS);
  t.log().length = 0;
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.snaps.length >= 2), t.log().join('\n'));
  assert.ok(await until(() => !fs.existsSync(t.old)), 'the old build is removed');
  assert.equal(t.svc.context.globalState.get('gpumon.0123456789abcdef'), undefined, 'and its record');
  // The build for this version stays, as the fallback, and so do a build in progress
  // and its lock.
  assert.ok(fs.existsSync(path.join(t.current, 'gpumon.exe')));
  assert.ok(t.svc.context.globalState.get(t.key));
  assert.ok(fs.existsSync(t.work));
  assert.ok(fs.existsSync(path.join(t.storage, 'build.lock')));
  assert.equal(t.count(BUNDLED_STARTED), 1);
  t.svc.dispose();
});

test('old builds: without a .NET SDK there is no build for this version, so every build is removed', { skip: NO_SHELL }, async () => {
  const t = await withBuilds(RUNS, { sdk: false });
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => !fs.existsSync(t.old) && !fs.existsSync(t.current)), fs.readdirSync(t.storage).join(', '));
  assert.ok(fs.existsSync(t.work));
  t.svc.dispose();
});

test('old builds: nothing is removed before the bundled helper gives a counter reading', { skip: NO_SHELL }, async () => {
  const t = await withBuilds(DXGI_THEN_WAITS);
  await t.svc.startWindows(t.svc.epoch);
  assert.ok(await until(() => t.snaps.length >= 1), t.log().join('\n'));
  await sleep(400);
  assert.ok(fs.existsSync(t.old), 'the old build is still there');
  assert.ok(t.svc.context.globalState.get('gpumon.0123456789abcdef'));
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

// ---------------------------------------------------------------- refused by Windows

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
// The explanation line, in both wordings.
const EXPLAINED = /helper in this package is not signed/;

/**
 * Answer cp.spawn for these files: 'UNKNOWN' or 'EPERM' make it throw, as Node does for
 * those codes; 'EACCES' gives a child with no PID that reports the error on the next
 * tick, as Node does for that code; 'runs' gives a stand-in process that sends two
 * snapshots. Windows gives UNKNOWN for a program that Smart App Control or another
 * application control policy blocks (seen in Windows Sandbox), EPERM for access denied.
 */
function spawnAs(answers, custom) {
  const cp = require('child_process');
  const real = cp.spawn;
  cp.spawn = function (cmd, ...rest) {
    const a = answers[cmd];
    if (a === 'custom') {
      return custom();
    }
    if (a === 'dxgi-then-exit') {
      const child = fakeChild();
      setImmediate(() => {
        child.stdout.write(DXGI);
        setImmediate(() => child.emit('exit', 3));
      });
      return child;
    }
    if (a === 'runs') {
      const child = fakeChild();
      setImmediate(() => child.stdout.write(DXGI + PDH));
      return child;
    }
    if (a === 'EACCES') {
      const { EventEmitter } = require('events');
      const child = new EventEmitter();
      child.kill = () => { };
      process.nextTick(() => child.emit('error', Object.assign(new Error(`spawn ${cmd} EACCES`), { code: 'EACCES', syscall: `spawn ${cmd}` })));
      return child;
    }
    if (a) {
      throw Object.assign(new Error(`spawn ${a}`), { code: a, syscall: 'spawn' });
    }
    return real.call(this, cmd, ...rest);
  };
  return () => { cp.spawn = real; };
}

/** make(), with no .NET SDK, so PowerShell (a stand-in) follows the bundled helper. */
function refusedSetup() {
  const t = make(RUNS);
  t.svc.ensureCollector = async () => { throw new Error('the .NET SDK was not found'); };
  t.svc.powershellPath = () => PS_EXE;
  // Off Windows, restart() would start the poll loop and keep the PowerShell backend;
  // this is what it does on Windows.
  t.svc.start = () => {
    t.svc.stop();
    t.svc.backend = 'native';
    return t.svc.startWindows(t.svc.epoch);
  };
  return t;
}

// UNKNOWN is libuv's code for any Windows error it has no name for. A Smart App Control
// block gave it in Windows Sandbox, so the log names application control as the likely
// cause. EPERM (access denied, or a privilege not held) and EACCES (elevation required,
// or a file that cannot be accessed) have other causes, so the log lists them.
const WORDING = {
  UNKNOWN: { short: 'Windows refused to start it', long: [/Windows refused to start the bundled helper \(UNKNOWN\)\./,
    /Smart App Control or another application control policy, such as AppLocker, does this to programs that are not signed/] },
  EPERM: { short: 'Windows denied access to it', long: [/Windows denied access to the bundled helper \(EPERM\)\./,
    /An application control policy, an antivirus program or the file's permissions can cause this\./] },
  EACCES: { short: 'Windows did not allow it to start', long: [/Windows did not allow the bundled helper to start \(EACCES\)\./,
    /Node gives this code when a program needs to run as administrator or Windows cannot open its file\. The helper/],
    not: /antivirus|permissions/ }
};

for (const [code, words] of Object.entries(WORDING)) {
  test(`a bundled helper that Windows refuses to start (${code}): the log says why, once, and which collector runs instead`, async () => {
    const t = refusedSetup();
    const undo = spawnAs({ [t.p.exe]: code, [PS_EXE]: 'runs' });
    try {
      await t.svc.startWindows(t.svc.epoch);
      assert.ok(await until(() => t.count(/PowerShell collector started/) === 1), t.log().join('\n'));
      const said = t.log().filter(l => EXPLAINED.test(l));
      assert.equal(said.length, 1, t.log().join('\n'));
      assert.ok(t.log().some(l => l.includes(`bundled helper could not be started (${code}): ${words.short};`)), t.log().join('\n'));
      for (const re of words.long) {
        assert.match(said[0], re);
      }
      if (words.not) {
        assert.doesNotMatch(said[0], words.not);
      }
      assert.match(said[0], /The PowerShell collector runs instead\./);
      if (code !== 'UNKNOWN') {
        assert.doesNotMatch(said[0], /Smart App Control/);
      }
      assert.doesNotMatch(said[0], /turn (it|Smart App Control) off/i);
      // Once the next collector has started, so that it names the one that runs.
      assert.ok(t.log().indexOf(said[0]) > t.log().findIndex(l => /PowerShell collector started/.test(l)));
      // A restart by hand tries the helper again; it is refused again, and the
      // explanation is not repeated.
      t.svc.restart();
      assert.ok(await until(() => t.count(/PowerShell collector started/) === 2), t.log().join('\n'));
      assert.equal(t.count(/could not be started/), 2, t.log().join('\n'));
      assert.equal(t.count(EXPLAINED), 1, t.log().join('\n'));
    }
    finally {
      undo();
    }
    t.svc.showLog();
    assert.ok(t.log().at(-1).includes(`bundled helper not used: it could not be started (${code}): ${words.short}`), t.log().at(-1));
    assert.equal(t.svc.failures, 0);
    // No toast, no prompt.
    assert.deepStrictEqual(t.messages(), []);
    t.svc.dispose();
  });
}

test('a refusal is not explained later for a start that was not refused', async () => {
  // The bundled helper is refused; the helper built on this machine takes long to build;
  // Restart Collector is run and the bundled helper starts this time, then exits before
  // its first counter reading, and PowerShell follows. Nothing was refused this time.
  const t = refusedSetup();
  let builds = 0;
  t.svc.ensureCollector = () => ++builds === 1 ? new Promise(() => { }) : Promise.reject(new Error('the .NET SDK was not found'));
  const answers = { [t.p.exe]: 'UNKNOWN', [PS_EXE]: 'runs' };
  const undo = spawnAs(answers);
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => builds === 1), t.log().join('\n'));
    answers[t.p.exe] = 'dxgi-then-exit';
    t.svc.restart();
    assert.ok(await until(() => t.count(/PowerShell collector started/) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.count(/bundled helper exited before its first counter reading/), 1, t.log().join('\n'));
  assert.equal(t.count(EXPLAINED), 0, t.log().join('\n'));
  t.svc.dispose();
});

test('a refused bundled helper followed by the helper built on this machine names that one', async () => {
  const t = make(RUNS);
  const undo = spawnAs({ [t.p.exe]: 'UNKNOWN', [t.builtExe]: 'runs' });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(BUILT_STARTED) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  const said = t.log().filter(l => EXPLAINED.test(l));
  assert.equal(said.length, 1, t.log().join('\n'));
  assert.match(said[0], /The helper built on this machine runs instead/);
  t.svc.dispose();
});

test('a bundled helper that fails to start for another reason is not put down to Smart App Control', async () => {
  const t = refusedSetup();
  const undo = spawnAs({ [t.p.exe]: 'ENOMEM', [PS_EXE]: 'runs' });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(/PowerShell collector started/) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.count(/bundled helper could not be started \(ENOMEM\); it is not tried again/), 1, t.log().join('\n'));
  assert.equal(t.count(/refused/), 0);
  assert.equal(t.count(EXPLAINED), 0);
  t.svc.dispose();
});

test('when the next collector is refused too, nothing is said to run instead yet', async () => {
  const t = make(RUNS);
  const undo = spawnAs({ [t.p.exe]: 'UNKNOWN', [t.builtExe]: 'UNKNOWN' });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(/helper built on this machine could not be started \(UNKNOWN\)/) === 1), t.log().join('\n'));
  }
  finally {
    undo();
  }
  assert.equal(t.count(EXPLAINED), 0, t.log().join('\n'));
  assert.equal(t.count(/runs instead/), 0);
  t.svc.dispose();
});

// ---------------------------------------------------------------- no counter reading

// A GPU as the helper prints it when its GPU counters could not be opened: listed, with
// its power state, but no load and no memory figures (gpumon.cs: HasCounters).
const GPU_DXGI = JSON.stringify({ ts: 1, platform: 'windows', source: 'dxgi', processes: [],
  adapters: [{ id: 0, name: 'Example GPU', vendor: 'intel', integrated: true, luid: '0x1', util: null, engines: {} }] }) + '\n';
const GPU_PDH = JSON.stringify({ ts: 2, platform: 'windows', source: 'pdh', sampleMs: 1, processes: [],
  adapters: [{ id: 0, name: 'Example GPU', vendor: 'intel', integrated: true, luid: '0x1', util: 12, engines: { '3D': 12 } }] }) + '\n';

// A helper whose GPU counters could not be opened prints every line with source 'dxgi'.
function dxgiForever(child, line = GPU_DXGI, every = 20) {
  setImmediate(() => child.stdout.write(line));
  const timer = setInterval(() => child.stdout.write(line), every);
  const kill = child.kill;
  child.kill = () => {
    clearInterval(timer);
    kill();
  };
  return child;
}

const NO_COUNTERS_SAID = /Windows' GPU performance counters could not be read/;

/**
 * refusedSetup() with a bundled helper that prints counter-free lines for ever. The
 * second limit is 300 ms + 300 ms from the start. Returns the helpers started so far.
 */
function noCountersSetup(line, every) {
  const t = refusedSetup();
  t.svc.conf = { ...t.svc.conf, interval: 50 };
  t.svc.counterReadingMs = 300;
  t.svc.firstSnapshotMs = { helper: 300, powershell: 60000 };
  const helpers = [];
  const undo = spawnAs({ [t.p.exe]: 'custom', [PS_EXE]: 'runs' }, () => {
    const c = dxgiForever(fakeChild(), line, every);
    helpers.push(c);
    return c;
  });
  return { ...t, helpers, undo };
}

test('a helper that sends only counter-free snapshots past the second limit keeps running, alone, and the state is said once', async () => {
  const t = noCountersSetup();
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.snaps.length >= 3), t.log().join('\n'));
    // Before the limit the state is not known yet.
    assert.ok(t.snaps.slice(0, 3).every(s => !s.noCounters));
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    const at = t.snaps.length;
    // Well past the limit: nothing else happens.
    await sleep(1500);
    assert.equal(t.helpers.length, 1);
    assert.equal(t.helpers[0].killed, 0, 'the helper keeps running');
    assert.strictEqual(t.svc.child, t.helpers[0]);
    assert.equal(t.count(/PowerShell collector started|helper built on this machine started/), 0, t.log().join('\n'));
    assert.equal(t.count(/sent no|sent snapshots but|was ended/), 0, t.log().join('\n'));
    assert.equal(t.svc.bundledFailed, undefined);
    assert.equal(t.count(NO_COUNTERS_SAID), 1, 'said once');
    const line = t.log().find(l => NO_COUNTERS_SAID.test(l));
    assert.match(line, /bundled helper runs/);
    assert.match(line, /load, per-process figures and memory use are not available/);
    assert.match(line, /GPU list and each GPU's power state are/);
    assert.match(line, /no counter reading within \d+ s of its start/);
    // Every snapshot from then on carries the state, with no load made up.
    const after = t.snaps.slice(at);
    assert.ok(after.length >= 10, `${after.length} snapshots`);
    for (const s of after) {
      assert.strictEqual(s.noCounters, true);
      assert.strictEqual(s.adapters[0].util, null);
    }
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('a counter reading after the no-counters state clears it', async () => {
  const t = noCountersSetup();
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    const h = t.helpers[0];
    h.kill();
    h.killed = 0;
    const at = t.snaps.length;
    h.stdout.write(GPU_PDH);
    assert.ok(await until(() => t.snaps.length > at), t.log().join('\n'));
    const s = t.snaps[t.snaps.length - 1];
    assert.ok(!s.noCounters, 'cleared');
    assert.equal(s.adapters[0].util, 12);
    assert.equal(t.count(/GPU counter readings arrived/), 1, t.log().join('\n'));
    assert.strictEqual(t.svc.child, h);
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('Restart Collector starts over from the no-counters state', async () => {
  const t = noCountersSetup();
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    t.svc.restart();
    assert.ok(await until(() => t.helpers.length === 2), t.log().join('\n'));
    const at = t.snaps.length;
    assert.ok(await until(() => t.snaps.length >= at + 3), t.log().join('\n'));
    // The new helper's snapshots do not carry the old state, until its own limit.
    assert.ok(t.snaps.slice(at, at + 3).every(s => !s.noCounters), 'starts over');
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 2, 5000), t.log().join('\n'));
    assert.equal(t.count(/PowerShell collector started/), 0, t.log().join('\n'));
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('a helper whose counter reading comes after some counter-free snapshots, within the limit, is kept without a state', async () => {
  const t = limited('bundled');
  t.svc.counterReadingMs = 1000;
  const ok = fakeChild();
  // The second limit is 2 s from the start; the counter reading comes after about 60 ms.
  t.svc.watch(ok, t.svc.epoch, 'bundled helper', 1000);
  ok.stdout.write(DXGI);
  await sleep(30);
  ok.stdout.write(DXGI);
  await sleep(30);
  ok.stdout.write(DXGI + PDH);
  await sleep(2500);
  assert.equal(t.count(/sent no|was ended/), 0, t.log().join('\n'));
  assert.equal(t.count(NO_COUNTERS_SAID), 0, t.log().join('\n'));
  assert.equal(ok.killed, 0);
  assert.strictEqual(t.svc.child, ok);
  assert.ok(t.snaps.every(s => !s.noCounters));
  t.svc.dispose();
});

for (const power of ['D3', 'D0']) {
  test(`no counters: an NVIDIA GPU in ${power} is listed with its power state, and nvidia-smi is not started`, async () => {
    const line = JSON.stringify({ ts: 1, platform: 'windows', source: 'dxgi', processes: [],
      adapters: [{ id: 0, name: 'Example NVIDIA GPU', vendor: 'nvidia', luid: '0x2', power, util: null, engines: {} }] }) + '\n';
    const t = noCountersSetup(line);
    let starts = 0;
    t.svc.nv.start = () => { starts++; };
    try {
      await t.svc.startWindows(t.svc.epoch);
      assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
      const at = t.snaps.length;
      await sleep(1000);
      assert.equal(starts, 0, 'nvidia-smi not started');
      const after = t.snaps.slice(at);
      assert.ok(after.length >= 10, `${after.length} snapshots`);
      for (const s of after) {
        assert.strictEqual(s.noCounters, true);
        assert.equal(s.adapters[0].power, power);
        assert.strictEqual(s.adapters[0].util, null);
        assert.strictEqual(s.adapters[0].sensors, power === 'D0' ? undefined : 'asleep');
      }
    }
    finally {
      t.undo();
      t.svc.dispose();
    }
  });
}

test('no counters: the tooltip and dashboard learn the state at once, not one sample later', async () => {
  // A line every 400 ms; the limit is 1300 ms from the start, 100 ms after the fourth
  // line and 300 ms before the fifth.
  const t = noCountersSetup(GPU_DXGI, 400);
  t.svc.counterReadingMs = 1000;
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    const last = t.snaps[t.snaps.length - 1];
    assert.strictEqual(last.noCounters, true, 'published with the state when it was set');
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('no counters: the state said again after it cleared and came back', async () => {
  const t = noCountersSetup();
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    const h = t.helpers[0];
    h.kill();
    h.stdout.write(GPU_PDH);
    assert.ok(await until(() => t.count(/GPU counter readings arrived/) === 1), t.log().join('\n'));
    // The helper exits; the one started after it has no counters again.
    h.emit('exit', 0);
    assert.ok(await until(() => t.helpers.length === 2, 6000), t.log().join('\n'));
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 2, 5000), t.log().join('\n'));
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('no counters: the state is carried through an automatic restart, and the bundled helper is not marked failed', async () => {
  const t = noCountersSetup();
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    t.helpers[0].kill();
    t.helpers[0].emit('exit', 0);
    assert.ok(t.count(/bundled helper exited \(code 0\); restarting in 3 s/) === 1, t.log().join('\n'));
    assert.equal(t.svc.bundledFailed, undefined);
    assert.ok(await until(() => t.helpers.length === 2, 6000), t.log().join('\n'));
    const at = t.snaps.length;
    assert.ok(await until(() => t.snaps.length >= at + 3), t.log().join('\n'));
    assert.ok(t.snaps.slice(at).every(s => s.noCounters === true));
    await sleep(1000);
    assert.equal(t.count(NO_COUNTERS_SAID), 1, 'not said again while it holds');
    assert.equal(t.helpers[1].killed, 0);
    assert.equal(t.count(/PowerShell collector started/), 0, t.log().join('\n'));
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

for (const how of ['stop', 'dispose']) {
  test(`no counters: after ${how}() nothing is logged or started`, async () => {
    const t = noCountersSetup();
    try {
      await t.svc.startWindows(t.svc.epoch);
      assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
      t.svc[how]();
      const lines = t.log().length;
      await sleep(1500);
      assert.deepStrictEqual(t.log().slice(lines), []);
      assert.equal(t.helpers.length, 1);
      assert.ok(t.helpers[0].killed >= 1);
    }
    finally {
      t.undo();
      t.svc.dispose();
    }
  });
}

test('no counters: a helper that sent one more counter-free line and then nothing is ended one window after the limit', async () => {
  const t = noCountersSetup();
  const hung = fakeChild();
  const { PassThrough } = require('stream');
  hung.stdin = new PassThrough();
  let asked = '';
  hung.stdin.on('data', d => { asked += d; });
  // The second limit is 600 ms from the start. The last line is then about 600 ms old,
  // more than the 300 ms window, so the helper gets one more window and is ended at
  // about 900 ms.
  t.svc.watch(hung, t.svc.epoch, 'bundled helper', 300);
  hung.stdout.write(GPU_DXGI);
  hung.stdout.write(GPU_DXGI);
  try {
    await sleep(750);
    assert.equal(hung.killed, 0, 'not ended at the limit itself');
    assert.ok(await until(() => t.count(/bundled helper sent no counter reading within \d+ ms and was ended/) === 1, 3000), t.log().join('\n'));
    const ms = +/within (\d+) ms and was ended/.exec(t.log().find(l => /and was ended/.test(l)))[1];
    assert.ok(ms >= 880 && ms < 2000, `${ms} ms`);
    assert.equal(hung.killed, 1);
    assert.match(asked, /^sample$/m, 'asked for a sample, and none came');
    assert.equal(t.count(NO_COUNTERS_SAID), 0);
    assert.ok(t.snaps.slice(0, 2).every(s => !s.noCounters));
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});
test('no counters: nvidia-smi left running from before is stopped when the state begins', async () => {
  const t = noCountersSetup();
  let running = true;
  let stops = 0;
  Object.defineProperty(t.svc.nv, 'isRunning', { get: () => running, configurable: true });
  t.svc.nv.stop = () => { stops++; running = false; };
  t.svc.nv.start = () => { running = true; };
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    assert.equal(stops, 1);
    assert.equal(running, false);
    await sleep(500);
    assert.equal(running, false, 'not started again without counter readings');
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('no counters: the log gives the time since the helper started, also after a late limit', async () => {
  const t = noCountersSetup();
  const { performance } = require('perf_hooks');
  let slept = 0;
  t.svc.clock = () => performance.now() + slept;
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.snaps.length >= 3), t.log().join('\n'));
    // A 10 s sleep before the limit: it fires late and waits once more.
    slept = 10000;
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    assert.equal(t.count(/counter-reading limit fired 10 s late/), 1, t.log().join('\n'));
    const line = t.log().find(l => NO_COUNTERS_SAID.test(l));
    assert.match(line, /no counter reading within 1[01] s of its start/);
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('no counters: a helper whose interval was raised after it started is kept, at its new spacing', async () => {
  // As when the window goes to the background in the first minute: lines every 20 ms,
  // then from 100 ms every 700 ms with the interval raised to 700 ms. At the limit (600 ms)
  // the last line is about 500 ms old: more than the 300 ms of the start, within the
  // 1400 ms of two intervals now.
  const t = noCountersSetup();
  const undo = t.undo;
  const helpers = [];
  const restore = spawnAs({ [t.p.exe]: 'custom', [PS_EXE]: 'runs' }, () => {
    const c = fakeChild();
    helpers.push(c);
    setImmediate(() => c.stdout.write(GPU_DXGI));
    let timer = setInterval(() => c.stdout.write(GPU_DXGI), 20);
    setTimeout(() => {
      clearInterval(timer);
      t.svc.conf = { ...t.svc.conf, interval: 700 };
      c.stdout.write(GPU_DXGI);
      timer = setInterval(() => c.stdout.write(GPU_DXGI), 700);
    }, 100);
    const kill = c.kill;
    c.kill = () => { clearInterval(timer); kill(); };
    return c;
  });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1, 5000), t.log().join('\n'));
    await sleep(1500);
    assert.equal(helpers[0].killed, 0, t.log().join('\n'));
    assert.equal(t.count(/was ended/), 0, t.log().join('\n'));
    assert.strictEqual(t.svc.child, helpers[0]);
  }
  finally {
    for (const c of helpers) c.kill();
    restore();
    undo();
    t.svc.dispose();
  }
});

test('no counters: a sleep that ends just before the limit does not end a helper that is still sending', async () => {
  // Lines stop at 300 ms (asleep), the clock jumps 1 s just before the limit at 600 ms,
  // which is under the 5 s that counts as late, and lines resume at 700 ms, within the
  // one more window of 300 ms the helper gets.
  const { performance } = require('perf_hooks');
  const t = refusedSetup();
  t.svc.conf = { ...t.svc.conf, interval: 50 };
  t.svc.counterReadingMs = 300;
  t.svc.firstSnapshotMs = { helper: 300, powershell: 60000 };
  let slept = 0;
  t.svc.clock = () => performance.now() + slept;
  const helpers = [];
  const restore = spawnAs({ [t.p.exe]: 'custom', [PS_EXE]: 'runs' }, () => {
    const c = fakeChild();
    helpers.push(c);
    setImmediate(() => c.stdout.write(GPU_DXGI));
    let timer = setInterval(() => c.stdout.write(GPU_DXGI), 20);
    setTimeout(() => clearInterval(timer), 300);
    setTimeout(() => { slept = 1000; }, 560);
    setTimeout(() => { timer = setInterval(() => c.stdout.write(GPU_DXGI), 20); }, 700);
    const kill = c.kill;
    c.kill = () => { clearInterval(timer); kill(); };
    return c;
  });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1 || t.count(/was ended/) > 0, 5000), t.log().join('\n'));
    await sleep(500);
    assert.equal(t.count(/was ended/), 0, t.log().join('\n'));
    assert.equal(t.count(NO_COUNTERS_SAID), 1, t.log().join('\n'));
    assert.equal(helpers[0].killed, 0);
  }
  finally {
    for (const c of helpers) c.kill();
    restore();
    t.svc.dispose();
  }
});

test('no counters: the state carried over is cleared, without a log line, when the PowerShell collector takes over', async () => {
  const t = refusedSetup();
  t.svc.conf = { ...t.svc.conf, interval: 50 };
  t.svc.counterReadingMs = 300;
  t.svc.firstSnapshotMs = { helper: 300, powershell: 60000 };
  const helpers = [];
  const restore = spawnAs({ [t.p.exe]: 'custom', [PS_EXE]: 'custom' }, () => {
    const c = fakeChild();
    const n = helpers.push(c) - 1;
    if (n === 2) {
      // PowerShell: lines with load, every 30 ms.
      const ps = JSON.stringify({ ts: 1, platform: 'windows', processes: [],
        adapters: [{ id: 0, name: 'Example GPU', vendor: 'intel', integrated: true, util: 5, engines: {} }] }) + '\n';
      setImmediate(() => c.stdout.write(ps));
      c.timer = setInterval(() => c.stdout.write(ps), 30);
    }
    else {
      setImmediate(() => c.stdout.write(GPU_DXGI));
      c.timer = setInterval(() => c.stdout.write(GPU_DXGI), 20);
      // The first helper exits after the state; the next one before its limit.
      setTimeout(() => { clearInterval(c.timer); c.emit('exit', n === 0 ? 0 : 1); }, n === 0 ? 800 : 150);
    }
    return c;
  });
  try {
    await t.svc.startWindows(t.svc.epoch);
    assert.ok(await until(() => t.count(/PowerShell collector started/) === 1, 8000), t.log().join('\n'));
    const at = t.snaps.length;
    assert.ok(await until(() => t.snaps.length >= at + 3), t.log().join('\n'));
    await sleep(200);
    assert.equal(t.count(/readings arrived/), 0, t.log().join('\n'));
    assert.ok(t.snaps.slice(at).every(s => !s.noCounters));
    assert.strictEqual(t.svc.noCounters, false);
  }
  finally {
    for (const c of helpers) clearInterval(c.timer);
    restore();
    t.svc.dispose();
  }
});

test('a helper ended after a late limit reports the time it really waited', async () => {
  const { performance } = require('perf_hooks');
  const t = limited('bundled');
  let slept = 0;
  t.svc.clock = () => performance.now() + slept;
  const hung = fakeChild();
  t.svc.watch(hung, t.svc.epoch, 'bundled helper', 100);
  hung.stdout.write(DXGI);
  await sleep(50);
  // A 10 s sleep before the second limit (200 ms): it fires late and waits once more.
  slept = 10000;
  assert.ok(await until(() => t.count(/sent no counter reading within/) === 1, 3000), t.log().join('\n'));
  assert.equal(t.count(/counter-reading limit fired 10 s late/), 1, t.log().join('\n'));
  assert.match(t.log().find(l => /sent no counter reading within/.test(l)), /within 10 s and was ended/);
  t.svc.dispose();
});

/**
 * A stand-in for gpumon.exe's sampling loop with one difference that matters here: a new
 * `interval` does not cut a pending wait short, so a test can keep a helper in a long wait.
 * (gpumon.exe works out its wait again from each new interval.) `sample` (when answered)
 * gives a line at once. From silentFrom ms until silentUntil ms the loop sends nothing, but
 * `sample` is still answered unless answersSample is false.
 */
function helperLike(c, startMs, { answersSample = true, silentFrom = Infinity, silentUntil = Infinity } = {}) {
  const { PassThrough } = require('stream');
  c.stdin = new PassThrough();
  const t0 = Date.now();
  let iv = startMs;
  let timer;
  const quiet = () => Date.now() - t0 >= silentFrom && Date.now() - t0 < silentUntil;
  const write = () => { if (!quiet()) c.stdout.write(GPU_DXGI); };
  c.stdin.on('data', d => {
    for (const l of String(d).split('\n')) {
      const m = /^interval (\d+)/.exec(l);
      if (m) iv = +m[1];
      if (l === 'sample' && answersSample) setImmediate(() => c.stdout.write(GPU_DXGI));
    }
  });
  setImmediate(() => c.stdout.write(GPU_DXGI));
  const loop = () => { write(); timer = setTimeout(loop, iv); };
  timer = setTimeout(loop, Math.min(iv, 20));
  const kill = c.kill;
  c.kill = () => { clearTimeout(timer); kill(); };
  return c;
}

/** noCountersSetup with helperLike stand-ins. */
function likeSetup(opts) {
  const t = refusedSetup();
  t.svc.conf = { ...t.svc.conf, interval: 50 };
  t.svc.counterReadingMs = 300;
  t.svc.firstSnapshotMs = { helper: 300, powershell: 60000 };
  const helpers = [];
  const undo = spawnAs({ [t.p.exe]: 'custom', [PS_EXE]: 'runs' }, () => {
    const c = helperLike(fakeChild(), t.svc.intervalMs, opts);
    helpers.push(c);
    return c;
  });
  return { ...t, helpers, undo };
}

test('no counters: a helper whose interval went up and came back down before the limit is kept', async () => {
  // Focused at 50 ms, in the background from 100 ms (3 s interval), focused again at 450 ms.
  // The stand-in (helperLike) keeps its pending wait for the 3 s interval when the interval
  // comes back down, so at the limit (600 ms) it is still waiting, and the window there is
  // 300 ms again: it is asked for a sample and answers. (gpumon.exe works out its wait again
  // from each new interval.)
  const t = likeSetup();
  t.svc.conf = { ...t.svc.conf, slowInterval: 3000 };
  try {
    await t.svc.startWindows(t.svc.epoch);
    await sleep(100);
    t.svc.setMode('slow');
    await sleep(350);
    t.svc.setMode('normal');
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1 || t.count(/was ended/) > 0, 5000), t.log().join('\n'));
    await sleep(1000);
    assert.equal(t.count(/was ended/), 0, t.log().join('\n'));
    assert.equal(t.count(NO_COUNTERS_SAID), 1);
    assert.equal(t.helpers.length, 1);
    assert.equal(t.helpers[0].killed, 0);
    assert.strictEqual(t.svc.noCounters, true);
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});

test('no counters: after a late limit, a helper silent since the sleep is asked for a sample and kept', async () => {
  // Lines stop at 300 ms; the clock jumps 10 s at 400 ms, so the limit (600 ms) fires late
  // and waits once more. The last line is then about 10 s old, the extra window starts,
  // and the helper, still in its wait, answers the sample.
  const { performance } = require('perf_hooks');
  const t = likeSetup({ silentFrom: 300 });
  let slept = 0;
  t.svc.clock = () => performance.now() + slept;
  try {
    await t.svc.startWindows(t.svc.epoch);
    await sleep(400);
    slept = 10000;
    assert.ok(await until(() => t.count(NO_COUNTERS_SAID) === 1 || t.count(/was ended/) > 0, 5000), t.log().join('\n'));
    assert.equal(t.count(/counter-reading limit fired 10 s late/), 1, t.log().join('\n'));
    await sleep(500);
    assert.equal(t.count(/was ended/), 0, t.log().join('\n'));
    assert.equal(t.helpers[0].killed, 0);
  }
  finally {
    t.undo();
    t.svc.dispose();
  }
});
