'use strict';
// Read-only board sync status. For each online ZKTeco controller, read its user table and door rules
// through the adapter and compare with what AXSYS says it should hold (lib/boardDrift). The result is
// stored in device_sync and shown on Devices & Doors. This NEVER writes to a board.
// Runs every SYNC_CHECK_MINUTES (default 30) and shortly after a controller comes online.
const { query, execute } = require('../db');
const { callAdapter, ZK_ADAPTER_HOST, ZK_ADAPTER_PORT } = require('../adapterClient');
// Reading a whole board can queue behind other work at the adapter, so reads get a long timeout.
const zkRead = path => callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, path, null, 'GET', 60000);
const { diffBoard } = require('./boardDrift');

const ZK = ['C3-400', 'C3-200', 'C3-100'];
const MAX_DETAIL = 300;
const running = new Set();
const timers = new Map();

async function checkDevice(dev) {
  if (running.has(dev.id)) return null;
  running.add(dev.id);
  const rec = { device_id: dev.id, ok: 0, error: null, read_complete: 1, board_cards: 0, axsys_cards: 0, n_missing: 0, n_extra: 0, n_mismatched: 0, n_idle: 0, details: null };
  try {
    const r = await zkRead(`/users?controllerSn=${encodeURIComponent(dev.name)}&controllerIp=${encodeURIComponent(dev.ip || '')}`);
    if (r.status !== 200) throw new Error((r.body && r.body.error) || `adapter returned HTTP ${r.status}`);
    const { desiredBoardUsers } = require('./boardProvision');
    const desired = await desiredBoardUsers(dev.id);
    const users = r.body.users || [];
    rec.read_complete = r.body.complete === false ? 0 : 1;
    rec.board_cards = users.length; rec.axsys_cards = desired.length;
    if (!rec.read_complete) {
      rec.error = 'The board read was incomplete, so no comparison was made';
    } else {
      const doorRows = await query('SELECT door_number, name FROM doors WHERE device_id = ?', [dev.id]);
      const ignoreDoors = doorRows.filter(x => /spare/i.test(x.name || '')).map(x => Number(x.door_number));
      try { await require('./syncApply').learnMap(dev, r.body, desired); } catch (e) { console.error('[Sync] schedule learning failed:', e.message); }
      const tzMap = await require('./syncApply').loadTzMap(dev.id);
      const d = diffBoard(desired, users, r.body.rules || [], { tzMode: 'class', bitmask: true, endDateOnly: true, ignoreDoors, tzMap });
      rec.ok = 1; rec.n_missing = d.missing.length; rec.n_extra = d.extra.length; rec.n_mismatched = d.mismatched.length; rec.n_idle = d.idle + d.inert + d.orphanRules;
      rec.details = JSON.stringify({ inert: d.inert, orphanRules: d.orphanRules, orphanPins: d.orphanPins, missing: d.missing.slice(0, MAX_DETAIL), extra: d.extra.slice(0, MAX_DETAIL), mismatched: d.mismatched.slice(0, MAX_DETAIL) });
    }
  } catch (e) {
    rec.error = String(e.message || e).slice(0, 250);
  } finally {
    running.delete(dev.id);
  }
  await execute(
    `INSERT INTO device_sync (device_id, checked_at, ok, error, read_complete, board_cards, axsys_cards, n_missing, n_extra, n_mismatched, n_idle, details)
     VALUES (?, UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE checked_at=VALUES(checked_at), ok=VALUES(ok), error=VALUES(error), read_complete=VALUES(read_complete),
       board_cards=VALUES(board_cards), axsys_cards=VALUES(axsys_cards), n_missing=VALUES(n_missing), n_extra=VALUES(n_extra),
       n_mismatched=VALUES(n_mismatched), n_idle=VALUES(n_idle), details=VALUES(details)`,
    [rec.device_id, rec.ok, rec.error, rec.read_complete, rec.board_cards, rec.axsys_cards, rec.n_missing, rec.n_extra, rec.n_mismatched, rec.n_idle, rec.details]);
  return rec;
}

async function checkAll() {
  const devs = await query("SELECT id, name, ip, type FROM devices WHERE status = 'online'");
  for (const d of devs) if (ZK.includes(String(d.type).toUpperCase())) {
    try { const rec = await checkDevice(d); await require('./syncApply').autoApplyIfEnabled(d, rec); }
    catch (e) { console.error('[Sync] check failed:', e.message); }
  }
}

// A controller just came online: look at it again in a short while (debounced).
function checkSoon(name) {
  if (!name) return;
  clearTimeout(timers.get(name));
  timers.set(name, setTimeout(async () => {
    timers.delete(name);
    try {
      const r = await query("SELECT id, name, ip, type FROM devices WHERE name = ? AND status = 'online'", [name]);
      if (r.length && ZK.includes(String(r[0].type).toUpperCase())) { const rec = await checkDevice(r[0]); await require('./syncApply').autoApplyIfEnabled(r[0], rec); }
    } catch (e) { console.error('[Sync] check failed:', e.message); }
  }, 45000));
}

let started = false;
function start() {
  if (started || process.env.NODE_ENV === 'test') return;
  started = true;
  const mins = Math.max(5, Number(process.env.SYNC_CHECK_MINUTES) || 30);
  setTimeout(() => checkAll().catch(() => {}), 90000);
  setInterval(() => checkAll().catch(() => {}), mins * 60000).unref();
  console.log(`[Sync] board comparison (read-only) every ${mins} min and after a board comes online`);
}

module.exports = { checkDevice, checkAll, checkSoon, start };
