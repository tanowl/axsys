'use strict';
// Match an AXSYS schedule to the schedules a board already holds, by the hours themselves.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const hhmm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 100 + Number(m[2]) : null; };

function axsysSignature(days) {
  const d = days || {};
  return DAYS.map(day => {
    const c = d[day] || d[day.toLowerCase()] || d[day.toUpperCase()];
    return c && c.enabled && hhmm(c.start) != null && hhmm(c.end) != null ? `${hhmm(c.start)}-${hhmm(c.end)}` : '-';
  }).join('|');
}

// board: [{ id, days: { Sun: [[start, end], ...], ... } }] as read from the adapter
function boardSignature(tz) {
  return DAYS.map(day => {
    const slots = (tz.days && tz.days[day]) || [];
    return slots.length === 1 ? `${slots[0][0]}-${slots[0][1]}` : (slots.length ? 'multi' : '-');
  }).join('|');
}

// Board schedule ids (never 1, the built-in 24/7) whose hours are exactly the AXSYS schedule's.
function matchSchedule(axsysDays, boardTimezones) {
  const want = axsysSignature(axsysDays);
  return (boardTimezones || []).filter(t => Number(t.id) !== 1 && boardSignature(t) === want).map(t => Number(t.id));
}

module.exports = { axsysSignature, boardSignature, matchSchedule };
