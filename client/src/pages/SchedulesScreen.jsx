import React, { useState } from 'react';
import { useTableTools, SortTh, TableCount } from '../components/TableTools.jsx';
import { schedules as schedApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { Modal, LoadingSpinner, ErrorBanner, ConnectionStatus, DAYS } from '../components/shared.jsx';
import { summarizeDays } from '../lib/scheduleSummary.js';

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

const SCHED_DOT = { indigo:'#4f46e5', emerald:'#10b981', amber:'#f59e0b', sky:'#0ea5e9', violet:'#8b5cf6', rose:'#f43f5e' };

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
