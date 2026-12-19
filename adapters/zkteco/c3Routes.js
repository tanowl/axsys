'use strict';
// The ZKTeco C3 adapter's HTTP endpoints (served by controlServer.js). Each entry
// maps one request onto a C3Controller method; board lookup, 404 / 503 / 423 and
// error handling are done by the control server. The AXSYS side of these calls
// is server/lib/drivers/zkteco.js.
//
// Read-only mode (ADAPTER_READ_ONLY, on by default) blocks every `write` entry: no
// cards, door settings, schedules or board options, no clear. Door open, reads,
// stored-log pulls and the clock sync on connect still work.

const { C3Controller } = require('./c3');

const ok = done => [done ? 200 : 400, { ok: done }];

// syncHistory(board, mode, attempts): the stored-log pull, from index.js.
function c3Routes({ syncHistory }) {
  return {
    // ── Doors ──
    'POST /unlock': { board: true, connected: true, run: async (c, p) => {
      const done = await c.openDoor(Number(p.doorNumber) || 1, Number(p.seconds) || 5);
      console.log(`[Control] Unlock ${c.name} door ${p.doorNumber} → ${done ? 'ok' : 'rejected'}`);
      return ok(done);
    } },

    // tz: board KeepOpenTimeZone id - 1 (default) = continuous 24/7 open,
    // N >= 2 = intraday window for time zone N (normal access outside it), with open=false → secure.
    'POST /door-mode': { board: true, connected: true, write: true, run: async (c, p) => {
      const tz = p.tz == null ? 1 : Number(p.tz);
      const done = await c.setKeepOpen(Number(p.doorNumber) || 1, !!p.open, tz);
      console.log(`[Control] Door ${p.doorNumber} ${p.open ? `keep-open tz ${tz}` : 'secure'} → ${c.name} → ${done ? 'ok' : 'rejected'}`);
      return ok(done);
    } },

    // Live keep-open state; keep_open is null when the board did not answer (the API falls back to the DB).
    'GET /door-mode': { board: true, connected: true, run: async (c, p) => {
      const tz = await c.getKeepOpen(Number(p.doorNumber) || 1);
      console.log(`[Control] Door ${p.doorNumber} keep-open → ${c.name} → ${tz === null ? 'unknown/no answer' : tz}`);
      return [200, { keep_open: tz === null ? null : tz > 0, tz }];
    } },

    // Door SET OPTIONS keys (Door1VerifyType, Door1InTimeAPB, Door1FirstCardOpenDoor, ...), merged onto
    // the known-good baseline so unrelated fields are not reset (c3.js buildDoorOptions).
    'POST /door-options': { board: true, connected: true, write: true, run: async (c, p) => {
      return ok(await c.setDoorOptions(C3Controller.buildDoorOptions(Number(p.doorNumber) || 1, p.options || {})));
    } },

    // Board-wide keys (AntiPassback, InterLock, ...), sent as is so they cannot reset a door's options.
    'POST /board-options': { board: true, connected: true, write: true, run: async (c, p) => {
      return ok(await c.setDoorOptions(p.options || {}));
    } },

    // ── Cards ──
    // Push one card to the whitelist (+ optional time zone definitions).
    'POST /user': { board: true, connected: true, write: true, run: async (c, p) => {
      const done = await c.setUser({
        pin: Number(p.pin), cardNumber: p.card, name: p.name || 'User', group: Number(p.privilege) || 0,
        password: p.password || '',
        startTime: Number(p.startTime) || 0, endTime: Number(p.endTime) || 0,
        doors: Array.isArray(p.doors) ? p.doors : [],
        timezones: Array.isArray(p.timezones) ? p.timezones : [],
      });
      console.log(`[Control] User ${p.pin} → ${c.name} → ${done ? 'ok' : 'rejected'}`);
      return ok(done);
    } },

    'POST /user/delete': { board: true, connected: true, write: true, run: async (c, p) => {
      const done = await c.deleteUser(Number(p.pin));
      console.log(`[Control] Delete user ${p.pin} → ${c.name} → ${done ? 'ok' : 'rejected'}`);
      return ok(done);
    } },

    // Read one user row back (read-only). Does not wait for a connection: the read queues on the session.
    'GET /user': { board: true, run: async (c, p) => {
      const user = await c.readUser(Number(p.pin));
      return [200, { found: !!user, user }];
    } },

    // Every card and door rule stored on the board (read-only).
    'GET /users': { board: true, connected: true, run: async c => {
      const u = await c.readAllUsers();
      const a = await c.readAllAuthorize();
      return [200, { controller: c.name, complete: u.complete && a.complete, users: u.users, rules: a.rules }];
    } },

    // ── Time zones ──
    // true only on a clean board ACK: variant-A boards often echo or stay silent on the ASCII
    // time zone write, and that must show as a failure so the replace report is honest.
    'POST /timezone': { board: true, connected: true, write: true, run: async (c, p) => {
      const done = await c.syncTimezone(Number(p.timezoneId), p.days || {});
      console.log(`[Control] Timezone ${p.timezoneId} → ${c.name} → ${done ? 'ok' : 'rejected'}`);
      return ok(done);
    } },

    'GET /timezones': { board: true, connected: true, run: async c => {
      const t = await c.readAllTimezones();
      return [200, { controller: c.name, complete: t.complete, timezones: t.timezones }];
    } },

    // ── Whole board ──
    // Wipe the user table (event records are kept).
    'POST /clear': { board: true, connected: true, write: true, run: async c => {
      const result = await c.clearData();
      console.log(`[Control] Clear ${c.name} → ${result.cleared} user(s) deleted`);
      return [200, result];
    } },

    // ── Stored event log ──
    // GET /history?controllerIp|controllerSn=…[&since=YYYY-MM-DD][&summary=1]. READ-ONLY: pulls the board's
    // own transaction log (what ZKBio downloads nightly) without touching its read marker or any setting.
    // Variant B is verified; variant A (single-connection boards) needs ZKBio stopped.
    'GET /history': { board: true, connected: true, run: async (c, q) => {
      try {
        const started = Date.now();
        const { records, skipped, total } = await c.pullHistory({ timeoutMs: 30000 });
        const since = q.since ? `${q.since} 00:00:00` : null;
        const rows = since ? records.filter(r => r.ts >= since) : [];
        console.log(`[History] ${c.name}: ${records.length} records (${total} bytes, ${skipped} skipped) in ${Date.now() - started} ms`);
        return [200, {
          controller: c.name,
          count: records.length,
          skipped,
          first: records[0]?.ts || null,
          last: records[records.length - 1]?.ts || null,
          since: q.since || null,
          rows: q.summary === '1' ? undefined : rows,
        }];
      } catch (err) {
        console.error(`[History] ${c.name} failed: ${err.message}`);
        throw err;
      }
    } },

    // Run a pull now, in the background. mode: 'new' (default) | 'backfill'.
    'POST /history/sync': { board: true, run: async (c, p) => {
      const mode = p.mode === 'backfill' ? 'backfill' : 'new';
      syncHistory(c, mode, 1).catch(() => {});
      return [202, { started: mode, controller: c.name }];
    } },
  };
}

module.exports = { c3Routes };
