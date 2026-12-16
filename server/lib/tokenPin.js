'use strict';
// The board Pin for a token: a stable per-CARD ZK-style user id.
// Each card gets its own Pin so deleting one card only removes that card from
// the board (mirrors ZK Access). Existing tokens keep the pin carried from the
// ZK export (the raw personnel id - 101, 908, 9998, 4981962 - which is what ZK
// actually wrote to the boards); new cards allocate the next free pin ABOVE the
// highest in use, so they never collide with the imported ZK range or with each
// other. Every path that writes a card (add/edit card, board check and apply,
// Replace board) must get its pin from here, or the same card ends up on the
// board under two different pins.
const { query, execute } = require('../db');

async function tokenPin(tokenId) {
  const rows = await query('SELECT pin FROM tokens WHERE id = ?', [tokenId]);
  if (!rows.length) throw new Error(`token ${tokenId} not found`);
  if (rows[0].pin != null) return Number(rows[0].pin);
  // Next free pin above the highest used (floor 400 for fresh systems).
  const used = await query('SELECT MAX(pin) AS mx FROM tokens');
  const next = Math.max(Number(used[0].mx) || 399, 399) + 1;
  await execute('UPDATE tokens SET pin = ? WHERE id = ? AND pin IS NULL', [next, tokenId]);
  // Re-read: a concurrent caller may have set it first.
  const again = await query('SELECT pin FROM tokens WHERE id = ?', [tokenId]);
  return Number(again[0].pin);
}

module.exports = { tokenPin };
