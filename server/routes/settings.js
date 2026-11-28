'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

// ── Validation helpers (also used by routes/persons.js) ─────────────────────
// A Wiegand transmission is bit_count bits wide; when facility codes are not
// used (facility_bits = 0, the AXSYS default) the whole transmission IS the
// card number. The valid decimal range is therefore 0 .. 2^card_bits - 1,
// where card_bits = bit_count - facility_bits.

// Return the active format: the one pointed at by app_settings.wiegand_format_id,
// falling back to the is_default row, then to a built-in 26-bit default.
async function getActiveFormat() {
  const rows = await query(`
    SELECT wf.*,
      (SELECT CAST(setting_value AS UNSIGNED) FROM app_settings
       WHERE setting_key = 'wiegand_format_id') AS active_id
    FROM wiegand_formats wf
    ORDER BY (wf.id = (SELECT CAST(setting_value AS UNSIGNED) FROM app_settings
                       WHERE setting_key = 'wiegand_format_id')) DESC,
             wf.is_default DESC
    LIMIT 1`);
  if (rows.length) return rows[0];
  return { id: 0, name: '26-bit Wiegand', bit_count: 26, facility_bits: 0, card_bits: 26 };
}

async function getParameter(key, fallback = null) {
  const rows = await query('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return rows.length ? rows[0].setting_value : fallback;
}

function cardBitsOf(f) {
  return Math.max(0, Number(f.bit_count || 0) - Number(f.facility_bits || 0));
}

/**
 * Validate a token number against the active Wiegand format.
 * Returns an error message, or null when the value is acceptable.
 * Only board-pushed types (card/fob/vehicle) with decimal values are checked;
 * PINs, mobile/biometric IDs and non-numeric values skip range validation.
 */
async function validateTokenNumber(type, number) {
  if (!['card', 'fob', 'vehicle'].includes(type)) return null;
  if (number == null || String(number).trim() === '') return null;
  const str = String(number).trim();
  if (!/^\d+$/.test(str)) return null; // not a decimal card value — nothing to range-check
  const fmt = await getActiveFormat();
  const bits = cardBitsOf(fmt);
  const maxCard = 2 ** bits - 1;
  if (Number(str) > maxCard) {
    return `Card number ${str} is out of range for the active "${fmt.name}" format ` +
      `(${bits} card bits → max ${maxCard.toLocaleString()}). ` +
      `Check System > Wiegand Format.`;
  }
  return null;
}

/**
 * Enforce the duplicate-card policy for board-pushed token types.
 * Returns an error message when the policy is 'reject' and the number is
 * already assigned to another token, otherwise null.
 */
async function checkDuplicatePolicy(type, number, excludeTokenId = 0) {
  if (!['card', 'fob', 'vehicle'].includes(type)) return null;
  if (number == null || String(number).trim() === '') return null;
  const policy = await getParameter('duplicate_card_policy', 'reject');
  if (policy !== 'reject') return null;
  const rows = await query(
    `SELECT t.id, p.first_name, p.last_name
     FROM tokens t
     JOIN persons p ON p.id = t.person_id
     WHERE t.number = ? AND t.type IN ('card','fob','vehicle') AND t.id <> ?
     LIMIT 1`,
    [String(number).trim(), Number(excludeTokenId) || 0]
  );
  if (rows.length) {
    const o = rows[0];
    return `Card number ${number} is already issued to ${o.first_name} ${o.last_name} ` +
      `(token #${o.id}). Allow duplicates in System > Parameters to override.`;
  }
  return null;
}

// ── Schedule helpers (used by routes/persons.js and routes/schedules.js) ────
// AXSYS schedules store one window per day in the `days` JSON:
//   {"Mon":{"enabled":true,"start":"08:00","end":"18:00"}, ...}
// The C3-400 maps these onto its timezone table (3 slots per day). A schedule
// enabled 00:00–23:59 every day is the board's built-in timezone 1 (24/7).

const DAY_KEYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dayCfg(days, key) {
  const d = days || {};
  return d[key] || d[key.toLowerCase()] || d[key.toUpperCase()] || null;
}

// True when every day is enabled 00:00–23:59 (24/7 — board timezone 1).
function isFullTimeSchedule(days) {
  return DAY_KEYS.every(k => {
    const c = dayCfg(days, k);
    return c && c.enabled && c.start === '00:00' && c.end === '23:59';
  });
}

// ── Routes ───────────────────────────────────────────────────────────────────

// GET /api/settings — formats + parameters in one call (System screen).
router.get('/', requireAuth, async (req, res) => {
  try {
    const formats    = await query('SELECT * FROM wiegand_formats ORDER BY bit_count, name');
    const paramRows  = await query('SELECT setting_key, setting_value FROM app_settings ORDER BY setting_key');
    const parameters = {};
    for (const r of paramRows) parameters[r.setting_key] = r.setting_value;
    res.json({ formats, parameters });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/settings/formats — add a Wiegand format (admin)
router.post('/formats', requireAuth, requireAdmin, async (req, res) => {
  const name          = String(req.body.name || '').trim();
  const bit_count     = Math.max(1, parseInt(req.body.bit_count, 10) || 26);
  const facility_bits = Math.max(0, parseInt(req.body.facility_bits, 10) || 0);
  const default_facility = req.body.default_facility || null;
  if (!name) return res.status(400).json({ error: 'name required' });
  if (facility_bits >= bit_count) {
    return res.status(400).json({ error: 'facility_bits must be less than bit_count' });
  }
  const card_bits = bit_count - facility_bits;
  try {
    const r = await execute(
      `INSERT INTO wiegand_formats (name, bit_count, facility_bits, card_bits, default_facility)
       VALUES (?, ?, ?, ?, ?)`,
      [name, bit_count, facility_bits, card_bits, default_facility]
    );
    await audit(req, 'Added Wiegand format', `${name} (${bit_count}-bit)`);
    res.status(201).json({ id: Number(r.insertId) });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A format with that name already exists' });
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/settings/formats/:id — update a format (admin)
router.put('/formats/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  try {
    const rows = await query('SELECT * FROM wiegand_formats WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Format not found' });
    const old = rows[0];

    const name          = req.body.name !== undefined ? String(req.body.name).trim() : old.name;
    const bit_count     = req.body.bit_count     !== undefined ? Math.max(1, parseInt(req.body.bit_count, 10) || 1) : old.bit_count;
    const facility_bits = req.body.facility_bits !== undefined ? Math.max(0, parseInt(req.body.facility_bits, 10) || 0) : old.facility_bits;
    const is_default    = req.body.is_default !== undefined ? (req.body.is_default ? 1 : 0) : old.is_default;
    const default_facility = req.body.default_facility !== undefined ? (req.body.default_facility || null) : old.default_facility;
    if (facility_bits >= bit_count) {
      return res.status(400).json({ error: 'facility_bits must be less than bit_count' });
    }
    const card_bits = bit_count - facility_bits;

    await execute(
      `UPDATE wiegand_formats SET name=?, bit_count=?, facility_bits=?, card_bits=?,
       default_facility=?, is_default=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [name, bit_count, facility_bits, card_bits, default_facility, is_default, id]
    );
    await audit(req, 'Updated Wiegand format', `${name} (id:${id})`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/settings/formats/:id (admin) — refuse to remove the active/default format
router.delete('/formats/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  try {
    const rows = await query('SELECT name, is_default FROM wiegand_formats WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Format not found' });
    if (rows[0].is_default) return res.status(400).json({ error: 'Cannot delete the default format' });

    const activeId = Number(await getParameter('wiegand_format_id', 0));
    if (id === activeId) return res.status(400).json({ error: 'Cannot delete the active format — pick another active format first' });

    await execute('DELETE FROM wiegand_formats WHERE id = ?', [id]);
    await audit(req, 'Deleted Wiegand format', `${rows[0].name} (id:${id})`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/settings/parameters — upsert app parameters (admin).
// Body is a map, e.g. { duplicate_card_policy: 'reject', wiegand_format_id: '2' }.
router.put('/parameters', requireAuth, requireAdmin, async (req, res) => {
  const entries = Object.entries(req.body || {});
  if (!entries.length) return res.status(400).json({ error: 'No parameters supplied' });

  const known = ['duplicate_card_policy', 'wiegand_format_id', 'site_timezone'];
  for (const [key] of entries) {
    if (!known.includes(key)) return res.status(400).json({ error: `Unknown parameter: ${key}` });
  }

  try {
    for (const [key, value] of entries) {
      if (key === 'duplicate_card_policy' && !['reject', 'allow'].includes(value)) {
        return res.status(400).json({ error: 'duplicate_card_policy must be "reject" or "allow"' });
      }
      if (key === 'site_timezone') {
        if (!require('../lib/siteTime').isValidTz(value)) return res.status(400).json({ error: 'site_timezone must be an IANA timezone such as Australia/Sydney' });
      }
      if (key === 'wiegand_format_id') {
        const fmt = await query('SELECT id FROM wiegand_formats WHERE id = ?', [Number(value) || 0]);
        if (!fmt.length) return res.status(400).json({ error: 'wiegand_format_id does not match any format' });
      }
      await execute(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [key, String(value)]
      );
      await audit(req, 'Updated parameter', `${key} = ${value}`);
    }
    require('../lib/siteTime').clearSiteTzCache();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.getActiveFormat   = getActiveFormat;
module.exports.getParameter      = getParameter;
module.exports.validateTokenNumber = validateTokenNumber;
module.exports.checkDuplicatePolicy = checkDuplicatePolicy;
module.exports.isFullTimeSchedule = isFullTimeSchedule;
