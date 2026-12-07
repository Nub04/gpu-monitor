'use strict';
// Properties of the helper's source (media/gpumon.cs) that the extension relies on and
// that cannot be run here: the helper is a Windows program.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'media', 'gpumon.cs'), 'utf8').replace(/\r\n/g, '\n');
const MAIN = SRC.slice(SRC.indexOf('private static int Main('), SRC.indexOf('private static int Clamp('));

test('stdin is watched before the slow start-up, so the helper exits when the extension host is gone at any point', () => {
  const reader = MAIN.indexOf('reader.Start()');
  assert.ok(reader > 0, 'reader thread not found');
  // Opening DXGI and the PDH counter query can take seconds on a busy machine.
  for (const slow of ['Dxgi.Enumerate(', 'col.Open()', 'col.ReadPower()', 'col.Collect()']) {
    const at = MAIN.indexOf(slow);
    assert.ok(at > reader, `${slow} runs before stdin is watched`);
  }
  // End of stdin ends the process, also when reading fails.
  const commands = SRC.slice(SRC.indexOf('private static void ReadCommands()'));
  assert.match(commands, /while \(\(line = input\.ReadLine\(\)\) != null\)[\s\S]*?catch \{ \}[\s\S]*?Environment\.Exit\(0\);/);
});

test('libraries loaded at run time come from System32 only', () => {
  assert.match(SRC, /^\[assembly: DefaultDllImportSearchPaths\(DllImportSearchPath\.System32\)\]$/m);
  // The first statement of Main.
  assert.match(MAIN, /^private static int Main\(string\[\] args\)\s*\{\s*(\/\/[^\n]*\n\s*)*try \{ SetDefaultDllDirectories\(0x800\); \} catch \{ \}/);
});
