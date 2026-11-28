'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { matchSchedule } = require('../lib/boardSchedules');

const wk = (s, e) => Object.fromEntries(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map(d => [d, { enabled: true, start: s, end: e }]));
const board = (id, s, e, days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) => ({ id, days: Object.fromEntries(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => [d, days.includes(d) ? [[s, e]] : []])) });

test('matchSchedule: finds the board schedules with exactly the same hours', () => {
  const tzs = [board(2, 700, 1600), board(4, 600, 2100), board(7, 600, 2100), board(5, 700, 1600, ['Sat'])];
  assert.deepEqual(matchSchedule(wk('07:00', '16:00'), tzs), [2]);
  assert.deepEqual(matchSchedule(wk('06:00', '21:00'), tzs), [4, 7]);   // two board schedules with identical hours
  assert.deepEqual(matchSchedule(wk('08:00', '17:00'), tzs), []);       // none match
});

test('matchSchedule: never returns the built-in 24/7 (id 1)', () => {
  const all = Object.fromEntries(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => [d, { enabled: true, start: '00:00', end: '23:59' }]));
  assert.deepEqual(matchSchedule(all, [board(1, 0, 2359, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])]), []);
});
