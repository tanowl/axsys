import React, { useState } from 'react';
import { useTableTools, SortTh, TableCount } from '../components/TableTools.jsx';
import { devices as devApi, doors as doorApi, readers as readerApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { Modal, LoadingSpinner, ErrorBanner, ConnectionStatus } from '../components/shared.jsx';
import { useBoardTypes } from '../lib/boardTypes.js';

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

  // Reader ports live on controllers with door ports; a reader must sit on a door that
  // belongs to the controller it is wired to.
  const bt = useBoardTypes();
  const controllers = bt.withFeature(devices, 'doorPorts');
  const controllerOptions = () => bt.withFeature(devices, 'doorPorts', f.device_id);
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
      <div style={{color:'var(--slate-400)',fontSize:13.5,marginBottom:20}}>Readers are wired to a ZKTeco C3 controller and control one of its doors.</div>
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
        <div style={{fontSize:12,color:'var(--slate-400)',marginTop:6}}>The door list shows only doors wired to the selected controller — a reader must be linked to a door on its own controller.</div>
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
