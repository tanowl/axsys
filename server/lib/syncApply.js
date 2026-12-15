'use strict';
// Stage 2 of board sync: make a board match AXSYS. AXSYS is the master.
//
// Safety rules (all of them are enforced here, in code):
//   - Nothing is written unless the board's own list was read completely.
//   - 24/7 access is always written. Hours-limited access is written only for a door whose AXSYS schedule has been set up
//     against the board's own schedule number (Devices & Doors); otherwise the card is SKIPPED and listed, because AXSYS
//     schedule ids are not the board's numbers (writing them would apply the wrong hours).
//   - Only records the comparison already flagged are touched. Idle/inert records and orphan rules are left alone.
//   - A card number is never written while another pin on the board still holds it.
//   - Changes are made in small batches; every card is read back, and the whole board is compared again at the end.
//   - Automatic runs stop and wait for approval when there are more than SYNC_MAX_CHANGES changes (default 25).
//   - The adapter's ADAPTER_READ_ONLY switch is respected: when it is on, the adapter refuses every write.
// Loaded on first use so the pure planning code can be tested without a database.
const query = (...a) => require('../db').query(...a);
const execute = (...a) => require('../db').execute(...a);
const zkCall = (...a) => require('../adapterClient').zkCall(...a);
const { diffBoard } = require('./boardDrift');

const BATCH = 10;
const RETRIES = 3;
const running = new Set();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const protectedPins = () => new Set((process.env.SYNC_PROTECT_PINS || '').split(',').map(s => s.trim()).filter(Boolean));
const maxAuto = () => Math.max(1, Number(process.env.SYNC_MAX_CHANGES) || 25);

// Pure: turn a comparison into an ordered list of changes.
//   desired: boardProvision.desiredBoardUsers()   users: board user records   diff: boardDrift.diffBoard() result
function planChanges(desired, users, diff, protect = new Set(), tzMap = {}, only = null) {
  const byPin = new Map(desired.map(d => [String(d.pin), d]));
  const deletes = new Map(), sets = new Map(), skipped = [];
  const wantSet = (pin, reason, prio) => { if (!sets.has(pin)) sets.set(pin, { action: 'set', pin, card: String(byPin.get(pin).card), reason, prio }); };

  for (const x of diff.extra) {
    const pin = String(x.pin);
    if (protect.has(pin)) { skipped.push({ pin, card: x.card, reason: 'protected pin (SYNC_PROTECT_PINS)' }); continue; }
    if (x.stale && byPin.has(pin)) wantSet(pin, 'an old card is on this pin', 0);
    else deletes.set(pin, { action: 'delete', pin, card: String(x.card), reason: 'not in AXSYS' });
  }
  for (const x of diff.missing) { const pin = String(x.pin); if (byPin.has(pin)) wantSet(pin, 'missing from the board', 1); }
  for (const x of diff.mismatched) {
    const pin = String(x.pin);
    if (!byPin.has(pin)) continue;
    const cardChange = x.problems.some(p => p.startsWith('card on board'));
    wantSet(pin, x.problems.join('; '), cardChange ? 0 : 1);
  }
  // Hours-limited access can only be written when each door's AXSYS schedule is set up against the board's own schedule number.
  const mapped = d => tzMap[d.doorId] && tzMap[d.doorId][d.timezoneId] != null;
  for (const [pin, s] of [...sets]) {
    const rec = byPin.get(pin);
    if ((rec.doors || []).some(d => Number(d.timezoneId) !== 1 && !mapped(d))) {
      sets.delete(pin);
      skipped.push({ pin, card: s.card, reason: 'has hours-limited access, but no schedule on the board has exactly those hours yet' });
    }
  }
  // Optional limit to chosen pins (used to try a change on one test card first).
  if (only) {
    const keep = new Set(only.map(String));
    for (const p of [...sets.keys()]) if (!keep.has(p)) sets.delete(p);
    for (const p of [...deletes.keys()]) if (!keep.has(p)) deletes.delete(p);
  }
  // A card number may only be written once nothing else on the board holds it.
  const owners = new Map();
  for (const u of users) { const c = String(u.cardNumber); if (c && c !== '0') { if (!owners.has(c)) owners.set(c, []); owners.get(c).push(String(u.pin)); } }
  const ordered = [...sets.values()].sort((a, b) => a.prio - b.prio || Number(a.pin) - Number(b.pin));
  const final = [];
  for (const s of ordered) {
    const others = (owners.get(s.card) || []).filter(p => p !== s.pin);
    const blocked = others.filter(p => !deletes.has(p) && !(sets.has(p) && String(byPin.get(p).card) !== s.card));
    if (blocked.length) { skipped.push({ pin: s.pin, card: s.card, reason: `card number is already on the board under pin ${blocked.join(', ')}` }); continue; }
    final.push(s);
  }
  const dels = [...deletes.values()].sort((a, b) => Number(a.pin) - Number(b.pin));
  return { changes: [...dels, ...final], deletes: dels.length, sets: final.length, skipped };
}

async function logRow(devId, runId, mode, c, ok, detail) {
  try {
    await execute('INSERT INTO sync_log (device_id, run_id, mode, action, pin, card, ok, detail) VALUES (?,?,?,?,?,?,?,?)',
      [devId, runId, mode, c.action, String(c.pin), c.card || null, ok ? 1 : 0, String(detail || '').slice(0, 240)]);
  } catch (e) { console.error('[SyncApply] log failed:', e.message); }
}

async function readBoard(dev) {
  const { callAdapter, ZK_ADAPTER_HOST, ZK_ADAPTER_PORT } = require('../adapterClient');
  const r = await callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, `/users?controllerSn=${encodeURIComponent(dev.name)}&controllerIp=${encodeURIComponent(dev.ip || '')}`, null, 'GET', 60000);
  if (r.status !== 200) throw new Error((r.body && r.body.error) || `adapter returned HTTP ${r.status}`);
  if (r.body.complete === false) throw new Error('the board read was incomplete, so nothing was changed');
  return r.body;
}

// {door number: {AXSYS schedule id: the board's own schedule number}} for one board.
async function loadTzMap(deviceId) {
  const rows = await query('SELECT d.door_number, m.schedule_id, m.board_tz_id FROM door_schedule_tz m JOIN doors d ON d.id = m.door_id WHERE d.device_id = ?', [deviceId]);
  const m = {}; for (const r of rows) { (m[r.door_number] = m[r.door_number] || {})[r.schedule_id] = Number(r.board_tz_id); } return m;
}

// Learn, from the cards already on a board, which of the board's own schedule numbers matches each AXSYS schedule on each
// door, and remember it. A door's schedule is only learned when at least 3 cards carry it, at least 80% of the cards that
// should have those hours agree, and no other number is close. A saved value is never overwritten.
async function learnMap(dev, board, desired) {
  const doorIds = new Map((await query('SELECT id, door_number FROM doors WHERE device_id = ?', [dev.id])).map(x => [Number(x.door_number), x.id]));
  const onBoard = new Map();   // pin -> Map(door number -> Set(board schedule numbers))
  for (const rule of board.rules || []) {
    const tz = Number(rule.timezoneId) || 1;
    if (tz === 1) continue;
    const k = String(rule.pin);
    if (!onBoard.has(k)) onBoard.set(k, new Map());
    const m = onBoard.get(k);
    for (let n = 1; n <= 4; n++) if (Number(rule.doorId) & (1 << (n - 1))) { if (!m.has(n)) m.set(n, new Set()); m.get(n).add(tz); }
  }
  const live = new Set((board.users || []).map(u => String(u.pin)));
  const found = {};
  for (const d of desired) {
    if (!live.has(String(d.pin))) continue;
    for (const door of d.doors) {
      if (Number(door.timezoneId) === 1 || !doorIds.has(Number(door.doorId))) continue;
      const k = `${doorIds.get(Number(door.doorId))}:${door.timezoneId}`;
      const f = found[k] = found[k] || { total: 0, counts: {} };
      f.total++;
      for (const tz of ((onBoard.get(String(d.pin)) || new Map()).get(Number(door.doorId)) || [])) f.counts[tz] = (f.counts[tz] || 0) + 1;
    }
  }
  // Best evidence: the board's own schedule table. A board schedule is chosen only when its hours are exactly the AXSYS
  // schedule's hours (if several have the same hours, the one the cards already use most). If the table can't be read,
  // fall back to what the cards carry: at least 3 cards, 80% agreeing, and no other number close.
  let boardTz = null;
  try {
    const { callAdapter, ZK_ADAPTER_HOST, ZK_ADAPTER_PORT } = require('../adapterClient');
    const r = await callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, `/timezones?controllerSn=${encodeURIComponent(dev.name)}&controllerIp=${encodeURIComponent(dev.ip || '')}`, null, 'GET', 60000);
    if (r.status === 200 && r.body.complete !== false && Array.isArray(r.body.timezones)) boardTz = r.body.timezones;
  } catch (_) { /* fall back below */ }
  const { matchSchedule } = require('./boardSchedules');
  const sched = new Map((await query('SELECT id, days FROM schedules')).map(x => [x.id, typeof x.days === 'string' ? JSON.parse(x.days) : x.days]));
  for (const [k, f] of Object.entries(found)) {
    const [doorId, schedId] = k.split(':').map(Number);
    let pick = null;
    if (boardTz) {
      const ids = matchSchedule(sched.get(schedId), boardTz);
      if (ids.length) pick = ids.slice().sort((a, b) => (f.counts[b] || 0) - (f.counts[a] || 0) || a - b)[0];
    } else {
      const e = Object.entries(f.counts).sort((a, b) => b[1] - a[1]);
      if (e.length && f.total >= 3 && e[0][1] / f.total >= 0.8 && !(e[1] && e[1][1] / e[0][1] >= 0.25)) pick = Number(e[0][0]);
    }
    if (pick != null) await execute('INSERT IGNORE INTO door_schedule_tz (door_id, schedule_id, board_tz_id) VALUES (?, ?, ?)', [doorId, schedId, pick]);
  }
}

async function compute(dev, only = null) {
  const { desiredBoardUsers } = require('./boardProvision');
  const board = await readBoard(dev);
  const desired = await desiredBoardUsers(dev.id);
  const doorRows = await query('SELECT door_number, name FROM doors WHERE device_id = ?', [dev.id]);
  const ignoreDoors = doorRows.filter(x => /spare/i.test(x.name || '')).map(x => Number(x.door_number));
  await learnMap(dev, board, desired);
  const tzMap = await loadTzMap(dev.id);
  const diff = diffBoard(desired, board.users || [], board.rules || [], { tzMode: 'class', bitmask: true, endDateOnly: true, ignoreDoors, tzMap });
  if (!desired.length && (board.users || []).length) throw new Error('AXSYS holds no cards for this board, so nothing was changed');
  return { desired, board, diff, plan: planChanges(desired, board.users || [], diff, protectedPins(), tzMap, only), tzMap };
}

// What would change (nothing is written).
async function preview(dev, only = null) {
  const { plan, board, desired } = await compute(dev, only);
  return { boardCards: (board.users || []).length, axsysCards: desired.length, ...plan };
}

async function callWithRetry(fn) {
  let last;
  for (let i = 0; i < RETRIES; i++) {
    try {
      const r = await fn();
      if (r.status === 423) { const e = new Error('The adapter is read-only (ADAPTER_READ_ONLY is on), so nothing can be written'); e.readOnly = true; throw e; }
      if (r.status === 200) return r;
      last = new Error((r.body && r.body.error) || `HTTP ${r.status}`);
    } catch (e) { if (e.readOnly) throw e; last = e; }
    await sleep(2000 * (i + 1));
  }
  throw last;
}

async function readCard(dev, pin) {
  const r = await zkCall(`/user?controllerSn=${encodeURIComponent(dev.name)}&controllerIp=${encodeURIComponent(dev.ip || '')}&pin=${encodeURIComponent(pin)}`, null, 'GET');
  if (r.status !== 200) throw new Error(`read-back failed (HTTP ${r.status})`);
  return r.body.found ? r.body.user : null;
}

// Make the board match AXSYS. mode 'auto' stops for approval above SYNC_MAX_CHANGES.
async function applyDevice(dev, { mode = 'manual', max = null, only = null } = {}) {
  if (running.has(dev.id)) return { ok: false, error: 'a sync is already running for this board' };
  running.add(dev.id);
  const runId = Date.now().toString(36);
  const res = { ok: true, runId, applied: 0, failed: 0, skipped: [], remaining: null, error: null, needsApproval: false };
  try {
    const { plan, tzMap } = await compute(dev, only);
    res.skipped = plan.skipped;
    const limit = max != null ? max : (mode === 'auto' ? maxAuto() : 500);
    if (!plan.changes.length) return res;
    if (plan.changes.length > limit) {
      res.needsApproval = true; res.pending = plan.changes.length;
      res.error = `${plan.changes.length} changes are waiting - more than the limit of ${limit}, so they need approval`;
      return res;
    }
    const { desiredBoardUsers } = require('./boardProvision');
    const desired = new Map((await desiredBoardUsers(dev.id)).map(d => [String(d.pin), d]));
    let consecutive = 0;
    for (let i = 0; i < plan.changes.length; i += BATCH) {
      for (const c of plan.changes.slice(i, i + BATCH)) {
        try {
          if (c.action === 'delete') {
            await callWithRetry(() => zkCall('/user/delete', { controllerSn: dev.name, controllerIp: dev.ip, pin: Number(c.pin) }));
            if (await readCard(dev, c.pin)) throw new Error('still on the board after delete');
            await logRow(dev.id, runId, mode, c, true, `removed (${c.reason})`);
          } else {
            const d = desired.get(c.pin);
            if (await readCard(dev, c.pin)) await callWithRetry(() => zkCall('/user/delete', { controllerSn: dev.name, controllerIp: dev.ip, pin: Number(c.pin) }));
            await callWithRetry(() => zkCall('/user', {
              controllerSn: dev.name, controllerIp: dev.ip, pin: d.pin, name: `Token ${d.tokenId}`, card: d.card,
              password: d.password, startTime: d.startTime, endTime: d.endTime, privilege: 0,
              doors: d.doors.map(x => ({ ...x, timezoneId: (Number(x.timezoneId) || 1) === 1 ? 1 : tzMap[x.doorId][x.timezoneId] })), timezones: [],
            }));
            const back = await readCard(dev, c.pin);
            if (!back || String(back.cardNumber) !== String(d.card)) throw new Error('read-back did not match');
            await logRow(dev.id, runId, mode, c, true, `written (${c.reason})`);
          }
          res.applied++; consecutive = 0;
        } catch (e) {
          res.failed++; consecutive++;
          await logRow(dev.id, runId, mode, c, false, e.message);
          if (e.readOnly) { res.ok = false; res.error = e.message; return res; }
          if (consecutive >= 3) { res.ok = false; res.error = 'the board stopped answering - stopped; it will be retried'; return res; }
        }
      }
      await sleep(500);
    }
    // Compare the whole board again.
    try { const after = await compute(dev, only); res.remaining = after.plan.changes.length; } catch (_) { /* reported by the next scheduled check */ }
    if (res.failed) res.ok = false;
    return res;
  } catch (e) {
    res.ok = false; res.error = String(e.message || e).slice(0, 250);
    return res;
  } finally {
    running.delete(dev.id);
    try { await require('./syncMonitor').checkDevice(dev); } catch (_) {}
  }
}

// After a check: if this board is switched on for automatic sync and differs from AXSYS, apply.
async function autoApplyIfEnabled(dev, rec) {
  if (!rec || !rec.ok) return;
  if (!(rec.n_missing + rec.n_extra + rec.n_mismatched)) return;
  const r = await query('SELECT sync_apply FROM devices WHERE id = ?', [dev.id]);
  if (!r.length || !Number(r[0].sync_apply)) return;
  const out = await applyDevice(dev, { mode: 'auto' });
  if (out.applied || out.failed || out.error) console.log(`[SyncApply] ${dev.name}: applied ${out.applied}, failed ${out.failed}${out.error ? ' - ' + out.error : ''}`);
}

// Something in AXSYS changed (card added, edited, removed): bring the boards that sync automatically up to date.
let pending = null;
function requestSync() {
  clearTimeout(pending);
  pending = setTimeout(async () => {
    try {
      const devs = await query("SELECT id, name, ip, type FROM devices WHERE status = 'online' AND sync_apply = 1");
      for (const d of devs) { const rec = await require('./syncMonitor').checkDevice(d); await autoApplyIfEnabled(d, rec); }
    } catch (e) { console.error('[SyncApply] request failed:', e.message); }
  }, 5000);
  if (pending.unref) pending.unref();
}

module.exports = { planChanges, loadTzMap, learnMap, preview, applyDevice, autoApplyIfEnabled, requestSync };
