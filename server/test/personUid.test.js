'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const { formatUid } = require('../lib/personUid');

// lib/personUid requires ./db, which creates a MariaDB pool whose handles keep
// the event loop alive — close it when the tests finish so `npm test` exits.
after(async () => { try { await require('../db').pool.end(); } catch (_) {} });

test('formatUid zero-pads the number to 3 digits', () => {
  assert.equal(formatUid('EX1', 8), 'EX1-008');
  assert.equal(formatUid('EX1', 32), 'EX1-032');
  assert.equal(formatUid('EX1', 100), 'EX1-100');
  assert.equal(formatUid('STF', 1), 'STF-001');
  assert.equal(formatUid('SVC', 250), 'SVC-250');
});
