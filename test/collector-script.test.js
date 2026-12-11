'use strict';
// The PowerShell fallback collector (media/gpu-collector.ps1).
//
// The live test runs Windows PowerShell, so it is opt-in: set GPU_MONITOR_PS_TEST=1 on
// Windows, or in WSL with powershell.exe reachable. It runs a copy of the script cut off
// before its streaming counter query, so the copy exits by itself after the first
// snapshot and nothing has to be stopped.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'media', 'gpu-collector.ps1');
const WSL_PS = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

function powershell() {
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(p) ? p : null;
  }
  return process.platform === 'linux' && fs.existsSync(WSL_PS) ? WSL_PS : null;
}

/** The script up to its first snapshot, written to a temporary folder. */
function firstSnapshotCopy() {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const cut = src.indexOf('Get-Counter -Counter $paths');
  assert.ok(cut > 0, 'streaming query not found');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-ps-'));
  const file = path.join(dir, 'first.ps1');
  fs.writeFileSync(file, src.slice(0, cut) + 'exit 0\n');
  return { dir, file };
}

test('Add-Type does not turn compiler warnings into a failed DXGI lookup', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const calls = src.split('\n').filter(l => /\bAdd-Type\b/.test(l) && !l.trim().startsWith('#'));
  assert.ok(calls.length >= 1);
  for (const l of calls) {
    assert.match(l, /-IgnoreWarnings\b/, l.trim());
  }
});

const ps = powershell();
test('a LIB variable naming a missing folder still gives the DXGI adapters',
  { skip: (!ps && 'needs Windows PowerShell') || (process.env.GPU_MONITOR_PS_TEST !== '1' && 'runs the real collector, so only on request: GPU_MONITOR_PS_TEST=1') }, () => {
    const { dir, file } = firstSnapshotCopy();
    try {
      const script = process.platform === 'win32' ? file : cp.execFileSync('wslpath', ['-w', file]).toString().trim();
      const env = { ...process.env, LIB: 'C:\\gpu-monitor-test-missing\\lib' };
      if (process.platform !== 'win32') {
        env.WSLENV = [process.env.WSLENV, 'LIB'].filter(Boolean).join(':');
      }
      const out = cp.execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-IntervalMs', '2000'],
        { env, timeout: 60000, windowsHide: true }).toString();
      const snap = JSON.parse(out.split(/\r?\n/)[0]);
      assert.ok(Array.isArray(snap.adapters) && snap.adapters.length > 0, out.slice(0, 400));
      for (const a of snap.adapters) {
        assert.match(a.source, /^dxgi\+/, `${a.name}: ${a.source}`);
      }
    }
    finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
