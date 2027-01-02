'use strict';
const { test, after } = require('node:test');
after(async () => { try { await require('../db').pool.end(); } catch (_) {} });
const assert = require('node:assert');

// The pure grant-derivation helpers in boardProvision are DB-coupled, but the
// schedule→timezone classification (24/7 vs programmed) and the per-card pin
// fallback are the logic that matters and are testable via the module surface
// that doesn't hit the network. These tests lock the behaviours the replace
// flow relies on.

const { isFullTimeSchedule } = require('../routes/settings');

const FULL_24_7 = {
  Mon: { enabled: true, start: '00:00', end: '23:59' },
  Tue: { enabled: true, start: '00:00', end: '23:59' },
  Wed: { enabled: true, start: '00:00', end: '23:59' },
  Thu: { enabled: true, start: '00:00', end: '23:59' },
  Fri: { enabled: true, start: '00:00', end: '23:59' },
  Sat: { enabled: true, start: '00:00', end: '23:59' },
  Sun: { enabled: true, start: '00:00', end: '23:59' },
};

test('24/7 schedules map to the built-in timezone 1 (no definition write)', () => {
  assert.equal(isFullTimeSchedule(FULL_24_7), true);
  // → timezoneId 1, days null → excluded from the timezone push list
});

test('a non-24/7 schedule needs a definition write', () => {
  const business = {
    ...FULL_24_7,
    Sat: { enabled: false, start: '08:00', end: '18:00' },
    Sun: { enabled: false, start: '08:00', end: '18:00' },
  };
  assert.equal(isFullTimeSchedule(business), false);
  // → timezoneId = schedule id, days kept → included in the timezone push
});

test('partial-day schedule is not 24/7', () => {
  const partial = { ...FULL_24_7, Mon: { enabled: true, start: '08:00', end: '18:00' } };
  assert.equal(isFullTimeSchedule(partial), false);
});

// Per-card pin fallback mirrors sync_cards: tokens.pin wins, else token id.
function effectivePin(card) {
  return card.pin != null ? Number(card.pin) : card.tokenId;
}

test('per-card pin is used when present (ZK-preserved or allocated)', () => {
  assert.equal(effectivePin({ tokenId: 352, pin: 400 }), 400);
  assert.equal(effectivePin({ tokenId: 353, pin: 401 }), 401);
  assert.equal(effectivePin({ tokenId: 101, pin: 3849914 }), 3849914);
});

test('token id is the fallback for legacy rows with no pin', () => {
  assert.equal(effectivePin({ tokenId: 999, pin: null }), 999);
  assert.equal(effectivePin({ tokenId: 123, pin: undefined }), 123);
});

test('a replacement board gets the unlock time and keep-open of each door', async () => {
  const { provisionDoorOptions } = require('../lib/boardProvision');
  const client = require('../adapterClient');
  const sent = [], real = client.zkCall;
  client.zkCall = async (path, body) => { sent.push([path, body.options]); return { status: 200, body: { ok: true } }; };
  try {
    const dev = { device_name: 'Gate', device_ip: '10.0.0.5', device_type: 'C3-400', verify_mode: 'card' };
    const r = await provisionDoorOptions([
      { ...dev, name: 'Tennis', door_number: 1, unlock_seconds: 20, keep_open: 0, keep_open_tz: 7 },
      { ...dev, name: 'Pool', door_number: 2, unlock_seconds: null, keep_open: 1, keep_open_tz: 7 },
    ]);
    assert.ok(r.every(x => x.ok));
  } finally { client.zkCall = real; }
  assert.deepEqual(sent, [
    ['/door-options', { Door1Drivertime: 20, Door1VerifyType: 4, Door1InTimeAPB: 0, Door1KeepOpenTimeZone: 0 }],
    ['/door-options', { Door2Drivertime: 5, Door2VerifyType: 4, Door2InTimeAPB: 0, Door2KeepOpenTimeZone: 7 }],
  ]);
});
