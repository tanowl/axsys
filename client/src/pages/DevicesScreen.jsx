import React, { useState, useEffect } from 'react';
import { useTableTools, SortTh, TableCount } from '../components/TableTools.jsx';
import { fmtDateTime } from '../lib/siteTime.js';
import {
  schedules as schedApi,
  devices as devApi,
  doors as doorApi,
  settings as settingsApi,
} from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useAuth } from '../context/AuthContext.jsx';
import { Modal, LoadingSpinner, ErrorBanner, ConnectionStatus } from '../components/shared.jsx';
import { loadPending } from '../lib/boardSetupPending.js';
import DoorActionsModal from '../components/DoorActionsModal.jsx';
import { useBoardTypes } from '../lib/boardTypes.js';
import { summarizeDays } from '../lib/scheduleSummary.js';

/* ── DevicesScreen ─────────────────────────────────────────── */
// Read-only board comparison status for one controller (see lib/syncMonitor on the server).
function SyncBadge({ d, onOpen, onCheck }) {
  const bt = useBoardTypes();
  if (!bt.supports(d.type, 'check')) return <span style={{color:'var(--slate-300)'}}>—</span>;
  const auto = !!d.sync_apply;
  const autoTag = <div style={{marginTop:3}}><span className={`badge ${auto ? 'b-emerald' : 'b-slate'}`} title={auto ? 'AXSYS keeps this board matching automatically (checks every 30 minutes and when the board comes back online)' : 'Changes are only written to this board when you press Apply in Board check'}>Auto sync {auto ? 'on' : 'off'}</span></div>;
  if (!d.sync_checked_at) return <div><button className="ghost xs" onClick={onCheck} title="Compare this board with AXSYS now (read-only)">Not checked - check now</button>{autoTag}</div>;
  const when = fmtDateTime(d.sync_checked_at);
  if (!d.sync_ok) return <div><span className="badge b-amber" title={d.sync_error || ''}>couldn't compare</span><div style={{fontSize:11.5,color:'var(--slate-400)'}}>{when} <a href="#" onClick={e=>{e.preventDefault();onCheck();}} style={{color:'var(--indigo)'}}>again</a></div>{d.sync_error && <div style={{fontSize:11.5,color:'var(--slate-400)'}}>{d.sync_error}</div>}{autoTag}</div>;
  const n = (d.sync_missing||0) + (d.sync_extra||0) + (d.sync_mismatched||0);
  return (
    <div>
      <button className={`badge ${n ? 'b-amber' : 'b-emerald'}`} style={{cursor:'pointer',border:0}} onClick={onOpen} title="Show the differences (read-only)">
        {n ? `${n} to review` : 'in sync'}
      </button>
      <div style={{fontSize:11.5,color:'var(--slate-400)'}}>checked {when} <a href="#" onClick={e=>{e.preventDefault();onCheck();}} style={{color:'var(--indigo)'}}>again</a></div>
      {autoTag}
    </div>
  );
}

/* Stage 2: what AXSYS would change on a board, apply it, and switch automatic syncing on or off. */
function SyncApplyPanel({ deviceId, deviceName, initialAuto, onChanged, onBusy }) {
  const [plan, setPlan] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [auto, setAuto] = useState(!!initialAuto);
  const [log, setLog] = useState(null);
  const [pinsText, setPinsText] = useState('');
  const pins = () => pinsText.split(',').map(x => x.trim()).filter(Boolean);
  const load = async () => { setErr(''); try { setPlan(await devApi.syncPlan(deviceId, pins())); } catch (e) { setErr(e.message || 'Could not work out the changes'); } };
  useEffect(() => { load(); }, [deviceId]);
  const apply = async () => {
    if (!window.confirm(`Change the cards on "${deviceName}" to match AXSYS?\n\n${plan.deletes} to remove, ${plan.sets} to add or correct.\nHours-limited access is written only for doors whose schedule has been set up below.`)) return;
    setBusy(true); setResult(null); onBusy && onBusy(true);
    try { setResult(await devApi.syncApply(deviceId, pins())); await load(); onChanged && (await onChanged()); }
    catch (e) { setResult({ ok: false, error: e.message || 'Sync failed' }); }
    setBusy(false); onBusy && onBusy(false);
  };
  const toggleAuto = async () => {
    const next = !auto;
    if (next && !window.confirm(`Keep "${deviceName}" in step with AXSYS automatically?\n\nAXSYS will add, correct and remove cards on this board when it differs, including when the board comes back online. It stops and waits for you if more than 25 changes are needed at once.`)) return;
    try { await devApi.syncAuto(deviceId, next); setAuto(next); onChanged && onChanged(); } catch (e) { setErr(e.message || 'Could not change the setting'); }
  };
  return (
    <div style={{ borderTop:'1px solid var(--border)', marginTop:14, paddingTop:12 }}>
      <div style={{ fontWeight:700, fontSize:13, marginBottom:6 }}>Make the board match AXSYS</div>
      <div style={{ display:'flex', gap:8, alignItems:'center', marginBottom:8, fontSize:13 }}>
        <label htmlFor="sync-pins">Only these pins (optional):</label>
        <input id="sync-pins" value={pinsText} onChange={e => setPinsText(e.target.value)} placeholder="e.g. 913" style={{ maxWidth:200 }}/>
        <button className="ghost xs" onClick={load}>Update list</button>
      </div>
      {err && <div className="badge b-rose" style={{ marginBottom:8 }}>{err}</div>}
      {!plan && !err && <div style={{ fontSize:13, color:'var(--slate-400)' }}>Working out the changes…</div>}
      {plan && (
        <div style={{ fontSize:13 }}>
          {plan.changes.length === 0
            ? <div style={{ marginBottom:8 }}>Nothing to change.</div>
            : <>
                <div style={{ marginBottom:6 }}>{plan.deletes} to remove, {plan.sets} to add or correct.</div>
                <div style={{ maxHeight:140, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)', marginBottom:8 }}>
                  {plan.changes.map((c, i) => <div key={i} style={{ padding:'5px 10px', borderBottom:'1px solid var(--border)' }}>{c.action === 'delete' ? 'Remove' : 'Write'} pin {c.pin} (card {c.card}) — {c.reason}</div>)}
                </div>
              </>}
          {plan.skipped.length > 0 && (
            <details style={{ marginBottom:8 }}>
              <summary style={{ cursor:'pointer' }}>{plan.skipped.length} left alone</summary>
              <div style={{ maxHeight:120, overflow:'auto', marginTop:4 }}>
                {plan.skipped.map((c, i) => <div key={i} style={{ padding:'3px 10px', color:'var(--slate-500)' }}>pin {c.pin} (card {c.card}) — {c.reason}</div>)}
              </div>
            </details>
          )}
        </div>
      )}
      {busy && <div style={{ marginBottom:8 }}><LoadingSpinner text={`Writing the changes to "${deviceName}"… this can take a minute or two. The window can be closed once it's done.`}/></div>}
      {result && (
        <div style={{ marginBottom:8, fontSize:13 }}>
          <span className={`badge ${result.ok ? 'b-emerald' : 'b-rose'}`}>{result.ok ? 'done' : 'stopped'}</span>{' '}
          {result.applied || 0} written{result.failed ? `, ${result.failed} failed` : ''}{result.remaining != null ? `, ${result.remaining} still to do` : ''}{result.error ? ` — ${result.error}` : ''}
        </div>
      )}
      <div style={{ display:'flex', gap:8, flexWrap:'wrap', alignItems:'center' }}>
        <button className="primary" disabled={busy || !plan || !plan.changes.length} onClick={apply}>{busy ? 'Applying…' : 'Apply changes now'}</button>
        <button className="ghost" onClick={toggleAuto}>{auto ? 'Automatic sync: ON (turn off)' : 'Turn on automatic sync'}</button>
        <button className="ghost" onClick={async () => { if (log) { setLog(null); return; } try { setLog(await devApi.syncLog(deviceId)); } catch (e) { setErr(e.message); } }}>{log ? 'Hide log' : 'Show log'}</button>
      </div>
      {log && (
        <div style={{ maxHeight:160, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)', marginTop:8, fontSize:12.5 }}>
          {log.length === 0 && <div style={{ padding:'6px 10px' }}>No changes have been made yet.</div>}
          {log.map((l, i) => <div key={i} style={{ padding:'4px 10px', borderBottom:'1px solid var(--border)' }}>{fmtDateTime(l.at)} · {l.action} pin {l.pin} · {l.ok ? 'ok' : 'FAILED'} · {l.detail}</div>)}
        </div>
      )}
    </div>
  );
}

export function DevicesScreen() {
  const { currentUser } = useAuth();
  const isAdmin = currentUser?.role === 'Admin';
  const { data: devices=[], loading, error, refetch } = useApi(() => devApi.list(), []);
  const { data: doorsRaw=[],         refetch: refetchDoors } = useApi(() => doorApi.list(), []);
  const { data: schedules = [] } = useApi(() => schedApi.list(), []);
  const devTT = useTableTools(devices, { name: { get: d => d.name }, ip: { get: d => d.ip }, type: { get: d => d.type }, doors: { get: d => d.door_count, num: true }, status: { get: d => d.status } }, 'name');
  const { data: settingsData } = useApi(() => settingsApi.all(), []);
  const doors = doorsRaw || [];
  const { data: hoursRows = [] } = useApi(() => (isAdmin ? devApi.syncMap() : Promise.resolve([])), []);
  const hoursByDoor = {};
  for (const h of (hoursRows || [])) (hoursByDoor[h.door_id] = hoursByDoor[h.door_id] || []).push(h);
  const formats = settingsData?.formats || [];
  const activeFmtId = Number(settingsData?.parameters?.wiegand_format_id) || formats.find(f => f.is_default)?.id || null;
  const activeFmtName = formats.find(x => Number(x.id) === Number(activeFmtId))?.name || 'System default';
  const globalDup = settingsData?.parameters?.duplicate_card_policy || 'reject';
  const [devModal, setDevModal] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [save, { loading: saving }] = useMutation();
  const [del, { loading: deleting }] = useMutation();
  const bt = useBoardTypes();
  const blank = { name:'', ip:'', type:'C3-400', door_count:4, status:'offline', serial_number:'', password:'', clear_password:false, anti_passback:false, interlock:false, wiegand_format_id:null, wiegand_params:{} };
  const [f, setF] = useState(blank);
  const [clearOnAdd, setClearOnAdd] = useState(false); // wipe the board's card data when adding
  const [devSaveError, setDevSaveError] = useState('');
  const [clearBoard, { loading: clearing }] = useMutation();
  const [replaceBoard, { loading: replacing }] = useMutation();
  const [replaceReport, setReplaceReport] = useState(null); // per-step report from POST /replace
  const [setupPending] = useState(loadPending);               // a board left unfinished on Board setup
  const [notice, setNotice] = useState('');                  // success message shown above the device list
  const [delAsk, setDelAsk] = useState(null);                // delete preview for the device being deleted
  const [delId, setDelId] = useState(null);
  const [delTyped, setDelTyped] = useState('');
  const [replaceAsk, setReplaceAsk] = useState(null);       // device the Replace board dialog is open for
  const [replaceWipe, setReplaceWipe] = useState(true);     // wipe the board first (recommended) or add on top
  const [replaceProgress, setReplaceProgress] = useState(null); // { stage, done?, total? } while a Replace board job runs
  const [checkBoard, { loading: checking }] = useMutation();
  const [checkReport, setCheckReport] = useState(null);     // read-only board-vs-AXSYS comparison
  const [checkBusy, setCheckBusy] = useState(false);         // changes are being written from the check window

  // Keep controller status + door badges fresh while the screen is open.
  useEffect(() => {
    const t = setInterval(() => { refetch({ quiet: true }); refetchDoors({ quiet: true }); }, 10000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Door management ──
  const [doorAction, setDoorAction] = useState(null);          // selected door → Door Actions modal
  const [doorModal, setDoorModal] = useState(null);            // null | {} (add)
  const [doorSaveError, setDoorSaveError] = useState('');
  const [dF, setDF] = useState({ name:'', device_id:'', door_number:1, authorize_door_id:'' });
  const [saveDoor, { loading: savingDoor }] = useMutation();
  // Doors hang off physical door ports, so only controllers with door ports apply.
  const controllers = bt.withFeature(devices, 'doorPorts');
  const controllerOptions = () => bt.withFeature(devices, 'doorPorts', dF.device_id);
  const doorDevice = devices.find(d => Number(d.id) === Number(dF.device_id));
  const openAddDoor = () => {
    setDF({ name:'', device_id: controllers[0]?.id || '', door_number:1, authorize_door_id:'' });
    setDoorModal({});
  };
  const handleSaveDoor = async () => {
    setDoorSaveError('');
    try {
      await saveDoor(async () => {
        await doorApi.create({
          name:dF.name, device_id:dF.device_id, door_number:dF.door_number,
          authorize_door_id: dF.authorize_door_id === '' ? null : Number(dF.authorize_door_id),
        });
      });
      setDoorModal(null); refetchDoors();
    } catch (err) {
      setDoorSaveError(err.message || 'Save failed');
    }
  };

  // Which format a device actually uses — its own, or the system default.
  const effectiveFormat = d => {
    if (!d.wiegand_format_id) return { name: activeFmtName, systemDefault: true };
    const fmt = formats.find(x => Number(x.id) === Number(d.wiegand_format_id));
    return fmt ? { name: fmt.name, systemDefault: false } : { name: `Format #${d.wiegand_format_id}`, systemDefault: false };
  };

  const handleSave = async () => {
    setDevSaveError('');
    try {
      await save(async () => {
        // Empty overrides inherit the system default — drop them before saving.
        const params = {};
        if (f.wiegand_params?.duplicate_card_policy) params.duplicate_card_policy = f.wiegand_params.duplicate_card_policy;
        const payload = { ...f, wiegand_format_id: f.wiegand_format_id || null, wiegand_params: params };
        if (f.password === '' && f.clear_password !== true) delete payload.password; // blank = keep stored value
        delete payload.sync_apply;   // saved through its own call below
        if (f.id) {
          await devApi.update(f.id, payload);
          const was = !!(devices.find(x => x.id === f.id) || {}).sync_apply;
          if (!!f.sync_apply !== was) await devApi.syncAuto(f.id, !!f.sync_apply);
        } else await devApi.create({ ...payload, clear: clearOnAdd });
      });
      setDevModal(false); refetch();
    } catch (err) {
      setDevSaveError(err.message || 'Save failed');
    }
  };
  // Delete device: opens a dialog listing what AXSYS will lose; the exact name must be typed.
  const handleDel = async id => {
    setDeleteError(''); setNotice('');
    try {
      setDelAsk(await devApi.deletePreview(id));
      setDelId(id); setDelTyped('');
    } catch (err) {
      setDeleteError(err.message || 'Could not prepare the delete');
    }
  };
  const runDel = async () => {
    try {
      await del(() => devApi.delete(delId, delTyped));
      setNotice(`Deleted "${delAsk.name}" from AXSYS. The board at ${delAsk.ip} was not changed and still holds its cards.`);
      setDelAsk(null);
      refetch(); refetchDoors();
    } catch (err) {
      setDelAsk(null);
      setDeleteError(err.message || 'Delete failed');
    }
  };
  // Clear a board's card data (except event records) — for a controller that
  // is already configured.
  const handleClear = async d => {
    if (!window.confirm(`Erase every card and door rule stored on the board at ${d.ip} ("${d.name}")?\n\nThe board will then let no cards in until cards are loaded again (Replace board, or Check board → apply). Event records and everything in AXSYS are kept. This cannot be undone.`)) return;
    setDeleteError(''); setNotice('');
    try {
      const r = await clearBoard(() => devApi.clear(d.id));
      setNotice(`Erased the board at ${d.ip} ("${d.name}"): ${r.cleared ?? 0} card(s) and ${r.rulesCleared ?? 0} door rule(s) removed. It now holds no cards.`);
      refetch();
    } catch (err) {
      setDeleteError(err.message || 'Clear failed');
    }
  };

  // "Check board": read the board's cards and door rules and compare with AXSYS. Read-only.
  const handleCheck = async d => {
    setDeleteError('');
    try {
      const rep = await checkBoard(() => devApi.check(d.id));
      setCheckReport({ ...rep, deviceId: d.id, deviceName: d.name, auto: !!d.sync_apply });
    } catch (err) {
      setDeleteError(err.message || 'Board check failed');
    }
  };
  // After changes are applied from the check window: re-read the board so the comparison at the top
  // shows the board as it is now, not as it was when the window opened.
  const recheck = async () => {
    refetch();
    const cur = checkReport;
    if (!cur) return;
    try {
      const rep = await devApi.check(cur.deviceId);
      setCheckReport(c => (c && c.deviceId === cur.deviceId ? { ...c, ...rep } : c));
    } catch (_) { /* the panel's own result already says what happened */ }
  };

  // "Replace Board": re-provision this controller from the AXSYS DB
  // (door options, timezones, all users) so a replacement board ends up
  // configured exactly like the one it replaces. Optional clear-first.
  // Opens the Replace board dialog; runReplace does the work once the operator picks how.
  const handleReplace = d => { setReplaceAsk(d); setReplaceWipe(true); };
  // Board setup hands over here once a board is connected: open the dialog for that device.
  useEffect(() => {
    let id = null;
    try { id = sessionStorage.getItem('axsys_replace_board'); } catch (_) {}
    const d = id && devices.find(x => Number(x.id) === Number(id));
    if (!d) return;
    sessionStorage.removeItem('axsys_replace_board');
    handleReplace(d);
  }, [devices]); // eslint-disable-line react-hooks/exhaustive-deps
  // The server runs it as a background job (a wipe-and-load can take minutes); poll it for progress.
  const runReplace = async () => {
    const d = replaceAsk;
    setDeleteError('');
    setReplaceProgress({ stage: 'starting' });
    try {
      const { job } = await replaceBoard(() => devApi.replace(d.id, { clear: replaceWipe }));
      let misses = 0;
      for (;;) {
        await new Promise(r => setTimeout(r, 1500));
        let st;
        try { st = await devApi.replaceJob(job); misses = 0; }
        catch (err) { if (++misses >= 5) throw err; continue; }   // ride out a brief network blip
        if (st.state === 'running') { setReplaceProgress(st.progress || { stage: 'starting' }); continue; }
        if (st.state === 'failed') throw new Error(st.error || 'Replace failed');
        setReplaceReport(st.report);
        break;
      }
    } catch (err) {
      setDeleteError(err.message || 'Replace failed');
    } finally {
      setReplaceProgress(null);
      setReplaceAsk(null);
    }
  };
  const replaceStageText = (p, ip) => {
    switch (p && p.stage) {
      case 'wipe':      return `Wiping the board at ${ip}: deleting its cards and door rules…`;
      case 'doors':     return 'Writing door settings…';
      case 'schedules': return 'Writing schedules…';
      case 'cards':     return `Loading cards: ${p.done} of ${p.total}`;
      case 'verify':    return 'Reading the cards back to check them…';
      default:          return `Starting on the board at ${ip}…`;
    }
  };
  const openAdd = () => {
    // Set to current default: new devices inherit the system's active format
    // and duplicate-card policy.
    setF({ ...blank, wiegand_format_id: activeFmtId, wiegand_params: { duplicate_card_policy: globalDup } });
    setClearOnAdd(false);
    setDevSaveError('');
    setDevModal(true);
  };
  const openEdit = d => {
    // The API never returns the stored password to humans — the field starts
    // blank and 'Save' keeps the stored value unless the user types a new one
    // or ticks 'clear'.
    setF({ ...d, password:'', clear_password:false });
    setDevSaveError('');
    setDevModal(true);
  };

  if (loading) return <LoadingSpinner text="Loading devices…"/>;
  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-cpu"/>Devices & Doors:</span>
        <div className="section-actions">
          <button className="primary" onClick={openAdd}>+ Add Device</button>
          <ConnectionStatus/>
        </div>
      </div>
      <ErrorBanner error={error} onRetry={refetch}/>
      {deleteError && <div className="error-banner" style={{marginBottom:16}}><i className="ti ti-alert-circle"/>{deleteError}<button className="xs ghost" style={{marginLeft:'auto'}} onClick={()=>setDeleteError('')}>×</button></div>}
      {isAdmin && setupPending && <div className="error-banner" style={{marginBottom:16}}><i className="ti ti-alert-triangle"/><span><b>Board setup isn't finished.</b> Board {setupPending.serial} at {setupPending.ip} still needs to be saved as a device.</span><button className="sm" style={{marginLeft:'auto'}} onClick={()=>{window.location.hash='#/boardsetup';}}>Finish it</button></div>}
      {notice && <div className="success-banner" style={{marginBottom:16}}><i className="ti ti-circle-check"/>{notice}<button className="xs ghost" style={{marginLeft:'auto'}} onClick={()=>setNotice('')}>×</button></div>}
      <div className="card" style={{marginBottom:20}}>
        <TableCount t={devTT} noun="devices"/>
        <table><thead><tr><SortTh t={devTT} k="name" label="Device"/><SortTh t={devTT} k="ip" label="IP / Connection"/><SortTh t={devTT} k="type" label="Type"/><SortTh t={devTT} k="doors" label="Doors"/><th>Wiegand</th><th>Board Pwd</th><SortTh t={devTT} k="status" label="Status"/><th>Board sync</th><th style={{width:90}}></th></tr></thead>
          <tbody>{devTT.rows.map(d=>{
            const fmt = effectiveFormat(d);
            return (
            <tr key={d.id}>
              <td style={{fontWeight:500}}>{d.name}</td>
              <td><span style={{fontFamily:'DM Mono',fontSize:13,color:'var(--indigo)'}}>{d.ip}</span></td>
              <td><span className="badge b-indigo">{d.type}</span>
                {d.firmware && <div style={{fontSize:11.5,color:'var(--slate-400)',fontFamily:'DM Mono',marginTop:3}} title={d.firmware_read_at ? `Firmware read from the board; this version first seen ${fmtDateTime(d.firmware_read_at)}` : 'Firmware read from the board'}>{d.firmware}</div>}</td>
              <td>{d.door_count}</td>
              <td><span style={{fontSize:13}}>{fmt.name}{fmt.systemDefault && <span className="badge b-slate" style={{marginLeft:6,fontSize:12}}>default</span>}</span></td>
              <td>{d.has_password ? <span className="badge b-amber" title="Per-device board password set"><i className="ti ti-lock" style={{marginRight:4}}/>pwd</span> : <span className="badge b-slate" title="Uses the site-wide ZK_PASSWORD (or none)">default pwd</span>}</td>
              <td><div style={{display:'flex',alignItems:'center',gap:6}}><div className={`pulse-dot ${d.status}`}/>{d.status}</div>
                {d.status_since && <div style={{fontSize:11.5,color:'var(--slate-400)'}}>since {fmtDateTime(d.status_since)}</div>}</td>
              <td><SyncBadge d={d} onOpen={()=>handleCheck(d)} onCheck={async()=>{ try { await devApi.syncCheck(d.id); refetch(); } catch (e) { setDeleteError(e.message || 'Check failed'); } }}/></td>
              <td><div style={{display:'flex',gap:4}}>
                <button className="ghost xs" onClick={()=>openEdit(d)}><i className="ti ti-edit"/></button>
                {bt.supports(d.type,'wipe') && <button className="ghost xs" title="Clear board data" onClick={()=>handleClear(d)} disabled={clearing}><i className="ti ti-eraser"/></button>}
                {bt.supports(d.type,'check') && <button className="ghost xs" title="Check board — compare its cards with AXSYS (read-only)" onClick={()=>handleCheck(d)} disabled={checking}><i className="ti ti-checklist"/></button>}
                {bt.supports(d.type,'replace') && <button className="ghost xs" title="Replace board — re-provision from AXSYS" onClick={()=>handleReplace(d)} disabled={replacing || !!replaceProgress}><i className="ti ti-refresh"/></button>}
                <button className="ghost xs" style={{color:'var(--rose)'}} onClick={()=>handleDel(d.id)} disabled={deleting}><i className="ti ti-trash"/></button>
              </div></td>
            </tr>
          );})}</tbody>
        </table>
      </div>
      <div style={{marginBottom:12,fontWeight:600,fontSize:14,color:'var(--slate-700)',display:'flex',alignItems:'center',gap:8}}>
        <i className="ti ti-door" style={{color:'var(--indigo)',fontSize:14}}/>Doors
        <span style={{fontWeight:400,fontSize:13,color:'var(--slate-400)'}}>— click a door for actions (open, timed, intraday, edit)</span>
        <button className="sm" style={{marginLeft:'auto'}} onClick={openAddDoor}><i className="ti ti-plus" style={{marginRight:4}}/>Add Door</button>
      </div>
      <div className="card">
        <table>
          <thead><tr><th>Door</th><th style={{width:70}}>#</th><th>Hours</th><th>Status</th></tr></thead>
          <tbody>
            {doors.length === 0 && <tr><td colSpan={4} style={{textAlign:'center',padding:24,color:'var(--slate-400)'}}>No doors configured - add one to map a controller relay to a name.</td></tr>}
            {[...doors].sort((a, b) => String(a.device_name || '').localeCompare(String(b.device_name || '')) || (a.door_number - b.door_number)).flatMap((d, i, arr) => {
              const dev = devices.find(x => Number(x.id) === Number(d.device_id));
              const online = dev?.status === 'online';
              const intra = d.keep_open_tz ? schedules.find(s => Number(s.id) === Number(d.keep_open_tz)) : null;
              const hrs = hoursByDoor[d.id] || [];
              const out = [];
              if (i === 0 || arr[i - 1].device_id !== d.device_id) {
                out.push(
                  <tr key={`h${d.device_id}`} style={{background:'var(--surface2)'}}>
                    <td colSpan={4} style={{fontWeight:700,fontSize:13}}>
                      <span className={`pulse-dot ${online ? 'online' : 'offline'}`}/>{' '}{d.device_name || 'Unknown controller'}
                      {dev?.ip && <span style={{fontWeight:400,color:'var(--slate-400)',marginLeft:8}}>{dev.ip}</span>}
                    </td>
                  </tr>);
              }
              out.push(
                <tr key={d.id} style={{cursor:'pointer'}} onClick={() => setDoorAction(d)} title={`${d.name} - open / extended open / edit`}>
                  <td style={{fontWeight:600,paddingLeft:24}}>{d.name}</td>
                  <td>{d.door_number}</td>
                  <td>
                    {hrs.length === 0 ? '24/7' : hrs.map(h => {
                      const days = typeof h.days === 'string' ? JSON.parse(h.days) : h.days;
                      return <div key={h.schedule_id} style={{fontSize:12.5}}>{h.schedule_name}: {summarizeDays(days)}{h.board_tz_id == null && <span className="badge b-amber" style={{marginLeft:6}} title="The board's copy of these hours hasn't been confirmed yet, so hours-limited cards on this door are left alone by board sync">not confirmed on the board</span>}</div>;
                    })}
                  </td>
                  <td>
                    {!!d.keep_open && !intra && <span className="badge b-orange">OPEN</span>}
                    {intra && <span className="badge b-orange" title={`Intraday: ${intra.name}`}>INTRA - {intra.name}</span>}
                    {!d.keep_open && !intra && <span style={{color:'var(--slate-400)',fontSize:12.5}}>{online ? 'Secure' : 'Offline'}</span>}
                  </td>
                </tr>);
              return out;
            })}
          </tbody>
        </table>
      </div>
      {devModal&&<Modal title={f.id?'Edit Device':'Add Device'} onClose={()=>setDevModal(false)} wide>
        <div className="field"><label htmlFor="device-name">Device Name</label><input id="device-name" name="name" value={f.name} onChange={e=>setF({...f,name:e.target.value})}/></div>
        <div className="grid2">
          <div className="field"><label htmlFor="device-ip">IP / Connection</label><input id="device-ip" name="ip" value={f.ip} onChange={e=>setF({...f,ip:e.target.value})} placeholder="192.168.x.x or mqtt://..."/>
            {bt.supports(f.type,'replace') && <div style={{fontSize:12,color:'var(--slate-400)',marginTop:4}}>Where AXSYS looks for the board. This doesn't change the board: use System → Board setup for that.</div>}</div>
          <div className="field"><label htmlFor="device-type">Type</label><select id="device-type" name="type" value={f.type} onChange={e=>{const t=e.target.value;setF({...f,type:t,...(f.id?{}:{door_count:bt.info(t)?.doors||f.door_count})});}}>{bt.offered(f.type).map(t=><option key={t.type} value={t.type}>{t.type}</option>)}</select></div>
        </div>
        <div className="grid2">
          <div className="field"><label htmlFor="device-door-count">Door Count</label><select id="device-door-count" name="door_count" value={f.door_count} onChange={e=>setF({...f,door_count:parseInt(e.target.value)})}>{[1,2,4].map(n=><option key={n} value={n}>{n}</option>)}</select></div>
          {!bt.supports(f.type,'replace') && <div className="field"><label htmlFor="device-status">Status</label><select id="device-status" name="status" value={f.status} onChange={e=>setF({...f,status:e.target.value})}><option value="online">Online</option><option value="offline">Offline</option></select></div>}
        </div>
        <div style={{fontWeight:700,fontSize:13.5,textTransform:'uppercase',letterSpacing:.5,color:'var(--slate-800)',margin:'16px 0 8px'}}>Wiegand</div>
        <div className="grid2">
          <div className="field"><label htmlFor="device-wiegand">Format</label>
            <select id="device-wiegand" name="wiegand_format_id" value={f.wiegand_format_id ?? ''} onChange={e=>setF({...f,wiegand_format_id:e.target.value===''?null:Number(e.target.value)})}>
              <option value="">System default ({activeFmtName})</option>
              {formats.map(fmt=><option key={fmt.id} value={fmt.id}>{fmt.name}</option>)}
            </select>
          </div>
          <div className="field"><label htmlFor="device-dup">Duplicate Card Policy</label>
            <select id="device-dup" name="duplicate_card_policy" value={f.wiegand_params?.duplicate_card_policy ?? ''} onChange={e=>setF({...f,wiegand_params:{...(f.wiegand_params||{}),duplicate_card_policy:e.target.value||null}})}>
              <option value="">System default ({globalDup})</option>
              <option value="reject">Reject</option>
              <option value="allow">Allow</option>
            </select>
          </div>
        </div>
        <div style={{fontSize:12,color:'var(--slate-400)',marginTop:6}}>Blank values inherit the System defaults. Per-device settings apply when cards are pushed to this controller.</div>
        {bt.supports(f.type,'serial') && <>
          <div className="grid2">
            <div className="field"><label htmlFor="device-serial">Serial number</label>
              <input id="device-serial" name="serial_number" value={f.serial_number||''} onChange={e=>setF({...f,serial_number:e.target.value})} placeholder="e.g. DGD0000000000000001 (on the board sticker)"/>
            </div>
            <div className="field"><label>Firmware</label>
              <div style={{fontFamily:'DM Mono',fontSize:13,padding:'7px 0'}} title={f.firmware_read_at ? `Read from the board; this version first seen ${fmtDateTime(f.firmware_read_at)}` : 'Read from the board by the adapter shortly after it connects'}>
                {f.firmware || <span style={{color:'var(--slate-400)',fontFamily:'inherit'}}>{f.id ? 'Not read yet' : 'Read once the board is added'}</span>}
                {f.firmware && f.firmware_read_at && <span style={{color:'var(--slate-400)',fontFamily:'inherit',fontSize:12,marginLeft:8}}>since {fmtDateTime(f.firmware_read_at)}</span>}
              </div>
            </div>
          </div>
          <div style={{fontSize:12,color:'var(--slate-400)',margin:'-2px 0 6px'}}>Serial: needed for live card events and the stored-log import; a new or changed board is picked up within about a minute. Firmware is read from the board and shown within about 5 minutes of it connecting.</div>
        </>}
        {bt.supports(f.type,'password') && <>
          <div style={{fontWeight:700,fontSize:13.5,textTransform:'uppercase',letterSpacing:.5,color:'var(--slate-800)',margin:'16px 0 8px'}}>Board Password (ZKTeco)</div>
          <div className="field"><label htmlFor="device-password">Communication password</label>
            <input id="device-password" name="password" type="password" autoComplete="new-password" value={f.password} onChange={e=>setF({...f,password:e.target.value})} placeholder="Blank = inherit site-wide default"/>
            <div style={{fontSize:12,color:'var(--slate-400)',marginTop:4}}>Must match the controller's device/comm password (set via ZKBio or the device menu). Leave blank to use the ZK_PASSWORD default; on a board already using a per-device password, blank keeps it.</div>
          </div>
          {f.id && f.has_password && <label className="check-label" style={{marginTop:6}}>
            <input type="checkbox" checked={!!f.clear_password} onChange={e=>setF({...f,clear_password:e.target.checked})}/>
            <span style={{fontWeight:600,fontSize:13.5}}>Clear per-device password (use site-wide default)</span>
          </label>}
          <div style={{fontSize:12,color:'var(--slate-400)',marginTop:12,marginBottom:6}}>Board-level access control (applies to every door on this controller):</div>
          <label className="check-label" style={{marginTop:4}}>
            <input type="checkbox" checked={!!f.anti_passback} onChange={e=>setF({...f,anti_passback:e.target.checked})}/>
            <span style={{fontWeight:600,fontSize:13.5}}>Anti-passback</span>
          </label>
          <label className="check-label" style={{marginTop:4}}>
            <input type="checkbox" checked={!!f.interlock} onChange={e=>setF({...f,interlock:e.target.checked})}/>
            <span style={{fontWeight:600,fontSize:13.5}}>Interlock (two doors cannot be open together)</span>
          </label>
          {f.id && <>
            <div style={{fontSize:12,color:'var(--slate-400)',marginTop:12,marginBottom:6}}>Cards on the board:</div>
            <label className="check-label" style={{marginTop:4, alignItems:'flex-start'}}>
              <input type="checkbox" checked={!!f.sync_apply} onChange={e=>setF({...f,sync_apply:e.target.checked})} style={{marginTop:3}}/>
              <span>
                <span style={{fontWeight:600,fontSize:13.5}}>Automatic sync: keep the board's cards in step with AXSYS</span>
                <span style={{display:'block',fontSize:12,color:'var(--slate-400)',marginTop:2}}>
                  AXSYS adds, corrects and removes cards on this board whenever it differs, including when the board comes back online.
                  It stops and waits for you if more than 25 changes are needed at once.
                </span>
              </span>
            </label>
          </>}
        </>}
        {devSaveError && <div className="error-banner" style={{marginTop:10}}><i className="ti ti-alert-circle"/>{devSaveError}</div>}
        {!f.id && bt.supports(f.type,'wipe') && <label className="check-label" style={{marginTop:14}}>
          <input type="checkbox" checked={clearOnAdd} onChange={e=>setClearOnAdd(e.target.checked)}/>
          <span style={{fontWeight:600,fontSize:13.5}}>Clear data in the device when adding</span>
        </label>}
        {!f.id && bt.supports(f.type,'wipe') && <div style={{fontSize:12,color:'var(--rose)',marginTop:4}}>Deletes all cards and access rules stored on the board (except the event record). The controller must already be online, otherwise the device will not be added.</div>}
        <div className="modal-actions">
          <button onClick={()=>setDevModal(false)}>Cancel</button>
          <button className="primary" onClick={handleSave} disabled={saving||!f.name||!f.ip}>{saving?'Saving…':'Save Device'}</button>
        </div>
      </Modal>}
      {doorModal!==null&&<Modal title="Add Door" onClose={()=>setDoorModal(null)}>
        <div className="field"><label htmlFor="door-name">Door Name</label><input id="door-name" name="name" value={dF.name} onChange={e=>setDF({...dF,name:e.target.value})} placeholder="e.g. Main Entry"/></div>
        <div className="grid2">
          <div className="field"><label htmlFor="door-device">Controller</label>
            <select id="door-device" name="device_id" value={dF.device_id} onChange={e=>setDF({...dF,device_id:Number(e.target.value),door_number:1})}>
              {controllerOptions().map(d=>(
                <option key={d.id} value={d.id}>{d.name} ({d.type})</option>
              ))}
            </select>
          </div>
          <div className="field"><label htmlFor="door-number">Door #</label>
            <select id="door-number" name="door_number" value={dF.door_number} onChange={e=>setDF({...dF,door_number:Number(e.target.value)})}>
              {Array.from({length:doorDevice?.door_count||4},(_,i)=>i+1).map(n=>(
                <option key={n} value={n}>Door {n}</option>
              ))}
            </select>
          </div>
        </div>
        {isAdmin && (
          <details className="advanced" style={{marginTop:10}}>
            <summary>Advanced — door id</summary>
            <div style={{paddingTop:8}}>
              <div className="field" style={{margin:0}}><label htmlFor="door-auth">Authorize Door Id</label>
                <input id="door-auth" name="authorize_door_id" value={dF.authorize_door_id} onChange={e=>setDF({...dF,authorize_door_id:e.target.value})} placeholder="e.g. 12 (leave blank to auto-use Door #)" inputMode="numeric"/>
                <div style={{fontSize:12,color:'var(--slate-400)',marginTop:4}}>The site-wide door id used for per-door access rules on the board. Leave blank to fall back to Door #.</div>
              </div>
            </div>
          </details>
        )}
        <div style={{fontSize:12,color:'var(--slate-400)',marginTop:6}}>Each door maps to a physical door port on a ZKTeco C3 controller.</div>
        {doorSaveError && <div className="error-banner" style={{marginTop:10}}><i className="ti ti-alert-circle"/>{doorSaveError}</div>}
        <div className="modal-actions">
          <button onClick={()=>setDoorModal(null)}>Cancel</button>
          <button className="primary" onClick={handleSaveDoor} disabled={savingDoor||!dF.name||!dF.device_id}>{savingDoor?'Saving…':'Save Door'}</button>
        </div>
      </Modal>}

      <DoorActionsModal
        door={doorAction}
        doors={doors}
        devices={devices}
        schedules={schedules}
        isAdmin={isAdmin}
        onClose={() => setDoorAction(null)}
        onDoorsChanged={() => refetchDoors()}
      />

      {checkReport !== null && (
        <Modal title={`Board check — ${checkReport.device}`} onClose={() => { if (!checkBusy) setCheckReport(null); }} noBackdropClose={checkBusy} wide>
          <div style={{ padding:'16px 20px' }}>
            <div style={{ fontSize:13, color:'var(--slate-500)', marginBottom:14 }}>
              {checkReport.ip} · {checkReport.boardCards} cards on the board · {checkReport.axsysCards} in AXSYS ·{' '}
              {checkReport.inSync && checkReport.readComplete ? <span className="badge b-emerald">in sync</span> : <span className="badge b-rose">differences found</span>}
              {!checkReport.readComplete && <span> · the board's list was cut short, so treat this as partial</span>}
            </div>
            {[['Missing from the board', checkReport.missing, x => `card ${x.card} (pin ${x.pin})`],
              ['On the board but not in AXSYS', checkReport.extra, x => `card ${x.card} (pin ${x.pin})`],
              ['Different', checkReport.mismatched, x => `card ${x.card} (pin ${x.pin}): ${x.problems.join('; ')}`]].map(([title, list, fmt]) => list.length > 0 && (
              <div key={title} style={{ marginBottom:12 }}>
                <div style={{ fontWeight:700, fontSize:13, marginBottom:4 }}>{title} ({list.length})</div>
                <div style={{ maxHeight:160, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)' }}>
                  {list.map((x, i) => <div key={i} style={{ padding:'6px 10px', borderBottom:'1px solid var(--border)', fontSize:13 }}>{fmt(x)}</div>)}
                </div>
              </div>
            ))}
            {isAdmin && checkReport.deviceId && <SyncApplyPanel deviceId={checkReport.deviceId} deviceName={checkReport.deviceName} initialAuto={checkReport.auto} onChanged={recheck} onBusy={setCheckBusy}/>}
            <div style={{ display:'flex', gap:8, marginTop:16, justifyContent:'flex-end' }}>
              <button className="primary" disabled={checkBusy} title={checkBusy ? 'Wait for the changes to finish' : ''} onClick={() => setCheckReport(null)}>Done</button>
            </div>
          </div>
        </Modal>
      )}
      {delAsk !== null && (
        <Modal title={`Delete device — ${delAsk.name}`} onClose={() => { if (!deleting) setDelAsk(null); }} noBackdropClose>
          <div style={{ padding:'16px 20px', fontSize:13.5 }}>
            <p style={{ marginTop:0 }}>
              This removes <b>{delAsk.name}</b> from AXSYS for good. Its records in AXSYS are deleted too:
            </p>
            <ul style={{ margin:'0 0 10px', paddingLeft:20, lineHeight:1.6 }}>
              <li>{delAsk.doors} door(s) and {delAsk.readers} reader(s)</li>
              <li>{delAsk.groupLinks} access group link(s) to those doors: groups lose these doors</li>
              <li>{delAsk.accessRules} individual access rule(s) for those doors</li>
            </ul>
            <p>
              {delAsk.events} event record(s) are kept, but no longer linked to the doors.
              There is no undo: adding the device again gives empty doors, and the access set-up has to be rebuilt by hand.
            </p>
            <p>
              The board at <b>{delAsk.ip}</b> is <b>not</b> changed. It keeps its cards and goes on opening doors on its own,
              but AXSYS stops managing it. To replace a faulty board, use <b>Replace board</b> instead; to wipe a board, use <b>Erase board</b>.
            </p>
            <div className="field" style={{ marginTop:12 }}>
              <label htmlFor="del-confirm">Type the device name <b>{delAsk.name}</b> to confirm</label>
              <input id="del-confirm" autoComplete="off" value={delTyped} onChange={e => setDelTyped(e.target.value)} placeholder={delAsk.name}/>
            </div>
            <div className="modal-actions">
              <button className="ghost" onClick={() => setDelAsk(null)} disabled={deleting}>Cancel</button>
              <button className="danger" disabled={deleting || delTyped !== delAsk.name} onClick={runDel}>{deleting ? 'Deleting…' : 'Delete device and its AXSYS records'}</button>
            </div>
          </div>
        </Modal>
      )}
      {replaceAsk !== null && (
        <Modal title={`Replace board — ${replaceAsk.name}`} onClose={() => { if (!replaceProgress) setReplaceAsk(null); }} noBackdropClose>
          <div style={{ padding:'16px 20px' }}>
            {!replaceProgress ? <>
              <p style={{ fontSize:13.5, marginTop:0 }}>
                Loads <b>{replaceAsk.name}</b>'s door settings, schedules and cards from AXSYS onto the
                board at <b>{replaceAsk.ip}</b>.
              </p>
              <div style={{ fontSize:13, fontWeight:600, margin:'14px 0 8px' }}>What should happen to the cards already on the board?</div>
              {[
                [true, 'Wipe the board first (recommended)',
                  'Deletes every card and door rule stored on the board, then loads AXSYS’s. The board ends up matching AXSYS exactly.'],
                [false, 'Keep them, and add AXSYS’s cards',
                  'Cards already on the board stay. AXSYS’s cards are added, or updated where the same card is already there. Cards AXSYS doesn’t know about may still open doors.'],
              ].map(([wipe, label, help]) => (
                <label key={label} className="check-label" style={{ alignItems:'flex-start', marginBottom:8, padding:'10px 12px', borderRadius:6,
                  border:'1px solid ' + (replaceWipe === wipe ? 'var(--indigo)' : 'var(--border)'), background: replaceWipe === wipe ? 'var(--surface)' : '' }}>
                  <input type="radio" name="replace_mode" checked={replaceWipe === wipe} onChange={() => setReplaceWipe(wipe)} style={{ width:'auto', marginTop:3 }}/>
                  <span>
                    <span style={{ fontWeight:600 }}>{label}</span>
                    <span style={{ display:'block', fontSize:12.5, color:'var(--slate-500)', marginTop:2 }}>{help}</span>
                  </span>
                </label>
              ))}
              <div style={{ fontSize:12.5, color:'var(--slate-500)', marginTop:10 }}>
                Either way, the board's door settings and schedules are replaced with AXSYS's.
              </div>
              <div className="modal-actions">
                <button className="ghost" onClick={() => setReplaceAsk(null)}>Cancel</button>
                <button className="primary" onClick={runReplace}>{replaceWipe ? 'Wipe and load' : 'Add cards'}</button>
              </div>
            </> : (
              <div style={{ padding:'12px 0' }}>
                <LoadingSpinner text={replaceStageText(replaceProgress, replaceAsk.ip)}/>
                {replaceProgress.stage === 'cards' && replaceProgress.total > 0 && (
                  <div style={{ height:6, borderRadius:3, background:'var(--surface2)', marginTop:10, overflow:'hidden' }}>
                    <div style={{ height:'100%', width:`${Math.round(100 * replaceProgress.done / replaceProgress.total)}%`, background:'var(--indigo)', transition:'width .3s' }}/>
                  </div>
                )}
                <div style={{ fontSize:12.5, color:'var(--slate-500)', marginTop:10 }}>
                  This can take a minute or two for a busy board. Keep this window open; the result appears here when it's done.
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}
      {replaceReport !== null && (
        <Modal title={`Replace board — ${replaceReport.device}`} onClose={() => setReplaceReport(null)} wide>
          <div style={{ padding:'16px 20px' }}>
            <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:6, fontSize:15, fontWeight:600,
              color: replaceReport.ok ? 'var(--emerald, #059669)' : 'var(--rose)' }}>
              <i className={`ti ${replaceReport.ok ? 'ti-circle-check' : 'ti-alert-triangle'}`} style={{ fontSize:20 }}/>
              {replaceReport.ok
                ? 'Done: the board now holds the same cards and settings as AXSYS'
                : 'Finished with problems: the board does not fully match AXSYS'}
            </div>
            <div style={{ fontSize:13, color:'var(--slate-500)', marginBottom:14 }}>
              Board at {replaceReport.ip}{replaceReport.ok ? '' : '. See the details below; running Replace board again usually fixes a partial load.'}
            </div>
            <div style={{ display:'flex', gap:16, marginBottom:14 }}>
              {[
                [replaceReport.summary.doors, 'doors'],
                [replaceReport.summary.doorOptionsOk, 'door options'],
                [replaceReport.summary.timezonesOk, 'timezones'],
                [replaceReport.summary.usersOk, 'users pushed'],
              ].map(([n, label]) => (
                <div key={label} style={{ textAlign:'center', minWidth:76, padding:'10px 14px', background:'var(--surface2)', borderRadius:8, border:'1px solid var(--border)' }}>
                  <div style={{ fontSize:16, fontWeight:700, color: replaceReport.ok ? 'var(--indigo)' : 'var(--rose)' }}>{n}</div>
                  <div style={{ fontSize:12, color:'var(--slate-500)', marginTop:2 }}>{label}</div>
                </div>
              ))}
            </div>
            <div style={{ fontSize:13, marginBottom:8 }}>
              Wipe: {!replaceReport.steps.clear
                ? <span className="badge">skipped — existing cards kept</span>
                : replaceReport.steps.clear.ok
                  ? <span className="badge b-emerald">ok{replaceReport.steps.clear.cleared != null ? ` — ${replaceReport.steps.clear.cleared} old card(s) removed` : ''}</span>
                  : <span className="badge b-rose">failed{replaceReport.steps.clear.error ? ` — ${replaceReport.steps.clear.error}` : ''}</span>}
            </div>
            {replaceReport.steps.verify && (() => {
              const v = replaceReport.steps.verify;
              return (
                <div style={{ fontSize:13, marginBottom:8 }}>
                  Read-back: {v.ok
                    ? <span className="badge b-emerald">ok — all {v.checked} cards found on the board</span>
                    : <span className="badge b-rose">{v.error
                        ? `failed — ${v.error}`
                        : `${v.missing.length} missing, ${v.wrong.length} with the wrong card number (board holds ${v.boardCards} cards)`}</span>}
                </div>
              );
            })()}
            {(() => {
              const failures = [
                ...(replaceReport.steps.doorOptions || []),
                ...(replaceReport.steps.timezones || []),
                ...(replaceReport.steps.users || []),
              ].filter(x => x && x.ok === false);
              return failures.length > 0 && (
                <div style={{ maxHeight:200, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)' }}>
                  {failures.map((x, i) => (
                    <div key={i} style={{ padding:'6px 10px', borderBottom:'1px solid var(--border)', fontSize:13, color:'var(--rose)' }}>
                      {x.door || x.card || `timezone ${x.timezoneId}`} — {x.error}
                    </div>
                  ))}
                </div>
              );
            })()}
            <div style={{ display:'flex', gap:8, marginTop:16, justifyContent:'flex-end' }}>
              <button className="primary" onClick={() => setReplaceReport(null)}>Done</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
