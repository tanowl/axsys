'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const {
  evictionCount,
  logStreams,
  accessLogBytes,
  systemLogBytes,
  auditLogBytes,
} = require('../lib/retention');

// lib/retention requires ./db, which creates a MariaDB pool whose handles keep
// the event loop alive — close it when the tests finish so `npm test` exits.
after(async () => { try { await require('../db').pool.end(); } catch (_) {} });

// Run `fn` with the given env vars set (or deleted when undefined), restoring
// the previous values afterwards.
function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) prev[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const MB = 1024 * 1024;

test('defaults: access 5 MB, system 2 MB, audit 5 MB', () => {
  withEnv({ ACCESS_LOG_MB: undefined, SYSTEM_LOG_MB: undefined, AUDIT_LOG_MB: undefined }, () => {
    assert.equal(accessLogBytes(), 5 * MB);
    assert.equal(systemLogBytes(), 2 * MB);
    assert.equal(auditLogBytes(), 5 * MB);
  });
});

test('honours valid overrides', () => {
  withEnv({ ACCESS_LOG_MB: '10', SYSTEM_LOG_MB: '1', AUDIT_LOG_MB: '20' }, () => {
    assert.equal(accessLogBytes(), 10 * MB);
    assert.equal(systemLogBytes(), 1 * MB);
    assert.equal(auditLogBytes(), 20 * MB);
  });
});

test('falls back for non-numeric or non-positive values', () => {
  for (const bad of ['abc', '0', '-5', '']) {
    withEnv({ ACCESS_LOG_MB: bad, SYSTEM_LOG_MB: bad, AUDIT_LOG_MB: bad }, () => {
      assert.equal(accessLogBytes(), 5 * MB, `ACCESS_LOG_MB=${bad}`);
      assert.equal(systemLogBytes(), 2 * MB, `SYSTEM_LOG_MB=${bad}`);
      assert.equal(auditLogBytes(), 5 * MB, `AUDIT_LOG_MB=${bad}`);
    });
  }
});

test('streams cover access, system and audit with separate budgets', () => {
  const streams = logStreams();
  assert.deepEqual(streams.map(s => s.name), ['access', 'system', 'audit']);
  const byName = Object.fromEntries(streams.map(s => [s.name, s]));
  assert.equal(byName.access.table, 'events');
  assert.equal(byName.system.table, 'events');
  assert.equal(byName.audit.table, 'audit_log');
  // access and system select disjoint subsets of events
  assert.match(byName.system.where, /System Online/);
  assert.match(byName.access.where, /^NOT \(/);
  assert.equal(byName.access.budget, 5 * MB);
  assert.equal(byName.system.budget, 2 * MB);
  assert.equal(byName.audit.budget, 5 * MB);
});

test('evictionCount does nothing while within budget', () => {
  assert.equal(evictionCount(100, 10, 100), 0);
  assert.equal(evictionCount(50, 10, 100), 0);
});

test('evictionCount covers the overflow with margin', () => {
  // 200 bytes over by 100, avg row = 20 bytes → ceil(100/20 * 1.1) = ceil(5.5) = 6
  assert.equal(evictionCount(200, 10, 100), 6);
});

test('evictionCount never exceeds the row count', () => {
  assert.equal(evictionCount(1000, 3, 1), 3);
});

test('evictionCount bails out on an empty stream', () => {
  assert.equal(evictionCount(100, 0, 1), 0);
});
