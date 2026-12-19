'use strict';
// ADAPTER_READ_ONLY (the default): every write endpoint is refused with 423 before it
// reaches a board; door open and reads still work.
process.env.ZK_ADAPTER_TEST = '1';
delete process.env.ADAPTER_READ_ONLY;
process.env.CONTROLLERS = '';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let mod, base;
const calls = [];
before(async () => {
  mod = require('../index.js');
  await new Promise(r => mod.adapterServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mod.adapterServer.address().port}`;
  const rec = name => async (...a) => { calls.push(name); return name === 'readAllUsers' ? { complete: true, users: [] } : name === 'readAllAuthorize' ? { complete: true, rules: [] } : true; };
  mod.controllers.set('Gate', { name: 'Gate', ip: '10.0.0.5', connected: true,
    openDoor: rec('openDoor'), setKeepOpen: rec('setKeepOpen'), setDoorOptions: rec('setDoorOptions'), setUser: rec('setUser'),
    deleteUser: rec('deleteUser'), syncTimezone: rec('syncTimezone'), clearData: rec('clearData'),
    readAllUsers: rec('readAllUsers'), readAllAuthorize: rec('readAllAuthorize') });
});
after(() => { try { mod.adapterServer.close(); } catch (_) {} });

const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('writes are refused with 423 and never reach the board', async () => {
  for (const p of ['/door-mode', '/door-options', '/board-options', '/user', '/user/delete', '/timezone', '/clear']) {
    const r = await post(p, { controllerSn: 'Gate', pin: 1 });
    assert.equal(r.status, 423, p);
  }
  assert.deepEqual(calls, []);
});

test('door open and reads still work', async () => {
  assert.equal((await post('/unlock', { controllerSn: 'Gate', doorNumber: 1 })).status, 200);
  assert.equal((await fetch(`${base}/users?controllerSn=Gate`)).status, 200);
  assert.deepEqual(calls, ['openDoor', 'readAllUsers', 'readAllAuthorize']);
});
