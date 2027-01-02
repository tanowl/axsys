'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit }       = require('../middleware/audit');
const { query }       = require('../db');
const { forDoor, mqttStates } = require('../lib/drivers');
const { supports }    = require('../lib/boardTypes');
const { loadDoor }    = require('../lib/lookups');
const { isFullTimeSchedule } = require('./settings');
const { doorOptions, unlockSeconds } = require('../lib/doorOptions');

// POST /api/doors/:id/unlock
// Body: { seconds?: number } — remote open duration (defaults to the door's
// own unlock time). An operator-supplied timer enables "extended / timed open" on C3 boards.
router.post('/:id/unlock', requireAuth, async (req, res) => {
  const doorId = req.params.id;

  try {
    const door = await loadDoor(doorId);
    if (!door) return res.status(404).json({ error: 'Door not found' });
    const board = forDoor(door);
    if (!board) return res.status(422).json({ error: `${door.name} has no controller AXSYS can open it with` });

    const normal = unlockSeconds(door);
    const seconds = Number(req.body?.seconds) || normal;
    // ZKTeco boards open by port number, MQTT relays by door name.
    const result = await board.unlock({ doorNumber: door.door_number, doorName: door.name, seconds });

    if (result.status === 200) {
      await audit(req, 'Remote unlock', `${door.name} (id:${doorId})${seconds > normal ? ` · ${seconds}s timed open` : ''}`);
      res.json({ ok: true, door: door.name, seconds });
    } else {
      res.status(result.status).json(result.body);
    }
  } catch (err) {
    console.error('[Doors] Unlock error:', err.message);
    res.status(503).json({ error: `Adapter unavailable: ${err.message}` });
  }
});

// POST /api/doors/:id/mode — set a door Normally Open / Intraday / Secure
// Body: { open: boolean, tz?: number }. Sets the C3 board's Keep Open Time Zone:
//   open=true, tz=1/omitted → held open continuously (24/7)
//   open=true, tz=N (schedule id) → intraday: held open only during schedule
//   N's active hours, reverting to normal access outside them
//   open=false → normal secure operation
// The board-level equivalent of ZKBio's Intraday Passage Mode.
router.post('/:id/mode', requireAuth, requireAdmin, async (req, res) => {
  const doorId = req.params.id;
  const open = !!req.body?.open;
  const tzRaw = req.body?.tz;
  const tz = tzRaw != null && tzRaw !== '' ? Number(tzRaw) : null;
  if (tz !== null && (!Number.isInteger(tz) || tz < 1)) {
    return res.status(400).json({ error: 'tz must be a positive integer (schedule id)' });
  }

  try {
    const door = await loadDoor(doorId);
    if (!door) return res.status(404).json({ error: 'Door not found' });
    const board = forDoor(door);
    if (!board || !supports(door.device_type, 'keepOpen')) {
      return res.status(422).json({ error: `Keep Open is not supported for ${door.device_type || 'this'} doors` });
    }
    const doorNumber = door.door_number;

    if (open && tz && tz !== 1) {
      // Intraday: the board's timezone table must already hold the definition
      // for schedule N (24/7 is built-in timezone 1, which needs no write).
      const sched = (await query('SELECT id, days FROM schedules WHERE id = ?', [tz]))[0];
      if (!sched) return res.status(400).json({ error: `Schedule ${tz} not found` });
      if (!isFullTimeSchedule(sched.days)) {
        const tzRes = await board.writeTimezone({ timezoneId: tz, days: sched.days });
        if (tzRes.status !== 200) {
          return res.status(tzRes.status).json(tzRes.body || { error: 'Timezone programming failed on the board' });
        }
      }
    }
    const result = await board.setDoorOptions({ doorNumber, options: doorOptions(door, { keepOpen: open ? (tz || 1) : 0 }) });

    if (result.status === 200) {
      const keepTz = (open && tz && tz !== 1) ? tz : null;
      await query('UPDATE doors SET keep_open = ?, keep_open_tz = ? WHERE id = ?', [open ? 1 : 0, keepTz, doorId]);
      const label = open ? (keepTz ? `Intraday open (schedule ${keepTz})` : 'Normally Open') : 'Secure';
      await audit(req, `Door set ${label}`, `${door.name} (id:${doorId})`);
      res.json({ ok: true, door: door.name, keep_open: open, tz: keepTz });
    } else {
      res.status(result.status).json(result.body);
    }
  } catch (err) {
    console.error('[Doors] Set door mode error:', err.message);
    res.status(503).json({ error: `Adapter unavailable: ${err.message}` });
  }
});

// GET /api/doors/:id/mode — read a door's keep-open state back from the board.
// Returns the live hardware state; `keep_open` is null when the board could
// not be reached/read, so callers fall back to the persisted flag.
router.get('/:id/mode', requireAuth, async (req, res) => {
  const doorId = req.params.id;
  try {
    const door = await loadDoor(doorId);
    if (!door) return res.status(404).json({ error: 'Door not found' });

    let keepOpen = null;
    let keepOpenTz = null;
    const board = forDoor(door);
    if (board && supports(door.device_type, 'keepOpen')) {
      const result = await board.getDoorMode({ doorNumber: door.door_number });
      keepOpen = result.status === 200 ? result.body?.keep_open : null;
      keepOpenTz = result.status === 200 ? result.body?.tz : null;
    }

    res.json({ door: door.name, keep_open: keepOpen, tz: keepOpenTz });
  } catch (err) {
    console.error('[Doors] Read door mode error:', err.message);
    res.status(503).json({ error: `Adapter unavailable: ${err.message}` });
  }
});

// GET /api/doors/states — get MQTT door states
router.get('/states', requireAuth, async (req, res) => {
  try {
    const adapterRes = await mqttStates();
    res.json(adapterRes.body);
  } catch {
    res.json({}); // Return empty if adapter not running
  }
});

module.exports = router;
