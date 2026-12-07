'use strict';
// Which GPUs the helper path lists, against what the PowerShell collector lists for the
// same adapter set (media/gpu-collector.ps1, the "ghost" rule in Get-Snapshot). The lines
// below are what gpumon.exe prints, built by hand: a stand-in process object feeds them to
// the service as the real helper's output would be. Names, LUIDs and sizes are generic.
//
// The PowerShell collector lists an adapter when its name is listed once, or when the GPU
// counters name its LUID. Of several adapters with one name that the counters do not
// name, it lists the first. It shows 0% load for a listed adapter the counters do not
// name, since it reads nothing for it.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const os = require('os');
const { service, sleep } = require('./support/load');
const stub = require('./support/vscode');

const made = [];
test.after(() => {
  for (const svc of made) {
    svc.dispose();
  }
});

const INTEL = 'Intel(R) Graphics';
const NVIDIA = 'NVIDIA GeForce Test GPU';

/** An adapter as gpumon.exe prints it: util null when the counters did not name it. */
function adapter(id, name, luid, util = null) {
  const nv = name === NVIDIA;
  return {
    id, name, vendor: nv ? 'nvidia' : 'intel', integrated: !nv, luid, util, engines: util ? { '3D': util } : {},
    memUsedMB: util === null ? null : 0, memSharedMB: util === null ? null : 100, memTotalMB: nv ? 8192 : null,
    memSharedTotalMB: 8192, power: null, top: null
  };
}

/** One snapshot line of gpumon.exe. source 'dxgi' is its first, counter-free line. */
function line(source, adapters, processes = []) {
  return JSON.stringify({ v: 2, ts: Date.now(), platform: 'windows', source, sampleMs: 1, procDetail: false, onBattery: null, adapters, processes }) + '\n';
}

/** gpumon.exe's diag line: the DXGI list, hidden adapters included, and the counter LUIDs. */
function diag(adapters, counterLuids) {
  const dxgi = adapters.map(a => ({ id: a.id, name: a.name, luid: a.luid, vramMB: a.memTotalMB ?? 128, hidden: !!a.hidden, inCounters: counterLuids.includes(a.luid) }));
  return JSON.stringify({ diag: { dxgi, counterLuids, notes: [] } }) + '\n';
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 99999;
  child.stdout = new PassThrough();
  child.kill = () => { };
  return child;
}

/** The snapshots the service publishes for these helper lines. */
async function publish(text) {
  const mod = service();
  const svc = new mod.GpuService(stub.context(os.tmpdir()));
  made.push(svc);
  svc.backend = 'native';
  svc.helper = 'bundled';
  // Builds of earlier versions are not looked for in the shared temp folder.
  svc.tidied = true;
  // No nvidia-smi is looked for or started.
  svc.nv.exe = null;
  svc.nv.start = () => { };
  const snaps = [];
  svc.onSnapshot(s => snaps.push(JSON.parse(JSON.stringify(s))));
  const child = fakeChild();
  svc.watch(child, svc.epoch, 'bundled helper');
  child.stdout.write(text);
  await sleep(50);
  svc.dispose();
  return { snaps, log: mod.vscode.log };
}

/** What the dashboard and status bar show of each GPU. */
const shown = (snap) => snap.adapters.map(a => ({ name: a.name, vendor: a.vendor, util: a.util, engines: a.engines, memUsedMB: a.memUsedMB }));

// What the sandbox's helper printed (Windows Sandbox, GPU-PV, Smart App Control off): the
// integrated GPU, the NVIDIA GPU, two more entries under the integrated GPU's name (its
// display-only and Remote Display copies), and Microsoft Basic Render, which the helper
// hides. The counters in the sandbox name only Basic Render.
const SANDBOX = [
  adapter(0, INTEL, '0x1100'),
  adapter(1, NVIDIA, '0x1200'),
  adapter(2, INTEL, '0x1300'),
  adapter(3, INTEL, '0x1400')
];
const BASIC = { id: 4, name: 'Microsoft Basic Render Driver', luid: '0x1500', memTotalMB: 0, hidden: true };

test('Windows Sandbox (GPU-PV): the helper path lists the two GPUs at 0%, as the PowerShell collector does', async () => {
  const { snaps, log } = await publish(line('dxgi', SANDBOX) + line('pdh', SANDBOX) + diag([...SANDBOX, BASIC], ['0x1500']) + line('pdh', SANDBOX));
  assert.equal(snaps.length, 3, log.join('\n'));
  // The PowerShell collector's snapshot for the same adapters.
  const powershell = [
    { name: INTEL, vendor: 'intel', util: 0, engines: {}, memUsedMB: null },
    { name: NVIDIA, vendor: 'nvidia', util: 0, engines: {}, memUsedMB: null }
  ];
  for (const s of snaps.slice(1)) {
    assert.deepStrictEqual(shown(s), powershell);
    assert.deepStrictEqual(s.adapters.map(a => a.id), [0, 1]);
    assert.deepStrictEqual(s.adapters.map(a => a.luid), ['0x1100', '0x1200']);
  }
  // The first, counter-free snapshot lists the same two GPUs, still waiting for counter data.
  assert.deepStrictEqual(snaps[0].adapters.map(a => [a.name, a.util]), [[INTEL, null], [NVIDIA, null]]);
});

test('a copy listed first, no counters: the first of the same-named entries is listed, as the PowerShell collector does', async () => {
  const set = [adapter(0, INTEL, '0x1400'), adapter(1, INTEL, '0x1100'), adapter(2, NVIDIA, '0x1200'), adapter(3, INTEL, '0x1300')];
  const { snaps } = await publish(line('dxgi', set) + line('pdh', set) + diag([...set, BASIC], ['0x1500']) + line('pdh', set));
  for (const s of snaps) {
    assert.deepStrictEqual(s.adapters.map(a => [a.name, a.luid]), [[INTEL, '0x1400'], [NVIDIA, '0x1200']]);
  }
  assert.deepStrictEqual(snaps.at(-1).adapters.map(a => a.util), [0, 0]);
});

test('no GPU counter at all (no diag line): copies are listed once, at 0%', async () => {
  const { snaps } = await publish(line('dxgi', SANDBOX) + line('pdh', SANDBOX) + line('pdh', SANDBOX));
  assert.equal(snaps.length, 3);
  for (const s of snaps.slice(1)) {
    assert.deepStrictEqual(s.adapters.map(a => [a.name, a.util]), [[INTEL, 0], [NVIDIA, 0]]);
  }
});

test('one adapter live and its copies not: only the live one is listed, with its load', async () => {
  // An older helper, or one that has not yet hidden the copy: the copy comes first.
  const set = [adapter(0, INTEL, '0x1400'), adapter(1, INTEL, '0x1100', 12.5), adapter(2, NVIDIA, '0x1200', 3)];
  const { snaps } = await publish(line('dxgi', set.map(a => ({ ...a, util: null, engines: {} }))) + line('pdh', set));
  assert.deepStrictEqual(snaps.at(-1).adapters.map(a => [a.name, a.luid, a.util]), [[INTEL, '0x1100', 12.5], [NVIDIA, '0x1200', 3]]);
  // Before counter data, the first of the same-named entries stands for them.
  assert.deepStrictEqual(snaps[0].adapters.map(a => [a.name, a.luid]), [[INTEL, '0x1400'], [NVIDIA, '0x1200']]);
});

test('a GPU the counters do not name is still listed, at 0%, next to one they do', async () => {
  // The PowerShell collector keeps an adapter whose name is listed once. (GPU Monitor for
  // IntelliJ lists only the named adapters once any is named; that would drop this GPU.)
  const set = [adapter(0, INTEL, '0x1100', 5), adapter(1, NVIDIA, '0x1200')];
  const { snaps } = await publish(line('dxgi', set.map(a => ({ ...a, util: null, engines: {} }))) + line('pdh', set));
  assert.deepStrictEqual(snaps.at(-1).adapters.map(a => [a.name, a.util]), [[INTEL, 5], [NVIDIA, 0]]);
});

test('two identical GPUs that the counters both name are both listed', async () => {
  const set = [adapter(0, NVIDIA, '0x1200', 1), adapter(1, NVIDIA, '0x1300', 2), adapter(2, NVIDIA, '0x1400')];
  const { snaps } = await publish(line('dxgi', set.map(a => ({ ...a, util: null, engines: {} }))) + line('pdh', set));
  assert.deepStrictEqual(snaps.at(-1).adapters.map(a => [a.luid, a.util]), [['0x1200', 1], ['0x1300', 2]]);
});
