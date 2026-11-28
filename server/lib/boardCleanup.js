'use strict';
// Pure classification of the leftovers on a board. Nothing here talks to a board.
//   inert  = a user record written the ZKBio way round (card number in `pin`, CardNo 0): a swipe can never match it.
//   orphan = door rules for a pin that has no user record at all.
// A pin is NEVER listed if AXSYS wants it, if a working (non-inert) record on the board uses it, or if it is protected.
function classify(rawUsers, rules, wantedPins, protect = new Set()) {
  const odd = u => (!u.cardNumber || Number(u.cardNumber) === 0) && u.password && /^\d+$/.test(String(u.password)) && /^\d+$/.test(String(u.pin));
  const working = new Set();      // pins carried by real, working records
  const recordPins = new Set();   // every raw pin that has a user record
  for (const u of rawUsers) { recordPins.add(String(u.pin)); if (!odd(u)) working.add(String(u.pin)); }
  const keep = p => wantedPins.has(p) || working.has(p) || protect.has(p);
  const inert = [], orphan = new Map();
  for (const u of rawUsers) {
    if (!odd(u)) continue;
    const p = String(u.pin);
    if (keep(p)) continue;
    inert.push({ pin: p, realPin: String(u.password), kind: 'inert' });
  }
  for (const r of rules) {
    const p = String(r.pin);
    if (recordPins.has(p) || keep(p)) continue;
    if (!orphan.has(p)) orphan.set(p, { pin: p, rules: 0, kind: 'orphan' });
    orphan.get(p).rules++;
  }
  return { inert, orphan: [...orphan.values()] };
}
module.exports = { classify };
