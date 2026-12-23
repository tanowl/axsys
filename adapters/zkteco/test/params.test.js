'use strict';
// Device parameter read (PullSDK GetDeviceParam, CMD 0x04): request framing and reply parsing,
// using the exchange captured from ZKBio adding a board (addtest.pcapng).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { C3Controller, CMD, buildFrame, parseParams, KNOWN_PARAMS } = require('../c3');

test('parseParams: captured reply, empty values, a value holding a comma', () => {
  assert.deepEqual(
    parseParams('~SerialNumber=DGD1150681033012175,FirmVer=AC Ver 5.4.3.2001 Sep 25 2019,~DeviceName=C3-400,LockCount=4,FaceFunOn=,X=a,b'),
    { '~SerialNumber': 'DGD1150681033012175', FirmVer: 'AC Ver 5.4.3.2001 Sep 25 2019', '~DeviceName': 'C3-400', LockCount: '4', FaceFunOn: '', X: 'a,b' });
  assert.deepEqual(parseParams(''), {});
});

test('the default list never asks for secrets', () => {
  for (const n of KNOWN_PARAMS) assert.doesNotMatch(n, /key|pwd|password/i, n);
});

// A connected variant B session whose board answers CMD 0x04 with `reply(names)`.
function boardWith(reply) {
  const c = new C3Controller({ name: 'B', ip: '192.0.2.1' });
  const s = new EventEmitter();
  s.writable = true;
  s.frames = [];
  s.write = b => {
    const f = Buffer.from(b);
    s.frames.push(f);
    const token = f.subarray(5, 9), names = f.subarray(9, f.length - 3).toString('ascii');
    const text = reply(names);
    if (text != null) setImmediate(() => c._onData(buildFrame(CMD.RESPONSE, Buffer.concat([token, Buffer.from(text, 'ascii')]))));
    return true;
  };
  Object.assign(c, { socket: s, connected: true, variant: 'B', _sessionId: Buffer.from([1, 2]), _msgSeq: Buffer.from([0, 0x10]) });
  return c;
}

test('readParams: CMD 0x04 + session token + names (no newline); token stripped from the reply', async () => {
  const c = boardWith(names => names.split(',').map(n => `${n}=${n === 'FirmVer' ? 'AC Ver 4.7.8.3033 Apr 29 2019' : '1'}`).join(','));
  const p = await c.readParams(['FirmVer', 'LockCount']);
  assert.deepEqual(p, { FirmVer: 'AC Ver 4.7.8.3033 Apr 29 2019', LockCount: '1' });
  const f = c.socket.frames[0];
  assert.equal(f[2], CMD.SET_PARAM);
  assert.deepEqual([...f.subarray(5, 7)], [1, 2], 'session id');
  assert.equal(f.subarray(9, f.length - 3).toString('ascii'), 'FirmVer,LockCount');
});

test('readParams: a long list goes out in batches of at most ~340 bytes', async () => {
  const c = boardWith(names => names.split(',').map(n => `${n}=`).join(','));
  const p = await c.readParams(KNOWN_PARAMS);
  assert.ok(c.socket.frames.length >= 2);
  for (const f of c.socket.frames) assert.ok(f.length - 12 <= 340);
  assert.equal(Object.keys(p).length, KNOWN_PARAMS.length);
});

test('readDeviceInfo: kept on the controller; a silent board leaves it unset without throwing', async () => {
  const ok = boardWith(() => 'FirmVer=AC Ver 4.7.8.3033 Apr 29 2019,~DeviceName=C3-400');
  await ok.readDeviceInfo();
  assert.equal(ok.firmware, 'AC Ver 4.7.8.3033 Apr 29 2019');
  const quiet = boardWith(() => null);
  const origWarn = console.warn; console.warn = () => {};
  try { assert.equal(await quiet.readParams(['FirmVer'], 50).then(p => p.FirmVer), undefined); }
  finally { console.warn = origWarn; }
  assert.equal(quiet.firmware, undefined);
});
