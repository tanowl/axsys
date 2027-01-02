'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const { query, execute, transaction } = require('../db');
const { requireAuth, requireAdmin }   = require('../middleware/auth');
const { audit }                       = require('../middleware/audit');
const { CONFIRM_WORD, buildSnapshots, restoreAccess, doorCounts } = require('../lib/personAccess');
const { MEMBERSHIP, replaceTokenGroups } = require('../lib/cardGroups');
const { reusedNumberError } = require('../lib/mobileNumbers');
const { validityWindow }              = require('../lib/zkTime');
const {
  validateTokenNumber, checkDuplicatePolicy, isFullTimeSchedule,
} = require('./settings');

// Card numbers arrive from forms, Access History "Register" and imports. A stray
// space ("1117177 ") is stored as typed and never matches the board's number, so
// the board check reports the card as different forever. Trim them on the way in.
const trimNumber = v => (typeof v === 'string' ? v.trim() : v);
router.use((req, _res, next) => {
  const b = req.body;
  if (b && typeof b === 'object') {
    if ('number' in b) b.number = trimNumber(b.number);
    if (Array.isArray(b.tokens)) for (const t of b.tokens) if (t && typeof t === 'object' && 'number' in t) t.number = trimNumber(t.number);
  }
  next();
});

// ── C3-400 whitelist sync (via the zkteco adapter REST) ────────────────────
// The C3-400 boards keep a local user whitelist (DATA UPDATE / DATA DELETE
// user) plus per-door access rules (DATA UPDATE / DATA DELETE userauthorize).
// Cards are pushed when a token is assigned and removed when a token is
// deleted, so the boards reject cards AXSYS no longer recognises.
//
// Pin on the board = TOKEN pin (per-card), mirroring ZK Access: each card is
// its own user row keyed by CardNo with its own unique Pin, and userauthorize
// rows are written per Pin. This is why deleting one card only ever removes
// that card — never the person's other cards (no delete-then-repush needed).
// The person→card→pin mapping lives in the app DB (tokens.pin), not on the
// board. Pins are allocated from 400 upward (see bootstrap migration), or
// carried over from the ZK export during the personnel import.
//
// These calls are fire-and-forget (bg()): token management must not fail just
// because the adapter is temporarily unreachable — it logs and the card can be
// re-pushed later.

// Board models that keep a card whitelist (lib/boardTypes).
const { typesWith, placeholders } = require('../lib/boardTypes');
const CARD_TYPES = typesWith('cards');

function bg(promise, what) {
  promise.catch(err => console.error(`[Persons] Card sync (${what}):`, err.message));
}

// The effective door→schedule grants for a person: the union of their direct
// access_rules and the doors their active cards get through access_groups.
// When a door is granted by both, the access_rule's schedule wins (rules are
// per-person and more specific); otherwise the group's schedule applies.
async function personDoorGrants(personId) {
  const rules = await query(`
    SELECT ar.door_id, ar.schedule_id AS scheduleId, d.door_number AS doorId,
           d.device_id, d.authorize_door_id
    FROM access_rules ar
    JOIN doors d ON d.id = ar.door_id
    WHERE ar.person_id = ?
    ORDER BY ar.id
  `, [personId]);

  const groups = await query(`
    SELECT DISTINCT gd.door_id, g.schedule_id AS scheduleId, d.door_number AS doorId,
           d.device_id, d.authorize_door_id
    FROM card_groups cg
    JOIN tokens t           ON t.id = cg.token_id AND t.person_id = ? AND t.status = 'active'
    JOIN access_groups g    ON g.id = cg.group_id
    JOIN access_group_doors gd ON gd.group_id = g.id
    JOIN doors d            ON d.id = gd.door_id
  `, [personId]);

  const byDoor = new Map();
  for (const r of rules) if (!byDoor.has(r.door_id)) byDoor.set(r.door_id, r); // rules first
  for (const g of groups) if (!byDoor.has(g.door_id)) byDoor.set(g.door_id, g);
  return [...byDoor.values()];
}

async function c3DevicesForPerson(personId) {
  const grants = await personDoorGrants(personId);
  const deviceIds = [...new Set(grants.map(g => g.device_id))];
  if (!deviceIds.length) return [];
  return query(`
    SELECT id, name, ip FROM devices
    WHERE id IN (${placeholders(deviceIds)}) AND type IN (${placeholders(CARD_TYPES)})
  `, [...deviceIds, ...CARD_TYPES]);
}

// The doors a person is allowed on one controller (board-relative relay
// numbers) from the merged access-rule / access-group grants.
async function personDoorsForDevice(personId, deviceId) {
  const grants = await personDoorGrants(personId);
  return grants.filter(g => g.device_id === deviceId)
    .map(g => ({ doorId: g.doorId, scheduleId: g.scheduleId }));
}

// ── Schedule → board timezone mapping ───────────────────────────────────────
// The C3-400 keeps a timezone table (3 slots per day) and each userauthorize
// row references one by id. AXSYS schedules are one window per day, so:
//   • a schedule enabled 00:00–23:59 every day is the board's built-in
//     timezone 1 (24/7) — nothing to program;
//   • every other schedule is programmed under its own schedules.id, with the
//     first enabled window in slot 1 and slots 2–3 empty.
// The definition is (re)programmed on every card push that references it, so
// editing a schedule takes effect on the next push for affected users (the
// schedules route also syncs immediately on edit). The 24/7 detection helper
// lives in routes/settings.js. See C3400_PROTOCOL.md §DATA UPDATE timezone.

// Resolve the doors + timezone payload for one person on one controller:
// each door gets the timezone of its (first) rule's schedule; every non-24/7
// schedule is returned in `timezones` so the adapter programs the definition
// before the authorize rows are written.
async function doorTimezonePayload(personId, deviceId) {
  const doorRows = await personDoorsForDevice(personId, deviceId);
  if (!doorRows.length) return { doors: [], timezones: [] };

  const schedIds = [...new Set(doorRows.map(r => r.scheduleId))];
  const scheds = await query(
    `SELECT id, days FROM schedules WHERE id IN (${schedIds.map(() => '?').join(',')})`,
    schedIds
  );
  const tz = new Map();
  for (const s of scheds) {
    tz.set(s.id, isFullTimeSchedule(s.days)
      ? { timezoneId: 1, days: null }
      : { timezoneId: s.id, days: s.days });
  }

  const doors = doorRows.map(r => ({
    doorId: r.doorId,
    authorizeDoorId: r.authorize_door_id != null ? r.authorize_door_id : r.doorId,
    timezoneId: (tz.get(r.scheduleId) || { timezoneId: 1 }).timezoneId,
  }));
  const timezones = [...tz.values()].filter(t => t.days); // only definitions to program
  return { doors, timezones };
}

async function allC3Devices() {
  return query(`SELECT id, name, ip FROM devices WHERE type IN (${placeholders(CARD_TYPES)})`, CARD_TYPES);
}

// The board Pin for a token: lib/tokenPin (shared with board check / Replace board).
const { tokenPin } = require('../lib/tokenPin');

// Load a token's board credential: its per-card pin plus the fields the board
// user row needs (card number, validity window, keypad PIN).
async function tokenCredential(tokenId) {
  const rows = await query(
    'SELECT id, number, issued_date, expiry_date, type, pin_password FROM tokens WHERE id = ?',
    [tokenId]
  );
  if (!rows.length) throw new Error(`token ${tokenId} not found`);
  const t = rows[0];
  t.pin = await tokenPin(tokenId);
  return t;
}

// Keypad PIN for a token: a 'pin' token's number IS the PIN; a card stores an
// optional pin_password (for card+PIN doors). Empty = card only.
function tokenPassword(cred) {
  if (cred.type === 'pin' && cred.number) return String(cred.number).slice(0, 8);
  return cred.pin_password ? String(cred.pin_password).slice(0, 8) : '';
}

// Push one card to the boards the person currently has access to. The board
// validity window (StartTime/EndTime) is programmed from the token's
// issued/expiry dates, so an expired card cannot open a door even if it is
// still present on the board.
async function pushCard(personId, tokenId, cardNumber) {
  // Boards are brought up to date by the board-sync engine (lib/syncApply): it compares each board with AXSYS
  // and only writes for boards switched on for automatic sync, so nothing is pushed from here directly.
  require('../lib/syncApply').requestSync('card changed');
}

// Remove ONE token's card from every C3-400 board (idempotent). Pin is
// per-card, so this deletes only this card's user + userauthorize rows — the
// person's other cards are untouched. No delete-then-repush required.
async function deleteCard(personId, tokenId, pinOverride) {
  require('../lib/syncApply').requestSync('card changed');
}

// Push all active tokens of a person to the board behind a given door
// (used when an access rule is granted). setUser is delete-first, so the
// re-push carries every door the person currently holds on that board — not
// just the newly granted one — otherwise the earlier doors would be wiped.
async function pushTokensToDevice(personId, doorId) {
  require('../lib/syncApply').requestSync('card changed');
}

// ── GET /api/persons ──────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const persons = await query(`
      SELECT p.id, p.uid, p.first_name, p.last_name, p.address, p.appt,
             p.phone, p.email, p.active, p.created_at,
             d.name AS dept_name, d.id AS dept_id
      FROM persons p
      LEFT JOIN departments d ON d.id = p.dept_id
      ORDER BY p.last_name, p.first_name
    `);

    // Attach tokens and access rules for each person
    const ids = persons.map(p => p.id);
    if (!ids.length) return res.json([]);

    const placeholders = ids.map(() => '?').join(',');

    const tokens = await query(
      `SELECT t.*, g.name AS group_name, g.color AS group_color
       FROM tokens t
       LEFT JOIN access_groups g ON g.id = t.group_id
       WHERE t.person_id IN (${placeholders}) ORDER BY t.id`,
      ids
    );

    // Attach the full set of access groups per card (card_groups join table)
    const tokenIdSet = tokens.map(t => t.id);
    if (tokenIdSet.length) {
      const cg = await query(
        `SELECT cg.token_id, g.* FROM card_groups cg
         JOIN access_groups g ON g.id = cg.group_id
         WHERE cg.token_id IN (${tokenIdSet.map(() => '?').join(',')})
         ORDER BY g.name`,
        tokenIdSet
      );
      const groupByToken = {};
      for (const row of cg) {
        (groupByToken[row.token_id] = groupByToken[row.token_id] || []).push(row);
      }
      for (const t of tokens) t.groups = groupByToken[t.id] || [];
    } else {
      for (const t of tokens) t.groups = [];
    }

    const rules = await query(
      `SELECT ar.*, d.name AS door_name, s.name AS schedule_name, s.color AS schedule_color
       FROM access_rules ar
       JOIN doors d     ON d.id = ar.door_id
       JOIN schedules s ON s.id = ar.schedule_id
       WHERE ar.person_id IN (${placeholders})`,
      ids
    );

    // Doors reached through the groups on each person's active cards, so the
    // list can show every door a person can open, not just their own rules.
    const groupDoors = await query(
      `SELECT DISTINCT t.person_id, gd.door_id
       FROM tokens t
       JOIN card_groups cg        ON cg.token_id = t.id
       JOIN access_group_doors gd ON gd.group_id = cg.group_id
       WHERE t.status = 'active' AND t.person_id IN (${placeholders})`,
      ids
    );
    const counts = doorCounts(rules, groupDoors);

    const result = persons.map(p => ({
      ...p,
      tokens:  tokens.filter(t => t.person_id === p.id),
      access:  rules.filter(r  => r.person_id === p.id),
      door_count: counts.get(p.id) || 0,
    }));

    res.json(result);
  } catch (err) {
    console.error('[Persons] GET /:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── GET /api/persons/by-pin/:pin ──────────────────────────────
// Find a person by person UID, per-card token pin, or active token number.
// Used by hardware adapters to attribute card events (the board returns the
// card's Pin — now t.pin, per-card — plus the card number).
router.get('/by-pin/:pin', requireAuth, async (req, res) => {
  try {
    const pin = req.params.pin;
    const rows = await query(
      `SELECT p.id, p.uid, p.pin, p.first_name, p.last_name, d.name AS dept_name
       FROM persons p
       LEFT JOIN departments d ON d.id = p.dept_id
       WHERE p.uid = ?
          OR p.pin = ?
          OR EXISTS (SELECT 1 FROM tokens t
                     WHERE t.person_id = p.id AND t.status = 'active'
                       AND (t.pin = ? OR t.number = ?))
       LIMIT 1`,
      [pin, pin, pin, pin]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('[Persons] GET /by-pin:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── Bulk import / export (CSV) ───────────────────────────────────
const {
  parseCSV, buildPlan, autoUidMap, toCSV, templateRow, personToRows,
  personToZkRows, toZkCSV, existingUidMap, splitUnmapped, parseUidMapCsv,
} = require('../lib/personImport');
const { nextUidForDepartment } = require('../lib/personUid');

// GET /api/persons/template — download the import template (headers + example).
router.get('/template', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="personnel-template.csv"');
  res.send(toCSV([templateRow()]));
});

// GET /api/persons/export — download all personnel as CSV (one row per card).
router.get('/export', requireAuth, async (req, res) => {
  try {
    const persons = await query(`
      SELECT p.id, p.uid, p.first_name, p.last_name, p.address, p.appt,
             p.phone, p.email, p.active, d.name AS dept_name, d.zk_number AS dept_number
      FROM persons p
      LEFT JOIN departments d ON d.id = p.dept_id
      ORDER BY p.last_name, p.first_name
    `);
    const ids = persons.map(p => p.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const tokens = await query(
        `SELECT * FROM tokens WHERE person_id IN (${ph}) ORDER BY id`, ids);
      const rules = await query(
        `SELECT ar.person_id, d.name AS door_name, s.name AS schedule_name
         FROM access_rules ar
         JOIN doors d     ON d.id = ar.door_id
         JOIN schedules s ON s.id = ar.schedule_id
         WHERE ar.person_id IN (${ph})`,
        ids
      );
      const byPerson = {};
      for (const t of tokens) (byPerson[t.person_id] = byPerson[t.person_id] || []).push(t);
      for (const r of rules)  (byPerson[r.person_id] = byPerson[r.person_id] || []).push(r);
      for (const p of persons) {
        const rows = byPerson[p.id] || [];
        p.tokens = rows.filter(r => r.number != null);
        p.access = rows.filter(r => r.door_name != null);
      }
    } else {
      for (const p of persons) { p.tokens = []; p.access = []; }
    }
    const fmt = String(req.query.format || '').toLowerCase();
    const rows = fmt === 'zk' ? persons.flatMap(personToZkRows) : persons.flatMap(personToRows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="${fmt === 'zk' ? 'personnel-zk-export.csv' : 'personnel-export.csv'}"`);
    res.send(fmt === 'zk' ? toZkCSV(rows) : toCSV(rows));
  } catch (err) {
    console.error('[Persons] GET /export:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/persons/next-uid?dept_id=N  (or ?prefix=XXX)
// Next uid for a department prefix, e.g. EX1-032. Used by the New-person form.
router.get('/next-uid', requireAuth, async (req, res) => {
  const uid = await nextUidForDepartment({ deptId: req.query.dept_id, prefix: req.query.prefix });
  if (!uid) return res.status(400).json({ error: 'That department has no uid prefix set' });
  res.json({ uid });
});

// POST /api/persons/import — bulk create / update personnel from CSV.
// Body: { csv: "<file text>" }. Returns a report with per-row errors; a bad
// row never aborts the rest of the file. People are matched by `uid` (create
// if missing, update fields if present). Cards are added when not already on
// the person; `doors` replaces the person's access rules when non-empty.
router.post('/import', requireAuth, async (req, res) => {
  const { csv, autoMap, uidMap, uidMapCsv, dryRun, allowUnmapped } = req.body || {};
  if (!csv || !String(csv).trim()) {
    return res.status(400).json({ error: 'csv (file text) is required' });
  }
  try {
    const rows = parseCSV(csv);
    if (!rows.length) return res.status(400).json({ error: 'No data rows found in CSV' });

    // UID mapping: autoMap=true derives the ZK unit/contractor scheme from the
    // rows (see lib/zkUidMap.js); uidMap={old:new} overrides with an explicit
    // map. Rows sharing a mapped uid merge into one person with many cards.
    let uidMapUsed = null;
    if (autoMap) uidMapUsed = autoUidMap(rows);
    else if (uidMap && typeof uidMap === 'object') uidMapUsed = uidMap;

    // Operator-supplied mapping file (old Personnel ID -> new ID); beats autoMap.
    let mapErrors = [];
    if (uidMapCsv && String(uidMapCsv).trim()) {
      const m = parseUidMapCsv(uidMapCsv);
      uidMapUsed = { ...(uidMapUsed || {}), ...m.map };
      mapErrors = m.errors;
    }

    // Old ZK rows whose pin or card is already in AXSYS belong to the person who
    // holds it (the uid there is the dwelling-based Personnel ID). This wins over
    // autoMap/uidMap, so re-importing an old export never splits or duplicates people.
    const existingTokens = await query(
      'SELECT t.pin, t.number, p.uid FROM tokens t JOIN persons p ON p.id = t.person_id');
    const matched = existingUidMap(rows, existingTokens);
    if (Object.keys(matched).length) uidMapUsed = { ...(uidMapUsed || {}), ...matched };

    const plan = buildPlan(rows, { uidMap: uidMapUsed });
    const { layout, errors } = plan;
    errors.push(...mapErrors);
    let persons = plan.persons;
    // Old numeric Personnel IDs with no dwelling ID are NOT imported as numeric-ID
    // people; they are listed so each can be given a uid (uidMap) first.
    const split = layout === 'zk' && !allowUnmapped ? splitUnmapped(persons) : { ok: persons, unmapped: [] };
    persons = split.ok;
    for (const u of split.unmapped) {
      errors.push({ row: -1, message: `Old Personnel ID ${u.uid} (${[u.first_name, u.last_name].filter(Boolean).join(' ') || 'no name'}) has no dwelling ID - not imported; add it to uidMap` });
    }
    const report = { layout, uidMapped: !!uidMapUsed, created: 0, updated: 0, tokens_added: 0, errors };
    if (uidMapUsed) report.uidMapCount = Object.keys(uidMapUsed).length;
    report.matchedExisting = Object.keys(matched).length;
    report.unmapped = split.unmapped.map(u => ({
      oldId: u.uid, name: [u.first_name, u.last_name].filter(Boolean).join(' '),
      department: u.department, cards: (u.tokens || []).map(t => t.number),
    }));

    // Dry run: report the plan + old→new mapping without writing anything, so
    // the operator can review unit merges / staff numbering before committing.
    if (dryRun) {
      report.persons = persons.map(p => ({
        uid: p.uid, first_name: p.first_name, last_name: p.last_name,
        department: p.department, card_count: (p.tokens || []).length,
        cards: (p.tokens || []).map(t => ({ number: t.number, pin: t.pin || null })),
      }));
      report.uidMap = uidMapUsed;
      return res.json(report);
    }

    // Lookup maps (loaded once).
    const depts = await query('SELECT id, name FROM departments');
    const deptByName = new Map(depts.map(d => [d.name.toLowerCase(), d.id]));
    const doorRows = await query('SELECT id, name FROM doors');
    const doorByName = new Map(doorRows.map(d => [d.name.toLowerCase(), d.id]));
    const schedRows = await query('SELECT id, name FROM schedules');
    const schedByName = new Map(schedRows.map(s => [s.name.toLowerCase(), s.id]));
    const defaultSched = schedRows.find(s => s.name.toLowerCase() === '24 / 7')
      || schedRows[0];

    // Duplicate-pin guard: a pin you supply must be unique across the file and
    // against every existing pin (the board keys its user table by pin).
    const pinRows = await query('SELECT id, person_id, pin, number FROM tokens WHERE pin IS NOT NULL');
    const dbPins = new Set(pinRows.map(r => Number(r.pin)));
    const pinOwner = new Map(pinRows.map(r => [Number(r.pin), r])); // pin -> existing token
    const seenPins = new Map(); // pin -> uid, within this file

    // Cross-file duplicate-card guard (policy is app-level, so catch here).
    const seenCards = new Map(); // number -> uid
    for (const p of persons) {
      for (const t of p.tokens || []) {
        if (seenCards.has(t.number)) {
          errors.push({ row: -1, message: `Card ${t.number} is on both ${seenCards.get(t.number)} and ${p.uid} — second row skipped` });
        } else {
          seenCards.set(t.number, p.uid);
        }
      }
    }

    // People matched to an existing AXSYS person by pin/card keep their converted
    // details: the old row may only ADD missing cards, never overwrite name,
    // apartment or department.
    const keepUids = new Set(Object.values(matched));
    report.kept = 0;

    for (const p of persons) {
      const existing = await query('SELECT id FROM persons WHERE uid = ?', [p.uid]);
      // Old-export rows describe credentials, not people: an existing person only
      // gains missing cards, and keeps their converted name/apartment/department.
      const keep = existing.length > 0 && (keepUids.has(p.uid) || layout === 'zk');
      // Department (auto-create if the name is new).
      let deptId = null;
      if (p.department && !keep) {
        const key = p.department.toLowerCase();
        if (!deptByName.has(key)) {
          const r = await execute('INSERT INTO departments (name) VALUES (?)', [p.department]);
          deptId = Number(r.insertId);
          deptByName.set(key, deptId);
        } else {
          deptId = deptByName.get(key);
        }
      }

      // Resolve door names → ids (unknown doors are reported, not fatal).
      const doorIds = [];
      for (const name of p.doors) {
        const id = doorByName.get(name.toLowerCase());
        if (id) doorIds.push(id);
        else errors.push({ row: -1, message: `uid ${p.uid}: door "${name}" not found — skipped` });
      }

      // Resolve schedule (default 24 / 7).
      let schedId = defaultSched ? defaultSched.id : null;
      if (p.schedule) {
        const key = p.schedule.toLowerCase();
        if (schedByName.has(key)) schedId = schedByName.get(key);
        else errors.push({ row: -1, message: `uid ${p.uid}: schedule "${p.schedule}" not found — using 24 / 7` });
      }

      // Create or update the person.
      let personId;
      if (existing.length && keep) {
        personId = existing[0].id;
        report.kept++;
      } else if (existing.length) {
        personId = existing[0].id;
        await execute(
          `UPDATE persons SET first_name=?, last_name=?, appt=?, address=?, phone=?, email=?, dept_id=?, active=? WHERE id=?`,
          [p.first_name, p.last_name, p.appt || null, p.address || null,
           p.phone || null, p.email || null, deptId, p.active, personId]
        );
        report.updated++;
      } else {
        const r = await execute(
          `INSERT INTO persons (uid, first_name, last_name, appt, address, phone, email, dept_id, active)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [p.uid, p.first_name, p.last_name, p.appt || null, p.address || null,
           p.phone || null, p.email || null, deptId, p.active]
        );
        personId = Number(r.insertId);
        report.created++;
      }
      // Access rules: when the row lists doors, replace the person's rules.
      if (doorIds.length) {
        await execute('DELETE FROM access_rules WHERE person_id = ?', [personId]);
        for (const did of doorIds) {
          await execute(
            `INSERT INTO access_rules (person_id, door_id, schedule_id, access_level)
             VALUES (?,?,?,?)`,
            [personId, did, schedId, 'Level 1 – General']
          );
        }
      }

      // Tokens: add cards the person does not already have.
      const existingTokens = await query('SELECT number FROM tokens WHERE person_id = ?', [personId]);
      const have = new Set(existingTokens.map(t => t.number));
      for (const t of p.tokens || []) {
        if (have.has(t.number)) continue;
        const err = await validateTokenForSave(t.type, t.number, 0);
        if (err) { errors.push({ row: -1, message: `uid ${p.uid}: ${err}` }); continue; }
        // Per-card pin: carry the pin you supply (must be unique), else leave it
        // NULL so tokenPin() allocates the next free one above the highest.
        let pin = null;
        if (t.pin != null && String(t.pin).trim() !== '') {
          pin = Number(t.pin);
          if (seenPins.has(pin)) {
            errors.push({ row: -1, message: `uid ${p.uid}: pin ${pin} already used by ${seenPins.get(pin)} in this file — card ${t.number} skipped` });
            continue;
          }
          if (dbPins.has(pin)) {
            // Same pin already on THIS person with a different card = the fob was
            // re-issued under the same Personnel ID: record the new card number on
            // that card. Database only; nothing is sent to the boards.
            const owner = pinOwner.get(pin);
            if (layout === 'zk' && owner && Number(owner.person_id) === Number(personId)) {
              const dupe = await validateTokenForSave(t.type, t.number, owner.id);
              if (dupe) { errors.push({ row: -1, message: `uid ${p.uid}: ${dupe}` }); continue; }
              await execute('UPDATE tokens SET number = ? WHERE id = ?', [t.number, owner.id]);
              have.add(t.number);
              seenPins.set(pin, p.uid);
              report.cards_replaced = (report.cards_replaced || 0) + 1;
              continue;
            }
            errors.push({ row: -1, message: `uid ${p.uid}: pin ${pin} is already in use by another person — card ${t.number} skipped` });
            continue;
          }
        }
        const r = await execute(
          `INSERT INTO tokens (person_id, pin, type, label, number, facility_code, status, pin_password)
           VALUES (?,?,?,?,?,?,?,?)`,
          [personId, pin, t.type, t.label || null,
           t.number, t.facility_code || null, t.status, t.pin_password || null]
        );
        if (pin != null) { seenPins.set(pin, p.uid); dbPins.add(pin); }
        have.add(t.number);
        report.tokens_added++;
        if (t.status === 'active') {
          bg(pushCard(personId, Number(r.insertId), t.number), `push ${t.number}`);
        }
      }
      // After the cards, because remembered groups go back onto them by card number.
      try {
        const rs = await restoreAccess({ query }, personId, p.uid, { withRules: !doorIds.length });
        if (rs.groups || rs.rules) { report.accessRestored = (report.accessRestored || 0) + 1; }
      } catch (e) { console.error('[Persons] restore access:', e.message); }
    }

    await audit(req, 'Imported personnel',
      `${report.created} created, ${report.updated} updated, ${report.tokens_added} cards, ${report.cards_replaced || 0} replaced`);
    res.json(report);
  } catch (err) {
    console.error('[Persons] POST /import:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/persons/:id ──────────────────────────────────────
// ── Clear personnel (keeps access setup; remembers each person's access by ID) ──
router.get('/clear/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [c] = await query('SELECT COUNT(*) AS n FROM persons');
    const [t] = await query('SELECT COUNT(*) AS n FROM tokens');
    const [s] = await query('SELECT COUNT(*) AS n FROM person_access_snapshot');
    res.json({ persons: Number(c.n), cards: Number(t.n), remembered: Number(s.n), confirm: CONFIRM_WORD });
  } catch (err) { console.error('[Persons] clear preview:', err); res.status(500).json({ error: 'Database error' }); }
});

router.post('/clear', requireAuth, requireAdmin, async (req, res) => {
  if (req.body?.confirm !== CONFIRM_WORD) return res.status(400).json({ error: `Type ${CONFIRM_WORD} to confirm` });
  try {
    const out = await transaction(async conn => {
      const persons = await conn.query('SELECT id, uid FROM persons');
      const groups  = await conn.query(
        `SELECT t.person_id, t.number AS card, m.group_id FROM ${MEMBERSHIP} m JOIN tokens t ON t.id = m.token_id ORDER BY t.id, m.group_id`);
      const rules   = await conn.query('SELECT person_id, door_id, schedule_id, access_level FROM access_rules WHERE person_id IS NOT NULL');
      const snaps = buildSnapshots(persons, groups, rules);
      for (const s of snaps) {
        await conn.query(
          'REPLACE INTO person_access_snapshot (uid, groups_json, rules_json) VALUES (?,?,?)',
          [s.uid, JSON.stringify(s.groups), JSON.stringify(s.rules)]);
      }
      await conn.query('DELETE FROM persons');
      return { removed: persons.length, remembered: snaps.length };
    });
    await audit(req, 'Cleared personnel', `${out.removed} people removed, access remembered for ${out.remembered} (database only; boards untouched)`);
    res.json({ ok: true, ...out });
  } catch (err) { console.error('[Persons] clear:', err); res.status(500).json({ error: 'Database error' }); }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const rows = await query(`
      SELECT p.*, d.name AS dept_name
      FROM persons p LEFT JOIN departments d ON d.id = p.dept_id
      WHERE p.id = ?`, [req.params.id]);

    if (!rows.length) return res.status(404).json({ error: 'Not found' });

    const person  = rows[0];
    person.tokens = await query(
      `SELECT t.*, g.name AS group_name, g.color AS group_color
       FROM tokens t LEFT JOIN access_groups g ON g.id = t.group_id
       WHERE t.person_id = ?`, [person.id]);
    // Attach the full set of access groups per card
    const tids = person.tokens.map(t => t.id);
    if (tids.length) {
      const cg = await query(
        `SELECT cg.token_id, g.* FROM card_groups cg
         JOIN access_groups g ON g.id = cg.group_id
         WHERE cg.token_id IN (${tids.map(() => '?').join(',')}) ORDER BY g.name`, tids);
      const byToken = {};
      for (const row of cg) (byToken[row.token_id] = byToken[row.token_id] || []).push(row);
      for (const t of person.tokens) t.groups = byToken[t.id] || [];
    } else {
      for (const t of person.tokens) t.groups = [];
    }
    person.access = await query(`
      SELECT ar.*, d.name AS door_name, s.name AS schedule_name, s.color AS schedule_color
      FROM access_rules ar
      JOIN doors d     ON d.id = ar.door_id
      JOIN schedules s ON s.id = ar.schedule_id
      WHERE ar.person_id = ?`, [person.id]);

    res.json(person);
  } catch (err) {
    console.error('[Persons] GET /:id:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Validate a token against the active Wiegand format and the duplicate-card
// policy before it is persisted (and pushed to the boards). Returns an error
// message or null. Also used by enrolment captures, which all save through
// this API.
async function validateTokenForSave(type, number, excludeTokenId) {
  const rangeError    = await validateTokenNumber(type, number);
  if (rangeError) return rangeError;
  const duplicateError = await checkDuplicatePolicy(type, number, excludeTokenId);
  return duplicateError;
}

// ── POST /api/persons ─────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  const { first_name, last_name, address, appt, phone, email, dept_id, tokens = [], access = [] } = req.body;
  let uid = String(req.body.uid || '').trim();
  const autoUid = !uid;

  if (!first_name || !last_name) {
    return res.status(400).json({ error: 'first_name and last_name required' });
  }

  try {
    // The Add-person form sends no uid: it is numbered from the department's prefix
    // here, at save time, so a cancelled form never uses up a number.
    if (autoUid) {
      uid = await nextUidForDepartment({ deptId: dept_id });
      if (!uid) {
        return res.status(400).json({ error: dept_id
          ? 'This department has no Person ID prefix. Set one under System → Departments.'
          : 'Choose a department: the Person ID is numbered from it.' });
      }
    }
    // Validate every token before any rows are written (range + duplicate policy,
    // including duplicates within this request's own token list).
    const seen = new Set();
    // Board pin (ZK id): a supplied pin must be unique in this request and in the DB.
    const dbPins = new Set(
      (await query('SELECT pin FROM tokens WHERE pin IS NOT NULL')).map(r => Number(r.pin))
    );
    const seenPins = new Set();
    for (const t of tokens) {
      const err = await validateTokenForSave(t.type, t.number, 0) || await reusedNumberError(t.number);
      if (err) return res.status(400).json({ error: err });
      if (['card','fob','vehicle','mobile'].includes(t.type)) {
        const key = String(t.number || '').trim();
        if (key && seen.has(key)) {
          return res.status(400).json({ error: `Duplicate card number ${t.number} within this person's tokens` });
        }
        seen.add(key);
      }
      if (t.pin != null && String(t.pin).trim() !== '') {
        const pin = Number(t.pin);
        if (seenPins.has(pin) || dbPins.has(pin)) {
          return res.status(409).json({ error: `Board pin ${t.pin} is already in use` });
        }
        seenPins.add(pin);
      }
    }

    const insertPerson = () => transaction(async conn => {
      const ins = await conn.query(
        `INSERT INTO persons (uid, first_name, last_name, address, appt, phone, email, dept_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [uid, first_name, last_name, address || null, appt || null, phone || null, email || null, dept_id || null]
      );
      const personId = Number(ins.insertId);

      const tokenIds = [];
      for (const t of tokens) {
        const tr = await conn.query(
          `INSERT INTO tokens (person_id, pin, type, label, number, facility_code, status, issued_date, expiry_date, pin_password)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [personId, t.pin ? Number(t.pin) : null, t.type, t.label || null, t.number,
           t.facility_code || null, t.status || 'active', t.issued_date || null, t.expiry_date || null,
           t.pin_password || null]
        );
        const tokenId = Number(tr.insertId);
        tokenIds.push(tokenId);
        if (t.group_ids && t.group_ids.length) await replaceTokenGroups(conn, tokenId, t.group_ids);
      }

      for (const a of access) {
        await conn.query(
          `INSERT INTO access_rules (person_id, door_id, schedule_id, access_level) VALUES (?, ?, ?, ?)`,
          [personId, a.door_id, a.schedule_id, a.access_level || 'Level 1 – General']
        );
      }

      await restoreAccess(conn, personId, uid);
      return { personId, tokenIds };
    });
    // Someone else saved a person with the same new number a moment earlier: take the next one.
    let result;
    for (let attempt = 1; ; attempt++) {
      try { result = await insertPerson(); break; }
      catch (err) {
        if (!(autoUid && err.code === 'ER_DUP_ENTRY' && /uid/i.test(err.message || '') && attempt < 5)) throw err;
        uid = await nextUidForDepartment({ deptId: dept_id });
      }
    }

    // Push any assigned cards to the boards (after the transaction commits).
    tokens.forEach((t, i) => {
      if ((t.status || 'active') === 'active' && t.number && result.tokenIds[i]) {
        bg(pushCard(result.personId, result.tokenIds[i], t.number), `push ${t.number}`);
      }
    });

    await audit(req, 'Added person', `${first_name} ${last_name} (${uid})`);
    res.status(201).json({ id: result.personId, uid });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'UID already exists' });
    }
    console.error('[Persons] POST /:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── PUT /api/persons/:id ──────────────────────────────────────
router.put('/:id', requireAuth, async (req, res) => {
  const { first_name, last_name, address, appt, phone, email, dept_id, active } = req.body;
  const id = req.params.id;

  try {
    await execute(
      `UPDATE persons SET first_name=?, last_name=?, address=?, appt=?, phone=?, email=?, dept_id=?, active=?,
       updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [first_name, last_name, address || null, appt || null, phone || null, email || null,
       dept_id || null, active !== undefined ? active : 1, id]
    );
    await audit(req, 'Edited person', `${first_name} ${last_name} (id:${id})`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Persons] PUT /:id:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── DELETE /api/persons/:id ───────────────────────────────────
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT first_name, last_name, uid FROM persons WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const p = rows[0];
    await execute('DELETE FROM persons WHERE id = ?', [req.params.id]);
    await audit(req, 'Deleted person', `${p.first_name} ${p.last_name} (${p.uid})`);
    res.json({ ok: true });
    require('../lib/syncApply').requestSync('person deleted');   // their cards come off the boards
  } catch (err) {
    console.error('[Persons] DELETE /:id:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── POST /api/persons/:id/tokens ──────────────────────────────
router.post('/:id/tokens', requireAuth, async (req, res) => {
  const { type, label, number, facility_code, status, issued_date, expiry_date, group_ids, pin } = req.body;
  const override = req.body.schedule_override_id ? Number(req.body.schedule_override_id) : null;
  if (!type || !number) return res.status(400).json({ error: 'type and number required' });
  try {
    const err = await validateTokenForSave(type, number, 0) || await reusedNumberError(number);
    if (err) return res.status(400).json({ error: err });

    // Board pin (ZK id): if supplied it must be unique.
    if (pin != null && String(pin).trim() !== '') {
      const used = await query('SELECT id FROM tokens WHERE pin = ? LIMIT 1', [Number(pin)]);
      if (used.length) return res.status(409).json({ error: `Board pin ${pin} is already in use` });
    }

    const tokenId = await transaction(async conn => {
      const r = await conn.query(
        `INSERT INTO tokens (person_id, pin, type, label, number, facility_code, status, issued_date, expiry_date, pin_password, schedule_override_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.params.id, pin ? Number(pin) : null, type, label || null, number,
         facility_code || null, status || 'active', issued_date || null, expiry_date || null,
         req.body.pin_password || null, override]
      );
      const id = Number(r.insertId);
      if (group_ids && group_ids.length) await replaceTokenGroups(conn, id, group_ids);
      return id;
    });
    await audit(req, 'Assigned token', `${type} ${number} → person id:${req.params.id}`);
    res.status(201).json({ id: tokenId });
    // Push the card to the boards the person has access to.
    if ((status || 'active') === 'active') {
      bg(pushCard(req.params.id, tokenId, number), `push ${number}`);
    }
  } catch (err) {
    console.error('[Persons] POST /:id/tokens:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/persons/:id/tokens/:tid ─────────────────────────
router.put('/:id/tokens/:tid', requireAuth, async (req, res) => {
  const { type, label, number, facility_code, status, issued_date, expiry_date, group_ids, pin_password, pin } = req.body;
  try {
    const override = req.body.schedule_override_id ? Number(req.body.schedule_override_id) : null;
    const old = await query('SELECT number, status, issued_date, expiry_date, pin_password, pin, schedule_override_id FROM tokens WHERE id=? AND person_id=?',
      [req.params.tid, req.params.id]);
    if (!old.length) return res.status(404).json({ error: 'Token not found' });
    const prev = old[0];

    // Range / duplicate checks apply when the card number changes.
    if (number !== prev.number) {
      const err = await validateTokenForSave(type, number, req.params.tid) || await reusedNumberError(number);
      if (err) return res.status(400).json({ error: err });
    }

    // Board pin (ZK id) never changes after the card is created.
    const newPin = prev.pin;

    const groupSet = ids => [...new Set((ids || []).filter(Boolean).map(Number))].sort((a, b) => a - b).join();
    const groupsChanged = !!group_ids && groupSet(group_ids) !==
      groupSet((await query('SELECT group_id FROM card_groups WHERE token_id=?', [req.params.tid])).map(r => r.group_id));

    await transaction(async conn => {
      await conn.query(
        `UPDATE tokens SET type=?, label=?, number=?, facility_code=?, status=?, issued_date=?, expiry_date=?, pin_password=?, pin=?, schedule_override_id=?,
         updated_at=CURRENT_TIMESTAMP WHERE id=? AND person_id=?`,
        [type, label || null, number, facility_code || null, status,
         issued_date || null, expiry_date || null, pin_password || null, newPin, override, req.params.tid, req.params.id]
      );
      if (group_ids) await replaceTokenGroups(conn, req.params.tid, group_ids);
    });
    await audit(req, 'Edited token', `Token id:${req.params.tid}`);
    res.json({ ok: true });
    if (groupsChanged || String(prev.schedule_override_id || '') !== String(override || '')) require('../lib/syncApply').requestSync('card changed');

    // Keep the boards' whitelist in step with the change.
    const newStatus = status || prev.status;
    const personId  = req.params.id;
    const tokenId   = Number(req.params.tid);
    const validityChanged = String(prev.issued_date || '') !== String(issued_date || '') ||
                            String(prev.expiry_date || '') !== String(expiry_date || '');
    const pinChanged = String(newPin ?? '') !== String(prev.pin ?? '');
    if (number !== prev.number || pinChanged) {
      // Remove the OLD pin's board user (prev.pin) before pushing the new card.
      if (prev.status === 'active') bg(deleteCard(personId, tokenId, prev.pin), `remove old card of token ${tokenId}`);
      if (newStatus === 'active')  bg(pushCard(personId, tokenId, number), `push ${number}`);
    } else if (prev.status === 'active' && newStatus !== 'active') {
      bg(deleteCard(personId, tokenId), `deactivate token ${tokenId}`);
    } else if (prev.status !== 'active' && newStatus === 'active') {
      bg(pushCard(personId, tokenId, number), `reactivate ${number}`);
    } else if (newStatus === 'active' && validityChanged) {
      // Expiry/validity changed on a live card — rewrite the board window.
      bg(pushCard(personId, tokenId, number), `update validity of ${number}`);
    }
  } catch (err) {
    console.error('[Persons] PUT /:id/tokens/:tid:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/persons/:id/tokens/:tid/replace-card ──────────
// A lost or broken fob: the same card record gets a new card number. The board pin, access groups,
// hours override, label and dates all stay exactly as they are; the boards swap the old card for the new one.
router.post('/:id/tokens/:tid/replace-card', requireAuth, async (req, res) => {
  try {
    const number = String(req.body.number || '').trim();
    if (!number) return res.status(400).json({ error: 'Card number is required' });
    const old = await query('SELECT type, number, status FROM tokens WHERE id=? AND person_id=?', [req.params.tid, req.params.id]);
    if (!old.length) return res.status(404).json({ error: 'Card not found' });
    const prev = old[0];
    if (number === String(prev.number)) return res.status(400).json({ error: 'That is already this card\'s number' });
    const err = await validateTokenForSave(prev.type, number, req.params.tid) || await reusedNumberError(number);
    if (err) return res.status(400).json({ error: err });
    await execute('UPDATE tokens SET number=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND person_id=?', [number, req.params.tid, req.params.id]);
    await audit(req, 'Replaced card', `Token id:${req.params.tid} ${prev.number} -> ${number}`);
    res.json({ ok: true });
    if (prev.status === 'active') bg(pushCard(req.params.id, Number(req.params.tid), number), `replace card ${prev.number} -> ${number}`);
  } catch (err) {
    console.error('[Persons] POST /:id/tokens/:tid/replace-card:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/persons/:id/tokens/:tid ──────────────────────
router.delete('/:id/tokens/:tid', requireAuth, async (req, res) => {
  try {
    await execute('DELETE FROM tokens WHERE id=? AND person_id=?', [req.params.tid, req.params.id]);
    await audit(req, 'Deleted token', `Token id:${req.params.tid} from person id:${req.params.id}`);
    res.json({ ok: true });
    // Remove the card from every C3-400 board (idempotent).
    bg(deleteCard(req.params.id, Number(req.params.tid)), `delete token ${req.params.tid}`);
  } catch (err) {
    console.error('[Persons] DELETE /:id/tokens/:tid:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/persons/:id/access ──────────────────────────────
router.post('/:id/access', requireAuth, async (req, res) => {
  const { door_id, schedule_id, access_level } = req.body;
  if (!door_id || !schedule_id) return res.status(400).json({ error: 'door_id and schedule_id required' });
  try {
    const r = await execute(
      `INSERT INTO access_rules (person_id, door_id, schedule_id, access_level) VALUES (?, ?, ?, ?)`,
      [req.params.id, door_id, schedule_id, access_level || 'Level 1 – General']
    );
    await audit(req, 'Added access rule', `Door:${door_id} Schedule:${schedule_id} → person id:${req.params.id}`);
    res.status(201).json({ id: Number(r.insertId) });
    // Make sure the person's cards are on the board behind this door.
    bg(pushTokensToDevice(req.params.id, door_id), `push to door ${door_id}`);
  } catch (err) {
    console.error('[Persons] POST /:id/access:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── DELETE /api/persons/:id/access/:rid ──────────────────────
router.delete('/:id/access/:rid', requireAuth, async (req, res) => {
  try {
    await execute('DELETE FROM access_rules WHERE id=? AND person_id=?', [req.params.rid, req.params.id]);
    await audit(req, 'Removed access rule', `Rule id:${req.params.rid} from person id:${req.params.id}`);
    res.json({ ok: true });
    require('../lib/syncApply').requestSync('access rule removed');
  } catch (err) {
    console.error('[Persons] DELETE /:id/access/:rid:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
