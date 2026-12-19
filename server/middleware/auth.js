'use strict';
const jwt = require('jsonwebtoken');

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';

// Production must supply its own secret — the fallback above is public, so a
// production deployment that forgot to set JWT_SECRET would sign forgeable
// tokens. Fail loudly instead.
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET must be set when NODE_ENV=production');
}

// Sessions can last long (JWT_EXPIRES_IN, e.g. 56d), so each token carries the user's
// token_version and is refused once that changes: a password change, a two-step login
// reset, or deleting the user signs them out everywhere. Looked up at most every 30 s.
const query = (...a) => require('../db').query(...a);
const CACHE_MS = 30000;
const sessionCache = new Map();   // user id → { tv, active, at }

async function currentSession(id) {
  const hit = sessionCache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const row = (await query('SELECT token_version, active FROM sys_users WHERE id = ?', [id]))[0];
  const s = { tv: row ? Number(row.token_version) || 0 : null, active: !!(row && row.active), at: Date.now() };
  sessionCache.set(id, s);
  return s;
}

// A verified session token's payload is still good: not a reset/two-step token, the user
// exists and is active, and they have not been signed out since it was issued.
async function sessionStillValid(payload) {
  if (!payload || payload.purpose || !payload.id) return false;
  const s = await currentSession(payload.id);
  return s.tv !== null && s.active && s.tv === (Number(payload.tv) || 0);
}

/**
 * Middleware: verify Bearer JWT and attach user to req.user
 */
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }

  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (payload.purpose) return res.status(401).json({ error: 'Invalid or expired token' });   // reset / two-step tokens are not sessions

  try {
    const s = await currentSession(payload.id);
    if (s.tv === null || !s.active || s.tv !== (Number(payload.tv) || 0)) {
      return res.status(401).json({ error: 'Signed out - sign in again' });
    }
  } catch (err) {
    console.error('[Auth] session check failed:', err.message);
    return res.status(503).json({ error: 'Service unavailable' });
  }
  req.user = payload;   // { id, username, role, name, tv, iat, exp }
  next();
}

/**
 * Middleware: require Admin role
 */
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'Admin') {
    return res.status(403).json({ error: 'Admin role required' });
  }
  next();
}

/**
 * Sign a new JWT for the given user record (needs its token_version).
 */
function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, role: user.role, name: user.full_name, tv: Number(user.token_version) || 0 },
    SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '8h' }
  );
}

// Sign a user out everywhere. Returns the new token_version.
async function endSessions(userId) {
  const { execute } = require('../db');
  await execute('UPDATE sys_users SET token_version = token_version + 1 WHERE id = ?', [userId]);
  sessionCache.delete(Number(userId));
  sessionCache.delete(String(userId));
  const row = (await query('SELECT id, username, full_name, role, token_version FROM sys_users WHERE id = ?', [userId]))[0];
  return row || null;
}

// After changing the caller's OWN account: sign out everywhere else, and give this
// browser a fresh token (the web UI picks up `session_token` from any answer).
async function endOtherSessions(req, userId) {
  const row = await endSessions(userId);
  return row && req.user && Number(req.user.id) === Number(userId) ? { session_token: signToken(row) } : {};
}

module.exports = { requireAuth, requireAdmin, signToken, endSessions, endOtherSessions, sessionStillValid, SECRET };
