'use strict';
// Phone card numbers are used once. A reader can't be told to forget a phone, so an old phone's
// pass works again the moment its number is active at the boards. mobile_numbers therefore keeps
// every number a pass was ever signed for (it outlives the card and the person), and no such
// number is given to a phone, or typed onto a card, again.
const { query } = require('../db');
const mc = require('./mobileCred');

// Has a phone ever had a pass for this number?
async function everIssued(number) {
  const w = mc.wiegandOf(number);
  if (w === null) return false;
  return (await query('SELECT wiegand FROM mobile_numbers WHERE wiegand = ?', [w])).length > 0;
}

// For the routes that put a number on a card: an error message, or null when it may be used.
// (Personnel import doesn't ask: it puts people back with the cards they already had.)
async function reusedNumberError(number) {
  return await everIssued(number)
    ? `Card number ${number} belonged to a phone and can't be used again: that phone would start opening doors. Use a new number.`
    : null;
}

// A random number nobody has or had, or null when the phone range is full.
async function pickFreeNumber(facility) {
  const lo = facility << 16, hi = lo + 0xFFFF;
  const rows = await query(
    `SELECT CAST(number AS UNSIGNED) AS n FROM tokens WHERE number REGEXP '^[0-9]+$' AND CAST(number AS UNSIGNED) BETWEEN ? AND ?
     UNION SELECT wiegand AS n FROM mobile_numbers WHERE wiegand BETWEEN ? AND ?`, [lo, hi, lo, hi]);
  return mc.pickPhoneNumber(new Set(rows.map(r => Number(r.n))), facility);
}

module.exports = { everIssued, reusedNumberError, pickFreeNumber };
