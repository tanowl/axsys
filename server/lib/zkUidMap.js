'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// ZK Access → AXSYS UID mapping.
//
// Old ZK "Personnel ID" (pers_person.pin) → new AXSYS uid, derived from the
// unit label in the person's name field (the ZK "name" column holds the unit
// label for unit credentials, e.g. "Unit 08" / "TH 19" / "WTH 05").
//
//   Unit NN  → <UID_PREFIX_UNIT>-NNN  (default EX1, finite 1..50)
//   WTH NN   → <UID_PREFIX_WTH>-NNN   (default EX2, finite 1..22)
//   TH NN    → <UID_PREFIX_TH>-NNN    (default EX3, finite 1..28)
//   anything else → <UID_PREFIX_STAFF>-NNN (default STF, contractors/staff)
//
// Multiple old personnel ids map to the same new uid — one ZK person per
// credential, all credentials of a unit merge into one AXSYS person with many
// cards. Pure module, no DB access (unit tested).
// ─────────────────────────────────────────────────────────────────────────────

// Prefixes for the generated uids. Override via env (UID_PREFIX_*) to match
// your own scheme; the Unit/WTH/TH labels are read from the ZK export as-is.
function prefix(envName, fallback) {
  const v = process.env[envName];
  return v && v.trim() ? v.trim() : fallback;
}

// Classify one person (by the unit label in `name`) → new uid prefix + number,
// or null for contractors/staff.
function classifyUnit(name) {
  const n = String(name ?? '').trim();
  let m = /^Unit\s*0*(\d+)$/.exec(n);
  if (m) return { prefix: prefix('UID_PREFIX_UNIT', 'EX1'), num: Number(m[1]), hi: 50 };
  m = /^WTH\s*0*(\d+)$/.exec(n);
  if (m) return { prefix: prefix('UID_PREFIX_WTH', 'EX2'), num: Number(m[1]), hi: 22 };
  m = /^TH\s*0*(\d+)$/.exec(n);
  if (m) return { prefix: prefix('UID_PREFIX_TH', 'EX3'), num: Number(m[1]), hi: 28 };
  return null;
}

function uidFor(prefix, num) {
  return `${prefix}-${String(num).padStart(3, '0')}`;
}

// Build the full old-pin → new-uid map from raw ZK person rows
// [{ pin, name }]. Rows with a unit label map to the unit; everything else
// gets STF-NNN assigned in ascending old-pin order (stable numbering).
// Returns { map: {oldPin: newUid}, units: {...}, staff: [...] }.
function buildUidMap(persons) {
  const map = {};
  const units = {};
  const staff = [];

  for (const p of persons) {
    const c = classifyUnit(p.name);
    if (c) {
      const uid = uidFor(c.prefix, c.num);
      map[p.pin] = uid;
      (units[uid] = units[uid] || []).push(p);
    } else {
      staff.push(p);
    }
  }

  // Stable staff numbering by ascending old personnel id.
  staff.sort((a, b) => Number(a.pin) - Number(b.pin));
  staff.forEach((p, i) => {
    const uid = uidFor(prefix('UID_PREFIX_STAFF', 'STF'), i + 1);
    map[p.pin] = uid;
    (units[uid] = units[uid] || []).push(p);
  });

  return { map, units, staff };
}

module.exports = { classifyUnit, uidFor, buildUidMap };
