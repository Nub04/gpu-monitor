#!/usr/bin/env node
'use strict';
// Checks a helper on the runner that has just built it (CI, Windows x64 and Arm):
//
//   node scripts/smoke-helper.js <folder> <rid>
//
// The folder must hold gpumon.exe and nothing else, built for the rid's CPU. The helper is
// started with the arguments the extension gives it (HELPER_ARGS). Within 15 s it must
// print two snapshots (JSON lines with an adapters list): the extension counts a helper
// as working only at its second one, the first that can carry counter data. Then its
// stdin is closed, as when the extension host goes away, and it must exit with code 0
// within 2 s. A runner has no real GPU, so no adapters, or only a basic display adapter,
// is a pass. The result, with the SHA-256, is printed and added to the job summary when
// GITHUB_STEP_SUMMARY is set. Plain Node, no dependencies.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const EXE = 'gpumon.exe';
const HELPER_ARGS = ['--interval', '1000', '--rows', '5', '--processes'];
const RID_MACHINE = { 'win-x64': 'x64', 'win-arm64': 'arm64' };
const MACHINES = { 0x8664: 'x64', 0xaa64: 'arm64', 0x014c: 'x86' };

const seconds = (ms) => `${Math.round(ms / 100) / 10} s`;

/** Why the folder is not just gpumon.exe as a plain file, or null. */
function folderProblem(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  }
  catch (e) {
    return `${dir} cannot be read (${e.code ?? e.message})`;
  }
  if (!entries.length) {
    return `${dir} holds nothing`;
  }
  const others = entries.filter(e => e.name !== EXE).map(e => e.name);
  if (others.length) {
    return `${dir} must hold ${EXE} and nothing else; it also holds: ${others.join(', ')}`;
  }
  return entries[0].isFile() ? null : `${path.join(dir, EXE)} is not a plain file`;
}

/** The CPU a Windows program is built for, from its PE header: x64, arm64, x86, the raw value, or null. */
function peMachine(buf) {
  if (buf.length < 0x40 || buf.toString('latin1', 0, 2) !== 'MZ') {
    return null;
  }
  const at = buf.readUInt32LE(0x3c);
  if (at + 6 > buf.length || buf.toString('latin1', at, at + 4) !== 'PE\0\0') {
    return null;
  }
  const m = buf.readUInt16LE(at + 4);
  return MACHINES[m] ?? `0x${m.toString(16).padStart(4, '0')}`;
}

/**
 * Start the helper and follow it: snapshots in the first snapshotMs, then how it exits
 * once its stdin is closed. Resolves with what was seen and a list of problems.
 */
function runHelper(command, args, { snapshotMs = 15000, exitMs = 2000, snapshots: need = 2 } = {}) {
  return new Promise(resolve => {
    const r = { problems: [], snapshots: [], otherLines: 0, exitCode: null, exitAfterMs: null, stderr: '' };
    const t0 = Date.now();
    let closedAt = 0;
    let done = false;
    let snapTimer;
    let exitTimer;
    let child;
    const finish = () => {
      if (!done) {
        done = true;
        clearTimeout(snapTimer);
        clearTimeout(exitTimer);
        resolve(r);
      }
    };
    const closeStdin = () => {
      if (!closedAt) {
        closedAt = Date.now();
        child.stdin.end();
        exitTimer = setTimeout(() => {
          r.problems.push(`still running ${seconds(exitMs)} after its stdin was closed; ended`);
          try { child.kill(); } catch { /* gone */ }
          finish();
        }, exitMs);
      }
    };
    try {
      child = cp.spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    }
    catch (e) {
      r.problems.push(`could not be started (${e.code ?? e.message})`);
      finish();
      return;
    }
    child.on('error', e => {
      if (child.pid === undefined) {
        r.problems.push(`could not be started (${e.code ?? e.message})`);
        finish();
      }
    });
    child.stdin.on('error', () => { });
    child.stderr.on('data', d => {
      if (r.stderr.length < 4000) {
        r.stderr += String(d);
      }
    });
    child.on('exit', code => {
      if (done) {
        return;
      }
      r.exitCode = code;
      if (!closedAt) {
        r.problems.push(`exited before its stdin was closed (code ${code}), after ${r.snapshots.length} snapshot(s)`);
      }
      else {
        r.exitAfterMs = Date.now() - closedAt;
        if (code !== 0) {
          r.problems.push(`exited with code ${code} after its stdin was closed`);
        }
      }
      finish();
    });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      let obj;
      try {
        obj = JSON.parse(line);
      }
      catch {
        r.otherLines++;
        return;
      }
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.adapters)) {
        r.otherLines++;
        return;
      }
      if (closedAt) {
        return;
      }
      r.snapshots.push({ ms: Date.now() - t0, source: obj.source ?? null, args: obj.args, adapters: obj.adapters.map(a => String(a?.name ?? '?')) });
      if (r.snapshots.length >= need) {
        clearTimeout(snapTimer);
        closeStdin();
      }
    });
    snapTimer = setTimeout(() => {
      const n = r.snapshots.length;
      r.problems.push(`${n} snapshot${n === 1 ? '' : 's'} within ${seconds(snapshotMs)}, ${need} needed`);
      closeStdin();
    }, snapshotMs);
  });
}

/** The result as Markdown for the job summary. */
function summary(rid, info, r, problems) {
  const lines = [`### gpumon.exe for ${rid}`, '', '| | |', '|---|---|',
    `| SHA-256 | \`${info.sha256}\` |`, `| Size | ${info.size} bytes |`, `| Built for | ${info.machine ?? 'not a Windows program'} |`];
  if (r) {
    r.snapshots.forEach((s, i) => lines.push(`| Snapshot ${i + 1} | after ${s.ms} ms, source ${s.source}, adapters: ${s.adapters.join(', ') || 'none'} |`));
    lines.push(`| Exit after stdin closed | ${r.exitAfterMs === null ? 'none' : `${r.exitAfterMs} ms, code ${r.exitCode}`} |`);
    if (r.otherLines) {
      lines.push(`| Other output lines | ${r.otherLines} |`);
    }
  }
  lines.push(`| Result | ${problems.length ? `failed: ${problems.join('; ')}` : 'passed'} |`, '');
  return lines.join('\n') + '\n';
}

async function main(argv, { run = runHelper, env = process.env, print = (l) => process.stdout.write(l + '\n') } = {}) {
  const [dir, rid] = argv;
  if (!dir || !RID_MACHINE[rid] || argv.length !== 2) {
    print(`usage: node scripts/smoke-helper.js <folder> <rid>  (rid: ${Object.keys(RID_MACHINE).join(', ')})`);
    return 2;
  }
  const problems = [];
  const bad = folderProblem(dir);
  if (bad) {
    print(bad);
    return 1;
  }
  const exe = path.join(dir, EXE);
  const bytes = fs.readFileSync(exe);
  const info = { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length, machine: peMachine(bytes) };
  print(`${EXE} for ${rid}: ${info.size} bytes, built for ${info.machine ?? 'nothing (not a Windows program)'}, SHA-256 ${info.sha256}`);
  let r;
  if (info.machine !== RID_MACHINE[rid]) {
    problems.push(`built for ${info.machine ?? 'no Windows CPU'}, not ${RID_MACHINE[rid]}`);
  }
  else {
    r = await run(exe, HELPER_ARGS);
    r.snapshots.forEach((s, i) => print(`snapshot ${i + 1} after ${s.ms} ms: source ${s.source}, adapters: ${s.adapters.join(', ') || 'none'}`));
    print(r.exitAfterMs === null ? 'no exit after stdin closed' : `exited ${r.exitAfterMs} ms after stdin closed, code ${r.exitCode}`);
    if (r.otherLines) {
      print(`${r.otherLines} other output line(s)`);
    }
    if (r.stderr) {
      print(`error output: ${r.stderr.trim()}`);
    }
    problems.push(...r.problems);
  }
  print(problems.length ? `FAILED: ${problems.join('; ')}` : 'passed');
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary(rid, info, r, problems));
  }
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { HELPER_ARGS, RID_MACHINE, folderProblem, peMachine, runHelper, summary, main };
