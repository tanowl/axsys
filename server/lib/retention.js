'use strict';
// Log retention.
//
// Three independent log streams, each capped by size and evicted oldest-first
// (FIFO). Runs at API startup and every 6 h (see index.js); idempotent.
//
//   access  — events that are not connectivity churn (card swipes, denials,
//             alarms)                      cap ACCESS_LOG_MB (default 5)
//   system  — 'System Online'/'System Offline' connectivity
//                                        cap SYSTEM_LOG_MB (default 2)
//   audit   — administrative actions      cap AUDIT_LOG_MB (default 5)
//
// The access and system logs share the `events` table but are pruned as
// separate streams, and audit is a separate table, so a burst of access
// traffic can never evict audit records.
//
// Size is the length of the stored column values, not InnoDB's allocated
// pages: the latter never shrink after a DELETE and would turn a size cap into
// a one-way ratchet.
const { execute, query } = require('../db');

// Connectivity event types form the "system log" inside the events table.
const SYSTEM_SQL = `event_type IN ('System Online','System Offline')`;

function mbEnv(name, fallbackMb) {
  const n = parseInt(process.env[name], 10);
  return (Number.isFinite(n) && n > 0 ? n : fallbackMb) * 1024 * 1024;
}

function accessLogBytes() { return mbEnv('ACCESS_LOG_MB', 5); }
function systemLogBytes() { return mbEnv('SYSTEM_LOG_MB', 2); }
function auditLogBytes()  { return mbEnv('AUDIT_LOG_MB', 5); }

// The streams to enforce. Built per call so env changes are picked up and so
// every name/WHERE clause comes from a constant, never user input.
function logStreams() {
  return [
    { name: 'access', table: 'events',    where: `NOT (${SYSTEM_SQL})`, budget: accessLogBytes() },
    { name: 'system', table: 'events',    where: SYSTEM_SQL,            budget: systemLogBytes() },
    { name: 'audit',  table: 'audit_log', where: '1=1',                 budget: auditLogBytes() },
  ];
}

const _colCache = {};
async function columnExprs(table) {
  if (_colCache[table]) return _colCache[table];
  const cols = await query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  return (_colCache[table] = cols.map(c => `COALESCE(OCTET_LENGTH(\`${c.column_name}\`),0)`));
}

async function streamStats(table, where) {
  const expr = (await columnExprs(table)).join(' + ');
  const [row] = await query(
    `SELECT COUNT(*) AS c, COALESCE(SUM(${expr}),0) AS b FROM \`${table}\` WHERE ${where}`
  );
  return { count: Number(row.c) || 0, bytes: Number(row.b) || 0 };
}

// How many of the oldest rows to drop to bring `bytes` under `budget`. Pure so
// it can be unit-tested without a database; 0 means already within budget.
function evictionCount(bytes, count, budget) {
  if (bytes <= budget || !(count > 0)) return 0;
  const avgRow = bytes / count;
  if (!(avgRow > 0)) return 0;
  // Cover the overflow plus a 10% margin so it converges in one or two passes.
  const need = Math.ceil(((bytes - budget) / avgRow) * 1.1);
  return Math.max(1, Math.min(need, count));
}

async function pruneStream(stream) {
  let { count, bytes } = await streamStats(stream.table, stream.where);
  const result = { name: stream.name, budget: stream.budget, bytes, count, deleted: 0 };

  // Bounded so a stream that cannot shrink can never spin.
  for (let guard = 0; guard < 50; guard++) {
    const remove = evictionCount(bytes, count, stream.budget);
    if (!remove) break;

    const res = await execute(
      `DELETE FROM \`${stream.table}\` WHERE ${stream.where} ORDER BY ts ASC, id ASC LIMIT ${remove}`
    );
    const removed = Number(res.affectedRows) || 0;
    if (!removed) break;

    result.deleted += removed;
    ({ count, bytes } = await streamStats(stream.table, stream.where));
  }

  result.bytes = bytes;
  result.count = count;
  return result;
}

async function pruneLogs() {
  const streams = [];
  for (const s of logStreams()) streams.push(await pruneStream(s));
  return { streams, totalBytes: streams.reduce((sum, s) => sum + s.bytes, 0) };
}

module.exports = {
  pruneLogs,
  evictionCount,
  logStreams,
  accessLogBytes,
  systemLogBytes,
  auditLogBytes,
};
