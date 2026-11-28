'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth } = require('../middleware/auth');

// GET available enrolment readers
router.get('/readers', requireAuth, async (req, res) => {
  try { res.json(await query('SELECT * FROM enrol_readers WHERE active=1 ORDER BY name')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/enrol/start  – tell server to watch a reader for next card
router.post('/start', requireAuth, async (req, res) => {
  const { reader_id } = req.body;
  if (!reader_id) return res.status(400).json({ error: 'reader_id required' });
  // Clear any unclaimed previous reads for this reader
  try {
    await execute('DELETE FROM enrol_queue WHERE reader_id=? AND claimed=0', [reader_id]);
    res.json({ ok: true, message: 'Watching reader – present card now' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/enrol/poll/:readerId – poll for a captured card (frontend polls every second)
router.get('/poll/:readerId', requireAuth, async (req, res) => {
  try {
    const rows = await query(
      'SELECT * FROM enrol_queue WHERE reader_id=? AND claimed=0 ORDER BY captured_at DESC LIMIT 1',
      [req.params.readerId]
    );
    if (!rows.length) return res.json({ ready: false });

    const capture = rows[0];
    // Mark as claimed so it won't be returned again
    await execute('UPDATE enrol_queue SET claimed=1 WHERE id=?', [capture.id]);
    res.json({ ready: true, card_number: capture.card_number });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/enrol/inject  – for hardware adapters to push a card read into the queue
// (Hardware Phase 2: C3-400 adapter calls this when a card is presented to an enrol reader)
router.post('/inject', requireAuth, async (req, res) => {
  const { reader_id, card_number } = req.body;
  if (!reader_id || !card_number) return res.status(400).json({ error: 'reader_id and card_number required' });
  try {
    await execute('INSERT INTO enrol_queue (reader_id, card_number) VALUES (?, ?)', [reader_id, card_number]);
    res.status(201).json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
