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
    unlock:          ({ doorNumber, seconds = 5 }) => post('/unlock', { doorNumber, seconds }),
    // open=false → secure; open=true with tz 1 → held open 24/7, tz N → held open in time zone N.
    setDoorMode:     ({ doorNumber, open, tz })    => post('/door-mode', { doorNumber, open: !!open, tz }),
    getDoorMode:     ({ doorNumber })              => get('/door-mode', { doorNumber }),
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

    // ── Whole board ──
    wipe: () => post('/clear', {}, WIPE_TIMEOUT_MS),
  };
}

module.exports = { zktecoDriver, READ_TIMEOUT_MS, WIPE_TIMEOUT_MS };
