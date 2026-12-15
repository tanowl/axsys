'use strict';
// Duplicate denials from a shared receiver.
//
// One remote receiver can feed several readers (e.g. the garage bridge sends
// every press to both garage readers, and the board decides). The board grants
// the press at the fob's own door and logs "Access Denied" at the others. That
// denial is noise and is DELETED.
//
// A denial is a duplicate when the same card was 'Access Granted' at ANOTHER
// door within WINDOW_S seconds (either side - the two events can arrive in
// either order). One fob cannot be at two readers that fast, so no setting is
// needed. A card denied everywhere is a real denial and is kept.
//
// Duplicates are deleted as they are stored (live feed and board-log import).
// purge() sweeps up anything missed (runs with log retention), and once per
// database cleans the whole existing log.

const WINDOW_S = 3;
const RECENT_DAYS = 35;   // regular sweep window: > the adapter's 30-day history re-import on restart

// d = the denial, g = the grant.
const PAIR = `
  JOIN events g ON g.event_type = 'Access Granted'
     AND g.card_number = d.card_number
     AND g.door_id <> d.door_id
     AND g.ts BETWEEN d.ts - INTERVAL ${WINDOW_S} SECOND AND d.ts + INTERVAL ${WINDOW_S} SECOND`;

const DENIAL = `d.event_type = 'Access Denied' AND d.door_id IS NOT NULL
  AND d.card_number IS NOT NULL AND d.card_number <> ''`;

// The duplicate denials for the just-stored event. Anchored on one side only
// (an OR across both would stop the primary key being used).
//  denial stored → is there a grant for it?   grant stored → which denials does it cover?
function matchSql(eventType) {
  const anchor = eventType === 'Access Granted' ? 'g.id' : 'd.id';
  return `SELECT DISTINCT d.id FROM events d ${PAIR} WHERE ${DENIAL} AND ${anchor} = ?`;
}

// Recent duplicates (regular sweep), or the whole log (one-off clean-up).
function purgeSql(all) {
  return `DELETE d FROM events d ${PAIR} WHERE ${DENIAL}` +
    (all ? '' : ` AND d.ts > UTC_TIMESTAMP() - INTERVAL ${RECENT_DAYS} DAY`);
}

// Run after storing an event. Returns the ids it deleted (to tell the live monitor).
async function removeForEvent(execute, query, eventId, eventType) {
  if (!eventId || (eventType !== 'Access Granted' && eventType !== 'Access Denied')) return [];
  const rows = await query(matchSql(eventType), [eventId]);
  const ids = rows.map(r => Number(r.id));
  if (ids.length) await execute(`DELETE FROM events WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  return ids;
}

const DONE_KEY = 'duplicate_denials_cleaned';

// Regular sweep; the first time on a database it cleans the whole log instead.
// Returns { removed, full }.
async function purge(execute, query) {
  const done = await query('SELECT 1 FROM app_settings WHERE setting_key = ?', [DONE_KEY]);
  const full = !done.length;
  const r = await execute(purgeSql(full));
  if (full) {
    await execute('INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES (?, UTC_TIMESTAMP())', [DONE_KEY]);
  }
  return { removed: (r && r.affectedRows) || 0, full };
}

module.exports = { WINDOW_S, RECENT_DAYS, matchSql, purgeSql, removeForEvent, purge };
