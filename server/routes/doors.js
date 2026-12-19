'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { zkCall } = require('../adapterClient');
const { supports } = require('../lib/boardTypes');

// Board door VerifyType values. 4 (card only) is the captured ZKBio default and
// is what a fresh door uses; the other two are INFERRED from the standard
// ZKTeco enum and need a bench confirmation — the push logs a warning when a
// non-card mode is programmed.
const VERIFY_TYPE = { card: 4, card_pin: 3, pin: 1 };

// Push a door's access-control options to its controller (fire-and-forget):
// verify mode, anti-passback timeout, first-card / multi-card open. Merged onto
// the known-good door-option baseline by the adapter so unrelated fields aren't
// reset. Offline controllers log and are retried by the next edit/replace.
async function pushDoorOptions(doorId) {
  try {
    const rows = await query(
      `SELECT d.*, dev.name AS device_name, dev.ip AS device_ip, dev.type AS device_type
       FROM doors d JOIN devices dev ON dev.id = d.device_id WHERE d.id = ?`, [doorId]);
    if (!rows.length) return;
    const d = rows[0];
    if (!supports(d.device_type, 'doorOptions')) return; // no board option surface
    const n = d.door_number;
    const options = {
      [`Door${n}VerifyType`]:        VERIFY_TYPE[d.verify_mode] != null ? VERIFY_TYPE[d.verify_mode] : 4,
      [`Door${n}InTimeAPB`]:         Number(d.apb_timeout) || 0,
      [`Door${n}FirstCardOpenDoor`]: d.first_card_open ? 1 : 0,
      [`Door${n}MultiCardOpenDoor`]: d.multi_card_open ? 1 : 0,
    };
    if (d.verify_mode && d.verify_mode !== 'card') {
      console.warn(`[Doors] Door ${d.name}: verify mode '${d.verify_mode}' → board VerifyType ${options[`Door${n}VerifyType`]} (inferred, verify on hardware)`);
    }
    const res = await zkCall('/door-options', {
      controllerSn: d.device_name, controllerIp: d.device_ip, doorNumber: n, options,
    });
    if (res.status !== 200) console.error(`[Doors] door-options ${d.name} → ${d.device_name} failed (${res.status})`);
  } catch (e) {
    console.error('[Doors] door-options push failed:', e.message);
  }
}

router.get('/', requireAuth, async (req, res) => {
  try {
    res.json(await query(
      `SELECT d.*, dev.name AS device_name, dev.ip AS device_ip
       FROM doors d LEFT JOIN devices dev ON dev.id = d.device_id ORDER BY d.name`
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_number, authorize_door_id, keep_open,
          verify_mode, apb_timeout, first_card_open, multi_card_open } = req.body;
  if (!name || !device_id) return res.status(400).json({ error: 'name and device_id required' });
  try {
    const r = await execute(
      `INSERT INTO doors (name, device_id, door_number, authorize_door_id, keep_open,
                          verify_mode, apb_timeout, first_card_open, multi_card_open)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, device_id, door_number || 1, authorize_door_id || null, keep_open ? 1 : 0,
       verify_mode || 'card', Number(apb_timeout) || 0, first_card_open ? 1 : 0, multi_card_open ? 1 : 0]);
    const doorId = Number(r.insertId);
    await audit(req, 'Added door', name);
    res.status(201).json({ id: doorId });
    pushDoorOptions(doorId);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_number, authorize_door_id, keep_open,
          verify_mode, apb_timeout, first_card_open, multi_card_open } = req.body;
  try {
    await execute(
      `UPDATE doors SET name=?, device_id=?, door_number=?, authorize_door_id=?, keep_open=?,
       verify_mode=?, apb_timeout=?, first_card_open=?, multi_card_open=? WHERE id=?`,
      [name, device_id, door_number, authorize_door_id || null, keep_open ? 1 : 0,
       verify_mode || 'card', Number(apb_timeout) || 0, first_card_open ? 1 : 0, multi_card_open ? 1 : 0,
       req.params.id]);
    await audit(req, 'Edited door', name);
    res.json({ ok: true });
    pushDoorOptions(req.params.id);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await execute('DELETE FROM doors WHERE id=?', [req.params.id]);
    await audit(req, 'Deleted door', `id:${req.params.id}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
