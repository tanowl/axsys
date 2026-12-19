import React, { useState, useEffect } from 'react';
import { fmtDateTime, getSiteTz, setSiteTz } from '../lib/siteTime.js';
import { departments as deptApi, settings as settingsApi, backup as backupApi, BASE } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useAuth } from '../context/AuthContext.jsx';
import { ConnectionStatus } from '../components/shared.jsx';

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
