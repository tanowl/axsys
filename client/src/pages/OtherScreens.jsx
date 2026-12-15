// ── SchedulesScreen ──────────────────────────────────────────
import React, { useState, useEffect } from 'react';
import { useTableTools, SortTh, TableCount } from '../components/TableTools.jsx';
import { siteToday, fmtDateTime, getSiteTz, setSiteTz } from '../lib/siteTime.js';
import {
  schedules as schedApi, devices as devApi, doors as doorApi,
  readers as readerApi, departments as deptApi, enrol as enrolApi,
  sysUsers as sysUsersApi, persons as personsApi, settings as settingsApi, backup as backupApi, BASE,
} from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useAuth } from '../context/AuthContext.jsx';
import {
  Modal, ScheduleGrid, LoadingSpinner, ErrorBanner, ConnectionStatus,
  DAYS, ACCESS_LEVELS, SCHED_COLORS, genUID,
} from '../components/shared.jsx';
import DoorActionsModal from '../components/DoorActionsModal.jsx';

/* ── Schedule Modal ────────────────────────────────────────── */
function ScheduleModal({ schedule, onClose, onSaved }) {
  const blankDays = () => Object.fromEntries(DAYS.map(d => [d, { enabled:false, start:'08:00', end:'18:00' }]));
  const [f, setF] = useState(schedule
    ? { name:schedule.name, description:schedule.description||'', color:schedule.color||'indigo',
        days: typeof schedule.days === 'string' ? JSON.parse(schedule.days) : schedule.days }
    : { name:'', description:'', color:'indigo', days:blankDays() });
  const [save, { loading, error }] = useMutation();
  const updDay = (day, k, v) => setF({ ...f, days:{ ...f.days, [day]:{ ...f.days[day], [k]:v } } });
  const toggleAll = () => { const allOn=DAYS.every(d=>f.days[d].enabled); setF({ ...f, days:Object.fromEntries(DAYS.map(d=>[d,{...f.days[d],enabled:!allOn}])) }); };
  const applyAll  = src => setF({ ...f, days:Object.fromEntries(DAYS.map(d=>[d,{...f.days[d],start:src.start,end:src.end}])) });

  const handleSave = async () => {
    await save(async () => {
      const payload = { name:f.name, description:f.description||null, color:f.color, days:f.days };
      if (schedule?.id) await schedApi.update(schedule.id, payload);
      else              await schedApi.create(payload);
    });
    onSaved();
  };

  return (
    <Modal title={schedule ? 'Edit Schedule' : 'New Access Schedule'} onClose={onClose} wide>
      <ErrorBanner error={error}/>
      <div className="grid2">
        <div className="field"><label htmlFor="sched-name">Schedule Name</label><input id="sched-name" name="name" value={f.name} onChange={e=>setF({...f,name:e.target.value})} placeholder="e.g. Pool Hours"/></div>
        <div className="field"><label>Colour Tag</label>
          <div style={{display:'flex',gap:6,marginTop:2}}>
            {['indigo','emerald','amber','sky','violet','rose'].map(c=>(
              <button key={c} onClick={()=>setF({...f,color:c})} style={{width:28,height:28,padding:0,borderRadius:'50%',
                background:{'indigo':'#4f46e5','emerald':'#10b981','amber':'#f59e0b','sky':'#0ea5e9','violet':'#8b5cf6','rose':'#f43f5e'}[c],
                border:f.color===c?'3px solid #1e293b':'2px solid transparent'}}/>
            ))}
          </div>
        </div>
      </div>
      <div className="field"><label htmlFor="sched-desc">Description</label><input id="sched-desc" name="description" value={f.description} onChange={e=>setF({...f,description:e.target.value})} placeholder="Short description"/></div>
      <div className="divider"/>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12}}>
        <span style={{fontWeight:600,fontSize:13.5}}>Day & Time Configuration</span>
        <div style={{display:'flex',gap:6}}>
          <button className="xs" onClick={toggleAll}>Toggle All</button>
          {DAYS.some(d=>f.days[d].enabled)&&<button className="xs" onClick={()=>applyAll(f.days[DAYS.find(d=>f.days[d].enabled)])}>Copy first to all</button>}
        </div>
      </div>
      {DAYS.map(d=>{const day=f.days[d]; return (
        <div key={d} style={{display:'flex',alignItems:'center',gap:12,padding:'8px 0',borderBottom:'1px solid var(--border)'}}>
          <label className="check-label" style={{width:56}}>
            <input type="checkbox" name={`sched-day-${d}`} checked={day.enabled} onChange={e=>updDay(d,'enabled',e.target.checked)}/>
            <span style={{fontWeight:600,color:day.enabled?'var(--slate-800)':'var(--slate-400)'}}>{d}</span>
          </label>
          {day.enabled ? <>
            <div style={{display:'flex',alignItems:'center',gap:6,flex:1}}>
              <input type="time" value={day.start} onChange={e=>updDay(d,'start',e.target.value)} style={{width:110}} step="900" aria-label={`${d} start time`}/>
              <span style={{color:'var(--slate-400)',fontSize:13}}>to</span>
              <input type="time" value={day.end}   onChange={e=>updDay(d,'end',  e.target.value)} style={{width:110}} step="900" aria-label={`${d} end time`}/>
            </div>
            <button className="xs ghost" onClick={()=>applyAll(day)}>Copy to all</button>
          </> : <span style={{color:'var(--slate-300)',fontSize:13}}>No access</span>}
        </div>
      );})}
      <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:20}}>
        <button onClick={onClose}>Cancel</button>
        <button className="primary" onClick={handleSave} disabled={loading||!f.name}>{loading?'Saving…':'Save Schedule'}</button>
      </div>
    </Modal>
  );
}

const SCHED_DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SCHED_DOT = { indigo:'#4f46e5', emerald:'#10b981', amber:'#f59e0b', sky:'#0ea5e9', violet:'#8b5cf6', rose:'#f43f5e' };

// Compress a schedule's per-day windows into one line, merging consecutive days
// with identical hours: "Mon–Fri 08:00–18:00 · Sat–Sun closed".
function summarizeDays(days) {
  const d = days || {};
  const win = day => {
    const v = d[day];
    return v && v.enabled && v.start && v.end ? `${v.start}–${v.end}` : null;
  };
  const parts = [];
  for (let i = 0; i < SCHED_DAY_ORDER.length; ) {
    const w = win(SCHED_DAY_ORDER[i]);
    let j = i;
    while (j + 1 < SCHED_DAY_ORDER.length && win(SCHED_DAY_ORDER[j + 1]) === w) j++;
    const label = j > i ? `${SCHED_DAY_ORDER[i]}–${SCHED_DAY_ORDER[j]}` : SCHED_DAY_ORDER[i];
    parts.push(w ? `${label} ${w}` : `${label} closed`);
    i = j + 1;
  }
  return parts.join(' · ');
}

export function SchedulesScreen() {
  const { data: schedules=[], loading, error, refetch } = useApi(() => schedApi.list(), []);
  const tt = useTableTools(schedules, { name: { get: s => `${s.name} ${s.description||''}` }, hours: { get: s => { try { return summarizeDays(typeof s.days === 'string' ? JSON.parse(s.days) : s.days); } catch { return ''; } } } }, 'name');
  const [modal, setModal] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [del, { loading: deleting }] = useMutation();

  const handleDelete = async id => {
    setDeleteError('');
    if (!window.confirm('Delete this schedule? This will fail if any access rules are still using it.')) return;
    try {
      await del(() => schedApi.delete(id));
      refetch();
    } catch (err) {
      if (err.message && err.message.includes('foreign key')) {
        setDeleteError('Cannot delete — this schedule is assigned to one or more access rules. Remove those rules first, then delete the schedule.');
      } else {
        setDeleteError(err.message || 'Delete failed');
      }
    }
  };

  if (loading) return <LoadingSpinner text="Loading schedules…"/>;
  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-clock"/>Access Schedules:</span>
        <div className="section-actions">
          <button className="primary" onClick={()=>setModal({})}>+ New Schedule</button>
          <ConnectionStatus/>
        </div>
      </div>
      <ErrorBanner error={error} onRetry={refetch}/>
      {deleteError && (
        <div className="error-banner" style={{marginBottom:16}}>
          <i className="ti ti-lock"/>
          {deleteError}
          <button className="xs ghost" style={{marginLeft:'auto'}} onClick={()=>setDeleteError('')}>×</button>
        </div>
      )}
      <div className="card">
        <TableCount t={tt} noun="schedules"/>
        <table>
          <thead>
            <tr>
              <th style={{width:44}}/>
              <SortTh t={tt} k="name" label="Schedule"/>
              <SortTh t={tt} k="hours" label="Hours"/>
              <th style={{width:100}}/>
            </tr>
          </thead>
          <tbody>
            {tt.rows.map(s=>{
              const days = typeof s.days === 'string' ? JSON.parse(s.days) : s.days;
              return (
                <tr key={s.id}>
                  <td><span style={{display:'inline-block',width:12,height:12,borderRadius:'50%',background:SCHED_DOT[s.color]||'#4f46e5'}}/></td>
                  <td>
                    <div style={{fontWeight:600,fontSize:13.5}}>{s.name}</div>
                    {s.description && <div style={{fontSize:12,color:'var(--slate-400)'}}>{s.description}</div>}
                  </td>
                  <td style={{fontSize:12,color:'var(--slate-700)'}}>{summarizeDays(days)}</td>
                  <td>
                    <div style={{display:'flex',gap:6,justifyContent:'flex-end'}}>
                      <button className="sm" onClick={()=>setModal(s)} title="Edit"><i className="ti ti-edit"/></button>
                      <button className="sm danger" onClick={()=>handleDelete(s.id)} disabled={deleting} title="Delete"><i className="ti ti-trash"/></button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {modal!==null&&<ScheduleModal schedule={Object.keys(modal).length?modal:null} onClose={()=>setModal(null)} onSaved={()=>{setModal(null);refetch();}}/>}
    </div>
  );
}

/* ── DevicesScreen ─────────────────────────────────────────── */
// Read-only board comparison status for one controller (see lib/syncMonitor on the server).
function SyncBadge({ d, onOpen, onCheck }) {
  if (!['C3-400','C3-200','C3-100'].includes(d.type)) return <span style={{color:'var(--slate-300)'}}>—</span>;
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
  const blank = { name:'', ip:'', type:'C3-400', door_count:4, status:'offline', serial_number:'', password:'', clear_password:false, anti_passback:false, interlock:false, wiegand_format_id:null, wiegand_params:{} };
  const [f, setF] = useState(blank);
  const [clearOnAdd, setClearOnAdd] = useState(false); // wipe the board's card data when adding
  const [devSaveError, setDevSaveError] = useState('');
  const [clearBoard, { loading: clearing }] = useMutation();
  const [replaceBoard, { loading: replacing }] = useMutation();
  const [replaceReport, setReplaceReport] = useState(null); // per-step report from POST /replace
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
  // Doors hang off physical door ports, so only C3-400 controllers apply.
  const controllers = devices.filter(d => d.type === 'C3-400');
  const controllerOptions = () => {
    const list = controllers;
    // Keep the currently assigned controller visible when editing a door that
    // was linked to a non-C3-400 device before this rule existed.
    if (dF.device_id && !list.some(d => Number(d.id) === Number(dF.device_id))) {
      const cur = devices.find(d => Number(d.id) === Number(dF.device_id));
      if (cur) return [...list, cur];
    }
    return list;
  };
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
              <td><span className="badge b-indigo">{d.type}</span></td>
              <td>{d.door_count}</td>
              <td><span style={{fontSize:13}}>{fmt.name}{fmt.systemDefault && <span className="badge b-slate" style={{marginLeft:6,fontSize:12}}>default</span>}</span></td>
              <td>{d.has_password ? <span className="badge b-amber" title="Per-device board password set"><i className="ti ti-lock" style={{marginRight:4}}/>pwd</span> : <span className="badge b-slate" title="Uses the site-wide ZK_PASSWORD (or none)">default pwd</span>}</td>
              <td><div style={{display:'flex',alignItems:'center',gap:6}}><div className={`pulse-dot ${d.status}`}/>{d.status}</div>
                {d.status_since && <div style={{fontSize:11.5,color:'var(--slate-400)'}}>since {fmtDateTime(d.status_since)}</div>}</td>
              <td><SyncBadge d={d} onOpen={()=>handleCheck(d)} onCheck={async()=>{ try { await devApi.syncCheck(d.id); refetch(); } catch (e) { setDeleteError(e.message || 'Check failed'); } }}/></td>
              <td><div style={{display:'flex',gap:4}}>
                <button className="ghost xs" onClick={()=>openEdit(d)}><i className="ti ti-edit"/></button>
                {['C3-400','C3-200','C3-100'].includes(d.type) && <button className="ghost xs" title="Clear board data" onClick={()=>handleClear(d)} disabled={clearing}><i className="ti ti-eraser"/></button>}
                {['C3-400','C3-200','C3-100'].includes(d.type) && <button className="ghost xs" title="Check board — compare its cards with AXSYS (read-only)" onClick={()=>handleCheck(d)} disabled={checking}><i className="ti ti-checklist"/></button>}
                {['C3-400','C3-200','C3-100'].includes(d.type) && <button className="ghost xs" title="Replace board — re-provision from AXSYS" onClick={()=>handleReplace(d)} disabled={replacing || !!replaceProgress}><i className="ti ti-refresh"/></button>}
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
          <div className="field"><label htmlFor="device-ip">IP / Connection</label><input id="device-ip" name="ip" value={f.ip} onChange={e=>setF({...f,ip:e.target.value})} placeholder="192.168.x.x or mqtt://..."/></div>
          <div className="field"><label htmlFor="device-type">Type</label><select id="device-type" name="type" value={f.type} onChange={e=>setF({...f,type:e.target.value})}>{['C3-400','C3-200','C3-100','MQTT','OSDP'].map(t=><option key={t}>{t}</option>)}</select></div>
        </div>
        <div className="grid2">
          <div className="field"><label htmlFor="device-door-count">Door Count</label><select id="device-door-count" name="door_count" value={f.door_count} onChange={e=>setF({...f,door_count:parseInt(e.target.value)})}>{[1,2,4].map(n=><option key={n} value={n}>{n}</option>)}</select></div>
          <div className="field"><label htmlFor="device-status">Status</label><select id="device-status" name="status" value={f.status} onChange={e=>setF({...f,status:e.target.value})}><option value="online">Online</option><option value="offline">Offline</option></select></div>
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
        {['C3-400','C3-200','C3-100'].includes(f.type) && <div className="field"><label htmlFor="device-serial">Serial number</label>
          <input id="device-serial" name="serial_number" value={f.serial_number||''} onChange={e=>setF({...f,serial_number:e.target.value})} placeholder="e.g. DGD0000000000000001 (on the board sticker)"/>
          <div style={{fontSize:12,color:'var(--slate-400)',marginTop:4}}>Needed for live card events and the stored-log import. A new or changed board is picked up by the adapter within about a minute — no restart.</div>
        </div>}
        {['C3-400','C3-200','C3-100'].includes(f.type) && <>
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
        {!f.id && ['C3-400','C3-200','C3-100'].includes(f.type) && <label className="check-label" style={{marginTop:14}}>
          <input type="checkbox" checked={clearOnAdd} onChange={e=>setClearOnAdd(e.target.checked)}/>
          <span style={{fontWeight:600,fontSize:13.5}}>Clear data in the device when adding</span>
        </label>}
        {!f.id && ['C3-400','C3-200','C3-100'].includes(f.type) && <div style={{fontSize:12,color:'var(--rose)',marginTop:4}}>Deletes all cards and access rules stored on the board (except the event record). The controller must already be online, otherwise the device will not be added.</div>}
        <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:8}}>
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
        <div style={{fontSize:12,color:'var(--slate-400)',marginTop:6}}>Each door maps to a physical door port on a C3-400 controller.</div>
        {doorSaveError && <div className="error-banner" style={{marginTop:10}}><i className="ti ti-alert-circle"/>{doorSaveError}</div>}
        <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:8}}>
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
            <div style={{ display:'flex', gap:8, marginTop:16, justifyContent:'flex-end' }}>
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
              <div style={{ display:'flex', gap:8, marginTop:16, justifyContent:'flex-end' }}>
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

/* ── ReadersScreen ─────────────────────────────────────────── */
export function ReadersScreen() {
  const { data: readers=[], loading, error, refetch } = useApi(() => readerApi.list(), []);
  const rdTT = useTableTools(readers, { name: { get: r => r.name }, device: { get: r => r.device_name }, door: { get: r => r.door_name }, num: { get: r => r.reader_num, num: true }, ip: { get: r => r.ip }, dir: { get: r => r.direction } }, 'name');
  const { data: devices=[] } = useApi(() => devApi.list(), []);
  const { data: doors=[]   } = useApi(() => doorApi.list(), []);
  const [modal, setModal] = useState(false);
  const blank = { name:'', device_id:'', door_id:'', reader_num:'1', ip:'', direction:'in' };
  const [f, setF] = useState(blank);
  const [save, { loading: saving }] = useMutation();
  const [del,  { loading: deleting }] = useMutation();

  // Reader ports live on C3-400 controllers; a reader must sit on a door that
  // belongs to the controller it is wired to.
  const controllers = devices.filter(d => d.type === 'C3-400');
  const controllerOptions = () => {
    const list = controllers;
    // Keep the currently assigned controller visible when editing a reader that
    // was linked to a non-C3-400 device before this rule existed.
    if (f.device_id && !list.some(d => Number(d.id) === Number(f.device_id))) {
      const cur = devices.find(d => Number(d.id) === Number(f.device_id));
      if (cur) return [...list, cur];
    }
    return list;
  };
  const deviceDoors = doors.filter(d => Number(d.device_id) === Number(f.device_id));
  const switchDevice = id => {
    const devDoors = doors.filter(d => Number(d.device_id) === Number(id));
    setF({ ...f, device_id: Number(id), door_id: devDoors[0]?.id || '' });
  };

  const handleSave = async () => {
    await save(async () => {
      if (f.id) await readerApi.update(f.id, f);
      else      await readerApi.create(f);
    });
    setModal(false); refetch();
  };

  if (loading) return <LoadingSpinner text="Loading readers…"/>;
  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-scan"/>Readers:</span>
        <div className="section-actions">
          <button className="primary" onClick={()=>{const dev=controllers[0];const devDoors=doors.filter(d=>Number(d.device_id)===Number(dev?.id));setF({...blank,device_id:dev?.id||'',door_id:devDoors[0]?.id||''});setModal(true);}}>+ Add Reader</button>
          <ConnectionStatus/>
        </div>
      </div>
      <ErrorBanner error={error} onRetry={refetch}/>
      <div style={{color:'var(--slate-400)',fontSize:13.5,marginBottom:20}}>Readers are wired to a C3-400 controller and control one of its doors.</div>
      <div className="card"><TableCount t={rdTT} noun="readers"/><table><thead><tr><SortTh t={rdTT} k="name" label="Name"/><SortTh t={rdTT} k="device" label="Device"/><SortTh t={rdTT} k="door" label="Door"/><SortTh t={rdTT} k="num" label="#"/><SortTh t={rdTT} k="ip" label="TCP/IP"/><SortTh t={rdTT} k="dir" label="Dir"/><th style={{width:90}}></th></tr></thead>
        <tbody>{rdTT.rows.map(r=>(
          <tr key={r.id}>
            <td style={{fontWeight:500}}>{r.name}</td>
            <td style={{color:'var(--slate-500)',fontSize:13}}>{r.device_name}</td>
            <td>{r.door_name}</td>
            <td style={{fontFamily:'DM Mono',fontSize:13}}>{r.reader_num}</td>
            <td style={{fontFamily:'DM Mono',fontSize:12,color:'var(--indigo)'}}>{r.ip||<span style={{color:'var(--slate-300)'}}>—</span>}</td>
            <td><span className={`badge ${r.direction==='in'?'b-emerald':'b-amber'}`}>{r.direction?.toUpperCase()}</span></td>
            <td><div style={{display:'flex',gap:4}}>
              <button className="ghost xs" onClick={()=>{setF(r);setModal(true);}}><i className="ti ti-edit"/></button>
              <button className="ghost xs" style={{color:'var(--rose)'}} onClick={async()=>{await del(()=>readerApi.delete(r.id));refetch();}} disabled={deleting}><i className="ti ti-trash"/></button>
            </div></td>
          </tr>
        ))}</tbody>
      </table></div>
      {modal&&<Modal title={f.id?'Edit Reader':'Add Reader'} onClose={()=>setModal(false)}>
        <div className="field"><label htmlFor="reader-name">Reader Name</label><input id="reader-name" name="name" value={f.name} onChange={e=>setF({...f,name:e.target.value})}/></div>
        <div className="grid2">
          <div className="field"><label htmlFor="reader-device">Controller</label>
            <select id="reader-device" name="device_id" value={f.device_id} onChange={e=>switchDevice(e.target.value)}>
              {controllerOptions().map(d=><option key={d.id} value={d.id}>{d.name} ({d.type})</option>)}
            </select>
          </div>
          <div className="field"><label htmlFor="reader-door">Door</label>
            <select id="reader-door" name="door_id" value={f.door_id} onChange={e=>setF({...f,door_id:Number(e.target.value)})}>
              {deviceDoors.length
                ? deviceDoors.map(d=><option key={d.id} value={d.id}>{d.name} (Door {d.door_number})</option>)
                : <option value="">No doors on this controller</option>}
            </select>
          </div>
        </div>
        <div style={{fontSize:12,color:'var(--slate-400)',marginTop:6}}>The door list shows only doors wired to the selected controller — a reader must be linked to a door on its own C3-400.</div>
        <div className="grid2">
          <div className="field"><label htmlFor="reader-num">Reader #</label><input id="reader-num" name="reader_num" value={f.reader_num} onChange={e=>setF({...f,reader_num:e.target.value})}/></div>
          <div className="field"><label htmlFor="reader-ip">TCP/IP (optional)</label><input id="reader-ip" name="ip" value={f.ip||''} onChange={e=>setF({...f,ip:e.target.value})} placeholder="192.168.x.x"/></div>
        </div>
        <div className="field"><label htmlFor="reader-direction">Direction</label><select id="reader-direction" name="direction" value={f.direction} onChange={e=>setF({...f,direction:e.target.value})}><option value="in">IN</option><option value="out">OUT</option></select></div>
        <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:8}}>
          <button onClick={()=>setModal(false)}>Cancel</button>
          <button className="primary" onClick={handleSave} disabled={saving||!f.name||!f.device_id||!f.door_id}>{saving?'Saving…':'Save'}</button>
        </div>
      </Modal>}
    </div>
  );
}

/* ── EnrolmentScreen ───────────────────────────────────────── */
export function EnrolmentScreen({ persons: personsProp = [] }) {
  const { data: enrolReaders=[] } = useApi(() => enrolApi.readers(), []);
  const [step,           setStep]           = useState(1);
  const [selectedPerson, setSelectedPerson] = useState(null);
  const [selectedReader, setSelectedReader] = useState(null);
  const [scanState,      setScanState]      = useState('idle');
  const [capturedNum,    setCapturedNum]     = useState('');
  const [capturedFacility,setCapturedFacility]=useState('12');
  const [tokenLabel,     setTokenLabel]     = useState('');
  const [search,         setSearch]         = useState('');
  const [done,           setDone]           = useState(false);
  const persons = personsProp;
  const [save, { loading: saving }] = useMutation();
  const pollRef = React.useRef(null);

  const startScan = async () => {
    setScanState('waiting');
    await enrolApi.start(selectedReader.id);
    let attempts = 0;
    pollRef.current = setInterval(async () => {
      attempts++;
      try {
        const res = await enrolApi.poll(selectedReader.id);
        if (res.ready) {
          clearInterval(pollRef.current);
          setCapturedNum(res.card_number);
          setScanState('received');
          setStep(4);
        }
      } catch (_) {}
      if (attempts > 60) { clearInterval(pollRef.current); setScanState('timeout'); }
    }, 1000);
  };
  const cancelScan = () => { clearInterval(pollRef.current); setScanState('idle'); };
  React.useEffect(() => () => clearInterval(pollRef.current), []);

  const finish = async () => {
    await save(async () => {
      await personsApi.addToken(selectedPerson.id, {
        type: 'card', number: capturedNum, facility_code: capturedFacility || null,
        label: tokenLabel || `${selectedPerson.first_name} Card`,
        status: 'active', issued_date: siteToday(),
      });
    });
    setDone(true);
  };

  const reset = () => { setStep(1);setSelectedPerson(null);setScanState('idle');setCapturedNum('');setTokenLabel('');setDone(false);setSearch(''); };
  const filteredPersons = persons.filter(p => `${p.uid} ${p.first_name} ${p.last_name}`.toLowerCase().includes(search.toLowerCase()));

  if (done) return (
    <div>
      <div className="section-hd"><span className="section-title"><i className="ti ti-scan"/>Card Enrolment:</span></div>
      <div style={{maxWidth:480,margin:'40px auto',textAlign:'center'}}>
        <div style={{width:64,height:64,borderRadius:'50%',background:'var(--emerald-light)',display:'flex',alignItems:'center',justifyContent:'center',margin:'0 auto 16px'}}>
          <i className="ti ti-check" style={{color:'var(--emerald)',fontSize:27}}/>
        </div>
        <div style={{fontSize:15,fontWeight:600,marginBottom:8}}>Card Enrolled Successfully</div>
        <div style={{color:'var(--slate-400)',marginBottom:24}}>Card <span style={{fontFamily:'DM Mono'}}>{capturedNum}</span> assigned to <strong>{selectedPerson?.first_name} {selectedPerson?.last_name}</strong>.</div>
        <button className="primary" onClick={reset}>Enrol Another Card</button>
      </div>
    </div>
  );

  return (
    <div>
      <div className="section-hd"><span className="section-title"><i className="ti ti-scan"/>Card Enrolment:</span>
        <span style={{fontSize:13,color:'var(--slate-400)'}}>Assign a new card via TCP/IP reader</span>
      </div>
      <div style={{maxWidth:580}}>
        {/* Step 1 */}
        <div className={`enrol-step${step===1?' active':step>1?' done':''}`}>
          <div className="enrol-num">{step>1?<i className="ti ti-check" style={{fontSize:13.5}}/>:'1'}</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:step===1?10:0}}>Select Person</div>
            {step===1&&<>
              <input placeholder="Search by name or ID…" value={search} onChange={e=>setSearch(e.target.value)} style={{marginBottom:8}} aria-label="Search personnel"/>
              <div style={{maxHeight:200,overflowY:'auto',border:'1px solid var(--border)',borderRadius:6,background:'var(--surface)'}}>
                {filteredPersons.map(p=>(
                  <div key={p.id} onClick={()=>{setSelectedPerson(p);setStep(2);}}
                    style={{display:'flex',alignItems:'center',gap:10,padding:'10px 14px',cursor:'pointer',borderBottom:'1px solid var(--border)'}}
                    onMouseEnter={e=>e.currentTarget.style.background='var(--surface2)'} onMouseLeave={e=>e.currentTarget.style.background=''}>
                    <div style={{width:30,height:30,borderRadius:'50%',background:'var(--indigo-light)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:12,fontWeight:700,color:'var(--indigo)',flexShrink:0}}>{p.first_name?.[0]}{p.last_name?.[0]}</div>
                    <div style={{flex:1}}><div style={{fontWeight:500,fontSize:13.5}}>{p.first_name} {p.last_name}</div><div style={{fontSize:12,color:'var(--slate-400)'}}>{p.dept_name}</div></div>
                    <span className="uid-pill">{p.uid}</span>
                  </div>
                ))}
              </div>
            </>}
            {step>1&&selectedPerson&&<div style={{fontSize:13.5,color:'var(--slate-600)'}}>{selectedPerson.first_name} {selectedPerson.last_name} <span className="uid-pill" style={{marginLeft:4}}>{selectedPerson.uid}</span></div>}
          </div>
        </div>

        {/* Step 2 */}
        {step>=2&&<div className={`enrol-step${step===2?' active':step>2?' done':''}`}>
          <div className="enrol-num">{step>2?<i className="ti ti-check" style={{fontSize:13.5}}/>:'2'}</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:step===2?10:0}}>Select Enrolment Reader</div>
            {step===2&&<>
              <div style={{marginBottom:10}}>{enrolReaders.map(r=>(
                <label key={r.id} className="check-label" style={{marginBottom:6,padding:'10px 12px',background:selectedReader?.id===r.id?'var(--surface)':'',borderRadius:6,border:'1px solid '+(selectedReader?.id===r.id?'var(--indigo)':'var(--border)')}}>
                  <input type="radio" name="reader" checked={selectedReader?.id===r.id} onChange={()=>setSelectedReader(r)} style={{width:'auto'}}/>
                  <span style={{fontWeight:500}}>{r.name}</span>
                  <span style={{fontFamily:'DM Mono',fontSize:12,color:'var(--slate-400)',marginLeft:'auto'}}>{r.ip}</span>
                </label>
              ))}</div>
              <div className="field"><label htmlFor="enrol-token-label">Token Label (optional)</label><input id="enrol-token-label" name="label" value={tokenLabel} onChange={e=>setTokenLabel(e.target.value)} placeholder="e.g. Main Entry Card"/></div>
              <button className="primary" disabled={!selectedReader} onClick={()=>{setStep(3);startScan();}}>Start Scan</button>
            </>}
            {step>2&&<div style={{fontSize:13.5,color:'var(--slate-600)'}}>{selectedReader?.name}</div>}
          </div>
        </div>}

        {/* Step 3 */}
        {step===3&&<div className="enrol-step active">
          <div className="enrol-num">3</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:12}}>Present Card to Reader</div>
            {scanState==='waiting'&&<>
              <div className="scan-pulse">
                <div className="scan-icon-wrap"><div className="scan-ring"/><div className="scan-icon"><i className="ti ti-credit-card" style={{color:'#fff',fontSize:20}}/></div></div>
                <div style={{fontSize:13.5,fontWeight:600,color:'var(--indigo)'}}>Waiting for card read…</div>
                <div style={{fontSize:13,color:'var(--slate-400)'}}>Present card to <strong>{selectedReader?.name}</strong></div>
              </div>
              <button onClick={cancelScan}>Cancel</button>
            </>}
            {scanState==='timeout'&&<div style={{color:'var(--rose)',fontSize:13.5}}>Timed out. <button className="sm" onClick={startScan}>Try again</button></div>}
          </div>
        </div>}

        {/* Step 4 */}
        {step===4&&<div className="enrol-step active">
          <div className="enrol-num">3</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:12}}>Confirm & Save</div>
            <div style={{background:'var(--emerald-light)',border:'1px solid var(--emerald)',borderRadius:8,padding:'12px 16px',marginBottom:16}}>
              <div style={{fontSize:13,color:'#059669',fontWeight:600,marginBottom:4}}><i className="ti ti-check" style={{marginRight:6}}/>Card Read Successfully</div>
              <div style={{fontFamily:'DM Mono',fontSize:14,color:'var(--slate-800)'}}>{capturedNum}</div>
            </div>
            <div className="grid2">
              <div className="field"><label htmlFor="enrol-card-number">Card Number</label><input id="enrol-card-number" name="number" value={capturedNum} onChange={e=>setCapturedNum(e.target.value)} style={{fontFamily:'DM Mono'}}/></div>
              <div className="field"><label htmlFor="enrol-facility-code">Facility Code</label><input id="enrol-facility-code" name="facility_code" value={capturedFacility} onChange={e=>setCapturedFacility(e.target.value)}/></div>
            </div>
            <div className="field"><label htmlFor="enrol-final-token-label">Token Label</label><input id="enrol-final-token-label" name="label" value={tokenLabel||`${selectedPerson?.first_name} Card`} onChange={e=>setTokenLabel(e.target.value)}/></div>
            <div style={{padding:'12px 14px',background:'var(--surface2)',borderRadius:8,border:'1px solid var(--border)',marginBottom:16,fontSize:13.5}}>
              <div style={{color:'var(--slate-500)',marginBottom:4}}>Assigning to:</div>
              <div style={{fontWeight:600}}>{selectedPerson?.first_name} {selectedPerson?.last_name}</div>
              <div style={{fontSize:13,color:'var(--slate-400)'}}>{selectedPerson?.dept_name} · <span style={{fontFamily:'DM Mono'}}>{selectedPerson?.uid}</span></div>
            </div>
            <div style={{display:'flex',gap:8}}>
              <button onClick={()=>{setScanState('idle');setStep(3);startScan();}}>Re-scan</button>
              <button className="primary" onClick={finish} disabled={saving}>{saving?'Saving…':'Save Card & Finish'}</button>
            </div>
          </div>
        </div>}
      </div>
    </div>
  );
}

/* ── SystemScreen ──────────────────────────────────────────── */
function fmtBytes(n) { return n > 1048576 ? `${(n/1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n/1024))} KB`; }
const fmtWhen = fmtDateTime;

function TimezoneCard({ canAdmin }) {
  const { data } = useApi(() => settingsApi.all(), []);
  const [sel, setSel] = useState(null);
  const [msg, setMsg] = useState('');
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 30000); return () => clearInterval(t); }, []);
  const zones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide', 'Australia/Perth', 'Pacific/Auckland', 'UTC']; } })();
  const saved = data?.parameters?.site_timezone || getSiteTz();
  const cur = sel || saved;
  const now = (() => { try { return new Date().toLocaleString('en-AU', { timeZone: cur, dateStyle: 'medium', timeStyle: 'short', timeZoneName: 'short' }); } catch { return ''; } })();
  const save = async () => { setMsg(''); try { await settingsApi.updateParams({ site_timezone: cur }); setSiteTz(cur); setMsg('Saved.'); } catch (e) { setMsg(e.message); } };
  return (
    <div className="card card-pad">
      <div style={{fontWeight:600,marginBottom:12}}>Site Timezone</div>
      <div style={{display:'flex',gap:8,marginBottom:8}}>
        <select value={cur} onChange={e => setSel(e.target.value)} disabled={!canAdmin} style={{flex:1}}>
          {!zones.includes(cur) && <option value={cur}>{cur}</option>}
          {zones.map(z => <option key={z} value={z}>{z}</option>)}
        </select>
        <button className="primary sm" disabled={!canAdmin || cur === saved} onClick={save}>Save</button>
      </div>
      <div style={{fontSize:13}}>Time there now: {now}</div>
      <div style={{fontSize:12.5,color:'var(--slate-400)',marginTop:6}}>
        Times in the app follow this zone and switch for daylight saving automatically. Controller clocks are not changed.
      </div>
      {msg && <div style={{fontSize:13,marginTop:6}}>{msg}</div>}
    </div>
  );
}

function BackupCard({ canAdmin }) {
  const { data, refetch } = useApi(() => backupApi.status(), []);
  const [msg, setMsg] = useState('');
  useEffect(() => { const t = setInterval(() => refetch({ quiet: true }), 15000); return () => clearInterval(t); }, []);
  const run = async () => { setMsg(''); try { await backupApi.run(); setMsg('Backup requested - it appears below within a minute.'); setTimeout(refetch, 20000); } catch (e) { setMsg(e.message); } };
  const dl = (kind, name) => backupApi.download(kind, name).catch(e => setMsg(e.message));
  const sch = data?.schedule, st = data?.status;
  const [edit, setEdit] = useState(null);
  const saveSched = async () => { setMsg(''); try { await backupApi.saveSchedule({ time: edit.time, keepDaily: Number(edit.keepDaily), keepMonthly: Number(edit.keepMonthly) }); setEdit(null); setMsg('Schedule saved. The backup service picks it up within a minute.'); refetch(); } catch (e) { setMsg(e.message || 'Could not save the schedule'); } };
  const rows = [...(data?.daily || []).map(f => ({ ...f, kind: 'daily' })), ...(data?.monthly || []).map(f => ({ ...f, kind: 'monthly' }))];
  return (
    <div className="card card-pad">
      <div style={{fontWeight:600,marginBottom:12}}>Database Backup</div>
      {data && !data.configured ? (
        <div style={{fontSize:13,color:'var(--slate-400)'}}>Scheduled backups are not enabled on this server. See INSTALL.md, section 8.</div>
      ) : (<>
        <div style={{display:'flex',gap:8,marginBottom:10}}>
          <button className="primary sm" disabled={!canAdmin || data?.pending} onClick={run}><i className="ti ti-download" style={{marginRight:6}}/>Backup now</button>
        </div>
        {st && <div style={{fontSize:13,marginBottom:6,color: st.ok ? 'inherit' : 'var(--rose, #c0392b)'}}>
          {st.ok ? `Last backup: ${fmtWhen(st.time)} (${fmtBytes(st.bytes)})` : `Last backup FAILED ${fmtWhen(st.time)}: ${st.message}`}
        </div>}
        {sch && <div style={{fontSize:13,color:'var(--slate-400)',marginBottom:8}}>
          Nightly {sch.time} ({sch.timezone}), keep {sch.keepDaily} nights and {sch.keepMonthly} months. Restore: run tools/restore.sh on the server.
          {canAdmin && !edit && <> <a href="#" onClick={e=>{e.preventDefault();setEdit({time:sch.time,keepDaily:sch.keepDaily,keepMonthly:sch.keepMonthly});}} style={{color:'var(--indigo)'}}>Change</a></>}
        </div>}
        {sch?.folder && <div style={{fontSize:12.5,color:'var(--slate-400)',marginBottom:8}} title="Set BACKUP_DIR in .env on the server, then run docker compose up -d">Saved to {sch.folder} on the server. To use a different folder, set BACKUP_DIR in .env and restart.</div>}
        {edit && <div style={{display:'flex',gap:8,alignItems:'flex-end',flexWrap:'wrap',marginBottom:10}}>
          <label style={{fontSize:12.5}}>Nightly at<br/><input type="time" value={edit.time} onChange={e=>setEdit({...edit,time:e.target.value})}/></label>
          <label style={{fontSize:12.5}}>Keep nightly<br/><input type="number" min="1" max="365" style={{width:70}} value={edit.keepDaily} onChange={e=>setEdit({...edit,keepDaily:e.target.value})}/></label>
          <label style={{fontSize:12.5}}>Keep monthly<br/><input type="number" min="1" max="120" style={{width:70}} value={edit.keepMonthly} onChange={e=>setEdit({...edit,keepMonthly:e.target.value})}/></label>
          <button className="primary sm" onClick={saveSched}>Save schedule</button>
          <button className="ghost sm" onClick={()=>setEdit(null)}>Cancel</button>
        </div>}
        {msg && <div style={{fontSize:13,marginBottom:6}}>{msg}</div>}
        {rows.length > 0 && <div style={{maxHeight:140,overflowY:'auto',fontSize:12.5}}>
          {rows.map(f => (
            <div key={f.kind+f.name} style={{display:'flex',justifyContent:'space-between',gap:8,padding:'2px 0'}}>
              <span>{f.kind === 'monthly' ? 'Monthly' : 'Nightly'} - {fmtWhen(f.modified)} - {fmtBytes(f.bytes)}</span>
              <a href="#" onClick={e => { e.preventDefault(); dl(f.kind, f.name); }} style={{color:'var(--indigo)'}}>Download</a>
            </div>))}
        </div>}
      </>)}
    </div>
  );
}

export function SystemScreen() {
  const { currentUser } = useAuth();
  const { data: depts=[], refetch: refetchDepts } = useApi(() => deptApi.list(), []);
  const { data: settingsData, refetch: refetchSettings } = useApi(() => settingsApi.all(), []);
  const safeDepts    = depts    || [];
  const safeFormats  = (settingsData?.formats)    || [];
  const safeParams   = (settingsData?.parameters) || {};
  const [newDept, setNewDept] = useState('');
  const [newPrefix, setNewPrefix] = useState('');
  const [newZk, setNewZk] = useState('');
  const [save, { loading }] = useMutation();
  const [del,  { loading: deleting }] = useMutation();
  const [paramSave, { loading: paramSaving }] = useMutation();
  const [actionError, setActionError] = useState('');
  const [fmtForm, setFmtForm] = useState({ name:'', bit_count:'26', facility_bits:'0' });
  const canAdmin = currentUser?.role === 'Admin';

  const addDept = async () => {
    if (!newDept.trim()) return;
    await save(() => deptApi.create({
      name: newDept.trim(),
      prefix: newPrefix.trim() || null,
      zk_number: newZk ? Number(newZk) : null,
    }));
    setNewDept(''); setNewPrefix(''); setNewZk(''); refetchDepts();
  };
  const delDept = async id => { await del(() => deptApi.delete(id)); refetchDepts(); };
  // Edit a department's uid prefix / ZK department number.
  const editDept = async (d) => {
    const prefix = window.prompt(`uid prefix for "${d.name}" (e.g. EX1):`, d.prefix || '');
    if (prefix === null) return;
    const zk = window.prompt(`ZK department number for "${d.name}":`, d.zk_number != null ? String(d.zk_number) : '');
    if (zk === null) return;
    await save(() => deptApi.update(d.id, {
      prefix: prefix.trim() || null,
      zk_number: zk.trim() ? Number(zk) : null,
    }));
    refetchDepts();
  };

  const addFmt = async () => {
    setActionError('');
    if (!fmtForm.name.trim()) return;
    try {
      await save(() => settingsApi.createFormat({
        name: fmtForm.name.trim(),
        bit_count:     Number(fmtForm.bit_count)     || 26,
        facility_bits: Number(fmtForm.facility_bits) || 0,
      }));
      setFmtForm({ name:'', bit_count:'26', facility_bits:'0' });
      refetchSettings();
    } catch (e) { setActionError(e.message); }
  };
  const delFmt = async id => {
    setActionError('');
    try { await del(() => settingsApi.deleteFormat(id)); refetchSettings(); }
    catch (e) { setActionError(e.message); }
  };
  const saveParam = async (key, value) => {
    setActionError('');
    try { await paramSave(() => settingsApi.updateParams({ [key]: value })); refetchSettings(); }
    catch (e) { setActionError(e.message); }
  };

  // Card range shown for a format: 0 .. 2^card_bits - 1
  const fmtRange = f => {
    const bits = Math.max(0, Number(f.bit_count||0) - Number(f.facility_bits||0));
    return `0 – ${(2 ** bits - 1).toLocaleString()}`;
  };

  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-database"/>System:</span>
        <div className="section-actions"><ConnectionStatus/></div>
      </div>
      <div className="grid2" style={{marginBottom:20}}>
        <BackupCard canAdmin={canAdmin}/>
        <TimezoneCard canAdmin={canAdmin}/>
        <div className="card card-pad">
          <div style={{fontWeight:600,marginBottom:12}}>API Health</div>
          <a href={`${BASE}/health`} target="_blank" rel="noreferrer" style={{color:'var(--indigo)',fontSize:13.5,display:'flex',alignItems:'center',gap:6}}>
            <i className="ti ti-external-link"/>Open {BASE}/health
          </a>
          <div style={{fontSize:13,color:'var(--slate-400)',marginTop:6}}>Shows DB status, latency, memory usage, uptime and WebSocket client count</div>
        </div>
      </div>
      <div className="card card-pad" style={{marginBottom:16}}>
        <div style={{fontWeight:600,marginBottom:4}}>Wiegand Format</div>
        <div style={{fontSize:13,color:'var(--slate-400)',marginBottom:12}}>
          Card numbers are validated against the active format before they are pushed to the controllers.
        </div>
        {actionError && <div style={{background:'#fff5f5',border:'1px solid var(--rose)',borderRadius:6,padding:'8px 12px',fontSize:13,color:'var(--rose)',marginBottom:10}}>{actionError}</div>}
        <table>
          <thead><tr><th>Name</th><th>Bits</th><th>Facility bits</th><th>Card bits</th><th>Card range</th><th style={{width:120}}></th></tr></thead>
          <tbody>
            {safeFormats.map(f => {
              const isActive = Number(safeParams.wiegand_format_id) === Number(f.id);
              return (
                <tr key={f.id}>
                  <td style={{fontWeight:600,fontSize:13.5}}>{f.name}
                    {!!f.is_default && <span className="badge b-indigo" style={{marginLeft:6,fontSize:12}}>default</span>}
                    {isActive && <span className="badge b-emerald" style={{marginLeft:6,fontSize:12}}>active</span>}
                  </td>
                  <td>{f.bit_count}</td>
                  <td>{f.facility_bits||0}</td>
                  <td>{Math.max(0, Number(f.bit_count||0) - Number(f.facility_bits||0))}</td>
                  <td style={{fontFamily:'DM Mono',fontSize:13}}>{fmtRange(f)}</td>
                  <td style={{textAlign:'right'}}>
                    {canAdmin && !isActive && !f.is_default && (
                      <button className="sm danger" onClick={()=>delFmt(f.id)} disabled={deleting} title="Delete format">
                        <i className="ti ti-trash" style={{fontSize:13}}/>
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {canAdmin && <div style={{display:'flex',gap:8,marginTop:10,flexWrap:'wrap',alignItems:'center'}}>
          <input placeholder="Format name…" value={fmtForm.name} onChange={e=>setFmtForm({...fmtForm,name:e.target.value})} style={{maxWidth:180}} aria-label="Wiegand format name"/>
          <input type="number" min="1" placeholder="Bits" value={fmtForm.bit_count} onChange={e=>setFmtForm({...fmtForm,bit_count:e.target.value})} style={{maxWidth:70}} aria-label="Total bits"/>
          <input type="number" min="0" placeholder="Facility" value={fmtForm.facility_bits} onChange={e=>setFmtForm({...fmtForm,facility_bits:e.target.value})} style={{maxWidth:70}} aria-label="Facility bits"/>
          <button className="primary sm" onClick={addFmt} disabled={loading||!fmtForm.name.trim()}>Add format</button>
        </div>}
      </div>

      <div className="card card-pad" style={{marginBottom:16}}>
        <div style={{fontWeight:600,marginBottom:4}}>Parameters</div>
        <div style={{fontSize:13,color:'var(--slate-400)',marginBottom:8}}>Global access-control behaviour.</div>
        <div style={{display:'flex',alignItems:'center',gap:12,justifyContent:'space-between',padding:'10px 0',borderTop:'1px solid var(--border)'}}>
          <div>
            <div style={{fontSize:13.5,fontWeight:500}}>Duplicate cards</div>
            <div style={{fontSize:12,color:'var(--slate-400)'}}>Reject a card number already issued to another token — recommended</div>
          </div>
          <select value={safeParams.duplicate_card_policy || 'reject'} disabled={!canAdmin || paramSaving}
            onChange={e=>saveParam('duplicate_card_policy', e.target.value)} aria-label="Duplicate card policy">
            <option value="reject">Reject</option>
            <option value="allow">Allow</option>
          </select>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:12,justifyContent:'space-between',padding:'10px 0',borderTop:'1px solid var(--border)'}}>
          <div>
            <div style={{fontSize:13.5,fontWeight:500}}>Wiegand format</div>
            <div style={{fontSize:12,color:'var(--slate-400)'}}>Active format used for card-number validation</div>
          </div>
          <select value={safeParams.wiegand_format_id || ''} disabled={!canAdmin || paramSaving}
            onChange={e=>saveParam('wiegand_format_id', e.target.value)} aria-label="Active Wiegand format">
            {(safeFormats.length ? safeFormats : []).map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </div>
      </div>

      <div className="card card-pad">
        <div style={{fontWeight:600,marginBottom:12}}>Department Management</div>
        <div style={{display:'flex',flexWrap:'wrap',marginBottom:10}}>
          {safeDepts.map(d=>(
            <span key={d.id} className="chip">{d.name}{d.prefix?` · ${d.prefix}`:''}{d.zk_number!=null?` · ZK ${d.zk_number}`:''}
              {canAdmin&&<i className="ti ti-pencil" title="Edit prefix / ZK number" style={{cursor:'pointer'}} onClick={()=>editDept(d)}/>}
              {canAdmin&&<i className="ti ti-x" onClick={()=>delDept(d.id)}/>}
            </span>
          ))}
        </div>
        {canAdmin&&<div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
          <input placeholder="New department…" value={newDept} onChange={e=>setNewDept(e.target.value)} style={{maxWidth:200}} aria-label="New department name"
            onKeyDown={e=>e.key==='Enter'&&addDept()}/>
          <input placeholder="Prefix (EX1)" value={newPrefix} onChange={e=>setNewPrefix(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g,''))} style={{maxWidth:120}} aria-label="uid prefix"/>
          <input placeholder="ZK no." value={newZk} onChange={e=>setNewZk(e.target.value.replace(/[^0-9]/g,''))} style={{maxWidth:80}} aria-label="ZK department number"/>
          <button className="primary sm" onClick={addDept} disabled={loading||!newDept.trim()}>Add</button>
        </div>}
      </div>
    </div>
  );
}

/* ── UserManagementScreen ──────────────────────────────────────────────────── */
export function UserManagementScreen() {
  const { currentUser } = useAuth();
  const { data: users=[], loading, error, refetch } = useApi(() => sysUsersApi.list(), []);
  const safeUsers = users || [];
  const usTT = useTableTools(safeUsers, { username: { get: u => u.username }, name: { get: u => u.full_name }, email: { get: u => u.email }, role: { get: u => u.role } }, 'username');
  const [modal, setModal] = useState(null);
  const [save, { loading: saving }] = useMutation();
  const [del,  { loading: deleting }] = useMutation();
  const [deleteError, setDeleteError] = useState('');
  const blank = { username:'', full_name:'', email:'', role:'Operator', password:'', confirm:'' };
  const [f, setF] = useState(blank);
  const [pwError, setPwError] = useState('');

  const canAdmin = currentUser?.role === 'Admin';

  const handleSave = async () => {
    setPwError('');
    if (!f.username || !f.full_name) return;
    if (!f.id && !f.password) { setPwError('Password is required for new users'); return; }
    if (f.password && f.password !== f.confirm) { setPwError('Passwords do not match'); return; }
    if (f.password && f.password.length < 8) { setPwError('Password must be at least 8 characters'); return; }
    await save(async () => {
      const payload = { username: f.username, full_name: f.full_name, email: f.email, role: f.role };
      if (f.password) payload.password = f.password;
      if (f.id) await sysUsersApi.update(f.id, payload);
      else      await sysUsersApi.create(payload);
    });
    setModal(null); refetch();
  };

  const handleDelete = async id => {
    setDeleteError('');
    if (id === currentUser?.id) { setDeleteError('Cannot delete your own account'); return; }
    if (!window.confirm('Delete this user?')) return;
    try { await del(() => sysUsersApi.delete(id)); refetch(); }
    catch (err) { setDeleteError(err.message); }
  };

  if (!canAdmin) return (
    <div className="card card-pad" style={{textAlign:'center',color:'var(--slate-400)',padding:40}}>
      <i className="ti ti-lock" style={{fontSize:27,marginBottom:8,display:'block'}}/>
      Admin access required
    </div>
  );

  if (loading) return <LoadingSpinner text="Loading users…"/>;

  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-user-cog"/>User Management:</span>
        <div className="section-actions">
          <button className="primary" onClick={()=>{setF(blank);setModal(true);}}>+ Add User</button>
          <ConnectionStatus/>
        </div>
      </div>
      <ErrorBanner error={error} onRetry={refetch}/>
      {deleteError && <div className="error-banner" style={{marginBottom:16}}><i className="ti ti-alert-circle"/>{deleteError}<button className="xs ghost" style={{marginLeft:'auto'}} onClick={()=>setDeleteError('')}>×</button></div>}

      <div className="card">
        <TableCount t={usTT} noun="users"/>
        <table>
          <thead><tr><SortTh t={usTT} k="username" label="Username"/><SortTh t={usTT} k="name" label="Full Name"/><SortTh t={usTT} k="email" label="Email"/><SortTh t={usTT} k="role" label="Role"/><th style={{width:100}}></th></tr></thead>
          <tbody>
            {usTT.rows.map(u => (
              <tr key={u.id}>
                <td style={{fontFamily:'DM Mono',fontSize:13.5}}>{u.username}</td>
                <td style={{fontWeight:500}}>{u.full_name}</td>
                <td style={{fontSize:13,color:'var(--slate-500)'}}>{u.email || <span style={{color:'var(--slate-300)'}}>—</span>}</td>
                <td><span className={`badge ${u.role==='Admin'?'b-indigo':'b-slate'}`}>{u.role}</span></td>
                <td>
                  <div style={{display:'flex',gap:4}}>
                    <button className="ghost xs" onClick={()=>{setF({...u,password:'',confirm:''});setModal(true);}}><i className="ti ti-edit"/></button>
                    <button className="ghost xs" style={{color:'var(--rose)'}} onClick={()=>handleDelete(u.id)} disabled={deleting || u.id===currentUser?.id}><i className="ti ti-trash"/></button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {modal && (
        <Modal title={f.id ? 'Edit User' : 'Add User'} onClose={()=>setModal(null)}>
          {pwError && <div className="error-banner" style={{marginBottom:12}}><i className="ti ti-alert-circle"/>{pwError}</div>}
          <div className="field"><label htmlFor="user-username">Username</label><input id="user-username" name="username" value={f.username} onChange={e=>setF({...f,username:e.target.value})} placeholder="e.g. j.smith" disabled={!!f.id}/></div>
          <div className="field"><label htmlFor="user-full-name">Full Name</label><input id="user-full-name" name="full_name" value={f.full_name} onChange={e=>setF({...f,full_name:e.target.value})} placeholder="Jane Smith"/></div>
          <div className="field"><label htmlFor="user-email">Email</label><input id="user-email" name="email" type="email" value={f.email} onChange={e=>setF({...f,email:e.target.value})} placeholder="jane@company.com"/>
            <div style={{fontSize:12,color:'var(--slate-400)',marginTop:4}}>Used for password reset emails. Leave blank to disable email resets for this user.</div>
          </div>
          <div className="field"><label htmlFor="user-role">Role</label>
            <select id="user-role" name="role" value={f.role} onChange={e=>setF({...f,role:e.target.value})}>
              <option value="Operator">Operator</option>
              <option value="Admin">Admin</option>
            </select>
          </div>
          <div className="divider"/>
          <div style={{fontSize:13,color:'var(--slate-400)',marginBottom:8}}>{f.id ? 'Leave password blank to keep existing password' : 'Password required for new users'}</div>
          <div className="grid2">
            <div className="field"><label htmlFor="user-password">Password</label><input id="user-password" name="password" type="password" value={f.password} onChange={e=>setF({...f,password:e.target.value})} placeholder="Min 8 characters" autoComplete="new-password"/></div>
            <div className="field"><label htmlFor="user-confirm-password">Confirm Password</label><input id="user-confirm-password" name="confirm_password" type="password" value={f.confirm} onChange={e=>setF({...f,confirm:e.target.value})} autoComplete="new-password"/></div>
          </div>
          <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:8}}>
            <button onClick={()=>setModal(null)}>Cancel</button>
            <button className="primary" onClick={handleSave} disabled={saving||!f.username||!f.full_name}>{saving?'Saving…':'Save User'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
