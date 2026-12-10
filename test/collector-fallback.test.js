'use strict';
// The PowerShell collector's fallback, used when DXGI cannot be read: its adapters come
// from Win32_VideoController, which has no LUID, while the counters name adapters only
// by LUID, and usually all as phys_0. A controller must show its own load or none.
//
// The tests run Windows PowerShell once, with only the script's function definitions
// loaded (no DXGI, CIM, registry or counter reads), and feed Get-Snapshot made-up
// samples, controllers, registry rows and nvidia-smi rows. They run on Windows, and in
// WSL with powershell.exe reachable when GPU_MONITOR_PS_TEST=1. The test of the log
// line runs everywhere.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { service } = require('./support/load');
const stub = require('./support/vscode');

// GPU_MONITOR_COLLECTOR points the tests at another copy of the script (mutation runs).
const SCRIPT = process.env.GPU_MONITOR_COLLECTOR || path.join(__dirname, '..', 'media', 'gpu-collector.ps1');
const WSL_PS = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

function powershell() {
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(p) ? p : null;
  }
  return process.platform === 'linux' && fs.existsSync(WSL_PS) && process.env.GPU_MONITOR_PS_TEST === '1' ? WSL_PS : null;
}
const ps = powershell();
const SKIP = !ps && (process.platform === 'win32' ? 'needs Windows PowerShell'
  : 'runs Windows PowerShell, so in WSL only on request: GPU_MONITOR_PS_TEST=1');

// Loads the functions and the counter-name patterns of the script, then runs each case.
// A case that throws gives its error text, so a missing function fails its own test.
const HARNESS = String.raw`
param([string]$Script, [string]$Cases)
$ErrorActionPreference = 'Stop'
$errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$errs)
if ($errs -and $errs.Count) { throw ('parse: ' + $errs[0].Message) }
foreach ($st in $ast.EndBlock.Statements) {
    if ($st -is [System.Management.Automation.Language.FunctionDefinitionAst] -or
        ($st -is [System.Management.Automation.Language.AssignmentStatementAst] -and $st.Left.Extent.Text -match '^\$(EngRe|PidRe|LuidRe)$')) {
        . ([scriptblock]::Create($st.Extent.Text))
    }
}
$Processes = $true
$DxgiAdapters = @()
$DriverByName = @{}
$out = @()
$list = Get-Content -Raw -Encoding UTF8 -LiteralPath $Cases | ConvertFrom-Json
foreach ($c in $list) {
    $r = [ordered]@{ name = $c.name }
    try {
        if ($c.kind -eq 'note') {
            $r.note = Get-DxgiNote -Skipped ([bool]$c.skipped) -AddTypeErr ([string]$c.addType) -EnumErr ([string]$c.enum)
        }
        elseif ($c.kind -eq 'luid') {
            $r.luids = @(foreach ($v in @($c.values)) { [ordered]@{ dxgi = (Format-Luid ([long]::Parse($v.n))); counters = (Get-CanonLuid $v.text) } })
        }
        elseif ($c.kind -eq 'registry') {
            $r.registry = @(Select-RegistryAdapters -LastSeen $c.lastSeen -Keys @($c.keys))
        }
        else {
            $script:NvRows = @($c.nv)
            function Get-NvidiaRows { $rows = @($script:NvRows | Where-Object { $_ }); return ,$rows }
            $DxgiAdapters = @($c.dxgi | Where-Object { $_ })
            $Controllers = @($c.controllers)
            $RegAdapters = @($c.registry)
            $script:DxgiNote = $c.note
            $samples = @(foreach ($s in @($c.samples)) {
                [pscustomobject]@{ InstanceName = ([string]$s.i).Replace('{pid}', [string]$PID); Path = [string]$s.p; CookedValue = [double]$s.v }
            })
            $snap = Get-Snapshot -samples $samples
            $r.adapters = @($snap.adapters | ForEach-Object {
                [ordered]@{ name = $_.name; util = $_.util; memUsedMB = $_.memUsedMB; memSharedMB = $_.memSharedMB; tempC = $_.tempC; source = $_.source; unmatched = $_['unmatched'] }
            })
            $r.processKeys = @($snap.processes | ForEach-Object { @($_.Keys) -join ',' })
            $r.dxgiNote = $snap.dxgiNote
        }
    }
    catch { $r.error = $_.Exception.Message }
    $out += $r
}
ConvertTo-Json -InputObject $out -Depth 8 -Compress
`;

// Made-up adapters. Every LUID is phys_0, as on the machines that showed the fault.
const NV = { Name: 'NVIDIA Test GPU', PNPDeviceID: 'PCI\\VEN_10DE&DEV_1234&SUBSYS_00000000&REV_A1\\4&0&0&0008', DriverVersion: '1.0' };
const IGPU = { Name: 'Intel Test Graphics', PNPDeviceID: 'PCI\\VEN_8086&DEV_5678&SUBSYS_00000000&REV_04\\3&0&0&10', DriverVersion: '2.0' };
const L = { igpu: '0x00000000_0x0001001A', nv: '0x00000000_0x0001002B', basic: '0x00000000_0x0001003C', copy: '0x00000000_0x0001004D' };
const KEY = { igpu: '0_1001a', nv: '0_1002b', basic: '0_1003c', copy: '0_1004d' };
const REG = [{ luid: KEY.igpu, pair: '8086:5678' }, { luid: KEY.nv, pair: '10de:1234' }];

const eng = (luid, type, v, pid = 4242) => ({ i: `pid_${pid}_luid_${luid}_phys_0_eng_0_engtype_${type}`, p: `\\\\host\\gpu engine(pid_${pid}_luid_${luid}_phys_0_eng_0_engtype_${type})\\utilization percentage`, v });
const mem = (luid, mb, shared = false) => ({ i: `luid_${luid}_phys_0`, p: `\\\\host\\gpu adapter memory(luid_${luid}_phys_0)\\${shared ? 'shared' : 'dedicated'} usage`, v: mb * 1048576 });
// Four LUIDs, all phys_0: the NVIDIA GPU at 40%, the integrated one at 5%, the basic
// render driver and a display-only copy idle.
const FOUR = [
  eng(L.basic, '3D', 0), mem(L.basic, 0),
  eng(L.copy, '3D', 0), mem(L.copy, 0),
  eng(L.igpu, '3D', 5), mem(L.igpu, 128), mem(L.igpu, 300, true),
  eng(L.nv, '3D', 40), eng(L.nv, 'Compute_0', 12), mem(L.nv, 1024), mem(L.nv, 50, true),
];
const C4060 = { Name: 'NVIDIA Test 4060', PNPDeviceID: 'PCI\\VEN_10DE&DEV_2001&SUBSYS_00000000&REV_A1\\4&0&0&0008', DriverVersion: '1.0' };
const CTI = { Name: 'NVIDIA Test 4060 Ti', PNPDeviceID: 'PCI\\VEN_10DE&DEV_2002&SUBSYS_00000000&REV_A1\\4&0&0&0010', DriverVersion: '1.0' };
const SMI = { name: 'NVIDIA Test GPU', util: 33, memUtil: 10, tempC: 51, powerW: 20, powerLimitW: 100, coreClockMHz: 1000, memClockMHz: 2000, fanPct: 30, memUsedMB: 2000, memTotalMB: 8000 };

const TI_ROW = { ...SMI, name: 'NVIDIA Test 4060 Ti', util: 70, memUsedMB: 7000 };
const ROW_4060 = { ...SMI, name: 'NVIDIA Test 4060', util: 20, memUsedMB: 2000 };

const CASES = [
  { name: 'four', controllers: [NV, IGPU], registry: REG, samples: FOUR },
  { name: 'four-reordered', controllers: [NV, IGPU], registry: REG, samples: [...FOUR].reverse() },
  { name: 'igpu-first', controllers: [IGPU, NV], registry: REG, samples: FOUR },
  { name: 'four-no-registry', controllers: [NV, IGPU], registry: [], samples: FOUR, nv: [SMI] },
  { name: 'four-smi', controllers: [NV, IGPU], registry: REG, samples: FOUR, nv: [SMI] },
  { name: 'twins', controllers: [NV, { ...NV, PNPDeviceID: NV.PNPDeviceID.replace('0008', '0010') }], registry: [REG[1], { luid: KEY.basic, pair: '10de:1234' }], samples: FOUR },
  { name: 'twins-smi', controllers: [NV, { ...NV, PNPDeviceID: NV.PNPDeviceID.replace('0008', '0010') }], registry: [], samples: FOUR,
    nv: [SMI, { ...SMI, util: 77, tempC: 60, memUsedMB: 3000 }] },
  { name: 'dxgi-twins', controllers: [], registry: [], samples: FOUR, nv: [SMI, { ...SMI, util: 77, tempC: 60, memUsedMB: 3000 }],
    dxgi: [{ name: 'NVIDIA Test GPU', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.nv }, { name: 'NVIDIA Test GPU', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.basic }] },
  // Two NVIDIA models whose names contain one another, nvidia-smi listing the longer first.
  { name: 'ti-dxgi', controllers: [], registry: [], samples: [], nv: [TI_ROW, ROW_4060],
    dxgi: [{ name: 'NVIDIA Test 4060', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.nv }, { name: 'NVIDIA Test 4060 Ti', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.basic }] },
  { name: 'ti-fallback', controllers: [C4060, CTI], registry: [], samples: [], nv: [TI_ROW, ROW_4060] },
  // nvidia-smi lists only the Ti: the plain 4060 must not take its row.
  { name: 'ti-only-dxgi', controllers: [], registry: [], samples: [], nv: [TI_ROW],
    dxgi: [{ name: 'NVIDIA Test 4060', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.nv }, { name: 'NVIDIA Test 4060 Ti', vendor: 'nvidia', vramMB: 8192, sharedMB: 0, luidKey: KEY.basic }] },
  { name: 'ti-only-fallback', controllers: [C4060, CTI], registry: [], samples: [], nv: [TI_ROW] },
  // Windows names without the vendor, so no row matches exactly: the Ti's row contains
  // both names, and it may not go to the plain 4060.
  { name: 'ti-only-prefix', controllers: [{ ...C4060, Name: 'Test 4060' }, { ...CTI, Name: 'Test 4060 Ti' }], registry: [], samples: [], nv: [TI_ROW] },
  // One GPU whose name two rows contain: neither row is certainly its own.
  { name: 'two-rows-fit', controllers: [{ ...C4060, Name: 'Test 4060' }], registry: [], samples: [], nv: [TI_ROW, { ...TI_ROW, name: 'NVIDIA Test 4060 Super', util: 50 }] },
  // Names that match no row: two GPUs and one row, so neither may take it blindly.
  { name: 'no-name-match', controllers: [{ ...NV, Name: 'NVIDIA Test A' }, { ...C4060, Name: 'NVIDIA Test B' }], registry: [], samples: [], nv: [{ ...SMI, name: 'NVIDIA Test C' }] },
  // One GPU and one row: the row is that GPU's, whatever its name.
  { name: 'one-blind', controllers: [{ ...NV, Name: 'NVIDIA Test A' }], registry: [], samples: [], nv: [{ ...SMI, name: 'NVIDIA Test C' }] },
  // Two cards of one model, and the registry gives that model one active LUID (the other
  // card's key is missing or idle): it may be either card's, so neither is tied.
  { name: 'twins-one-luid', controllers: [NV, { ...NV, PNPDeviceID: NV.PNPDeviceID.replace('0008', '0010') }], registry: [REG[1]], samples: FOUR },
  { name: 'shared-luid', controllers: [NV, IGPU], registry: [...REG, { luid: KEY.nv, pair: '8086:5678' }], samples: FOUR },
  { name: 'one', controllers: [IGPU], registry: [], samples: [eng(L.igpu, '3D', 7), mem(L.igpu, 64)] },
  { name: 'one-of-two', controllers: [IGPU], registry: [], samples: [eng(L.igpu, '3D', 7), eng(L.basic, '3D', 1)] },
  { name: 'one-acpi', controllers: [{ Name: 'Arm Test GPU', PNPDeviceID: 'ACPI\\VEN_TEST&DEV_0001\\0', DriverVersion: '3.0' }],
    registry: [{ luid: KEY.igpu, pair: '54534554:0001' }], samples: [eng(L.igpu, '3D', 9)] },
  // Without a PCI pair, the counters' LUID must be listed in the registry: not when the
  // registry lists nothing, nor when it lists only another LUID.
  { name: 'one-acpi-noreg', controllers: [{ Name: 'Arm Test GPU', PNPDeviceID: 'ACPI\\VEN_TEST&DEV_0001\\0', DriverVersion: '3.0' }],
    registry: [], samples: [eng(L.igpu, '3D', 9)] },
  { name: 'one-acpi-other', controllers: [{ Name: 'Arm Test GPU', PNPDeviceID: 'ACPI\\VEN_TEST&DEV_0001\\0', DriverVersion: '3.0' }],
    registry: [{ luid: KEY.nv, pair: '54534554:0001' }], samples: [eng(L.igpu, '3D', 9)] },
  // The only LUID the counters name is a software adapter's: no tie, pair or not.
  { name: 'x-one-nopair-software', controllers: [{ Name: 'Arm Test GPU', PNPDeviceID: 'ACPI\\VEN_TEST&DEV_0001\\0', DriverVersion: '3.0' }],
    registry: [{ luid: KEY.basic, pair: '1414:008c', soft: true }], samples: [eng(L.basic, '3D', 4)] },
  // A display-only copy (soft) of the integrated model is active too: it is no candidate.
  { name: 'soft-copy', controllers: [NV, IGPU], registry: [...REG, { luid: KEY.copy, pair: '8086:5678', soft: true }], samples: FOUR },
  // A soft adapter of another model shares the NVIDIA GPU's LUID: a conflict.
  { name: 'soft-conflict', controllers: [NV, IGPU], registry: [...REG, { luid: KEY.nv, pair: '1414:008c', soft: true }], samples: FOUR },
  { name: 'one-not-its-own', controllers: [IGPU], registry: [REG[1]], samples: [eng(L.nv, '3D', 60)] },
  { name: 'inventory', controllers: [NV, IGPU], registry: REG, samples: [], note: 'skipped by -NoDxgi' },
  { name: 'processes', controllers: [NV, IGPU], registry: REG, samples: [eng(L.nv, '3D', 25, '{pid}'), mem(L.nv, 10)] },
  { name: 'note-error', kind: 'note', addType: 'c:\\Users\\someone\\AppData\\Local\\Temp\\abc.cs(1) : error CS0001\r\n\u0007second line\u2028third' },
  { name: 'note-long', kind: 'note', enum: 'x'.repeat(400) },
  { name: 'note-skip', kind: 'note', skipped: true, addType: 'ignored' },
  // LUIDs as DXGI gives them (one 64-bit number, as a decimal string) and as the counters
  // spell them: HighPart 1, a LowPart of 0x80000000 or more, a HighPart of 0x80000000 or more.
  { name: 'luid', kind: 'luid', values: [
    { n: '4294971956', text: '0x00000001_0x00001234' },
    { n: '2147488308', text: '0x00000000_0x80001234' },
    { n: '-9223372036854775807', text: '0x80000000_0x00000001' },
    { n: '-1', text: '0xFFFFFFFF_0xFFFFFFFF' },
  ] },
  { name: 'registry', kind: 'registry', lastSeen: 500, keys: [
    { AdapterLuid: 0x1002b, VendorId: 0x10de, DeviceId: 0x1234, AdapterType: 0x2313, LastSeen: 500 },
    { AdapterLuid: 0, VendorId: 0x10de, DeviceId: 0x1234, AdapterType: 0x2313, LastSeen: 400 },
    { AdapterLuid: 0x1003c, VendorId: 0x1414, DeviceId: 0x8c, AdapterType: 0x105, LastSeen: 500 },
    { AdapterLuid: 0x1004d, VendorId: 0x8086, DeviceId: 0x5678, AdapterType: 0x342, LastSeen: 500 },
    { AdapterLuid: 0x1001a, VendorId: 0x8086, DeviceId: 0x5678, AdapterType: 0x232b, LastSeen: 500 },
    { AdapterLuid: 0x1005e, VendorId: 0x1234, DeviceId: 0x9, AdapterType: 0x800, LastSeen: 500 },
    { AdapterLuid: 0x200000007, VendorId: 0x1002, DeviceId: 0x73ff, LastSeen: 500 },
    { VendorId: 0x1002, DeviceId: 0x1, LastSeen: 500 },
  ] },
];

let results;
function run() {
  if (results) {
    return results;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-fallback-'));
  try {
    fs.writeFileSync(path.join(dir, 'harness.ps1'), HARNESS);
    fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(CASES));
    const win = (p) => process.platform === 'win32' ? p : cp.execFileSync('wslpath', ['-w', p]).toString().trim();
    const out = cp.execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', win(path.join(dir, 'harness.ps1')),
      '-Script', win(SCRIPT), '-Cases', win(path.join(dir, 'cases.json'))], { timeout: 120000, windowsHide: true }).toString();
    results = {};
    for (const r of JSON.parse(out)) {
      results[r.name] = r;
    }
    return results;
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function get(name) {
  const r = run()[name];
  assert.ok(r, `no result for ${name}`);
  assert.equal(r.error, undefined, `${name}: ${r.error}`);
  return r;
}
const view = (r) => r.adapters.map(a => [a.name, a.util, a.memUsedMB, a.memSharedMB]);
const unmatched = (r) => r.adapters.map(a => a.unmatched === true);

test('four phys_0 LUIDs and two controllers, NVIDIA first: each controller gets its own counters', { skip: SKIP }, () => {
  const want = [['NVIDIA Test GPU', 40, 1024, 50], ['Intel Test Graphics', 5, 128, 300]];
  assert.deepStrictEqual(view(get('four')), want);
  // Neither the order of the counter samples nor that of the controllers matters.
  assert.deepStrictEqual(view(get('four-reordered')), want);
  assert.deepStrictEqual(view(get('igpu-first')), [...want].reverse());
});

test('without a certain tie a controller shows no load or memory, not 0% or another GPU\'s, and nvidia-smi stays with the NVIDIA GPU', { skip: SKIP }, () => {
  const r = get('four-no-registry');
  assert.deepStrictEqual(view(r), [['NVIDIA Test GPU', 33, 2000, null], ['Intel Test Graphics', null, null, null]]);
  assert.equal(r.adapters[0].tempC, 51);
  assert.equal(r.adapters[0].source, 'nvidia-smi+perf-counters');
  assert.equal(r.adapters[1].tempC, null);
  // Marked, so the dashboard says why; the NVIDIA GPU has nvidia-smi's load.
  assert.deepStrictEqual(unmatched(r), [false, true]);
  assert.deepStrictEqual(unmatched(get('four')), [false, false]);
  // With a tie, the busier of the counters and nvidia-smi, as in the DXGI branch.
  assert.deepStrictEqual(view(get('four-smi')), [['NVIDIA Test GPU', 40, 2000, 50], ['Intel Test Graphics', 5, 128, 300]]);
});

test('two controllers of one model, or a LUID the registry gives to two models, are not tied', { skip: SKIP }, () => {
  assert.deepStrictEqual(view(get('twins')), [['NVIDIA Test GPU', null, null, null], ['NVIDIA Test GPU', null, null, null]]);
  assert.deepStrictEqual(view(get('twins-one-luid')), [['NVIDIA Test GPU', null, null, null], ['NVIDIA Test GPU', null, null, null]]);
  // Each still gets its own nvidia-smi row.
  assert.deepStrictEqual(view(get('twins-smi')), [['NVIDIA Test GPU', 33, 2000, null], ['NVIDIA Test GPU', 77, 3000, null]]);
  // The NVIDIA GPU's LUID is also listed for the integrated model, so neither is certain.
  assert.deepStrictEqual(view(get('shared-luid')), [['NVIDIA Test GPU', null, null, null], ['Intel Test Graphics', null, null, null]]);
});

test('one controller is tied to the only LUID the counters report, and to no other', { skip: SKIP }, () => {
  assert.deepStrictEqual(view(get('one')), [['Intel Test Graphics', 7, 64, null]]);
  assert.deepStrictEqual(view(get('one-of-two')), [['Intel Test Graphics', null, null, null]]);
  assert.deepStrictEqual(view(get('one-not-its-own')), [['Intel Test Graphics', null, null, null]]);
  // A GPU without a PCI vendor and device pair cannot be compared with the registry.
  assert.deepStrictEqual(view(get('one-acpi')), [['Arm Test GPU', 9, null, null]]);
  // It is tied only when the registry lists the counters' LUID (and not as a soft adapter).
  assert.deepStrictEqual(view(get('one-acpi-noreg')), [['Arm Test GPU', null, null, null]]);
  assert.deepStrictEqual(view(get('one-acpi-other')), [['Arm Test GPU', null, null, null]]);
  assert.deepStrictEqual(view(get('x-one-nopair-software')), [['Arm Test GPU', null, null, null]]);
});

test('soft registry adapters (software, display-only) are never a tie, but their LUIDs count as taken', { skip: SKIP }, () => {
  assert.deepStrictEqual(view(get('soft-copy')), [['NVIDIA Test GPU', 40, 1024, 50], ['Intel Test Graphics', 5, 128, 300]]);
  assert.deepStrictEqual(view(get('soft-conflict')), [['NVIDIA Test GPU', null, null, null], ['Intel Test Graphics', 5, 128, 300]]);
});

test('DXGI failing: the snapshot carries the reason, and the first, counter-free snapshot shows no load', { skip: SKIP }, () => {
  const r = get('inventory');
  assert.deepStrictEqual(view(r), [['NVIDIA Test GPU', null, null, null], ['Intel Test Graphics', null, null, null]]);
  assert.equal(r.dxgiNote, 'skipped by -NoDxgi');
  // Before any counter data, a GPU is waiting for it, not unmatched.
  assert.deepStrictEqual(unmatched(r), [false, false]);
  assert.equal(get('four').dxgiNote, null);
});

test('the reason is one line of at most 300 characters, without the user\'s folder', { skip: SKIP }, () => {
  assert.equal(get('note-error').note, 'the DXGI code did not compile: %USERPROFILE%\\AppData\\Local\\Temp\\abc.cs(1) : error CS0001 second line third');
  assert.equal(get('note-long').note.length, 300);
  assert.equal(get('note-skip').note, 'skipped by -NoDxgi');
});

test('registry adapters: current ones only, software and display-only ones marked soft; LUIDs as the counters spell them', { skip: SKIP }, () => {
  assert.deepStrictEqual(get('registry').registry, [
    { luid: '0_1002b', pair: '10de:1234', soft: false },
    { luid: '0_1003c', pair: '1414:008c', soft: true },
    { luid: '0_1004d', pair: '8086:5678', soft: true },
    { luid: '0_1001a', pair: '8086:5678', soft: false },
    { luid: '0_1005e', pair: '1234:0009', soft: false },
    { luid: '2_7', pair: '1002:73ff', soft: false },
  ]);
});

test('with DXGI, two GPUs of one model each get their own nvidia-smi row', { skip: SKIP }, () => {
  assert.deepStrictEqual(view(get('dxgi-twins')), [['NVIDIA Test GPU', 40, 2000, 50], ['NVIDIA Test GPU', 77, 3000, null]]);
});

test('nvidia-smi rows go to the GPU of that name, never to a GPU whose name is contained in it, in both branches', { skip: SKIP }, () => {
  const both = [['NVIDIA Test 4060', 20, 2000], ['NVIDIA Test 4060 Ti', 70, 7000]];
  const three = (r) => view(r).map(a => a.slice(0, 3));
  assert.deepStrictEqual(three(get('ti-dxgi')), both);
  assert.deepStrictEqual(three(get('ti-fallback')), both);
  // Only the Ti listed: the 4060 gets nothing (0 from the counter-free DXGI snapshot, null without DXGI).
  assert.deepStrictEqual(three(get('ti-only-dxgi')), [['NVIDIA Test 4060', 0, null], ['NVIDIA Test 4060 Ti', 70, 7000]]);
  assert.deepStrictEqual(three(get('ti-only-fallback')), [['NVIDIA Test 4060', null, null], ['NVIDIA Test 4060 Ti', 70, 7000]]);
  // A row that contains two GPUs' names goes to neither; a GPU that two rows contain gets neither.
  assert.deepStrictEqual(three(get('ti-only-prefix')), [['Test 4060', null, null], ['Test 4060 Ti', null, null]]);
  assert.deepStrictEqual(three(get('two-rows-fit')), [['Test 4060', null, null]]);
});

test('a GPU whose name matches no nvidia-smi row gets none, unless it is the only one left with the only row left', { skip: SKIP }, () => {
  assert.deepStrictEqual(view(get('no-name-match')), [['NVIDIA Test A', null, null, null], ['NVIDIA Test B', null, null, null]]);
  assert.deepStrictEqual(view(get('one-blind')), [['NVIDIA Test A', 33, 2000, null]]);
});

test('a LUID is spelled as the counters spell it, whatever its HighPart', { skip: SKIP }, () => {
  const l = get('luid').luids;
  assert.deepStrictEqual(l.map(x => x.dxgi), ['1_1234', '0_80001234', '80000000_1', 'ffffffff_ffffffff']);
  for (const x of l) {
    assert.equal(x.dxgi, x.counters);
  }
});

test('process rows name no adapter', { skip: SKIP }, () => {
  assert.deepStrictEqual(get('processes').processKeys, ['pid,name,util,memMB']);
});

test('the DXGI reason is logged once, on one line, and not passed on', () => {
  const mod = service();
  const svc = new mod.GpuService(stub.context(path.join(__dirname, '..')));
  const snaps = [];
  svc.onSnapshot(s => snaps.push(s));
  svc.backend = 'legacy';
  const snap = (note) => ({ ts: Date.now(), platform: 'windows', processes: [], dxgiNote: note,
    adapters: [{ id: 0, name: 'Intel Test Graphics', vendor: 'intel', integrated: true, util: null, engines: {}, memUsedMB: null, memTotalMB: null, memSharedMB: null }] });
  try {
    svc.handle(snap('Add-Type failed: one\r\ntwo'));
    svc.handle(snap('Add-Type failed: one\r\ntwo'));
    svc.handle(snap(null));
  }
  finally {
    svc.dispose();
  }
  const lines = mod.vscode.log.filter(l => /DXGI could not be read/.test(l));
  assert.equal(lines.length, 1, mod.vscode.log.join('\n'));
  assert.match(lines[0], /\(Add-Type failed: one two\); a GPU's load and memory are shown only when its tie to the Windows counters is certain, otherwise as not available$/);
  assert.equal(snaps.length, 3);
  for (const s of snaps) {
    assert.equal('dxgiNote' in s, false);
    assert.equal(s.adapters[0].util, null);
  }
});

// What the user sees for a GPU the collector could not tie to the counters.
const webview = require('./support/webview');
const { extension, OUT } = require('./support/load');
const untied = { id: 1, name: 'Intel Test Graphics', vendor: 'intel', integrated: true, util: null, engines: {}, memUsedMB: null, memTotalMB: null, memSharedMB: null, unmatched: true };
const tied = { id: 0, name: 'NVIDIA Test GPU', vendor: 'nvidia', integrated: false, util: 12, engines: {}, memUsedMB: 100, memTotalMB: 8000, memSharedMB: 0 };
const legacy = () => ({ ts: 1, platform: 'windows', collector: 'legacy', procDetail: true, sampleMs: 2100, adapters: [{ ...tied }, { ...untied }], processes: [] });

test('the tooltip says an unmatched GPU\'s load is not available, and why', () => {
  const { ext } = extension();
  const tip = ext.tooltipText(legacy());
  assert.match(tip, /- Load: not available \(without DXGI, it could not be matched to Windows' GPU counters\)\n/);
  assert.match(tip, /- Load: 12\.0%\n/);
  assert.doesNotMatch(tip, /n\/a/);
});

test('the dashboard says an unmatched GPU\'s load is not available, not "Waiting for counter data"', () => {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(OUT + path.sep)) {
      delete require.cache[k];
    }
  }
  const vscode = stub.install();
  const mod = require(path.join(OUT, 'panel.js'));
  mod.GpuDashboardPanel.reset();
  mod.GpuDashboardPanel.createOrShow({ initial: undefined });
  const panel = vscode.panels[vscode.panels.length - 1];
  const view = webview.load(panel.webview.html);
  let sent = panel.posted.length;
  const pump = () => {
    for (const msg of view.posted.splice(0)) {
      panel.receive(msg);
    }
    for (; sent < panel.posted.length; sent++) {
      view.send(panel.posted[sent]);
    }
  };
  pump();
  for (let i = 0; i < 2; i++) {
    const s = legacy();
    mod.GpuDashboardPanel.record(s);
    mod.GpuDashboardPanel.current.post(s);
    pump();
  }
  assert.match(view.card(1).stats, /^Load not available: without DXGI, this GPU could not be matched to Windows' GPU counters for certain\. Show Log says why DXGI could not be read\.$/);
  assert.match(view.card(0).stats, /^Avg 12\.0%/);
  mod.GpuDashboardPanel.reset();
});
