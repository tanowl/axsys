'use strict';
// How long to wait before the next connect attempt to a board.
//
// The production (variant B) boards end every TCP session about 60 minutes after connect and
// then refuse new connections for a few seconds. Measured on bgweb (2026-12-23): the adapter
// retried at +3 s, was refused, then waited 10 s more, so each hourly drop cost 16-26 s. Phone
// opens for that board's doors fail during the gap.
//
// So, for a short window after a session drops, retry every `fastMs` (default 1 s). After the
// window, and for a board that never came up, fall back to the doubling 5 s -> 60 s backoff so a
// board that is really offline is not hammered.
//
// What a B board's reset looks like (production, 44 drops, 2026-12-23): FIN, ECONNREFUSED for ~3 s, then
// TCP is accepted but the board does not answer the handshake, and that attempt used to wait out
// the full 10 s idle timeout; the next one connects. So inside the window a variant B board's
// connect attempt gives up after `fastConnectTimeoutMs` (2 s) instead of 10 s, and attempts start
// at most `fastMs` apart (an attempt that already took 2 s is retried at once): the first attempt
// after the board is ready wins. A fresh connect to a ready board takes ~0.3 s.
//
//   ZK_FAST_RETRY_WINDOW_MS      window after a drop with fast retries (default 30000)
//   ZK_FAST_RETRY_MS             attempts start at most this far apart in the window (default 1000)
//   ZK_FAST_CONNECT_TIMEOUT_MS   connect timeout for variant B boards in the window (default 2000;
//                                0 = keep the normal 10 s)

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };

function reconnectPolicy({
  fastWindowMs = int(process.env.ZK_FAST_RETRY_WINDOW_MS, 30000),
  fastMs = int(process.env.ZK_FAST_RETRY_MS, 1000),
  fastConnectTimeoutMs = int(process.env.ZK_FAST_CONNECT_TIMEOUT_MS, 2000),
  minBackoffMs = 5000,
  maxBackoffMs = 60000,
} = {}) {
  return {
    fastWindowMs, fastMs, fastConnectTimeoutMs,
    // Connect timeout for the next attempt: short for a variant B board inside the window after a
    // drop, otherwise null (the controller's normal timeout). Variant A boards keep the normal one.
    connectTimeout({ now, droppedAt, variant }) {
      if (!fastConnectTimeoutMs || variant !== 'B') return null;
      return droppedAt != null && now - droppedAt < fastWindowMs ? fastConnectTimeoutMs : null;
    },
    // First retry after a session that was up drops. Variant A boards end their session after
    // each request by design, so they keep the moderate 3 s cadence.
    afterDrop({ variant }) {
      return variant === 'A' ? 3000 : fastMs;
    },
    // A connect attempt failed. `droppedAt` = when the last good session ended (null if the board
    // has not been up since the adapter started). `attemptMs` = how long the failed attempt took.
    // Returns the delay and the backoff to carry on.
    afterFailure({ now, droppedAt, backoff, attemptMs = 0 }) {
      if (droppedAt != null && now - droppedAt < fastWindowMs) return { delay: Math.max(0, fastMs - attemptMs), backoff };
      const next = Math.min(Math.max(backoff * 2, minBackoffMs), maxBackoffMs); // 5s -> 10s -> ... -> 60s
      return { delay: next, backoff: next };
    },
  };
}

module.exports = { reconnectPolicy };
