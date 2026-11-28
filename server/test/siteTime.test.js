'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { wallToUtcString, dayBoundsUtc, todayIn, isValidTz } = require('../lib/siteTime');

test('Sydney summer (AEDT, +11)', () => {
  assert.strictEqual(wallToUtcString('2026-11-21 06:25:15'), '2026-11-20 19:25:15');
});
test('Sydney winter (AEST, +10)', () => {
  assert.strictEqual(wallToUtcString('2026-07-01 12:00:00'), '2026-07-01 02:00:00');
});
test('around daylight-saving start (2026-10-04 02:00 -> 03:00)', () => {
  assert.strictEqual(wallToUtcString('2026-10-04 01:59:59'), '2026-10-03 15:59:59');
  assert.strictEqual(wallToUtcString('2026-10-04 03:00:00'), '2026-10-03 16:00:00');
});
test('daylight-saving end (2026-04-05 03:00 -> 02:00) uses the daylight reading for the repeated hour', () => {
  assert.strictEqual(wallToUtcString('2026-04-05 02:30:00'), '2026-04-04 15:30:00');
  assert.strictEqual(wallToUtcString('2026-04-05 03:30:00'), '2026-04-04 17:30:00');
});
test('other zone', () => {
  assert.strictEqual(wallToUtcString('2026-11-21 06:00:00', 'Australia/Perth'), '2026-11-20 22:00:00');
});
test('day bounds and today', () => {
  assert.deepStrictEqual(dayBoundsUtc('2026-11-21'), { from: '2026-11-20 13:00:00', to: '2026-11-21 12:59:59' });
  assert.strictEqual(todayIn('Australia/Sydney', Date.parse('2026-11-20T20:42:00Z')), '2026-11-21');
});
test('tz validation', () => { assert.ok(isValidTz('Australia/Sydney')); assert.ok(!isValidTz('Nope/Zone')); });
