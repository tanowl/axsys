'use strict';
// Validation + SQL for importing events from a board's stored transaction log.
// Kept free of database access so it can be unit-tested.

const TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const MAX_BATCH = 2000;

// Returns a cleaned event, or null when the row cannot be imported safely.
function cleanImportEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (!e.event_type || typeof e.event_type !== 'string') return null;
  if (typeof e.source_key !== 'string' || !e.source_key || e.source_key.length > 96) return null;
  if (typeof e.ts !== 'string' || !TS_RE.test(e.ts)) return null;
  return {
    event_type:  e.event_type.slice(0, 64),
    door_id:     e.door_id || null,
    door_name:   e.door_name ? String(e.door_name).slice(0, 128) : null,
    person_id:   e.person_id || null,
    person_name: e.person_name ? String(e.person_name).slice(0, 128) : null,
    person_uid:  e.person_uid ? String(e.person_uid).slice(0, 16) : null,
    card_number: e.card_number ? String(e.card_number).slice(0, 128) : null,
    is_alarm:    e.is_alarm ? 1 : 0,
    is_unknown:  e.is_unknown ? 1 : 0,
    ts:          e.ts,
    source_key:  e.source_key,
  };
}

// One idempotent INSERT. It is skipped when
//  - the same source_key is already stored (unique key + INSERT IGNORE), or
//  - a LIVE event with no key matches door/card/type within 3 s (events stored
//    before keys existed), so the first import does not double-count them.
function importSql() {
  return `INSERT IGNORE INTO events
    (event_type, door_id, door_name, person_id, person_name, person_uid,
     card_number, is_alarm, is_unknown, ts, source_key, imported)
   SELECT ?,?,?,?,?,?,?,?,?,?,?,1 FROM DUAL
   WHERE NOT EXISTS (
     SELECT 1 FROM events
     WHERE source_key IS NULL AND imported = 0
       AND ts BETWEEN DATE_SUB(?, INTERVAL 3 SECOND) AND DATE_ADD(?, INTERVAL 3 SECOND)
       AND door_name <=> ? AND card_number <=> ? AND event_type = ?)`;
}

function importParams(c) {
  return [c.event_type, c.door_id, c.door_name, c.person_id, c.person_name, c.person_uid,
          c.card_number, c.is_alarm, c.is_unknown, c.ts, c.source_key,
          c.ts, c.ts, c.door_name, c.card_number, c.event_type];
}

module.exports = { cleanImportEvent, importSql, importParams, MAX_BATCH, TS_RE };
