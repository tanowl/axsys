'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { zktecoDriver, READ_TIMEOUT_MS, WIPE_TIMEOUT_MS, UNLOCK_TIMEOUT_MS } = require('../lib/drivers/zkteco');
const { mqttDriver } = require('../lib/drivers/mqtt');
const { forDevice, forDoor, isOk, errorOf, bodyOf, withRetry } = require('../lib/drivers');

// A fake adapter transport that records every request and answers `reply`.
function recorder(reply = { status: 200, body: { ok: true } }) {
  const calls = [];
  const call = async (path, body, method, timeoutMs) => {
    calls.push({ path, body, method, timeoutMs });
    return typeof reply === 'function' ? reply(calls.length) : reply;
  };
  return { calls, call };
}

const dev = { id: 7, name: 'Gate', ip: '10.0.0.5', type: 'C3-400' };
const target = { controllerSn: 'Gate', controllerIp: '10.0.0.5' };

test('zkteco: writes are POSTs carrying the board target', async () => {
  const { calls, call } = recorder();
  const b = zktecoDriver(dev, call);
  await b.unlock({ doorNumber: 2, seconds: 9 });
  await b.setDoorMode({ doorNumber: 1, open: true, tz: 3 });
  await b.setDoorOptions({ doorNumber: 4, options: { Door4VerifyType: 4 } });
  await b.setBoardOptions({ AntiPassback: 1 });
  await b.writeCard({ pin: 401, card: '123' });
  await b.deleteCard('401');
  await b.writeTimezone({ timezoneId: 5, days: { Mon: {} } });
  assert.deepEqual(calls.map(c => [c.method, c.path]), [
    ['POST', '/unlock'], ['POST', '/door-mode'], ['POST', '/door-options'], ['POST', '/board-options'],
    ['POST', '/user'], ['POST', '/user/delete'], ['POST', '/timezone'],
  ]);
  for (const c of calls) assert.equal(c.body.controllerSn, 'Gate');
  assert.deepEqual(calls[0].body, { ...target, doorNumber: 2, seconds: 9 });
  assert.equal(calls[0].timeoutMs, UNLOCK_TIMEOUT_MS, 'an open outlasts the adapter\'s hold while a board reconnects');
  assert.deepEqual(calls[1].body, { ...target, doorNumber: 1, open: true, tz: 3 });
  assert.deepEqual(calls[3].body, { ...target, options: { AntiPassback: 1 } });
  assert.deepEqual(calls[5].body, { ...target, pin: 401 }, 'pin sent as a number');
});

test('zkteco: reads are GETs with the target in the query string', async () => {
  const { calls, call } = recorder();
  const b = zktecoDriver(dev, call);
  await b.getDoorMode({ doorNumber: 3 });
  await b.readCard(401);
  await b.readCards();
  await b.readTimezones();
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'GET', 'GET']);
  assert.equal(calls[0].path, '/door-mode?controllerSn=Gate&controllerIp=10.0.0.5&doorNumber=3');
  assert.equal(calls[1].path, '/user?controllerSn=Gate&controllerIp=10.0.0.5&pin=401');
  assert.equal(calls[2].path, '/users?controllerSn=Gate&controllerIp=10.0.0.5');
  assert.equal(calls[2].timeoutMs, READ_TIMEOUT_MS, 'whole-board reads get the long timeout');
  assert.equal(calls[3].timeoutMs, READ_TIMEOUT_MS);
  assert.equal(calls[0].body, null);
});

test('zkteco: wipe gets the long timeout', async () => {
  const { calls, call } = recorder();
  await zktecoDriver(dev, call).wipe();
  assert.deepEqual(calls[0], { path: '/clear', body: target, method: 'POST', timeoutMs: WIPE_TIMEOUT_MS });
});

test('zkteco: unlock passes receivedAt (the hold is counted from it) and a 23 s call timeout', async () => {
  const { calls, call } = recorder();
  await zktecoDriver(dev, call).unlock({ doorNumber: 3, seconds: 5, receivedAt: 1234 });
  assert.deepEqual(calls[0].body, { ...target, doorNumber: 3, seconds: 5, receivedAt: 1234 });
  assert.equal(UNLOCK_TIMEOUT_MS, 23000);
  assert.equal(calls[0].timeoutMs, 23000);
});

test('zkteco: a board with no name is addressed by its IP', async () => {
  const { calls, call } = recorder();
  await zktecoDriver({ ip: '10.0.0.9' }, call).unlock({ doorNumber: 1 });
  assert.equal(calls[0].body.controllerSn, '10.0.0.9');
  assert.equal(calls[0].body.seconds, 5, 'default open time');
});

test('mqtt: unlock by door name', async () => {
  const { calls, call } = recorder();
  await mqttDriver({ type: 'MQTT' }, call).unlock({ doorName: 'Pool', seconds: 4 });
  assert.deepEqual(calls[0], { path: '/unlock', body: { doorName: 'Pool', seconds: 4 }, method: 'POST', timeoutMs: undefined });
});

test('forDevice picks the driver by model family', () => {
  assert.equal(forDevice({ type: 'C3-200' }).family, 'zkteco');
  assert.equal(forDevice({ type: 'mqtt' }).family, 'mqtt');
  assert.equal(forDevice({ type: 'OSDP' }), null, 'no driver for an unsupported model');
  assert.equal(forDevice(null), null);
  assert.equal(forDoor({ device_type: null }), null, 'a door with no controller has no driver');
  assert.equal(forDoor({ device_type: 'C3-400', device_name: 'Gate', device_ip: '1.2.3.4' }).device.name, 'Gate');
});

test('result helpers', () => {
  assert.ok(isOk({ status: 200 }));
  assert.ok(!isOk({ status: 503 }));
  assert.equal(errorOf({ status: 200 }), null);
  assert.equal(errorOf({ status: 404, body: { error: 'Controller X not configured' } }), 'Controller X not configured');
  assert.equal(errorOf({ status: 500, body: 'oops' }), 'adapter returned HTTP 500');
  assert.equal(errorOf({ status: 500 }, 'Clear failed'), 'Clear failed');
  assert.deepEqual(bodyOf({ status: 200, body: { a: 1 } }), { a: 1 });
  assert.throws(() => bodyOf({ status: 423, body: {} }), e => e.readOnly && e.status === 423);
  assert.throws(() => bodyOf({ status: 503, body: { error: 'not connected' } }), e => !e.readOnly && e.message === 'not connected');
});

test('withRetry: retries failures, stops at once when read-only', async () => {
  let n = 0;
  const r = await withRetry(async () => (++n < 3 ? { status: 503, body: {} } : { status: 200, body: { ok: 1 } }), { backoffMs: 1 });
  assert.equal(n, 3);
  assert.equal(r.status, 200);

  n = 0;
  await assert.rejects(withRetry(async () => { n++; return { status: 423, body: {} }; }, { backoffMs: 1 }), e => e.readOnly);
  assert.equal(n, 1, 'no retry when the adapter is read-only');

  n = 0;
  await assert.rejects(withRetry(async () => { n++; throw new Error('Adapter timeout'); }, { backoffMs: 1 }), /Adapter timeout/);
  assert.equal(n, 3);
});
