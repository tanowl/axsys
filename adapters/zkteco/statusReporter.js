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
//   offline  → posted once it has stayed down for churnMs, however briefly it was up before
//              that (a board that reconnects for a moment and then dies must not stay "online").
//              A drop shorter than churnMs posts nothing: no Offline, and no second Online
//              either (AXSYS never heard it go offline). The hourly session end on
//              variant B boards used to post a fresh System Online every hour.
function statusReporter({ post, churnMs = 60000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let online = null;          // null = not known yet (adapter just started)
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
      if (reported === 'System Online') { clear(); pending = null; return; }   // back before Offline was posted
      schedule('System Online');
    },
    markOffline() {
      if (online === false) return;
      online = false;
      if (reported === 'System Offline') { clear(); pending = null; return; }  // up too briefly for AXSYS to have heard
      schedule('System Offline');
    },
    // AXSYS has just been given a status from elsewhere (Board setup): report the next change, even
    // one that repeats the last report.
    forget() { reported = null; },
    get state() { return online; },
    stop: clear,
  };
}

module.exports = { statusReporter };
