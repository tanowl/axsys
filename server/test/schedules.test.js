'use strict';
// Unit tests for the shared schedule → board-timezone helpers.
// Run with `npm test`.
const { test, after } = require('node:test');
const assert   = require('node:assert');

// settings.js requires ./db, which creates a MariaDB pool whose handles keep
// the event loop alive — close it when the tests finish so `npm test` exits.
after(async () => { try { await require('../db').pool.end(); } catch (_) {} });

const { isFullTimeSchedule } = require('../routes/settings');

const full = {
  Mon: { enabled: true, start: '00:00', end: '23:59' },
  Tue: { enabled: true, start: '00:00', end: '23:59' },
  Wed: { enabled: true, start: '00:00', end: '23:59' },
  Thu: { enabled: true, start: '00:00', end: '23:59' },
  Fri: { enabled: true, start: '00:00', end: '23:59' },
  Sat: { enabled: true, start: '00:00', end: '23:59' },
  Sun: { enabled: true, start: '00:00', end: '23:59' },
};

test('isFullTimeSchedule detects 24/7 schedules (board timezone 1)', () => {
  assert.equal(isFullTimeSchedule(full), true);
});

test('isFullTimeSchedule is false when any day is restricted or missing', () => {
  const bizHours = { ...full,
    Sat: { enabled: false, start: '08:00', end: '18:00' },
    Sun: { enabled: false, start: '08:00', end: '18:00' },
  };
  assert.equal(isFullTimeSchedule(bizHours), false, 'weekend-restricted schedule');
  assert.equal(isFullTimeSchedule({ ...full, Mon: { enabled: true, start: '08:00', end: '18:00' } }), false, 'short weekday window');
  assert.equal(isFullTimeSchedule({ Mon: full.Mon }), false, 'missing days are not full-time');
  assert.equal(isFullTimeSchedule(null), false);
  assert.equal(isFullTimeSchedule({}), false);
});

test('isFullTimeSchedule matches day keys case-insensitively', () => {
  const upper = {};
  for (const k of Object.keys(full)) upper[k.toUpperCase()] = full[k];
  assert.equal(isFullTimeSchedule(upper), true);
});
