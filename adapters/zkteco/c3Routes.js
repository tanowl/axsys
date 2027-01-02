'use strict';
// The ZKTeco C3 adapter's HTTP endpoints (served by controlServer.js). Each entry
// maps one request onto a C3Controller method; board lookup, 404 / 503 / 423 and
// error handling are done by the control server. The AXSYS side of these calls
// is server/lib/drivers/zkteco.js.
//
// Read-only mode (ADAPTER_READ_ONLY, on by default) blocks every `write` entry: no
// cards, door settings, schedules or board options, no clear, no clock set (here, daily or on
// connect). Door open, reads, stored-log pulls and the CMPT exchange on connect still work.

const { C3Controller, KNOWN_PARAMS, DOOR_PARAMS } = require('./c3');
const { waitConnected } = require('./controlServer');
const { readIdentity, changeAddress } = require('./boardAddress');

const ok = done => [done ? 200 : 400, { ok: done }];

// syncHistory(board, mode, attempts): the stored-log pull, from index.js. boards(): every controller.
// moveBoard(serial, ip): start using a board's new address, from index.js.
function c3Routes({ syncHistory, boards = () => [], moveBoard = async () => ({ followed: false }) }) {
  return {
    // ── Board address (Board setup page; boardAddress.js) ──
    'GET /identity': { board: true, connected: true, run: async c => [200, await readIdentity(c)] },
    // Store a new address on a connected board { serial, ip, mask, gateway }; used after its restart.
    'POST /address': { board: true, connected: true, write: true, errorStatus: 502, run: async (c, p) =>
      [200, await changeAddress(c, { serial: p.serial, ip: p.ip, mask: p.mask, gateway: p.gateway })] },
    // AXSYS has recorded this board at a new address: connect to it there. { serial, ip }
    'POST /moved': { run: async (_c, p) => [200, await moveBoard(String(p.serial || ''), String(p.ip || ''))] },

    // ── Board clock ──
    // Set one board's clock (controllerIp / controllerSn) or, with neither, every board one at a
    // time. Answers { results: [{ board, ok, before, after, error? }] }, drift in seconds
    // (board minus site time). A board that is not connected is reported, not waited for.
    'POST /clock': { write: true, errorStatus: 502, run: async (c, p) => {
      const named = p.controllerSn || p.controllerIp;
      let list = [...boards()];
      if (named) {
        list = list.filter(b => b.name === named || b.ip === named || b.serial === named);
        if (!list.length) return [404, { error: `Controller ${named} not configured` }];
      }
      const results = [];
      for (const b of list) {
        results.push(b.connected ? await b.setClock({ reason: 'manual' }) : { board: b.name, ok: false, before: null, after: null, error: 'not connected' });
      }
      return [results.every(r => r.ok) ? 200 : 207, { results }];
    } },

    // ── Doors ──
    // Held while the board is reconnecting, up to ZK_OPEN_WAIT_MS from p.receivedAt (controlServer.js);
    // never sent after that. A session that drops between the wait and the send (nothing written
    // yet) waits for the next one, within the same deadline. At the deadline an open that has not
    // gone out (still waiting for the board, or queued behind another command) is dropped and
    // answered 503 at once; one already written waits for its ACK as usual.
    'POST /unlock': { board: true, hold: true, run: async (c, p, ctx = {}) => {
      const door = Number(p.doorNumber) || 1;
      const deadline = ctx.deadline ?? null;
      let sent = false, abandoned = false;
      const opts = {
        deadline,
        cancelled: () => abandoned || !!(ctx.cancelled && ctx.cancelled()),
        onSend: () => { sent = true; },
      };
      const started = Date.now();
      const expired = () => { const e = new Error(`${c.name}: board reconnecting - open dropped, its wait ran out`); e.code = 'EXPIRED'; return e; };
      const send = async () => {
        for (;;) {
          try {
            return await c.openDoor(door, Number(p.seconds) || 5, opts);
          } catch (err) {
            if (err.code !== 'ENOTCONN' || deadline == null || abandoned) throw err;
            // A socket can be gone a moment before `connected` drops: never spin, look again shortly.
            await new Promise(r => setTimeout(r, 200));
            const left = deadline - Date.now();
            if (left > 0 && (await waitConnected(c, left))) continue;     // the next session is up: send there
            throw expired();
          }
        }
      };
      let timer = null;
      const expiry = deadline == null ? null : new Promise((_, reject) => {
        timer = setTimeout(() => { if (!sent) { abandoned = true; reject(expired()); } }, Math.max(0, deadline - Date.now()) + 20);
      });
      try {
        const done = await (expiry ? Promise.race([send(), expiry]) : send());
        const waited = Date.now() - started;
        console.log(`[Control] Unlock ${c.name} door ${p.doorNumber} → ${done ? 'ok' : 'rejected'}${waited > 1000 ? ` (held ${(waited / 1000).toFixed(1)} s for the board)` : ''}`);
        return ok(done);
      } catch (err) {
        if (err.code === 'EXPIRED') console.warn(`[Control] Unlock ${c.name} door ${p.doorNumber} dropped, not sent: board not back within the wait (held ${((Date.now() - started) / 1000).toFixed(1)} s)`);
        throw err;
      } finally {
        clearTimeout(timer);
      }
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

    // ── Device parameters (read-only) ──
    // GET /params?controllerIp|controllerSn=…[&names=A,B,C][&doors=1]. Reads the board's device
    // parameters (PullSDK GetDeviceParam), by default every name ZKBio reads when it adds a board;
    // doors=1 adds the per-door parameters for each of the board's locks. Changes nothing.
    'GET /params': { board: true, connected: true, run: async (c, q) => {
      let names = q.names ? String(q.names).split(',').map(x => x.trim()).filter(Boolean) : KNOWN_PARAMS.slice();
      if (q.doors === '1') {
        const locks = Number((await c.readParams(['LockCount']))['LockCount']) || 4;
        for (let d = 1; d <= Math.min(locks, 4); d++) names.push(...DOOR_PARAMS.map(n => `Door${d}${n}`));
      }
      const params = await c.readParams(names);
      const missing = names.filter(n => !(n in params));
      console.log(`[Control] Params ${c.name}: ${Object.keys(params).length} of ${names.length} read`);
      return [200, { controller: c.name, variant: c.variant, firmware: params.FirmVer || c.firmware || null, params, missing }];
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
