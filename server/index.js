'use strict';
require('dotenv').config();

const express     = require('express');
const cors        = require('cors');
const helmet      = require('helmet');
const morgan      = require('morgan');
const http        = require('http');
const path        = require('path');
const fs          = require('fs');
const rateLimit   = require('express-rate-limit');

const { pruneLogs } = require('./lib/retention');

const app    = express();

// The SPA can be served under a path prefix (e.g. /axsys behind a shared
// reverse proxy). Requests matching the prefix get it stripped before static
// /api /ws handling, so everything below keeps working unchanged.
const PATH_PREFIX = process.env.PATH_PREFIX || '/axsys';

const server = http.createServer(app); // Use http.Server for WebSocket

// ── WebSocket setup ───────────────────────────────────────────────────────
const clients = new Set(); // connected WebSocket clients

// Minimal WebSocket implementation without external dependency
server.on('upgrade', (req, socket, head) => {
  // Parse the URL so the token query string doesn't break the path check, and
  // authenticate before upgrading: browsers cannot set headers on a WebSocket,
  // so the SPA passes its JWT as `?token=`. Without a valid token the live
  // event feed (card swipes, names, alarms) must stay closed to anonymous
  // clients.
  let pathname = '';
  let token = null;
  try {
    const u = new URL(req.url, 'http://localhost');
    pathname = u.pathname;
    token = u.searchParams.get('token');
  } catch (_) { socket.destroy(); return; }
  if (pathname !== '/ws' && pathname !== `${PATH_PREFIX}/ws`) { socket.destroy(); return; }
  try {
    const jwt = require('jsonwebtoken');
    const { SECRET } = require('./middleware/auth');
    jwt.verify(token, SECRET);
  } catch (_) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const key    = req.headers['sec-websocket-key'];
  const accept = require('crypto')
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  socket.on('error', () => clients.delete(socket));
  socket.on('close', () => clients.delete(socket));
  clients.add(socket);

  // Send welcome ping
  wsSend(socket, { type: 'connected', ts: new Date().toISOString() });
});

function wsSend(socket, data) {
  try {
    const json    = JSON.stringify(data);
    const encoded = Buffer.from(json, 'utf8');
    const header  = Buffer.alloc(encoded.length < 126 ? 2 : 4);
    header[0] = 0x81; // FIN + text frame
    if (encoded.length < 126) {
      header[1] = encoded.length;
    } else {
      header[1] = 126;
      header.writeUInt16BE(encoded.length, 2);
    }
    socket.write(Buffer.concat([header, encoded]));
  } catch (_) {}
}

// Broadcast a new event to all connected WebSocket clients
function wsBroadcast(data) {
  for (const socket of clients) wsSend(socket, data);
}

// Expose broadcaster for routes to use
const broadcaster = require('./broadcaster');
broadcaster.setBroadcast(wsBroadcast);
app.set('wsBroadcast', wsBroadcast);

// ── Security ──────────────────────────────────────────────────
app.use(helmet());
app.set('trust proxy', 1);  // Apache reverse proxy

const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:8085,http://127.0.0.1:8085')
  .split(',').map(s => s.trim());

app.use((req, res, next) => {
  cors({
    origin: (origin, cb) => {
      // Allow requests with no origin (curl, Postman, same-host clients)
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      // Always allow same-origin requests: the SPA is served by this API, so
      // the Origin can be any hostname that proxies here (e.g. the HAProxy/
      // Traefik domain) as long as it matches the Host header of the request.
      try {
        if (new URL(origin).host === req.headers.host) return cb(null, true);
      } catch (_) {}
      // Cross-origin: reject cleanly (no CORS headers → the browser blocks it)
      // rather than throwing, which surfaced as a 500 with a leaked reason.
      cb(null, false);
    },
    credentials: true,
  })(req, res, next);
});

// Rate limit auth endpoint
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 20,
  message: { error: 'Too many login attempts, please try again later' },
});

// ── Middleware ─────────────────────────────────────────────────
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// Strip the path prefix (if any) so static files, /api and the SPA fallback
// all see root-relative paths regardless of how the app is exposed.
app.use((req, res, next) => {
  if (req.url.startsWith(PATH_PREFIX + '/')) req.url = req.url.slice(PATH_PREFIX.length);
  next();
});

// ── Static frontend (built SPA) ────────────────────────────────
// The API serves the Vite build on the same port, so the SPA, /api and /ws
// are all same-origin (no CORS needed in practice). In development the
// client-dist folder may not exist — Vite's dev server is used instead.
const CLIENT_DIST = process.env.CLIENT_DIST || path.join(__dirname, 'client-dist');
const hasClient   = fs.existsSync(path.join(CLIENT_DIST, 'index.html'));
if (hasClient) app.use(express.static(CLIENT_DIST));

// ── Routes ─────────────────────────────────────────────────────
const personRouter   = require('./routes/persons');
const scheduleRouter = require('./routes/schedules');
const deviceRouter   = require('./routes/devices');
const doorRouter     = require('./routes/doors');
const readerRouter   = require('./routes/readers');
const deptRouter     = require('./routes/departments');
const eventRouter    = require('./routes/events');
const auditRouter    = require('./routes/audit');
const enrolRouter    = require('./routes/enrol');
const sysUserRouter  = require('./routes/users');
const settingsRouter = require('./routes/settings');

app.use('/api/auth',        authLimiter);
app.use('/api/auth',        require('./routes/auth'));
app.use('/api/persons',     personRouter);
app.use('/api/schedules',   scheduleRouter);
app.use('/api/devices',     deviceRouter);
app.use('/api/doors',       require('./routes/doorcontrol'));
app.use('/api/doors',       doorRouter);
app.use('/api/readers',     readerRouter);
app.use('/api/departments', deptRouter);
app.use('/api/groups',      require('./routes/groups'));
app.use('/api/events',      eventRouter);
app.use('/api/audit',       auditRouter);
app.use('/api/enrol',       enrolRouter);
app.use('/api/users',       sysUserRouter);
app.use('/api/settings',    settingsRouter);
app.use('/api/backup',      require('./routes/backup'));
app.use('/api/board-setup', require('./routes/boardSetup'));
app.use('/api/mobile',      require('./routes/mobile'));

// ── Health check ───────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
  try {
    const { pool } = require('./db');
    const start = Date.now();
    await pool.query('SELECT 1');
    const dbMs = Date.now() - start;
    const mem = process.memoryUsage();
    res.json({
      status:    'ok',
      db:        'connected',
      dbLatency: `${dbMs}ms`,
      wsClients: clients.size,
      uptime:    `${Math.floor(process.uptime())}s`,
      memory:    `${Math.round(mem.heapUsed / 1024 / 1024)}MB / ${Math.round(mem.heapTotal / 1024 / 1024)}MB`,
      ts:        new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ status: 'error', db: 'disconnected' });
  }
});

// ── SPA fallback (must come after API routes, before 404) ─────
if (hasClient) {
  app.get(/^\/(?!api(\/|$)).*/, (req, res) => {
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

// ── 404 & error handler ────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` }));

app.use((err, req, res, _next) => {
  console.error('[Error]', err);
  res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message });
});

// ── Start ──────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3001');
const BIND = process.env.BIND_HOST || '0.0.0.0';
server.listen(PORT, BIND, async () => {
  console.log(`\n  AXSYS API  http://${BIND}:${PORT}`);
  console.log(`  WebSocket  ws://${BIND}:${PORT}/ws`);
  console.log(`  Env:       ${process.env.NODE_ENV || 'development'}\n`);
  const { testConnection } = require('./db');
  await testConnection(5, 2000);
  const { bootstrap } = require('./bootstrap');
  await bootstrap();

  // Remote opens requested over MQTT (Unlockr). Off unless MQTT_URL is set.
  require('./lib/mqttUnlock').start();

  // Log retention: trim each stream at startup, then every 6 h. Never fatal.
  runRetention();
  setInterval(runRetention, 6 * 60 * 60 * 1000).unref();
});

async function runRetention() {
  // Duplicate denials from a shared receiver (lib/duplicateDenials): most are
  // deleted as they arrive; this sweeps up any that slipped through. The first
  // run on a database cleans the whole log (about a minute on a large one).
  try {
    const { execute, query } = require('./db');
    const { removed, full } = await require('./lib/duplicateDenials').purge(execute, query);
    if (removed || full) console.log(`[retention] removed ${removed} duplicate denials${full ? ' (one-off clean-up of the whole log)' : ''}`);
  } catch (err) {
    console.error('[retention] duplicate-denial purge failed:', err.message);
  }
  try {
    const { streams } = await pruneLogs();
    const kb = n => Math.round(n / 1024);
    for (const s of streams) {
      if (s.deleted) {
        console.log(`[retention] ${s.name}: evicted ${s.deleted} oldest rows (now ${kb(s.bytes)} KB, cap ${kb(s.budget)} KB)`);
      }
    }
  } catch (err) {
    console.error('[retention] prune failed:', err.message);
  }
}

module.exports = { app, server };
