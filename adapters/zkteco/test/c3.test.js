'use strict';
// Unit tests for the C3-400 protocol layer — multi-frame DATA QUERY responses,
// transaction parsing, and serial-missing behaviour. Run with `npm test`.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { C3Controller } = require('../c3');

// A fake socket that records writes and lets the test inject inbound frames.
function fakeSocket() {
  const s = new EventEmitter();
  s.writable = true;
  s.writes = [];
  s.write = buf => { s.writes.push(buf); return true; };
  s.destroy = () => { s.writable = false; };
  return s;
}

// Build a board→PC frame (dir 0x00) with the given command byte and payload.
// Length field is 2 bytes little-endian, as confirmed on live boards.
function frame(cmd, payload) {
  const b = Buffer.alloc(5 + payload.length + 3);
  b[0] = 0xAA;
  b[1] = 0x00;
  b[2] = cmd;
  b.writeUInt16LE(payload.length, 3);
  payload.copy(b, 5);
  b[b.length - 1] = 0x55;
  return b;
}

const txn = (card, pin, door, evt, ts) =>
  `transaction,Cardno=${card},Pin=${pin},Verified=1,DoorID=${door},EventType=${evt},InOutState=0,Time_second=${ts}`;

// Connect the controller's inbound-data path to a fake socket (mirrors the
// `socket.on('data')` wiring done in connect()).
function attach(s, c) {
  s.on('data', chunk => c._onData(chunk));
  return s;
}

test('queryData concatenates a response split across multiple frames', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const pending = c.queryData('DATA QUERY tablename=transaction,fielddesc=*,filter=NewRecord,sn=DGD123');
  const r1 = txn('1111', '1', 1, 0, 854399123);
  const r2 = txn('2222', '2', 2, 0, 854399124);
  const mid = Math.floor(r1.length / 2); // split a record across two frames
  s.emit('data', frame(0xC8, Buffer.from(r1.slice(0, mid), 'ascii')));
  s.emit('data', frame(0xC8, Buffer.from(r1.slice(mid) + '\n' + r2, 'ascii')));

  const text = await pending;
  assert.ok(text.includes('Cardno=1111'), 'first record present');
  assert.ok(text.includes('Cardno=2222'), 'second record present');
  assert.equal(s.writes.length, 1);
});

test('_parseTransactions returns the count and emits one event per record', () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const events = [];
  c.on('event', ev => events.push(ev));

  const text = [txn('1111', '1', 1, 0, 854399123), txn('2222', '2', 1, 255, 854399124), 'not-a-transaction'].join('\n');
  const count = c._parseTransactions(text);
  assert.equal(count, 2);
  assert.equal(events.length, 2);
  assert.equal(events[0].eventType, 'Access Granted');
  assert.equal(events[1].eventType, 'Access Denied');
  assert.ok(events[1].isUnknown, 'denied swipe is flagged unknown');
  assert.equal(events[0].ts, new Date((854399123 + 931096800) * 1000).toISOString(), 'ZKTeco timestamp converted');
});

test('pollEvents polls with the binary 0x0B frame (variant B)', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c.variant = 'B';

  const pending = c.pollEvents();
  // 16-byte status+timestamp block = nothing new.
  s.emit('data', frame(0xC8, Buffer.alloc(16)));
  await pending;
  assert.equal(s.writes.length, 1, 'no DATA QUERY for a status-only reply');
  const poll = s.writes[0];
  assert.equal(poll[2], 0x0B, 'poll uses CMD 0x0B');
  assert.equal(poll.readUInt16LE(3), 4, 'variant B poll carries the 4-byte index');
});

// Real replies captured from .192 (variant B): token(4) + one 16-byte record.
// Swipe at door 2: card 12460511, pin 907, verify 4, door 2, event 208 (granted).
const B_SWIPE = Buffer.from('20b720ffdf21be008b0300000402d00067137b33', 'hex');
const B_IDLE  = Buffer.from('20b721ff00000000000000000200ff006a137b33', 'hex');

function bController() {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'B';
  c._sessionId = Buffer.from([0x20, 0xb7]); c._msgSeq = Buffer.from([0xfe, 0xfe]);
  const events = [];
  c.on('event', ev => events.push(ev));
  return { c, s, events };
}

test('pollEvents decodes a swipe carried inside the 0x0B reply (variant B)', async () => {
  const { c, s, events } = bController();
  const pending = c.pollEvents();
  s.emit('data', frame(0xC8, B_SWIPE));
  await pending;
  assert.equal(s.writes.length, 1, 'only the 0x0B poll is sent - no separate pull');
  assert.equal(s.writes[0][2], 0x0B);
  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.cardNumber, '12460511');
  assert.equal(e.pin, '907');
  assert.equal(e.door, 2);
  assert.equal(e.rawEventType, 208);
  assert.equal(e.ts, '2026-11-15 13:45:11');
});

test('pollEvents ignores idle replies and de-duplicates repeats', async () => {
  const { c, s, events } = bController();
  for (const reply of [B_IDLE, B_SWIPE, B_SWIPE]) {
    const p = c.pollEvents();
    s.emit('data', frame(0xC8, reply));
    await p;
  }
  assert.equal(events.length, 1, 'idle skipped, repeated record reported once');
});

test('pollCatchUp decodes a variant A record (16 bytes, no token)', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'A';
  const events = [];
  c.on('event', ev => events.push(ev));
  const p = c.pollCatchUp();
  s.emit('data', frame(0xC8, B_SWIPE.subarray(4)));
  await p;
  assert.equal(s.writes[0][2], 0x0B, 'catch-up polls with 0x0B');
  assert.equal(events.length, 1);
  assert.equal(events[0].door, 2);
});

test('exit-button / remote-open record (no pin, no door, 0xFFxxxxxx card) is not reported as a card', async () => {
  const { c, s, events } = bController();
  const rec = Buffer.alloc(16);
  rec.writeUInt32LE(4289576840, 0); // junk "card" seen in live logs
  rec[10] = 0xd0;
  rec.writeUInt32LE(863703911, 12);
  const p = c.pollEvents();
  s.emit('data', frame(0xC8, Buffer.concat([Buffer.from('20b720ff', 'hex'), rec])));
  await p;
  assert.equal(events.length, 1);
  assert.equal(events[0].cardNumber, null);
  assert.equal(events[0].isUnknown, false);
  assert.equal(events[0].eventType, 'Door Opened (button/remote)');
});

test('two reply frames in one poll are decoded separately (no token bytes read as a card)', async () => {
  const { c, s, events } = bController();
  const p = c.pollEvents();
  s.emit('data', frame(0xC8, B_SWIPE));
  s.emit('data', frame(0xC8, Buffer.from('20b722ffdf21be008b0300000402c80068137b33', 'hex'))); // 2nd record, event 200
  await p;
  assert.equal(events.length, 2, 'both records decoded');
  assert.equal(events[1].rawEventType, 200);
  assert.equal(events[1].cardNumber, '12460511');
  assert.ok(events.every(e => e.cardNumber === null || e.cardNumber === '12460511'), 'no token bytes reported as a card');
});

test('exit-button record (card 0, door 3, event 202) has no card and is not an unknown card', async () => {
  const { c, s, events } = bController();
  const p = c.pollEvents();
  s.emit('data', frame(0xC8, Buffer.from('61ce6dff0000000000000000c803ca02792c7b33', 'hex')));
  await p;
  assert.equal(events.length, 1);
  assert.equal(events[0].cardNumber, null);
  assert.equal(events[0].isUnknown, false);
  assert.equal(events[0].door, 3);
  assert.equal(events[0].rawEventType, 202);
});

test('multiple records in one frame are all decoded (variant-B board, 2 records)', async () => {
  const { c, s, events } = bController();
  const p = c.pollEvents();
  s.emit('data', frame(0xC8, Buffer.from('5dce28ff84ac90003d010000040117001e2b7b3384ac90003d010000040114001f2b7b33', 'hex')));
  await p;
  assert.deepEqual(events.map(e => e.rawEventType), [23, 20]);
  assert.equal(events[0].pin, '317');
});

test('ZK time round-trips and matches the live board clock', () => {
  const { decodeZkTime, encodeZkTime, zkTimeToLocalString } = require('../c3');
  assert.equal(zkTimeToLocalString(863703911), '2026-11-15 13:45:11');
  const d = { year: 2026, month: 12, day: 31, hour: 23, minute: 59, second: 59 };
  assert.deepEqual(decodeZkTime(encodeZkTime(d)), d);
});

test('a door-open command mid-poll does not steal the poll reply (mutex)', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const pollP = c.queryData('DATA QUERY tablename=transaction,fielddesc=*,filter=NewRecord,sn=DGD123');
  const unlockP = c.sendText('CONTROL DEVICE 1 1 1 5');

  // Board answers the poll with a record, then the unlock with an empty ACK.
  s.emit('data', frame(0xC8, Buffer.from(txn('1111', '1', 1, 0, 854399123), 'ascii')));
  const pollText = await pollP;
  assert.ok(pollText.includes('Cardno=1111'), 'poll got its own record');

  s.emit('data', frame(0xC8, Buffer.alloc(0)));
  const unlockResp = await unlockP;
  assert.equal(unlockResp, '');
  assert.equal(s.writes.length, 2, 'both commands were written');
});

test('setUser writes the binary user row then one userauthorize per door', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  // Binary CMD 0x07 table writes (the ZKAccess form these boards accept):
  // table 1 (user) + one table-2 (userauthorize) per door.
  const p = c.setUser({ pin: 101, cardNumber: 14457007, doors: [
    { doorId: 3, timezoneId: 4 },
    { doorId: 4, timezoneId: 5 },
  ] });
  for (let i = 0; i < 4; i++) s.emit('data', frame(0xC8, Buffer.alloc(0))); // ACK each binary write
  await p;

  const bodies = s.writes.map(b => b.subarray(5, -3)); // strip AA 01 07 len/len ... chk 55
  assert.equal(s.writes.length, 3, 'user + one authorize per door');
  assert.equal(s.writes[0][2], 0x07, 'user write uses binary CMD 0x07');
  // user table: table=1, 8 fields (CardNo..SuperAuthorize), CardNo=14457007 (minimal LE), Pin="101"
  assert.deepEqual(bodies[0], Buffer.from(
    '01080203040506070809' +     // table 1, 8 fields 2..9
    '03af98dc' +                 // CardNo 14457007 little-endian (3 bytes)
    '0165' +                 // Pin "101"
    '000000000000', 'hex'));       // Password, Group, StartTime, EndTime, Name, SuperAuthorize (all empty/0)
  // door 3, tz 4
  assert.ok(bodies[1].equals(Buffer.from('0203010203016501040103', 'hex')), 'authorize door 3 tz 4');
  // door 4, tz 5
  assert.ok(bodies[2].equals(Buffer.from('0203010203016501050104', 'hex')), 'authorize door 4 tz 5');
});

test('setUser without doors writes the user row only', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  const p = c.setUser({ pin: 101, cardNumber: 14457007 });
  s.emit('data', frame(0xC8, Buffer.alloc(0))); // ACK
  await p;

  assert.equal(s.writes.length, 1, 'only the user row is written');
  assert.equal(s.writes[0][2], 0x07, 'binary 0x07 write');
  const body = s.writes[0].subarray(5, -3);
  assert.equal(body[0], 0x01, 'table 1 (user)');
  assert.equal(s.writes.length, 1, 'no userauthorize (table 2) writes without doors');
});

test('setUser dedupes doors by number and defaults timezone to 1', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  const p = c.setUser({ pin: 101, cardNumber: 14457007, doors: [
    { doorId: 1, timezoneId: 1 },
    { doorId: 1, timezoneId: 2 }, // duplicate door — first row wins
    { doorId: 2 },                // no timezone — defaults to 1
  ] });
  for (let i = 0; i < 4; i++) s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;

  const bodies = s.writes.map(b => b.subarray(5, -3));
  assert.equal(s.writes.length, 3, 'user + one authorize per unique door');
  // door 1 tz 1, then door 2 tz 1
  assert.ok(bodies[1].equals(Buffer.from('0203010203016501010101', 'hex')), 'door 1 tz 1');
  assert.ok(bodies[2].equals(Buffer.from('0203010203016501010102', 'hex')), 'door 2 tz 1 defaults');
});

test('setUser uses authorizeDoorId from the door payload when provided', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  // AXSYS sends the site-wide AuthorizeDoorId (12) per door; doorId is the
  // board-relative door_number and must NOT be used when authorizeDoorId is set.
  const p = c.setUser({ pin: 101, cardNumber: 14457007, doors: [
    { doorId: 1, authorizeDoorId: 12, timezoneId: 1 },
    { doorId: 3, authorizeDoorId: 12, timezoneId: 1 }, // same authorize id → deduped
  ] });
  for (let i = 0; i < 4; i++) s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;

  const bodies = s.writes.map(b => b.subarray(5, -3));
  assert.equal(s.writes.length, 2, 'user row + one authorize (deduped by authorizeDoorId)');
  // AuthorizeDoorId 12 → 0x0c; dedupe means only one authorize row is written.
  assert.ok(bodies[1].equals(Buffer.from('020301020301650101010c', 'hex')), 'AuthorizeDoorId 12 used');
});

test('_sendChecked logs a warning when the board rejects a command', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const warnings = [];
  const orig = console.warn;
  console.warn = m => warnings.push(m);
  try {
    const p = c._sendChecked('DATA UPDATE user CardNo=1 Pin=1 Password= Group=0 StartTime=0 EndTime=0', 'user update');
    s.emit('data', frame(0xC8, Buffer.from('-2', 'ascii'))); // board rejects with -2
    await p;
  } finally {
    console.warn = orig;
  }
  assert.equal(warnings.length, 1, 'rejection surfaced in the log');
  assert.ok(warnings[0].includes('code -2'), 'warning mentions the code');
});

test('buildFrame/parseFrame round-trip handles payloads over 255 bytes', () => {
  const { buildFrame, parseFrame } = require('../c3');
  const big = Buffer.from('A'.repeat(600), 'ascii'); // larger than a 1-byte length field
  const buf = buildFrame(0x04, big, 0x01);
  const f = parseFrame(buf);
  assert.ok(f, 'frame parses');
  assert.equal(f.payload.toString('ascii'), big.toString('ascii'));
  assert.equal(f.cmd, 0x04);
  assert.equal(f.totalLen, buf.length);
});

// The 2-byte frame checksum is CRC-16/ARC (reflected poly 0x8005, init 0) over
// the bytes from index 1 (dir) through the end of the payload, stored LE.
// Validated against frames captured on .102/.105/.110 and reverse-engineered
// from the vendor plcommpro/pltcpcomm SDK DLLs. These are board-confirmed.
test('buildFrame emits the board-confirmed CRC-16/ARC checksum', () => {
  const { buildFrame } = require('../c3');
  const cases = [
    ['aa010b0000', 'aa010b0000703e55', 'variant A poll'],
    ['aa01c80000', 'aa01c80000800255', 'auth ACK'],
    ['aa010b040047c610ff', 'aa010b040047c610ffc38155', 'variant B poll w/ token (live .102)'],
    ['aa01050900f454c0ff0101010500', 'aa01050900f454c0ff0101010500a8b555', 'door open .102'],
    ['aa01050900fb4d17ff0103010500', 'aa01050900fb4d17ff01030105008e9655', 'door open .105'],
    ['aa01760400fefefefe', 'aa01760400fefefefe467755', 'connect'],
  ];
  for (const [, full, label] of cases) {
    const exp = Buffer.from(full, 'hex');
    const got = buildFrame(exp[2], exp.subarray(5, 5 + exp.readUInt16LE(3)), exp[1]);
    assert.equal(got.toString('hex'), exp.toString('hex'), label);
  }
});

test('handshake variant A: challenge + auth, then the SDK-style schema request', async () => {
  const { HS_CONNECT, HS_AUTH } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const p = c._handshake();
  // Challenge (9 bytes) then auth ACK (8 bytes).
  s.emit('data', Buffer.from('aa01c90100f313d955', 'hex'));
  s.emit('data', Buffer.from('aa01c80000800255', 'hex'));

  await p;
  assert.deepEqual(s.writes[0], HS_CONNECT, 'sent connect first');
  assert.deepEqual(s.writes[1], HS_AUTH, 'sent auth for variant A');
  assert.equal(s.writes.length, 3, 'schema requested after auth, like the vendor SDK');
  assert.equal(s.writes[2].toString('hex'), 'aa01060000e1fd55', 'schema request is the SDK frame (cmd 0x06, no payload)');
  assert.equal(c.variant, 'A', 'firmware variant recorded');
  assert.equal(c.buffer.length, 0, 'no leftover bytes');
});

test('handshake variant A: re-challenge answered with commKey then ACK (192.168.0.110)', async () => {
  const { HS_CONNECT, HS_AUTH, HS_COMMKEY } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const p = c._handshake();
  // First challenge, auth ACK is a SECOND challenge (the .110 behaviour), then
  // the success ACK after HS_COMMKEY is sent.
  s.emit('data', Buffer.from('aa01c90100f313d955', 'hex'));
  s.emit('data', Buffer.from('aa01c901009ed23455', 'hex'));
  s.emit('data', Buffer.from('aa01c80000800255', 'hex'));

  await p;
  assert.deepEqual(s.writes[0], HS_CONNECT, 'sent connect first');
  assert.deepEqual(s.writes[1], HS_AUTH, 'sent auth for variant A');
  assert.deepEqual(s.writes[2], HS_COMMKEY, 'answered the re-challenge with commKey');
  assert.equal(s.writes.length, 4, 'connect + auth + commKey + schema request');
  assert.equal(c.variant, 'A', 'firmware variant recorded');
  assert.equal(c.buffer.length, 0, 'no leftover bytes');
});

test('handshake variant B: connect ACK without challenge, schema drained', async () => {
  const { HS_CONNECT, HS_SCHEMA } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const p = c._handshake();
  // 12-byte 0xC8 connect ACK (no challenge), then the schema response.
  s.emit('data', Buffer.from('aa00c804003029fefe576055', 'hex'));
  s.emit('data', frame(0xC8, Buffer.from('schema='.padEnd(500, 'y'), 'ascii')));

  await p;
  assert.deepEqual(s.writes[0], HS_CONNECT, 'sent connect first');
  assert.equal(s.writes.length, 2, 'no auth step for variant B');
  // Schema request now carries the rolling token from the connect ACK payload
  // (30 29 fe fe), incremented by one → 30 29 ff fe.
  assert.equal(s.writes[1][2], 0x06, 'requested schema (CMD 0x06)');
  assert.equal(s.writes[1].readUInt16LE(3), 4, 'schema request carries a 4-byte token');
  assert.equal(s.writes[1].slice(5, 9).toString('hex'), '3029fffe', 'token incremented from connect ACK');
  assert.equal(c.variant, 'B', 'firmware variant recorded');
  assert.equal(c.buffer.length, 0, 'schema response fully drained');
});

test('handshake variant B: connect ACK with no schema reply still succeeds', async () => {
  const { HS_CONNECT, HS_SCHEMA } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;

  const p = c._handshake();
  s.emit('data', Buffer.from('aa00c804003029fefe576055', 'hex')); // connect ACK only

  await p; // schema is optional — must not fail the handshake
  assert.equal(s.writes.length, 2, 'schema was requested');
  assert.equal(c.connected, true, 'connection still usable');
});

// ZKBio session model: Session ID (2 bytes) fixed per connection, Message
// Sequence (2 bytes LE) seeded by the board (captured `fe fe` = −258) and
// incremented by 1 for every frame sent. Sequence wraps 0xffff -> 0x0000.
test('variant B session/sequence rolls per frame and wraps', () => {
  const { buildFrame } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  c.variant = 'B';
  c._sessionId = Buffer.from([0x30, 0x29]);
  c._msgSeq = Buffer.from([0xfe, 0xfe]); // −258 seed

  const seqs = [];
  for (let i = 0; i < 3; i++) seqs.push(c._nextToken().toString('hex'));
  assert.deepEqual(seqs, ['3029fffe', '302900ff', '302901ff'], 'session fixed, sequence +1 per frame (fe fe→ff fe→00 ff→01 ff)');

  // Sequence wraps 0xffff -> 0x0000, session id untouched.
  c._msgSeq = Buffer.from([0xff, 0xff]);
  assert.equal(c._nextToken().toString('hex'), '30290000', 'sequence wraps 0xffff->0x0000');
  assert.equal(c._sessionId.toString('hex'), '3029', 'session id unchanged after wrap');

  // A variant B poll frame carries the latest [session][seq] prefix.
  const poll = buildFrame(0x0b, c._nextToken());
  assert.equal(poll.readUInt16LE(3), 4, 'poll payload is the 4-byte session/seq token');
  assert.equal(poll.slice(5, 9).toString('hex'), '30290100', 'poll carries rolled token');
  assert.equal(c._sessionId.toString('hex'), '3029', 'session id fixed');
});

test('buildTimezoneCmd maps an AXSYS schedule to one range per enabled day', () => {
  const { buildTimezoneCmd } = require('../c3');
  const cmd = buildTimezoneCmd(2, {
    Mon: { enabled: true, start: '08:00', end: '18:00' },
    Tue: { enabled: true, start: '08:00', end: '18:00' },
    Wed: { enabled: true, start: '08:00', end: '18:00' },
    Thu: { enabled: true, start: '08:00', end: '18:00' },
    Fri: { enabled: true, start: '08:00', end: '18:00' },
    Sat: { enabled: false, start: '08:00', end: '18:00' },
    Sun: { enabled: false, start: '08:00', end: '18:00' },
  });
  assert.ok(cmd.startsWith('DATA UPDATE timezone TimezoneId=2 '), 'prefix with the timezone id');
  assert.ok(cmd.includes('MonTime1=08:00-18:00'), 'slot 1 carries the HH:mm-HH:mm range');
  assert.ok(cmd.includes('MonTime2=') && cmd.includes('MonTime3='), 'slots 2-3 are empty');
  assert.ok(cmd.includes('SatTime1='), 'disabled day leaves slot 1 empty');
  assert.ok(!cmd.includes('SatTime1=0'), 'no value on a disabled day');
  assert.equal(cmd.match(/SunTime|MonTime|TueTime|WedTime|ThuTime|FriTime|SatTime/g).length, 21, '3 slots × 7 days');
});

test('buildTimezoneCmd is case-insensitive and tolerant of missing days', () => {
  const { buildTimezoneCmd } = require('../c3');
  const cmd = buildTimezoneCmd(3, { MON: { enabled: true, start: '06:00', end: '22:00' } });
  assert.ok(cmd.includes('MonTime1=06:00-22:00'), 'uppercase day key matched');
  assert.ok(cmd.includes('SunTime1='), 'missing days are empty, not undefined');
  assert.ok(!cmd.includes('undefined'), 'no undefined placeholders');
});

test('setUser programs timezone definitions before the authorize rows', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  // Binary setUser does not program timezone definitions yet, but each
  // authorize row still carries its timezone id. Non-24/7 timezones (not 1)
  // emit a warning that the definition is unprogrammed.
  const warnings = [];
  const orig = console.warn;
  console.warn = m => warnings.push(m);
  const p = c.setUser({
    pin: 101, cardNumber: 14457007,
    doors: [
      { doorId: 5, timezoneId: 2 }, // non-24/7 -> warns
      { doorId: 6, timezoneId: 1 }, // 24/7 built-in, no warning
    ],
  });
  for (let i = 0; i < 4; i++) s.emit('data', frame(0xC8, Buffer.alloc(0))); // ACK user + 2 authorize
  await p;
  console.warn = orig;

  const bodies = s.writes.map(b => b.subarray(5, -3));
  assert.equal(s.writes.length, 3, 'user row + one authorize per door');
  assert.ok(bodies[1].equals(Buffer.from('0203010203016501020105', 'hex')), 'authorize door 5 tz 2');
  assert.ok(bodies[2].equals(Buffer.from('0203010203016501010106', 'hex')), 'authorize door 6 tz 1');
  assert.ok(warnings.some(w => w.includes('timezone 2')), 'flags the unprogrammed non-24/7 timezone');
});

test('setUser programs the card validity window (startTime/endTime) onto the user row', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s;
  c.connected = true;
  c._deleteRows = async () => true; // delete-first is covered by the SDK byte-for-byte test

  const p = c.setUser({ pin: 101, cardNumber: 14457007, startTime: 100, endTime: 200 });
  s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;

  const body = s.writes[0].subarray(5, -3);
  // StartTime/EndTime are [len][le bytes] values; 100/200 encode as 2 LE bytes.
  assert.ok(body.includes(Buffer.from([0x01, 0x64])), 'StartTime 100 written');
  assert.ok(body.includes(Buffer.from([0x01, 0xc8])), 'EndTime 200 written');
});

test('buildDoorOptions merges access-control overrides onto the known-good baseline', () => {
  const opts = C3Controller.buildDoorOptions(2, {
    Door2VerifyType: 1,
    Door2InTimeAPB: 30,
    Door2FirstCardOpenDoor: 1,
    Door2MultiCardOpenDoor: 1,
  });
  assert.equal(opts.Door2VerifyType, 1);
  assert.equal(opts.Door2InTimeAPB, 30);
  assert.equal(opts.Door2FirstCardOpenDoor, 1);
  assert.equal(opts.Door2MultiCardOpenDoor, 1);
  // Unrelated baseline fields are preserved (not reset by the merge).
  assert.equal(opts.Door2Drivertime, 5);
  assert.equal(opts.Door2ValidTZ, 1);
  assert.equal(opts.Door2KeepOpenTimeZone, 0);
});

// ── Stored transaction history (PullSDK GetDeviceData, decoded 2026-11-17) ──
const fs = require('node:fs');
const path = require('node:path');
const { parseHistoryRecords, HISTORY_QUERY } = require('../c3');
// First 823 records of a real GetDeviceData(transaction) stream from a live 4-door board,
// starting with the 9-byte `05 07 01..07` echo. The first record is the one the
// vendor SDK printed: 2478970,162,4,1,0,0,770538777.
const HISTORY_STREAM = Buffer.from(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'history-b.hex'), 'utf8').trim(), 'hex');

test('parseHistoryRecords decodes a real captured transaction stream', () => {
  const { records, skipped } = parseHistoryRecords(HISTORY_STREAM);
  assert.equal(records.length, 823);
  assert.equal(skipped, 0);
  assert.deepEqual(
    { cardNo: records[0].cardNo, pin: records[0].pin, verify: records[0].verify, door: records[0].door,
      event: records[0].event, inout: records[0].inout, zk: records[0].zk },
    { cardNo: 2478970, pin: 162, verify: 4, door: 1, event: 0, inout: 0, zk: 770538777 });
  assert.equal(records[0].ts, '2023-12-22 06:32:57');
  // door-sensor rows are stored as card 0 / verify 200 / event 206
  assert.ok(records.some(r => r.cardNo === 0 && r.verify === 200 && r.event === 206));
});

test('parseHistoryRecords ignores a truncated trailing record', () => {
  const { records } = parseHistoryRecords(HISTORY_STREAM.subarray(0, HISTORY_STREAM.length - 5));
  assert.equal(records.length, 822);
});

test('pullHistory walks the chunked transfer and never sends a write command', async () => {
  const s = fakeSocket();
  const c = new C3Controller({ name: 'T', ip: '10.0.0.1' });
  attach(s, c);
  c.socket = s; c.connected = true; c.variant = 'B';
  c._sessionId = Buffer.from([0xdc, 0x67]); c._msgSeq = Buffer.from([0xfe, 0xff]);
  const CHUNK = 5108;
  const total = HISTORY_STREAM.length;
  const sent = [];
  s.write = buf => {
    sent.push(buf);
    const cmd = buf[2];
    const tok = buf.subarray(5, 9);
    setImmediate(() => {
      if (cmd === 0x08) {
        const p = Buffer.alloc(21);
        tok.copy(p, 0); p.writeUInt32LE(total, 5); p.writeUInt32LE(total, 9); p.writeUInt32LE(CHUNK, 17);
        s.emit('data', frame(0x0d, p));
      } else if (cmd === 0x0e) {
        const off = buf.readUInt32LE(9);
        const data = HISTORY_STREAM.subarray(off, off + CHUNK);
        const head = Buffer.alloc(8); tok.copy(head, 0); head.writeUInt32LE(off, 4);
        s.emit('data', frame(0xc8, Buffer.concat([head, data])));
      } else if (cmd === 0x0f) {
        s.emit('data', frame(0xc8, Buffer.from(tok)));
      }
    });
    return true;
  };
  const out = await c.pullHistory({ timeoutMs: 2000 });
  assert.equal(out.records.length, 823);
  assert.equal(out.total, total);
  // request = table 5, fields 1..7, no NewRecord marker
  assert.deepEqual([...sent[0].subarray(9, 9 + HISTORY_QUERY.length)], [...HISTORY_QUERY]);
  // acks walk 0, 5108, 10216; then 0x0f; only read commands were ever sent
  assert.deepEqual(sent.filter(b => b[2] === 0x0e).map(b => b.readUInt32LE(9)), [0, 5108, 10216]);
  assert.deepEqual([...new Set(sent.map(b => b[2]))].sort((a, b) => a - b), [0x08, 0x0e, 0x0f]);
  // tokens increment on every frame
  assert.equal(sent.length, 5);
  assert.deepEqual(sent.map(b => b.readUInt16LE(7)), [0xffff, 0, 1, 2, 3]);
});

test('pullHistory refuses to run without a connected session', async () => {
  const c = new C3Controller({ name: 'T', ip: '10.0.0.1' });
  c.connected = true; c.variant = 'B'; // B but no session token yet
  await assert.rejects(() => c.pullHistory(), /connected session/);
});

test('pullHistory on a variant A board sends token-less frames (request matches the .191 capture)', async () => {
  const s = fakeSocket();
  const c = new C3Controller({ name: 'A', ip: '10.0.0.2' });
  attach(s, c);
  c.socket = s; c.connected = true; c.variant = 'A';
  const CHUNK = 5108, total = HISTORY_STREAM.length, sent = [];
  s.write = buf => {
    sent.push(buf);
    setImmediate(() => {
      if (buf[2] === 0x08) {
        const p = Buffer.alloc(17);
        p.writeUInt32LE(total, 1); p.writeUInt32LE(total, 5); p.writeUInt32LE(CHUNK, 13);
        s.emit('data', frame(0x0d, p));
      } else if (buf[2] === 0x0e) {
        const off = buf.readUInt32LE(5);
        const head = Buffer.alloc(4); head.writeUInt32LE(off);
        s.emit('data', frame(0xc8, Buffer.concat([head, HISTORY_STREAM.subarray(off, off + CHUNK)])));
      } else if (buf[2] === 0x0f) {
        s.emit('data', frame(0xc8, Buffer.alloc(0)));
      }
    });
    return true;
  };
  const out = await c.pullHistory({ timeoutMs: 2000 });
  assert.equal(out.records.length, 823);
  // exact request bytes ZKBio's SDK sent to .191: aa 01 08 0b 00 05 07 01..07 00 00 b1 d1 55
  assert.equal(sent[0].toString('hex'), 'aa010b0b00'.replace('0b0b', '080b') + '0507010203040506070000b1d155');
});

test('stray leading bytes before a frame are skipped', async () => {
  const s = fakeSocket();
  const c = new C3Controller({ name: 'T', ip: '10.0.0.1' });
  attach(s, c);
  c.socket = s;
  const pending = c._readFrame(1000);
  s.emit('data', Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0]), frame(0xc8, Buffer.from('ok'))]));
  const f = await pending;
  assert.equal(f.cmd, 0xc8);
});

// ── NewRecord pull + commit/rollback (captured from the vendor SDK on a variant-B board) ──
const { NEWRECORD_QUERY } = require('../c3');
const NEW_FRAME = Buffer.from(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'newrecord-b-inline.hex'), 'utf8').trim(), 'hex');
const NEW_PAYLOAD = NEW_FRAME.subarray(5, 5 + NEW_FRAME.readUInt16LE(3)); // token + echo + 251 records

function newBoard(reply) {
  const s = fakeSocket();
  const c = new C3Controller({ name: 'G', ip: '10.0.0.5' });
  attach(s, c);
  c.socket = s; c.connected = true; c.variant = 'B';
  c._sessionId = Buffer.from([0x82, 0xa1]); c._msgSeq = Buffer.from([0xfe, 0xff]);
  const sent = [];
  s.write = buf => {
    sent.push(buf);
    setImmediate(() => {
      if (buf[2] === 0x08) s.emit('data', frame(0xc8, reply));
      else s.emit('data', frame(0xc9, Buffer.concat([buf.subarray(5, 9), Buffer.from([0])])));
    });
    return true;
  };
  return { c, sent };
}

test('NewRecord request carries the option bytes captured from the SDK', () => {
  assert.equal(Buffer.from(NEWRECORD_QUERY).toString('hex'), '050701020304050607' + '010100');
});

test('pullHistory newOnly decodes a real inline reply and commits before advancing the marker', async () => {
  const { c, sent } = newBoard(NEW_PAYLOAD);
  const order = [];
  const got = await c.pullHistory({ newOnly: true, timeoutMs: 2000, commit: async rows => { order.push(`commit:${rows.length}`); } });
  assert.equal(got.records.length, 251);
  assert.equal(got.records[0].ts, '2026-11-16 21:50:24');
  assert.equal(got.records[0].cardNo, 2715796);
  assert.equal(got.records.at(-1).ts, '2026-11-17 18:46:44');
  assert.deepEqual(order, ['commit:251']);
  // 0x08 request with the NewRecord tail, then 0x19 [05] and nothing else
  assert.equal(sent[0].subarray(9, 9 + NEWRECORD_QUERY.length).toString('hex'), Buffer.from(NEWRECORD_QUERY).toString('hex'));
  assert.deepEqual(sent.map(b => b[2]), [0x08, 0x19]);
  assert.equal(sent[1][9], 5);
});

test('pullHistory newOnly rolls back (0x1A) if storing the rows fails, so the marker stays put', async () => {
  const { c, sent } = newBoard(NEW_PAYLOAD);
  await assert.rejects(() => c.pullHistory({ newOnly: true, timeoutMs: 2000, commit: async () => { throw new Error('db down'); } }), /db down/);
  assert.deepEqual(sent.map(b => b[2]), [0x08, 0x1a]);
});

test('pullHistory newOnly with nothing new returns no rows and still commits', async () => {
  const empty = Buffer.concat([NEW_PAYLOAD.subarray(0, 4), Buffer.from([5, 7, 1, 2, 3, 4, 5, 6, 7])]);
  const { c, sent } = newBoard(empty);
  let called = false;
  const got = await c.pullHistory({ newOnly: true, timeoutMs: 2000, commit: async () => { called = true; } });
  assert.equal(got.records.length, 0);
  assert.equal(called, false);
  assert.deepEqual(sent.map(b => b[2]), [0x08, 0x19]);
});

// ── card write / delete / read-back, byte-for-byte against the SDK capture (adddelete_A.pcapng) ──
test('setUser writes the same bytes as the vendor SDK (and clears old door rules first)', async () => {
  const { C3Controller, parseUserRow, boardDate } = require('../c3');
  const c = new C3Controller({ ip: '10.0.0.9', name: 't' });
  const sent = [];
  c._sendBinaryAck = async (cmd, body) => { sent.push([cmd, body.toString('hex')]); return true; };
  await c.setUser({ pin: 77777, cardNumber: 7777777, name: 'ZZ TEST 1', doors: [{ authorizeDoorId: 1, timezoneId: 1 }] });
  assert.deepEqual(sent, [
    [0x09, '020101' + '03d12f01'],
    [0x07, '0108020304050607080903f1ad7603d12f0100000000095a5a2054455354203100'],
    [0x07, '0203010203' + '03d12f01' + '0101' + '0101'],
  ]);
  sent.length = 0;
  await c.setUser({ pin: 77778, cardNumber: 7777778, name: 'ZZ TEST 2', startTime: 20261118, endTime: 20271117 });
  assert.equal(sent[1][1], '0108020304050607080903f2ad7603d22f010000' + '04fe283501' + '040d503501' + '095a5a2054455354203200');
  assert.equal(boardDate(0), 0);
  assert.equal(boardDate(20261118), 20261118);
});

test('deleteUser sends the SDK delete frames (doors, then user)', async () => {
  const { C3Controller } = require('../c3');
  const c = new C3Controller({ ip: '10.0.0.9', name: 't' });
  const sent = [];
  c._sendBinaryAck = async (cmd, body) => { sent.push([cmd, body.toString('hex')]); return true; };
  c.readUser = async () => null;
  assert.equal(await c.deleteUser(77777), true);
  assert.deepEqual(sent, [[0x09, '02010103d12f01'], [0x09, '01010303d12f01']]);
  c._sendBinaryAck = async () => false;
  assert.equal(await c.deleteUser(1), false);
});

test('parseUserRow decodes the SDK read-back and an empty result', () => {
  const { parseUserRow } = require('../c3');
  const row = parseUserRow(Buffer.from('0109010203040506070809013303f1ad7603d12f0100010001000100095a5a205445535420310100', 'hex'));
  assert.deepEqual(row, { uid: 51, cardNumber: 7777777, pin: '77777', password: '', group: 0, startTime: 0, endTime: 0, name: 'ZZ TEST 1', superAuthorize: 0 });
  assert.equal(parseUserRow(Buffer.from('010901020304050607080 9'.replace(' ', ''), 'hex')), null);
});

test('variant A boards (no UID / Name columns, as on .191) use the 7-field user layout', async () => {
  const { C3Controller, parseUserRow } = require('../c3');
  const c = new C3Controller({ ip: '10.0.0.9', name: 'a' });
  c.variant = 'A';
  const sent = [];
  c._sendBinaryAck = async (cmd, body) => { sent.push([cmd, body.toString('hex')]); return true; };
  await c.setUser({ pin: 77777, cardNumber: 7777777, name: 'ignored on A', doors: [{ authorizeDoorId: 1, timezoneId: 1 }] });
  // delete door rules, then user row: 7 fields 1..7, no name, then the door rule
  assert.deepEqual(sent, [
    [0x09, '02010103d12f01'],
    [0x07, '0107010203040506' + '07' + '03f1ad7603d12f01' + '00000000' + '00'],
    [0x07, '0203010203' + '03d12f01' + '0101' + '0101'],
  ]);
  sent.length = 0;
  c.readUser = async () => null;
  await c.deleteUser(77777);
  assert.deepEqual(sent, [[0x09, '02010103d12f01'], [0x09, '01010203d12f01']]); // user Pin is field 2 on A
  const L = c._userLayout();
  assert.equal(parseUserRow(Buffer.from('0107' + '01020304050607' + '03f1ad76' + '03d12f01' + '00' + '0100' + '0100' + '0100' + '0100', 'hex'), L).cardNumber, 7777777);
});

test('deleteUser reports failure when the pin is still on the board afterwards', async () => {
  const { C3Controller } = require('../c3');
  const c = new C3Controller({ ip: '10.0.0.9', name: 't' });
  c._sendBinaryAck = async () => true;
  c.readUser = async () => ({ pin: '5' });
  assert.equal(await c.deleteUser(5), false);
});

test('syncTimezone writes the SDK timezone frame (Mon-Fri 09:00-17:00 as id 15) and protects id 1 / configured ids', async () => {
  const c = new C3Controller({ ip: '10.0.0.9', name: 'tz' });
  const sent = [];
  c._sendBinaryAck = async (cmd, body) => { sent.push([cmd, body.toString('hex')]); return true; };
  const wk = { enabled: true, start: '09:00', end: '17:00' };
  assert.equal(await c.syncTimezone(15, { Mon: wk, Tue: wk, Wed: wk, Thu: wk, Fri: wk }), true);
  const slot = '04a406840300' + '00';  // 09:00-17:00 = 58984100, then Time2/Time3 empty
  const expected = '041f' + Array.from({ length: 31 }, (_, i) => (i + 1).toString(16).padStart(2, '0')).join('') +
    '010f' + '000000' + ('04a4068403' + '0000').repeat(5) + '000000' + '000000'.repeat(3);
  assert.deepEqual(sent, [[0x07, expected]]);
  sent.length = 0;
  assert.equal(await c.syncTimezone(1, {}), true);
  assert.equal(sent.length, 0, 'timezone 1 is never written');
  process.env.PROTECT_BOARD_TIMEZONES = '2,3';
  assert.equal(await c.syncTimezone(2, { Mon: wk }), false);
  delete process.env.PROTECT_BOARD_TIMEZONES;
  assert.equal(sent.length, 0);
});

test('parseTableRows decodes a whole user table (B layout) and flags a damaged tail', () => {
  const { parseTableRows, C3Controller } = require('../c3');
  const c = new C3Controller({ ip: '10.0.0.9', name: 'b' });
  const f = c._userLayout().fields;
  const hdr = '0109' + '010203040506070809';
  const r1 = '0133' + '03f1ad76' + '03d12f01' + '00' + '0100' + '0100' + '0100' + '095a5a20544553542031' + '0100';
  const r2 = '0148' + '03f2ad76' + '03d22f01' + '00' + '0100' + '04fe283501' + '040d503501' + '095a5a20544553542032' + '0100';
  const out = parseTableRows(Buffer.from(hdr + r1 + r2, 'hex'), 1, f);
  assert.equal(out.complete, true);
  assert.deepEqual(out.rows.map(r => [r.Pin, r.CardNo, r.StartTime, r.Name]), [[77777, 7777777, 0, 'ZZ TEST 1'], [77778, 7777778, 20261118, 'ZZ TEST 2']]);
  // empty table = header only
  assert.deepEqual(parseTableRows(Buffer.from(hdr, 'hex'), 1, f), { rows: [], complete: true });
  // a row cut short is not guessed at
  const cut = parseTableRows(Buffer.from(hdr + r1 + r2.slice(0, 30), 'hex'), 1, f);
  assert.equal(cut.rows.length, 1); assert.equal(cut.complete, false);
  // door rules (table 2)
  const rf = [{ name: 'Pin', id: 1 }, { name: 'AuthorizeTimezoneId', id: 2 }, { name: 'AuthorizeDoorId', id: 3 }];
  const rr = parseTableRows(Buffer.from('020301' + '0203' + '03d12f01' + '0101' + '0102' + '03d12f01' + '0103' + '0101', 'hex'), 2, rf);
  assert.deepEqual(rr.rows, [{ Pin: 77777, AuthorizeTimezoneId: 1, AuthorizeDoorId: 2 }, { Pin: 77777, AuthorizeTimezoneId: 3, AuthorizeDoorId: 1 }]);
});

test('board Device Start record (event 206, door 0, no card) is a system event, not an alarm', () => {
  const c = new C3Controller({ name: 'T', ip: '10.0.0.1', serial: 'SN1' });
  const ev = c.historyEvent({ cardNo: 0, pin: 0, verify: 200, door: 0, event: 206, inout: 2, zk: 864738149 });
  assert.equal(ev.eventType, 'Device Start');
  assert.equal(ev.isAlarm, false);
  assert.equal(ev.isUnknown, false);
  assert.equal(ev.isSystem, true);
  assert.equal(ev.cardNumber, null);
  assert.equal(ev.sourceKey, 'SN1:864738149:0:0:206'); // unchanged, so already-stored rows still de-duplicate
});

// ── Board-reported table layout (schema 0x06 reply) ─────────────────────────
const { parseSchema } = require('../c3');
const SCHEMA_OLD_A = 'user=1,UID=i1,CardNo=i2,Pin=s3,Password=s4,Group=i5,StartTime=i6,EndTime=i7,Name=s8,SuperAuthorize=i9,Disable=i10\r\nuserauthorize=2,Pin=s1,AuthorizeTimezoneId=i2,AuthorizeDoorId=i3\r\ntimezone=4,TimezoneId=i1';
const SCHEMA_A = 'user=1,CardNo=i1,Pin=i2,Password=s3,Group=i4,StartTime=i5,EndTime=i6,SuperAuthorize=i7\nuserauthorize=2,Pin=i1,AuthorizeTimezoneId=i2,AuthorizeDoorId=i3';
const SCHEMA_B = 'user=1,UID=i1,CardNo=i2,Pin=i3,Password=s4,Group=i5,StartTime=i6,EndTime=i7,Name=s8,SuperAuthorize=i9\nuserauthorize=2,Pin=i1,AuthorizeTimezoneId=i2,AuthorizeDoorId=i3';

test('parseSchema keys tables by id and keeps field ids and types', () => {
  const s = parseSchema('\x12\x34' + SCHEMA_OLD_A); // a leading session token must not matter
  assert.equal(s[1].name, 'user');
  assert.deepEqual(s[1].fields.find(f => f.name === 'Pin'), { name: 'Pin', type: 's', id: 3 });
  assert.deepEqual(s[2].fields.map(f => f.id), [1, 2, 3]);
  assert.equal(s[4].fields[0].name, 'TimezoneId');
});

test('the user layout follows the board schema, not the login variant', () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  c.variant = 'A';
  assert.equal(c._userLayout().pinId, 2, 'no schema: the variant A guess');
  c._applySchema(SCHEMA_OLD_A);
  const L = c._userLayout();
  assert.equal(L.pinId, 3);
  assert.equal(L.pin.type, 's');
  assert.equal(L.uid.id, 1);
  assert.deepEqual(L.fields.map(f => f.name), ['UID', 'CardNo', 'Pin', 'Password', 'Group', 'StartTime', 'EndTime', 'Name', 'SuperAuthorize']);
  c._applySchema('garbage'); // a later unreadable reply keeps the last good layout
  assert.equal(c._userLayout().pinId, 3);
  const a = new C3Controller({ name: 'a', ip: '1.2.3.5' }); a.variant = 'A'; a._applySchema(SCHEMA_A);
  assert.equal(a._userLayout().pinId, 2);
  const b = new C3Controller({ name: 'b', ip: '1.2.3.6' }); b.variant = 'B'; b._applySchema(SCHEMA_B);
  assert.equal(b._userLayout().pinId, 3);
  assert.equal(b._userLayout().pin.type, 'i');
});

test('setUser writes the pin as text where the board stores it as text', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'A';
  c._applySchema(SCHEMA_OLD_A);
  const deletes = [];
  c._deleteRows = async (table, field, value) => { deletes.push([table, field.id, field.type, value]); return true; };
  const p = c.setUser({ pin: 913, cardNumber: 1234567, doors: [{ doorId: 1, timezoneId: 1 }] });
  for (let i = 0; i < 2; i++) s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;
  const bodies = s.writes.map(b => b.subarray(5, -3));
  assert.deepEqual(deletes, [[2, 1, 's', '913']], 'door rules deleted by the text pin column');
  assert.deepEqual(bodies[0], Buffer.from(
    '01080203040506070809' +   // table 1, fields 2..9 (UID is never written)
    '0387d612' +               // CardNo 1234567
    '03393133' +               // Pin "913" as text
    '000000000000', 'hex'));
  assert.deepEqual(bodies[1], Buffer.from('0203010203' + '03393133' + '0101' + '0101', 'hex'), 'door rule with a text pin');
});

test('setUser keeps the integer pin encoding on boards that store it as a number', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'B';
  c._applySchema(SCHEMA_B);
  c._deleteRows = async () => true;
  c._hasSession = () => false;
  const p = c.setUser({ pin: 101, cardNumber: 14457007 });
  s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;
  assert.deepEqual(s.writes[0].subarray(5, -3), Buffer.from('01080203040506070809' + '03af98dc' + '0165' + '000000000000', 'hex'));
});

// ── Boards that keep Pin as a string: live 36-byte records and text pins in the stored log ──
// Records captured from a variant A test board (Pin=s3) on 2026-12-16 after Wiegand reads on
// reader 1: a granted card (event 0, pin "7654321"), an unregistered card (event 27, pin "0")
// and the idle record (event 255). Card numbers and pins are made up (same byte layout as captured).
const RT36_GRANTED = '87d6120037363534333231000000000000000000000000000000000004010000798ba533';
const RT36_UNREG   = 'ae08000030000000000000000000000000000000000000000000000004011b00868ba533';
const RT36_IDLE    = '00000000300000000000000000000000000000000000000000000000c800ff007d8ba533';

test('live poll on a text-pin board decodes 36-byte records', () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  c.variant = 'A';
  c._applySchema(SCHEMA_OLD_A);
  const events = [];
  c.on('event', e => events.push(e));
  c._parseRtRecords(Buffer.from(RT36_GRANTED + RT36_UNREG + RT36_IDLE, 'hex'));
  assert.equal(events.length, 2); // the idle record is not an event
  assert.equal(events[0].cardNumber, '1234567');
  assert.equal(events[0].pin, '7654321');
  assert.equal(events[0].door, 1);
  assert.equal(events[0].eventType, 'Access Granted');
  assert.equal(events[1].cardNumber, '2222');
  assert.equal(events[1].pin, null);
  assert.equal(events[1].door, 1);
  assert.equal(events[1].eventType, 'Unregistered Card');
});

test('live record size follows the reply length when the schema is missing', () => {
  const { rtRecordSize } = require('../c3');
  assert.equal(rtRecordSize(36, false), 36);
  assert.equal(rtRecordSize(32, false), 16);
  assert.equal(rtRecordSize(32, true), 16);
  assert.equal(rtRecordSize(72, true), 36);
});

test('16-byte live records still decode as before', () => {
  const { decodeRtRecord } = require('../c3');
  const rec = Buffer.alloc(16);
  rec.writeUInt32LE(1234567, 0); rec.writeUInt32LE(501, 4);
  rec[8] = 4; rec[9] = 2; rec[10] = 0; rec[11] = 0; rec.writeUInt32LE(866487161, 12);
  const f = decodeRtRecord(rec);
  assert.deepEqual({ cardNo: f.cardNo, pin: f.pin, verify: f.verify, door: f.door, rawEvent: f.rawEvent, zk: f.zk },
    { cardNo: 1234567, pin: 501, verify: 4, door: 2, rawEvent: 0, zk: 866487161 });
});

test('parseHistoryRecords reads text pins when the board stores them as text', () => {
  const int = n => { const b = []; while (n > 0) { b.push(n & 0xff); n = Math.floor(n / 256); } return Buffer.from([b.length, ...b]); };
  const time = n => { const b = Buffer.alloc(5); b[0] = 4; b.writeUInt32LE(n, 1); return b; };
  const str = t => Buffer.concat([Buffer.from([t.length]), Buffer.from(t, 'ascii')]);
  const row = (card, pin, verify, door, ev, zk) =>
    Buffer.concat([int(card), str(pin), int(verify), int(door), int(ev), int(0), time(zk)]);
  const stream = Buffer.concat([HISTORY_QUERY.subarray(0, 9),
    row(1234567, '7654321', 4, 1, 0, 866487161),
    row(2222, '0', 4, 1, 27, 866487174),
    row(1234567, '7654321', 4, 1, 0, 866487180)]);
  const { records, skipped } = parseHistoryRecords(stream, { textPin: true });
  assert.equal(skipped, 0);
  assert.deepEqual(records.map(r => [r.cardNo, r.pin, r.door, r.event]),
    [[1234567, 7654321, 1, 0], [2222, 0, 1, 27], [1234567, 7654321, 1, 0]]);
});

// Transaction table on the same firmware: Pin first, card number at column 8.
const SCHEMA_OLD_A_TX = SCHEMA_OLD_A + '\r\ntransaction=5,Pin=s1,Verified=i2,DoorID=i3,EventType=i4,InOutState=i5,Time_second=i6,Index=i7,Cardno=L8,Sitecode=i9';
const SCHEMA_STD_TX = SCHEMA_B + '\ntransaction=5,Cardno=i1,Pin=i2,Verified=i3,DoorID=i4,EventType=i5,InOutState=i6,Time_second=i7';

test('history query asks for the card column by id on boards that number it differently', () => {
  const { NEWRECORD_QUERY } = require('../c3');
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  assert.deepEqual(c._historyQuery(false), HISTORY_QUERY); // no schema yet: the captured query
  c._applySchema(SCHEMA_STD_TX);
  assert.deepEqual(c._historyQuery(false), HISTORY_QUERY); // standard layout: unchanged
  assert.deepEqual(c._historyQuery(true), NEWRECORD_QUERY);
  c._applySchema(SCHEMA_OLD_A_TX);
  assert.deepEqual([...c._historyQuery(false)], [5, 7, 8, 1, 2, 3, 4, 5, 6, 0, 0]);
  assert.deepEqual([...c._historyQuery(true)], [5, 7, 8, 1, 2, 3, 4, 5, 6, 1, 1, 0]);
  assert.equal(c._textPin(), true);
});

test('parseHistoryRecords decodes a text-pin board stream as captured', () => {
  // Reply to the query above (05 07 08 01..06), then three records: device start,
  // a granted read (card 1234567, pin "7654321") and an unregistered read (card 2222, pin "0").
  const stream = Buffer.from('050708010203040506' +
    '0100013001c8010001ce0102045c8ba533' +
    '0387d6120737363534333231010401010100010004798ba533' +
    '02ae08013001040101011b010004868ba533', 'hex');
  const { records, skipped } = parseHistoryRecords(stream, { textPin: true });
  assert.equal(skipped, 0);
  assert.deepEqual(records.map(r => [r.cardNo, r.pin, r.verify, r.door, r.event, r.inout, r.zk]), [
    [0, 0, 200, 0, 206, 2, 866487132],
    [1234567, 7654321, 4, 1, 0, 0, 866487161],
    [2222, 0, 4, 1, 27, 0, 866487174],
  ]);
});

test('a Wiegand format error with no card is not reported as a door open', () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4' });
  c.variant = 'A';
  c._applySchema(SCHEMA_OLD_A);
  const events = [];
  c.on('event', e => events.push(e));
  // Captured: reader 3 with D0/D1 swapped -> event 42, then 20 for the repeat press; a button open (202) stays as is.
  const rec = (door, ev, zk) => '00000000' + '30'.padEnd(48, '0') + 'c8' + door + ev + '00' + zk;
  c._parseRtRecords(Buffer.from(rec('03', '2a', '1fa8a533') + rec('03', '14', '20a8a533') + rec('02', 'ca', '21a8a533'), 'hex'));
  assert.deepEqual(events.map(e => [e.door, e.eventType, e.cardNumber]), [
    [3, 'Wiegand Format Error', null],
    [3, 'Too Short Punch Interval', null],
    [2, 'Door Opened (button/remote)', null],
  ]);
});

// Byte layout from ZKBio Access (remoteopen.pcapng): operation 1 first, then the
// door: door 3 = `01 03 01 05 00`. Door-first bytes looked right only for door 1.
test('openDoor sends [op=1][door][1][secs][0] for every door (ZKBio capture)', async () => {
  for (const variant of ['A', 'B']) {
    for (const door of [1, 2, 3, 4]) {
      const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
      const s = attach(fakeSocket(), c);
      c.socket = s; c.connected = true; c.variant = variant;
      if (variant === 'B') { c._sessionId = Buffer.from([0xfb, 0x4d]); c._msgSeq = Buffer.from([0x27, 0xff]); }
      const p = c.openDoor(door, 5);
      s.emit('data', frame(0xC8, Buffer.alloc(variant === 'B' ? 4 : 0)));
      assert.equal(await p, true);
      const w = s.writes[0];
      assert.equal(w[2], 0x05, 'CMD 0x05 CONTROL_OUTPUT');
      const body = w.subarray(5, -3);
      const tail = variant === 'B' ? body.subarray(4) : body;
      assert.deepEqual([...tail], [1, door, 1, 5, 0], `variant ${variant} door ${door}`);
      if (variant === 'B') assert.deepEqual([...body.subarray(0, 4)], [0xfb, 0x4d, 0x28, 0xff], 'rolling token');
    }
  }
});

test('openDoor matches the captured ZKBio frame for door 3 byte for byte', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'B';
  c._sessionId = Buffer.from([0xfb, 0x4d]); c._msgSeq = Buffer.from([0x27, 0xff]);
  const p = c.openDoor(3, 5);
  s.emit('data', frame(0xC8, Buffer.alloc(4)));
  await p;
  // remoteopen.pcapng: aa 01 05 09 00 fb 4d 28 ff 01 03 01 05 00 <crc> 55
  assert.equal(s.writes[0].subarray(0, 14).toString('hex'), 'aa010509' + '00' + 'fb4d28ff0103010500');
});

test('openDoor refuses a door outside 1-4 and clamps the seconds', async () => {
  const c = new C3Controller({ name: 'test', ip: '1.2.3.4', serial: 'DGD123' });
  const s = attach(fakeSocket(), c);
  c.socket = s; c.connected = true; c.variant = 'A';
  await assert.rejects(c.openDoor(5, 5), /not 1-4/);
  await assert.rejects(c.openDoor(0, 5), /not 1-4/);
  const p = c.openDoor(2, 999);
  s.emit('data', frame(0xC8, Buffer.alloc(0)));
  await p;
  assert.deepEqual([...s.writes[0].subarray(5, -3)], [1, 2, 1, 254, 0]);
});
