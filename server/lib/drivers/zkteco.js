'use strict';
// Driver for ZKTeco C3 boards, reached through the zkteco adapter's REST API.
//
// Every request to that adapter is built here, so the rest of the server never spells
// out an adapter path, the controllerSn / controllerIp pair or a timeout. Each method
// resolves to the adapter's answer { status, body } (see adapterClient), so callers can
// pass an adapter error straight through; lib/drivers/result.js has helpers for it.

// Reading a whole board can queue behind other work at the adapter, and a wipe deletes
// and re-checks every card: minutes on a busy board.
const READ_TIMEOUT_MS = 60 * 1000;
const WIPE_TIMEOUT_MS = 10 * 60 * 1000;
// A door open can be held at the adapter while its board reconnects (ZK_OPEN_WAIT_MS, default 20 s),
// so the call must outlast that hold or the server gives up first. Keep
//   ZK_OPEN_WAIT_MS (adapter) < this < the phone app's reply wait   (docs/UNLOCKR.md)
const UNLOCK_TIMEOUT_MS = Number(process.env.ZK_UNLOCK_CALL_TIMEOUT_MS) || 23 * 1000;

const defaultCall = (path, body, method, timeoutMs) => require('../../adapterClient').zkCall(path, body, method, timeoutMs);

// device: { name, ip } (a devices row). `call` is replaceable for tests.
function zktecoDriver(device, call = defaultCall) {
  // The adapter finds a board by its configured name, falling back to its IP.
  const target = { controllerSn: device.name || device.ip, controllerIp: device.ip || '' };
  const qs = extra => new URLSearchParams({ ...target, ...extra }).toString();
  const post = (path, body = {}, timeoutMs) => call(path, { ...target, ...body }, 'POST', timeoutMs);
  const get  = (path, extra = {}, timeoutMs) => call(`${path}?${qs(extra)}`, null, 'GET', timeoutMs);

  return {
    family: 'zkteco',
    device,

    // ── Doors ──
    // receivedAt (ms since epoch): when AXSYS got the request; the adapter's hold runs from then.
    unlock:          ({ doorNumber, seconds = 5, receivedAt, timeoutMs = UNLOCK_TIMEOUT_MS }) =>
      post('/unlock', { doorNumber, seconds, ...(receivedAt != null ? { receivedAt } : {}) }, timeoutMs),
    getDoorMode:     ({ doorNumber })              => get('/door-mode', { doorNumber }),
    // options: lib/doorOptions (everything set for the door; the adapter's baseline fills in the rest).
    setDoorOptions:  ({ doorNumber, options })     => post('/door-options', { doorNumber, options }),
    setBoardOptions: options                       => post('/board-options', { options }),

    // ── Cards (one user row per card, keyed by pin) ──
    // card: { pin, name, card, password, startTime, endTime, privilege, doors, timezones }
    writeCard:  card => post('/user', card),
    deleteCard: pin  => post('/user/delete', { pin: Number(pin) }),
    readCard:   pin  => get('/user', { pin }),
    readCards:  ({ timeoutMs = READ_TIMEOUT_MS } = {}) => get('/users', {}, timeoutMs),

    // ── Time zones (schedules stored on the board) ──
    writeTimezone: ({ timezoneId, days }) => post('/timezone', { timezoneId, days }),
    readTimezones: () => get('/timezones', {}, READ_TIMEOUT_MS),

    // ── The board itself ──
    readIdentity:  () => get('/identity', {}, 30000),          // { serial, model, firmware, doors, ip, mask, gateway }
    changeAddress: to => post('/address', to, 30000),          // { serial, ip, mask, gateway }: stored now, used after a restart
    moved:         ({ serial }) => post('/moved', { serial, ip: device.ip }),   // AXSYS has recorded it here: connect here

    // ── Whole board ──
    wipe: () => post('/clear', {}, WIPE_TIMEOUT_MS),
  };
}

// Every board the zkteco adapter runs: [{ name, ip, port, connected, firmware, lastSeen }].
const zktecoBoards = (call = defaultCall) => call('/devices', null, 'GET', 5000);

module.exports = { zktecoDriver, zktecoBoards, READ_TIMEOUT_MS, WIPE_TIMEOUT_MS, UNLOCK_TIMEOUT_MS };
