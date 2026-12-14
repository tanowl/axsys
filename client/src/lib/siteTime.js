// Site timezone (a setting, default Australia/Sydney). Events arrive as UTC
// instants; everything shown to the user is formatted in the site timezone,
// so daylight saving is handled automatically.
let tz = 'Australia/Sydney';
const listeners = new Set();

export const getSiteTz = () => tz;
export function setSiteTz(next) {
  if (!next || next === tz) return;
  try { new Intl.DateTimeFormat('en-US', { timeZone: next }); } catch { return; }
  tz = next;
  listeners.forEach(f => f(tz));
}
export const onSiteTzChange = f => { listeners.add(f); return () => listeners.delete(f); };

const parts = (d, opts) => {
  const o = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', ...opts }).formatToParts(d)) o[p.type] = p.value;
  return o;
};

// 'YYYY-MM-DD HH:mm' in the site timezone
export function fmtTs(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (isNaN(d)) return '—';
  const p = parts(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// Today as YYYY-MM-DD in the site timezone (not the browser's or UTC)
export function siteToday(now = new Date()) {
  const p = parts(now, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

// Start (ms) of a YYYY-MM-DD day in the site timezone
export function siteDayStartMs(day) {
  const [y, m, d] = String(day).slice(0, 10).split('-').map(Number);   // tolerate a date-time value
  const guess = Date.UTC(y, m - 1, d);
  const off = t => { const p = parts(new Date(t), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000; };
  let ms = guess - off(guess);
  ms = guess - off(ms);
  return ms;
}

export function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return isNaN(d) ? '' : d.toLocaleString('en-AU', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
}
