#!/usr/bin/env node
'use strict';
// Pins the SHA-256 of each bundled helper into src/helperHashes.ts.
//
//   node scripts/write-helper-hashes.js <dir-with-bin> [output-file]
//
// Reads <dir-with-bin>/bin/<rid>/gpumon.exe for each rid present (win-x64, win-arm64) and
// rewrites the output file (default: src/helperHashes.ts next to this script) with their
// hashes, then prints them. A release build runs it before compiling. Each bin/<rid>
// folder must hold gpumon.exe and nothing else, since the extension refuses a helper
// folder with anything else in it. With no bin folder the table is written empty.
// Plain Node, no dependencies.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RIDS = ['win-arm64', 'win-x64'];
const EXE = 'gpumon.exe';

const HEADER = `// SHA-256 of each bundled helper, bin/<rid>/gpumon.exe, by rid (win-x64, win-arm64), in
// lowercase hex. The extension runs a bundled helper only when its hash is listed here
// and matches the file. In git this table is empty: a build from source carries no
// helper and builds one on the machine instead. A release build rewrites this file with
// scripts/write-helper-hashes.js before it compiles.
`;

/** rid -> lowercase hex SHA-256 of bin/<rid>/gpumon.exe under dir. Throws on anything unexpected. */
function collect(dir) {
  const bin = path.join(dir, 'bin');
  const hashes = {};
  let entries;
  try {
    entries = fs.readdirSync(bin, { withFileTypes: true });
  }
  catch (e) {
    if (e.code === 'ENOENT') {
      return hashes;
    }
    throw e;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !RIDS.includes(e.name)) {
      throw new Error(`bin/${e.name}: only the folders ${RIDS.join(' and ')} belong in bin`);
    }
    const files = fs.readdirSync(path.join(bin, e.name), { withFileTypes: true });
    if (files.length !== 1 || files[0].name !== EXE || !files[0].isFile()) {
      throw new Error(`bin/${e.name} must hold ${EXE} and nothing else; it holds: ${files.map(f => f.name).join(', ') || 'nothing'}`);
    }
    hashes[e.name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(bin, e.name, EXE))).digest('hex');
  }
  return hashes;
}

/** The TypeScript source of src/helperHashes.ts for these hashes. */
function render(hashes) {
  const keys = Object.keys(hashes).sort();
  const body = keys.length ? `{\n${keys.map(k => `  '${k}': '${hashes[k]}'`).join(',\n')}\n}` : '{}';
  return `${HEADER}export const HELPER_SHA256: Readonly<Record<string, string>> = ${body};\n`;
}

function main(argv) {
  const [dir, out = path.join(__dirname, '..', 'src', 'helperHashes.ts')] = argv;
  if (!dir) {
    process.stderr.write('usage: node scripts/write-helper-hashes.js <dir-with-bin> [output-file]\n');
    return 2;
  }
  let hashes;
  try {
    hashes = collect(path.resolve(dir));
  }
  catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  fs.writeFileSync(out, render(hashes));
  const keys = Object.keys(hashes).sort();
  process.stdout.write(keys.length ? keys.map(k => `${k} ${hashes[k]}\n`).join('') : 'no bundled helper found; the table is empty\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { collect, render, RIDS };
