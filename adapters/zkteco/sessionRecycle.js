'use strict';
// Planned session recycle for variant B boards (make-before-break).
//
// ⚠ Leave this off: it does not help on the production B boards. Tested in production (2026-12-23): the
// hourly drop is the BOARD resetting its communications on its own (a "Device Start" record, event
// 206, each time; ~every 60 min timed from its previous reset), not a session age limit. Doors 1-4
// was recycled 13 times (0.9 s overlap, no failures) and still dropped 15 times. What shortens the
// gap instead: the fast reconnect (reconnectPolicy.js) and holding phone opens until the board is
// back (ZK_OPEN_WAIT_MS, controlServer.js). Kept in case other firmware does have a session limit.
//
// Variant B boards end every session about 60 minutes after connect (sometimes after 20-32 min),
// and a phone open that arrives before the adapter has reconnected fails. Measured on bgweb
// (2026-12-23): B boards accept a second TCP connection alongside a live one, and after a
// client-initiated close they accept a new one at once. So before the board's limit, the adapter
// logs in a second session, swaps it in, and only then closes the old one: no time unconnected.
//
// Off unless the board is listed:
//   ZK_RECYCLE_BOARDS     comma-separated board names or IPs ("all" = every B board); empty = off
//   ZK_RECYCLE_AFTER_MS   session age that triggers a recycle (default 50 min)
//   ZK_RECYCLE_QUIET_MS   no recycle within this long after a door open (default 5 s)
//   ZK_RECYCLE_RETRY_MS   after a failed recycle, try again this much later (default 2 min)
// Variant A boards are never recycled (one session per board; a newcomer displaces the incumbent).
// Back out: empty ZK_RECYCLE_BOARDS and restart the adapter.

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };

function recycleConfig(env = process.env) {
  const boards = String(env.ZK_RECYCLE_BOARDS || '').split(',').map(x => x.trim()).filter(Boolean);
  return {
    boards,
    afterMs: int(env.ZK_RECYCLE_AFTER_MS, 50 * 60000),
    quietMs: int(env.ZK_RECYCLE_QUIET_MS, 5000),
    retryMs: int(env.ZK_RECYCLE_RETRY_MS, 120000),
    busyRetryMs: 5000,
    // Listed by name or IP (or "all")? Variant is checked separately, once the board has connected.
    listed(cfg) { return boards.some(b => b.toLowerCase() === 'all' || b === cfg.name || b === cfg.ip); },
  };
}

// Why the session should not be recycled right now (null = go ahead).
function busyReason(controller, { historyBusy = false, quietMs = 5000, now = Date.now() } = {}) {
  if (historyBusy) return 'history sync running';
  if (!controller.isIdle()) return 'command in flight';
  if (controller._lastOpenAt && now - controller._lastOpenAt < quietMs) return 'door opened moments ago';
  return null;
}

// Log in a second session to the same board, then swap it in and close the old one.
// The old session keeps serving (polls, opens) while the new one logs in. The swap itself runs in
// the live controller's exclusive section, so nothing is in flight on either session: commands
// that arrive meanwhile (a phone open) wait a moment and then go out on the new session.
// Only one session is polled at a time: the new session's verification poll runs while the old
// one is held, and its records are handled by the live controller (same de-dup state).
// On any failure the old session is kept and the error is thrown; the caller retries later.
//   create(cfg)    builds a C3Controller (injected by tests)
//   proceed()      false = abandon before the swap (e.g. the board was removed meanwhile)
async function recycleSession(live, { create, proceed = () => true } = {}) {
  const fresh = create({ name: live.name, ip: live.ip, port: live.port, serial: live.serial, password: live.password });
  fresh.on('error', () => {});                 // before the swap its socket errors are just a failed recycle
  if (live._schema && live._schemaKey) { fresh._schema = live._schema; fresh._schemaKey = live._schemaKey; }
  const started = Date.now();
  const abandon = err => { try { fresh.disconnect(); } catch (_) {} throw err; };
  try {
    await fresh.connect();                     // TCP + handshake
    if (fresh.variant !== 'B') throw new Error(`new session is variant ${fresh.variant}, not B`);
    await fresh.syncTime();                    // CMPT, as at every session start
  } catch (err) { abandon(err); }

  let carried = null, closeOld = null;
  try {
    await live._runExclusive(async () => {
      if (!proceed()) throw new Error('recycle abandoned');
      if (!fresh.connected) throw new Error('new session closed before the swap');
      const poll = await fresh._poll0B();      // proves the new session answers
      if (!poll || !poll.length) throw new Error('new session did not answer its first poll');
      if (!fresh.connected) throw new Error('new session closed during its first poll');
      closeOld = live._adoptSession(fresh);
      carried = poll;
    });
  } catch (err) { abandon(err); }
  closeOld();                                  // goodbye on the old session, then close it
  try { live._parseRtRecords(carried); } catch (_) {}
  return { overlapMs: Date.now() - started };
}

module.exports = { recycleConfig, busyReason, recycleSession };
