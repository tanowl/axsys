'use strict';
/**
 * Re-push every active card to the C3-400 boards its person should have access
 * to, deriving doors from access rules + the card's access groups (card_groups).
 *
 * Use after schema/code changes or when cards show "unauthorised" because they
 * were never pushed to a board. Idempotent (setUser is delete-first re-add) and
 * safe to run while the API is live.
 *
 *   node scripts/sync_cards.js            — push to every C3-400 board
 *   node scripts/sync_cards.js <deviceId> — push to one board only
 */
require('dotenv').config();
const { pool } = require('../db');
const { typesWith, placeholders } = require('../lib/boardTypes');
const CARD_TYPES = typesWith('cards');
const { provisionUsers } = require('../lib/boardProvision');

(async () => {
  const deviceId = process.argv[2] ? Number(process.argv[2]) : null;

  const devices = deviceId
    ? await pool.query('SELECT id, name, ip FROM devices WHERE id = ?', [deviceId])
    : await pool.query(`SELECT id, name, ip FROM devices WHERE type IN (${placeholders(CARD_TYPES)})`, CARD_TYPES);

  if (!devices.length) { console.error('[sync] no devices found'); return pool.end(); }

  let ok = 0, fail = 0;
  for (const dev of devices) {
    const results = await provisionUsers(dev.id);
    const devOk = results.filter(r => r.ok).length;
    ok += devOk;
    fail += results.length - devOk;
    for (const r of results.filter(r => !r.ok)) {
      console.error(`[sync] FAIL card ${r.card} (pin ${r.pin}) → ${dev.name} (${r.error})`);
    }
    console.log(`[sync] ${dev.name} — ${devOk}/${results.length} card pushes ok`);
  }

  console.log(`[sync] done — pushed ${ok} card-pushes, ${fail} failed.`);
  await pool.end();
})().catch(err => { console.error('[sync] error:', err.message); return pool.end(); });
