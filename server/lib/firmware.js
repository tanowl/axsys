'use strict';
// Board firmware versions for the Devices screen.
//
// The zkteco adapter reads each board's firmware version (FirmVer) once per run, shortly after
// the board connects, and lists it in its GET /devices. This copies it into devices.firmware
// every few minutes, so the screen shows it, and still shows the last known version while a
// board is offline or the adapter is down. firmware_read_at is when that version was first
// seen, so it moves only when the version changes (e.g. after a firmware update).

const EVERY_MS = 5 * 60 * 1000;

// Matches adapter boards to devices rows by name, else by IP (as the adapter's status events
// do) and saves any version that changed. Returns the number of rows changed.
async function refreshFirmware({ list, query, execute, log = console }) {
  const res = await list();
  if (!res || res.status !== 200 || !Array.isArray(res.body)) return 0;
  const devices = await query('SELECT id, name, ip, firmware FROM devices');
  let changed = 0;
  for (const b of res.body) {
    const fw = typeof b.firmware === 'string' ? b.firmware.trim().slice(0, 64) : '';
    if (!fw) continue;
    const d = devices.find(x => x.name === b.name) || devices.find(x => b.ip && x.ip === b.ip);
    if (!d || d.firmware === fw) continue;
    await execute('UPDATE devices SET firmware = ?, firmware_read_at = UTC_TIMESTAMP() WHERE id = ?', [fw, d.id]);
    log.log(`[Firmware] ${d.name}: ${d.firmware ? `${d.firmware} -> ` : ''}${fw}`);
    d.firmware = fw;
    changed++;
  }
  return changed;
}

let started = false;
function start() {
  if (started || process.env.NODE_ENV === 'test') return;
  started = true;
  const { query, execute } = require('../db');
  const { zktecoBoards } = require('./drivers');
  // Adapter not answering: try again next time, quietly (the offline alert covers outages).
  const tick = () => refreshFirmware({ list: () => zktecoBoards(), query, execute }).catch(() => {});
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, EVERY_MS).unref();
}

module.exports = { refreshFirmware, start };
