'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { getParameter } = require('./settings');
const { zkCall } = require('../adapterClient');
const { encryptSecret, decryptSecret } = require('../lib/passwordVault');

const boardTypes = require('../lib/boardTypes');
const isZkType = boardTypes.isZk;

// The type a create/update may store: a known model, and a supported one unless the
// device already has it (an old row of a model AXSYS cannot drive can still be edited).
function checkType(type, current = null) {
  const t = boardTypes.normType(type);
  if (!t) return { error: `Unknown device type "${type}" (use one of ${boardTypes.ALL_TYPES.join(', ')})` };
  if (!boardTypes.boardType(t).supported && t !== boardTypes.normType(current)) {
    return { error: `${t} devices are not supported yet` };
  }
  return { type: t };
}

// Controller serial number (printed on the board sticker, e.g. DGD0000000000000001).
// Blank = unset; the adapter then falls back to the CONTROLLERS entry.
function cleanSerial(v) {
  const t = String(v == null ? '' : v).trim();
  return t ? t.slice(0, 50) : null;
}

// Per-device parameter overrides storable in devices.wiegand_params.
// Each key mirrors a global app_settings parameter; a device value overrides
// the global one for cards pushed to that controller.
const KNOWN_PARAMS = ['duplicate_card_policy'];

// Normalise a device row so JSON params always come back as an object.
// The board password is stored encrypted at rest (see lib/passwordVault) and
// is a secret: only the hardware adapter (which needs it to open the TCP
// session) gets the plaintext; human users get a flag so the UI can show
// "password set / system default" without exposing the value.
function normalizeDevice(row, isAdapter = false) {
  if (!row) return row;
  let params = row.wiegand_params;
  if (typeof params === 'string') {
    try { params = JSON.parse(params); } catch (_) { params = {}; }
  }
  const hasPassword = !!row.password;
  return {
    ...row,
    password: isAdapter ? decryptSecret(row.password) : '',
    has_password: hasPassword,
    wiegand_params: params || {},
  };
}

// Validate a Wiegand format id against the formats table; null/empty keeps the
// system default. Throws an Error with a .status for the route catch handlers.
async function validFormatId(id) {
  if (id == null || id === '') return null;
  const rows = await query('SELECT id FROM wiegand_formats WHERE id = ?', [Number(id) || 0]);
  if (!rows.length) {
    const err = new Error('wiegand_format_id does not match any format');
    err.status = 400;
    throw err;
  }
  return Number(id);
}

// Build a cleaned params object from the request body. Empty/unknown values are
// dropped so the device inherits the system default for that parameter.
function parseParams(body) {
  const out = {};
  for (const [key, value] of Object.entries(body.wiegand_params || {})) {
    if (value == null || value === '') continue;
    if (!KNOWN_PARAMS.includes(key)) continue;
    if (key === 'duplicate_card_policy' && !['reject', 'allow'].includes(value)) {
      const err = new Error('duplicate_card_policy must be "reject" or "allow"');
      err.status = 400;
      throw err;
    }
    out[key] = value;
  }
  return out;
}

// Push a controller's board-level options (AntiPassback, InterLock) to the
// board. Sent verbatim (no door baseline) so it cannot reset a door's custom
// options. Fire-and-forget; offline boards log and are retried on the next
// edit or replace.
async function pushBoardOptions(deviceId) {
  try {
    const rows = await query('SELECT name, ip, type, anti_passback, interlock FROM devices WHERE id = ?', [deviceId]);
    if (!rows.length || !boardTypes.supports(rows[0].type, 'boardOptions')) return;
    const d = rows[0];
    const res = await zkCall('/board-options', {
      controllerSn: d.name, controllerIp: d.ip,
      options: { AntiPassback: d.anti_passback ? 1 : 0, InterLock: d.interlock ? 1 : 0 },
    });
    if (res.status !== 200) console.error(`[Devices] board options ${d.name} failed (${res.status})`);
  } catch (e) {
    console.error('[Devices] board options push failed:', e.message);
  }
}

// GET /api/devices/alerts — controllers that have been offline longer than OFFLINE_ALERT_MINUTES.
router.get('/alerts', requireAuth, async (req, res) => {
  try { res.json(await require('../lib/offlineAlert').longOffline()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/devices/types — the controller models AXSYS knows and what each can do (lib/boardTypes).
router.get('/types', requireAuth, (req, res) => res.json(boardTypes.publicList()));

router.get('/', requireAuth, async (req, res) => {
  try {
    const rows = await query(`
      SELECT d.*, wf.name AS wiegand_format_name,
             s.checked_at AS sync_checked_at, s.ok AS sync_ok, s.error AS sync_error, s.read_complete AS sync_complete,
             s.board_cards AS sync_board_cards, s.axsys_cards AS sync_axsys_cards,
             s.n_missing AS sync_missing, s.n_extra AS sync_extra, s.n_mismatched AS sync_mismatched, s.n_idle AS sync_idle
      FROM devices d
      LEFT JOIN wiegand_formats wf ON wf.id = d.wiegand_format_id
      LEFT JOIN device_sync s ON s.device_id = d.id
      ORDER BY d.name`);
    const isAdapter = req.user && req.user.username === 'adapter';
    res.json(rows.map(r => normalizeDevice(r, isAdapter)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/devices/sync-map — every door that uses an hours-limited AXSYS schedule, and the board's own schedule number
// chosen for it (null = not chosen yet, so cards on that schedule are left alone by board sync).
router.get('/sync-map', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { isFullTimeSchedule } = require('./settings');
    const rows = await query(
      `SELECT DISTINCT d.id AS door_id, d.door_number, d.name AS door_name, dev.id AS device_id, dev.name AS board, dev.type,
              g.schedule_id, s.name AS schedule_name, s.days, m.board_tz_id
         FROM access_group_doors gd
         JOIN access_groups g ON g.id = gd.group_id
         JOIN doors d ON d.id = gd.door_id
         JOIN devices dev ON dev.id = d.device_id
         JOIN schedules s ON s.id = g.schedule_id
         LEFT JOIN door_schedule_tz m ON m.door_id = d.id AND m.schedule_id = g.schedule_id
        ORDER BY dev.name, d.door_number, s.name`);
    res.json(rows.filter(r => isZkType(r.type) && !/spare/i.test(r.door_name || '') && !isFullTimeSchedule(r.days))
      .map(r => ({ door_id: r.door_id, door_name: r.door_name, board: r.board, schedule_id: r.schedule_id,
                   schedule_name: r.schedule_name, days: r.days, board_tz_id: r.board_tz_id == null ? null : Number(r.board_tz_id) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/devices/sync-map — body { map: { "<door id>:<schedule id>": number | '' } }
router.put('/sync-map', requireAuth, requireAdmin, async (req, res) => {
  try {
    const m = (req.body && req.body.map) || {};
    for (const [key, tz] of Object.entries(m)) {
      const [doorId, schedId] = key.split(':').map(Number);
      if (!doorId || !schedId) continue;
      if (tz === '' || tz == null) { await execute('DELETE FROM door_schedule_tz WHERE door_id = ? AND schedule_id = ?', [doorId, schedId]); continue; }
      const n = Number(tz);
      if (!Number.isInteger(n) || n < 2 || n > 50) return res.status(400).json({ error: `Schedule number ${tz} is not valid (use a number from 2 to 50)` });
      await execute('REPLACE INTO door_schedule_tz (door_id, schedule_id, board_tz_id) VALUES (?, ?, ?)', [doorId, schedId, n]);
    }
    await audit(req, 'Board sync', 'Schedules on doors changed');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, ip, type, door_count, clear, password, anti_passback, interlock } = req.body;
  const serial = cleanSerial(req.body.serial_number);
  if (!name || !ip) return res.status(400).json({ error: 'name and ip required' });
  const checked = checkType(type || boardTypes.DEFAULT_TYPE);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const devType = checked.type;
  try {
    // Set to current default: a new device without an explicit format inherits
    // the system's active Wiegand format.
    const explicit = req.body.wiegand_format_id != null
      ? req.body.wiegand_format_id
      : (Number(await getParameter('wiegand_format_id', 0)) || null);
    const formatId = await validFormatId(explicit);
    const params = parseParams(req.body);
    const r = await execute(
      'INSERT INTO devices (name, ip, type, door_count, serial_number, password, anti_passback, interlock, wiegand_format_id, wiegand_params) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [name, ip, devType, door_count || boardTypes.boardType(devType).doors, serial, encryptSecret(password),
       anti_passback ? 1 : 0, interlock ? 1 : 0, formatId,
       Object.keys(params).length ? JSON.stringify(params) : null]
    );
    const deviceId = Number(r.insertId);

    // ZKBio's "Clear Data in the Device when Adding": wipe the board's user
    // table (event records are kept) at add time. Only ZKTeco controllers
    // support it, and the board must already be in the adapter's CONTROLLERS
    // list and reachable — otherwise the add is rolled back so a device can
    // never exist in a half-cleared state.
    let cleared = null;
    if (clear && boardTypes.supports(devType, 'wipe')) {
      try {
        const result = await zkCall('/clear', { controllerSn: name, controllerIp: ip });
        if (result.status === 200) {
          cleared = (result.body && result.body.cleared != null) ? result.body.cleared : 0;
        } else {
          await execute('DELETE FROM devices WHERE id=?', [deviceId]);
          const msg = (result.body && result.body.error) || `adapter returned HTTP ${result.status}`;
          return res.status(result.status).json({ error: `Clear data failed on ${name}: ${msg}` });
        }
      } catch (e) {
        await execute('DELETE FROM devices WHERE id=?', [deviceId]);
        return res.status(503).json({ error: `Clear data failed on ${name}: adapter unavailable (${e.message})` });
      }
    }
    await audit(req, 'Added device', `${name} (${ip})${cleared != null ? ` — cleared ${cleared} user(s)` : ''}`);
    res.status(201).json({ id: deviceId, cleared });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, ip, type, door_count, status, password, clear_password, anti_passback, interlock } = req.body;
  try {
    const formatId = await validFormatId(req.body.wiegand_format_id ?? null);
    const params = parseParams(req.body);
    // Board password semantics: blank = keep the stored value (so the UI can
    // leave the field empty), clear_password = remove the override (inherit
    // the site-wide ZK_PASSWORD default).
    const rows = await query('SELECT password, serial_number, type FROM devices WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    const checked = checkType(type, rows[0].type);
    if (checked.error) return res.status(400).json({ error: checked.error });
    // A request that does not mention serial_number leaves the stored one alone.
    const serial = req.body.serial_number === undefined ? rows[0].serial_number : cleanSerial(req.body.serial_number);
    const keepExisting = (password == null || password === '') && !clear_password;
    const newPassword = keepExisting ? rows[0].password : (clear_password ? null : encryptSecret(password));
    await execute(
      `UPDATE devices SET name=?, ip=?, type=?, door_count=?, status=?, serial_number=?, password=?,
       anti_passback=?, interlock=?, wiegand_format_id=?, wiegand_params=?,
       updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [name, ip, checked.type, door_count, status || 'offline', serial, newPassword,
       anti_passback ? 1 : 0, interlock ? 1 : 0, formatId,
       Object.keys(params).length ? JSON.stringify(params) : null, req.params.id]
    );
    await audit(req, 'Edited device', name);
    res.json({ ok: true });
    pushBoardOptions(req.params.id);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// GET /api/devices/:id/delete-preview — what deleting this device removes from AXSYS (read-only).
router.get('/:id/delete-preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rows = await query('SELECT name, ip FROM devices WHERE id=?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    const n = async sql => Number((await query(sql, [id]))[0].n) || 0;
    res.json({
      name: rows[0].name, ip: rows[0].ip,
      doors:       await n('SELECT COUNT(*) n FROM doors WHERE device_id=?'),
      readers:     await n('SELECT COUNT(*) n FROM readers r LEFT JOIN doors d ON d.id=r.door_id WHERE r.device_id=? OR d.device_id=' + id),
      groupLinks:  await n('SELECT COUNT(*) n FROM access_group_doors agd JOIN doors d ON d.id=agd.door_id WHERE d.device_id=?'),
      accessRules: await n('SELECT COUNT(*) n FROM access_rules ar JOIN doors d ON d.id=ar.door_id WHERE d.device_id=?'),
      events:      await n('SELECT COUNT(*) n FROM events e WHERE e.device_id=? OR e.door_id IN (SELECT id FROM doors WHERE device_id=' + id + ')'),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/devices/:id?confirm=<exact device name> — removes the device and, through the
// database's cascades, its doors, readers, access-group door links and access rules. Events are
// kept (unlinked). The board itself is not touched. The exact name is required so a stray click
// or a script can't delete a device by accident.
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT name, ip FROM devices WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    if (String(req.query.confirm ?? '') !== rows[0].name) {
      return res.status(400).json({ error: `To delete this device, confirm with its exact name ("${rows[0].name}")` });
    }
    await execute('DELETE FROM devices WHERE id=?', [req.params.id]);
    await audit(req, 'Deleted device', `${rows[0].name} (${rows[0].ip}) id:${req.params.id}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/devices/:id/clear — wipe a board's card data (except the event
// record). The C3-400 equivalent of ZKBio's "Clear Data in the Device" for a
// board that is already configured; useful when the add-time clear was skipped
// or the board was not reachable yet.
router.post('/:id/clear', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT name, ip, type FROM devices WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    const dev = rows[0];
    if (!isZkType(dev.type)) {
      return res.status(400).json({ error: `Clear data is only supported for ZKTeco controllers (${dev.type} is not one)` });
    }
    const result = await zkCall('/clear', { controllerSn: dev.name, controllerIp: dev.ip }, 'POST', 10 * 60 * 1000); // a wipe can take minutes
    if (result.status !== 200) {
      return res.status(result.status).json(result.body || { error: 'Clear data failed' });
    }
    const cleared = (result.body && result.body.cleared != null) ? result.body.cleared : 0;
    const rulesCleared = (result.body && result.body.rulesCleared != null) ? result.body.rulesCleared : 0;
    await audit(req, 'Cleared device data', `${dev.name} (${dev.ip}) — ${cleared} card(s), ${rulesCleared} door rule(s) removed`);
    res.json({ ok: true, cleared, rulesCleared });
  } catch (e) {
    console.error('[Devices] Clear error:', e.message);
    res.status(503).json({ error: `Adapter unavailable: ${e.message}` });
  }
});

// POST /api/devices/:id/replace — ZKBio-style "Replace Board".
// Re-provisions the controller from the AXSYS DB so a replacement board ends up
// configured exactly like the board it replaces: door options (incl. keep-open),
// timezone definitions, and every user (per-card pin + per-door access), then reads
// the cards back to prove they landed.
// Body: { clear?: boolean } — wipe the board's cards and door rules first (default false).
// A full wipe-and-load takes minutes on a busy board, longer than a request should stay open
// (proxies and browsers cut long requests off), so it runs as a background job: this returns
// 202 { job } at once and GET /api/devices/replace-jobs/:job reports progress and, when done,
// the per-step report.
const replaceJobs = new Map(); // job id -> { deviceId, state: running|done|failed, progress, report, error, started, finished }
router.post('/:id/replace', requireAuth, requireAdmin, async (req, res) => {
  try {
    const deviceId = Number(req.params.id);
    const rows = await query('SELECT name, ip, type FROM devices WHERE id=?', [deviceId]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    if (!isZkType(rows[0].type)) {
      return res.status(400).json({ error: `Replace board is only supported for ZKTeco controllers (${rows[0].type} is not one)` });
    }
    for (const j of replaceJobs.values()) {
      if (j.deviceId === deviceId && j.state === 'running') return res.status(409).json({ error: `Replace board is already running on ${rows[0].name}`, job: j.id });
    }
    // Forget finished jobs after an hour so the map can't grow without bound.
    for (const [id, j] of replaceJobs) if (j.finished && Date.now() - j.finished > 3600e3) replaceJobs.delete(id);
    const id = require('crypto').randomUUID();
    const job = { id, deviceId, state: 'running', progress: { stage: 'starting' }, report: null, error: null, started: Date.now(), finished: null };
    replaceJobs.set(id, job);
    const { provisionDevice } = require('../lib/boardProvision');
    provisionDevice(deviceId, { clear: !!req.body?.clear, onProgress: p => { job.progress = p; } })
      .then(async report => {
        Object.assign(job, { state: 'done', report, finished: Date.now() });
        await audit(req, 'Replaced board', `${rows[0].name} (${rows[0].ip})${req.body?.clear ? ' — wiped first' : ''} — ${report.ok ? 'ok' : 'with failures'}`).catch(() => {});
      })
      .catch(e => {
        console.error('[Devices] Replace board error:', e.message);
        Object.assign(job, { state: 'failed', error: `Adapter unavailable: ${e.message}`, finished: Date.now() });
      });
    res.status(202).json({ job: id });
  } catch (e) {
    console.error('[Devices] Replace board error:', e.message);
    res.status(503).json({ error: `Adapter unavailable: ${e.message}` });
  }
});

// GET /api/devices/replace-jobs/:job — progress / result of a Replace board job.
router.get('/replace-jobs/:job', requireAuth, requireAdmin, (req, res) => {
  const j = replaceJobs.get(req.params.job);
  if (!j) return res.status(404).json({ error: 'Replace job not found (the server may have restarted)' });
  res.json({ state: j.state, progress: j.progress, report: j.report, error: j.error });
});

// GET /api/devices/:id/check — read-only comparison of the board against AXSYS: cards missing from the
// board, cards on the board that AXSYS doesn't know (e.g. a deleted card that is still active), and
// differences in card number, dates or door access. Nothing is written to the board.
router.get('/:id/check', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT name, ip, type FROM devices WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    const dev = rows[0];
    if (!isZkType(dev.type)) return res.status(400).json({ error: `Board check is only supported for ZKTeco controllers (${dev.type} is not one)` });
    const r = await zkCall(`/users?controllerSn=${encodeURIComponent(dev.name)}&controllerIp=${encodeURIComponent(dev.ip || '')}`, null, 'GET');
    if (r.status !== 200) return res.status(r.status === 404 ? 404 : 502).json({ error: (r.body && r.body.error) || `adapter returned HTTP ${r.status}` });
    const { diffBoard } = require('../lib/boardDrift');
    const { desiredBoardUsers } = require('../lib/boardProvision');
    const desired = await desiredBoardUsers(Number(req.params.id));
    const doorRows = await query('SELECT door_number, name FROM doors WHERE device_id = ?', [req.params.id]);
    const ignoreDoors = doorRows.filter(x => /spare/i.test(x.name || '')).map(x => Number(x.door_number));
    const tzMap = await require('../lib/syncApply').loadTzMap(Number(req.params.id));
    const diff = diffBoard(desired, r.body.users || [], r.body.rules || [], { tzMode: 'class', bitmask: true, endDateOnly: true, ignoreDoors, tzMap });
    res.json({ device: dev.name, ip: dev.ip, boardCards: (r.body.users || []).length, axsysCards: desired.length,
      readComplete: r.body.complete !== false, ...diff });
  } catch (e) {
    res.status(503).json({ error: `Adapter unavailable: ${e.message}` });
  }
});

// GET /api/devices/:id/sync — what the last comparison found (read-only).
router.get('/:id/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await query('SELECT * FROM device_sync WHERE device_id = ?', [req.params.id]);
    if (!r.length) return res.json({ checked: false });
    const row = r[0];
    let details = {}; try { details = JSON.parse(row.details || '{}'); } catch (_) {}
    res.json({ checked: true, ...row, details: undefined, ...details });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/devices/:id/sync/check — compare this board with AXSYS now (read-only).
router.post('/:id/sync/check', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT id, name, ip, type FROM devices WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    if (!isZkType(rows[0].type)) return res.status(400).json({ error: 'Only ZKTeco controllers can be compared' });
    const rec = await require('../lib/syncMonitor').checkDevice(rows[0]);
    res.json({ ok: !!(rec && rec.ok), error: rec ? rec.error : 'A check is already running' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/devices/:id/sync/plan — what AXSYS would change on this board (nothing is written).
router.get('/:id/sync/plan', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT id, name, ip, type, sync_apply FROM devices WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    if (!isZkType(rows[0].type)) return res.status(400).json({ error: 'Only ZKTeco controllers can be synced' });
    const only = req.query.pins ? String(req.query.pins).split(',').map(x => x.trim()).filter(Boolean) : null;
    const p = await require('../lib/syncApply').preview(rows[0], only);
    res.json({ device: rows[0].name, auto: !!rows[0].sync_apply, ...p });
  } catch (e) { res.status(503).json({ error: String(e.message || e) }); }
});

// POST /api/devices/:id/sync/apply — make the board match AXSYS now. Body { confirm: true }.
router.post('/:id/sync/apply', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!req.body || req.body.confirm !== true) return res.status(400).json({ error: 'Send { confirm: true } to apply the changes' });
    const rows = await query('SELECT id, name, ip, type FROM devices WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Device not found' });
    if (!isZkType(rows[0].type)) return res.status(400).json({ error: 'Only ZKTeco controllers can be synced' });
    const only = Array.isArray(req.body.pins) && req.body.pins.length ? req.body.pins.map(String) : null;
    const out = await require('../lib/syncApply').applyDevice(rows[0], { mode: 'manual', only });
    await audit(req, 'Board sync', `${rows[0].name}: ${out.applied} applied, ${out.failed} failed${out.error ? ' - ' + out.error : ''}`);
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// PUT /api/devices/:id/sync/auto — switch automatic syncing on or off for this board. Body { enabled }.
router.put('/:id/sync/auto', requireAuth, requireAdmin, async (req, res) => {
  try {
    const on = req.body && req.body.enabled ? 1 : 0;
    const r = await execute('UPDATE devices SET sync_apply = ? WHERE id = ?', [on, req.params.id]);
    await audit(req, 'Board sync', `Automatic sync ${on ? 'ON' : 'OFF'} for device ${req.params.id}`);
    res.json({ ok: true, enabled: !!on });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /api/devices/:id/sync/log — the most recent changes made to this board.
router.get('/:id/sync/log', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await query('SELECT at, run_id, mode, action, pin, card, ok, detail FROM sync_log WHERE device_id = ? ORDER BY id DESC LIMIT 200', [req.params.id]));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

try { require('../lib/offlineAlert').start(); } catch (e) { console.error('[Alert] not started:', e.message); }
try { require('../lib/syncMonitor').start(); } catch (e) { console.error('[Sync] not started:', e.message); }

module.exports = router;
