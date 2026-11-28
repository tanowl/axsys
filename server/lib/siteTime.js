'use strict';
// Site timezone handling. All event times are stored in UTC. The boards report
// their own wall-clock time (Sydney time, with daylight saving), which is
// converted to UTC on import. The site timezone is an app setting
// (app_settings.site_timezone, default Australia/Sydney).
const DEFAULT_TZ = 'Australia/Sydney';

function isValidTz(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (_) { return false; }
}

// Offset (ms) of `tz` from UTC at the instant `utcMs`.
function offsetMs(tz, utcMs) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(utcMs))) p[x.type] = x.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// 'YYYY-MM-DD HH:MM:SS' wall time in `tz` -> epoch ms. During the repeated
// hour at the end of daylight saving the earlier (daylight) reading is used.
function wallToUtcMs(wall, tz = DEFAULT_TZ) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(wall));
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const before = offsetMs(tz, guess - 86400000), after = offsetMs(tz, guess + 86400000);
  const ok = [before, after].map(off => guess - off).filter(c => guess - c === offsetMs(tz, c));
  if (ok.length) return Math.min(...ok);   // repeated hour: earlier (daylight) reading
  return guess - before;                   // skipped hour at the start of daylight saving
}

const pad = n => String(n).padStart(2, '0');
function toUtcString(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// Board wall time -> 'YYYY-MM-DD HH:MM:SS' UTC (what the events table stores).
function wallToUtcString(wall, tz = DEFAULT_TZ) {
  const ms = wallToUtcMs(wall, tz);
  return ms == null ? null : toUtcString(ms);
}

// A calendar day (YYYY-MM-DD) in `tz` -> its UTC start and end as DB strings.
function dayBoundsUtc(day, tz = DEFAULT_TZ) {
  const s = wallToUtcMs(`${day} 00:00:00`, tz), e = wallToUtcMs(`${day} 23:59:59`, tz);
  return s == null ? null : { from: toUtcString(s), to: toUtcString(e) };
}

// Today's date (YYYY-MM-DD) in `tz`.
function todayIn(tz = DEFAULT_TZ, nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}

let cache = { tz: DEFAULT_TZ, at: 0 };
async function getSiteTz() {
  if (Date.now() - cache.at < 60000) return cache.tz;
  let tz = process.env.SITE_TZ || DEFAULT_TZ;
  try {
    const { query } = require('../db');
    const rows = await query("SELECT setting_value FROM app_settings WHERE setting_key = 'site_timezone'");
    if (rows.length && isValidTz(rows[0].setting_value)) tz = rows[0].setting_value;
  } catch (_) { /* fall back */ }
  cache = { tz, at: Date.now() };
  return tz;
}
function clearSiteTzCache() { cache.at = 0; }
function currentTz() {                         // last known value (sync); refreshes in the background
  if (Date.now() - cache.at > 60000) getSiteTz().catch(() => {});
  return cache.tz;
}

module.exports = { DEFAULT_TZ, isValidTz, wallToUtcMs, wallToUtcString, dayBoundsUtc, todayIn, getSiteTz, clearSiteTzCache, currentTz };
