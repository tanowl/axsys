'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { supports } = require('../lib/boardTypes');
const { forDoor, errorOf } = require('../lib/drivers');
const { loadDoor } = require('../lib/lookups');
const { doorOptions, parseUnlockSeconds } = require('../lib/doorOptions');

// Send a door's settings to its controller. Resolves to { ok: true }, { ok: false, error }, or null
// when there is nothing to send them to. Nothing retries a failed write, so the answer goes back to
// the person saving.
async function pushDoorOptions(doorId) {
  let d;
  try {
    d = await loadDoor(doorId);
    if (!d || !supports(d.device_type, 'doorOptions')) return null; // no controller, or no board option surface
    if (d.verify_mode && d.verify_mode !== 'card') {
      console.warn(`[Doors] Door ${d.name}: verify mode '${d.verify_mode}' is an inferred board value, verify on hardware`);
    }
    const res = await forDoor(d).setDoorOptions({ doorNumber: d.door_number, options: doorOptions(d, { edited: true }) });
    if (res.status === 200) return { ok: true };
    console.error(`[Doors] door-options ${d.name} → ${d.device_name} failed (${res.status})`);
    return { ok: false, error: errorOf(res) || 'the controller refused the settings' };
  } catch (e) {
    console.error('[Doors] door-options push failed:', e.message);
    return { ok: false, error: e.message };
  }
}

router.get('/', requireAuth, async (req, res) => {
  res.json(await query(
    `SELECT d.*, dev.name AS device_name, dev.ip AS device_ip
     FROM doors d LEFT JOIN devices dev ON dev.id = d.device_id ORDER BY d.name`
  ));
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_number, authorize_door_id, keep_open,
          verify_mode, apb_timeout, first_card_open, multi_card_open } = req.body;
  if (!name || !device_id) return res.status(400).json({ error: 'name and device_id required' });
  const unlock = parseUnlockSeconds(req.body.unlock_seconds);
  if (unlock.error) return res.status(400).json({ error: unlock.error });
  const r = await execute(
    `INSERT INTO doors (name, device_id, door_number, authorize_door_id, keep_open,
                        verify_mode, apb_timeout, first_card_open, multi_card_open, unlock_seconds)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [name, device_id, door_number || 1, authorize_door_id || null, keep_open ? 1 : 0,
     verify_mode || 'card', Number(apb_timeout) || 0, first_card_open ? 1 : 0, multi_card_open ? 1 : 0, unlock.value]);
  const doorId = Number(r.insertId);
  await audit(req, 'Added door', name);
  res.status(201).json({ id: doorId, board: await pushDoorOptions(doorId) });
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_number, authorize_door_id, keep_open,
          verify_mode, apb_timeout, first_card_open, multi_card_open } = req.body;
  const unlock = parseUnlockSeconds(req.body.unlock_seconds);
  if (unlock.error) return res.status(400).json({ error: unlock.error });
  // Left as they are when the request doesn't mention them: the edit form has no keep-open field
  // (that is POST /:id/mode), and saving it must not end a door's Normally Open.
  const keepOpen = keep_open === undefined ? null : (keep_open ? 1 : 0);
  const keepUnlock = req.body.unlock_seconds === undefined ? 1 : 0;
  await execute(
    `UPDATE doors SET name=?, device_id=?, door_number=?, authorize_door_id=?, keep_open=COALESCE(?, keep_open),
     unlock_seconds=IF(?, unlock_seconds, ?), verify_mode=?, apb_timeout=?, first_card_open=?, multi_card_open=? WHERE id=?`,
    [name, device_id, door_number, authorize_door_id || null, keepOpen,
     keepUnlock, unlock.value, verify_mode || 'card', Number(apb_timeout) || 0, first_card_open ? 1 : 0, multi_card_open ? 1 : 0,
     req.params.id]);
  await audit(req, 'Edited door', name);
  require('../lib/syncApply').requestSync('door changed');
  res.json({ ok: true, board: await pushDoorOptions(req.params.id) });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  await execute('DELETE FROM doors WHERE id=?', [req.params.id]);
  await audit(req, 'Deleted door', `id:${req.params.id}`);
  require('../lib/syncApply').requestSync('door deleted');
  res.json({ ok: true });
});

module.exports = router;
