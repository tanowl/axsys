'use strict';
/**
 * ZKTeco C3-400 TCP/IP Protocol Implementation
 *
 * The C3-400 (DGD series, firmware AC Ver 4.x) uses a two-layer protocol on
 * TCP port 4370:
 *   - Outer: binary framing (0xAA … 0x55) with direction/command/length and
 *     a 2-byte checksum (algorithm not fully reverse-engineered — the boards
 *     tested accept 0x0000)
 *   - Inner: plain ASCII text commands (key=value / positional format)
 *
 * The PC software connects TO each board (not the other way round) and polls
 * for new card swipes every ~5 seconds. Boards do not push events unprompted.
 *
 * This module handles:
 *   - Connection and 6-step handshake (two firmware variants)
 *   - Card swipe polling (binary 0x0B real-time-log poll; ASCII DATA QUERY
 *     pulls the records when the poll signals queued events)
 *   - Door control (CONTROL DEVICE — open relay)
 *   - Card / user push and delete (DATA UPDATE / DATA DELETE user)
 *   - Board clock: read from the live poll's idle record, set with SetDeviceParam
 *     (CMD 0x03 `DateTime=<packed local time>`, captured from ZKBio); see setClock()
 *
 * Protocol reference: C3400_PROTOCOL.md (confirmed-working version).
 */

const net  = require('net');
const { EventEmitter } = require('events');

// ── Constants ──────────────────────────────────────────────────────────────
const ZK_PORT              = 4370;
const ZK_TIMEOUT_MS        = 10000;
const HANDSHAKE_TIMEOUT_MS = 15000;
// A whole connect attempt (TCP connect + handshake) never takes longer than this; then it fails
// and the adapter retries. Variant A's handshake can take up to 3 x 15 s.
const CONNECT_DEADLINE_MS  = parseInt(process.env.ZK_CONNECT_DEADLINE_MS || '60000', 10);
// Polls in a row that get no reply before a connected board is treated as down (0 = never).
const POLL_MISS_LIMIT      = (n => (Number.isFinite(n) && n >= 0 ? n : 3))(parseInt(process.env.ZK_POLL_MISS_LIMIT, 10));
const A_FULL_INIT = process.env.ZK_A_FULL_INIT !== 'false';

// Binary framing markers
const FRAME_START = 0xAA;
const FRAME_END   = 0x55;
const DIR_PC      = 0x01; // PC → Board
const DIR_BOARD   = 0x00; // Board → PC

// Command codes
const CMD = {
  AUTH:           0x01,
  DISCONNECT:     0x02, // PC → board: end the session (the SDK always sends this before closing; frees A boards' single slot)
  SET_PARAM:      0x04, // carries ASCII text commands
  CONTROL_OUTPUT: 0x05,
  GET_SCHEMA:     0x06,
  SET_OUTPUT:     0x07,
  POLL:           0x0B,
  GET_DATA:       0x08, // PullSDK GetDeviceData: table read (binary request, chunked reply)
  DATA_HEADER:    0x0D, // board → PC: size header that answers GET_DATA
  DATA_ACK:       0x0E, // PC → board: "send me the data starting at this byte offset"
  DATA_FREE:      0x0F, // PC → board: transfer finished, release the buffer
  MARK_READ:      0x19, // PC → board [table]: commit — advance the NewRecord marker past what was just sent
  MARK_UNREAD:    0x1A, // PC → board [table]: roll back — leave the marker where it was (SDK sends this on failure)
  PULL_RTLOG:     0x79, // GET real-time log / pull card-event records (ZKBio uses AA 01 79 00 00 … 55)
  CONNECT:        0x76,
  RESPONSE:       0xC8, // board → PC ACK / response
  CHALLENGE:      0xC9, // board → PC handshake challenge
  COMM_SYNC:      0x7B, // carries ASCII commKey= synchronisation (variant A re-challenge)
};

// Known-good handshake packets — checksum bytes taken verbatim from
// Wireshark captures of ZKBio Access (see C3400_PROTOCOL.md §Raw Packet Reference).
const HS_CONNECT = Buffer.from([0xAA, 0x01, 0x76, 0x04, 0x00, 0xFE, 0xFE, 0xFE, 0xFE, 0x46, 0x77, 0x55]);
const HS_AUTH    = Buffer.from([0xAA, 0x01, 0x01, 0x00, 0x00, 0x50, 0x3C, 0x55]);
const HS_SCHEMA  = Buffer.from([0xAA, 0x01, 0x06, 0x00, 0x00, 0xE1, 0xFD, 0x55]);
// Variant A boards may answer HS_AUTH with a SECOND challenge instead of the
// success ACK. ZKBio Access answers that re-challenge with this CMD 0x7B frame
// (payload `commKey=,area=O`), after which the board ACKs 0x8002. Captured
// verbatim from addtest.pcapng (both 192.168.0.110 sessions).
const HS_COMMKEY  = Buffer.from([0xAA, 0x01, 0x7B, 0x0F, 0x00, 0x63, 0x6F, 0x6D, 0x6D, 0x4B, 0x65, 0x79, 0x3D, 0x2C, 0x61, 0x72, 0x65, 0x61, 0x3D, 0x4F, 0xBE, 0x90, 0x55]);

// Start index carried by the variant B real-time-log poll — captured verbatim
// from ZKBio Access traffic. The board answers every 0x0B poll with this index
// in the frame, so it is safe to repeat.
const RTLOG_INDEX = Buffer.from([0x47, 0xC6, 0x10, 0xFF]);

// ZKTeco timestamps count seconds since 1999-07-05 00:00:00 AEST (UTC+10),
// i.e. Unix epoch 931096800 — verified empirically from ZKBio Access command log.
const ZKTECO_EPOCH = 931096800;

// Real-time-log event code → description (values confirmed on C3-400 via the
// CMD 0x79 pull). Codes observed across the boards:
//   0       = access granted / normal open
//   208, 22 = access granted on this board family too (relay fired — confirmed
//             live on .110: card 12460511 → 208, 9246678 → 0, both opened).
//   255     = access denied
//   8       = reader event without a card (e.g. sensor/no-card)
//   206     = Device Start: a controller-level record (door 0, card 0, pin 0,
//             verify 200) the board writes when a comms session starts - hourly
//             on these boards as they recycle the session. NOT a door event and
//             not an alarm (it was once labelled 'Door Sensor' and imported as
//             an alarm, ~70 false alarms a day).
//   27      = was labelled 'Card Swipe' but on these boards appears WITH the
//             is_alarm flag and no card → a door-alarm/held-open event.
//            Kept as 'Card Swipe' for back-compat but device-specific.
// Unknown codes fall back to `Event <n>` so reports never silently merge codes.
// (Enumeration deliberately incomplete — see C3400_PROTOCOL.md §Open Questions.)
const EVENT_TYPE = {
  0:    'Access Granted', // normal open
  1:    'Entry',
  2:    'Exit',
  5:    'Door Alarm',
  8:    'Reader Event',
  22:   'Access Granted',
  20:   'Too Short Punch Interval', // seen live: repeat swipe within the door's open time
  23:   'Access Denied',          // seen live with a known PIN (card valid, not allowed here/now)
  27:   'Unregistered Card',      // seen live: unknown card on the board (PIN 0)
  42:   'Wiegand Format Error',   // seen live: reader frame the board could not decode (e.g. D0/D1 swapped), card 0, verify 200
  202:  'Door Opened (button/remote)', // card 0, no PIN: seen on 1-4 door 2, 5-8 doors 2-4 during web-app/exit opens - exact trigger unconfirmed
  206:  'Device Start',
  208:  'Access Granted',
  255:  'Access Denied',
};

// Codes that report a failed or refused read, never an open. A record with one of these keeps its
// own label even when it carries no card or PIN (a Wiegand format error has neither), instead of
// being reported as a button/remote open.
const NOT_AN_OPEN = new Set([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 41, 42]);

// Controller-level records: no door, no card, never an alarm.
const SYSTEM_EVENTS = new Set([206]);

// ZKTeco "time_second" is a PACKED local-time value, not Unix-minus-offset:
//   ((((yy*12 + (mon-1))*31 + (day-1))*24 + hh)*60 + mm)*60 + ss,  yy = year-2000
// in the board's own local clock. (The old fixed-epoch formula only held within
// one calendar month.) Verified against live .192 poll replies (2026-11-15).
function decodeZkTime(n) {
  let t = Number(n);
  const ss = t % 60; t = Math.floor(t / 60);
  const mm = t % 60; t = Math.floor(t / 60);
  const hh = t % 24; t = Math.floor(t / 24);
  const day = (t % 31) + 1; t = Math.floor(t / 31);
  const mon = (t % 12) + 1; t = Math.floor(t / 12);
  return { year: 2000 + t, month: mon, day, hour: hh, minute: mm, second: ss };
}
function encodeZkTime({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  return ((((((year - 2000) * 12 + (month - 1)) * 31 + (day - 1)) * 24 + hour) * 60 + minute) * 60) + second;
}
const pad2 = n => String(n).padStart(2, '0');
// Board-local wall clock as 'YYYY-MM-DD HH:MM:SS' (what the board shows).
function zkTimeToLocalString(n) {
  const d = decodeZkTime(n);
  return `${d.year}-${pad2(d.month)}-${pad2(d.day)} ${pad2(d.hour)}:${pad2(d.minute)}:${pad2(d.second)}`;
}

// ── Site wall clock (for setting board clocks) ──
// The boards keep plain local wall time with no zone or daylight saving of their own, so AXSYS
// writes the site's local time (SITE_TZ, the same zone the containers run in), worked out with
// Intl so the daylight-saving changes are right whatever TZ the process itself has.
function siteTz() { return process.env.SITE_TZ || process.env.TZ || 'Australia/Sydney'; }
const _wallFmt = new Map();
function siteWallFields(date = new Date(), tz = siteTz()) {
  let f = _wallFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    _wallFmt.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(date).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second };
}
// The packed board time for this moment in the site's zone.
function siteZkTime(date = new Date(), tz = siteTz()) { return encodeZkTime(siteWallFields(date, tz)); }
// A packed time as plain seconds of wall clock (differences between two of them are real seconds).
function zkWallSeconds(n) {
  const d = decodeZkTime(n);
  return Date.UTC(d.year, d.month - 1, d.day, d.hour, d.minute, d.second) / 1000;
}
// How far the board's clock is ahead (+) or behind (-) the site's, in seconds, for a board time
// `zk` seen at `at` (ms since epoch).
function clockDrift(zk, at, tz = siteTz()) { return zkWallSeconds(zk) - zkWallSeconds(siteZkTime(new Date(at), tz)); }
// A board time we can believe: year 2020-2099 and a real calendar date.
function plausibleZkTime(n) {
  if (!Number.isFinite(n) || n <= 0) return false;
  const d = decodeZkTime(n);
  if (d.year < 2020 || d.year > 2099) return false;
  const back = new Date(Date.UTC(d.year, d.month - 1, d.day));
  return back.getUTCDate() === d.day && back.getUTCMonth() === d.month - 1;
}
const fmtDrift = s => (s == null ? '?' : `${s > 0 ? '+' : s < 0 ? '-' : '+'}${Math.abs(Math.round(s))} s`);



// Live (0x0B poll) record size: 16 bytes with an integer pin, 36 with a text pin. The schema
// decides; if the reply length only fits the other size, trust the length.
// True when a poll reply body is parameter text (`Name=value`, optionally several, separated by
// commas, tabs or CR/LF, NUL-padded), not live records. A real record can never pass: its door
// byte (1-4) and verify-type byte are control characters.
function isParamText(body) {
  if (!body || body.length < 3) return false;
  const s = body.toString('latin1').replace(/\0+$/, '');
  return /^[A-Za-z][A-Za-z0-9_~]*=/.test(s) && /^[\x20-\x7e\t\r\n]*$/.test(s);
}

function rtRecordSize(bodyLen, textPin) {
  const want = textPin ? 36 : 16, other = textPin ? 16 : 36;
  if (bodyLen % want !== 0 && bodyLen % other === 0) return other;
  return want;
}

// Decode one live record (16- or 36-byte layout, see C3Controller._parseRtRecords).
function decodeRtRecord(rec) {
  const t = rec.length === 36 ? 20 : 0; // extra bytes taken by the text pin (24 bytes instead of 4)
  let pin;
  if (t) {
    const txt = rec.subarray(4, 28).toString('latin1').replace(/\0[\s\S]*$/, '');
    pin = /^\d+$/.test(txt) ? Number(txt) : 0;
  } else {
    pin = rec.readUInt32LE(4);
  }
  return {
    cardNo: rec.readUInt32LE(0), pin, verify: rec[4 + t + 4], door: rec[4 + t + 5], rawEvent: rec[4 + t + 6],
    inout: rec[4 + t + 7], zk: rec.readUInt32LE(4 + t + 8), raw: rec.toString('hex'),
  };
}

// Build the adapter event for one board record. Shared by the live poll (16-byte
// records) and the stored-history pull so both produce identical events and the
// same `sourceKey`, which lets AXSYS drop a swipe it already stored live.
function buildEvent(ctrl, f) {
  // Records with no personnel ID, no door and a 0xFFxxxxxx "card" are not card
  // swipes - seen on the live boards when a door is opened by the exit button or
  // a remote/web open. Don't report the junk value as a card (it would otherwise
  // be captured by an enrolment reader as a new card).
  // System records (Device Start) are not door events: keep their own label.
  const system = SYSTEM_EVENTS.has(f.rawEvent);
  const noCard = !system && f.pin === 0 && (f.cardNo === 0 ? f.rawEvent !== 27 : (f.door === 0 && f.cardNo >= 0xFF000000));
  const failedRead = noCard && NOT_AN_OPEN.has(f.rawEvent);
  return {
    controller:   ctrl.name,
    controllerIp: ctrl.ip,
    controllerSn: ctrl.serial,
    cardNumber:   (noCard || system) ? null : String(f.cardNo),
    pin:          f.pin ? String(f.pin) : null,
    door:         f.door,
    verified:     String(f.verify),
    eventType:    noCard && !failedRead ? 'Door Opened (button/remote)' : (EVENT_TYPE[f.rawEvent] || `Event ${f.rawEvent}`),
    rawEventType: f.rawEvent,
    direction:    f.inout === 1 ? 'out' : 'in',
    isUnknown:    !f.cardNo && !noCard && !system,
    isAlarm:      f.rawEvent === 5,
    isSystem:     system,
    ts:           zkTimeToLocalString(f.zk),   // board-local wall clock
    raw:          f.raw,
    // junk "card" values on no-card records differ between the live poll and the
    // stored log, so they are left out of the key
    sourceKey:    `${ctrl.serial || ctrl.ip}:${f.zk}:${noCard ? 0 : f.cardNo}:${f.door}:${f.rawEvent}`,
  };
}

// ── Stored transaction history (PullSDK GetDeviceData, table 5 "transaction") ──
// Decoded from the vendor plcommpro.dll and a Wireshark capture of its
// GetDeviceData call against a variant B board (2026-11-17). READ-ONLY: this
// reads the board's own event log and changes nothing on the board.
//   request  0x08  [token] 05 07 01 02 03 04 05 06 07 00 00
//                  = table id 5, 7 fields (indexes 1..7 from the board schema,
//                    Cardno,Pin,Verified,DoorID,EventType,InOutState,Time_second),
//                    then two empty option bytes (no NewRecord marker)
//   reply    0x0D  [token] status(1) total(4) orig(4) hash(4) chunk(4)   (all LE)
//   loop     PC 0x0E [token] offset(4)  →  board 0xC8 [token] offset(4) data…
//   finish   PC 0x0F [token]  (board ACKs 0xC8)
// The data stream starts with the 9-byte echo `05 07 01..07`, then records. Each
// record is 7 length-prefixed little-endian fields, zero stored as `01 00`.
const HISTORY_QUERY = Buffer.from([5, 7, 1, 2, 3, 4, 5, 6, 7, 0, 0]);
// NewRecord variant (capture of the vendor SDK against a variant-B board, 2026-11-17):
// same query with the option bytes `01 01 00`. The board returns only rows past its
// read marker; the marker moves ONLY when the PC then sends MARK_READ [5].
const NEWRECORD_QUERY = Buffer.from([5, 7, 1, 2, 3, 4, 5, 6, 7, 1, 1, 0]);
const TRANSACTION_TABLE = Buffer.from([5]);
// Column order the history parser expects (matched to the board schema by name).
const HISTORY_FIELDS = ['Cardno', 'Pin', 'Verified', 'DoorID', 'EventType', 'InOutState', 'Time_second'];
const ZK_TIME_MAX = 3_200_000_000; // far beyond year 2099 in packed form

// `textPin`: the board keeps Pin as a string (schema `Pin=s2`), stored as `[len][ascii digits]`
// instead of a little-endian integer. Read as an integer it comes out as junk ("0" = 48) and
// longer pins (> 4 bytes) made the row look malformed, so it was skipped.
function _historyRecordAt(st, o, textPin = false) {
  let p = o;
  const f = [];
  for (let k = 0; k < 7; k++) {
    if (p >= st.length) return null;
    const l = st[p];
    if (p + 1 + l > st.length) return null;
    if (k === 1 && textPin) {
      if (l > 24) return null;
      const txt = st.subarray(p + 1, p + 1 + l).toString('latin1').replace(/\0+$/, '');
      if (!/^\d*$/.test(txt)) return null;
      f.push(txt ? Number(txt) : 0);
      p += 1 + l;
      continue;
    }
    if (l > (k === 0 ? 8 : 4)) return null; // card may be a long (L) column
    let v = 0;
    for (let i = l - 1; i >= 0; i--) v = v * 256 + st[p + 1 + i];
    f.push(v);
    p += 1 + l;
    if (k === 6 && l !== 4) return null; // time is always 4 bytes
  }
  if (f[6] <= 0 || f[6] > ZK_TIME_MAX) return null;
  return { f, next: p };
}

// Decode a GetDeviceData transaction stream into records. Tolerates the rare
// malformed row (2 in 72k on the live B board) by resyncing to the next run of
// valid records; `skipped` counts those. A trailing partial record is dropped.
function parseHistoryRecords(stream, { headerLen = 9, textPin = false } = {}) {
  const records = [];
  let skipped = 0;
  let o = headerLen;
  const chainOk = (at, n = 4) => {
    for (let i = 0; i < n; i++) {
      const r = _historyRecordAt(stream, at, textPin);
      if (!r) return i > 0 && at >= stream.length - 40; // end of data is fine
      at = r.next;
    }
    return true;
  };
  while (o < stream.length) {
    const r = _historyRecordAt(stream, o, textPin);
    if (r) {
      const [cardNo, pin, verify, door, event, inout, zk] = r.f;
      records.push({ cardNo, pin, verify, door, event, inout, zk, ts: zkTimeToLocalString(zk) });
      o = r.next;
      continue;
    }
    if (stream.length - o < 40) break; // partial tail
    let found = false;
    for (let k = 1; k < 48; k++) {
      if (chainOk(o + k)) { o += k; skipped++; found = true; break; }
    }
    if (!found) break;
  }
  return { records, skipped };
}

// Board timezone table order (schema table 4): 3 slots per day, Sun first.
const TIMEZONE_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Build a DATA UPDATE timezone command from an AXSYS schedule `days` object
// ({"Mon":{"enabled":true,"start":"08:00","end":"18:00"}, ...}).
//
// Each day has up to 3 slots on the board; AXSYS schedules carry one window
// per day, so slot 1 gets the "HH:mm-HH:mm" range and slots 2-3 stay empty.
// A disabled (or missing) day leaves all its slots empty, i.e. no access.
//
// ⚠ The "HH:mm-HH:mm" range format is INFERRED — the command never appears in
// the ZKBio Access command log and the board's schema dump types the slot
// fields as integers (SunTime1=i2). Keep the format isolated here; it needs
// one live-board test (see C3400_PROTOCOL.md §DATA UPDATE timezone).
function buildTimezoneCmd(timezoneId, days) {
  const d = days || {};
  const slots = [];
  for (const day of TIMEZONE_DAYS) {
    const cfg = d[day] || d[day.toLowerCase()] || d[day.toUpperCase()] || null;
    const enabled = cfg && cfg.enabled && cfg.start && cfg.end;
    slots.push(`${day}Time1=${enabled ? `${cfg.start}-${cfg.end}` : ''}`, `${day}Time2=`, `${day}Time3=`);
  }
  return `DATA UPDATE timezone TimezoneId=${timezoneId} ${slots.join(' ')}`;
}

// ── Frame helpers ──────────────────────────────────────────────────────────
// Wrap a payload in the binary frame:
//   AA [dir] [cmd] [len lo] [len hi] [payload…] [chk hi] [chk lo] 55
// The length field is 2 bytes, little-endian (bytes 3-4) — confirmed against
// live boards: e.g. the challenge `aa 01 c9 01 00 f3 13 d9 55` has len=0x0001
// with payload `f3`, and a connect-ACK `aa 01 c8 04 00 … 55` has len=0x0004.
//
// The 2-byte frame checksum is CRC-16/ARC (reflected poly 0x8005, init 0,
// no xorout) computed over the bytes from index 1 (the dir byte) through the
// end of the payload — i.e. skipping the leading 0xAA and the trailing 0x55 —
// and stored little-endian (lo, hi). Reverse-engineered from the vendor's
// plcommpro/pltcpcomm SDK DLLs (CRC table embedded) and validated against all
// board-confirmed frames captured on .102/.105/.110 (see C3400_PROTOCOL.md).
function checksum(bytes) {
  // CRC-16/ARC over `bytes` (which must be dir..end-of-payload).
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
    }
    crc &= 0xFFFF;
  }
  return crc;
}

function buildFrame(cmd, payload = Buffer.alloc(0), dir = DIR_PC) {
  const frame = Buffer.alloc(5 + payload.length + 3);
  frame[0] = FRAME_START;
  frame[1] = dir;
  frame[2] = cmd;
  frame.writeUInt16LE(payload.length, 3);
  payload.copy(frame, 5);
  // Cover bytes [dir, cmd, lenlo, lenhi, payload] = index 1 .. (5+payload.length).
  const crc = checksum(frame.subarray(1, 5 + payload.length));
  frame[frame.length - 3] = crc & 0xff;
  frame[frame.length - 2] = (crc >> 8) & 0xff;
  frame[frame.length - 1] = FRAME_END;
  return frame;
}

// Parse one complete frame from the front of buf; returns null if incomplete.
function parseFrame(buf) {
  if (buf.length < 5 || buf[0] !== FRAME_START) return null;
  const payloadLen = buf.readUInt16LE(3);
  const totalLen   = 5 + payloadLen + 3;
  if (buf.length < totalLen) return null;
  return {
    dir:     buf[1],
    cmd:     buf[2],
    payload: buf.slice(5, 5 + payloadLen),
    totalLen,
  };
}

// ── C3Controller class ─────────────────────────────────────────────────────
class C3Controller extends EventEmitter {
  constructor({ name, ip, port = ZK_PORT, serial = '', password = '' }) {
    super();
    this.name     = name;
    this.ip       = ip;
    this.port     = port;
    this.serial   = serial;   // board serial, e.g. DGD0000000000000003 — required for DATA QUERY
    this.password = password; // board comm password (device/通讯密码); empty string = no password (factory default)
    this.socket    = null;
    this.connected = false;
    this.buffer    = Buffer.alloc(0);
    this._readers  = [];      // queued reads (byte-count for handshake, frames for commands)
    this.lastSeen  = null;
    this._txQueue  = Promise.resolve(); // serialises request/response transactions on the socket
    this.variant       = 'B';  // firmware variant, set by _handshake() (A = challenge, B = connect ACK)
    this._sessionId    = null; // variant B: Session ID (2 bytes) from the connect ACK, fixed per session
    this._msgSeq       = null; // variant B: Message Sequence (2 bytes, LE), starts at the board's seeded value
    this._warnedNoSerial = false;
    this._warnedUnexpectedResponse = false;
    this._warnedKeepOpenRead = new Set(); // doors whose GET OPTIONS read-back warned once
    this._seenRecords = null; // de-dup set of pulled record indexes
  }

  // ZKBio's session model for variant B boards (see C3400_PROTOCOL.md §Session
  // Tracking / adrobinoga-style): every poll and control frame carries a 4-byte
  // prefix = [Session ID (2, LE, fixed per connection)][Message Sequence (2, LE)].
  // The board seeds the counter in its connect ACK (captured as `… fe fe`, i.e.
  // −258) and the sequence is incremented by 1 for EACH frame sent, its value
  // echoed in the board's reply. Verified on .102/.105 (fb 4d fe fe → ff fe → 00 ff
  // → 01 ff → 02 ff…) and .102 in startstop.pcapng, and it matches ZKBio's own
  // traffic. Falls back to the captured probe index if a variant-B board has no
  // valid session/sequence yet.
  _nextToken() {
    if (this._msgSeq && this._msgSeq.length === 2 && this._sessionId && this._sessionId.length === 2) {
      // increment the 16-bit LE sequence by 1
      let lo = this._msgSeq[0];
      let hi = this._msgSeq[1];
      lo = (lo + 1) & 0xff;
      if (lo === 0) hi = (hi + 1) & 0xff;
      this._msgSeq[0] = lo;
      this._msgSeq[1] = hi;
      return Buffer.concat([this._sessionId, this._msgSeq]);
    }
    return RTLOG_INDEX;
  }

  // A variant B board has an active session token only once the connect ACK has
  // been consumed (sessionId + msgSeq set). Text/DATA QUERY frames are prefixed
  // with the rolling token and its reply stripped only in that state.
  _hasSession() {
    return this.variant === 'B' && this._sessionId && this._sessionId.length === 2 && this._msgSeq && this._msgSeq.length === 2;
  }

  // ── Connection ──────────────────────────────────────────────────────────
  // opts.timeoutMs: socket idle timeout while this attempt connects (default ZK_TIMEOUT_MS). The
  // adapter passes a short one right after a variant B board drops its session: during the board's
  // reset it accepts TCP and then says nothing, and a short timeout lets the next attempt start
  // sooner. Once the handshake is done the session goes back to ZK_TIMEOUT_MS.
  async connect({ timeoutMs = ZK_TIMEOUT_MS } = {}) {
    // A new socket means a fresh byte stream — drop any residue left in the
    // receive buffer by the previous connection (leftovers here have been
    // known to make reconnects read stale schema bytes as the challenge).
    this.buffer = Buffer.alloc(0);
    this._failReaders(new Error(`${this.name}: reconnecting`));
    this._pollMisses = 0;
    const prev = this.socket;
    if (prev && !prev.destroyed) { this.socket = null; try { prev.destroy(); } catch (_) {} } // retired: its handlers ignore it
    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      this.socket = sock;
      sock.setTimeout(timeoutMs);
      const born = Date.now();
      this._born = born;
      this._lastSent = null;

      // Every way this attempt can end settles the promise exactly once: handshake done, socket
      // error, socket closed or idle timeout before the handshake finished, or the overall deadline.
      // (A connect timeout used to destroy the socket without settling, so the adapter's
      // "attempt in flight" flag stayed set and the board was never retried.)
      let settled = false;
      let deadline = null;
      const fail = err => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (sock === this.socket) { this.connected = false; this._failReaders(err); }
        try { sock.destroy(); } catch (_) {}
        reject(err);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (timeoutMs !== ZK_TIMEOUT_MS) sock.setTimeout(ZK_TIMEOUT_MS);
        this.connected = true;
        this.emit('connected', this.name);
        resolve(true);
      };
      deadline = setTimeout(() => fail(new Error(`${this.name}: connect attempt unfinished after ${CONNECT_DEADLINE_MS} ms`)), CONNECT_DEADLINE_MS);
      if (deadline.unref) deadline.unref();

      this._wireSocket(sock, born, { pending: () => !settled, fail, timeoutMs });
      sock.connect(this.port, this.ip, async () => {
        this._recordWrites(sock, born);
        try {
          await this._runExclusive(() => this._handshake());
          finish();
        } catch (err) {
          fail(err);
        }
      });
    });
  }

  // Socket event handlers. They act only while `sock` is this controller's live socket: a socket
  // that was replaced (reconnect) or handed over (session recycle) is retired, and its late
  // data / close / error events must not touch the session that replaced it.
  // `attempt` (connect() only): { pending(), fail(err) } for the attempt still in progress.
  _wireSocket(sock, born, attempt = null) {
    const live = () => sock === this.socket;
    const trace = process.env.ZK_TRACE && (process.env.ZK_TRACE === 'all' || this.name.includes(process.env.ZK_TRACE) || this.ip.includes(process.env.ZK_TRACE));
    sock._owner = this;
    if (trace) sock.on('data', c => console.log(`[Trace] ${this.name} +${Date.now() - born}ms < ${c.toString('hex').slice(0, 120)}`));
    sock.on('data', chunk => { if (live()) this._onData(chunk); });
    // Diagnostics: who ends a session and what was last sent.
    sock.on('end', () => console.log(`[C3] ${this.name}: board closed the connection (FIN) ${Date.now() - born}ms after connect; last command sent 0x${(this._lastSent && this._lastSent.cmd != null ? this._lastSent.cmd : 0).toString(16)} at +${this._lastSent ? this._lastSent.at : '?'}ms${live() ? '' : ' (retired session)'}`));
    sock.on('close', hadError => console.log(`[C3] ${this.name}: socket closed${hadError ? ' with error' : ''} after ${Date.now() - born}ms${live() ? '' : ' (retired session)'}`));
    sock.on('timeout', () => {
      if (live() && attempt && attempt.pending()) {
        attempt.fail(new Error(`${this.name}: no reply within ${attempt.timeoutMs || ZK_TIMEOUT_MS} ms while connecting`));
        return;
      }
      try { sock.destroy(); } catch (_) {}   // the close handler reports it
    });
    sock.on('close', () => {
      if (!live()) return;
      if (attempt && attempt.pending()) attempt.fail(new Error(`${this.name}: connection closed while connecting`));
      this.connected = false;
      this._failReaders(new Error(`${this.name}: connection closed`));
      this.emit('disconnected', this.name);
    });
    sock.on('error', err => {
      if (!live()) return;
      this.connected = false;
      this.emit('error', { controller: this.name, error: err.message });
      this._failReaders(err);
      if (attempt && attempt.pending()) attempt.fail(err);
    });
  }

  // Record each frame sent so a FIN can name the last command (and ZK_TRACE logs it). Installed
  // once the TCP connect completes: Node resets socket.write when connect() starts, so a wrapper
  // set earlier was silently dropped. Records into whichever controller owns the socket now.
  _recordWrites(sock, born) {
    const rawWrite = sock.write.bind(sock);
    sock.write = (d, ...rest) => {
      try {
        const owner = sock._owner || this;
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
        owner._lastSent = { cmd: b.length > 2 ? b[2] : null, at: Date.now() - born };
        const t = process.env.ZK_TRACE;
        if (t && (t === 'all' || owner.name.includes(t) || owner.ip.includes(t))) console.log(`[Trace] ${owner.name} +${Date.now() - born}ms > ${b.toString('hex').slice(0, 120)}`);
      } catch (_) {}
      return rawWrite(d, ...rest);
    };
  }

  // Session recycle (make-before-break, sessionRecycle.js): take over `fresh`'s logged-in socket
  // and session state. Call inside this controller's _runExclusive, so no command is in flight.
  // The old socket is retired at once (its events are ignored from here on). Returns a function
  // that says goodbye on the old session and closes it.
  _adoptSession(fresh) {
    const old = this.socket;
    const bye = old && this.connected && old.writable
      ? buildFrame(CMD.DISCONNECT, this._hasSession() ? Buffer.from(this._nextToken()) : Buffer.alloc(0))
      : null;
    const sock = fresh.socket;
    fresh.socket = null;
    fresh.connected = false;
    for (const ev of ['data', 'end', 'close', 'timeout', 'error']) sock.removeAllListeners(ev);
    this.socket = sock;
    this.buffer = fresh.buffer;
    this._readers = [];
    this._pollMisses = 0;
    this.variant = fresh.variant;
    this._sessionId = fresh._sessionId;
    this._msgSeq = fresh._msgSeq;
    if (fresh._schema && fresh._schemaKey) { this._schema = fresh._schema; this._schemaKey = fresh._schemaKey; }
    this._born = fresh._born || Date.now();
    this._lastSent = null;
    this.lastSeen = new Date();
    this.connected = true;
    this._wireSocket(sock, this._born, null);
    return () => {
      if (!old) return;
      try {
        if (bye) {
          old.write(bye);
          const t = setTimeout(() => { try { old.destroy(); } catch (_) {} }, 300);
          if (t.unref) t.unref();
        } else old.destroy();
      } catch (_) { try { old.destroy(); } catch (__) {} }
    };
  }

  // Complete the C3-400 handshake. Two firmware variants exist in the field:
  //   A (e.g. 192.168.0.101/104, and 192.168.0.110 with the commKey step):
  //     CONNECT → 9-byte challenge (0xC9) → auth ACK. Some of these boards
  //     (e.g. .110) answer the auth with a SECOND challenge and require the CMD
  //     0x7B commKey frame; see HS_COMMKEY. The schema request is SKIPPED —
  //     these boards drop the session shortly after answering it, and the
  //     schema is unused by the adapter.
  //   B (e.g. 192.168.0.102/103/105): CONNECT → 12-byte ACK (0xC8) directly,
  //     no challenge. The schema response is requested but optional (some
  //     firmware replies with an empty ACK or nothing at all).
  async _handshake() {
    this.socket.write(HS_CONNECT);                                // 1. connect (magic FEFEFEFE)
    const first = await this._readFrame(HANDSHAKE_TIMEOUT_MS);    // 2. first reply
    if (first.cmd === CMD.CHALLENGE) {
      // Variant A: answer the challenge. Boards without a configured comm
      // password accept the fixed empty-payload frame captured from ZKBio;
      // with a password set it travels in the auth payload as a 4-byte
      // little-endian int — the standard ZKTeco SDK format
      // (`AA 01 01 04 00 <pw LE> <chk> 55`, e.g. zkemkeeper SetCommPassword).
      // Some boards (e.g. 192.168.0.110) answer HS_AUTH with a SECOND
      // challenge instead of the success ACK; the correct response is the CMD
      // 0x7B commKey frame, after which the board ACKs 0x8002. Boards that
      // accept the auth directly skip that step.
      this.variant = 'A';
      this.socket.write(this.password
        ? buildFrame(CMD.AUTH, buildLeInt(Number(this.password) || 0, 4))
        : HS_AUTH);                                             // 3. auth
      let reply = await this._readFrame(HANDSHAKE_TIMEOUT_MS);    // 4. ACK — 0x8002 = success
      if (reply.cmd === CMD.CHALLENGE) {
        // 4b. commKey=,area=O — captured verbatim from ZKBio with an empty
        // password. With a board password configured the value is carried
        // here as `commKey=<password>,area=O` (INFERRED — same command, value
        // filled; needs one live-board test, see C3400_PROTOCOL.md).
        this.socket.write(this.password
          ? buildFrame(CMD.COMM_SYNC, Buffer.from(`commKey=${this.password},area=O`, 'ascii'))
          : HS_COMMKEY);
        reply = await this._readFrame(HANDSHAKE_TIMEOUT_MS);
      }
      if (reply.cmd !== CMD.RESPONSE) {
        throw new Error(`${this.name}: auth rejected (${reply.payload.toString('hex') || `cmd 0x${reply.cmd.toString(16)}`})`);
      }
      // Follow the vendor SDK's session start exactly (verified on .191: it holds the session through
      // many requests): connect, auth, SCHEMA request (0x06), then the CMPT clock handshake. Skipping
      // these was a workaround from when ZKBio contended for the single connection; the A boards drop
      // a session that jumps straight to polling. Set ZK_A_FULL_INIT=false to restore the old behaviour.
      if (A_FULL_INIT) {
        this.socket.write(buildFrame(CMD.GET_SCHEMA, Buffer.alloc(0)));
        this._applySchema(await this._collectResponse(1500, 200, false)); // schema reply (~900 bytes), not fatal
      }
      console.log(`[C3] ${this.name}: firmware variant A (challenge handshake)`);
    } else if (first.cmd === CMD.RESPONSE) {
      // Variant B: the board ACKed the connection directly — no challenge. The
      // ACK payload carries the 4-byte Session ID + Message Sequence seed. ZKBio
      // reads this here and carries it in every subsequent frame (polls AND
      // control frames), incrementing the sequence per command; without it the
      // board rejects the frame.
      this.variant = 'B';
      this._sessionId = Buffer.from(first.payload.slice(0, 2)); // 2-byte session id, fixed per session
      this._msgSeq    = Buffer.from(first.payload.slice(2, 4)); // 2-byte LE sequence (starts e.g. `fe fe` = −258)
      console.log(`[C3] ${this.name}: firmware variant B (connect ACK, no challenge) session=${this._sessionId.toString('hex')} seq0=${this._msgSeq.toString('hex')}`);
      // ⚠ Board password on variant B: the connect ACK path never sends the
      // CMD 0x01 auth frame, and no password-protected variant-B capture
      // exists — how the comm password is presented on these boards is an
      // open question (see C3400_PROTOCOL.md). The password is currently
      // ignored here; boards with a password set will reject the session.
      // 5. request schema — ZKBio carries the rolling token in this frame too
      //    (aa 01 06 04 00 <token> …). Optional; not fatal if unanswered.
      this.socket.write(buildFrame(CMD.GET_SCHEMA, Buffer.from(this._nextToken())));
      // 6. Drain the schema response (a single large frame — 2-byte length
      //    allows >255-byte payloads). Not fatal: firmware that never sends it
      //    must not break the connection.
      this._applySchema(await this._collectResponse(1000, 150, false));
    } else {
      throw new Error(`${this.name}: unexpected reply to connect (cmd 0x${first.cmd.toString(16)}: ${first.payload.toString('hex')})`);
    }
  }

  // Keep the board's own table layout from its schema reply. Kept across reconnects: a later
  // session whose schema reply is missing or unreadable keeps the last good one.
  _applySchema(text) {
    const schema = parseSchema(text);
    if (!schema[1] && !schema[2]) return;
    const prev = this._schemaKey;
    this._schema = schema;
    const desc = id => (schema[id] ? schema[id].fields.map(f => `${f.name}=${f.type}${f.id}`).join(',') : 'none');
    this._schemaKey = `${desc(1)}|${desc(2)}|${desc(5)}`;
    if (this._schemaKey !== prev) console.log(`[C3] ${this.name}: table layout from board: user(${desc(1)}) userauthorize(${desc(2)}) transaction(${desc(5)})`);
  }

  // Handle inbound bytes (also used directly by unit tests with a fake socket).
  _onData(chunk) {
    this.lastSeen = new Date();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this._drain();
  }

  disconnect() {
    const sock = this.socket;
    if (sock) {
      // Tell the board we're leaving (what the vendor SDK does) so it frees the session at once,
      // instead of holding it until it times out - A boards only allow one connection.
      try {
        if (this.connected && sock.writable) {
          const body = this._hasSession() ? Buffer.from(this._nextToken()) : Buffer.alloc(0);
          sock.write(buildFrame(CMD.DISCONNECT, body));
          setTimeout(() => { try { sock.destroy(); } catch (_) {} }, 300);
        } else sock.destroy();
      } catch (_) { try { sock.destroy(); } catch (__) {} }
    }
    this.connected = false;
  }

  // ── Send / receive ──────────────────────────────────────────────────────
  // Send an ASCII text command wrapped in a binary frame and return the
  // board's text response (trimmed). Empty string = no payload.
  async sendText(cmd, timeoutMs = ZK_TIMEOUT_MS) {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const text = Buffer.from(cmd + '\n', 'ascii');
      // Variant B frames carry the rolling Session ID + Message Sequence prefix.
      const payload = this._hasSession() ? Buffer.concat([Buffer.from(this._nextToken()), text]) : text;
      const frame = buildFrame(CMD.SET_PARAM, payload);
      const pending = this._readFrame(timeoutMs); // register before writing so a fast reply is not missed
      this.socket.write(frame);
      const resp = await pending;
      if (resp.cmd !== CMD.RESPONSE) return ''; // non-ACK frame — nothing usable
      // Variant B replies echo the session/seq token; strip it before reading text.
      const body = this._hasSession() ? resp.payload.subarray(4) : resp.payload;
      return body.toString('ascii').trim();
    });
  }

  // Serialise request/response transactions on the socket. The C3-400
  // protocol is strictly request/response — if a door-open or time-sync
  // command ran while a poll was reading, both would steal each other's
  // reply frames and desynchronise the stream.
  _runExclusive(fn) {
    this._txQueue = this._txQueue.catch(() => {}); // one failure must not block the queue
    this._inFlight = (this._inFlight || 0) + 1;
    const run = this._txQueue.then(fn);
    const done = () => { this._inFlight--; };
    run.then(done, done);
    this._txQueue = run.catch(() => {});
    return run;
  }

  // True when no command is running or queued on this board's session.
  isIdle() { return !this._inFlight; }

  // Send an ASCII text command and collect the ENTIRE text response, which
  // may span several binary frames (each frame payload is capped at 255 bytes
  // and a transaction line is ~100 bytes, so a burst of swipes — e.g. after a
  // board reboot — arrives in multiple frames). sendText() reads a single ACK
  // frame and would leave the rest in the buffer to corrupt the next command's
  // reply; this keeps reading until the board goes quiet.
  async queryData(cmd, timeoutMs = ZK_TIMEOUT_MS, quietMs = 200, fatal = true) {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const text = Buffer.from(cmd + '\n', 'ascii');
      // Variant B frames carry the rolling Session ID + Message Sequence prefix.
      const payload = this._hasSession() ? Buffer.concat([Buffer.from(this._nextToken()), text]) : text;
      const pending = this._collectResponse(timeoutMs, quietMs, fatal, true); // register before writing so a fast reply is not missed
      this.socket.write(buildFrame(CMD.SET_PARAM, payload));
      let raw = await pending;
      if (this._hasSession() && typeof raw === 'object' && raw && raw.length >= 4) raw = raw.subarray(4); // strip echoed token
      return (Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '')).toString('ascii').trim();
    });
  }

  // Queue a read that consumes every frame of a multi-frame response and
  // resolves with the concatenated payload (raw = Buffer, otherwise trimmed
  // ASCII text) once the board goes quiet.
  // If no frame arrives at all within timeoutMs: with fatal=true the socket is
  // torn down (a board that stops answering is broken); with fatal=false the
  // read simply resolves with '' so optional exchanges (e.g. schema, polls,
  // clock sync) can be skipped without losing the connection.
  _collectResponse(timeoutMs, quietMs, fatal = true, raw = false) {
    return new Promise((resolve, reject) => {
      const reader = {
        collect: true,
        chunks:  [],
        quietMs,
        raw,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this._readers.indexOf(reader);
          if (i >= 0) this._readers.splice(i, 1);
          if (fatal) {
            this.connected = false;
            try { this.socket.destroy(); } catch (_) {}
            reject(new Error(`Timeout waiting for ${this.name}`));
          } else {
            resolve('');
          }
        }, timeoutMs),
      };
      this._readers.push(reader);
      this._drain(); // resolve immediately if data is already buffered
    });
  }

  // Restart the quiet timer — called after each frame of a collected response.
  // When it fires, the board has finished sending and the response resolves.
  _kickCollect(reader) {
    clearTimeout(reader.timer);
    reader.timer = setTimeout(() => {
      const i = this._readers.indexOf(reader);
      if (i >= 0) this._readers.splice(i, 1);
      if (reader.raw) {
        // Keep the per-frame payloads: each board reply frame carries its own session
        // token, so callers that decode records must not parse the joined buffer.
        const joined = Buffer.concat(reader.chunks);
        joined.frames = reader.chunks.slice();
        reader.resolve(joined);
      } else {
        reader.resolve(Buffer.concat(reader.chunks).toString('ascii').trim());
      }
    }, reader.quietMs);
  }

  // Queue a read of exactly n bytes (used by the handshake).
  _readN(n, timeoutMs) {
    return new Promise((resolve, reject) => {
      this._enqueueRead({ need: n, resolve, reject, timeoutMs });
    });
  }

  // Queue a read of one complete binary frame.
  _readFrame(timeoutMs = ZK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      this._enqueueRead({ frame: true, resolve, reject, timeoutMs });
    });
  }

  _enqueueRead(reader) {
    reader.timer = setTimeout(() => {
      const i = this._readers.indexOf(reader);
      if (i >= 0) this._readers.splice(i, 1);
      this.connected = false;
      try { this.socket.destroy(); } catch (_) {}
      reader.reject(new Error(`Timeout waiting for ${this.name}`));
    }, reader.timeoutMs);
    this._readers.push(reader);
    this._drain(); // resolve immediately if data is already buffered
  }

  _failReaders(err) {
    for (const r of this._readers) { clearTimeout(r.timer); r.reject(err); }
    this._readers = [];
  }

  // Satisfy queued readers from the receive buffer (FIFO). The protocol is
  // request/response (boards don't push), so one outstanding read at a time.
  _drain() {
    while (this.buffer.length > 0 && this._readers.length > 0) {
      const reader = this._readers[0];
      // Frame readers must start on 0xAA: drop stray leading bytes (the board
      // sometimes sends a 6-byte `01 00 00 00 00 00` blob ahead of a reply).
      if ((reader.collect || reader.frame) && this.buffer[0] !== FRAME_START) {
        const i = this.buffer.indexOf(FRAME_START);
        this.buffer = i < 0 ? Buffer.alloc(0) : this.buffer.slice(i);
        if (!this.buffer.length) return;
      }
      if (reader.collect) {
        // Consume every complete frame currently buffered; each one restarts
        // the quiet timer so the whole multi-frame response is captured.
        const frame = parseFrame(this.buffer);
        if (!frame) return; // wait for the rest of the frame
        this.buffer = this.buffer.slice(frame.totalLen);
        if (frame.payload.length) reader.chunks.push(frame.payload);
        this._kickCollect(reader);
        continue;
      }
      let consumed = null;
      if (reader.frame) {
        const frame = parseFrame(this.buffer);
        if (!frame) return; // wait for the rest of the frame
        consumed = frame.totalLen;
      } else {
        if (this.buffer.length < reader.need) return;
        consumed = reader.need;
      }
      const data = this.buffer.slice(0, consumed);
      this.buffer = this.buffer.slice(consumed);
      this._readers.shift();
      clearTimeout(reader.timer);
      reader.resolve(reader.frame ? parseFrame(data) : data);
    }
  }

  // ── Card swipe polling ──────────────────────────────────────────────────
  // Live polling keeps the session alive with the binary real-time-log poll
  // (CMD 0x0B). When the 0x0B reply exceeds the no-event block length (>20 bytes
  // variant A, >28 bytes variant B) the board is signalling queued card events.
  // Those records are then PULLED with the binary CMD 0x79 get-real-time-log
  // request (AA 01 79 00 00 … 55, payload = tab/CRLF key=value lines) — NOT the
  // ASCII `DATA QUERY` text command, which these boards only echo back.
  // Reverse-engineered from the vendor PullSDK DLL (plcommpro.dll) and the
  // ZKBio Access captures in remoteopen.pcapng.
  async pollEvents() {
    if (!this.connected) return;
    // The 0x0B real-time-log reply CARRIES the swipe: payload = [4-byte session
    // token on variant B] + N x 16-byte records. An idle board returns one record
    // with event=0xFF. (Confirmed live on .192, variant B, 2026-11-15; variant A
    // uses the same record without the token — to be confirmed on .191.)
    const poll = await this._poll0B();
    // _poll0B resolves '' (not a Buffer) when nothing came back within its timeout. A board that
    // stops answering while the TCP session still looks open (cable pulled, traffic blocked: tested
    // in production 2026-12-23, nothing was logged for 70 s and the session came back only 51 s after
    // the block was lifted) is treated as down after POLL_MISS_LIMIT polls in a row, so the normal
    // reconnect path runs and door opens wait or fail instead of queueing on a dead socket.
    if (!Buffer.isBuffer(poll)) {
      this._pollMisses = (this._pollMisses || 0) + 1;
      if (POLL_MISS_LIMIT > 0 && this._pollMisses >= POLL_MISS_LIMIT && this.connected) this._dropSilent();
      return;
    }
    this._pollMisses = 0;
    if (!poll.length) return;
    this._parseRtRecords(poll);
  }

  // The board stopped answering: end the session the same way a closed socket does.
  _dropSilent() {
    const sock = this.socket;
    console.warn(`[C3] ${this.name}: ${this._pollMisses} polls in a row unanswered - treating the board as down and reconnecting`);
    this._pollMisses = 0;
    this.connected = false;
    if (sock) { try { sock.destroy(); } catch (_) {} }   // its close handler emits 'disconnected'
  }

  // Record layout (16 bytes, little-endian):
  //   0-3 cardno | 4-7 pin (personnel ID) | 8 verify type (4 = card) | 9 door (eventaddr) | 10 event | 11 in/out | 12-15 time_second
  // Door confirmed from a swipe at door 2 (record `...04 02 d0 00`). Byte 8 = verify type
  // and byte 11 = in/out are inferred (matching the PullSDK record fields); raw hex is
  // attached to each emitted event so they can be checked.
  // Boards that keep Pin as a string send 36-byte records instead, with the pin as 24 bytes of
  // NUL-padded ASCII (captured on a variant A board, 2026-12-16):
  //   0-3 cardno | 4-27 pin text | 28 verify | 29 door | 30 event | 31 in/out | 32-35 time_second
  _parseRtRecords(payload) {
    // Diagnostic: log whenever the reply differs from the previous one (ignoring the rolling
    // session token and the board clock in the last 4 bytes) so lost swipes can be diagnosed.
    try {
      const frames0 = payload.frames && payload.frames.length ? payload.frames : [payload];
      const core = frames0.map(f => {
        const h = Buffer.from(f).toString('hex');
        return (this._hasSession() || this.variant === 'B' ? h.slice(8) : h).slice(0, -8);
      }).join('|');
      if (core !== this._lastPollCore) {
        this._lastPollCore = core;
        console.log(`[C3] ${this.name} poll reply changed: ${frames0.map(f => Buffer.from(f).toString('hex')).join(' | ')}`);
      }
    } catch (_) {}
    // One board reply = one or more frames; each frame is [4-byte token on variant B] + N records.
    const frames = payload.frames && payload.frames.length ? payload.frames : [payload];
    let count = 0;
    for (const fr of frames) {
     const body = this._hasSession() || this.variant === 'B' ? fr.subarray(4) : fr; // strip echoed session token
     // A late answer to a parameter read (readParams, e.g. readClock's `DateTime=8671447` after its
     // 1500 ms wait ran out) can arrive as the next poll's reply. It is key=value text, not records:
     // 16 bytes of it decoded as a junk event on a production board after a clock set, 2026-12-24.
     if (isParamText(body)) {
      console.log(`[C3] ${this.name}: ignored a late parameter reply in a poll: ${body.toString('ascii').slice(0, 60)}`);
      continue;
     }
     const size = rtRecordSize(body.length, this._textPin());
     for (let off = 0; off + size <= body.length; off += size) {
      const f = decodeRtRecord(body.subarray(off, off + size));
      if (f.rawEvent === 0xFF) {                       // idle / door-status record, not an event
        // ...but it carries the board's clock right now: the cheapest way to read it (no command).
        if (plausibleZkTime(f.zk)) this._clockObs = { zk: f.zk, at: Date.now(), via: 'poll' };
        continue;
      }
      const dupKey = `${this.ip}:${f.zk}:${f.cardNo}:${f.rawEvent}:${f.door}`;
      if (!this._seenRecords) this._seenRecords = new Set();
      if (this._seenRecords.has(dupKey)) continue;
      this._seenRecords.add(dupKey);
      if (this._seenRecords.size > 20000) this._seenRecords = new Set([...this._seenRecords].slice(-10000));
      count++;
      this.emit('event', buildEvent(this, f));
     }
    }
    return count;
  }

  // The event-log request for this board. Most boards number the transaction columns
  // Cardno=1 … Time_second=7, which is HISTORY_QUERY as captured. Some older firmware puts Pin
  // first and the card number at column 8 (`transaction=5,Pin=s1,…,Time_second=i6,Index=i7,
  // Cardno=L8,…`); the board returns columns in the order asked, so ask for them by id in the
  // order the parser expects. Missing or unreadable schema: the captured query.
  _historyQuery(newOnly) {
    const base = newOnly ? NEWRECORD_QUERY : HISTORY_QUERY;
    const t = this._schema && this._schema[5];
    if (!t) return base;
    const ids = HISTORY_FIELDS.map(n => {
      const f = t.fields.find(x => x.name.toLowerCase() === n.toLowerCase());
      return f ? f.id : null;
    });
    if (ids.some(id => id == null)) return base;
    return Buffer.from([5, 7, ...ids, ...base.subarray(9)]);
  }

  // True when the board keeps Pin as a string: its transaction table says so, or (if the schema
  // reply had no transaction table) its user table does.
  _textPin() {
    const s = this._schema || {};
    for (const id of [5, 1]) {
      const pin = s[id] && s[id].fields.find(f => f.name.toLowerCase() === 'pin');
      if (pin) return pin.type === 's';
    }
    return false;
  }

  // Send the binary real-time-log pull (CMD 0x79). Variant B frames carry the
  // rolling Session ID + Message Sequence prefix; the reply (a CMD 0xC8 frame
  // with tab/CRLF key=value record text) echoes the token, which we strip.
  // Returns the record text, or '' if the board stays silent. Never fatal.
  async _pull79() {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const payload = this._hasSession() ? Buffer.from(this._nextToken()) : Buffer.alloc(0);
      const pending = this._collectResponse(ZK_TIMEOUT_MS, 250, false, true); // register before writing so a fast reply is not missed
      this.socket.write(buildFrame(CMD.PULL_RTLOG, payload));
      let raw = await pending;
      if (this._hasSession() && typeof raw === 'object' && raw && raw.length >= 4) raw = raw.subarray(4); // strip echoed token
      return (Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '')).toString('ascii');
    });
  }

  // Send the binary 0x0B poll frame (no payload on variant A, 4-byte index on
  // variant B — captured from ZKBio Access traffic) and return the reply
  // payload bytes, or null when the board stays silent. Never fatal: a board
  // that does not answer a poll must not kill the session.
  async _poll0B() {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const token = this.variant === 'A' ? Buffer.alloc(0) : Buffer.from(this._nextToken());
      const pending = this._collectResponse(3000, 200, false, true); // register before writing so a fast reply is not missed
      this.socket.write(buildFrame(CMD.POLL, token));
      return pending;
    });
  }


  _logUndecodedReply(payload) {
    if (this._warnedUnexpectedResponse) return;
    this._warnedUnexpectedResponse = true;
    console.warn(`[C3] ${this.name}: poll signalled events but CMD 0x79 returned no records ` +
      `(poll reply: ${payload.toString('hex').slice(0, 80)}…)`);
  }

  // First poll right after connect — pull anything queued so a board that only
  // keeps the session open briefly is drained promptly. 0x79 returns records the
  // board has buffered; an empty response just means nothing new.
  async pollCatchUp() {
    try {
      const poll = await this._poll0B();
      if (poll && poll.length) this._parseRtRecords(poll);
    } catch (_) {}
  }


  // Pull the board's stored transaction history. Returns { records, skipped, total }.
  //
  //   pullHistory()                       full table, READ-ONLY: never touches the board's
  //                                       read marker (safe alongside ZKBio).
  //   pullHistory({ newOnly: true,        only rows past the board's read marker (what ZKBio
  //                 commit: async rows => … })  pulls nightly). `commit` must store the rows
  //                                       durably; only if it resolves does the adapter send
  //                                       MARK_READ and advance the marker. If it throws the
  //                                       adapter sends MARK_UNREAD, so the same rows are
  //                                       offered again next time (at-least-once).
  //
  // Small results come back inline in one 0xC8 reply; big ones as a 0x0D size header
  // followed by 5,108-byte chunks. Variant B frames carry the 4-byte session token,
  // variant A frames have none. A boards allow ONE TCP connection: stop ZKBio first.
  async pullHistory({ timeoutMs = 20000, newOnly = false, commit = null } = {}) {
    const isB = this._hasSession();
    if (!this.connected || (this.variant === 'B' && !isB)) {
      throw new Error(`${this.name}: history pull needs a connected session`);
    }
    const tl = isB ? 4 : 0; // token length
    return this._runExclusive(async () => {
      const request = async (cmd, payload = Buffer.alloc(0), wait = timeoutMs) => {
        const pending = this._readFrame(wait);
        const body = isB ? Buffer.concat([Buffer.from(this._nextToken()), payload]) : payload;
        this.socket.write(buildFrame(cmd, body));
        return pending;
      };
      let committed = false;
      try {
        // The board takes a few seconds to assemble a big table before it answers.
        const first = await request(CMD.GET_DATA, this._historyQuery(newOnly), Math.max(timeoutMs, 30000));
        let stream = Buffer.alloc(0);
        let total = 0;
        if (first && first.cmd === CMD.DATA_HEADER && first.payload.length >= tl + 17) {
          total = first.payload.readUInt32LE(tl + 1);
          const parts = [];
          let pos = 0;
          while (pos < total) {
            const off = Buffer.alloc(4);
            off.writeUInt32LE(pos);
            const chunk = await request(CMD.DATA_ACK, off);
            if (!chunk || chunk.cmd !== CMD.RESPONSE || chunk.payload.length < tl + 5) {
              throw new Error(`${this.name}: history transfer broke at byte ${pos}/${total}`);
            }
            const at = chunk.payload.readUInt32LE(tl);
            const data = chunk.payload.subarray(tl + 4);
            if (at !== pos || !data.length) throw new Error(`${this.name}: history chunk out of order (${at} != ${pos})`);
            parts.push(data);
            pos += data.length;
          }
          await request(CMD.DATA_FREE).catch(() => {}); // release the board's buffer
          stream = Buffer.concat(parts);
        } else if (first && first.cmd === CMD.RESPONSE && first.payload.length > tl + 9) {
          // inline result: [token] 05 07 01..07 + records (a bare echo means "nothing new")
          stream = first.payload.subarray(tl);
          total = stream.length;
        }
        const out = stream.length ? parseHistoryRecords(stream, { textPin: this._textPin() }) : { records: [], skipped: 0 };
        if (newOnly) {
          if (commit && out.records.length) await commit(out.records);
          committed = true;
          await request(CMD.MARK_READ, TRANSACTION_TABLE); // advance the board's marker
        }
        return { ...out, total };
      } catch (err) {
        if (newOnly && !committed && this.connected) {
          // Tell the board not to advance its marker; ignore any failure of this courtesy.
          await request(CMD.MARK_UNREAD, TRANSACTION_TABLE, 3000).catch(() => {});
        }
        throw err;
      }
    });
  }

  // Read every row of a table (GetDeviceData with no filter): the stored cards or door rules.
  // Same transfer as the event log: small tables arrive inline, big ones as 0x0D header + chunks.
  // Read-only. Needs a connected session; A boards allow one connection, so stop other clients first.
  async _readAllRows(table, fields, timeoutMs = 20000) {
    const isB = this._hasSession();
    if (!this.connected || (this.variant === 'B' && !isB)) throw new Error(`${this.name}: table read needs a connected session`);
    const tl = isB ? 4 : 0;
    return this._runExclusive(async () => {
      const request = async (cmd, payload = Buffer.alloc(0), wait = timeoutMs) => {
        const pending = this._readFrame(wait);
        this.socket.write(buildFrame(cmd, isB ? Buffer.concat([Buffer.from(this._nextToken()), payload]) : payload));
        return pending;
      };
      const query = Buffer.from([table, fields.length, ...fields.map(f => f.id), 0x00, 0x00]);
      const first = await request(CMD.GET_DATA, query, Math.max(timeoutMs, 30000));
      let stream = Buffer.alloc(0);
      if (first && first.cmd === CMD.DATA_HEADER && first.payload.length >= tl + 17) {
        const total = first.payload.readUInt32LE(tl + 1);
        const parts = []; let pos = 0;
        while (pos < total) {
          const off = Buffer.alloc(4); off.writeUInt32LE(pos);
          const chunk = await request(CMD.DATA_ACK, off);
          if (!chunk || chunk.cmd !== CMD.RESPONSE || chunk.payload.length < tl + 5) throw new Error(`${this.name}: table transfer broke at byte ${pos}/${total}`);
          const at = chunk.payload.readUInt32LE(tl), data = chunk.payload.subarray(tl + 4);
          if (at !== pos || !data.length) throw new Error(`${this.name}: table chunk out of order (${at} != ${pos})`);
          parts.push(data); pos += data.length;
        }
        await request(CMD.DATA_FREE).catch(() => {});
        stream = Buffer.concat(parts);
      } else if (first && first.cmd === CMD.RESPONSE) {
        stream = first.payload.subarray(tl);
      } else {
        throw new Error(`${this.name}: no table reply`);
      }
      return parseTableRows(stream, table, fields);
    });
  }

  // Every card stored on the board: [{ uid?, cardNumber, pin, password, group, startTime, endTime, name?, superAuthorize }]
  async readAllUsers() {
    const { rows, complete } = await this._readAllRows(0x01, this._userLayout().fields);
    return { complete, users: rows.map(userFromRow) };
  }

  // Every door rule stored on the board: [{ pin, timezoneId, doorId }]
  async readAllAuthorize() {
    const { rows, complete } = await this._readAllRows(0x02, this._authLayout().fields);
    return { complete, rules: rows.map(r => ({ pin: String(r.Pin), timezoneId: r.AuthorizeTimezoneId, doorId: r.AuthorizeDoorId })) };
  }

  // Every schedule (timezone) stored on the board, read-only: [{ id, days: { Sun: [[1234, 1800]], ... } }].
  // A slot is start HHMM * 65536 + end HHMM; 0 = unused. Id 1 is the built-in 24/7.
  async readAllTimezones() {
    const DAYS = [...TIMEZONE_DAYS, 'Hol1', 'Hol2', 'Hol3'];
    const names = ['TimezoneId'];
    for (const d of DAYS) for (let i = 1; i <= 3; i++) names.push(`${d}Time${i}`);
    const fields = names.map((name, i) => ({ name, id: i + 1 }));
    const { rows, complete } = await this._readAllRows(0x04, fields);
    return { complete, timezones: rows.map(r => {
      const days = {};
      for (const d of DAYS) {
        days[d] = [1, 2, 3].map(i => Number(r[`${d}Time${i}`]) || 0).filter(v => v > 0).map(v => [Math.floor(v / 65536), v % 65536]);
      }
      return { id: Number(r.TimezoneId), days };
    }) };
  }

  // Turn a record from pullHistory() into the same event shape the live poll emits.
  historyEvent(r) {
    return buildEvent(this, {
      cardNo: r.cardNo, pin: r.pin, verify: r.verify, door: r.door,
      rawEvent: r.event, inout: r.inout, zk: r.zk, raw: null,
    });
  }

  // Parse the CMD 0x79 real-time-log records: one record per line, fields as
  // tab-separated key=value pairs, e.g.
  //   time=2026-08-10 08:40:23	pin=0	cardno=0	eventaddr=0	event=206	inoutstatus=2	verifytype=200	index=4
  // Emits a normalized event per record and returns the record count.
  _parseRealtimeLog(text) {
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      const l = line.trim();
      if (!l || l.startsWith('Action=') || l.startsWith('DATA QUERY')) continue;
      // tab-separated key=value pairs
      const fields = {};
      for (const pair of l.split(/\t/)) {
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        fields[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
      const cardNo = fields.cardno;
      if (cardNo === undefined && fields.card == null) continue; // not a card record
      const doorIdx = parseInt(fields.eventaddr, 10);
      if (Number.isNaN(doorIdx)) continue;

      const rawEvent = parseInt(fields.event, 10);
      const inOut    = parseInt(fields.inoutstatus, 10);
      // index: monotonic ZKTeco record cursor — used for de-dup.
      const idx = parseInt(fields.index, 10);
      const dupKey = idx >= 0 ? `${this.ip}:${idx}` : null;
      if (dupKey) {
        if (this._seenRecords && this._seenRecords.has(dupKey)) continue;
        if (!this._seenRecords) this._seenRecords = new Set();
        this._seenRecords.add(dupKey);
        // cap the set so it can't grow unbounded
        if (this._seenRecords.size > 20000) {
          this._seenRecords = new Set([...this._seenRecords].slice(-10000));
        }
      }

      count++;
      this.emit('event', {
        controller:   this.name,
        controllerIp: this.ip,
        controllerSn: this.serial,
        cardNumber:   cardNo,
        pin:          fields.pin || cardNo || null,
        door:         doorIdx,
        verified:     fields.verifytype,
        eventType:    EVENT_TYPE[rawEvent] || `Event ${rawEvent}`,
        rawEventType: rawEvent,
        direction:    inOut === 1 ? 'out' : 'in',
        isUnknown:    !SYSTEM_EVENTS.has(rawEvent) && (rawEvent === 255 || (!cardNo || cardNo === '0')),
        isAlarm:      rawEvent === 5,
        isSystem:     SYSTEM_EVENTS.has(rawEvent),
        ts:           fields.time || new Date().toISOString(),
      });
    }
    return count;
  }

  _parseTransactions(text) {
    let count = 0;
    for (const line of text.split('\n')) {
      const l = line.trim();
      if (!l.startsWith('transaction')) continue;
      // Format: transaction,Cardno=<int>,Pin=<int>,Verified=<int>,DoorID=<int>,
      //              EventType=<int>,InOutState=<int>,Time_second=<int>
      const kv = l.slice(l.indexOf(',') + 1);
      const fields = {};
      for (const pair of kv.split(',')) {
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        fields[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }

      const cardNo  = fields.Cardno;
      const pin     = fields.Pin;
      const doorIdx = parseInt(fields.DoorID, 10);
      if (cardNo === undefined || Number.isNaN(doorIdx)) continue;

      const rawEvent = parseInt(fields.EventType, 10);
      const inOut    = parseInt(fields.InOutState, 10);

      // Time_second is a ZKTeco timestamp → Unix: add ZKTECO_EPOCH.
      let ts = null;
      if (fields.Time_second) {
        const zk = parseInt(fields.Time_second, 10);
        if (!Number.isNaN(zk) && zk > 0) ts = new Date((zk + ZKTECO_EPOCH) * 1000).toISOString();
      }

      count++;
      this.emit('event', {
        controller:   this.name,
        controllerIp: this.ip,
        controllerSn: this.serial,
        cardNumber:   cardNo,
        pin:          pin || null,
        door:         doorIdx,
        verified:     fields.Verified,
        eventType:    EVENT_TYPE[rawEvent] || `Event ${rawEvent}`,
        rawEventType: rawEvent,
        direction:    inOut === 1 ? 'out' : 'in',
        isUnknown:    rawEvent === 255 || !cardNo,
        isAlarm:      rawEvent === 5,
        ts:           ts || new Date().toISOString(),
      });
    }
    return count;
  }

  // ── Door control ────────────────────────────────────────────────────────
  // ZKBio Access opens a door with the binary CMD 0x05 (CONTROL_OUTPUT) frame,
  // not the ASCII CONTROL DEVICE text command (verified in remoteopen.pcapng).
  // Payload: [operation=1 (output)][door][output=1 (lock relay)][seconds][00].
  // The operation comes FIRST: ZKBio opened door 3 with `01 03 01 05 00`
  // (remoteopen.pcapng). Door 1 (`01 01 01 05 00`) reads the same either way,
  // which hid a door-first bug: `02 01 01 05 00` is another operation, which
  // the board ACKs and ignores, so doors 2-4 never opened. The 0x05 frame is
  // answered by a standard 0xC8 ACK and takes effect immediately.
  //
  // opts.deadline (ms since epoch): if the frame cannot go out by then (the board was reconnecting,
  // or the open was queued behind other commands), it is not sent at all and the call throws an
  // error with code EXPIRED. opts.cancelled(): true when the caller has gone away; same result.
  // opts.onSend(): called just before the frame is written.
  async openDoor(doorNumber, seconds = 5, { deadline = null, cancelled = null, onSend = null } = {}) {
    // The door-open is the binary CMD 0x05 CONTROL_OUTPUT frame. Variant A boards
    // (.101) use a 5-byte payload [door][1][1][delay][0]; variant B boards
    // (.102/.105) prepend the 4-byte rolling session token before the same tail
    // (captured on .102/.105 — payload `f4 54 c0 ff 01 01 01 05 00`; door 3:
    // `fb 4d 28 ff 01 03 01 05 00`).
    const door = Number(doorNumber);
    if (!Number.isInteger(door) || door < 1 || door > 4) throw new Error(`${this.name}: door ${doorNumber} is not 1-4`);
    const secs = Math.min(254, Math.max(1, Math.round(Number(seconds) || 5))); // 255 = hold open, 0 = close
    const tail = Buffer.from([1, door, 1, secs, 0]);
    this._lastOpenAt = Date.now();
    // The token is taken when the frame is actually sent (inside the exclusive section): an open
    // that waited behind another command, or behind a session recycle, must carry the token of
    // the session it goes out on. The deadline is checked there too, just before the write.
    await this._sendBinary(CMD.CONTROL_OUTPUT, () => {
      if ((deadline != null && Date.now() > deadline) || (cancelled && cancelled())) {
        const err = new Error(`${this.name}: board reconnecting - open dropped, its wait ran out`);
        err.code = 'EXPIRED';
        throw err;
      }
      if (onSend) onSend();
      return this.variant === 'B' ? Buffer.concat([Buffer.from(this._nextToken()), tail]) : tail;
    });
    this._lastOpenAt = Date.now();
    return true;
  }

  // Send a binary command frame and collect the board's reply (non-fatal — a
  // quiet board must not take the session down). Used for control frames like
  // CMD 0x05 whose reply is a plain 0xC8 ACK, not an ASCII text response.
  async _sendBinary(cmd, payload, timeoutMs = ZK_TIMEOUT_MS, quietMs = 150) {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable || !this.connected) {
        const err = new Error(`${this.name}: not connected`);
        err.code = 'ENOTCONN';     // nothing was written: safe to try again on the next session
        throw err;
      }
      const body = typeof payload === 'function' ? payload() : payload;
      const pending = this._collectResponse(timeoutMs, quietMs, false, false);
      this.socket.write(buildFrame(cmd, body));
      return pending;
    });
  }

  // ── Card / user management ──────────────────────────────────────────────
  // Provision a card the way ZKAccess actually writes to these C3-400 boards:
  // a binary CMD 0x07 table-write frame (NOT the ASCII `DATA UPDATE` text,
  // which these boards reject). Decoded from captures of ZKAccess provisioning
  // `.110` (sync201/addisable/biodd). The `user` table is written, then the
  // `userauthorize` table to grant per-door access.
  // Each field value is `[len][data]`: integers little-endian, strings ASCII;
  // an omitted/zero value is a single `0x00` len byte.
  async setUser({ pin, cardNumber, name, password = '', group = 0, startTime = 0, endTime = 0, doors = [], timezones = [] }) {
    if (!cardNumber) throw new Error(`${this.name}: cardNumber required to push a user to the board`);
    const pinStr = String(pin);

    // 1) user (table 1): CardNo(2), Pin(3), Password(4), Group(5), StartTime(6),
    //    EndTime(7), Name(8), SuperAuthorize(9), Disable(10) — the same 9-field
    //    set ZKAccess writes (see addcard.pcapng). CardNo little-endian int; Pin
    //    and Name ascii strings; integers as `[len][le bytes]`. Empty fields are
    //    a single `0x00` len byte.
    const L = this._userLayout();
    // Each value is encoded by the column's type from the board's schema (Pin is text on some boards).
    const raw = {
      CardNo: Number(cardNumber),                   // minimal LE, as the SDK writes
      Password: password,
      Group: group,
      StartTime: boardDate(startTime),              // YYYYMMDD (0 = always valid)
      EndTime: boardDate(endTime),                  // YYYYMMDD (0 = never expires)
      Name: name || '',
      SuperAuthorize: 0,
    };
    const cols = L.fields.filter(f => f.name !== 'UID');  // UID is board-assigned, never written
    const userBody = Buffer.concat([
      Buffer.from([0x01, cols.length, ...cols.map(f => f.id)]),
      ...cols.map(f => (f.name === 'Pin' ? encodePin(f, pinStr) : encodeField(f, raw[f.name]))),
    ]);
    // Edits must revoke doors that are no longer granted, so clear this pin's door rules first.
    const A = this._authLayout();
    await this._deleteRows(0x02, A.pin, pinStr, 'userauthorize');
    await this._writeTable(userBody, 'user');

    // 2) Per-door access. ZKAccess grants one userauthorize row per door where
    //    AuthorizeDoorId is the board/site-wide door index (NOT the AXSYS
    //    controller-relative door_number — see C3400_PROTOCOL.md §userauthorize).
    //    AXSYS supplies `authorizeDoorId` per door (from doors.authorize_door_id);
    //    it falls back to the door_number if unset.
    //    timezoneId 1 = 24/7 (the built-in timezone ZKAccess used; non-24/7 needs
    //    its definition written to the timezone table separately).
    const seen = new Map(); // AuthorizeDoorId -> timezoneId
    for (const d of doors) {
      const authorizeDoorId = Number(d.authorizeDoorId != null ? d.authorizeDoorId : d.doorId);
      if (!authorizeDoorId || seen.has(authorizeDoorId)) continue;
      seen.set(authorizeDoorId, Number(d.timezoneId) || 1);
    }
    for (const [authorizeDoorId, tz] of seen) {
      if (tz && tz !== 1) {
        // Non-24/7 schedules need their definition written to the board's
        // timezone table (binary `0x07`), not yet implemented — see
        // C3400_PROTOCOL.md. The built-in timezone 1 (24/7) needs no write.
        console.warn(`[C3] ${this.name}: timezone ${tz} is not 24/7 — its definition is not programmed; access may revert to the board default`);
      }
      const authVals = { AuthorizeTimezoneId: Number(tz) || 1, AuthorizeDoorId: authorizeDoorId & 0xff };
      const authBody = Buffer.concat([
        Buffer.from([0x02, A.fields.length, ...A.fields.map(f => f.id)]),   // table 2, its 3 fields
        ...A.fields.map(f => (f.name === 'Pin' ? encodePin(f, pinStr) : encodeField(f, authVals[f.name]))),
      ]);
      await this._writeTable(authBody, `userauthorize door ${authorizeDoorId}`);
    }
    return true;
  }

  // Column layout of the board's `user` table, from the board's own schema text (0x06 reply).
  // Variant B boards (seen on .195): user=1,UID=i1,CardNo=i2,Pin=i3,Password=s4,Group=i5,
  // StartTime=i6,EndTime=i7,Name=s8,SuperAuthorize=i9. Variant A boards (seen on .191): no UID
  // and no Name - user=1,CardNo=i1,Pin=i2,Password=s3,Group=i4,StartTime=i5,EndTime=i6,SuperAuthorize=i7.
  // Some older variant A boards report the B layout with Pin as a string (user=1,UID=i1,CardNo=i2,
  // Pin=s3,…), so the board's own schema wins whenever it was received; the variant guess is only a
  // fallback for a board that never answered the schema request.
  _userLayout() {
    const WANT = ['UID', 'CardNo', 'Pin', 'Password', 'Group', 'StartTime', 'EndTime', 'Name', 'SuperAuthorize'];
    const t = this._schema && this._schema[1];
    let fields;
    if (t && t.fields.some(f => f.name === 'CardNo') && t.fields.some(f => f.name === 'Pin')) {
      fields = t.fields.filter(f => WANT.includes(f.name)).map(f => ({ name: f.name, id: f.id, type: f.type })).sort((a, b) => a.id - b.id);
    } else {
      const names = this.variant === 'A'
        ? ['CardNo', 'Pin', 'Password', 'Group', 'StartTime', 'EndTime', 'SuperAuthorize']
        : ['UID', 'CardNo', 'Pin', 'Password', 'Group', 'StartTime', 'EndTime', 'Name', 'SuperAuthorize'];
      fields = names.map((name, i) => ({ name, id: i + 1, type: (name === 'Password' || name === 'Name') ? 's' : 'i' }));
    }
    const pin = fields.find(f => f.name === 'Pin');
    return { fields, pin, pinId: pin.id, uid: fields.find(f => f.name === 'UID') || null };
  }

  // Layout of the userauthorize (door rule) table: Pin, AuthorizeTimezoneId, AuthorizeDoorId.
  _authLayout() {
    const WANT = ['Pin', 'AuthorizeTimezoneId', 'AuthorizeDoorId'];
    const t = this._schema && this._schema[2];
    let fields;
    if (t && WANT.every(n => t.fields.some(f => f.name === n))) {
      fields = WANT.map(n => t.fields.find(f => f.name === n)).map(f => ({ name: f.name, id: f.id, type: f.type })).sort((a, b) => a.id - b.id);
    } else {
      fields = WANT.map((name, i) => ({ name, id: i + 1, type: 'i' }));
    }
    return { fields, pin: fields.find(f => f.name === 'Pin') };
  }

  // Remove a user and its door rules. Decoded from SDK captures (DeleteDeviceData):
  // CMD 0x09 [table][1 field][field id][len][value]; userauthorize is table 2 (Pin = field 1),
  // user is table 1 (Pin = field 3). Doors first, then the user. Returns true only if both ACK.
  async deleteUser(pin) {
    const pinStr = String(pin);
    const a = await this._deleteRows(0x02, this._authLayout().pin, pinStr, 'userauthorize');
    const u = await this._deleteRows(0x01, this._userLayout().pin, pinStr, 'user');
    if (!(a && u)) return false;
    // Verify: the board must no longer hold this pin. Boards can apply a delete a moment late
    // (seen on .191), so re-read a few times before calling it a failure.
    try {
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, i === 0 ? 300 : 600));
        const left = await this.readUser(pin);
        if (!left) return true;
      }
      console.warn(`[C3] ${this.name}: pin ${pinStr} still on the board ~3s after delete`);
      return false;
    } catch (err) { console.warn(`[C3] ${this.name}: delete verify skipped (${err.message})`); }
    return true;
  }

  // Delete every row of `table` whose `field` equals `value` (the pin, or a UID). `field` is a layout
  // field { id, type }, so the value is encoded as the board stores it.
  async _deleteRows(table, field, value, what) {
    const enc = field.name === 'Pin' ? encodePin(field, value) : encodeField(field, value);
    const body = Buffer.concat([Buffer.from([table, 0x01, field.id]), enc]);
    const ok = await this._sendBinaryAck(0x09, body);
    const label = field.name === 'Pin' ? `pin ${value}` : `${field.name} ${value}`;
    if (ok) console.log(`[C3] ${this.name}: ${what} rows for ${label} deleted`);
    else console.warn(`[C3] ${this.name}: ${what} delete for ${label} was not acknowledged`);
    return ok;
  }

  // Read a user row back (GetDeviceData table 1 filtered by Pin). Resolves to
  // { uid, cardNumber, pin, password, group, startTime, endTime, name, superAuthorize } or null.
  async readUser(pin) {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const tl = this._hasSession() ? 4 : 0;
      const L = this._userLayout();
      const q = Buffer.concat([Buffer.from([0x01, L.fields.length, ...L.fields.map(f => f.id), 0x00, 0x01, L.pinId]), encodePin(L.pin, pin)]);
      const pending = this._readFrame(ZK_TIMEOUT_MS);
      const body = tl ? Buffer.concat([Buffer.from(this._nextToken()), q]) : q;
      this.socket.write(buildFrame(CMD.GET_DATA, body));
      const resp = await pending;
      if (!resp || resp.cmd !== CMD.RESPONSE) return null;
      const row = parseUserRow(resp.payload.subarray(tl), L);
      // Some boards return an unrelated row when the Pin filter matches nothing - only accept the pin asked for.
      return row && row.pin === String(Number(pin)) ? row : null;
    });
  }

  // Send a binary CMD 0x07 table-write frame and verify the board ACKs
  // (CMD 0xC8, payload 0x8002). A `0xC9` re-challenge or silence means the
  // write failed — exactly what happens with the rejected ASCII `DATA` text.
  async _writeTable(body, what) {
    const ok = await this._sendBinaryAck(0x07, body);
    if (ok) console.log(`[C3] ${this.name}: ${what} written (${body.length}B)`);
    else console.warn(`[C3] ${this.name}: ${what} write rejected — it may not have taken effect`);
    return ok;
  }

  // Configure a door (disable / set access params). ZKAccess sends these as a
  // CMD 0x03 ASCII `key=value` frame (see addisable.pcapng).
  async setDoorOptions(options = {}) {
    const kv = [];
    for (const [k, v] of Object.entries(options)) kv.push(`${k}=${v}`);
    if (!kv.length) return;
    const text = kv.join(',');
    const ok = await this._sendBinaryAck(0x03, Buffer.from(text, 'ascii'));
    console.log(`[C3] ${this.name}: door options ${ok ? 'accepted' : 'rejected'}: ${text}`);
    return ok;
  }

  // Baseline door-options line captured from ZKBio Access on a C3-400 (see
  // C3400_PROTOCOL.md §SET OPTIONS — Door Configuration). The board programs the
  // whole per-door option set in one CMD 0x03 frame, so we start from this
  // known-good baseline and only swap the field we're changing — a partial
  // write could otherwise reset fields we don't know about. Replace `Door1`
  // with `Door2`/`Door3`/`Door4` for other relay ports.
  static buildDoorOptions(doorNumber, overrides = {}) {
    const d = `Door${doorNumber}`;
    const base = {
      [`${d}CloseAndLock`]:        0,
      [`ReaderAutoMatch`]:         1, // reader field is not door-scoped
      [`${d}Drivertime`]:          5,
      [`${d}InTimeAPB`]:           0,
      [`${d}SensorType`]:          0,
      [`${d}Detectortime`]:        15,
      [`${d}Intertime`]:           2,
      [`${d}REXInput`]:            1,
      [`${d}REXTimeOut`]:          '',
      [`${d}VerifyType`]:          4,
      [`${d}ValidTZ`]:             1,
      [`${d}SupperPassWord`]:      '',
      [`${d}ForcePassWord`]:       '',
      [`${d}KeepOpenTimeZone`]:    0,
    };
    return { ...base, ...overrides };
  }

  // Set a door's keep-open / normally-open state.
  //   open = true  → door held open while KeepOpenTimeZone is in effect:
  //                  tz = 1 → continuously (24/7), tz = N → only during the
  //                  active hours of timezone N, reverting to normal outside it
  //   open = false → door returns to normal secure operation (KeepOpenTimeZone = 0)
  // Mirrors ZKBio's Enable/Disable Intraday Passage Mode: a 24/7 keep-open
  // keeps the door open indefinitely until disabled (bypassing scheduled time
  // zones); a timezoned keep-open only overrides during that schedule's window.
  async setKeepOpen(doorNumber, open, tz = 1) {
    const options = C3Controller.buildDoorOptions(doorNumber, {
      [`Door${doorNumber}KeepOpenTimeZone`]: open ? tz : 0,
    });
    const ok = await this.setDoorOptions(options);
    const state = open ? `KEEP OPEN (tz ${tz})` : 'NORMAL/SECURE';
    console.log(`[C3] ${this.name}: door ${doorNumber} → ${state} ${ok ? 'OK' : 'REJECTED'}`);
    return ok;
  }

  // Read a door's keep-open state back from the board. Uses the ASCII
  // `GET OPTIONS` text command (the read counterpart to `SET OPTIONS`), which
  // returns the device options as `key=value` pairs; we pick out
  // `DoorNKeepOpenTimeZone`. Returns the raw timezone id (0 = secure, 1 =
  // continuous 24/7, N = intraday timezone id) or null when the board didn't
  // answer (many C3-400 firmware versions are quiet on reads), so the caller
  // can fall back to the persisted flag instead of erroring. The board-quiet
  // warnings are logged once per door per session — they repeat every UI poll
  // and would otherwise flood the log.
  async getKeepOpen(doorNumber) {
    let text;
    const warnOnce = msg => {
      if (!this._warnedKeepOpenRead.has(doorNumber)) {
        this._warnedKeepOpenRead.add(doorNumber);
        console.warn(`[C3] ${this.name}: ${msg}`);
      }
    };
    try {
      text = await this.queryData('GET OPTIONS', ZK_TIMEOUT_MS, 250, false);
    } catch (err) {
      console.warn(`[C3] ${this.name}: GET OPTIONS failed — ${err.message}`);
      return null;
    }
    const line = (text || '').trim();
    if (!line || /^-?\d+$/.test(line)) {
      warnOnce(`GET OPTIONS returned nothing usable for door ${doorNumber}`);
      return null;
    }
    const re = new RegExp(`(?:^|,)Door${doorNumber}KeepOpenTimeZone=([0-9]*)`, 'i');
    const m = line.match(re);
    if (!m) {
      warnOnce(`GET OPTIONS had no Door${doorNumber}KeepOpenTimeZone field`);
      return null;
    }
    const tz = parseInt(m[1], 10);
    return Number.isNaN(tz) ? null : tz;
  }

  // Send a binary frame and resolve with true when the board ACKs it with
  // CMD 0xC8. A CMD 0xC9 (re-challenge) reply means the write was rejected —
  // exactly what happens with the ASCII `DATA` text these boards refuse.
  async _sendBinaryAck(cmd, payload, timeoutMs = ZK_TIMEOUT_MS) {
    return this._runExclusive(async () => {
      if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
      const pending = this._readFrame(timeoutMs); // register before writing
      // Variant B frames must carry the rolling session token (as 0x05/0x0B/0x79 do).
      const body = this._hasSession() ? Buffer.concat([Buffer.from(this._nextToken()), payload]) : payload;
      this.socket.write(buildFrame(cmd, body));
      const resp = await pending;
      if (resp && resp.cmd === CMD.RESPONSE) return true;   // 0xC8 ACK
      if (resp && resp.cmd === CMD.CHALLENGE) return false;  // 0xC9 re-challenge
      return false;
    });
  }

  // Clear ALL card data on the board — the C3-400 equivalent of ZKBio's
  // "Clear Data in the Device when Adding" (event records are kept). There is
  // no single wipe command in the text protocol, so this mirrors what ZKBio
  // effectively does: read the user table (DATA QUERY … filter=All) and delete
  // every pin with the documented DATA DELETE user + userauthorize pair. Both
  // deletes are idempotent (deleting a missing pin returns 0), so an empty
  // board is safe. Returns the number of users removed.
  async clearData() {
    if (!this.connected) throw new Error(`${this.name}: not connected`);
    // Binary table reads + deletes, laid out by the board's own schema: the same commands that
    // card removal uses (the old ASCII `DATA QUERY` route returned nothing on some boards, so a
    // "clear" silently removed no one). Door rules first, then the cards.
    const U = this._userLayout(), A = this._authLayout();
    const [{ users }, { rules }] = [await this.readAllUsers(), await this.readAllAuthorize()];
    const validPin = p => /^\d+$/.test(String(p)) && Number(p) > 0;
    let failed = 0;
    for (const pin of new Set(rules.map(r => r.pin))) {
      // A rule whose pin isn't a number (written in the wrong format by an earlier, mis-laid-out
      // push) is deleted by its exact stored text, so a wipe leaves no rules behind.
      const ok = validPin(pin) ? await this._deleteRows(0x02, A.pin, pin, 'userauthorize')
        : (A.pin.type === 's' ? await this._deleteRows(0x02, { ...A.pin, name: 'stored pin' }, pin, 'userauthorize') : false);
      if (!ok) failed++;
    }
    let cleared = 0;
    for (const u of users) {
      // Rows written with a wrong layout can carry an unusable pin; delete those by UID when the
      // table has one.
      const ok = validPin(u.pin) ? await this._deleteRows(0x01, U.pin, u.pin, 'user')
        : (U.uid && u.uid ? await this._deleteRows(0x01, U.uid, u.uid, 'user') : false);
      if (ok) cleared++; else failed++;
    }
    const left = (await this.readAllUsers()).users.length;
    const rulesLeft = (await this.readAllAuthorize()).rules.length;
    console.log(`[C3] ${this.name}: clear removed ${cleared} of ${users.length} card(s); ${left} card(s) and ${rulesLeft} door rule(s) left on the board${failed ? `, ${failed} delete(s) not acknowledged` : ''}`);
    if (left || rulesLeft) throw new Error(`${this.name}: clear left ${left} card(s) and ${rulesLeft} door rule(s) on the board`);
    return { cleared, rulesCleared: rules.length, message: `${cleared} user(s) deleted` };
  }

  // Send a text command and surface a negative result code (e.g. -2, -100)
  // as a log warning instead of silently succeeding. The C3-400 answers data
  // commands with an ASCII result: 0 = success, negative = rejected (see
  // C3400_PROTOCOL.md §Command Results). Some variant-A boards reply by echoing
  // the command back (or stay silent) rather than returning a numeric result;
  // that is NOT a clean success and is surfaced here so an accepted-looking
  // push that never actually provisioned the card is not silently swallowed.
  // Returns true only on a clean `0` result, false otherwise (empty reply,
  // negative code, or echoed command are all treated as not confirmed).
  async _sendChecked(cmd, what) {
    const resp = await this.sendText(cmd);
    const code = parseInt(resp, 10);
    if (code === 0) return true; // clean success
    if (!Number.isNaN(code)) {
      console.warn(`[C3] ${this.name}: ${what} rejected (code ${code}): ${cmd.split('\n')[0].slice(0, 70)}…`);
    } else if (resp === '') {
      console.warn(`[C3] ${this.name}: ${what} returned no reply (empty) — it may not have taken effect on the board`);
    } else {
      console.warn(`[C3] ${this.name}: ${what} returned no result code (${JSON.stringify(resp.slice(0, 40))}); ` +
        `it may not have taken effect on the board`);
    }
    return false;
  }

  // ── Timezone definitions ────────────────────────────────────────────────
  // Program a timezone the board keeps in its timezone table (schema table 4).
  // userauthorize rows reference it by TimezoneId. Idempotent; the definition
  // stays until rewritten. Returns true when the board ACKed the write with a
  // clean result, false when it echoed / stayed silent / rejected (variant-A
  // boards often can't take the ASCII DATA UPDATE timezone path).
  async syncTimezone(timezoneId, days = {}) {
    if (!timezoneId || Number(timezoneId) === 1) return true; // 1 is the board's built-in 24/7; never rewritten
    const keep = (process.env.PROTECT_BOARD_TIMEZONES || '').split(',').map(x => Number(x.trim())).filter(Boolean);
    if (keep.includes(Number(timezoneId))) {
      console.warn(`[C3] ${this.name}: timezone ${timezoneId} is protected (PROTECT_BOARD_TIMEZONES) - not overwritten`);
      return false;
    }
    // Binary table write decoded from the SDK (timezone = table 4, 31 fields): TimezoneId, then per day
    // Time1..3 (Sun..Sat, Hol1..3). A slot is start HHMM * 65536 + end HHMM; 0 = unused. Zero values
    // are a single 0x00 length byte, as in every other table write.
    const hhmm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 100 + Number(m[2]) : null; };
    const vals = [buildIntVal(Number(timezoneId))];
    for (const day of [...TIMEZONE_DAYS, 'Hol1', 'Hol2', 'Hol3']) {
      const cfg = days[day] || days[day.toLowerCase()] || days[day.toUpperCase()] || null;
      const st = cfg && cfg.enabled ? hhmm(cfg.start) : null, en = cfg && cfg.enabled ? hhmm(cfg.end) : null;
      vals.push(buildIntVal(st != null && en != null ? st * 65536 + en : 0), buildIntVal(0), buildIntVal(0));
    }
    const ids = Array.from({ length: 31 }, (_, i) => i + 1);
    return this._writeTable(Buffer.concat([Buffer.from([0x04, 31, ...ids]), ...vals]), `timezone ${timezoneId}`);
  }

  // ── Session-start CMPT exchange ─────────────────────────────────────────
  // ZKBio Access sends a raw CMD 0x04 frame with payload `CMPT` on every session
  // establish (aa 01 04 04 00 43 4d 50 54 …55) and the board answers `CMPT=` (no
  // value: it does NOT carry or set the time, despite the method's name). It is
  // part of the session start; A boards close the session without it. The clock
  // itself is set by setClock(). Best-effort: a silent board must not take the
  // session down.
  async syncTime() {
    try {
      await this._runExclusive(async () => {
        if (!this.socket || !this.socket.writable) return;
        const pending = this._collectResponse(3000, 200, false, true);
        // Variant B frames carry the rolling 4-byte token before the payload
        // (captured: aa 01 04 08 00 <token> CMPT). Variant A sends bare CMPT.
        const payload = this.variant === 'B'
          ? Buffer.concat([Buffer.from(this._nextToken()), Buffer.from('CMPT', 'ascii')])
          : Buffer.from('CMPT', 'ascii');
        this.socket.write(buildFrame(CMD.SET_PARAM, payload));
        await pending;
      });
    } catch (_) {}
  }

  // ── Board clock ─────────────────────────────────────────────────────────
  // Read: every live poll reply carries an idle record whose time is the board's clock right now
  // (_parseRtRecords keeps the latest). If that is stale, GetDeviceParam `DateTime` is tried once
  // per adapter run (not captured from ZKBio; a board that does not answer it is not asked again),
  // then the next poll is waited for. Returns { zk, at, via, drift } (drift in seconds, board minus
  // site, + = board ahead) or null.
  async readClock({ after = 0, maxAgeMs = 15000, waitMs = 12000 } = {}) {
    const fresh = () => {
      const o = this._clockObs;
      return o && o.at > after && Date.now() - o.at <= maxAgeMs ? { ...o, drift: clockDrift(o.zk, o.at) } : null;
    };
    let r = fresh();
    if (r) return r;
    if (this._dateTimeReadable !== false && this.connected) {
      try {
        const p = await this.readParams(['DateTime'], 1500);
        const n = Number(p.DateTime);
        if (p.DateTime && plausibleZkTime(n)) {
          this._dateTimeReadable = true;
          this._clockObs = { zk: n, at: Date.now(), via: 'read' };
          return fresh();
        }
        if (this._dateTimeReadable == null) this._dateTimeReadable = false;
      } catch (_) {}
    }
    const end = Date.now() + waitMs;
    while (Date.now() < end && this.connected) {
      await new Promise(res => setTimeout(res, 250));
      if ((r = fresh())) return r;
    }
    return null;
  }

  // Set the board's clock to the site's local time (SITE_TZ). Frame captured from ZKBio adding a
  // board (addtest.pcapng, variant A): CMD 0x03 SetDeviceParam `DateTime=855265853`, answered by an
  // empty 0xC8 ACK. Variant B frames carry the rolling session token in front, as every B command
  // does. Reads the clock before and after and logs both. Never throws and never retries itself
  // (the daily window in clockSchedule.js does): returns
  // { board, ok, before, after, error? } with before/after as drift in seconds (null = not read).
  async setClock({ reason = 'manual' } = {}) {
    const out = { board: this.name, ok: false, before: null, after: null };
    try {
      if (!this.connected) throw new Error('not connected');
      const before = await this.readClock({ waitMs: 6000 });
      out.before = before ? Math.round(before.drift) : null;
      // Build the time just before a second boundary ticks over and send it at once, so the board's
      // second starts within a few ms of the real one.
      const ms = Date.now() % 1000;
      if (ms > 50) await new Promise(res => setTimeout(res, 1000 - ms));
      const zk = siteZkTime(new Date());
      const sentAt = Date.now();
      this._lastClockSetAt = sentAt;
      const acked = await this._sendBinaryAck(0x03, Buffer.from(`DateTime=${zk}`, 'ascii'));
      if (!acked) throw new Error('board did not accept the DateTime write');
      const after = await this.readClock({ after: sentAt + 200 });
      out.after = after ? Math.round(after.drift) : null;
      out.ok = true;
      out.set = zkTimeToLocalString(zk);
      console.log(`[C3] ${this.name} clock (${reason}): before ${fmtDrift(out.before)}, after ${fmtDrift(out.after)} (set ${out.set} ${siteTz()})`);
    } catch (err) {
      out.error = err.message;
      console.warn(`[C3] ${this.name} clock (${reason}) not set: ${err.message} (before ${fmtDrift(out.before)})`);
    }
    return out;
  }

  // On connect: set the clock only if it is more than maxDriftS out, and at most once per
  // minGapMs per board (a board that does not keep the new time must not be written every
  // reconnect). Uses the poll's idle record, so usually sends nothing at all. Never throws.
  async checkClock({ maxDriftS = 30, minGapMs = 30 * 60000 } = {}) {
    try {
      const r = await this.readClock({ waitMs: 8000 });
      if (!r) return null;
      if (Math.abs(r.drift) <= maxDriftS) return { board: this.name, ok: true, before: Math.round(r.drift), skipped: 'within limit' };
      if (this._lastClockSetAt && Date.now() - this._lastClockSetAt < minGapMs) {
        console.warn(`[C3] ${this.name} clock ${fmtDrift(r.drift)} out, but it was set ${Math.round((Date.now() - this._lastClockSetAt) / 60000)} min ago - not setting again yet`);
        return { board: this.name, ok: false, before: Math.round(r.drift), skipped: 'set recently' };
      }
      return await this.setClock({ reason: `on connect, ${fmtDrift(r.drift)} out` });
    } catch (_) { return null; }
  }

  // ── Device parameters (read-only) ───────────────────────────────────────
  // PullSDK GetDeviceParam: CMD 0x04 with the parameter names, comma-separated, no newline;
  // the board answers `name=value,name=value,...`. Captured from ZKBio adding a board
  // (addtest.pcapng): `~SerialNumber,FirmVer,...` → `~SerialNumber=DGD…,FirmVer=AC Ver 5.4.3.2001
  // Sep 25 2019,...`. Variant B frames carry the rolling token. Names the board does not know
  // come back empty or are left out. Returns { name: value } ({} if the board stays silent).
  async readParams(names, timeoutMs = 3000) {
    const out = {};
    // ZKBio asks for at most ~350 bytes of names per request.
    const batches = [];
    let cur = [];
    for (const n of names) {
      if (cur.length && cur.join(',').length + n.length + 1 > 340) { batches.push(cur); cur = []; }
      cur.push(n);
    }
    if (cur.length) batches.push(cur);
    for (const batch of batches) {
      const raw = await this._runExclusive(async () => {
        if (!this.socket || !this.socket.writable) throw new Error(`${this.name}: not connected`);
        const text = Buffer.from(batch.join(','), 'ascii');
        const payload = this._hasSession() ? Buffer.concat([Buffer.from(this._nextToken()), text]) : text;
        const pending = this._collectResponse(timeoutMs, 250, false, true);
        this.socket.write(buildFrame(CMD.SET_PARAM, payload));
        return pending;
      });
      if (!Buffer.isBuffer(raw)) continue;              // no reply
      const frames = raw.frames && raw.frames.length ? raw.frames : [raw];
      const body = frames.map(f => (this._hasSession() && f.length >= 4 ? f.subarray(4) : f).toString('ascii')).join('');
      Object.assign(out, parseParams(body));
    }
    return out;
  }

  // Firmware version and a few identity fields, read once per adapter run and kept on the
  // controller (GET /devices shows them). At most 3 tries, so a board that ignores the request
  // is not asked again on every reconnect. Never throws.
  async readDeviceInfo() {
    if (this.firmware || (this._infoTries || 0) >= 3) return this.deviceInfo || null;
    this._infoTries = (this._infoTries || 0) + 1;
    try {
      const p = await this.readParams(DEVICE_INFO_PARAMS);
      if (!p.FirmVer) {
        console.warn(`[C3] ${this.name}: firmware version not read (no reply to the device parameter request)`);
        return null;
      }
      this.firmware = p.FirmVer;
      this.deviceInfo = p;
      console.log(`[C3] ${this.name}: firmware ${p.FirmVer} (${p['~DeviceName'] || '?'}, serial ${p['~SerialNumber'] || '?'}, variant ${this.variant}, MachineType ${p.MachineType || '?'})`);
      return p;
    } catch (err) {
      console.warn(`[C3] ${this.name}: firmware version not read: ${err.message}`);
      return null;
    }
  }
}

// What readDeviceInfo asks for.
const DEVICE_INFO_PARAMS = ['~SerialNumber', 'FirmVer', '~DeviceName', 'MachineType', 'LockCount', 'ReaderCount'];

// Every parameter name ZKBio reads when it adds a board (addtest.pcapng), for GET /params. Door
// parameters are added per door by the route.
const KNOWN_PARAMS = [
  '~SerialNumber', 'FirmVer', 'RS232BaudRate', '~DeviceName', 'LockCount', 'ReaderCount', 'AuxInCount', 'AuxOutCount',
  'MachineType', '~IsOnlyRFMachine', '~MaxUserCount', '~MaxAttLogCount', '~MaxUserFingerCount', 'MThreshold', '~ZKFPVersion',
  'BackupTime', 'Door4ToDoor2', 'IPAddress', 'GATEIPAddress', 'NetMask', 'SimpleEventType', 'FvFunOn', 'PC485AsInbio485',
  'MasterInbio485', 'DeviceID', '~CardFormatFunOn', '~Ext485ReaderFunOn',
  '~RFCardOn', 'FaceFunOn', 'CompatOldFirmware', 'FingerFunOn', 'VerifyStyles', 'EventTypes', 'RS485On', 'RS232On',
  'ExtAuxBoardFunOn', 'MaxExtLockCount', 'MaxExtReaderCount', 'MaxExtAuxInCount', 'MaxExtAuxOutCount', 'Language',
  '~Dm10LockFunOn', 'BiometricType', 'BiometricVersion', 'BiometricMaxCount', 'BiometricUsedCount',
  'WirelessSSID', 'WirelessAddr', 'WirelessMask', 'WirelessGateWay', 'WIFI', 'WirelessOn',
];   // WirelessKey (the Wi-Fi password) deliberately left out
const DOOR_PARAMS = ['ForcePassWord', 'SupperPassWord', 'CloseAndLock', 'SensorType', 'Drivertime', 'Detectortime',
  'VerifyType', 'MultiCardOpenDoor', 'FirstCardOpenDoor', 'ValidTZ', 'KeepOpenTimeZone', 'Intertime', 'CancelKeepOpenDay'];

// `a=1,b=AC Ver 5.4,c=` → { a: '1', b: 'AC Ver 5.4', c: '' }. A part with no `=` belongs to the
// value before it (a value that itself held a comma).
function parseParams(text) {
  const out = {};
  let last = null;
  for (const part of String(text || '').replace(/\0/g, '').trim().split(',')) {
    const i = part.indexOf('=');
    if (i > 0) { last = part.slice(0, i).trim(); out[last] = part.slice(i + 1).trim(); }
    else if (last && part) out[last] += `,${part}`;
  }
  return out;
}

// AXSYS sends validity as ZKBio-style seconds; the board stores plain YYYYMMDD (confirmed by SDK
// read-back). Values already in YYYYMMDD form (or 0) pass through.
// The fixed SITE_UTC_OFFSET_HOURS (+10, no daylight saving) is deliberate: server/lib/zkTime.js
// encodes these whole-day values with the same fixed offset (00:00:00 / 23:59:59), so decoding
// with it always lands on the intended date. It is not a clock conversion; don't switch it to
// SITE_TZ unless zkTime.js changes too.
// The board's Pin is an integer column (schema `Pin=i3`), written as [len][LE bytes].
function boardDate(v) {
  v = Number(v) || 0;
  if (v <= 99999999) return v;
  const off = Number.isFinite(Number(process.env.SITE_UTC_OFFSET_HOURS)) ? Number(process.env.SITE_UTC_OFFSET_HOURS) : 10;
  const d = new Date((v + ZKTECO_EPOCH + off * 3600) * 1000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// Parse a user-table reply: header `01 09 01..09`, then 9 `[len][LE value]` fields (strings for
// Password/Name); an empty result is the header alone.
// Decode a whole-table read: header `table, n, ids…` then rows of n `[len][value]` fields back to back
// (strings for Password/Name, little-endian integers otherwise). Stops at a short or damaged row and
// reports complete=false rather than guessing.
function parseTableRows(stream, table, fields) {
  const n = fields.length;
  const rows = [];
  if (stream.length < 2 + n || stream[0] !== table || stream[1] !== n) return { rows, complete: stream.length <= 2 + n };
  let o = 2 + n, complete = true;
  const num = b => b.reduce((a, x, i) => a + x * 2 ** (8 * i), 0);
  while (o < stream.length) {
    const row = {}; let ok = true; let at = o;
    for (const f of fields) {
      if (at >= stream.length) { ok = false; break; }
      const l = stream[at++];
      if (at + l > stream.length) { ok = false; break; }
      const v = stream.subarray(at, at + l); at += l;
      row[f.name] = isTextField(f) ? v.toString('latin1') : num(v);   // latin1 keeps every byte (ascii drops the top bit)
    }
    if (!ok) { complete = false; break; }
    rows.push(row); o = at;
  }
  return { rows, complete };
}

// Parse the board's schema text (the 0x06 reply) into { [tableId]: { name, fields: [{ name, id, type }] } }.
// The text is `name=<tableId>,Field=<type><fieldId>,…` per table, tables separated by non-printable bytes,
// e.g. `user=1,UID=i1,CardNo=i2,Pin=s3,…`. Types: i = integer, s = string, L = long, B = binary.
// Keyed by table id (not name) so a session token that happens to precede the first table name in a
// variant B reply can't garble the lookup. Firmware differs: Pin is an integer on most boards but a
// string on some older ones, and the user table may or may not start with a UID column.
function parseSchema(text) {
  const out = {};
  for (const seg of String(text || '').split(/[^\x20-\x7e]+/)) {
    const parts = seg.split(',');
    const head = /([A-Za-z_]\w*)=(\d+)$/.exec(parts[0] || '');
    if (!head) continue;
    const fields = [];
    for (const p of parts.slice(1)) {
      const f = /^(\w+)=([A-Za-z])(\d+)$/.exec(p.trim());
      if (f) fields.push({ name: f[1], type: f[2], id: Number(f[3]) });
    }
    if (fields.length) out[Number(head[2])] = { name: head[1], fields };
  }
  return out;
}

// Encode one table value by its schema type: strings as `[len][ascii]`, numbers as `[len][le bytes]`.
function encodeField(field, value) {
  return field.type === 's' ? buildLenStr(value == null ? '' : String(value)) : buildIntVal(Number(value) || 0);
}

// Encode a pin for its column: a positive integer either way, sent as text when the column is a string.
function encodePin(field, pin) {
  const n = Number(pin);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`pin must be a positive integer for the board user table (got ${pin})`);
  return field && field.type === 's' ? buildLenStr(String(n)) : buildIntVal(n);
}

// Is this column text? The schema type when known; otherwise the historic name-based guess.
const isTextField = f => (f.type ? f.type === 's' : (f.name === 'Password' || f.name === 'Name'));

function userFromRow(r) {
  return { uid: r.UID, cardNumber: r.CardNo, pin: String(r.Pin), password: r.Password, group: r.Group,
    startTime: r.StartTime, endTime: r.EndTime, name: r.Name, superAuthorize: r.SuperAuthorize };
}

function parseUserRow(buf, layout) {
  const fields = layout ? layout.fields : ['UID', 'CardNo', 'Pin', 'Password', 'Group', 'StartTime', 'EndTime', 'Name', 'SuperAuthorize'].map((name, i) => ({ name, id: i + 1 }));
  const n = fields.length;
  if (buf.length < 2 + n || buf[0] !== 0x01 || buf[1] !== n) return null;
  let o = 2 + n; const out = {};
  const num = b => b.reduce((a, x, i) => a + x * 2 ** (8 * i), 0);
  for (const f of fields) {
    if (o >= buf.length) return null;
    const l = buf[o++]; if (o + l > buf.length) return null;
    const v = buf.subarray(o, o + l); o += l;
    out[f.name] = isTextField(f) ? v.toString('latin1') : num(v);
  }
  return { uid: out.UID, cardNumber: out.CardNo, pin: String(out.Pin), password: out.Password, group: out.Group,
    startTime: out.StartTime, endTime: out.EndTime, name: out.Name, superAuthorize: out.SuperAuthorize };
}

// Encode a non-negative integer as a little-endian buffer of `bytes` length.
function buildLeInt(n, bytes = 4) {
  const buf = Buffer.alloc(bytes);
  let v = Number(n) || 0;
  for (let i = 0; i < bytes; i++) { buf[i] = v & 0xff; v = Math.floor(v / 256); }
  return buf;
}

// Encode a string as a ZKAccess table value: [len][ascii bytes].
function buildLenStr(s) {
  const str = Buffer.from(String(s), 'latin1');   // byte-for-byte, so a value read back can be written back exactly
  return Buffer.concat([Buffer.from([str.length]), str]);
}

// Encode a small non-negative integer as a ZKAccess table value: `[len][le
// bytes]`. A 0 is written as a single `0x00` len byte (omitted = default 0),
// mirroring ZKAccess's own frames (e.g. SuperAuthorize=15 -> `01 0f`, Group=0
// -> `00`).
function buildIntVal(n) {
  const v = Number(n) || 0;
  if (!v) return Buffer.from([0x00]);
  const bytes = Math.max(1, Math.ceil(Math.log2(v + 1) / 8));
  const le = buildLeInt(v, bytes);
  return Buffer.concat([Buffer.from([bytes]), le]);
}

module.exports = { isParamText, siteZkTime, siteWallFields, clockDrift, zkWallSeconds, plausibleZkTime, parseParams, KNOWN_PARAMS, DOOR_PARAMS, DEVICE_INFO_PARAMS, NOT_AN_OPEN, rtRecordSize, decodeRtRecord, A_FULL_INIT, SYSTEM_EVENTS, parseTableRows, parseUserRow, boardDate, parseHistoryRecords, HISTORY_QUERY, NEWRECORD_QUERY, decodeZkTime, encodeZkTime, zkTimeToLocalString, C3Controller, CMD, EVENT_TYPE, TIMEZONE_DAYS, ZKTECO_EPOCH, buildFrame, buildTimezoneCmd, parseFrame, parseSchema, encodePin, checksum, HS_CONNECT, HS_AUTH, HS_SCHEMA, HS_COMMKEY };
