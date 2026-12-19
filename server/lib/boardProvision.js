'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Board provisioning — the AXSYS equivalent of ZKBio's "Replace Board".
//
// Re-provisions a C3-400 controller with the full dataset from the AXSYS DB so
// a replacement board ends up configured exactly like the board it replaces:
//
//   1. door options (per-door config: drivertime, sensor, keep-open, …)
//   2. timezone definitions (every non-24/7 schedule used by doors on the board)
//   3. users (every active card whose person holds a door on the board, with
//      its per-card pin and per-door userauthorize rows)
//
// Purely server-side; talks to the zkteco adapter over REST (zkCall), so the
// same code path drives `POST /api/devices/:id/replace` and the manual
// `sync_cards.js` re-push.
// ─────────────────────────────────────────────────────────────────────────────
const { zkCall } = require('../adapterClient');
const { isFullTimeSchedule } = require('../routes/settings');
const { validityWindow } = require('./zkTime');
const { typesWith, placeholders } = require('./boardTypes');
const DOOR_OPTION_TYPES = typesWith('doorOptions');

// Build the full per-door payload for one board from the doors table, including
// the AXSYS `authorize_door_id` (site-wide ZK door id) with door_number fallback
// and the persisted keep-open flag.
async function deviceDoors(deviceId) {
  return require('../db').query(`
    SELECT d.id, d.name, d.door_number, d.authorize_door_id, d.keep_open, d.keep_open_tz,
           dev.name AS device_name, dev.ip AS device_ip
    FROM doors d
    JOIN devices dev ON dev.id = d.device_id
    WHERE d.device_id = ? AND dev.type IN (${placeholders(DOOR_OPTION_TYPES)})
    ORDER BY d.door_number
  `, [deviceId, ...DOOR_OPTION_TYPES]);
}

// Push every door's option set to the board. Returns a summary. Uses the
// adapter's `/door-mode` per door (which sends the known-good full option
// baseline with KeepOpenTimeZone applied) — the same call the UI uses for
// Normally-Open, so a replace leaves door behaviour identical.
async function provisionDoorOptions(doors) {
  const results = [];
  for (const d of doors) {
    const res = await zkCall('/door-mode', {
      controllerSn: d.device_name || d.device_ip,
      controllerIp: d.device_ip,
      doorNumber:   d.door_number,
      open:         !!d.keep_open,
      // Board KeepOpenTimeZone: 1 = continuous 24/7, schedule id = intraday window
      tz: d.keep_open ? (d.keep_open_tz || 1) : 0,
    });
    results.push({
      door: d.name, doorNumber: d.door_number, keep_open: !!d.keep_open,
      keep_open_tz: d.keep_open_tz || null,
      ok: res.status === 200,
      error: res.status === 200 ? null : (res.body && res.body.error) || `HTTP ${res.status}`,
    });
  }
  return results;
}

// Timezone definitions the board must hold for the doors granted on it.
// Returns { timezoneId, days } pairs for every schedule referenced that is not
// 24/7 (24/7 is the board's built-in timezone 1 and needs no definition write).
// Covers both access paths: per-person access_rules and card-group grants, plus
// intraday keep-open windows (doors.keep_open_tz) which may reference a
// schedule no access rule uses.
async function deviceTimezones(deviceId) {
  const db = require('../db');
  const [rules, groups, intraday] = await Promise.all([
    db.query(`
      SELECT DISTINCT s.id AS schedule_id, s.days
      FROM access_rules ar
      JOIN doors d   ON d.id = ar.door_id AND d.device_id = ?
      JOIN schedules s ON s.id = ar.schedule_id
    `, [deviceId]),
    db.query(`
      SELECT DISTINCT s.id AS schedule_id, s.days
      FROM access_groups g
      JOIN access_group_doors gd ON gd.group_id = g.id
      JOIN doors d   ON d.id = gd.door_id AND d.device_id = ?
      JOIN schedules s ON s.id = g.schedule_id
    `, [deviceId]),
    db.query(`
      SELECT DISTINCT s.id AS schedule_id, s.days
      FROM doors d
      JOIN schedules s ON s.id = d.keep_open_tz
      WHERE d.device_id = ?
    `, [deviceId]),
  ]);
  const seen = new Map();
  for (const r of [...rules, ...groups, ...intraday]) {
    if (!isFullTimeSchedule(r.days)) seen.set(r.schedule_id, { timezoneId: r.schedule_id, days: r.days });
  }
  return [...seen.values()];
}

// Users (cards) that must live on this board: every active token of a person
// who holds at least one door on the device (via access_rules or card groups).
// Each card carries its per-card pin and the doors (door_number + timezone) it
// should open on this controller.
async function desiredBoardUsers(deviceId) {
  const db = require('../db');
  const device = (await db.query('SELECT name, ip FROM devices WHERE id = ?', [deviceId]))[0];
  if (!device) throw new Error(`device ${deviceId} not found`);

  // Door grants. Access is per CARD (the card's own groups). Person-level access rules, if any,
  // apply to all of that person's cards. A card never inherits another card's groups.
  // Every group that grants a door is kept as a candidate; if a card holds the same door through two
  // groups, the always-on (24/7) one wins, so adding Administrator never narrows access.
  const cand = new Map();   // owner -> Map(door_id -> [grant, ...])
  const add = (owner, g) => {
    if (!cand.has(owner)) cand.set(owner, new Map());
    const m = cand.get(owner);
    if (!m.has(g.door_id)) m.set(g.door_id, []);
    m.get(g.door_id).push(g);
  };
  const rules = await db.query(`
    SELECT ar.person_id, ar.door_id, ar.schedule_id AS scheduleId,
           d.door_number AS doorId, d.authorize_door_id
    FROM access_rules ar
    JOIN doors d ON d.id = ar.door_id
    WHERE d.device_id = ?
    ORDER BY ar.id
  `, [deviceId]);
  for (const r of rules) add(`p:${r.person_id}`, r);
  const groups = await db.query(`
    SELECT cg.token_id, gd.door_id, g.schedule_id AS scheduleId,
           d.door_number AS doorId, d.authorize_door_id
    FROM card_groups cg
    JOIN tokens t           ON t.id = cg.token_id AND t.status = 'active'
    JOIN access_groups g    ON g.id = cg.group_id
    JOIN access_group_doors gd ON gd.group_id = g.id
    JOIN doors d            ON d.id = gd.door_id
    WHERE d.device_id = ?
  `, [deviceId]);
  for (const g of groups) add(`t:${g.token_id}`, g);
  const primary = await db.query(`
    SELECT t.id AS token_id, gd.door_id, g.schedule_id AS scheduleId,
           d.door_number AS doorId, d.authorize_door_id
    FROM tokens t
    JOIN access_groups g    ON g.id = t.group_id
    JOIN access_group_doors gd ON gd.group_id = g.id
    JOIN doors d            ON d.id = gd.door_id
    WHERE t.status = 'active' AND d.device_id = ?
  `, [deviceId]);
  for (const g of primary) add(`t:${g.token_id}`, g);

  const cards = await db.query(`
    SELECT id AS tokenId, person_id AS personId, number, status, pin,
           issued_date, expiry_date, type, pin_password, schedule_override_id
    FROM tokens WHERE status = 'active' AND number IS NOT NULL AND number <> ''
  `);

  // Schedules used by any candidate or any card override.
  const schedIds = new Set(cards.map(c => c.schedule_override_id).filter(Boolean));
  for (const m of cand.values()) for (const list of m.values()) for (const g of list) if (g.scheduleId) schedIds.add(g.scheduleId);
  const scheds = schedIds.size
    ? await db.query(`SELECT id, days FROM schedules WHERE id IN (${[...schedIds].map(() => '?').join(',')})`, [...schedIds])
    : [];
  const sched = new Map(scheds.map(s => [s.id, { id: s.id, days: s.days, full: isFullTimeSchedule(s.days) }]));
  const isFull = id => !id || !sched.has(id) || sched.get(id).full;

  const results = [];
  for (const card of cards) {
    const perDoor = new Map();
    for (const owner of [`p:${card.personId}`, `t:${card.tokenId}`]) {
      for (const [doorKey, list] of (cand.get(owner) || new Map())) {
        if (!perDoor.has(doorKey)) perDoor.set(doorKey, []);
        perDoor.get(doorKey).push(...list);
      }
    }
    if (perDoor.size === 0) continue; // this card has no doors on this board

    // Programmed validity window: expired cards are skipped, otherwise the
    // board enforces issued/expiry dates itself.
    const window = validityWindow(card);
    if (window.expired) continue;
    const password = card.type === 'pin' && card.number
      ? String(card.number).slice(0, 8)
      : (card.pin_password ? String(card.pin_password).slice(0, 8) : '');

    // Per-card pin. A new card may not have one yet: allocate it the same way
    // adding the card does (never the token id, or the card lands on the board twice).
    const pin = card.pin != null ? Number(card.pin) : await require('./tokenPin').tokenPin(card.tokenId);
    const usedDefs = new Map();
    const doors = [];
    for (const list of perDoor.values()) {
      // A card's own schedule override replaces the hours of its hours-limited doors (24/7 doors stay 24/7).
      const eff = list.map(g => ({ g, sid: (card.schedule_override_id && !isFull(g.scheduleId)) ? card.schedule_override_id : g.scheduleId }));
      const pick = eff.find(e => isFull(e.sid)) || eff[0];
      if (!pick.g.doorId) continue;
      const full = isFull(pick.sid);
      if (!full) usedDefs.set(pick.sid, { timezoneId: pick.sid, days: sched.get(pick.sid).days });
      doors.push({
        doorId: pick.g.doorId,
        // The board's AuthorizeDoorId is a bit mask of its relays: door 1 = 1, 2 = 2, 3 = 4, 4 = 8.
        authorizeDoorId: pick.g.authorize_door_id != null ? pick.g.authorize_door_id : (1 << (Number(pick.g.doorId) - 1)),
        timezoneId: full ? 1 : pick.sid,
      });
    }
    results.push({
      tokenId: card.tokenId, personId: card.personId, card: card.number, pin,
      password, startTime: 0 /* the issued date is a record only: no start limit is programmed */, endTime: window.endTime, doors,
      timezones: [...usedDefs.values()],
    });
  }
  return results;
}

async function provisionUsers(deviceId, onProgress = () => {}) {
  const device = (await require('../db').query('SELECT name, ip FROM devices WHERE id = ?', [deviceId]))[0];
  if (!device) throw new Error(`device ${deviceId} not found`);
  const results = [];
  const wanted = await desiredBoardUsers(deviceId);
  onProgress({ stage: 'cards', done: 0, total: wanted.length });
  for (const u of wanted) {
    const res = await zkCall('/user', {
      controllerSn: device.name,
      controllerIp: device.ip,
      pin: u.pin,
      name: `Token ${u.tokenId}`,
      card: u.card,
      password: u.password,
      startTime: u.startTime,
      endTime: u.endTime,
      privilege: 0,
      doors: u.doors,
      timezones: u.timezones,
    });
    results.push({
      card: u.card, pin: u.pin, person_id: u.personId,
      ok: res.status === 200,
      error: res.status === 200 ? null : (res.body && res.body.error) || `HTTP ${res.status}`,
    });
    onProgress({ stage: 'cards', done: results.length, total: wanted.length });
  }
  return results;
}

// Compare the board's card table with the cards just pushed. Returns
// { ok, boardCards, checked, missing: [{ card, pin }], wrong: [{ card, pin, boardCard }], error }.
async function verifyUsers(device, pushed) {
  const { callAdapter, ZK_ADAPTER_HOST, ZK_ADAPTER_PORT } = require('../adapterClient');
  const out = { ok: false, boardCards: null, checked: 0, missing: [], wrong: [], error: null };
  try {
    const q = `controllerSn=${encodeURIComponent(device.name)}&controllerIp=${encodeURIComponent(device.ip || '')}`;
    const r = await callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, `/users?${q}`, null, 'GET', 60000);
    if (r.status !== 200) throw new Error((r.body && r.body.error) || `adapter returned HTTP ${r.status}`);
    if (r.body.complete === false) throw new Error('the board returned only part of its card table');
    const onBoard = new Map((r.body.users || []).map(u => [String(u.pin), u]));
    out.boardCards = onBoard.size;
    for (const u of (pushed || []).filter(x => x.ok)) {
      out.checked++;
      const b = onBoard.get(String(Number(u.pin)));
      if (!b) out.missing.push({ card: u.card, pin: u.pin });
      else if (String(b.cardNumber) !== String(Number(u.card))) out.wrong.push({ card: u.card, pin: u.pin, boardCard: b.cardNumber });
    }
    out.ok = !out.missing.length && !out.wrong.length;
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

// Full replace-board provisioning. Returns a per-step report so the operator
// can see exactly what succeeded / failed and retry only the failed piece.
//   clear: wipe the board's user table first (like ZKBio's clear-on-add)
//   onProgress({ stage, done?, total? }): called as each stage starts / each card is written
async function provisionDevice(deviceId, { clear = false, onProgress = () => {} } = {}) {
  const db = require('../db');
  const device = (await db.query('SELECT name, ip, type FROM devices WHERE id = ?', [deviceId]))[0];
  if (!device) throw new Error(`device ${deviceId} not found`);

  const report = { device: device.name, ip: device.ip, steps: {} };

  if (clear) {
    onProgress({ stage: 'wipe' });
    // A wipe deletes and re-checks every card and door rule: minutes on a busy board, not seconds.
    const res = await zkCall('/clear', { controllerSn: device.name, controllerIp: device.ip }, 'POST', 10 * 60 * 1000);
    report.steps.clear = {
      ok: res.status === 200,
      cleared: (res.body && res.body.cleared != null) ? res.body.cleared : null,
      error: res.status === 200 ? null : (res.body && res.body.error) || `HTTP ${res.status}`,
    };
  }

  // 1) Door options (incl. keep-open state)
  onProgress({ stage: 'doors' });
  const doors = await deviceDoors(deviceId);
  report.steps.doorOptions = await provisionDoorOptions(doors);
  report.doors = doors.length;

  // 2) Timezone definitions
  onProgress({ stage: 'schedules' });
  const tzRows = await deviceTimezones(deviceId);
  report.steps.timezones = [];
  for (const t of tzRows) {
    const res = await zkCall('/timezone', {
      controllerSn: device.name, controllerIp: device.ip,
      timezoneId: t.timezoneId, days: t.days,
    });
    report.steps.timezones.push({
      timezoneId: t.timezoneId,
      ok: res.status === 200,
      error: res.status === 200 ? null : (res.body && res.body.error) || `HTTP ${res.status}`,
    });
  }

  // 3) Users (cards + pins + access)
  report.steps.users = await provisionUsers(deviceId, onProgress);

  // 4) Read the cards back. A board ACKs a write even when it lands in the wrong columns (a
  //    board whose table layout differs from what the adapter expects), so "pushed" alone
  //    proves nothing: every card pushed must now be on the board under its pin.
  onProgress({ stage: 'verify' });
  report.steps.verify = await verifyUsers(device, report.steps.users);

  // Rollup
  const count = arr => Array.isArray(arr) ? arr.filter(x => x && x.ok !== false).length : 0;
  const total = arr => Array.isArray(arr) ? arr.length : 0;
  report.ok = true;
  if (report.steps.clear && report.steps.clear.ok === false) report.ok = false;
  if (count(report.steps.doorOptions) < total(report.steps.doorOptions)) report.ok = false;
  if (count(report.steps.timezones) < total(report.steps.timezones)) report.ok = false;
  if (count(report.steps.users) < total(report.steps.users)) report.ok = false;
  if (!report.steps.verify.ok) report.ok = false;
  report.summary = {
    doors: report.doors,
    doorOptionsOk: count(report.steps.doorOptions),
    timezonesOk: count(report.steps.timezones),
    usersOk: count(report.steps.users),
  };
  return report;
}

module.exports = { provisionDevice, verifyUsers, deviceDoors, deviceTimezones, provisionUsers, desiredBoardUsers, provisionDoorOptions };
