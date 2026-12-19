'use strict';
// An Express router whose async route handlers may simply throw.
//
// Express 4 does not catch a rejected promise from a handler: without this every route
// needed its own `try { ... } catch (e) { res.status(500).json({ error: e.message }); }`.
// Here a handler that throws (or rejects) gets that same answer: HTTP err.status (default
// 500) and { error: err.message }. A route that wants a different answer still catches
// for itself.
const express = require('express');

const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

function sendError(req, res, err) {
  if (res.headersSent) {
    console.error(`[Route] ${req.method} ${req.originalUrl} failed after responding:`, err && err.message);
    return;
  }
  const status = Number.isInteger(err && err.status) && err.status >= 400 ? err.status : 500;
  if (status >= 500) console.error(`[Route] ${req.method} ${req.originalUrl}:`, err && err.message);
  res.status(status).json({ error: String((err && err.message) || err) });
}

// Wrap a handler so a throw or rejection becomes an error response. Error middleware
// (4 arguments) is left alone.
function wrap(fn) {
  if (typeof fn !== 'function' || fn.length > 3) return fn;
  return function asyncRoute(req, res, next) {
    try {
      const out = fn(req, res, next);
      if (out && typeof out.then === 'function') out.then(undefined, err => sendError(req, res, err));
      return out;
    } catch (err) {
      return sendError(req, res, err);
    }
  };
}

function asyncRouter(options) {
  const router = express.Router(options);
  for (const verb of VERBS) {
    const original = router[verb].bind(router);
    router[verb] = (path, ...handlers) => original(path, ...handlers.map(wrap));
  }
  return router;
}

module.exports = { asyncRouter, wrap, sendError };
