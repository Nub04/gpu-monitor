'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { NvidiaSource, mergeNvidia, rowToAdapter } = require('../out/nvidia');

const FULL = '0, NVIDIA GeForce Test GPU, 0, 25, 400, 8000, 50.50, 10.00, [N/A], 200, 400, [N/A], P8, 0x0000000000000404, 0, 0, 3000, 4, 16, 600.00';
const BASIC = '1, Tesla T4, 12, 1, 100, 15360, 40, 30.1, 70, 585, 5000, [N/A]';

test('parses a full row, including the clock limit bits', () => {
  const nv = new NvidiaSource(() => { });
  assert.equal(nv.parse(FULL), true);
  const [r] = nv.latest(1000);
  assert.equal(r.name, 'NVIDIA GeForce Test GPU');
  assert.equal(r.tempC, 50.5);
  assert.equal(r.powerLimitW, null);
  assert.equal(r.fanPct, null);
  assert.equal(r.pstate, 'P8');
  assert.deepEqual(r.limits, ['power cap', 'reliability']);
  assert.equal(r.pcie, 'Gen4 x16');
  assert.equal(r.driver, '600.00');
});

test('parses a row of the basic field set and rejects junk', () => {
  const nv = new NvidiaSource(() => { });
  assert.equal(nv.parse(BASIC), true);
  assert.equal(nv.parse('NVIDIA-SMI has failed because it could not communicate with the driver'), false);
  assert.equal(nv.parse(''), false);
  const [r] = nv.latest(1000);
  assert.equal(r.index, 1);
  assert.equal(r.pstate, null);
  assert.equal(r.limits, null);
});

test('readings older than the limit are not returned', () => {
  const nv = new NvidiaSource(() => { });
  nv.parse(FULL);
  const real = Date.now;
  try {
    Date.now = () => real() + 10000;
    assert.equal(nv.latest(5000).length, 0);
  }
  finally {
    Date.now = real;
  }
});

test('merges rows into NVIDIA adapters by name and keeps the counter load', () => {
  const nv = new NvidiaSource(() => { });
  nv.parse(FULL);
  const adapters = [
    { id: 0, name: 'Intel(R) Graphics', vendor: 'intel', integrated: true, util: 3, engines: {}, memUsedMB: null, memTotalMB: null, memSharedMB: 10 },
    { id: 1, name: 'NVIDIA GeForce Test GPU', vendor: 'nvidia', integrated: false, util: 41, engines: {}, memUsedMB: 1, memTotalMB: 2, memSharedMB: 0 }
  ];
  mergeNvidia(adapters, nv.latest(1000));
  assert.equal(adapters[0].tempC, undefined);
  assert.equal(adapters[1].util, 41);
  assert.equal(adapters[1].nvmlUtil, 0);
  assert.equal(adapters[1].memTotalMB, 8000);
  assert.equal(adapters[1].nvidia, true);
  const a = rowToAdapter(nv.latest(1000)[0], 5);
  assert.equal(a.id, 5);
  assert.equal(a.vendor, 'nvidia');
});

test('reads only plain decimals as numbers', () => {
  const read = (v) => {
    const nv = new NvidiaSource(() => { });
    assert.equal(nv.parse(`0, GPU, ${v}, 0, 0, 0, 0, 0, 0, 0, 0, 0`), true);
    return nv.latest(1000)[0].util;
  };
  const cases = { '42': 42, ' 7.25 ': 7.25, '-3': -3, '-0.5': -0.5, '00.10': 0.1, '9\r': 9,
    '': null, '-': null, '.': null, '1.': null, '.5': null, '+1': null, '1e3': null, '1.2.3': null, '--1': null,
    '[N/A]': null, '[Not Supported]': null, 'NaN': null, 'Infinity': null, '0x1f': null, '1_0': null, '1 2': null,
    '١': null, '１': null };
  for (const [v, want] of Object.entries(cases)) {
    assert.strictEqual(read(v), want, JSON.stringify(v));
  }
  const nv = new NvidiaSource(() => { });
  nv.parse(FULL.replace(', 4, 16, ', ', [N/A], 16, '));
  assert.equal(nv.latest(1000)[0].pcie, null);
  nv.parse(FULL.replace(', 4, 16, ', ', 3, [N/A], '));
  assert.equal(nv.latest(1000)[0].pcie, 'Gen3 x?');
});
