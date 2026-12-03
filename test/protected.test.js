'use strict';
// The protected-name check must not be bypassed by case, spacing or an .exe suffix.
const test = require('node:test');
const assert = require('node:assert');
const { extension } = require('./support/load');

test('protected names match regardless of case, spaces and .exe', () => {
  const { ext } = extension();
  for (const name of ['svchost', 'SVCHOST', 'svchost.exe', 'Csrss.EXE', ' dwm', 'vmmem ', 'Vmwp.exe']) {
    assert.equal(ext.isProtected(name), true, name);
  }
  for (const name of ['python', 'Code', 'svchost2', '', null, undefined]) {
    assert.equal(ext.isProtected(name), false, String(name));
  }
});
