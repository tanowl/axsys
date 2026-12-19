'use strict';
// requestSync / runRequested: which boards a change reaches, and that a busy board is retried.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

let devices = [];
let checks = [];
let busyTimes = 0;
function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('db', {
  query: async (sql, params) => {
    if (/FROM devices ORDER BY name/.test(sql)) return devices;
    if (/SELECT sync_apply FROM devices WHERE id/.test(sql)) return devices.filter(d => d.id === params[0]);
    return [];
  },
  execute: async () => ({}),
});
stub('lib/syncMonitor', {
  checkDevice: async d => {
    checks.push(d.name);
    if (busyTimes > 0) { busyTimes--; return null; }       // a check already running
    return { ok: 1, n_missing: 0, n_extra: 0, n_mismatched: 0 };   // in step: nothing to write
  },
});
const syncApply = require('../lib/syncApply');

beforeEach(() => {
  checks = []; busyTimes = 0;
  devices = [
    { id: 1, name: 'Pool',  ip: '1.1.1.1', type: 'C3-400', sync_apply: 1 },
    { id: 2, name: 'Lobby', ip: '1.1.1.2', type: 'C3-200', sync_apply: 0 },
    { id: 3, name: 'Relay', ip: 'mqtt://x', type: 'MQTT',  sync_apply: 1 },
  ];
});

test('a change checks every ZKTeco board with auto sync on, whatever its stored status', async () => {
  devices[0].status = 'offline';
  await syncApply.runRequested('test', 1);
  assert.deepEqual(checks, ['Pool'], 'Lobby has auto sync off; the MQTT relay has no cards');
});

test('a busy board is tried again instead of being dropped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  busyTimes = 2;
  await syncApply.runRequested('test', 1);
  assert.deepEqual(checks, ['Pool']);
  t.mock.timers.tick(15000); await new Promise(r => setImmediate(r));
  assert.deepEqual(checks, ['Pool', 'Pool']);
  t.mock.timers.tick(15000); await new Promise(r => setImmediate(r));
  assert.deepEqual(checks, ['Pool', 'Pool', 'Pool'], 'third try succeeds');
  t.mock.timers.tick(60000); await new Promise(r => setImmediate(r));
  assert.equal(checks.length, 3, 'no more retries once done');
});
