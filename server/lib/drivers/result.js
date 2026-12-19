'use strict';
// Helpers for a driver's answer { status, body }.

// HTTP 423 from an adapter: ADAPTER_READ_ONLY is on, so nothing was written to the board.
const READ_ONLY_STATUS = 423;
const READ_ONLY_MESSAGE = 'The adapter is read-only (ADAPTER_READ_ONLY is on), so nothing can be written';

const isOk = r => !!r && r.status === 200;

// The error text of a failed answer.
function errorOf(r, fallback = null) {
  if (isOk(r)) return null;
  return (r && r.body && r.body.error) || fallback || `adapter returned HTTP ${r ? r.status : '?'}`;
}

// The body of a 200 answer, or throw an Error carrying the adapter's message
// (err.status = its HTTP status, err.readOnly for a read-only adapter).
function bodyOf(r, fallback) {
  if (isOk(r)) return r.body;
  const e = new Error(r && r.status === READ_ONLY_STATUS ? READ_ONLY_MESSAGE : errorOf(r, fallback));
  e.status = r ? r.status : 502;
  e.readOnly = !!r && r.status === READ_ONLY_STATUS;
  throw e;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Run a write until the board accepts it: up to `tries` attempts, backing off 2s, 4s, ...
// A read-only adapter fails at once: retrying cannot help. Resolves to the 200 answer.
async function withRetry(fn, { tries = 3, backoffMs = 2000 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fn();
      bodyOf(r);   // throws unless 200
      return r;
    } catch (e) {
      if (e.readOnly) throw e;
      last = e;
    }
    if (i < tries - 1) await sleep(backoffMs * (i + 1));
  }
  throw last;
}

module.exports = { isOk, errorOf, bodyOf, withRetry, sleep, READ_ONLY_STATUS, READ_ONLY_MESSAGE };
