'use strict';
// Inside WSL: the processes holding /dev/dxg, read from /proc (DxgScanner in src/wsl.ts),
// and how the Linux process table uses them. Every test reads a fake /proc made here,
// never the real one, and the fake PIDs are above pid_max, so none can exist. Nothing
// here ends a process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const path = require('path');
const { performance } = require('perf_hooks');
const { service, extension, fakeSmi, sleep, OUT } = require('./support/load');
const stub = require('./support/vscode');

// Symbolic links for the fake fd entries: not on Windows, where making them can need
// rights the tests do not have. The scan itself only runs inside WSL, which is Linux.
const NO_LINKS = process.platform === 'win32' && 'the fake /proc is made of symbolic links';
const LINUX = process.platform === 'linux';
const smi = LINUX ? fakeSmi() : undefined;

const BASE = 4194400;
const DEV = '/dev/dxg';

/**
 * A fake /proc. procs: { pid: { comm, cmdline, start, fds: [targets], exe, unreadable } }.
 * cmdline is an array of arguments, joined with NUL as the kernel does.
 */
function fakeProc(procs, release = '6.0.0-microsoft-standard-WSL2') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-proc-'));
  fs.mkdirSync(path.join(root, 'sys', 'kernel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sys', 'kernel', 'osrelease'), release + '\n');
  // Entries of the real /proc that are not processes.
  fs.mkdirSync(path.join(root, 'self'));
  fs.writeFileSync(path.join(root, 'uptime'), '1 1\n');
  for (const [pid, p] of Object.entries(procs)) {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'comm'), (p.comm ?? 'proc') + '\n');
    fs.writeFileSync(path.join(dir, 'cmdline'), (p.cmdline ?? []).map(a => a + '\0').join(''));
    // Field 22 is the start time; the name may hold spaces and parentheses.
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${p.comm ?? 'proc'}) S 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 ${p.start ?? 1000} 1000 100\n`);
    if (p.exe) {
      fs.symlinkSync(p.exe, path.join(dir, 'exe'));
    }
    (p.fds ?? []).forEach((target, fd) => fs.symlinkSync(target, path.join(dir, 'fd', String(fd))));
    if (p.unreadable) {
      fs.chmodSync(path.join(dir, 'fd'), 0);
    }
  }
  return root;
}

function remove(root) {
  for (const d of fs.readdirSync(root)) {
    try { fs.chmodSync(path.join(root, d, 'fd'), 0o755); } catch { /* not a process */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
}

function scanner(root, set = {}) {
  const { DxgScanner } = require(path.join(OUT, 'wsl.js'));
  const s = new DxgScanner();
  Object.assign(s, { root, dev: DEV, inside: true }, set);
  return s;
}

/** Every path the scan opens, reads or lists, by the fs call that did it. */
function watchFs() {
  const seen = [];
  const names = ['readFileSync', 'openSync', 'readlinkSync', 'readdirSync', 'statSync'];
  const orig = {};
  for (const n of names) {
    orig[n] = fs[n];
    fs[n] = function (p, ...rest) {
      seen.push([n, String(p)]);
      return orig[n].call(this, p, ...rest);
    };
  }
  return { seen, restore: () => Object.assign(fs, orig) };
}

const filler = (n) => Array.from({ length: n }, (_, i) => i % 3 ? `socket:[${1000 + i}]` : '/dev/null');

test('a process holding /dev/dxg among hundreds of files is listed by name, without GPU figures', { skip: NO_LINKS }, async () => {
  const fds = filler(400);
  fds[300] = DEV;
  const root = fakeProc({
    [BASE + 1]: { comm: 'python3', cmdline: ['/usr/bin/python3', 'train.py', '--token=secret'], start: 4410, fds, exe: '/usr/bin/python3.12' },
    [BASE + 2]: { comm: 'bash', cmdline: ['bash'], fds: filler(5) },
    [BASE + 3]: { comm: 'ollama', cmdline: ['/usr/local/bin/ollama', 'serve', '--key', 'k'], start: 5000, fds: ['/dev/null', DEV], exe: '/usr/local/bin/ollama' }
  });
  try {
    const rows = await scanner(root).scan();
    assert.deepEqual(rows, [
      { pid: BASE + 1, name: 'python3', title: 'python3', detail: 'train.py', path: '/usr/bin/python3.12', util: null, memMB: null, sharedMB: null, gpu: null, start: '4410' },
      { pid: BASE + 3, name: 'ollama', title: 'ollama', detail: 'serve', path: '/usr/local/bin/ollama', util: null, memMB: null, sharedMB: null, gpu: null, start: '5000' }
    ]);
  }
  finally {
    remove(root);
  }
});

test('the walk stops at the first /dev/dxg link and reads nothing else of processes without one', { skip: NO_LINKS }, async () => {
  const fds = filler(200);
  fds[10] = DEV;
  fds[20] = DEV;
  const root = fakeProc({
    [BASE + 1]: { comm: 'holder', fds },
    [BASE + 2]: { comm: 'other', cmdline: ['other', '--x'], fds: filler(50) }
  });
  const w = watchFs();
  let rows;
  try {
    rows = await scanner(root).scan();
  }
  finally {
    w.restore();
  }
  try {
    assert.deepEqual(rows.map(r => r.pid), [BASE + 1]);
    // The fake fd directory may list its entries in any order; /proc lists them by number.
    const links = w.seen.filter(([n, p]) => n === 'readlinkSync' && p.includes(`/${BASE + 1}/fd/`)).map(([, p]) => fds[Number(path.basename(p))]);
    assert.deepEqual(links.filter(l => l === DEV), [DEV], 'not one /dev/dxg link read');
    assert.equal(links[links.length - 1], DEV, 'links read after the first /dev/dxg');
    const other = w.seen.filter(([n, p]) => p.includes(`/${BASE + 2}/`) && n !== 'readlinkSync' && n !== 'readdirSync' && !(n === 'statSync' && p.endsWith('/fd')));
    assert.deepEqual(other, [], 'comm, cmdline, stat or exe read of a process without /dev/dxg');
  }
  finally {
    remove(root);
  }
});

/** Make the first readlink in dir/fd fail with code; the others read as usual. */
function failFirstLink(dir, code) {
  const orig = fs.readlinkSync;
  let failed = false;
  fs.readlinkSync = function (p, ...rest) {
    if (!failed && String(p).startsWith(dir + '/fd/')) {
      failed = true;
      throw Object.assign(new Error(`${code}: ${p}`), { code });
    }
    return orig.call(this, p, ...rest);
  };
  return () => { fs.readlinkSync = orig; };
}

test('a file closed between the list and its link is passed over; any other failed link ends the process', { skip: NO_LINKS }, async () => {
  // Two links to the device, so the one read second is found if the walk goes on.
  const root = fakeProc({ [BASE + 1]: { comm: 'holder', start: 77, fds: [DEV, DEV] } });
  try {
    for (const [code, listed] of [['ENOENT', true], ['EINVAL', false], ['EACCES', false]]) {
      const undo = failFirstLink(`${root}/${BASE + 1}`, code);
      let rows;
      try {
        rows = await scanner(root).scan();
      }
      finally {
        undo();
      }
      assert.deepEqual(rows.map(r => r.pid), listed ? [BASE + 1] : [], code);
    }
  }
  finally {
    remove(root);
  }
});

test('a process whose files may not be read ends at once, and the others are still found', { skip: (NO_LINKS || (process.getuid?.() === 0 && 'root reads every directory')) }, async () => {
  const root = fakeProc({
    [BASE + 1]: { comm: 'theirs', fds: [DEV], unreadable: true },
    [BASE + 2]: { comm: 'mine', fds: ['/dev/null', DEV] }
  });
  const w = watchFs();
  let rows;
  try {
    rows = await scanner(root).scan();
  }
  finally {
    w.restore();
  }
  try {
    assert.deepEqual(rows.map(r => r.name), ['mine']);
    const theirs = w.seen.filter(([, p]) => p.includes(`/${BASE + 1}/`));
    assert.deepEqual(theirs.map(([n]) => n), ['statSync', 'readdirSync'], 'only the size and the refused list of its fd directory');
  }
  finally {
    remove(root);
  }
});

test("as root with the lookup on 'user', other users' processes are not read", { skip: NO_LINKS }, async () => {
  const root = fakeProc({ [BASE + 1]: { comm: 'theirs', fds: [DEV] } });
  try {
    // The fake files belong to whoever runs the test; a scanner that is root (uid 0)
    // takes them for another user's unless it is that user.
    const mine = process.getuid?.() ?? 1000;
    if (mine !== 0) {
      assert.deepEqual(await scanner(root, { uid: 0, lookup: 'user' }).scan(), []);
      assert.equal((await scanner(root, { uid: 0, lookup: 'root' }).scan()).length, 1);
    }
    assert.equal((await scanner(root, { uid: mine, lookup: 'user' }).scan()).length, 1);
  }
  finally {
    remove(root);
  }
});

/**
 * Report a larger fd folder for pid than FD_LIST_MAX, as the kernel gives a process with
 * that many files, and record the folder handles opened and closed.
 */
function bigFd(root, ...pids) {
  const { FD_LIST_MAX } = require(path.join(OUT, 'wsl.js'));
  return sizedFd(FD_LIST_MAX + 1, root, ...pids);
}

/** As bigFd, with the size the fd folders' stat gives (0 on kernels before 6.2). */
function sizedFd(size, root, ...pids) {
  const orig = { statSync: fs.statSync, opendirSync: fs.opendirSync, readdirSync: fs.readdirSync };
  const log = { opened: 0, closed: 0, listed: 0 };
  const big = new Set(pids.map(pid => path.join(root, String(pid), 'fd')));
  fs.statSync = function (p, ...rest) {
    const st = orig.statSync.call(this, p, ...rest);
    return big.has(String(p)) ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size }) : st;
  };
  fs.readdirSync = function (p, ...rest) {
    if (big.has(String(p))) {
      log.listed++;
    }
    return orig.readdirSync.call(this, p, ...rest);
  };
  fs.opendirSync = function (p, ...rest) {
    const d = orig.opendirSync.call(this, p, ...rest);
    if (big.has(String(p))) {
      log.opened++;
      const close = d.closeSync.bind(d);
      d.closeSync = () => { log.closed++; return close(); };
    }
    return d;
  };
  return { log, restore: () => Object.assign(fs, orig) };
}

test('a process with more files than FD_LIST_MAX is read entry by entry, yielding within its list, and its folder is closed', { skip: NO_LINKS }, async () => {
  // BASE + 1 holds no device, so its whole list is read; BASE + 2 holds it among many.
  const holder = filler(3000);
  holder[1500] = DEV;
  const root = fakeProc({ [BASE + 1]: { comm: 'many', start: 9, fds: filler(3000) }, [BASE + 2]: { comm: 'holder', start: 10, fds: holder } });
  try {
    // With a 0 ms slice the walk yields every 32 entries of BASE + 1's list.
    let b = bigFd(root, BASE + 1, BASE + 2);
    let turns = 0;
    let rows;
    try {
      const s = scanner(root, { sliceMs: 0 });
      const p = s.scan();
      let done = false;
      p.then(() => { done = true; });
      while (!done) {
        turns++;
        await new Promise(r => setImmediate(r));
      }
      rows = await p;
    }
    finally {
      b.restore();
    }
    assert.deepEqual(rows.map(r => r.pid), [BASE + 2]);
    assert.deepEqual(b.log, { opened: 2, closed: 2, listed: 0 }, 'one handle each, closed; no list read in one call');
    assert.ok(turns >= Math.floor(3000 / 32), `other code ran ${turns} times during the scan`);
    // Aborted in the middle of that list: nothing is returned and the handle is closed.
    b = bigFd(root, BASE + 1);
    try {
      const s = scanner(root, { sliceMs: 0 });
      const p = s.scan();
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setImmediate(r));
      }
      assert.equal(b.log.opened, 1, 'the list is being read');
      s.abort();
      assert.equal(await p, undefined);
    }
    finally {
      b.restore();
    }
    assert.deepEqual(b.log, { opened: 1, closed: 1, listed: 0 });
  }
  finally {
    remove(root);
  }
});

test('a process that exits during the scan is left out, wherever the scan was', { skip: NO_LINKS }, async () => {
  const procs = {};
  for (let k = 1; k <= 7; k++) {
    procs[BASE + k] = { comm: `p${k}`, fds: ['/dev/null', DEV], start: 100 + k };
  }
  const root = fakeProc(procs);
  // Each of these processes exits at one step: before its fd directory is opened, between
  // listing and reading a link, before comm, before cmdline, and before stat.
  const exitAt = {
    [BASE + 1]: ['readdirSync', '/fd'],
    [BASE + 2]: ['readlinkSync', '/fd/1'],
    [BASE + 3]: ['readFileSync', '/comm'],
    [BASE + 4]: ['openSync', '/cmdline'],
    [BASE + 5]: ['readFileSync', '/stat'],
    [BASE + 6]: ['statSync', '/fd']
  };
  const orig = {};
  for (const n of ['readdirSync', 'readlinkSync', 'readFileSync', 'openSync', 'statSync']) {
    orig[n] = fs[n];
    fs[n] = function (p, ...rest) {
      for (const [pid, [call, tail]] of Object.entries(exitAt)) {
        if (call === n && String(p) === path.join(root, pid) + tail) {
          // The process is gone: its whole directory, as the kernel takes it away.
          fs.rmSync(path.join(root, pid), { recursive: true, force: true });
        }
      }
      return orig[n].call(this, p, ...rest);
    };
  }
  let rows;
  try {
    rows = await scanner(root).scan();
  }
  finally {
    Object.assign(fs, orig);
    remove(root);
  }
  assert.deepEqual(rows.map(r => r.pid), [BASE + 7]);
});

test('kernel threads (no files, no command line, no program) are not listed or read further', { skip: NO_LINKS }, async () => {
  const root = fakeProc({
    [BASE + 1]: { comm: 'kworker/0:1', fds: [] },
    [BASE + 2]: { comm: 'app', fds: [DEV] }
  });
  const w = watchFs();
  let rows;
  try {
    rows = await scanner(root, { lookup: 'root' }).scan();
  }
  finally {
    w.restore();
  }
  try {
    assert.deepEqual(rows.map(r => r.name), ['app']);
    assert.deepEqual(w.seen.filter(([, p]) => p.includes(`/${BASE + 1}/`)).map(([n]) => n), ['statSync', 'readdirSync']);
  }
  finally {
    remove(root);
  }
});

test('names with control characters and very long names follow the rules of the wsl.exe rows', { skip: NO_LINKS }, async () => {
  const long = 'x'.repeat(300);
  const root = fakeProc({
    [BASE + 1]: { comm: 'evil\tname\u001b[31m', cmdline: ['evil', 'serve\nP\t1\t2\tforged'], fds: [DEV] },
    [BASE + 2]: { comm: long, cmdline: ['/usr/bin/python3', `/srv/${long}.py`, '--password=hunter2'], fds: [DEV] },
    [BASE + 3]: { comm: 'node', cmdline: ['node', '-e', 'x'.repeat(100000)], fds: [DEV] }
  });
  try {
    const rows = await scanner(root).scan();
    const { WslResolver } = require(path.join(OUT, 'wsl.js'));
    const w = new WslResolver(() => { });
    assert.equal(rows[0].name, 'evil name [31m');
    assert.ok(!/[\u0000-\u001f]/.test(JSON.stringify(rows.map(r => [r.name, r.detail]))), 'a control character got through');
    // The name is cut at 64 characters, the detail at 60, and no further argument is shown.
    assert.equal(rows[1].name, 'x'.repeat(64));
    // The script's name was cut with the command line, so it has no extension left: no detail.
    assert.equal(rows[1].detail, null);
    assert.ok(!rows.some(r => /hunter2|forged/.test(`${r.name} ${r.detail}`)));
    // The same answer as a wsl.exe row with the same comm and command line.
    const viaShell = w.parse(`P\t${BASE + 2}\t1000\t${long.slice(0, 64)}\t/usr/bin/python3 /srv/${long}.py --password=hunter2`)[0];
    assert.deepEqual([rows[1].name, rows[1].detail], [viaShell.name, viaShell.detail]);
    // A command line of 100 KB is read only in part.
    assert.equal(rows[2].name, 'node');
  }
  finally {
    remove(root);
  }
});

test("with the lookup 'off' nothing is read at all", { skip: NO_LINKS }, async () => {
  const root = fakeProc({ [BASE + 1]: { comm: 'app', fds: [DEV] } });
  const w = watchFs();
  let rows;
  try {
    rows = await scanner(root, { lookup: 'off' }).scan();
  }
  finally {
    w.restore();
  }
  remove(root);
  assert.equal(rows, undefined);
  assert.deepEqual(w.seen, []);
});

test('a second scan while one runs is skipped, and a scan aborted midway returns nothing', { skip: NO_LINKS }, async () => {
  const procs = {};
  for (let k = 1; k <= 60; k++) {
    procs[BASE + k] = { comm: `p${k}`, fds: k % 7 ? filler(20) : [DEV] };
  }
  const root = fakeProc(procs);
  try {
    // A slice of 0 ms yields after every process.
    const s = scanner(root, { sliceMs: 0 });
    const first = s.scan();
    assert.equal(s.busy, true);
    assert.equal(await s.scan(), undefined, 'a second scan ran over the first');
    assert.equal((await first).length, 8);
    assert.equal(s.busy, false);
    const again = s.scan();
    await new Promise(r => setImmediate(r));
    s.abort();
    assert.equal(await again, undefined);
    assert.equal((await s.scan()).length, 8, 'a scan after an aborted one');
  }
  finally {
    remove(root);
  }
});

test('the scan never holds the event loop much longer than its slice', { skip: NO_LINKS }, async () => {
  const procs = {};
  for (let k = 1; k <= 150; k++) {
    // 149 has 2000 files and no /dev/dxg, so all its links are read whatever the order.
    procs[BASE + k] = { comm: `p${k}`, fds: k === 150 ? [...filler(2000), DEV] : k === 149 ? filler(2000) : filler(30) };
  }
  const root = fakeProc(procs);
  /** Scans once; returns the rows, the turns other code got meanwhile, and the longest gap. */
  const measured = async (s) => {
    let longest = 0;
    let turns = 0;
    let last = performance.now();
    let on = true;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      turns++;
      if (on) {
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    const rows = await s.scan();
    on = false;
    return { rows, turns, longest };
  };
  try {
    // Checks come before each process and every 32 links. With a slice of 0 ms each
    // check yields, so other code gets a turn at least that often: counted, not timed.
    const every = await measured(scanner(root, { sliceMs: 0 }));
    assert.deepEqual(every.rows.map(r => r.pid), [BASE + 150]);
    // 150 processes, plus 62 checks in the list of 2000 links of process 149.
    assert.ok(every.turns >= 150 + 62, `${every.turns} turns`);
    // With the real slice of 2 ms, a loose bound in time, far above a slice and a GC pause.
    const real = await measured(scanner(root, { sliceMs: 2 }));
    assert.deepEqual(real.rows.map(r => r.pid), [BASE + 150]);
    assert.ok(real.longest < 250, `longest slice ${real.longest.toFixed(1)} ms`);
  }
  finally {
    remove(root);
  }
});

test('inside WSL is /dev/dxg plus a WSL kernel or WSL_DISTRO_NAME', { skip: NO_LINKS }, () => {
  const { DxgScanner } = require(path.join(OUT, 'wsl.js'));
  const wslRoot = fakeProc({});
  const plainRoot = fakeProc({}, '6.0.0-generic');
  const dev = path.join(wslRoot, 'dxg');
  fs.writeFileSync(dev, '');
  const saved = process.env.WSL_DISTRO_NAME;
  delete process.env.WSL_DISTRO_NAME;
  try {
    const at = (root, d) => Object.assign(new DxgScanner(), { root, dev: d }).isInside();
    assert.equal(at(wslRoot, dev), LINUX);
    assert.equal(at(wslRoot, path.join(wslRoot, 'none')), false);
    assert.equal(at(plainRoot, dev), false);
    process.env.WSL_DISTRO_NAME = 'Test';
    assert.equal(at(plainRoot, dev), LINUX);
  }
  finally {
    if (saved === undefined) {
      delete process.env.WSL_DISTRO_NAME;
    }
    else {
      process.env.WSL_DISTRO_NAME = saved;
    }
    remove(wslRoot);
    remove(plainRoot);
  }
});

// ---------------------------------------------------------------- the Linux process table

const made = [];
test.after(() => {
  for (const svc of made) {
    svc.dispose();
  }
});

/** A service on the Linux poll backend whose /proc scan reads root, as inside WSL. */
function make(root, config = {}) {
  const mod = service();
  for (const [k, v] of Object.entries({ pollIntervalMs: 500, unfocusedPollIntervalMs: 1000, ...config })) {
    mod.vscode.config.set(k, v);
  }
  const svc = new mod.GpuService(stub.context(path.join(__dirname, '..')));
  made.push(svc);
  Object.assign(svc.dxg ?? {}, { root, dev: DEV, inside: true });
  const snaps = [];
  svc.onSnapshot(s => snaps.push(s));
  return { svc, snaps, mod };
}

async function until(cond, ms) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) {
    await sleep(10);
  }
}

test('inside WSL the table lists the /dev/dxg holders, and nvidia-smi rows win for the same PID', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  smi.apps([`${BASE + 1}, /usr/bin/python3, 2048`]);
  const root = fakeProc({
    [BASE + 1]: { comm: 'python3', cmdline: ['python3', 'train.py'], fds: [DEV], start: 7 },
    [BASE + 2]: { comm: 'ollama', cmdline: ['ollama', 'serve'], fds: [DEV], start: 8 }
  });
  const { svc, snaps } = make(root);
  try {
    svc.start();
    // The table is shown once nvidia-smi gives readings, so its first read includes
    // nvidia-smi's compute processes.
    await until(() => snaps.some(s => s.adapters.length), 4000);
    svc.setProcessDetail(true, true);
    await until(() => snaps.some(s => s.processes.length === 2), 4000);
    const last = snaps.filter(s => s.processes.length).pop();
    assert.deepEqual(last?.processes.map(p => [p.pid, p.name, p.memMB, p.util]), [
      [BASE + 1, 'python3', 2048, null],
      [BASE + 2, 'ollama', null, null]
    ]);
  }
  finally {
    svc.dispose();
    smi.apps([]);
    remove(root);
  }
});

test('inside WSL the holders are listed without nvidia-smi readings too, and nvidia-smi is not asked for processes then', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const root = fakeProc({ [BASE + 1]: { comm: 'directml-app', cmdline: ['python3', 'infer.py'], fds: [DEV], start: 7 } });
  process.env.FAKE_SMI_SILENT = '1';
  const before = smi.starts().length;
  try {
    for (const lookup of ['user', 'off']) {
      const { svc, snaps } = make(root, { 'wsl.processLookup': lookup });
      try {
        svc.start();
        svc.setProcessDetail(true, true);
        await until(() => snaps.some(s => s.processes.length), lookup === 'off' ? 1500 : 4000);
        assert.ok(snaps.every(s => !s.adapters.length), 'nvidia-smi gave no readings');
        if (lookup === 'off') {
          assert.ok(snaps.every(s => !s.processes.length), 'listed with the lookup off');
        }
        else {
          assert.deepEqual(snaps.filter(s => s.processes.length).pop()?.processes.map(p => [p.pid, p.name, p.detail]), [[BASE + 1, 'directml-app', 'infer.py']]);
        }
      }
      finally {
        svc.dispose();
      }
    }
    const queries = smi.starts().slice(before).filter(l => /query-compute-apps/.test(l));
    assert.deepEqual(queries, [], 'nvidia-smi asked for compute processes without readings');
  }
  finally {
    delete process.env.FAKE_SMI_SILENT;
    remove(root);
  }
});

test("with the lookup 'off' only nvidia-smi's rows are listed", { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  smi.apps([`${BASE + 1}, /usr/bin/python3, 2048`]);
  const root = fakeProc({ [BASE + 2]: { comm: 'ollama', fds: [DEV] } });
  const { svc, snaps } = make(root, { 'wsl.processLookup': 'off' });
  try {
    svc.start();
    svc.setProcessDetail(true, true);
    await until(() => snaps.some(s => s.processes.length), 4000);
    await sleep(700);
    assert.ok(snaps.some(s => s.processes.length), 'no process rows');
    assert.ok(snaps.every(s => s.processes.every(p => p.pid === BASE + 1)), 'a /dev/dxg holder was listed with the lookup off');
  }
  finally {
    svc.dispose();
    smi.apps([]);
    remove(root);
  }
});

test('the scan runs only while the process table is visible, and its rows are let go when it is hidden', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const root = fakeProc({ [BASE + 2]: { comm: 'ollama', fds: [DEV] } });
  const { svc, snaps } = make(root);
  let scans = 0;
  const scan = svc.dxg.scan.bind(svc.dxg);
  svc.dxg.scan = (...a) => {
    scans++;
    return scan(...a);
  };
  try {
    // Status bar only: samples, but no scan.
    svc.start();
    await until(() => snaps.filter(s => s.adapters.length).length >= 3, 4000);
    assert.equal(scans, 0, 'scanned with the dashboard closed');
    // Visible: rows. Hidden in a background tab, then closed: no rows kept, no scans.
    for (const [open, visible] of [[true, false], [false, false]]) {
      svc.setProcessDetail(true, true);
      await until(() => svc.procs.length === 1, 4000);
      assert.equal(svc.procs.length, 1, 'no row while visible');
      svc.setProcessDetail(open, visible);
      assert.equal(svc.procs.length + svc.dxgRows.length, 0, `rows kept with the dashboard ${open ? 'hidden' : 'closed'}`);
      const n = scans;
      const s0 = snaps.length;
      await until(() => snaps.length >= s0 + 3, 4000);
      assert.equal(scans, n, `scanned with the dashboard ${open ? 'hidden' : 'closed'}`);
    }
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('/proc is walked at every second refresh of the list, and the refresh between keeps the rows', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  smi.apps([]);
  const root = fakeProc({ [BASE + 2]: { comm: 'ollama', fds: [DEV] } });
  const { svc } = make(root, { pollIntervalMs: 60000 });
  let scans = 0;
  const scan = svc.dxg.scan.bind(svc.dxg);
  svc.dxg.scan = (...a) => {
    scans++;
    return scan(...a);
  };
  try {
    svc.start();
    await until(() => svc.lastSnapshot?.adapters.length, 4000);
    svc.setProcessDetail(true, true);
    await until(() => svc.procs.length === 1, 4000);
    assert.equal(scans, 1);
    // The next refresh of the list, 5 s later: nvidia-smi is asked again, /proc is not.
    svc.procsAt = 0;
    await svc.pollNow(svc.epoch);
    assert.equal(scans, 1, 'walked /proc at the refresh in between');
    assert.deepEqual(svc.lastSnapshot.processes.map(p => p.pid), [BASE + 2]);
    // 10 s after the walk: walked again.
    svc.procsAt = 0;
    svc.dxgAt -= 10000;
    await svc.pollNow(svc.epoch);
    assert.equal(scans, 2);
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('a window in the background scans only while its dashboard is visible, as the rest of the list is read', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  smi.apps([]);
  const root = fakeProc({ [BASE + 2]: { comm: 'ollama', fds: [DEV] } });
  const { svc } = make(root, { pollIntervalMs: 60000, unfocusedPollIntervalMs: 60000 });
  let scans = 0;
  const scan = svc.dxg.scan.bind(svc.dxg);
  svc.dxg.scan = (...a) => {
    scans++;
    return scan(...a);
  };
  const refresh = async () => {
    svc.procsAt = 0;
    svc.dxgAt -= 10000;
    await svc.pollNow(svc.epoch);
  };
  try {
    svc.start();
    await until(() => svc.lastSnapshot?.adapters.length, 4000);
    // Unfocused, with the dashboard visible on another monitor, say: the table stays live.
    svc.setMode('slow');
    svc.setWatched(true);
    svc.setProcessDetail(true, true);
    await until(() => svc.procs.length === 1, 4000);
    const n = scans;
    await refresh();
    assert.equal(scans, n + 1, 'no scan with the dashboard visible in a background window');
    // Unfocused with the dashboard in a background tab: no scan, no rows.
    svc.setWatched(false);
    svc.setProcessDetail(true, false);
    await refresh();
    assert.equal(scans, n + 1, 'scanned with the dashboard hidden in a background window');
    assert.equal(svc.procs.length + svc.dxgRows.length, 0);
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('hiding the dashboard stops a scan that is running', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const procs = {};
  for (let k = 1; k <= 40; k++) {
    procs[BASE + k] = { comm: `p${k}`, fds: [DEV] };
  }
  const root = fakeProc(procs);
  const { svc } = make(root);
  try {
    svc.dxg.sliceMs = 0;
    svc.setProcessDetail(true, true);
    const running = svc.dxg.scan();
    svc.setProcessDetail(true, false);
    assert.equal(await running, undefined);
    assert.equal(svc.procs.length, 0);
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('a sample while a scan is still running does not start another one', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const procs = {};
  for (let k = 1; k <= 40; k++) {
    procs[BASE + k] = { comm: `p${k}`, fds: [DEV] };
  }
  const root = fakeProc(procs);
  const { svc } = make(root);
  try {
    svc.start();
    await until(() => svc.lastSnapshot?.adapters.length, 4000);
    svc.dxg.sliceMs = 0;
    let reads = 0;
    const read = svc.linuxProcesses.bind(svc);
    svc.linuxProcesses = () => {
      reads++;
      return read();
    };
    // Set directly, so that no sample is started here but the one below.
    svc.wantProcesses = true;
    const running = svc.dxg.scan();
    await svc.pollNow(svc.epoch);
    assert.equal(reads, 0, 'the process list was read again over a running scan');
    assert.equal((await running).length, 40);
    await svc.pollNow(svc.epoch);
    assert.equal(reads, 1, 'not read once the scan had ended');
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

// ---------------------------------------------------------------- End

test("End refuses the VS Code server's node processes when the extension runs inside WSL", { skip: !LINUX && 'reads /proc' }, async () => {
  const r = extension();
  // Paused by hand, so nothing can be ended: the message says which check refused.
  r.vscode.config.set('statusBar.enabled', false);
  r.ext.activate(r.context);
  try {
    await r.vscode.commands.executeCommand('gpuMonitor.togglePause');
    await r.vscode.commands.executeCommand('gpuMonitor.showDashboard');
    const svc = r.context.subscriptions[0];
    const panel = r.vscode.panels[0];
    const end = async (pid, file) => {
      // A start time no process has, so even a check that let it through ends nothing.
      svc.publish({ ts: Date.now(), platform: 'linux', adapters: [], processes: [{ pid, name: 'node', title: 'node', path: file, start: '1', util: null, memMB: null }] });
      r.vscode.messages.length = 0;
      panel.receive({ type: 'kill', pid });
      await sleep(50);
      return r.vscode.messages.map(m => m.text).join('\n');
    };
    // Another process of the server's own node (another extension host, say).
    assert.match(await end(BASE + 1, process.execPath), /will not end .*VS Code itself/);
    // The process that started the parent of this one (as the server starts the
    // extension host), whatever its program.
    const stat = fs.readFileSync(`/proc/${process.ppid}/stat`, 'utf8');
    const grand = parseInt(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1], 10);
    if (grand > 1) {
      assert.match(await end(grand, '/usr/bin/launcher'), /will not end .*VS Code itself/);
    }
    // Any other program goes on to the next check.
    assert.match(await end(BASE + 2, '/usr/local/bin/ollama'), /cannot end .*paused/);
    // Any VS Code server's node, also another window's.
    for (const file of ['/home/u/.vscode-server/bin/0123abcd/node', '/home/u/.vscode-server-insiders/bin/0123abcd/node',
      '/home/u/.vscode/cli/servers/Stable-0123abcd/server/node', '/root/.vscode-server/cli/servers/Stable-0123abcd/server/node',
      // Other editors built on VS Code keep their servers in .<name>-server folders.
      '/home/u/.cursor-server/bin/0123abcd/node', '/home/u/.windsurf-server/bin/0123abcd/node', '/home/u/.vscodium-server/bin/0123abcd/node']) {
      assert.match(await end(BASE + 3, file), /will not end .*a VS Code server/, file);
    }
    for (const file of ['/usr/bin/node', '/home/u/.vscode-server/extensions/x/bin/server', '/home/u/vscode-server/node',
      '/home/u/.cursor-server/bin/0123abcd/node-helper', '/home/u/.server/bin/node']) {
      assert.match(await end(BASE + 3, file), /cannot end .*paused/, file);
    }

  }
  finally {
    r.ext.deactivate();
  }
});

test('names, details and paths carry no controls, separators or direction marks, and no inline code', () => {
  const { procLabel } = require(path.join(OUT, 'wsl.js'));
  const bad = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
  for (const comm of ['evil\u202egpj.exe', 'a\u0085b', 'a\u007fb', 'a\u2066b\u2069', 'a\u200fb', 'a\u2028b', 'a\u009bb']) {
    const l = procLabel(comm, '');
    assert.ok(l && !bad.test(l.name), JSON.stringify(l));
  }
  const detail = (...argv) => procLabel('app', argv.join('\0')).detail;
  // Code given on the command line is never shown.
  assert.equal(detail('python3', '-c', 'import os'), null);
  assert.equal(detail('bash', '-c', 'curl x | sh'), null);
  assert.equal(detail('node', '-e', 'run()'), null);
  assert.equal(detail('node', '--eval=run()'), null);
  assert.equal(detail('node', '--eval', 'run()'), null);
  assert.equal(detail('node', '-p', '1'), null);
  assert.equal(detail('node', '--print', '1'), null);
  // Also among other one-letter options.
  assert.equal(detail('bash', '-lc', 'curl x'), null);
  assert.equal(detail('node', '-pe', 'process.env.X'), null);
  assert.equal(detail('python3', '-uc', 'import os'), null);
  assert.equal(detail('sh', '-ec', 'run'), null);
  // Also when the code is itself a file name: it is what -c runs, not the script.
  assert.equal(detail('bash', '-lc', 'run.sh'), null);
  assert.equal(detail('node', '-pe', 'x.js'), null);
  assert.equal(detail('python3', '-u', 'train.py'), 'train.py');
  // An interpreter's detail is a script file name with an extension, or a module after
  // -m: never code given after -E or -r, and never an option's argument.
  assert.equal(detail('perl', '-E', 'say 1'), null);
  assert.equal(detail('perl', '-E', 'print'), null);
  assert.equal(detail('perl', '-lE', 'x.pl'), null);
  assert.equal(detail('php', '-r', 'echo 1;'), null);
  assert.equal(detail('php', '-r', 'phpinfo'), null);
  assert.equal(detail('julia', '-E', '1.5'), null);
  assert.equal(detail('julia', '-E', 'x.y'), null);
  assert.equal(detail('python3', '-W', 'ignore', 'app.py'), 'app.py');
  assert.equal(detail('node', '-r', 'dotenv/config', 'server.js'), 'server.js');
  assert.equal(detail('perl', '-w', 'run.pl', '--key', 'secret'), 'run.pl');
  assert.equal(detail('bash', 'myscript'), null);
  assert.equal(detail('node', 'server'), null);
  assert.equal(detail('python3', '-W', 'ignore'), null);
  // Only the interpreters whose -E or -r takes code or a library pass its argument over.
  assert.equal(detail('java', '-jar', 'app.jar'), 'app.jar');
  assert.equal(detail('python3', '-E', 'app.py'), 'app.py');
  assert.equal(detail('ruby', '-r', 'json', 'app.rb'), 'app.rb');
  assert.equal(detail('php', '-r', 'x.php'), null);
  assert.equal(detail('node', '-r', 'x.js', 'app.js'), 'app.js');
  // Other programs keep their leading sub-command.
  assert.equal(procLabel('ollama', 'ollama\0serve').detail, 'serve');
  // A detail is a file or module name, or nothing.
  assert.equal(detail('python3', '-u', '/srv/app/train.py', '--key=k'), 'train.py');
  assert.equal(detail('python3', '-m', 'http.server', '8000'), '-m http.server');
  assert.equal(detail('python3', '-m', 'os;x'), null);
  assert.equal(detail('ruby', 'key=secret'), null);
  // The direction mark becomes a space, and a file name with a space is no script name.
  assert.equal(detail('python3', '/srv/a\u202egpj.py'), null);
});

test('the dashboard\'s row title and the End dialog show a path or name without those characters', { skip: !LINUX && 'reads /proc' }, async () => {
  const webview = require('./support/webview');
  const r = extension();
  r.vscode.config.set('statusBar.enabled', false);
  r.ext.activate(r.context);
  try {
    await r.vscode.commands.executeCommand('gpuMonitor.togglePause');
    await r.vscode.commands.executeCommand('gpuMonitor.showDashboard');
    const svc = r.context.subscriptions[0];
    const panel = r.vscode.panels[0];
    const view = webview.load(panel.webview.html);
    svc.publish({ ts: Date.now(), platform: 'linux', procDetail: true, adapters: [], processes: [
      { pid: BASE + 1, name: 'evil\u202egpj', title: 'evil\u202egpj', path: '/srv/a\u202e\u2066\nb/evil', start: '1', util: null, memMB: null }] });
    for (const msg of panel.posted) {
      view.send(msg);
    }
    const html = view.procs();
    assert.match(html, /title="\/srv\/a {3}b\/evil"/);
    assert.ok(!/[\u202e\u2066\n]/.test(/title="[^"]*"/.exec(html)[0]));
    r.vscode.messages.length = 0;
    panel.receive({ type: 'kill', pid: BASE + 1 });
    await sleep(50);
    const text = r.vscode.messages.map(m => m.text).join('\n');
    assert.match(text, /evil gpj \(PID/);
    assert.ok(!/[\u202e]/.test(text), text);
  }
  finally {
    r.ext.deactivate();
  }
});

test('an abort stops the walk itself, not only its answer, between processes and within one', { skip: NO_LINKS }, async () => {
  // Few files each: the walk yields between processes. Many files each: it yields
  // within a process's list, and must stop there too, not at the end of that list.
  for (const files of [8, 300]) {
    const procs = {};
    for (let k = 1; k <= 120; k++) {
      procs[BASE + k] = { comm: `p${k}`, fds: filler(files) };
    }
    const root = fakeProc(procs);
    const w = watchFs();
    try {
      const s = scanner(root, { sliceMs: 0 });
      const p = s.scan();
      // Until the walk is in the middle of a list: past the first process, and (with many
      // files) about 100 links into the second.
      const links = () => w.seen.filter(([n]) => n === 'readlinkSync').length;
      while (links() < (files === 8 ? 50 : files + 100)) {
        await new Promise(r => setImmediate(r));
      }
      const at = w.seen.length;
      s.abort();
      assert.equal(await p, undefined);
      // At most what one slice was already doing when the abort came.
      assert.ok(w.seen.length - at <= 40, `${files} files each: ${w.seen.length - at} reads after the abort`);
      assert.ok(at < 120 * (files + 2) / 2, 'the abort came early in the walk');
    }
    finally {
      w.restore();
      remove(root);
    }
  }
});

test('an abort that comes after the walk\'s last read still drops the answer', { skip: NO_LINKS }, async () => {
  const root = fakeProc({ [BASE + 1]: { comm: 'holder', start: 5, fds: [DEV] } });
  const s = scanner(root, { sliceMs: 1000 });
  const orig = fs.readlinkSync;
  // The abort is queued while the walk reads the device link, so it runs after the walk
  // has returned its list and before the rows are handed back.
  fs.readlinkSync = function (p, ...rest) {
    const link = orig.call(this, p, ...rest);
    if (link === DEV) {
      queueMicrotask(() => s.abort());
    }
    return link;
  };
  try {
    assert.equal(await s.scan(), undefined);
  }
  finally {
    fs.readlinkSync = orig;
    remove(root);
  }
  // Without the abort the same scan lists the process.
  const again = fakeProc({ [BASE + 1]: { comm: 'holder', start: 5, fds: [DEV] } });
  try {
    assert.deepEqual((await scanner(again).scan()).map(r => r.pid), [BASE + 1]);
  }
  finally {
    remove(again);
  }
});

test('changing the lookup drops a scan that is running', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const procs = {};
  for (let k = 1; k <= 300; k++) {
    procs[BASE + k] = { comm: `p${k}`, fds: k === 300 ? [DEV] : filler(40), start: k };
  }
  const root = fakeProc(procs);
  const { svc, mod } = make(root);
  svc.dxg.sliceMs = 0;
  const scans = [];
  const scan = svc.dxg.scan.bind(svc.dxg);
  svc.dxg.scan = (...a) => { const p = scan(...a); scans.push(p); return p; };
  try {
    svc.start();
    svc.setProcessDetail(true, true);
    await until(() => svc.dxg.busy, 4000);
    assert.ok(svc.dxg.busy, 'no scan started');
    mod.vscode.config.set('wsl.processLookup', 'root');
    svc.readConfig();
    assert.equal(await scans[0], undefined, 'the scan under the old lookup was kept');
    assert.deepEqual(svc.dxgRows, []);
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('a kernel that gives no fd count (size 0) bounds the list by FDSize from status', { skip: NO_LINKS }, async () => {
  // FDSize is the size of the process's file table, at least its number of open files.
  for (const [fdSize, log] of [[8192, { opened: 1, closed: 1, listed: 0 }], [64, { opened: 0, closed: 0, listed: 1 }]]) {
    const holder = filler(100);
    holder[50] = DEV;
    const root = fakeProc({ [BASE + 1]: { comm: 'holder', start: 3, fds: holder } });
    fs.writeFileSync(path.join(root, String(BASE + 1), 'status'), `Name:\tholder\nUmask:\t0022\nState:\tS (sleeping)\nFDSize:\t${fdSize}\nGroups:\t\n`);
    const b = sizedFd(0, root, BASE + 1);
    try {
      const rows = await scanner(root).scan();
      assert.deepEqual(rows.map(r => r.pid), [BASE + 1]);
      assert.deepEqual(b.log, log, `FDSize ${fdSize}`);
    }
    finally {
      b.restore();
      remove(root);
    }
  }
});

test('a kernel that gives no fd count (size 0) and no FDSize has the folder listed in one call', { skip: NO_LINKS }, async () => {
  const holder = filler(5000);
  holder[4000] = DEV;
  const root = fakeProc({ [BASE + 1]: { comm: 'holder', start: 3, fds: holder } });
  const b = sizedFd(0, root, BASE + 1);
  try {
    const rows = await scanner(root).scan();
    assert.deepEqual(rows.map(r => r.pid), [BASE + 1]);
    assert.deepEqual(b.log, { opened: 0, closed: 0, listed: 1 });
  }
  finally {
    b.restore();
    remove(root);
  }
});

test('rows found while nvidia-smi still answers are dropped when the table was hidden meanwhile', { skip: !LINUX && 'the Linux poll backend runs only on Linux' }, async () => {
  const root = fakeProc({ [BASE + 1]: { comm: 'holder', start: 4, fds: [DEV] } });
  const { svc } = make(root);
  try {
    let answer;
    svc.computeApps = () => new Promise(r => { answer = r; });
    svc.wantProcesses = true;
    const p = svc.linuxProcesses(true);
    // The scan is done (nothing left to abort) while nvidia-smi has not answered yet.
    await until(() => !svc.dxg.busy, 2000);
    assert.equal(svc.dxg.busy, false);
    svc.setProcessDetail(true, false);
    answer([]);
    await p;
    assert.deepEqual(svc.dxgRows, []);
    assert.equal(svc.dxgAt, 0);
  }
  finally {
    svc.dispose();
    remove(root);
  }
});

test('a command line is split on its NUL separators, so a program given after -E is passed over whole', () => {
  const { procLabel, WslResolver } = require(path.join(OUT, 'wsl.js'));
  const detail = (...argv) => procLabel('app', argv.join('\0')).detail;
  // The program is one argument, however many words or file names it holds.
  assert.equal(detail('perl', '-E', 'my $f = 1; do x.pl'), null);
  assert.equal(detail('php', '-r', 'include "x.php";'), null);
  // A script detail has a known script extension, so an option's value is passed over.
  assert.equal(detail('python3', '--api-key', 'sk-abc.def', 'run.py'), 'run.py');
  assert.equal(detail('python3', 'notes.txt'), null);
  for (const f of ['a.py', 'a.pyw', 'a.js', 'a.mjs', 'a.cjs', 'a.ts', 'a.mts', 'a.pl', 'a.php', 'a.rb', 'a.jl', 'a.r', 'a.R', 'a.sh', 'a.bash', 'a.lua', 'a.tcl', 'a.ps1']) {
    assert.equal(detail('python3', f), f);
  }
  assert.equal(detail('java', '-jar', 'app.jar'), 'app.jar');
  // A versioned interpreter binary is still that interpreter.
  assert.equal(detail('/usr/bin/node-26', '-r', 'x.js', 'app.js'), 'app.js');
  assert.equal(detail('python3.12', 'app.py'), 'app.py');
  assert.equal(detail('perl5.36', '-E', 'x', 'y.pl'), 'y.pl');
  // A process that wrote its command line as one string has no argument list: its words stand in.
  assert.equal(procLabel('nginx', 'nginx: master process /usr/sbin/nginx').detail, 'master');
  // The wsl.exe rows carry the separators as \x1f, and give the same answer.
  const w = new WslResolver(() => { });
  assert.equal(w.parse(`P\t${BASE + 1}\t1\tperl\tperl\x1f-E\x1fmy $f = 1; do x.pl`)[0].detail, null);
  assert.equal(w.parse(`P\t${BASE + 1}\t1\tpython3\tpython3\x1f--api-key\x1fsk-abc.def\x1frun.py`)[0].detail, 'run.py');
});

test('the wsl.exe script keeps the command line\'s separators and turns other controls into spaces', { skip: !LINUX && 'runs sh' }, () => {
  const { LOOKUP_SCRIPT } = require(path.join(OUT, 'wsl.js'));
  const line = LOOKUP_SCRIPT.split('\n').find(l => /^\s*a=\$\(/.test(l));
  assert.ok(line, 'no command line read in the script');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-cmdline-'));
  try {
    const file = path.join(dir, 'cmdline');
    fs.writeFileSync(file, 'perl\0-E\0my\t$f\x1f= 1;\nx.pl\0');
    const out = cp.execFileSync('sh', ['-c', `p=x; ${line.replace('/proc/$p/cmdline', file)}; printf %s "$a"`]).toString('latin1');
    assert.equal(out, 'perl\x1f-E\x1fmy $f = 1; x.pl\x1f');
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('node\'s long preload options pass their value over, as -r does', () => {
  const { procLabel } = require(path.join(OUT, 'wsl.js'));
  const detail = (...argv) => procLabel('app', argv.join('\0')).detail;
  assert.equal(detail('node', '--require', './hook.js', 'app.js'), 'app.js');
  assert.equal(detail('node', '--import', './register.mjs', 'app.mjs'), 'app.mjs');
  assert.equal(detail('node', '--loader', './loader.mjs', 'app.js'), 'app.js');
  assert.equal(detail('node', '--experimental-loader', './loader.mjs', 'app.js'), 'app.js');
  assert.equal(detail('/usr/bin/node-26', '--require', 'hook.js', 'app.js'), 'app.js');
  assert.equal(detail('node', '--require', 'hook.js'), null);
  // With =, option and value are one argument, which starts with a dash.
  assert.equal(detail('node', '--require=./hook.js', 'app.js'), 'app.js');
  // An option no list names can still have a script file name as its value: that name is
  // shown, and nothing else of the option is.
  assert.equal(detail('python3', '--config', 'conf.py', 'app.py'), 'conf.py');
});
