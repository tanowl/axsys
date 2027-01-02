import React, { useState, useEffect, useRef } from 'react';
import { doors as doorApi } from '../api.js';
import { Modal } from './shared.jsx';
import { useBoardTypes } from '../lib/boardTypes.js';

// Format a number of seconds as a compact human duration: "2d 4h 30m", "45m".
function fmtDuration(totalSecs) {
  const s = Math.max(0, Math.floor(totalSecs));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || !parts.length) parts.push(`${m}m`);
  return parts.join(' ');
}

/**
 * Door Actions modal — Remote Open / timed open / Normally Open / Intraday
 * override / Edit (with Delete). Shared by the Live Monitor's door chips and
 * the Devices & Doors door cards.
 *
 * Stays mounted while the parent owns it (`door` is null → renders nothing) so
 * a timed-open countdown keeps running after the operator closes the dialog.
 *
 * Props:
 *   door          — the selected door, or null when closed
 *   doors         — freshest door list (the modal picks the live row from it)
 *   devices       — controller list (for the online dot + MQTT detection)
 *   schedules     — AXSYS schedules (intraday window options)
 *   isAdmin       — gates the Intraday override, Edit and Delete
 *   onClose       — called when the operator dismisses the dialog
 *   onDoorsChanged(list) — parent refreshes its door list after a change
 */
export default function DoorActionsModal({ door, doors = [], devices = [], schedules = [], isAdmin, onClose, onDoorsChanged }) {
  const bt = useBoardTypes();
  const liveDoor = (door && doors.find(x => Number(x.id) === Number(door.id))) || door;

  // Per-door transient state
  const [unlocking, setUnlocking] = useState(false);
  const [modeBusy,  setModeBusy]  = useState(false);
  const [extDays,   setExtDays]   = useState(0);
  const [extHours,  setExtHours]  = useState(1);
  const [extMins,   setExtMins]   = useState(0);
  const [intraSched, setIntraSched] = useState('');
  const [editing,   setEditing]   = useState(false);
  const [editError, setEditError] = useState('');
  const [boardWarning, setBoardWarning] = useState('');   // saved, but the controller didn't take it
  const [saving,    setSaving]    = useState(false);
  const [deleting,  setDeleting]  = useState(false);
  const [f, setF] = useState({ name:'', device_id:'', door_number:1, authorize_door_id:'', verify_mode:'card', apb_timeout:0, first_card_open:false, multi_card_open:false, unlock_seconds:'' });
  // Timed-open countdown persists across open/close so the door auto-secures.
  const [openTimer, setOpenTimer] = useState(null);

  const doorsRef = useRef(doors);
  doorsRef.current = doors;

  // Reset per-door UI state when a different door is selected.
  useEffect(() => {
    if (!door) return;
    setUnlocking(false);
    setModeBusy(false);
    setExtDays(0); setExtHours(1); setExtMins(0);
    setIntraSched('');
    setEditing(false);
    setEditError('');
    setBoardWarning('');
    if (door.id) {
      setF({
        name: door.name, device_id: door.device_id, door_number: door.door_number,
        authorize_door_id: door.authorize_door_id ?? '',
        unlock_seconds: door.unlock_seconds ?? '',
        verify_mode: door.verify_mode || 'card',
        apb_timeout: door.apb_timeout || 0,
        first_card_open: !!door.first_card_open,
        multi_card_open: !!door.multi_card_open,
      });
    }
  }, [door?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Timed open: hold the door open for the chosen duration, then auto-secure.
  const extTotalSecs = extDays * 86400 + extHours * 3600 + extMins * 60;
  useEffect(() => {
    if (!openTimer) return;
    if (openTimer.remaining <= 0) {
      const d = doorsRef.current.find(x => Number(x.id) === Number(openTimer.doorId));
      if (d) applyMode(d, false);
      setOpenTimer(null);
      return;
    }
    const t = setTimeout(() => setOpenTimer(o => o ? { ...o, remaining: o.remaining - 1 } : o), 1000);
    return () => clearTimeout(t);
  }, [openTimer]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshDoors = async () => {
    try { onDoorsChanged && onDoorsChanged(await doorApi.list()); } catch (_) {}
  };

  // Apply a keep-open state to the board + DB.
  //   open=true, tz=1/omitted → continuous (24/7); open=true, tz=scheduleId → intraday
  const applyMode = async (d, open, tz = null) => {
    setModeBusy(true);
    try {
      await doorApi.setMode(d.id, open, tz);
      await refreshDoors();
    } catch (err) {
      alert(`Failed to set door ${open ? 'open' : 'secure'}: ${err.message}`);
    } finally {
      setTimeout(() => setModeBusy(false), 1200);
    }
  };

  const handleUnlock = async () => {
    setUnlocking(true);
    try {
      await doorApi.unlock(liveDoor.id);
    } catch (err) {
      alert(`Unlock failed: ${err.message}`);
    } finally {
      setTimeout(() => setUnlocking(false), 2000);
    }
  };

  const startTimedOpen = () => {
    const total = extTotalSecs;
    if (total < 1) { alert('Choose an open duration first (minimum 1 minute).'); return; }
    applyMode(liveDoor, true, 1);
    setOpenTimer({ doorId: liveDoor.id, totalSecs: total, remaining: total });
  };
  const cancelTimedOpen = () => {
    applyMode(liveDoor, false);
    setOpenTimer(null);
  };

  // Intraday — a schedule whose active hours hold the door open, reverting to
  // normal access outside them.
  const activeIntra = liveDoor?.keep_open_tz
    ? schedules.find(s => Number(s.id) === Number(liveDoor.keep_open_tz)) : null;

  const controllerOptions = () => bt.withFeature(devices, 'doorPorts', f.device_id);
  const doorDevice = devices.find(d => Number(d.id) === Number(f.device_id));

  const saveEdit = async () => {
    setEditError('');
    setBoardWarning('');
    setSaving(true);
    try {
      const r = await doorApi.update(liveDoor.id, {
        name: f.name, device_id: f.device_id, door_number: f.door_number,
        authorize_door_id: f.authorize_door_id === '' ? null : Number(f.authorize_door_id),
        unlock_seconds: f.unlock_seconds === '' ? null : Number(f.unlock_seconds),
        verify_mode: f.verify_mode,
        apb_timeout: Number(f.apb_timeout) || 0,
        first_card_open: f.first_card_open ? 1 : 0,
        multi_card_open: f.multi_card_open ? 1 : 0,
      });
      await refreshDoors();
      setEditing(false);
      if (r?.board && !r.board.ok) setBoardWarning(`Saved in AXSYS, but the controller didn't take the new settings (${r.board.error}). The door keeps its old ones. When the controller is back online, edit the door and save again.`);
    } catch (err) {
      setEditError(err.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!window.confirm('Delete this door? Any readers and access rules assigned to it will also be removed.')) return;
    setDeleting(true);
    try {
      await doorApi.delete(liveDoor.id);
      await refreshDoors();
      onClose();
    } catch (err) {
      setEditError(err.message || 'Delete failed');
    } finally {
      setDeleting(false);
    }
  };

  if (!door || !liveDoor) return null;

  const dev = devices.find(x => Number(x.id) === Number(liveDoor.device_id));
  const online = dev?.status === 'online';
  // Keep-open / intraday need a board that supports them; until the type list has loaded (or for
  // an unknown controller) assume it does, as before.
  const isC3 = dev && bt.ready ? bt.supports(dev.type, 'keepOpen') : true;

  return (
    <Modal title={editing ? 'Edit Door' : 'Door Actions'} onClose={onClose}>
      <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:16 }}>
        <div className="token-icon" style={{ width:38, height:38, background:'var(--indigo-light)' }}><i className="ti ti-door" style={{ color:'var(--indigo)', fontSize:16 }}/></div>
        <div>
          <div style={{ fontWeight:600, fontSize:14, color:'var(--slate-900)' }}>{liveDoor.name}</div>
          <div style={{ fontSize:13, color:'var(--slate-400)', display:'flex', alignItems:'center', gap:6 }}>
            <span className={`pulse-dot ${online ? 'online' : 'offline'}`} title={online ? 'Controller online' : 'Controller offline'}/>
            {dev?.name || 'Unknown controller'}{liveDoor.door_number ? ` · Door #${liveDoor.door_number}` : ''}
          </div>
        </div>
      </div>

      {boardWarning && <div className="error-banner" style={{ marginBottom:12 }}><i className="ti ti-alert-circle"/>{boardWarning}</div>}

      {editing ? (
        <>
          <div className="field"><label htmlFor="door-modal-name">Door Name</label><input id="door-modal-name" name="name" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="e.g. Main Entry"/></div>
          <div className="grid2">
            <div className="field"><label htmlFor="door-modal-device">Controller</label>
              <select id="door-modal-device" name="device_id" value={f.device_id} onChange={e => setF({ ...f, device_id: Number(e.target.value), door_number:1 })}>
                {controllerOptions().map(d => <option key={d.id} value={d.id}>{d.name} ({d.type})</option>)}
              </select>
            </div>
            <div className="field"><label htmlFor="door-modal-number">Door #</label>
              <select id="door-modal-number" name="door_number" value={f.door_number} onChange={e => setF({ ...f, door_number: Number(e.target.value) })}>
                {Array.from({ length: doorDevice?.door_count || 4 }, (_, i) => i + 1).map(n => <option key={n} value={n}>Door {n}</option>)}
              </select>
            </div>
          </div>
          <div className="field"><label htmlFor="door-modal-unlock">Unlock time (seconds)</label>
            <input id="door-modal-unlock" name="unlock_seconds" type="number" min="1" max="254" step="1" value={f.unlock_seconds} onChange={e => setF({ ...f, unlock_seconds: e.target.value })} placeholder="5"/>
            <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:4 }}>How long the door stays unlocked each time it opens, for every card, fob and phone. Blank = 5 seconds.</div>
          </div>
          {isAdmin && (
            <details className="advanced" style={{ marginTop:10 }}>
              <summary>Advanced — door id</summary>
              <div style={{ paddingTop:8 }}>
                <div className="field" style={{ margin:0 }}><label htmlFor="door-modal-auth">Authorize Door Id</label>
                  <input id="door-modal-auth" name="authorize_door_id" value={f.authorize_door_id} onChange={e => setF({ ...f, authorize_door_id: e.target.value })} placeholder="e.g. 12 (leave blank to auto-use Door #)" inputMode="numeric"/>
                  <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:4 }}>The site-wide door id used for per-door access rules on the board. Leave blank to fall back to Door #.</div>
                </div>
              </div>
            </details>
          )}
          {isAdmin && (
            <details className="advanced" style={{ marginTop:10 }}>
              <summary>Access control</summary>
              <div style={{ paddingTop:8, display:'flex', flexDirection:'column', gap:10 }}>
                <div className="field" style={{ margin:0 }}><label htmlFor="door-modal-verify">Verification mode</label>
                  <select id="door-modal-verify" name="verify_mode" value={f.verify_mode} onChange={e => setF({ ...f, verify_mode: e.target.value })}>
                    <option value="card">Card only</option>
                    <option value="card_pin">Card + PIN</option>
                    <option value="pin">PIN only</option>
                  </select>
                  <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:4 }}>Card-only is the verified default. Card+PIN / PIN need a keypad reader — verify on hardware.</div>
                </div>
                <div className="field" style={{ margin:0 }}><label htmlFor="door-modal-apb">Anti-passback timeout (seconds, 0 = off)</label>
                  <input id="door-modal-apb" name="apb_timeout" type="number" min="0" value={f.apb_timeout} onChange={e => setF({ ...f, apb_timeout: e.target.value })}/>
                </div>
                <label className="check-label"><input type="checkbox" checked={f.first_card_open} onChange={e => setF({ ...f, first_card_open: e.target.checked })}/><span style={{ fontWeight:600, fontSize:13.5 }}>First card opens for the group</span></label>
                <label className="check-label"><input type="checkbox" checked={f.multi_card_open} onChange={e => setF({ ...f, multi_card_open: e.target.checked })}/><span style={{ fontWeight:600, fontSize:13.5 }}>Require multiple cards (two-man rule)</span></label>
              </div>
            </details>
          )}
          {editError && <div className="error-banner" style={{ marginTop:10 }}><i className="ti ti-alert-circle"/>{editError}</div>}
          <div style={{ display:'flex', gap:8, justifyContent:'space-between', marginTop:12 }}>
            <div>
              {isAdmin && (
                <button className="danger sm" onClick={handleDelete} disabled={deleting}><i className="ti ti-trash" style={{ marginRight:5 }}/>{deleting ? 'Deleting…' : 'Delete Door'}</button>
              )}
            </div>
            <div style={{ display:'flex', gap:8 }}>
              <button onClick={() => setEditing(false)}>Cancel</button>
              <button className="primary" onClick={saveEdit} disabled={saving || !f.name || !f.device_id}>{saving ? 'Saving…' : 'Save Door'}</button>
            </div>
          </div>
        </>
      ) : (
        <>
          <button
            className="primary"
            style={{ width:'100%', marginBottom:10, padding:'10px', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}
            disabled={unlocking}
            onClick={() => handleUnlock()}>
            <i className="ti ti-lock-open"/>{unlocking ? 'Opening…' : `Remote Open (${liveDoor.unlock_seconds || 5}s)`}
          </button>

          {isC3 && <>
            <div style={{ border:'1px solid var(--border)', borderRadius:8, padding:10, marginBottom:10 }}>
              <div style={{ fontWeight:600, fontSize:13, color:'var(--slate-600)', marginBottom:6 }}>Open for a duration (timed)</div>
              <div style={{ fontSize:12, color:'var(--slate-400)', marginBottom:8 }}>Hold the door open for up to days/hours/minutes, then auto-secure. Long durations set the controller's Normally Open state and count it down here.</div>
              <div style={{ display:'flex', gap:6, alignItems:'flex-end', flexWrap:'wrap' }}>
                <div className="field" style={{ margin:0 }}><label>Days</label><select value={extDays} onChange={e => setExtDays(Number(e.target.value))}>{Array.from({length:8},(_,i)=>i).map(n => <option key={n} value={n}>{n}</option>)}</select></div>
                <div className="field" style={{ margin:0 }}><label>Hours</label><select value={extHours} onChange={e => setExtHours(Number(e.target.value))}>{Array.from({length:24},(_,i)=>i).map(n => <option key={n} value={n}>{n}</option>)}</select></div>
                <div className="field" style={{ margin:0 }}><label>Minutes</label><select value={extMins} onChange={e => setExtMins(Number(e.target.value))}>{Array.from({length:60},(_,i)=>i).map(n => <option key={n} value={n}>{n}</option>)}</select></div>
                <button
                  className="sm"
                  style={{ borderColor:'var(--indigo)', color:'var(--indigo)', background:'var(--indigo-light)', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}
                  disabled={modeBusy || (openTimer && openTimer.doorId === liveDoor.id)}
                  onClick={startTimedOpen}>
                  <i className="ti ti-timer"/>{modeBusy ? 'Applying…' : `Open ${fmtDuration(extTotalSecs)}`}
                </button>
              </div>
              {openTimer && openTimer.doorId === liveDoor.id && (
                <div style={{ marginTop:8, display:'flex', alignItems:'center', gap:8 }}>
                  <span className="badge b-orange"><i className="ti ti-alarm" style={{ marginRight:4 }}/>Open for {fmtDuration(openTimer.remaining)}</span>
                  <button className="xs ghost" style={{ color:'var(--rose)' }} onClick={cancelTimedOpen}><i className="ti ti-x" style={{ marginRight:4 }}/>Secure now</button>
                </div>
              )}
            </div>

            <div style={{ border:'1px solid var(--border)', borderRadius:8, padding:10, marginBottom:10 }}>
              <div style={{ fontWeight:600, fontSize:13, color:'var(--slate-600)', marginBottom:6 }}>Normally Open</div>
              <div style={{ fontSize:12, color:'var(--slate-400)', marginBottom:8 }}>Holds the door open continuously until you switch it back to Secure (bypasses scheduled access).</div>
              {liveDoor.keep_open && !activeIntra ? (
                <button
                  className="sm"
                  style={{ width:'100%', borderColor:'var(--rose)', color:'var(--rose)', background:'var(--rose-light)', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}
                  disabled={modeBusy}
                  onClick={() => applyMode(liveDoor, false)}>
                  <i className="ti ti-lock"/>{modeBusy ? 'Applying…' : 'Set Secure (close door)'}
                </button>
              ) : (
                <button
                  className="sm"
                  style={{ width:'100%', borderColor:'#ea580c', color:'#ea580c', background:'#fff7ed', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}
                  disabled={modeBusy}
                  onClick={() => applyMode(liveDoor, true, 1)}>
                  <i className="ti ti-unlock"/>{modeBusy ? 'Applying…' : 'Set Normally Open (24/7)'}
                </button>
              )}
            </div>

            {isAdmin && (
              <div style={{ border:'1px solid var(--indigo)', borderRadius:8, padding:10, marginBottom:10, background:'var(--indigo-light)' }}>
                <div style={{ fontWeight:600, fontSize:13, color:'var(--indigo)', marginBottom:6, display:'flex', alignItems:'center', gap:6 }}>
                  <i className="ti ti-calendar-event"/>Intraday (schedule override)
                </div>
                <div style={{ fontSize:12, color:'var(--slate-500)', marginBottom:8 }}>
                  Hold the door open only during the selected schedule's hours — outside that window normal access applies again.
                  Use it for one-off events (e.g. a special opening time) without touching the door's standard schedule.
                </div>
                {activeIntra && (
                  <div style={{ marginBottom:8, display:'flex', alignItems:'center', gap:8 }}>
                    <span className="badge b-orange"><i className="ti ti-calendar-time" style={{ marginRight:4 }}/>Intraday active: {activeIntra.name}</span>
                    <button className="xs ghost" style={{ color:'var(--rose)' }} onClick={() => applyMode(liveDoor, false)}><i className="ti ti-x" style={{ marginRight:4 }}/>Clear</button>
                  </div>
                )}
                <div style={{ display:'flex', gap:6, alignItems:'flex-end', flexWrap:'wrap' }}>
                  <div className="field" style={{ margin:0, flex:1, minWidth:160 }}>
                    <label>Schedule</label>
                    <select value={intraSched} onChange={e => setIntraSched(e.target.value)}>
                      <option value="">Select schedule…</option>
                      {schedules.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </div>
                  <button
                    className="sm"
                    style={{ borderColor:'var(--indigo)', color:'var(--indigo)', background:'#fff', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}
                    disabled={!intraSched || modeBusy}
                    onClick={() => applyMode(liveDoor, true, Number(intraSched))}>
                    <i className="ti ti-play"/>{modeBusy ? 'Applying…' : 'Apply intraday'}
                  </button>
                </div>
              </div>
            )}
          </>}

          <div className="modal-actions">
            <button onClick={onClose}>Close</button>
            {isAdmin && <button className="ghost" onClick={() => setEditing(true)}><i className="ti ti-edit" style={{ marginRight:6 }}/>Edit Door</button>}
          </div>
        </>
      )}
    </Modal>
  );
}
