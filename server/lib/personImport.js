'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Bulk personnel import / export.
//
// Pure CSV helpers + a row→plan builder — no DB access here, so this module is
// unit-testable without a database. The persons route feeds the plan through
// the normal create/update/token/access paths so boards stay provisioned.
//
// CSV format (one row per CARD; a person with multiple cards = multiple rows
// sharing the same `uid`):
//   uid, first_name, last_name, appt, address, department, phone, email,
//   active, card_number, card_type, card_label, card_status, facility_code,
//   doors, schedule
//
// `doors`   = comma-separated door names to grant (empty = leave access alone)
// `schedule` = schedule name for those doors (empty = 24/7)
//
// The ZK Access "Person" export layout is also accepted and auto-detected:
//   Personnel ID, First Name, Last Name, Department Number, Department Name,
//   Mobile Phone, Card Number
// Access areas are NOT auto-mapped from the ZK "Last Name" field — cards and
// people import, but door access is left for the operator to assign (the ZK
// area labels don't line up with AXSYS doors 1:1 and are site-specific).
// ─────────────────────────────────────────────────────────────────────────────

// Canonical AXSYS columns, in the order used by the template + export.
const HEADERS = [
  'uid', 'first_name', 'last_name', 'appt', 'address', 'department',
  'phone', 'email', 'active',
  'card_number', 'card_type', 'card_label', 'card_status', 'facility_code',
  'personnel_id',
  'doors', 'schedule',
];

// ZK Access "Person" export columns (case-preserved in the source file).
const ZK_HEADERS = [
  'Personnel ID', 'First Name', 'Last Name', 'Department Number',
  'Department Name', 'Mobile Phone', 'Card Number',
];

// ── CSV parsing (RFC-4180-ish, tolerant) ───────────────────────────────────
// Handles quoted fields (commas / CRLF inside quotes), "" escapes, a leading
// BOM, and blank lines. Returns an array of header-keyed objects.
function parseCSV(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const records = [];
  let field = '', row = [], inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      records.push(row); row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); records.push(row); }

  // First non-empty record = header; skip all-empty data rows.
  const nonEmpty = records.filter(r => r.some(c => String(c).trim() !== ''));
  // ZKBio exports start with a one-cell title line ("Person") above the real
  // column headers; skip it so the headers are detected correctly.
  while (nonEmpty.length > 1
      && nonEmpty[0].filter(c => String(c).trim() !== '').length === 1
      && nonEmpty[1].filter(c => String(c).trim() !== '').length > 1) nonEmpty.shift();
  if (!nonEmpty.length) return [];
  const headers = nonEmpty[0].map(h => String(h).trim());
  const body = nonEmpty.slice(1).map(r => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = String(r[i] ?? '').trim(); });
    return obj;
  });
  return body;
}

// ── Layout detection ────────────────────────────────────────────────────────
// Returns 'axsys' (canonical template) or 'zk' (ZK Access Person export).
function detectLayout(rows) {
  const first = rows[0] || {};
  const keys = Object.keys(first).map(k => k.toLowerCase());
  if (keys.includes('personnel id')) return 'zk';
  return 'axsys';
}

function parseActive(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return (s === '' || ['1', 'true', 'yes', 'active', 'on'].includes(s)) ? 1 : 0;
}

// Split a `doors` cell ("A, B" or "A|B") into trimmed names.
function splitDoors(v) {
  return String(v ?? '').split(/[,|]/).map(s => s.trim()).filter(Boolean);
}

// Normalise one ZK row onto the canonical column names.
function fromZKRow(r) {
  const get = k => r[Object.keys(r).find(x => x.toLowerCase() === k.toLowerCase())];
  const personnelId = String(get('Personnel ID') ?? '').trim();
  return {
    uid:         personnelId,
    // Board Pin preserved from ZK: the raw personnel id IS the board pin.
    // Verified against the ZKBio command log (e.g. `DATA UPDATE user CardNo=14457007
    // Pin=101`) and the board's own transactions (acc_transaction.pin always
    // equals pers_person.pin — 101, 908, 9998, 4981962 — never the "1"-prefixed
    // number_pin, which is a separate ZK display id, not the wire value).
    pin:         /^\d+$/.test(personnelId) ? personnelId : undefined,
    first_name:  get('First Name'),
    last_name:   get('Last Name'),
    appt:        '',
    address:     '',
    department:  get('Department Name'),
    phone:       get('Mobile Phone'),
    email:       '',
    active:      '1',
    card_number: get('Card Number'),
    card_type:   'card',
    card_label:  '',
    card_status: 'active',
    facility_code: '',
    doors:       '',
    schedule:    '',
  };
}

// ── Plan builder ────────────────────────────────────────────────────────────
// Turns raw CSV rows into a merge plan keyed by uid. A person with N cards has
// N rows that collapse into one plan entry with N tokens. Validation errors
// (missing uid, empty card) are collected per row, not fatal — a bad row does
// not abort the rest of the file.
//
// Options:
//   uidMap  {oldUid: newUid}  — rewrite each row's uid before merging. Used to
//           map ZK personnel ids onto the AXSYS unit/contractor scheme (see
//           lib/zkUidMap.js). Rows sharing a mapped uid merge into one person
//           with multiple cards (one ZK person per credential).
function buildPlan(rows, { uidMap = null } = {}) {
  const layout = detectLayout(rows);
  const errors = [];
  const byUid = new Map();
  const pushErr = (rowIdx, message) => errors.push({ row: rowIdx + 2, message }); // +2 = header + 1-based

  rows.forEach((raw, i) => {
    const r = layout === 'zk' ? fromZKRow(raw) : raw;
    let uid = String(r.uid ?? '').trim();
    if (uidMap) uid = uidMap[uid] || uid;
    if (!uid) { pushErr(i, 'Missing uid — row skipped'); return; }

    const first = String(r.first_name ?? '').trim();
    const last  = String(r.last_name ?? '').trim();
    if (!first && !last && !r.card_number) {
      pushErr(i, `uid ${uid}: no name or card — row skipped`);
      return;
    }

    if (!byUid.has(uid)) {
      byUid.set(uid, {
        uid,
        first_name:  first,
        last_name:   last,
        appt:        String(r.appt ?? '').trim(),
        address:     String(r.address ?? '').trim(),
        department:  String(r.department ?? '').trim(),
        phone:       String(r.phone ?? '').trim(),
        email:       String(r.email ?? '').trim(),
        active:      parseActive(r.active),
        schedule:    String(r.schedule ?? '').trim(),
        doors:       splitDoors(r.doors),
        tokens:      [],
      });
    }

    const p = byUid.get(uid);
    // First row wins for person-level fields; later rows fill gaps.
    if (!p.first_name && first) p.first_name = first;
    if (!p.last_name  && last)  p.last_name  = last;
    if (!p.appt      && r.appt) p.appt = String(r.appt).trim();
    if (!p.address   && r.address) p.address = String(r.address).trim();
    if (!p.department && r.department) p.department = String(r.department).trim();
    if (!p.phone     && r.phone) p.phone = String(r.phone).trim();
    if (!p.email     && r.email) p.email = String(r.email).trim();
    if (!p.schedule  && r.schedule) p.schedule = String(r.schedule).trim();
    if (r.doors) splitDoors(r.doors).forEach(d => { if (!p.doors.includes(d)) p.doors.push(d); });

    const card = String(r.card_number ?? '').trim();
    if (card) {
      // Dedupe identical cards within the same person (double rows happen).
      if (!p.tokens.some(t => t.number === card)) {
        p.tokens.push({
          number: card,
          // Per-card ZK personnel ID / board pin. Accepts either column name.
          pin:    String(r.pin ?? r.personnel_id ?? '').trim() || undefined,
          type:   String(r.card_type || 'card').trim() || 'card',
          label:  String(r.card_label ?? '').trim(),
          status: String(r.card_status || 'active').trim() || 'active',
          facility_code: String(r.facility_code ?? '').trim(),
        });
      }
    }
  });

  const persons = [...byUid.values()].map(p => ({
    ...p,
    tokens: p.tokens.length ? p.tokens : null, // null = person with no cards
  }));
  return { layout, persons, errors };
}


// Old ZK Personnel ID -> uid of the AXSYS person who ALREADY holds that pin or
// card number. In AXSYS the person's uid is the dwelling-based Personnel ID
// (e.g. 1WR-01) and each card keeps its old numeric ZK Personnel ID as its pin,
// so an old ZK row whose pin/card is already present belongs to that person
// whatever scheme the uid follows. Pin match wins over card match.
// `existingTokens` = [{ pin, number, uid }]. Returns {} for non-ZK layouts.
function existingUidMap(rows, existingTokens) {
  const map = {};
  if (detectLayout(rows) !== 'zk') return map;
  const byPin = new Map(), byCard = new Map();
  for (const t of existingTokens || []) {
    if (t.pin != null && String(t.pin) !== '') byPin.set(String(t.pin), t.uid);
    if (t.number) byCard.set(String(t.number), t.uid);
  }
  for (const raw of rows) {
    const r = fromZKRow(raw);
    if (!r.uid) continue;
    const u = byPin.get(r.uid) || byCard.get(String(r.card_number ?? '').trim());
    if (u) map[r.uid] = u;
  }
  return map;
}

// Split a ZK plan into people that have a real AXSYS uid and old numeric
// Personnel IDs that were never mapped to one (importing those would create an
// empty numeric-ID person per credential).
function splitUnmapped(persons) {
  const ok = [], unmapped = [];
  for (const p of persons) (/^\d+$/.test(p.uid) ? unmapped : ok).push(p);
  return { ok, unmapped };
}

// Operator mapping file: CSV with the old Personnel ID in one column
// (old_pin | Personnel ID | old_id) and the new person ID in another
// (proposed_uid | new_uid | uid). Blank new ids are skipped (decide later);
// ids that do not look like <PREFIX>-NNN are reported and ignored.
function parseUidMapCsv(text) {
  const rows = parseCSV(text), map = {}, errors = [];
  if (!rows.length) return { map, errors: [{ row: 0, message: 'Mapping file is empty' }] };
  const keys = Object.keys(rows[0]);
  const find = names => keys.find(k => names.includes(k.toLowerCase()));
  const oldKey = find(['old_pin', 'personnel id', 'old_id']);
  const newKey = find(['proposed_uid', 'new_uid', 'uid']);
  if (!oldKey || !newKey) {
    return { map, errors: [{ row: 1, message: 'Mapping file needs an old_pin column and a proposed_uid column' }] };
  }
  rows.forEach((r, i) => {
    const o = String(r[oldKey] ?? '').trim(), n = String(r[newKey] ?? '').trim();
    if (!o || !n) return;
    if (!/^[A-Za-z0-9]+-\d{3}$/.test(n)) { errors.push({ row: i + 2, message: `Mapping: "${n}" is not in the form PREFIX-NNN - ignored` }); return; }
    if (map[o] && map[o] !== n) errors.push({ row: i + 2, message: `Mapping: old id ${o} listed twice with different new ids - first one kept` });
    else map[o] = n;
  });
  return { map, errors };
}

// Build the old-uid → new-uid map for a ZK export from the rows' unit labels.
// Delegates to lib/zkUidMap (pure, tested). Returns null when the layout is
// not 'zk' or no unit labels are found.
function autoUidMap(rows) {
  if (detectLayout(rows) !== 'zk') return null;
  const persons = rows.map(r => ({
    pin:  String(r['Personnel ID'] ?? r['personnel id'] ?? '').trim(),
    name: String(r['First Name'] ?? r['first name'] ?? '').trim(),
  })).filter(p => p.pin);
  if (!persons.length) return null;
  const { map } = require('./zkUidMap').buildUidMap(persons);
  return Object.keys(map).length ? map : null;
}

// ── CSV serialisation (template / export) ──────────────────────────────────
// Quotes a field only when it contains a comma, quote, CR or LF.
function csvField(v) {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toCSV(rows) {
  return [HEADERS.join(','),
    ...rows.map(r => HEADERS.map(h => csvField(r[h])).join(','))].join('\r\n');
}

// A single example row for the downloadable template.
function templateRow() {
  return {
    uid: 'AXS1-4F2C', first_name: 'Sarah', last_name: 'Chen',
    appt: 'TH 19', address: '12 Tech St, Example NSW 2007',
    department: 'Example Road', phone: '0412 345 678', email: 's.chen@example.com',
    active: '1',
    card_number: '0004123456', card_type: 'card', card_label: 'Main Card',
    card_status: 'active', facility_code: '12',
    personnel_id: '400',
    doors: 'Test Door 1, Test Door 2', schedule: '24 / 7',
  };
}

// Map an AXSYS person (from GET /api/persons) to export rows — one row per
// token, plus a single card-less row when the person has no tokens.
function personToRows(p) {
  const base = {
    uid: p.uid, first_name: p.first_name, last_name: p.last_name,
    appt: p.appt || '', address: p.address || '',
    department: p.dept_name || '', phone: p.phone || '', email: p.email || '',
    active: String(p.active ?? 1),
    doors: (p.access || []).map(a => a.door_name).join(', '),
    schedule: (p.access || []).map(a => a.schedule_name).filter((v, i, arr) => arr.indexOf(v) === i).join(', '),
  };
  const tokens = (p.tokens || []).length ? p.tokens : [null];
  return tokens.map(t => t ? {
    ...base,
    card_number: t.number, card_type: t.type, card_label: t.label || '',
    card_status: t.status, facility_code: t.facility_code || '',
    personnel_id: t.pin != null ? String(t.pin) : '',
  } : { ...base, card_number: '', card_type: '', card_label: '', card_status: '', facility_code: '', personnel_id: '' });
}

// ZK Access "Person"-style export (one row per card) for re-import into ZK.
// `Personnel ID` is the card's board pin (the ZK personnel ID). Needs the
// person objects to carry `dept_name` and (optionally) `dept_number`.
function personToZkRows(p) {
  const tokens = (p.tokens || []).length ? p.tokens : [null];
  return tokens.map(t => ({
    'Personnel ID':      t && t.pin != null ? String(t.pin) : '',
    'First Name':        p.first_name || '',
    'Last Name':         (t && t.label) || p.last_name || '',
    'Department Number': p.dept_number != null ? String(p.dept_number) : '',
    'Department Name':   p.dept_name || '',
    'Mobile Phone':      p.phone || '',
    'Card Number':       t ? t.number : '',
  }));
}

function toZkCSV(rows) {
  return [ZK_HEADERS.join(','),
    ...rows.map(r => ZK_HEADERS.map(h => csvField(r[h])).join(','))].join('\r\n');
}

module.exports = {
  HEADERS, ZK_HEADERS,
  parseCSV, detectLayout, buildPlan, autoUidMap, toCSV, templateRow, personToRows,
  personToZkRows, toZkCSV, existingUidMap, splitUnmapped, parseUidMapCsv,
};
