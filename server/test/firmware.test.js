'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { refreshFirmware } = require('../lib/firmware');

function db(rows) {
  const updates = [];
  return {
    updates,
    query: async () => rows.map(r => ({ ...r })),
    execute: async (sql, params) => { updates.push(params); },
  };
}
const quiet = { log() {} };

test('saves a new or changed version, matched by name then IP; leaves the rest alone', async () => {
  const d = db([
    { id: 1, name: 'Board A', ip: '10.0.0.11', firmware: null },
    { id: 2, name: 'Board B', ip: '10.0.0.12', firmware: 'AC Ver 4.7.8.3033' },
    { id: 3, name: 'Board C', ip: '10.0.0.13', firmware: 'AC Ver 4.3.4' },
    { id: 4, name: 'Board D', ip: '10.0.0.14', firmware: 'AC Ver 4.3.4' },
  ]);
  const list = async () => ({ status: 200, body: [
    { name: 'Board A', ip: '10.0.0.11', firmware: 'AC Ver 4.7.8.3033' },  // new
    { name: 'Board B', ip: '10.0.0.12', firmware: 'AC Ver 4.7.8.3033' },          // unchanged
    { name: 'Test Board', ip: '10.0.0.13', firmware: 'AC Ver 5.4.3' },         // by IP, changed
    { name: 'Board D', ip: '10.0.0.14', firmware: null },                        // not read yet: keep the old one
    { name: 'Unknown', ip: '10.0.0.9', firmware: 'AC Ver 1' },                     // no such device
  ] });
  assert.strictEqual(await refreshFirmware({ list, ...d, log: quiet }), 2);
  assert.deepStrictEqual(d.updates, [['AC Ver 4.7.8.3033', 1], ['AC Ver 5.4.3', 3]]);
});

test('adapter down or a bad answer changes nothing', async () => {
  for (const res of [{ status: 502, body: {} }, { status: 200, body: 'oops' }, null]) {
    const d = db([{ id: 1, name: 'A', ip: '1.1.1.1', firmware: 'x' }]);
    assert.strictEqual(await refreshFirmware({ list: async () => res, ...d, log: quiet }), 0);
    assert.strictEqual(d.updates.length, 0);
  }
});
