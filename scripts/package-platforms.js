#!/usr/bin/env node
'use strict';
// Builds the three release packages from one compiled out/ (CI, Linux):
//
//   node scripts/package-platforms.js [output-folder]      (default: dist)
//
// Run it after both helpers are in bin/<rid>/gpumon.exe, after
// `node scripts/write-helper-hashes.js --require win-x64,win-arm64 .` and after compiling.
// It makes
//   gpu-monitor-win32-x64-<version>.vsix     with bin/win-x64/gpumon.exe only,
//   gpu-monitor-win32-arm64-<version>.vsix   with bin/win-arm64/gpumon.exe only,
//   gpu-monitor-<version>.vsix               with no bin/ at all (macOS and Linux use no helper),
// then reads each package back and checks what it holds (checkPackage), that all three
// carry the same out/, and that the helper in each has the hash compiled into it. It
// writes SHA256SUMS next to them, which in CI starts with the commit and ref as comment
// lines. bin/ is moved aside while it runs and put back after.
// Plain Node, no dependencies beyond vsce, which is a dev dependency.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { collect } = require('./write-helper-hashes');

const ROOT = path.join(__dirname, '..');
const TARGETS = [
  { kind: 'win32-x64', rid: 'win-x64' },
  { kind: 'win32-arm64', rid: 'win-arm64' },
  { kind: 'universal', rid: undefined }
];

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function packageName(name, version, kind) {
  return kind === 'universal' ? `${name}-${version}.vsix` : `${name}-${kind}-${version}.vsix`;
}

/** The entries of a zip file: name -> content. Throws on anything damaged or unexpected. */
function readZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    throw new Error('not a zip file');
  }
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('damaged zip directory');
    }
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const at = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + skip;
    if (csize === 0xffffffff || size === 0xffffffff || at === 0xffffffff) {
      throw new Error(`${name}: zip64 is not supported`);
    }
    if (files.has(name)) {
      throw new Error(`${name} is in the zip twice`);
    }
    if (buf.readUInt32LE(at) !== 0x04034b50) {
      throw new Error(`${name}: damaged local header`);
    }
    const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    try {
      data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    }
    catch (e) {
      throw new Error(`${name}: ${e.message}`);
    }
    if (!data) {
      throw new Error(`${name}: compression method ${method} is not supported`);
    }
    if (data.length !== size || zlib.crc32(data) !== crc) {
      throw new Error(`${name}: content does not match its size or CRC`);
    }
    files.set(name, data);
  }
  return files;
}

/** rid -> hash from the compiled out/helperHashes.js. */
function compiledHashes(text) {
  return Object.fromEntries(Array.from(String(text).matchAll(/'(win-[a-z0-9]+)':\s*'([0-9a-f]{64})'/g), m => [m[1], m[2]]));
}

const REQUIRED = ['extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json', 'extension/out/extension.js',
  'extension/out/helperHashes.js', 'extension/media/gpu-collector.ps1', 'extension/media/gpumon.cs', 'extension/media/gpumon.csproj'];
const ALLOWED = [
  /^extension\.vsixmanifest$/,
  /^\[Content_Types\]\.xml$/,
  /^extension\/(package\.json|readme\.md|changelog\.md|LICENSE\.txt)$/,
  /^extension\/out\/[A-Za-z0-9_-]+\.js$/,
  /^extension\/media\/(gpu-collector\.ps1|gpumon\.cs|gpumon\.csproj)$/
];
const NOT_SHIPPED = [
  ['extension/.github/', 'workflow files in .github'],
  ['extension/test/', 'tests'],
  ['extension/scripts/', 'scripts'],
  ['extension/src/', 'sources'],
  ['extension/bench/', 'benchmarks']
];

/** What is wrong with one package's files (name -> content), for its target. */
function checkPackage(files, { kind, rid }) {
  const problems = [];
  for (const name of REQUIRED) {
    if (!files.has(name)) {
      problems.push(`missing ${name}`);
    }
  }
  const helper = rid && `extension/bin/${rid}/gpumon.exe`;
  if (helper && !files.has(helper)) {
    problems.push(`missing ${helper}`);
  }
  for (const name of files.keys()) {
    if (name === helper) {
      continue;
    }
    if (name.startsWith('extension/bin/')) {
      problems.push(!rid ? `carries ${name}, but the universal package must have no bin/`
        : name.startsWith(`extension/bin/${rid}/`) ? `carries ${name}; bin/${rid} may hold gpumon.exe only`
          : `carries ${name}, which is not for ${kind}`);
      continue;
    }
    const banned = NOT_SHIPPED.find(([prefix]) => name.startsWith(prefix));
    if (banned) {
      problems.push(`carries ${name} (${banned[1]} are not shipped)`);
    }
    else if (!ALLOWED.some(re => re.test(name))) {
      problems.push(`unexpected file ${name}`);
    }
  }
  const identity = /<Identity\b[^>]*>/.exec(String(files.get('extension.vsixmanifest') ?? ''))?.[0] ?? '';
  const target = /\bTargetPlatform="([^"]*)"/.exec(identity)?.[1];
  if ((target ?? 'universal') !== kind) {
    problems.push(`the manifest names target platform ${target ?? 'none'}, expected ${rid ? kind : 'none'}`);
  }
  if (helper && files.has(helper)) {
    const pinned = compiledHashes(files.get('extension/out/helperHashes.js') ?? '')[rid];
    const got = sha256(files.get(helper));
    if (got !== pinned) {
      problems.push(`the SHA-256 of ${helper} (${got}) is not the one compiled into out/helperHashes.js (${pinned ?? 'none'})`);
    }
  }
  return problems;
}

/** Problems if the packages ({name, files}) do not all carry the same out/. */
function sameOut(packages) {
  const outOf = (files) => new Map([...files].filter(([n]) => n.startsWith('extension/out/')).map(([n, b]) => [n.slice('extension/'.length), sha256(b)]));
  const [first, ...rest] = packages;
  const ref = outOf(first.files);
  const problems = [];
  for (const other of rest) {
    const mine = outOf(other.files);
    for (const n of new Set([...ref.keys(), ...mine.keys()])) {
      if (!mine.has(n)) {
        problems.push(`${other.name} lacks ${n}, which ${first.name} has`);
      }
      else if (!ref.has(n)) {
        problems.push(`${other.name} has ${n}, which ${first.name} lacks`);
      }
      else if (mine.get(n) !== ref.get(n)) {
        problems.push(`${other.name}: ${n} differs from ${first.name}`);
      }
    }
  }
  return problems;
}

function vsce(args) {
  const bin = path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
  const r = cp.spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    throw new Error(`vsce ${args.join(' ')} failed (${r.error?.message ?? `exit code ${r.status}`})`);
  }
}

/**
 * SHA256SUMS for the packages built. In CI it starts with the commit and ref they were
 * built from, as comment lines, which `sha256sum -c` and `shasum -c` skip.
 */
function sumsText(built, env) {
  const one = (v) => String(v).replace(/[\r\n]+/g, ' ');
  const head = env.GITHUB_SHA ? [`# commit ${one(env.GITHUB_SHA)}\n`, `# ref ${one(env.GITHUB_REF ?? '')}\n`] : [];
  return [...head, ...built.map(b => `${b.sha256}  ${b.name}\n`)].join('');
}

function main(argv, { print = (l) => process.stdout.write(l + '\n'), env = process.env } = {}) {
  const dest = path.resolve(argv[0] ?? path.join(ROOT, 'dist'));
  const { name, version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const bin = path.join(ROOT, 'bin');
  const hashes = collect(ROOT);
  const compiled = compiledHashes(fs.readFileSync(path.join(ROOT, 'out', 'helperHashes.js'), 'utf8'));
  for (const { rid } of TARGETS.filter(t => t.rid)) {
    if (!hashes[rid]) {
      print(`bin/${rid}/gpumon.exe is missing`);
      return 1;
    }
    if (compiled[rid] !== hashes[rid]) {
      print(`out/helperHashes.js does not hold the SHA-256 of bin/${rid}/gpumon.exe; run write-helper-hashes.js and compile first`);
      return 1;
    }
  }
  fs.mkdirSync(dest, { recursive: true });
  const stash = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-pack-'));
  fs.cpSync(bin, path.join(stash, 'bin'), { recursive: true });
  fs.rmSync(bin, { recursive: true, force: true });
  const built = [];
  const problems = [];
  try {
    for (const t of TARGETS) {
      const file = path.join(dest, packageName(name, version, t.kind));
      fs.rmSync(file, { force: true });
      if (t.rid) {
        fs.mkdirSync(path.join(bin, t.rid), { recursive: true });
        fs.copyFileSync(path.join(stash, 'bin', t.rid, 'gpumon.exe'), path.join(bin, t.rid, 'gpumon.exe'));
      }
      try {
        vsce(['package', ...(t.rid ? ['--target', t.kind] : []), '--out', file]);
      }
      finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
      const bytes = fs.readFileSync(file);
      const files = readZip(bytes);
      print(`\n${path.basename(file)}: ${bytes.length} bytes, ${files.size} files`);
      for (const [n, b] of files) {
        print(`  ${String(b.length).padStart(8)}  ${n}`);
      }
      const mine = checkPackage(files, t);
      print(mine.length ? mine.map(p => `  PROBLEM: ${p}`).join('\n') : '  contents as expected');
      problems.push(...mine.map(p => `${path.basename(file)}: ${p}`));
      built.push({ name: path.basename(file), files, size: bytes.length, sha256: sha256(bytes) });
    }
  }
  finally {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.cpSync(path.join(stash, 'bin'), bin, { recursive: true });
    fs.rmSync(stash, { recursive: true, force: true });
  }
  problems.push(...sameOut(built));
  if (problems.length) {
    print(`\nFAILED:\n${problems.join('\n')}`);
    return 1;
  }
  const sums = sumsText(built, env);
  fs.writeFileSync(path.join(dest, 'SHA256SUMS'), sums);
  print(`\nall three packages carry the same out/\n\nSHA256SUMS\n${sums}`);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, ['### Packages', '', '| Package | Size | SHA-256 |', '|---|---|---|',
      ...built.map(b => `| ${b.name} | ${b.size} bytes | \`${b.sha256}\` |`), '',
      `Helpers: win-x64 \`${hashes['win-x64']}\`, win-arm64 \`${hashes['win-arm64']}\``, ''].join('\n') + '\n');
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  }
  catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { TARGETS, packageName, readZip, compiledHashes, checkPackage, sameOut, sumsText, main };
