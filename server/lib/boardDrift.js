'use strict';
// Compare what AXSYS says a board should hold with what the board actually holds (read-only).
//   desired:  [{ pin, card, startTime, endTime, doors:[{authorizeDoorId, timezoneId}] }]   (AXSYS, from desiredBoardUsers)
//   users:    [{ pin, cardNumber, startTime, endTime }]                                       (board user table)
//   rules:    [{ pin, timezoneId, doorId }]                                                   (board door rules)
const { zkSecondsToYmd } = require('./zkTime');

let TZ_CLASS = false;   // set per call: compare timezone ids exactly, or only "24/7 vs an hours-limited schedule"
const doorKey = (door, tz) => `${Number(door)}@${TZ_CLASS ? ((Number(tz) || 1) === 1 ? '24/7' : 'schedule') : (Number(tz) || 1)}`;

// Some boards (one board at the reference site) hold many records the ZKBio way round:
// the card number sits in the `pin` field, the real Personnel ID in `password`, and
// cardNumber is 0. Put them back the right way so they compare with AXSYS.
function normalizeBoardUsers(users) {
  return users.map(u => {
    const odd = (!u.cardNumber || Number(u.cardNumber) === 0) && u.password && /^\d+$/.test(String(u.password)) && /^\d+$/.test(String(u.pin));
    return odd ? { ...u, pin: String(u.password), cardNumber: Number(u.pin), swapped: true } : u;
  });
}

// opts.tzMode 'class': compare only "always on" vs "has an hours-limited schedule" (AXSYS schedule ids and the
// boards' own timezone ids are different numbering, so exact ids cannot be compared).
function diffBoard(desired, rawUsers, rules, opts = {}) {
  TZ_CLASS = opts.tzMode === 'class';
  const all = normalizeBoardUsers(rawUsers);
  // Records written the swapped way round have CardNo 0, so a card swipe can never match them: they are
  // inert and are not treated as working cards. (They are counted so they can be cleaned up.)
  const users = all.filter(u => !u.swapped);
  const inert = all.length - users.length;
  // A pin can have more than one record on a board (an old and a re-issued card).
  const byPin = new Map();
  for (const u of users) { const k = String(u.pin); if (!byPin.has(k)) byPin.set(k, []); byPin.get(k).push(u); }
  // opts.bitmask: the board's AuthorizeDoorId is a bit mask of its relays (1=door 1, 2=door 2, 4=door 3,
  // 8=door 4; 15 = all four), so expand it into door numbers 1-4 and compare door numbers.
  const ign = new Set(opts.ignoreDoors || []);   // door numbers left out of the comparison (unwired spare relays)
  const BITS = opts.bitmask ? [1, 2, 3, 4] : null;
  const boardDoors = new Map();
  const boardRaw = new Map();   // pin -> [[door number, board timezone id]] for exact comparison
  for (const r of rules) {
    const k = String(r.pin);
    if (!boardDoors.has(k)) boardDoors.set(k, new Set());
    if (!boardRaw.has(k)) boardRaw.set(k, []);
    if (BITS) { for (const n of BITS) if (!ign.has(n) && (Number(r.doorId) & (1 << (n - 1)))) boardRaw.get(k).push([n, Number(r.timezoneId) || 1]); }
    if (BITS) { for (const n of BITS) if (!ign.has(n) && (Number(r.doorId) & (1 << (n - 1)))) boardDoors.get(k).add(doorKey(n, r.timezoneId)); }
    else boardDoors.get(k).add(doorKey(r.doorId, r.timezoneId));
  }
  const out = { missing: [], extra: [], mismatched: [], idle: 0, inert, orphanRules: 0, ok: 0 };
  const matched = new Set();   // board records that belong to a wanted card
  const wanted = new Set();
  for (const d of desired) {
    const pin = String(d.pin);
    wanted.add(pin);
    const recs = byPin.get(pin) || [];
    const b = recs.find(r => String(r.cardNumber).trim() === String(d.card).trim()) || recs[0];
    if (!b) { out.missing.push({ pin, card: String(d.card) }); continue; }
    matched.add(b);
    const problems = [];
    if (String(b.cardNumber).trim() !== String(d.card).trim()) problems.push(`card on board ${b.cardNumber}, AXSYS ${d.card}`);
    if (!opts.endDateOnly && Number(b.startTime) !== zkSecondsToYmd(d.startTime)) problems.push(`start date ${b.startTime} vs ${zkSecondsToYmd(d.startTime)}`);
    if (Number(b.endTime) !== zkSecondsToYmd(d.endTime)) problems.push(`end date ${b.endTime} vs ${zkSecondsToYmd(d.endTime)}`);
    // opts.tzMap {door number: {AXSYS schedule id: board schedule number}}: when every hours-limited schedule this card uses is
    // set up for its door, compare the board's own numbers exactly (this also catches leftover 24/7 or old-schedule rules).
    // Otherwise compare by class.
    const map = opts.tzMap || null;
    const doorsW = (d.doors || []).filter(x => !(opts.bitmask && ign.has(Number(x.doorId))));
    const bt = x => (map && map[x.doorId] ? map[x.doorId][x.timezoneId] : undefined);
    const exact = !!(map && opts.bitmask && doorsW.every(x => (Number(x.timezoneId) || 1) === 1 || bt(x) != null));
    const ke = (n, tz) => `${Number(n)}@${Number(tz) || 1}`;
    const want = new Set(exact
      ? doorsW.map(x => ke(x.doorId, (Number(x.timezoneId) || 1) === 1 ? 1 : bt(x)))
      : doorsW.map(x => doorKey(opts.bitmask ? x.doorId : (x.authorizeDoorId != null ? x.authorizeDoorId : x.doorId), x.timezoneId)));
    const have = exact ? new Set((boardRaw.get(pin) || []).map(([n, tz]) => ke(n, tz))) : (boardDoors.get(pin) || new Set());
    const lacks = [...want].filter(k => !have.has(k)), surplus = [...have].filter(k => !want.has(k));
    if (lacks.length) problems.push(`missing door access ${lacks.join(', ')}`);
    if (surplus.length) problems.push(`extra door access ${surplus.join(', ')}`);
    if (problems.length) out.mismatched.push({ pin, card: String(d.card), problems }); else out.ok++;
  }
  // Board records AXSYS does not want. A record with no door rules opens nothing (idle); one that still
  // has door rules (an unknown pin, or an old card left on a wanted pin) is real drift.
  for (const u of users) {
    if (matched.has(u)) continue;
    if ((boardDoors.get(String(u.pin)) || new Set()).size === 0) { out.idle++; continue; }
    out.extra.push({ pin: String(u.pin), card: String(u.cardNumber), stale: wanted.has(String(u.pin)) });
  }
  // Door rules for a pin that has no working card record on this board (left behind by earlier software or a delete).
  const livePins = new Set(users.map(u => String(u.pin)));
  const orphanPins = new Set();
  for (const r of rules) if (!livePins.has(String(r.pin))) orphanPins.add(String(r.pin));
  out.orphanRules = orphanPins.size;
  out.orphanPins = [...orphanPins].slice(0, 300);
  out.inSync = !out.missing.length && !out.extra.length && !out.mismatched.length;
  return out;
}

module.exports = { diffBoard, normalizeBoardUsers };
