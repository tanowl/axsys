'use strict';
// Reports a board's Online / Offline state to AXSYS (as System Online / System Offline
// events, which set devices.status), debounced so the reconnect churn of variant-A boards
// (they drop the session after each request) does not flood the event log.
//
// The state starts UNKNOWN, not offline: after an adapter restart a board that never
// connects must still be reported offline, or AXSYS keeps showing whatever it last heard
// (e.g. "online" from before the board was unplugged).
//
//   online   → posted once the board has stayed up for churnMs
//   offline  → posted once it has stayed down for churnMs; a blip shorter than churnMs
//              after a stable online period is dropped entirely: no Offline, and no second
//              Online either (AXSYS never heard it go offline). The hourly session end on
//              variant B boards used to post a fresh System Online every hour.
function statusReporter({ post, churnMs = 60000, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  let online = null;          // null = not known yet (adapter just started)
  let stableSince = now();    // when the current state began
  let pending = null;         // event type awaiting the stable window
  let reported = null;        // last event type actually posted
  let timer = null;

  const clear = () => { if (timer) { clearTimer(timer); timer = null; } };
  const settle = () => {
    timer = null;
    if (pending) { const type = pending; pending = null; reported = type; post(type); }
  };
  const schedule = type => { clear(); pending = type; timer = setTimer(settle, churnMs); };

  return {
    markOnline() {
      if (online === true) return;
      online = true;
      stableSince = now();
      if (reported === 'System Online') { clear(); pending = null; return; }   // back before Offline was posted
      schedule('System Online');
    },
    markOffline() {
      if (online === false) return;
      const wasOnline = online === true;
      online = false;
      if (wasOnline && now() - stableSince < churnMs) { clear(); pending = null; return; }   // brief blip
      stableSince = now();
      schedule('System Offline');
    },
    get state() { return online; },
    stop: clear,
  };
}

module.exports = { statusReporter };
