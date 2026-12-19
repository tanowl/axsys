'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { zkCall } = require('../adapterClient');
const { isFullTimeSchedule } = require('./settings');
const { typesWith, placeholders } = require('../lib/boardTypes');
const SCHEDULE_TYPES = typesWith('schedules');

// ── Schedule → board timezone sync ──────────────────────────────────────────
// Program a schedule's timezone definition onto every C3-400 board that grants
// a door under it. userauthorize rows reference timezones by id, so once the
// board's timezone table is updated, existing access rules use the new
// definition immediately — no card re-push is needed. 24/7 schedules map to
// the board's built-in timezone 1 and need no programming (see
// C3400_PROTOCOL.md §DATA UPDATE timezone).
async function syncScheduleToBoards(schedule) {
  const timezoneId = isFullTimeSchedule(schedule.days) ? 1 : schedule.id;
  if (timezoneId === 1) {
    return { timezoneId, pushed: [], failed: [], note: '24/7 schedule — built-in timezone 1, nothing to program' };
  }

  const devices = await query(`
    SELECT DISTINCT dev.name, dev.ip
    FROM access_rules ar
    JOIN doors d     ON d.id = ar.door_id
    JOIN devices dev ON dev.id = d.device_id
    WHERE ar.schedule_id = ? AND dev.type IN (${placeholders(SCHEDULE_TYPES)})
  `, [schedule.id, ...SCHEDULE_TYPES]);
  if (!devices.length) {
    return { timezoneId, pushed: [], failed: [], note: 'No doors are granted under this schedule' };
  }

  const results = await Promise.allSettled(devices.map(dev =>
    zkCall('/timezone', { controllerSn: dev.name, controllerIp: dev.ip, timezoneId, days: schedule.days })
  ));
  const pushed = [], failed = [];
  results.forEach((r, i) => {
    const dev = devices[i];
    if (r.status === 'fulfilled' && r.value.status === 200) {
      pushed.push(dev.name);
    } else {
      const reason = r.status === 'rejected' ? r.reason.message
        : (r.value.body && r.value.body.error) || `HTTP ${r.value.status}`;
      failed.push({ name: dev.name, reason });
    }
  });
  return { timezoneId, pushed, failed };
}

router.get('/', requireAuth, async (req, res) => {
  try { res.json(await query('SELECT * FROM schedules ORDER BY name')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireAuth, async (req, res) => {
  const { name, description, color, days } = req.body;
  if (!name || !days) return res.status(400).json({ error: 'name and days required' });
  try {
    const r = await execute(
      'INSERT INTO schedules (name, description, color, days) VALUES (?, ?, ?, ?)',
      [name, description || null, color || 'indigo', JSON.stringify(days)]
    );
    await audit(req, 'Created schedule', name);
    res.status(201).json({ id: Number(r.insertId) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireAuth, async (req, res) => {
  const { name, description, color, days } = req.body;
  try {
    await execute(
      'UPDATE schedules SET name=?, description=?, color=?, days=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [name, description || null, color || 'indigo', JSON.stringify(days), req.params.id]
    );
    await audit(req, 'Edited schedule', name);
    res.json({ ok: true });
    // Push the (possibly changed) timezone definition to the boards that grant
    // doors under this schedule, so the edit applies immediately instead of on
    // the next card push. Fire-and-forget: the sync must not fail the edit.
    if (days) {
      query('SELECT id, days FROM schedules WHERE id = ?', [req.params.id])
        .then(rows => {
          if (!rows.length) return;
          return syncScheduleToBoards(rows[0]);
        })
        .then(result => {
          if (result && result.failed && result.failed.length) {
            console.warn(`[Schedules] Timezone sync for schedule ${req.params.id}: ${result.failed.length} board(s) failed`,
              result.failed.map(f => `${f.name} (${f.reason})`).join(', '));
          }
        })
        .catch(err => console.error(`[Schedules] Timezone sync failed for schedule ${req.params.id}:`, err.message));
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/schedules/:id/sync — push this schedule's timezone definition to
// every C3-400 board that grants a door under it (admin). Run on demand, e.g.
// after a bulk change or to repair a board that was offline during an edit.
router.post('/:id/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT id, name, days FROM schedules WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Schedule not found' });
    const result = await syncScheduleToBoards(rows[0]);
    await audit(req, 'Synced schedule timezone', `Schedule ${rows[0].name} → timezone ${result.timezoneId}`);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT name FROM schedules WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    await execute('DELETE FROM schedules WHERE id=?', [req.params.id]);
    await audit(req, 'Deleted schedule', rows[0].name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
