'use strict';
// ZKTeco board timestamps and credential validity windows.
//
// The C3-400 `user` table carries StartTime/EndTime as integers counting
// seconds from 1999-07-05 00:00:00 at UTC+10 (the value ZKBio Access writes).
// A 0 means "always valid". These are what gate a card at the door, so card
// expiry has to be programmed onto the board — the DB expiry_date alone does
// nothing (see P1 in the hardening notes).
//
// The board has no timezone setting of its own in this integration, so the
// site's UTC offset is configurable: SITE_UTC_OFFSET_HOURS (default 10, i.e.
// Australia/Sydney standard time — matches ZKTECO_EPOCH below). Dates are
// whole-day windows: StartTime = issued_date 00:00:00, EndTime = expiry_date
// 23:59:59, both in site-local time.
const ZKTECO_EPOCH = 931096800;

function siteOffsetHours() {
  const v = Number(process.env.SITE_UTC_OFFSET_HOURS);
  return Number.isFinite(v) ? v : 10;
}

function parseDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(str || ''));
  return m ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
}

// Convert a YYYY-MM-DD date to a ZKTeco board timestamp (0 when unset/invalid).
// endOfDay=false → 00:00:00 local; endOfDay=true → 23:59:59 local.
function toZktecoTimestamp(dateStr, { endOfDay = false } = {}) {
  const p = parseDate(dateStr);
  if (!p) return 0;
  const localMidnightUtcSecs = Date.UTC(p.y, p.mo - 1, p.d) / 1000 - siteOffsetHours() * 3600;
  const secs = localMidnightUtcSecs + (endOfDay ? 86399 : 0) - ZKTECO_EPOCH;
  return secs > 0 ? Math.floor(secs) : 0;
}

// Today's date (YYYY-MM-DD) in site-local time.
// Uses the site timezone setting (daylight saving aware), not the fixed offset.
function todayLocalISO() {
  const { todayIn, currentTz } = require('./siteTime');
  return todayIn(currentTz());
}

// A credential is expired once its expiry_date is before today (site-local).
function isExpired(expiryDate) {
  const p = parseDate(expiryDate);
  if (!p) return false;
  return String(expiryDate).slice(0, 10) < todayLocalISO();
}

// Build the board validity window for a token row.
//   startTime/endTime — 0 when the corresponding date is unset (= unbounded)
function validityWindow({ issued_date, expiry_date } = {}) {
  return {
    startTime: toZktecoTimestamp(issued_date),
    endTime:   toZktecoTimestamp(expiry_date, { endOfDay: true }),
    expired:   isExpired(expiry_date),
  };
}

// Board stores card dates as plain YYYYMMDD; AXSYS carries ZKBio-style seconds. 0 stays 0.
function zkSecondsToYmd(v) {
  v = Number(v) || 0;
  if (v <= 99999999) return v;
  const d = new Date((v + ZKTECO_EPOCH + siteOffsetHours() * 3600) * 1000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

module.exports = { zkSecondsToYmd, ZKTECO_EPOCH, toZktecoTimestamp, todayLocalISO, isExpired, validityWindow };
