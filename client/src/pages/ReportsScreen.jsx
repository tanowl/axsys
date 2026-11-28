import React, { useState, useEffect, useRef, useCallback } from 'react';
import { fmtTs, siteToday } from '../lib/siteTime.js';
import { events as eventsApi, auditLog as auditApi, persons as personsApi, devices as devicesApi, doors as doorApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useLiveEvents } from '../hooks/useLiveEvents.js';
import { useAuth } from '../context/AuthContext.jsx';
import { catOf, exportCSV, Modal, genUID, LoadingSpinner, ErrorBanner, ConnectionStatus } from '../components/shared.jsx';
import FilterableEventsTable from '../components/FilterableEventsTable.jsx';
import DoorActionsModal from '../components/DoorActionsModal.jsx';

/* ── Register Card Modal ─────────────────────────────────────── */
function RegisterCardModal({ cardNumber, door, persons, onClose, onSaved }) {
  const [mode,     setMode]     = useState('existing');
  const [selected, setSelected] = useState('');
  const [search,   setSearch]   = useState('');
  const [label,    setLabel]    = useState('');
  const [facility, setFacility] = useState('12');
  const [newFirst, setNewFirst] = useState('');
  const [newLast,  setNewLast]  = useState('');
  const [newUID]                = useState(genUID());
  const [action,   setAction]   = useState('replace');   // existing person: replace a lost fob, or add another card
  const [replaceTid, setReplaceTid] = useState('');
  const [save, { loading, error }] = useMutation();

  const filtered = (persons || []).filter(p =>
    `${p.uid} ${p.first_name} ${p.last_name}`.toLowerCase().includes(search.toLowerCase())
  );

  const chosen = (persons || []).find(p => p.id === selected);
  const cards = (chosen && chosen.tokens) || [];
  useEffect(() => {   // new person picked: default to replacing their only card, or to adding when they have none
    setAction(cards.length ? 'replace' : 'add');
    setReplaceTid(cards.length === 1 ? cards[0].id : '');
  }, [selected]); // eslint-disable-line

  const handleSave = async () => {
    let openAfter = null;   // a card was added: go and finish its access in Personnel
    await save(async () => {
      if (mode === 'existing' && action === 'replace') { await personsApi.replaceCard(selected, replaceTid, cardNumber); return; }
      const token = { type:'card', number:cardNumber, facility_code:facility||null,
        label: label || `Card – ${door}`, status:'active', issued_date: siteToday() };
      if (mode === 'existing') {
        await personsApi.addToken(selected, token);
        openAfter = chosen && chosen.uid;
      } else {
        await personsApi.create({ uid:newUID, first_name:newFirst, last_name:newLast, tokens:[token], access:[] });
        openAfter = newUID;
      }
    });
    if (openAfter) {
      try { sessionStorage.setItem('axsys.openPerson', openAfter); sessionStorage.setItem('axsys.openCard', String(cardNumber)); } catch (_) {}
      window.location.hash = '#/persons';
      return;
    }
    onSaved();
  };

  return (
    <Modal title="Register Unknown Card" onClose={onClose}>
      {error && <div style={{ background:'var(--rose-light)', border:'1px solid var(--rose)', borderRadius:6, padding:'8px 12px', fontSize:13, color:'var(--rose)', marginBottom:12 }}>{error}</div>}
      <div style={{ background:'#fff7ed', border:'1px solid #fed7aa', borderRadius:8, padding:'10px 14px', marginBottom:16, display:'flex', alignItems:'center', gap:10 }}>
        <i className="ti ti-credit-card" style={{ color:'#ea580c', fontSize:15 }}/>
        <div>
          <div style={{ fontSize:12, color:'#9a3412', fontWeight:600 }}>Unknown Card</div>
          <div style={{ fontFamily:'DM Mono', fontSize:14, color:'#1e293b', fontWeight:500 }}>{cardNumber}</div>
          <div style={{ fontSize:12, color:'#92400e' }}>Reader: {door}</div>
        </div>
      </div>
      <div className="grid2" style={{ marginBottom:14 }}>
        <div className="field"><label htmlFor="reports-facility-code">Facility Code</label><input id="reports-facility-code" name="facility_code" value={facility} onChange={e => setFacility(e.target.value)}/></div>
        <div className="field"><label htmlFor="reports-token-label">Token Label</label><input id="reports-token-label" name="label" value={label} onChange={e => setLabel(e.target.value)} placeholder={`Card – ${door}`}/></div>
      </div>
      <div className="tab-row" style={{ marginBottom:14 }}>
        <button className={`tab${mode==='existing'?' active':''}`} onClick={() => setMode('existing')}>Assign to Existing Person</button>
        <button className={`tab${mode==='new'?' active':''}`} onClick={() => setMode('new')}>Create New Person</button>
      </div>
      {mode === 'existing' && <>
        <div style={{ position:'relative', marginBottom:8 }}>
          <i className="ti ti-search" style={{ position:'absolute', left:10, top:'50%', transform:'translateY(-50%)', color:'var(--slate-400)', fontSize:14 }}/>
          <input placeholder="Search…" value={search} onChange={e => setSearch(e.target.value)} style={{ paddingLeft:32 }} aria-label="Search personnel"/>
        </div>
        <div style={{ maxHeight:200, overflowY:'auto', border:'1px solid var(--border)', borderRadius:6, background:'var(--surface)', marginBottom:4 }}>
          {filtered.map(p => (
            <div key={p.id} onClick={() => setSelected(p.id)}
              style={{ display:'flex', alignItems:'center', gap:10, padding:'9px 14px', cursor:'pointer',
                borderBottom:'1px solid var(--border)',
                background: selected===p.id ? 'var(--indigo-light)' : '',
                borderLeft: selected===p.id ? '3px solid var(--indigo)' : '3px solid transparent' }}>
              <div style={{ flex:1 }}><div style={{ fontWeight:500, fontSize:13.5 }}>{p.first_name} {p.last_name}</div></div>
              <span className="uid-pill">{p.uid}</span>
              {selected===p.id && <i className="ti ti-check" style={{ color:'var(--indigo)' }}/>}
            </div>
          ))}
        </div>
        {chosen && (
          <div style={{ marginTop:10 }}>
            <div className="tab-row" style={{ marginBottom:8 }}>
              <button className={`tab${action==='replace'?' active':''}`} disabled={!cards.length} onClick={() => setAction('replace')}>Replace a lost or broken card</button>
              <button className={`tab${action==='add'?' active':''}`} onClick={() => setAction('add')}>Add as an extra card</button>
            </div>
            {action === 'replace' ? (<>
              <div style={{ fontSize:12.5, color:'var(--slate-400)', marginBottom:6 }}>Pick the card this new fob replaces. Its access, hours and board pin stay the same; the old fob stops working.</div>
              {cards.map(t => (
                <label key={t.id} className="check-label" style={{ padding:'4px 6px', display:'flex', gap:8, alignItems:'center' }}>
                  <input type="radio" name="replace_card" checked={String(replaceTid) === String(t.id)} onChange={() => setReplaceTid(t.id)}/>
                  <span style={{ fontFamily:'DM Mono', fontSize:13 }}>{t.number}</span>
                  <span style={{ fontSize:12.5, color:'var(--slate-400)' }}>{t.label || t.type}{t.status && t.status !== 'active' ? ` · ${t.status}` : ''}</span>
                </label>
              ))}
            </>) : (
              <div style={{ fontSize:12.5, color:'var(--slate-400)' }}>The new fob is added next to their current cards.</div>
            )}
          </div>
        )}
      </>}
      {mode === 'new' && <>
        <div style={{ background:'var(--indigo-light)', border:'1px solid rgba(79,70,229,.15)', borderRadius:6, padding:'8px 12px', marginBottom:12, fontSize:13.5 }}>
          Person ID: <span style={{ fontFamily:'DM Mono', fontWeight:600, color:'var(--indigo)' }}>{newUID}</span>
        </div>
        <div className="grid2">
          <div className="field"><label htmlFor="reports-first-name">First Name *</label><input id="reports-first-name" name="first_name" value={newFirst} onChange={e => setNewFirst(e.target.value)}/></div>
          <div className="field"><label htmlFor="reports-last-name">Last Name *</label><input id="reports-last-name" name="last_name" value={newLast} onChange={e => setNewLast(e.target.value)}/></div>
        </div>
      </>}
      <div style={{ display:'flex', gap:8, justifyContent:'flex-end', marginTop:16, paddingTop:16, borderTop:'1px solid var(--border)' }}>
        <button onClick={onClose}>Cancel</button>
        <button className="primary" disabled={loading || (mode==='existing'?(!selected || (action==='replace' && !replaceTid)):(!newFirst||!newLast))} onClick={handleSave}>
          <i className="ti ti-user-check" style={{ marginRight:6 }}/>{loading ? 'Saving…' : (mode==='existing' && action==='replace' ? 'Replace card' : 'Register Card')}
        </button>
      </div>
    </Modal>
  );
}


/* ── Reports Screen ──────────────────────────────────────────── */
export default function ReportsScreen({ persons, devices, schedules = [] }) {
  const { currentUser } = useAuth();
  const isAdmin = currentUser?.role === 'Admin';
  const [deviceStatus,  setDeviceStatus] = useState(devices); // live controller status for door dots
  const [tab,           setTab]          = useState('history');
  const [typeFilter,    setTypeFilter]   = useState('All');
  const [registerModal, setRegisterModal]= useState(null);
  const [unlocking,     setUnlocking]    = useState({});
  const [catTab,        setCatTab]       = useState('all');
  const [showSystem,    setShowSystem]   = useState(false);
  const [doors,         setDoors]        = useState([]);
  const [doorAction,    setDoorAction]   = useState(null);   // selected door → action dialog

  // Live feed (WebSocket with polling fallback) — the combined Live Monitor.
  const { events, live, wsMode, setLive, clear } = useLiveEvents();

  // Poll the controllers periodically so each door chip's online/offline dot
  // tracks the boards without waiting for (system) events.
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const list = await devicesApi.list();
        if (alive) setDeviceStatus(list);
      } catch (_) {}
    };
    refresh();
    const t = setInterval(refresh, 10000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Door status strip — refreshed alongside devices so the strip stays current.
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const list = await doorApi.list();
        if (alive) setDoors(list);
      } catch (_) {}
    };
    refresh();
    const t = setInterval(refresh, 10000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // Door unlock — shared action in the live feed and door action menu.
  // seconds defaults to 5 (standard remote open); a longer value is extended/timed open.
  const handleUnlock = async (doorId, doorName, seconds = 5) => {
    setUnlocking(u => ({ ...u, [doorId]: true }));
    try {
      await doorApi.unlock(doorId, seconds);
    } catch (err) {
      alert(`Unlock failed: ${err.message}`);
    } finally {
      setTimeout(() => setUnlocking(u => ({ ...u, [doorId]: false })), 2000);
    }
  };

  // Access history — every filter (type, dates and the per-column searches) runs
  // on the server across the whole log; results load a page at a time.
  const HIST_PAGE = 100;
  const [resetKey, setResetKey] = useState(0);   // bumped by "Clear filters" so the table empties its boxes
  const [colFilters, setColFilters] = useState({});
  const [debFilters, setDebFilters] = useState({});
  useEffect(() => {                       // wait for typing to pause before searching
    const t = setTimeout(() => setDebFilters(colFilters), 400);
    return () => clearTimeout(t);
  }, [colFilters]);
  const onColFilters = useCallback(f => setColFilters(f), []);

  // A card that belongs to someone opens that person in Personnel; only an unknown card offers to register it.
  const openCard = ({ cardNumber, door, personUid }) => {
    if (personUid) {
      try { sessionStorage.setItem('axsys.openPerson', personUid); } catch (_) {}
      window.location.hash = '#/persons';
    } else {
      setRegisterModal({ cardNumber, door });
    }
  };

  const historyParams = (() => {
    const f = debFilters;
    return {
      ...(typeFilter !== 'All' && { type: typeFilter }),
      ...((f.tsFrom || '').slice(0, 10) && { from: f.tsFrom.slice(0, 10) }),
      ...((f.tsTo   || '').slice(0, 10) && { to:   f.tsTo.slice(0, 10) }),
      ...(f.person     && { person: f.person }),
      ...(f.person_uid && { person_uid: f.person_uid }),
      ...(f.card       && { card: f.card }),
      ...(f.door       && { door: f.door }),
      ...(f.result     && { result: f.result }),
    };
  })();
  const histKey = JSON.stringify(historyParams);

  const [hist, setHist]           = useState({ rows: [], total: 0, loaded: false });
  const [evLoading, setEvLoading] = useState(false);
  const [evError, setEvError]     = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const reqId = useRef(0);

  const loadHistory = useCallback(async (append = false) => {
    const id = ++reqId.current;            // ignore answers to searches the user has already changed
    const params = JSON.parse(histKey);
    append ? setLoadingMore(true) : setEvLoading(true);
    setEvError(null);
    try {
      const offset = append ? hist.rows.length : 0;
      const res = await eventsApi.list({ ...params, limit: HIST_PAGE, offset });
      if (id !== reqId.current) return;
      setHist(h => ({ rows: append ? [...h.rows, ...(res?.rows || [])] : (res?.rows || []), total: res?.total || 0, loaded: true }));
    } catch (err) {
      if (id === reqId.current) setEvError(err.message || 'Request failed');
    } finally {
      if (id === reqId.current) { setEvLoading(false); setLoadingMore(false); }
    }
  }, [histKey, hist.rows.length]);

  useEffect(() => { if (tab === 'history') loadHistory(false); }, [tab, histKey]); // eslint-disable-line
  const evRefetch = () => loadHistory(false);

  // Keep the newest records current: with no filters set and no extra pages loaded, refresh every 15 seconds.
  useEffect(() => {
    if (tab !== 'history' || histKey !== '{}') return;
    const t = setInterval(async () => {
      if (document.hidden || hist.rows.length > HIST_PAGE) return;
      try {
        const res = await eventsApi.list({ limit: HIST_PAGE, offset: 0 });
        setHist(h => h.rows.length > HIST_PAGE ? h : { rows: res?.rows || [], total: res?.total || 0, loaded: true });
      } catch (_) {}
    }, 15000);
    return () => clearInterval(t);
  }, [tab, histKey, hist.rows.length]); // eslint-disable-line

  // CSV of every matching record, not just the loaded pages.
  const exportAllHistory = async () => {
    setExporting(true);
    try {
      const params = JSON.parse(histKey);
      const all = [];
      for (let offset = 0; offset < 200000; offset += 1000) {
        const res = await eventsApi.list({ ...params, limit: 1000, offset });
        const rows = res?.rows || [];
        all.push(...rows);
        if (rows.length < 1000 || all.length >= (res?.total || 0)) break;
      }
      exportCSV(all.map(h => ({
        timestamp: fmtTs(h.ts), person: h.person_name || 'Unregistered',
        person_id: h.person_uid || '', door: h.door_name, result: h.event_type,
        card_id: h.card_number || ''
      })), 'access-history.csv');
    } catch (err) {
      alert(`Export failed: ${err.message}`);
    } finally {
      setExporting(false);
    }
  };

  const { data: auditData, loading: auditLoading, error: auditError, refetch: auditRefetch } =
    useApi(() => auditApi.list({ limit: 100 }), [], { skip: tab !== 'audit' });

  const allHistory = hist.rows;
  const allAudit   = auditData?.rows || [];

  // Live feed: apply category + system toggles, then hand off to the compact table.
  const liveEvents = events.filter(e => {
    const cat = catOf(e);
    if (!showSystem && cat === 'system') return false;
    if (catTab !== 'all' && cat !== catTab) return false;
    return true;
  });

  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-history"/>Logs:</span>
        <div className="tab-row" style={{ marginBottom:0 }}>
          {[['history','Access History'],['live','Live Monitor'],['audit','Audit Log']].map(([k,v]) => (
            <button key={k} className={`tab${tab===k?' active':''}`} onClick={() => setTab(k)}>{v}</button>
          ))}
        </div>
        <div className="section-actions"><ConnectionStatus/></div>
      </div>

      {/* ── Live Monitor tab (merged from the old Monitor screen) ── */}
      {tab === 'live' && (
        <div>
          <div style={{ display:'flex', gap:12, alignItems:'center', flexWrap:'wrap', marginBottom:12 }}>
            <div className="tab-row" style={{ marginBottom:0 }}>
              {[['all','All'],['normal','Normal'],['exception','Exception'],['alarm','Alarm']].map(([k,l]) => (
                <button key={k} className={`tab${catTab===k?' active':''}`} onClick={() => setCatTab(k)}>{l}</button>
              ))}
            </div>
            <label className="check-label" style={{ padding:'4px 6px' }}>
              <input type="checkbox" name="show_system" checked={showSystem} onChange={e => setShowSystem(e.target.checked)}/>
              Show system events
            </label>
            <div style={{ marginLeft:'auto', display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }}>
              <div style={{ display:'flex', alignItems:'center', gap:6, fontSize:13, color: live ? '#059669' : 'var(--slate-400)' }}>
                <div style={{ width:7, height:7, borderRadius:'50%', background: live ? 'var(--emerald)' : 'var(--slate-300)', boxShadow: live ? '0 0 0 3px rgba(16,185,129,.2)' : '' }}/>
                {live ? (wsMode ? 'Live · WebSocket' : 'Live · Polling') : 'Paused'}
              </div>
              <button className={live ? 'danger sm' : 'success sm'} onClick={() => setLive(!live)}>{live ? 'Pause' : 'Resume'}</button>
              <button className="sm ghost" onClick={clear}><i className="ti ti-trash" style={{ marginRight:4 }}/>Clear Data</button>
              <span style={{ fontSize:13, color:'var(--slate-400)' }}>{liveEvents.length} events</span>
              <button className="sm success" onClick={() => exportCSV(liveEvents.map(h => ({
                timestamp: fmtTs(h.ts), person: h.person_name||'Unregistered',
                person_id: h.person_uid||'', door: h.door_name, result: h.event_type,
                card_id: h.card_number||''
              })), 'live-monitor.csv')}>
                <i className="ti ti-download" style={{ marginRight:5 }}/>Export CSV
              </button>
            </div>
          </div>

          {/* Door status strip — click a door for open / extended open / edit */}
          <div className="device-strip" style={{ marginTop:8 }}>
            <span className="device-strip-label" title="Refreshed every 10s"><i className="ti ti-door"/>Doors</span>
            <div className="device-strip-chips">
              {doors.length === 0 && <span className="device-chip"><i className="ti ti-door"/><span className="device-chip-status">No doors configured</span></span>}
              {doors.map(d => {
                const dev = deviceStatus.find(x => x.id === d.device_id);
                const online = dev?.status === 'online';
                const intra = d.keep_open_tz ? schedules.find(s => Number(s.id) === Number(d.keep_open_tz)) : null;
                return (
                  <button key={d.id} className={`device-chip door${d.keep_open ? ' keep-open' : ''}`} onClick={() => { setDoorAction(d); }} title={`${d.name} — open / extended open / edit`}>
                    <span className={`pulse-dot ${online ? 'online' : 'offline'}`}/>
                    <span className="device-chip-name">{d.name}</span>
                    {!!d.keep_open && !intra && <span className="badge b-orange" style={{ fontSize:9, lineHeight:1 }}>OPEN</span>}
                    {intra && <span className="badge b-orange" style={{ fontSize:9, lineHeight:1 }} title={`Intraday: ${intra.name}`}>INTRA</span>}
                  </button>
                );
              })}
            </div>
          </div>

          <FilterableEventsTable
            events={liveEvents}
            fmtTs={fmtTs}
            emptyText="No events yet."
            filters={false}
            onRegister={({ cardNumber, door }) => setRegisterModal({ cardNumber, door })}
            onUnlock={handleUnlock}
            unlocking={unlocking}
          />
        </div>
      )}

      {/* ── Access History tab ── */}
      {tab === 'history' && (
        <div>
          <div style={{ display:'flex', gap:10, alignItems:'center', flexWrap:'wrap', marginBottom:12 }}>
            <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} style={{ width:'auto' }} aria-label="Filter by event type">
              <option>All</option>
              <option>Access Granted</option><option>Access Denied</option><option value="Unregistered Card">Unregistered Card</option>
            </select>
            {(typeFilter !== 'All' || Object.values(colFilters).some(Boolean)) && (
              <button className="sm ghost" onClick={() => { setTypeFilter('All'); setResetKey(k => k + 1); }} title="Clear every filter and go back to the latest records">
                <i className="ti ti-filter-off" style={{ marginRight:5 }}/>Clear filters
              </button>
            )}
            <span style={{ fontSize:13, color:'var(--slate-400)', marginLeft:'auto' }}>
              {evLoading && hist.loaded ? 'Searching… ' : ''}
              {allHistory.length < hist.total ? `${allHistory.length} of ${hist.total} records` : `${hist.total} records`}
            </span>
            <button className="sm success" disabled={exporting || !hist.total} onClick={exportAllHistory}
              title="Download every matching record as CSV">
              <i className="ti ti-download" style={{ marginRight:5 }}/>{exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </div>

          <FilterableEventsTable
            events={allHistory}
            loading={evLoading && !hist.loaded}
            error={evError}
            onRetry={evRefetch}
            fmtTs={fmtTs}
            onFiltersChange={onColFilters}
            resetKey={resetKey}
            onRegister={openCard}
          />
          {allHistory.length < hist.total && (
            <div style={{ display:'flex', justifyContent:'center', marginTop:12 }}>
              <button className="sm" disabled={loadingMore} onClick={() => loadHistory(true)}>
                {loadingMore ? 'Loading…' : `Load ${Math.min(HIST_PAGE, hist.total - allHistory.length)} more`}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Audit Log tab ── */}
      {tab === 'audit' && (
        <div>
          <div style={{ display:'flex', justifyContent:'flex-end', marginBottom:12 }}>
            <button className="sm success" onClick={() => exportCSV(allAudit.map(a => ({
              timestamp: fmtTs(a.ts), user: a.username, role: a.role, action: a.action, detail: a.detail
            })), 'audit-log.csv')}>
              <i className="ti ti-download" style={{ marginRight:5 }}/>Export CSV
            </button>
          </div>
          <ErrorBanner error={auditError} onRetry={auditRefetch}/>
          {auditLoading && <LoadingSpinner text="Loading audit log…"/>}
          {!auditLoading && (
            <div className="card">
              {allAudit.map(a => (
                <div key={a.id} className="audit-row">
                  <div className="audit-who">
                    <div style={{ fontWeight:600, fontSize:13.5 }}>{a.username}</div>
                    <span className={`badge ${a.role==='Admin'?'b-indigo':'b-slate'}`} style={{ fontSize:12, marginTop:2 }}>{a.role}</span>
                  </div>
                  <div className="audit-what">
                    <span style={{ fontWeight:500 }}>{a.action}</span>
                    {a.detail && <span style={{ color:'var(--slate-400)', marginLeft:6, fontSize:13 }}>{a.detail}</span>}
                  </div>
                  <div className="audit-when">{fmtTs(a.ts)}</div>
                </div>
              ))}
              {allAudit.length === 0 && !auditLoading && (
                <div style={{ padding:24, textAlign:'center', color:'var(--slate-400)', fontSize:13.5 }}>No audit entries.</div>
              )}
            </div>
          )}
        </div>
      )}

      {registerModal && (
        <RegisterCardModal
          cardNumber={registerModal.cardNumber}
          door={registerModal.door}
          persons={persons}
          onClose={() => setRegisterModal(null)}
          onSaved={() => { setRegisterModal(null); evRefetch(); }}
        />
      )}

      <DoorActionsModal
        door={doorAction}
        doors={doors}
        devices={deviceStatus}
        schedules={schedules}
        isAdmin={isAdmin}
        onClose={() => setDoorAction(null)}
        onDoorsChanged={setDoors}
      />
    </div>
  );
}
