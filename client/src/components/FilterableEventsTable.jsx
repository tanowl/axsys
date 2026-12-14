import React, { useState, useMemo, useEffect } from 'react';
import { siteDayStartMs } from '../lib/siteTime.js';
import { evBadge, catOf } from './shared.jsx';

/**
 * Compact, Excel-style filterable event table.
 *
 * A slim filter row sits directly under the column headers — one free-text
 * search box per column (case-insensitive substring, blank matches all), with
 * a from/to date range (whole days, site time) under the Timestamp header. The header + filter row
 * stay sticky while the body scrolls. Used by both the live feed and the
 * access-history tab so the two share the exact same compact look.
 */
export default function FilterableEventsTable({
  events,
  loading,
  error,
  onRetry,
  onRegister,
  onUnlock,       // (doorId, doorName) => void  — enables the Unlock action
  unlocking = {}, // { [doorId]: boolean }
  fmtTs,
  emptyText = 'No records found.',
  filters = true, // per-column filter row under the headers (off for Live Monitor)
  onFiltersChange, // optional: (filters) => void — lets the parent run the search server-side
  resetKey = 0,    // when this number changes, every column filter is cleared
}) {
  // Per-column filter state
  const [tsFrom,   setTsFrom]   = useState('');
  const [tsTo,     setTsTo]     = useState('');
  const [fPerson,  setFPerson]  = useState('');
  const [fPid,     setFPid]     = useState('');
  const [fCard,    setFCard]    = useState('');
  const [fDoor,    setFDoor]    = useState('');
  const [fResult,  setFResult]  = useState('');

  // Filters are always computed (the live feed may toggle) but only rendered
  // when `filters` is enabled; the History tab keeps them, Live Monitor hides
  // them for a cleaner at-a-glance screen.
  const filtered = useMemo(() => {
    const fromMs = tsFrom ? siteDayStartMs(tsFrom) : null;                       // day boundaries in the site timezone
    const toMsEnd = tsTo ? siteDayStartMs(tsTo) + 86399999 : null;
    const match = (val, q) => !q || String(val ?? '').toLowerCase().includes(q.toLowerCase());

    return (events || []).filter(e => {
      const ts = new Date(e.ts).getTime();
      if (fromMs != null && ts < fromMs) return false;
      if (toMsEnd != null && ts > toMsEnd) return false;
      if (!match(e.person_name, fPerson) && !(e.is_unknown && match('Unregistered', fPerson))) return false;
      if (!match(e.person_uid, fPid)) return false;
      if (!match(e.card_number, fCard)) return false;
      if (!match(e.door_name, fDoor)) return false;
      if (!match(e.event_type, fResult)) return false;
      return true;
    });
  }, [events, tsFrom, tsTo, fPerson, fPid, fCard, fDoor, fResult]);

  // Report the column filters upward so Access History can search the whole
  // log on the server instead of only the rows already loaded.
  useEffect(() => {
    if (onFiltersChange) onFiltersChange({ tsFrom, tsTo, person: fPerson, person_uid: fPid, card: fCard, door: fDoor, result: fResult });
  }, [tsFrom, tsTo, fPerson, fPid, fCard, fDoor, fResult]); // eslint-disable-line

  useEffect(() => {
    if (resetKey) { setTsFrom(''); setTsTo(''); setFPerson(''); setFPid(''); setFCard(''); setFDoor(''); setFResult(''); }
  }, [resetKey]);

  const hasFilter = tsFrom || tsTo || fPerson || fPid || fCard || fDoor || fResult;

  return (
    <div className="card compact-events">
      {error && (
        <div className="error-banner" style={{ margin:12 }}>
          <i className="ti ti-alert-circle"/>{error}
          {onRetry && <button className="xs" style={{ marginLeft:'auto' }} onClick={onRetry}>Retry</button>}
        </div>
      )}

      {!error && loading && (
        <div className="loading-spinner"><i className="ti ti-loader-2" style={{ animation:'spin 1s linear infinite' }}/>Loading events…</div>
      )}

      {!error && !loading && (
        <div className="ce-scroll">
          <table className="ce-table">
            <thead>
              <tr>
                <th className="ce-col-ts">Timestamp</th>
                <th className="ce-col-person">Person</th>
                <th className="ce-col-pid">Person ID</th>
                <th className="ce-col-card">Card ID</th>
                <th className="ce-col-door">Door</th>
                <th className="ce-col-result">Result</th>
                <th className="ce-col-action">Action</th>
              </tr>
              {filters && (
                <tr className="ce-filters">
                  <td className="ce-col-ts">
                    <input type="date" value={tsFrom} max={tsTo || undefined} onChange={e => setTsFrom(e.target.value)} aria-label="From date" title="From (whole day, site time)"/>
                    <input type="date" value={tsTo} min={tsFrom || undefined} onChange={e => setTsTo(e.target.value)} aria-label="To date" title="To (whole day, site time)"/>
                  </td>
                  <td className="ce-col-person"><input value={fPerson} onChange={e => setFPerson(e.target.value)} placeholder="Filter…" aria-label="Filter person"/></td>
                  <td className="ce-col-pid"><input value={fPid} onChange={e => setFPid(e.target.value)} placeholder="Filter…" aria-label="Filter person ID"/></td>
                  <td className="ce-col-card"><input value={fCard} onChange={e => setFCard(e.target.value)} placeholder="Filter…" aria-label="Filter card ID"/></td>
                  <td className="ce-col-door"><input value={fDoor} onChange={e => setFDoor(e.target.value)} placeholder="Filter…" aria-label="Filter door"/></td>
                  <td className="ce-col-result"><input value={fResult} onChange={e => setFResult(e.target.value)} placeholder="Filter…" aria-label="Filter result"/></td>
                  <td className="ce-col-action">
                    {hasFilter && (
                      <button className="xs ghost" onClick={() => { setTsFrom(''); setTsTo(''); setFPerson(''); setFPid(''); setFCard(''); setFDoor(''); setFResult(''); }} title="Clear all filters">
                        <i className="ti ti-filter-off"/>
                      </button>
                    )}
                  </td>
                </tr>
              )}
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr><td colSpan={7} style={{ textAlign:'center', color:'var(--slate-400)', padding:24 }}>{emptyText}</td></tr>
              )}
              {filtered.map(e => {
                const cat = catOf(e);
                return (
                <tr key={e.id} className={cat === 'alarm' ? 'ce-alarm' : cat === 'exception' ? 'ce-exception' : undefined}>
                  <td className="ce-col-ts ce-mono">{fmtTs ? fmtTs(e.ts) : e.ts}</td>
                  <td className="ce-col-person">
                    {e.is_unknown
                      ? <span className="ce-unknown">Unregistered</span>
                      : <span className="ce-name">{e.person_name || '—'}</span>}
                  </td>
                  <td className="ce-col-pid">
                    {e.is_unknown
                      ? <span className="ce-dim">—</span>
                      : e.person_uid ? <span className="uid-pill">{e.person_uid}</span> : <span className="ce-dim">—</span>}
                  </td>
                  <td className="ce-col-card">
                    {e.card_number
                      ? <button className="xs" title={e.person_uid ? 'Open this person in Personnel' : 'Click to register this card against an existing or new user'}
                          style={{ fontFamily:'DM Mono', fontSize:12, borderColor:'var(--indigo)', color:'var(--indigo)', background:'var(--indigo-light)' }}
                          onClick={() => onRegister && onRegister({ cardNumber: e.card_number, door: e.door_name, personUid: e.person_uid })}>
                          {e.card_number}
                        </button>
                      : <span className="ce-dim">—</span>}
                  </td>
                  <td className="ce-col-door">{e.door_name || <span className="ce-dim">—</span>}</td>
                  <td className="ce-col-result"><span className={`badge ${evBadge(e.event_type)}`}>{e.event_type}</span></td>
                  <td className="ce-col-action">
                    {e.is_unknown
                      ? (
                          <button className="xs" style={{ borderColor:'#ea580c', color:'#ea580c', background:'#fff7ed' }}
                            onClick={() => onRegister && onRegister({ cardNumber: e.card_number, door: e.door_name })}>
                            <i className="ti ti-user-plus" style={{ marginRight:4 }}/>Register
                          </button>
                        )
                      : (onUnlock && e.door_id) ? (
                          <button className="xs" style={{ borderColor:'var(--indigo)', color:'var(--indigo)', background:'var(--indigo-light)', opacity: unlocking[e.door_id] ? 0.6 : 1 }}
                            disabled={unlocking[e.door_id]}
                            onClick={() => onUnlock(e.door_id, e.door_name)}
                            title={`Unlock ${e.door_name}`}>
                            <i className="ti ti-lock-open" style={{ marginRight:4 }}/>
                            {unlocking[e.door_id] ? '…' : 'Unlock'}
                          </button>
                        ) : null}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
