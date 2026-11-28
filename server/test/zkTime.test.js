'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { toZktecoTimestamp, isExpired, validityWindow, todayLocalISO } = require('../lib/zkTime');

// The ZKTeco epoch is 1999-07-05 00:00:00 at UTC+10 (the default site offset),
// so that date converts to 0 = "always valid" boundary.
test('epoch anchor converts to 0 and subsequent days advance by 86400', () => {
  assert.equal(toZktecoTimestamp('1999-07-05'), 0);
  assert.equal(toZktecoTimestamp('1999-07-06'), 86400);
  assert.equal(toZktecoTimestamp('1999-07-04'), 0); // before epoch clamps to 0
});

test('endOfDay spans a full day', () => {
  const start = toZktecoTimestamp('2025-06-01');
  const end = toZktecoTimestamp('2025-06-01', { endOfDay: true });
  assert.equal(end - start, 86399);
});

test('unset/invalid dates convert to 0 (= unbounded)', () => {
  for (const v of [null, undefined, '', 'nonsense']) {
    assert.equal(toZktecoTimestamp(v), 0);
  }
});

test('isExpired is true only for a date before today', () => {
  const today = todayLocalISO();
  assert.equal(isExpired(today), false);
  assert.equal(isExpired('1999-01-01'), true);
  assert.equal(isExpired('2999-01-01'), false);
  assert.equal(isExpired(null), false);
  assert.equal(isExpired(''), false);
});

test('validityWindow maps issued/expiry to a board window', () => {
  const w = validityWindow({ issued_date: '2025-06-01', expiry_date: '2999-06-30' });
  assert.equal(w.startTime, toZktecoTimestamp('2025-06-01'));
  assert.equal(w.endTime, toZktecoTimestamp('2999-06-30', { endOfDay: true }));
  assert.equal(w.expired, false);

  const none = validityWindow({});
  assert.deepEqual(none, { startTime: 0, endTime: 0, expired: false });

  const old = validityWindow({ expiry_date: '2000-01-01' });
  assert.equal(old.expired, true);
});
