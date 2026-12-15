'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { wallToUtcString, dayBoundsUtc, getSiteTz } = require('../lib/siteTime');
const { cleanImportEvent, importSql, importParams, MAX_BATCH } = require('../lib/eventImport');
const { removeForEvent } = require('../lib/duplicateDenials');

// Delete duplicate denials from a shared receiver. Best-effort: never fails the store.
async function dropDuplicates(id, type) {
  try { return await removeForEvent(execute, query, id, type); }
  catch (e) { console.error('[Events] shared-receiver check failed:', e.message); return []; }
}

// GET /api/events?limit=100&offset=0&type=&door_id=&person_id=&unknown=1&alarm=1&from=&to=&after_id=
router.get('/', requireAuth, async (req, res) => {
  const { limit=100, offset=0, type, door_id, person_id, unknown, alarm, from, to, after_id,
          person, person_uid, card, door, result } = req.query;
  // Coerce pagination to safe integers — a non-numeric limit must never reach
  // the DB as NaN (MariaDB rejects it with a leaked "Undeclared variable").
  const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  const where = ['1=1'];
  const params = [];

  if (type)      { where.push('event_type = ?');  params.push(type); }
  if (door_id)   { where.push('door_id = ?');     params.push(door_id); }
  if (person_id) { where.push('person_id = ?');   params.push(person_id); }
  // Free-text column searches (Access History): case-insensitive substring
  // match across the WHOLE log, so a search is not limited to the newest page.
  const like = v => `%${String(v).slice(0, 64).replace(/[\\%_]/g, m => '\\' + m)}%`;
  if (door)       { where.push('door_name LIKE ?');   params.push(like(door)); }
  if (person_uid) { where.push('person_uid LIKE ?');  params.push(like(person_uid)); }
  if (card)       { where.push('card_number LIKE ?'); params.push(like(card)); }
  if (result)     { where.push('event_type LIKE ?');  params.push(like(result)); }
  if (person) {
    // unregistered swipes show as "Unregistered" in the person column
    const unk = 'unregistered'.includes(String(person).toLowerCase());
    where.push(unk ? '(person_name LIKE ? OR is_unknown = 1)' : 'person_name LIKE ?');
    params.push(like(person));
  }
  if (unknown === '1') { where.push('is_unknown = 1'); }
  if (alarm   === '1') { where.push('is_alarm = 1');   }
  // from/to are calendar days in the site timezone; events are stored in UTC.
  const tz = (from || to) ? await getSiteTz() : null;
  if (from)      { const b = dayBoundsUtc(from, tz); if (b) { where.push('ts >= ?'); params.push(b.from); } }
  if (to)        { const b = dayBoundsUtc(to, tz);   if (b) { where.push('ts <= ?'); params.push(b.to); } }
  // Live-monitor cursor: only rows newer than a known event id (append-only feed)
  // Imported board-log rows are old events: keep them out of the live feed.
  if (after_id)  { where.push('id > ?');           params.push(Number(after_id) || 0); where.push('imported = 0'); }

  try {
    const total = await query(
      `SELECT COUNT(*) AS cnt FROM events WHERE ${where.join(' AND ')}`,
      params
    );
    const rows = await query(
      `SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ? OFFSET ?`,
      [...params, lim, off]
    );
    res.json({ total: Number(total[0].cnt), rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/events  (internal – hardware adapters post events here)
router.post('/', requireAuth, async (req, res) => {
  const { event_type, door_id, door_name, person_id, person_name, person_uid,
          card_number, is_alarm, is_unknown, device_id, source_key } = req.body;
  if (!event_type) return res.status(400).json({ error: 'event_type required' });
  try {
    // source_key (optional) is the board record's identity: a live swipe that a
    // later stored-log import also contains is stored once.
    const key = typeof source_key === 'string' && source_key && source_key.length <= 96 ? source_key : null;
    const r = await execute(
      `INSERT IGNORE INTO events (event_type, door_id, door_name, person_id, person_name, person_uid,
       card_number, is_alarm, is_unknown, device_id, source_key) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [event_type, door_id||null, door_name||null, person_id||null, person_name||null,
       person_uid||null, card_number||null, is_alarm?1:0, is_unknown?1:0, device_id||null, key]
    );
    if (key && !r.affectedRows) return res.status(200).json({ duplicate: true });
    const dropped = await dropDuplicates(Number(r.insertId), event_type);
    const selfDropped = dropped.includes(Number(r.insertId));
    const newEvent = {
      id: Number(r.insertId), event_type, door_id, door_name,
      person_id, person_name, person_uid, card_number,
      is_alarm: is_alarm?1:0, is_unknown: is_unknown?1:0,
      ts: new Date().toISOString(),
    };
    // Broadcast to WebSocket clients
    try {
      const b = require('../broadcaster');
      if (!selfDropped) b.broadcast({ type: 'event', event: newEvent });
      // a grant can remove a denial the live monitor already shows
      const gone = dropped.filter(x => x !== Number(r.insertId));
      if (gone.length) b.broadcast({ type: 'events-removed', ids: gone });
    } catch (_) {
      // WebSocket broadcast is best-effort — never block event storage
    }

    // Keep the Dashboard's device status in sync with real controller state.
    // The ZKTeco adapter posts System Online/Offline on connect/disconnect.
    if (event_type === 'System Online' || event_type === 'System Offline') {
      const status = event_type === 'System Online' ? 'online' : 'offline';
      await execute(
        'UPDATE devices SET status_since=IF(status<>?, UTC_TIMESTAMP(), status_since), status=?, updated_at=CURRENT_TIMESTAMP WHERE name=? OR ip=?',
        [status, status, door_name || '', req.body.device_ip || null]
      );
      if (status === 'online') { try { require('../lib/syncMonitor').checkSoon(door_name || ''); } catch (_) {} }
    }

    res.status(201).json({ id: Number(r.insertId) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/events/import  { events: [{ event_type, ts:'YYYY-MM-DD HH:mm:ss', source_key, … }] }
// (internal – the ZKTeco adapter posts a board's stored transaction log here.)
// Idempotent: rows already stored (by source_key, or as a keyless live event
// within 3 s) are counted as duplicates. Not broadcast to the live monitor.
router.post('/import', requireAuth, async (req, res) => {
  const list = Array.isArray(req.body && req.body.events) ? req.body.events : null;
  if (!list || !list.length) return res.status(400).json({ error: 'events array required' });
  if (list.length > MAX_BATCH) return res.status(413).json({ error: `max ${MAX_BATCH} events per request` });
  let inserted = 0, duplicates = 0, rejected = 0;
  try {
    const tz = await getSiteTz();
    for (const raw of list) {
      const c = cleanImportEvent(raw);
      if (!c) { rejected++; continue; }
      c.ts = wallToUtcString(c.ts, tz);   // boards report wall-clock time; the table stores UTC
      if (!c.ts) { rejected++; continue; }
      let r;
      for (let attempt = 1; ; attempt++) {   // concurrent imports can deadlock on the unique index - the statement is idempotent, so retry
        try { r = await execute(importSql(), importParams(c)); break; }
        catch (e) {
          if (attempt >= 4 || !['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(e.code)) throw e;
          await new Promise(ok => setTimeout(ok, 50 * attempt));
        }
      }
      if (r.affectedRows) { inserted++; await dropDuplicates(Number(r.insertId), c.event_type); } else duplicates++;
    }
    res.json({ inserted, duplicates, rejected });
  } catch (e) { console.error('[Events] import failed:', e.code || '', e.message);
    res.status(500).json({ error: e.message, inserted, duplicates, rejected }); }
});

module.exports = router;
