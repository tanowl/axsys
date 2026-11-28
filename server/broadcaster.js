'use strict';
// Shared broadcaster — avoids circular dependency between index.js and routes
// index.js sets the broadcast function, routes call it

let _broadcast = null;

module.exports = {
  setBroadcast: (fn) => { _broadcast = fn; },
  broadcast:    (data) => { if (_broadcast) try { _broadcast(data); } catch (_) {} },
};
