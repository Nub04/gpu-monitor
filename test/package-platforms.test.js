'use strict';
// scripts/package-platforms.js, which CI runs to build the three packages: the checks it
// makes on each package's contents, and the zip reader those checks use.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const pack = require('../scripts/package-platforms');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** A zip file holding these entries ([name, content, deflate?]), as a minimal writer. */
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text, deflate] of entries) {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, body);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(body.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

test('reads stored and deflated entries back', () => {
  const big = 'gpu '.repeat(5000);
  const files = pack.readZip(zip([['a.txt', 'stored'], ['dir/b.js', big, true], ['empty', '']]));
  assert.deepStrictEqual([...files.keys()], ['a.txt', 'dir/b.js', 'empty']);
  assert.equal(files.get('a.txt').toString(), 'stored');
  assert.equal(files.get('dir/b.js').toString(), big);
  assert.equal(files.get('empty').length, 0);
});

test('a damaged zip is refused', () => {
  const good = zip([['a.txt', 'some content', true]]);
  assert.throws(() => pack.readZip(Buffer.from('not a zip')), /not a zip/);
  const bad = Buffer.from(good);
  bad[40] ^= 0xff;
  assert.throws(() => pack.readZip(bad), /a\.txt/);
  assert.throws(() => pack.readZip(zip([['a', 'x'], ['a', 'y']])), /twice/);
});

test('package names', () => {
  assert.equal(pack.packageName('gpu-monitor', '0.4.0', 'win32-x64'), 'gpu-monitor-win32-x64-0.4.0.vsix');
  assert.equal(pack.packageName('gpu-monitor', '0.4.0', 'win32-arm64'), 'gpu-monitor-win32-arm64-0.4.0.vsix');
  assert.equal(pack.packageName('gpu-monitor', '0.4.0', 'universal'), 'gpu-monitor-0.4.0.vsix');
  assert.deepStrictEqual(pack.TARGETS.map(t => [t.kind, t.rid]), [['win32-x64', 'win-x64'], ['win32-arm64', 'win-arm64'], ['universal', undefined]]);
});

const X64 = Buffer.from('x64 helper');
const ARM = Buffer.from('arm helper');
/** The compiled table, as tsc writes it. */
const table = (hashes) => '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.HELPER_SHA256 = void 0;\n'
  + `exports.HELPER_SHA256 = {\n${Object.entries(hashes).map(([k, v]) => `    '${k}': '${v}'`).join(',\n')}\n};\n`;

test('the compiled hash table is read by rid', () => {
  assert.deepStrictEqual(pack.compiledHashes(table({ 'win-arm64': sha(ARM), 'win-x64': sha(X64) })), { 'win-arm64': sha(ARM), 'win-x64': sha(X64) });
  assert.deepStrictEqual(pack.compiledHashes('exports.HELPER_SHA256 = {};\n'), {});
});

/** The files of a package as vsce makes it, for this target. */
function files(kind) {
  const target = kind === 'universal' ? '' : ` TargetPlatform="${kind}"`;
  const f = new Map(Object.entries({
    'extension.vsixmanifest': `<PackageManifest><Metadata><Identity Language="en-US" Id="gpu-monitor" Version="0.4.0" Publisher="Nub04"${target}/></Metadata></PackageManifest>`,
    '[Content_Types].xml': '<Types/>',
    'extension/package.json': '{}',
    'extension/readme.md': '#',
    'extension/changelog.md': '#',
    'extension/LICENSE.txt': 'MIT',
    'extension/out/extension.js': '',
    'extension/out/gpuService.js': '',
    'extension/out/helperHashes.js': table({ 'win-arm64': sha(ARM), 'win-x64': sha(X64) }),
    'extension/media/gpu-collector.ps1': '',
    'extension/media/gpumon.cs': '',
    'extension/media/gpumon.csproj': ''
  }).map(([k, v]) => [k, Buffer.from(v)]));
  if (kind === 'win32-x64') {
    f.set('extension/bin/win-x64/gpumon.exe', X64);
  }
  if (kind === 'win32-arm64') {
    f.set('extension/bin/win-arm64/gpumon.exe', ARM);
  }
  return f;
}

const T = Object.fromEntries(pack.TARGETS.map(t => [t.kind, t]));

test('each package as it should be passes', () => {
  for (const kind of ['win32-x64', 'win32-arm64', 'universal']) {
    assert.deepStrictEqual(pack.checkPackage(files(kind), T[kind]), [], kind);
  }
});

test('a platform package carries its own helper only', () => {
  const missing = files('win32-x64');
  missing.delete('extension/bin/win-x64/gpumon.exe');
  assert.match(pack.checkPackage(missing, T['win32-x64']).join('\n'), /missing extension\/bin\/win-x64\/gpumon\.exe/);
  const both = files('win32-x64');
  both.set('extension/bin/win-arm64/gpumon.exe', ARM);
  assert.match(pack.checkPackage(both, T['win32-x64']).join('\n'), /extension\/bin\/win-arm64\/gpumon\.exe, which is not for win32-x64/);
  const extra = files('win32-arm64');
  extra.set('extension/bin/win-arm64/version.dll', Buffer.from('x'));
  assert.match(pack.checkPackage(extra, T['win32-arm64']).join('\n'), /version\.dll/);
});

test('the universal package has no bin folder at all', () => {
  const f = files('universal');
  f.set('extension/bin/win-x64/gpumon.exe', X64);
  assert.match(pack.checkPackage(f, T.universal).join('\n'), /universal package must have no bin\//);
});

test('the helper in a package must have the hash compiled into that package', () => {
  const f = files('win32-arm64');
  f.set('extension/bin/win-arm64/gpumon.exe', Buffer.from('another helper'));
  assert.match(pack.checkPackage(f, T['win32-arm64']).join('\n'), /SHA-256 of extension\/bin\/win-arm64\/gpumon\.exe .* is not the one compiled into out\/helperHashes\.js/);
  const unpinned = files('win32-x64');
  unpinned.set('extension/out/helperHashes.js', Buffer.from(table({})));
  assert.match(pack.checkPackage(unpinned, T['win32-x64']).join('\n'), /\(none\)/);
});

test('the manifest names the package target, and the universal one names none', () => {
  const x64 = files('win32-x64');
  x64.set('extension.vsixmanifest', files('universal').get('extension.vsixmanifest'));
  assert.match(pack.checkPackage(x64, T['win32-x64']).join('\n'), /target platform .*none.*win32-x64/);
  const uni = files('universal');
  uni.set('extension.vsixmanifest', files('win32-arm64').get('extension.vsixmanifest'));
  assert.match(pack.checkPackage(uni, T.universal).join('\n'), /target platform win32-arm64/);
});

test('no workflow files, tests, scripts, sources or anything unexpected', () => {
  const cases = [
    ['extension/.github/workflows/ci.yml', /\.github/],
    ['extension/test/helper.test.js', /tests/],
    ['extension/scripts/write-helper-hashes.js', /scripts/],
    ['extension/src/gpuService.ts', /sources/],
    ['extension/out/gpuService.js.map', /unexpected/],
    ['extension/node_modules/x/index.js', /unexpected/],
    ['extension/tsconfig.json', /unexpected/],
    ['extension/dist/SHA256SUMS', /unexpected/]
  ];
  for (const [name, why] of cases) {
    const f = files('universal');
    f.set(name, Buffer.from('x'));
    const problems = pack.checkPackage(f, T.universal);
    assert.equal(problems.length, 1, `${name}: ${problems.join('; ')}`);
    assert.match(problems[0], why, name);
    assert.ok(problems[0].includes(name), problems[0]);
  }
  const f = files('universal');
  f.delete('extension/out/extension.js');
  assert.match(pack.checkPackage(f, T.universal).join('\n'), /missing extension\/out\/extension\.js/);
});

test('all three packages must carry the same compiled code', () => {
  const sets = ['win32-x64', 'win32-arm64', 'universal'].map(kind => ({ name: kind, files: files(kind) }));
  assert.deepStrictEqual(pack.sameOut(sets), []);
  sets[1].files.set('extension/out/gpuService.js', Buffer.from('changed'));
  assert.match(pack.sameOut(sets).join('\n'), /win32-arm64.*out\/gpuService\.js/);
  sets[1].files.set('extension/out/gpuService.js', Buffer.from(''));
  sets[2].files.delete('extension/out/panel.js');
  sets[0].files.set('extension/out/panel.js', Buffer.from(''));
  assert.match(pack.sameOut(sets).join('\n'), /out\/panel\.js/);
});

test('npm run package builds the per-platform packages, not one package with both helpers in it', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(scripts.package, 'node scripts/package-platforms.js dist');
});

const SUMS_COMMIT = '0123456789abcdef0123456789abcdef01234567';

test('SHA256SUMS starts with the commit and ref as comment lines', () => {
  const built = [{ name: 'gpu-monitor-win32-x64-0.4.0.vsix', sha256: sha('a') }, { name: 'gpu-monitor-0.4.0.vsix', sha256: sha('b') }];
  const body = `${sha('a')}  gpu-monitor-win32-x64-0.4.0.vsix\n${sha('b')}  gpu-monitor-0.4.0.vsix\n`;
  assert.equal(pack.sumsText(built, { GITHUB_SHA: SUMS_COMMIT, GITHUB_REF: 'refs/heads/build/0.4.0' }), `# commit ${SUMS_COMMIT}\n# ref refs/heads/build/0.4.0\n${body}`);
  // Outside CI there is nothing to name, so no comment lines.
  assert.equal(pack.sumsText(built, {}), body);
  // A line break in a value cannot add a line.
  assert.equal(pack.sumsText([], { GITHUB_SHA: SUMS_COMMIT, GITHUB_REF: 'refs/heads/a\nb' }), `# commit ${SUMS_COMMIT}\n# ref refs/heads/a b\n`);
});

test('sha256sum -c --strict skips the comment lines of SHA256SUMS and checks every package',
  { skip: process.platform !== 'linux' && 'checked with GNU sha256sum on Linux, where the package job runs it' }, () => {
    const os = require('os');
    const cp = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-sums-'));
    try {
      const names = ['gpu-monitor-win32-x64-0.4.0.vsix', 'gpu-monitor-0.4.0.vsix'];
      const built = names.map((name, i) => {
        fs.writeFileSync(path.join(dir, name), `package ${i}`);
        return { name, sha256: sha(`package ${i}`) };
      });
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), pack.sumsText(built, { GITHUB_SHA: SUMS_COMMIT, GITHUB_REF: 'refs/heads/build/0.4.0' }));
      const r = cp.spawnSync('sha256sum', ['-c', '--strict', 'SHA256SUMS'], { cwd: dir, encoding: 'utf8' });
      assert.ifError(r.error);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout, names.map(n => `${n}: OK\n`).join(''));
    }
    finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
