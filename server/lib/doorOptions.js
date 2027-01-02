'use strict';
// A door's settings as controller options: the one place that builds them.
//
// Every write goes out as the board's whole per-door option line: the adapter fills in its
// known-good baseline for anything not given here (unlock time 5 s, keep-open off, ...). So each
// write must carry everything AXSYS has set for the door, or it would undo the rest: changing
// Normally Open would reset the unlock time, and editing a door would end its Normally Open.

const DEFAULT_UNLOCK_SECONDS = 5;
// The board's Drivertime: 0 keeps the lock shut and 255 holds it open, so neither is an unlock time.
const MIN_UNLOCK_SECONDS = 1;
const MAX_UNLOCK_SECONDS = 254;

// Board door VerifyType values. 4 (card only) is the captured ZKBio default and
// is what a fresh door uses; the other two are INFERRED from the standard
// ZKTeco enum and need a bench confirmation.
const VERIFY_TYPE = { card: 4, card_pin: 3, pin: 1 };

// The unlock time from a request → { value } (null = not set, use the default) or { error }.
function parseUnlockSeconds(raw) {
  if (raw == null || raw === '') return { value: null };
  const n = typeof raw === 'boolean' ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < MIN_UNLOCK_SECONDS || n > MAX_UNLOCK_SECONDS) {
    return { error: `Unlock time must be a whole number of seconds from ${MIN_UNLOCK_SECONDS} to ${MAX_UNLOCK_SECONDS}` };
  }
  return { value: n };
}

// How long this door unlocks for; `fallback` is used when the door has no time of its own.
const unlockSeconds = (door, fallback = DEFAULT_UNLOCK_SECONDS) => Number(door && door.unlock_seconds) || fallback;

// Board KeepOpenTimeZone: 0 = secure, 1 = held open 24/7, N = held open in schedule N's hours.
const keepOpenTz = door => (door.keep_open ? Number(door.keep_open_tz) || 1 : 0);

// door: a doors row. keepOpen: a KeepOpenTimeZone to set instead of the stored one.
// The first-card / multi-card keys are not in the adapter's baseline, so they are sent only when
// switched on, or when the door itself was edited (`edited`) and they may need switching off.
function doorOptions(door, { keepOpen, edited = false } = {}) {
  const d = `Door${door.door_number}`;
  const options = {
    [`${d}Drivertime`]:       unlockSeconds(door),
    [`${d}VerifyType`]:       VERIFY_TYPE[door.verify_mode] ?? VERIFY_TYPE.card,
    [`${d}InTimeAPB`]:        Number(door.apb_timeout) || 0,
    [`${d}KeepOpenTimeZone`]: keepOpen ?? keepOpenTz(door),
  };
  if (edited || door.first_card_open) options[`${d}FirstCardOpenDoor`] = door.first_card_open ? 1 : 0;
  if (edited || door.multi_card_open) options[`${d}MultiCardOpenDoor`] = door.multi_card_open ? 1 : 0;
  return options;
}

module.exports = { DEFAULT_UNLOCK_SECONDS, MIN_UNLOCK_SECONDS, MAX_UNLOCK_SECONDS, parseUnlockSeconds, unlockSeconds, keepOpenTz, doorOptions };
