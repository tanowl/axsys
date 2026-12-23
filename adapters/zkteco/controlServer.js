'use strict';
// The adapter's control server (called by the AXSYS API), independent of the board model.
//
// A board family supplies a route table; this module does everything around it:
// JSON bodies, finding the board the request names (404), waiting for it to be
// connected (503), refusing writes while the adapter is read-only (423), turning
// a thrown error into a response, and the generic /devices and /health endpoints.
//
// Route table entry, keyed 'METHOD /path':
//   { board: true,      // the request names a board (controllerSn / controllerIp) → 404 if unknown
//     connected: true,  // ...and it must be connected (waits briefly) → 503 if not
//     write: true,      // changes the board: refused while read-only
//     hold: true,       // ...waiting up to openWaitMs from params.receivedAt instead (door opens, below)
//     errorStatus: 502, // status for a thrown error (default: 400 for POST, 502 for GET)
//     run: async (board, params, ctx) => [status, body] }
// params is the JSON body for POST (plus any query string) and the query string for GET.
//
// Hold (door opens). A phone open that lands while a board is reconnecting (variant B boards reset
// about hourly; the gap is ~16 s) is held until the board is back, but only for as long as the
// phone app waits for its answer, so a door never moves after the app has shown an error. The
// deadline is absolute: params.receivedAt (ms since epoch, when AXSYS got the request; default:
// now) + openWaitMs. ctx = { deadline, cancelled() }, checked again just before the frame goes
// out, so an open queued behind other commands is dropped too. If the board is not back in time:
// 503 "board reconnecting". Keep openWaitMs < the AXSYS server's call timeout < the app's wait
// (docs/UNLOCKR.md).

const http = require('http');

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Wait for a board to be connected, up to `timeoutMs`. Variant-A boards drop the session
// after each request, so a request arriving in a disconnect window waits for the next
// connected window instead of failing at once. Resolves true if connected.
async function waitConnected(board, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (board.connected) return true;
    await new Promise(r => setTimeout(r, Math.max(1, Math.min(400, timeoutMs - (Date.now() - start)))));
  }
  return board.connected;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

// routes: the route table. boards: () => iterable of the running boards.
// findBoard(params) → board | null. isReadOnly() → boolean. label: for messages ('ZKTeco').
function createControlServer({ routes, boards, findBoard, isReadOnly = () => false, label = 'Board', connectWaitMs = 10000, openWaitMs = 20000, now = Date.now }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    // Generic: list boards / liveness, on any method.
    if (url.pathname === '/devices') {
      return sendJson(res, 200, [...boards()].map(c => ({
        name: c.name, ip: c.ip, port: c.port,
        connected: c.connected,
        firmware: c.firmware || null,
        lastSeen: c.lastSeen ? c.lastSeen.toISOString() : null,
      })));
    }
    if (url.pathname === '/health') {
      const all = [...boards()];
      return sendJson(res, 200, { status: 'ok', controllers: all.length, connected: all.filter(c => c.connected).length });
    }

    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) { req.resume(); return sendJson(res, 404, { error: 'Not found' }); }

    if (route.write && isReadOnly()) {
      req.resume();
      console.warn(`[Control] BLOCKED ${req.method} ${url.pathname}: adapter is read-only (set ADAPTER_READ_ONLY=false to allow board writes)`);
      return sendJson(res, 423, { error: `${label} adapter is read-only (ADAPTER_READ_ONLY); nothing was written to the board` });
    }

    let params;
    if (req.method === 'POST') {
      try { params = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
      if (!params || typeof params !== 'object') return sendJson(res, 400, { error: 'invalid JSON' });
      params = { ...Object.fromEntries(url.searchParams), ...params };   // POST /clock?controllerIp=… works too
    } else {
      params = Object.fromEntries(url.searchParams);
    }

    // The caller (the AXSYS server) gave up and closed the connection before we answered.
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) gone = true; });
    const ctx = { deadline: null, cancelled: () => gone };

    let board = null;
    if (route.board) {
      const named = params.controllerSn || params.controllerIp;
      board = findBoard(params);
      if (!board) return sendJson(res, 404, { error: `Controller ${named} not configured` });
      if (route.hold) {
        const t = now();
        const at = Number(params.receivedAt);
        ctx.deadline = (Number.isFinite(at) && at > 0 ? Math.min(at, t) : t) + openWaitMs;
        if (!(await waitConnected(board, ctx.deadline - t)) || gone) {
          return sendJson(res, 503, { error: `Controller ${named} not connected: board reconnecting`, reason: 'reconnecting' });
        }
      } else if (route.connected && !(await waitConnected(board, connectWaitMs))) {
        return sendJson(res, 503, { error: `Controller ${named} not connected` });
      }
    }

    try {
      const [status, body] = await route.run(board, params, ctx);
      return sendJson(res, status, body);
    } catch (err) {
      if (err.code === 'EXPIRED') return sendJson(res, 503, { error: err.message, reason: 'reconnecting' });
      const status = route.errorStatus || (req.method === 'POST' ? 400 : 502);
      return sendJson(res, status, { error: err.message });
    }
  });
}

module.exports = { createControlServer, waitConnected, sendJson };
