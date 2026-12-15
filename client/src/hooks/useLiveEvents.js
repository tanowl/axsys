import { useState, useEffect, useRef, useCallback } from 'react';
import { events as eventsApi, getToken } from '../api.js';

/**
 * Live access-event feed.
 *
 * Connects over WebSocket and falls back to short polling. The list is
 * append-only and primed at the newest stored event, so opening a "live" view
 * never floods the screen with a history dump — only events arriving after the
 * view is mounted are shown.
 *
 * @returns {{ events, live, wsMode, setLive, clear }}
 */
export function useLiveEvents() {
  const [events,  setEvents]  = useState([]);
  const [live,    setLive]    = useState(true);
  const [wsMode,  setWsMode]  = useState(false); // true = WS, false = polling
  const lastIdRef = useRef(0);
  const liveRef   = useRef(live);
  liveRef.current = live;

  const pushEvents = useCallback(incoming => {
    setEvents(prev => {
      const seen = new Set(prev.map(e => e.id));
      const fresh = incoming.filter(e => e.id != null && !seen.has(e.id));
      if (!fresh.length) return prev;
      lastIdRef.current = Math.max(lastIdRef.current, ...fresh.map(e => Number(e.id) || 0));
      return [...fresh, ...prev].slice(0, 200);
    });
  }, []);

  const clear = useCallback(() => {
    setEvents([]);
    // Cursor stays where it is so new events are still pushed on top.
  }, []);

  useEffect(() => {
    let ws = null;
    let pollTimer = null;
    let reconnectTimer = null;
    let disposed = false;

    // Prime the cursor at the newest stored event before anything streams in.
    eventsApi.list({ limit: 1 }).then(r => {
      const rows = r.rows || [];
      if (rows.length) lastIdRef.current = Math.max(lastIdRef.current, Number(rows[0].id) || 0);
    }).catch(() => {});

    const startPolling = () => {
      if (pollTimer) return;
      const poll = async () => {
        if (disposed) return;
        try {
          const result = await eventsApi.list({ limit: 100, after_id: lastIdRef.current || undefined });
          pushEvents(result.rows || []);
        } catch (_) {}
      };
      poll();
      pollTimer = setInterval(poll, 5000);
    };

    const connectWS = () => {
      if (disposed) return;
      try {
        ws = new WebSocket(wsUrl());
        ws.onopen = () => {
          setLive(true);
          setWsMode(true);
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        };
        ws.onmessage = e => {
          try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'event' && msg.event) pushEvents([msg.event]);
            // a shared-receiver duplicate denial was deleted after it was shown
            if (msg.type === 'events-removed' && Array.isArray(msg.ids)) {
              const gone = new Set(msg.ids.map(Number));
              setEvents(prev => prev.filter(ev => !gone.has(Number(ev.id))));
            }
          } catch (_) {}
        };
        ws.onclose = () => {
          setWsMode(false);
          startPolling();
          reconnectTimer = setTimeout(connectWS, 10000);
        };
        ws.onerror = () => ws.close();
      } catch {
        startPolling();
      }
    };

    if (liveRef.current) connectWS();

    return () => {
      disposed = true;
      if (ws) ws.close();
      if (pollTimer) clearInterval(pollTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [live, pushEvents]);

  return { events, live, wsMode, setLive, clear };
}

function wsUrl() {
  const base = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${import.meta.env.BASE_URL}ws`;
  const token = getToken();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}
