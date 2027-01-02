'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');

let devices, helperCalls, adapterCalls, writes, audits, helperReply, adapterBoards, boardAt;
const stub = (rel, exports) => { const f = require.resolve(path.join('..', rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
stub('db', {
  query: async (sql, p = []) => (/serial_number = \?/.test(sql) ? devices.filter(d => d.serial_number === p[0]) : devices.map(d => ({ ...d }))),
  execute: async (sql, p) => { writes.push([sql.split(' ')[0], p]); return { insertId: 9 }; },
  pool: { end: async () => {} },
});
let admin = true;
stub('middleware/auth', { requireAuth: (q, _r, n) => { q.user = { id: 1 }; n(); }, requireAdmin: (_q, r, n) => (admin ? n() : r.status(403).json({ error: 'Admin only' })) });
stub('middleware/audit', { audit: async (_r, a, d) => audits.push([a, d]) });
stub('adapterClient', { zkCall: async (p, body) => {
  adapterCalls.push([p.split('?')[0], body]);
  if (p === '/devices') return { status: 200, body: adapterBoards };
  if (p.startsWith('/identity')) return { status: 200, body: { serial: 'LIVE', model: 'C3-400', doors: 4 } };
  if (p === '/moved') return { status: 200, body: { followed: true } };
  return { status: 200, body: { ok: true } };
}, mqttCall: async () => ({ status: 200, body: {} }) });
stub('lib/boardSetupClient', { helper: async (m, p, body) => { helperCalls.push([p, body]); return helperReply(p, body); } });

let server, base;
before(async () => {
  const express = require('express'); const app = express(); app.use(express.json());
  app.use('/s', require('../routes/boardSetup'));
  server = http.createServer(app); await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/s`;
});
after(() => new Promise(r => server.close(r)));
beforeEach(() => {
  admin = true; helperCalls = []; adapterCalls = []; writes = []; audits = [];
  devices = [{ id: 1, name: 'Garage', ip: '192.168.0.201', type: 'C3-400', door_count: 4, serial_number: 'OLD' }, { id: 2, name: 'Live', ip: '192.168.0.50', type: 'C3-400', door_count: 4, serial_number: 'LIVE' }, { id: 3, name: 'Relay', ip: 'mqtt://x', type: 'MQTT' }];
  adapterBoards = [{ name: 'Live', ip: '192.168.0.50', connected: true }, { name: 'Garage', ip: '192.168.0.201', connected: false }];
  boardAt = { serial: 'NEW1', model: 'C3-200', doors: 2, mac: 'm1' };
  helperReply = p => ({ '/find': { boards: [{ ip: '192.168.1.201', mac: 'm1', factory: true }, { ip: '192.168.0.50', mac: 'm2' }], others: 3 }, '/identify': boardAt, '/address': { ok: true, mac: 'm1' }, '/probe': { macs: ['m2'] }, '/check': { ok: true }, '/status': { network: {} } }[p]);
});
const call = async (p, body) => { const r = await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); return [r.status, await r.json()]; };

test('admins only, and a missing helper is reported as switched off', async () => {
  admin = false;
  assert.equal((await call('/find', {}))[0], 403);
  assert.equal((await call('/address', { ip: 'a' }))[0], 403);
  assert.equal(helperCalls.length, 0);
  admin = true;
  helperReply = () => { throw Object.assign(new Error('off'), { status: 503, unavailable: true }); };
  assert.deepEqual(await call('/status'), [200, { available: false }]);
});

test('find says which boards AXSYS knows and is connected to', async () => {
  const [, r] = await call('/find', {});
  assert.deepEqual(r.boards.map(b => [b.ip, b.device && b.device.name, b.connected]), [['192.168.1.201', null, false], ['192.168.0.50', 'Live', true]]);
});

test('a board the adapter is connected to is changed through the adapter, any other through the helper', async () => {
  const a = { serial: 'LIVE', to: '192.168.0.60', mask: '255.255.255.0', gateway: '192.168.0.1' };
  let [, r] = await call('/address', { ip: '192.168.0.50', ...a });
  assert.equal(r.mac, 'm2');
  assert.deepEqual(helperCalls.map(c => c[0]), ['/check', '/probe']);
  assert.deepEqual(adapterCalls.at(-1), ['/address', { controllerSn: '192.168.0.50', controllerIp: '192.168.0.50', serial: 'LIVE', ip: '192.168.0.60', mask: '255.255.255.0', gateway: '192.168.0.1' }]);
  helperCalls.length = 0;
  [, r] = await call('/address', { ip: '192.168.1.201', ...a, serial: 'NEW1' });
  assert.equal(r.mac, 'm1'); assert.deepEqual(helperCalls.map(c => c[0]), ['/address']);
  assert.equal(writes.length, 0, 'AXSYS keeps the old address until the board is back');
  assert.equal(audits.length, 2);
});

test('assign to an existing device, a new one, and the refusals', async () => {
  const b = { ip: '192.168.0.201', serial: 'NEW1' };
  let [s, r] = await call('/assign', { ...b, deviceId: 1 });
  assert.equal(s, 200); assert.equal(r.followed, true); assert.match(r.warning, /2 door/);
  assert.deepEqual(writes, [['UPDATE', ['192.168.0.201', 'NEW1', '192.168.0.201', 1]]]);
  writes.length = 0;
  [s, r] = await call('/assign', { ip: '192.168.0.70', serial: 'NEW1', name: 'Pool' });
  assert.equal(r.deviceId, 9); assert.deepEqual(writes, [['INSERT', ['Pool', '192.168.0.70', 'C3-200', 2, 'NEW1']]]);
  writes.length = 0;
  for (const [body, status, why] of [
    [{ ...b, serial: 'X', deviceId: 1 }, 409, /Nothing was changed/], [{ ...b, name: 'Dup' }, 409, /Garage already has this address/],
    [{ ...b, ip: '192.168.0.70', deviceId: 2 }, 409, /still connected/], [{ ...b, deviceId: 3 }, 400, /not a ZKTeco/],
    [{ ...b, deviceId: 77 }, 404, /not found/], [b, 400, /Choose/]]) {
    [s, r] = await call('/assign', body);
    assert.equal(s, status, JSON.stringify(body)); assert.match(r.error, why);
  }
  assert.equal(writes.length, 0);
});

test('back only counts the same board', async () => {
  assert.deepEqual((await call('/back', { ip: '192.168.0.60', mac: 'M2' }))[1], { back: true });
  assert.deepEqual((await call('/back', { ip: '192.168.0.60', mac: 'm9' }))[1], { back: false });
  assert.deepEqual((await call('/back', { ip: '192.168.0.60' }))[1], { back: false });
});

test('a connected board is shown online straight away, an unconnected one is left alone', async () => {
  assert.deepEqual((await call('/connected', { ip: '192.168.0.201' }))[1], { connected: false });
  assert.equal(writes.length, 0);
  assert.deepEqual((await call('/connected', { ip: '192.168.0.50' }))[1], { connected: true });
  assert.deepEqual(writes, [['UPDATE', ['192.168.0.50']]]);
});
