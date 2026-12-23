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
//   ZK_FAST_RETRY_WINDOW_MS   window after a drop with fast retries (default 30000)
//   ZK_FAST_RETRY_MS          retry interval inside the window (default 1000)

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };

function reconnectPolicy({
  fastWindowMs = int(process.env.ZK_FAST_RETRY_WINDOW_MS, 30000),
  fastMs = int(process.env.ZK_FAST_RETRY_MS, 1000),
  minBackoffMs = 5000,
  maxBackoffMs = 60000,
} = {}) {
  return {
    fastWindowMs, fastMs,
    // First retry after a session that was up drops. Variant A boards end their session after
    // each request by design, so they keep the moderate 3 s cadence.
    afterDrop({ variant }) {
      return variant === 'A' ? 3000 : fastMs;
    },
    // A connect attempt failed. `droppedAt` = when the last good session ended (null if the board
    // has not been up since the adapter started). Returns the delay and the backoff to carry on.
    afterFailure({ now, droppedAt, backoff }) {
      if (droppedAt != null && now - droppedAt < fastWindowMs) return { delay: fastMs, backoff };
      const next = Math.min(Math.max(backoff * 2, minBackoffMs), maxBackoffMs); // 5s -> 10s -> ... -> 60s
      return { delay: next, backoff: next };
    },
  };
}

module.exports = { reconnectPolicy };
