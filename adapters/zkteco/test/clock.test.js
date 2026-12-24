'use strict';
// Board clock: site wall time encoding (incl. both daylight-saving change days), the DateTime
// write frame against the ZKBio capture, setClock/checkClock, and the daily window's retries.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { C3Controller, siteZkTime, siteWallFields, clockDrift, decodeZkTime, encodeZkTime, zkTimeToLocalString, plausibleZkTime, buildFrame } = require('../c3');
const { runClockWindow, clockConfig, nextRunAt } = require('../clockSchedule');

const TZ = 'Australia/Sydney';
const at = iso => siteZkTime(new Date(iso), TZ);

test('site wall time round-trips through the packed board time', () => {
  for (const iso of ['2026-01-01T00:00:00Z', '2026-06-30T13:59:59Z', '2026-12-31T12:59:59Z', '2028-02-28T14:00:00Z']) {
    const f = siteWallFields(new Date(iso), TZ);
    assert.deepEqual(decodeZkTime(encodeZkTime(f)), f, iso);
    assert.equal(decodeZkTime(at(iso)).year >= 2026, true);
  }
  assert.equal(zkTimeToLocalString(at('2026-12-31T12:59:59Z')), '2026-12-31 23:59:59');
  assert.equal(zkTimeToLocalString(at('2026-12-31T13:00:00Z')), '2027-01-01 00:00:00');
});

test('daylight saving ends (5 Apr 2026): 02:59:59 AEDT is followed by 02:00:00 AEST', () => {
  assert.equal(zkTimeToLocalString(at('2026-04-04T15:59:59Z')), '2026-04-05 02:59:59');
  assert.equal(zkTimeToLocalString(at('2026-04-04T16:00:00Z')), '2026-04-05 02:00:00');
  assert.equal(zkTimeToLocalString(at('2026-04-04T16:30:00Z')), '2026-04-05 02:30:00');
  assert.equal(zkTimeToLocalString(at('2026-04-04T17:30:00Z')), '2026-04-05 03:30:00');
});

test('daylight saving starts (4 Oct 2026): 01:59:59 AEST is followed by 03:00:00 AEDT', () => {
  assert.equal(zkTimeToLocalString(at('2026-10-03T15:59:59Z')), '2026-10-04 01:59:59');
  assert.equal(zkTimeToLocalString(at('2026-10-03T16:00:00Z')), '2026-10-04 03:00:00');
  assert.equal(zkTimeToLocalString(at('2026-10-03T16:30:00Z')), '2026-10-04 03:30:00');
});

test('drift is board minus site wall time, in seconds', () => {
  const t = Date.parse('2026-12-24T03:00:00Z');
  const site = siteZkTime(new Date(t), TZ);
  assert.equal(clockDrift(site - 510, t, TZ), -510);
  assert.equal(clockDrift(site + 12, t, TZ), 12);
  // across midnight / month end the packed values jump, but the drift is still real seconds
  const t2 = Date.parse('2026-12-31T13:00:05Z');   // 2027-01-01 00:00:05 local
  assert.equal(clockDrift(encodeZkTime({ year: 2026, month: 12, day: 31, hour: 23, minute: 59, second: 55 }), t2, TZ), -10);
  assert.equal(plausibleZkTime(855265853), true);
  assert.equal(plausibleZkTime(0), false);
  assert.equal(plausibleZkTime(encodeZkTime({ year: 2026, month: 2, day: 30 })), false);
});

// ── frames ──
function fakeSocket() {
  const s = new EventEmitter();
  s.writable = true; s.writes = [];
  s.write = buf => { s.writes.push(buf); return true; };
  s.destroy = () => { s.writable = false; };
  return s;
}
function reply(cmd, payload = Buffer.alloc(0)) {
  const b = Buffer.alloc(8 + payload.length);
  b[0] = 0xAA; b[1] = 0x00; b[2] = cmd; b.writeUInt16LE(payload.length, 3); payload.copy(b, 5); b[b.length - 1] = 0x55;
  return b;
}
function board(variant) {
  const c = new C3Controller({ name: 'Test', ip: '1.2.3.4', serial: 'DGD1' });
  const s = fakeSocket();
  s.on('data', d => c._onData(d));
  c.socket = s; c.connected = true; c.variant = variant;
  if (variant === 'B') { c._sessionId = Buffer.from([0x20, 0xb7]); c._msgSeq = Buffer.from([0xfe, 0xfe]); }
  c._dateTimeReadable = false;   // these tests feed the clock through poll observations
  return { c, s };
}

test('the DateTime write matches the ZKBio capture (variant A, addtest.pcapng)', () => {
  const f = buildFrame(0x03, Buffer.from('DateTime=855265853', 'ascii'));
  assert.equal(f.toString('hex'), 'aa010312004461746554696d653d383535323635383533ad3455');
});

test('setClock writes DateTime=<site time> and logs before/after (variant A)', async () => {
  const { c, s } = board('A');
  c._clockObs = { zk: siteZkTime(new Date(), process.env.SITE_TZ || process.env.TZ || TZ) - 510, at: Date.now(), via: 'poll' };
  const p = c.setClock({ reason: 'test' });
  // answer the write, then a poll shows the corrected clock
  const iv = setInterval(() => {
    if (s.writes.length === 1 && !s._acked) {
      s._acked = true; s.emit('data', reply(0xC8));
      setTimeout(() => { c._clockObs = { zk: siteZkTime(new Date()), at: Date.now(), via: 'poll' }; }, 300);
    }
  }, 5);
  const r = await p; clearInterval(iv);
  assert.equal(s.writes.length, 1);
  const w = s.writes[0];
  assert.equal(w[2], 0x03, 'SetDeviceParam');
  const text = w.subarray(5, -3).toString('ascii');
  assert.match(text, /^DateTime=\d+$/);
  const sent = Number(text.slice(9));
  assert.ok(Math.abs(clockDrift(sent, Date.now())) <= 2, 'sent the current site time');
  assert.equal(r.ok, true);
  assert.ok(r.before <= -509 && r.before >= -511, `before ${r.before}`);
  assert.ok(Math.abs(r.after) <= 1, `after ${r.after}`);
});

test('variant B: the same payload behind the rolling session token', async () => {
  const { c, s } = board('B');
  c._clockObs = { zk: siteZkTime(new Date()), at: Date.now(), via: 'poll' };
  const p = c.setClock();
  const iv = setInterval(() => { if (s.writes.length === 1 && !s._acked) { s._acked = true; s.emit('data', reply(0xC8, Buffer.from('20b7ffff', 'hex'))); } }, 5);
  const r = await p; clearInterval(iv);
  const body = s.writes[0].subarray(5, -3);
  assert.equal(s.writes[0][2], 0x03);
  assert.equal(body.subarray(0, 4).toString('hex'), '20b7fffe', 'session id + next sequence');
  assert.match(body.subarray(4).toString('ascii'), /^DateTime=\d+$/);
  assert.equal(s.writes[0].readUInt16LE(3), body.length);
  assert.equal(r.ok, true);
});

test('a refused write is logged and returned, never thrown', async () => {
  const { c, s } = board('A');
  c._clockObs = { zk: siteZkTime(new Date()) - 100, at: Date.now(), via: 'poll' };
  const p = c.setClock();
  const iv = setInterval(() => { if (s.writes.length === 1 && !s._acked) { s._acked = true; s.emit('data', reply(0xC9)); } }, 5);
  const r = await p; clearInterval(iv);
  assert.equal(r.ok, false);
  assert.match(r.error, /did not accept/);
  assert.equal(r.before, -100);
  assert.equal(s.writes.length, 1, 'no retry');
});

test('a board that is not connected is reported, not written', async () => {
  const { c, s } = board('A');
  c.connected = false;
  const r = await c.setClock();
  assert.equal(r.ok, false);
  assert.equal(s.writes.length, 0);
});

test('the poll idle record is the clock source', () => {
  const { c } = board('B');
  // B idle record from c3.test.js: time 0x337b136a
  const B_IDLE = Buffer.from('20b721ff00000000000000000200ff006a137b33', 'hex');
  c._parseRtRecords(B_IDLE);
  assert.equal(c._clockObs.zk, 0x337b136a);
});

test('checkClock sends nothing when the clock is within the limit', async () => {
  const { c, s } = board('B');
  c._clockObs = { zk: siteZkTime(new Date()) + 12, at: Date.now(), via: 'poll' };
  const r = await c.checkClock({ maxDriftS: 30 });
  assert.equal(r.skipped, 'within limit');
  assert.equal(s.writes.length, 0);
});

test('checkClock does not set the clock again soon after a set', async () => {
  const { c, s } = board('B');
  c._clockObs = { zk: siteZkTime(new Date()) - 510, at: Date.now(), via: 'poll' };
  c._lastClockSetAt = Date.now() - 60000;
  const r = await c.checkClock({ maxDriftS: 30 });
  assert.equal(r.skipped, 'set recently');
  assert.equal(s.writes.length, 0);
});

// ── daily window ──
function fakeBoard(name, { connected = true, idle = true, ok = true, throws = false } = {}) {
  const b = { name, connected, calls: 0, _idle: idle };
  b.isIdle = () => b._idle;
  b.setClock = async () => { b.calls++; if (throws) throw new Error('boom'); return { board: name, ok, before: -5, after: 0, ...(ok ? {} : { error: 'refused' }) }; };
  return b;
}
function clock() {
  let t = 0;
  return { now: () => t, sleep: async ms => { t += ms; } };
}
const quiet = { log() {}, warn() {} };

test('the window sets every board, one at a time', async () => {
  const k = clock();
  const bs = [fakeBoard('A'), fakeBoard('B'), fakeBoard('C')];
  const r = await runClockWindow({ boards: () => bs, ...k, log: quiet });
  assert.deepEqual(r.done.map(x => x.board), ['A', 'B', 'C']);
  assert.deepEqual(r.missed, []);
  assert.equal(k.now(), 6000, 'a gap between boards, none before the first');
});

test('offline and busy boards are skipped and retried every 5 minutes', async () => {
  const k = clock();
  const off = fakeBoard('Off', { connected: false });
  const busy = fakeBoard('Busy', { idle: false });
  const good = fakeBoard('Good');
  const bs = [off, busy, good];
  const sleep = async ms => { await k.sleep(ms); if (k.now() >= 300000) { off.connected = true; busy._idle = true; } };
  const r = await runClockWindow({ boards: () => bs, now: k.now, sleep, log: quiet });
  assert.equal(off.calls, 1); assert.equal(busy.calls, 1); assert.equal(good.calls, 1, 'a finished board is not set again');
  assert.deepEqual(r.done.map(x => x.board), ['Good', 'Off', 'Busy']);
});

test('a board still not set when the window closes gets a warning, and nothing throws', async () => {
  const k = clock();
  const warns = [];
  const bs = [fakeBoard('Down', { connected: false }), fakeBoard('Bad', { throws: true }), fakeBoard('Ok')];
  const r = await runClockWindow({ boards: () => bs, ...k, log: { log() {}, warn: m => warns.push(m) } });
  assert.equal(r.done.length, 1);
  assert.equal(r.missed.length, 2);
  assert.ok(k.now() <= 3600000, 'stays inside the hour');
  assert.equal(bs[1].calls, 12, 'retried every 5 min (12 tries in the hour), not in a storm');
  assert.match(warns[0], /Down \(offline\).*Bad \(boom\)/);
});

test('settings and next run', () => {
  assert.deepEqual((({ enabled, hour, minute, maxDriftS }) => ({ enabled, hour, minute, maxDriftS }))(clockConfig({})), { enabled: true, hour: 3, minute: 30, maxDriftS: 30 });
  assert.equal(clockConfig({ ZK_CLOCK_SET: '0' }).enabled, false);
  assert.equal(clockConfig({ ZK_CLOCK_SET_AT: '4:05' }).minute, 5);
  const n = nextRunAt({ hour: 3, minute: 30 }, new Date(2026, 11, 24, 3, 31));
  assert.equal(n.getDate(), 25); assert.equal(n.getHours(), 3); assert.equal(n.getMinutes(), 30);
  assert.equal(nextRunAt({ hour: 3, minute: 30 }, new Date(2026, 11, 24, 1, 0)).getDate(), 24);
});

// Production, 2026-12-24 09:32: a readClock DateTime reply arrived after its 1500 ms wait and was
// taken as the next poll's reply; its 16 bytes decoded as a junk "Event 54" on Garage Gates.
test('a late DateTime reply arriving as a poll reply is not taken as a card event', () => {
  for (const variant of ['A', 'B']) {
    const { c } = board(variant);
    const events = [];
    c.on('event', e => events.push(e));
    const text = Buffer.from('DateTime=8671447', 'ascii');
    const reply = variant === 'B' ? Buffer.concat([Buffer.from('20b7fefe', 'hex'), text]) : text;
    assert.equal(c._parseRtRecords(reply), 0, variant);
    assert.equal(events.length, 0, variant);
  }
});

test('isParamText: parameter text yes, live records no', () => {
  const { isParamText } = require('../c3');
  assert.equal(isParamText(Buffer.from('DateTime=8671447')), true);
  assert.equal(isParamText(Buffer.from('LockCount=4,ReaderCount=4\0\0')), true);
  assert.equal(isParamText(Buffer.from('CMPT=')), true);
  assert.equal(isParamText(Buffer.from('00000000000000000200ff006a137b33', 'hex')), false);   // idle record
  // a swipe record whose card and pin bytes happen to be printable is still a record (door byte 2)
  assert.equal(isParamText(Buffer.from('4461743d41424344040200016a137b33', 'hex')), false);
  assert.equal(isParamText(Buffer.alloc(0)), false);
});
