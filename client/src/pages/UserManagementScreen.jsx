import React, { useState } from 'react';
import { useTableTools, SortTh, TableCount } from '../components/TableTools.jsx';
import { sysUsers as sysUsersApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useAuth } from '../context/AuthContext.jsx';
import { Modal, LoadingSpinner, ErrorBanner, ConnectionStatus } from '../components/shared.jsx';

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

  const handleReset2fa = async u => {
    setDeleteError('');
    if (!window.confirm(`Reset two-step login for ${u.username}? Use this when their phone is lost. Until they set it up again their password alone signs them in, unless this site requires two-step login, in which case they set it up at their next sign-in.`)) return;
    try { await sysUsersApi.reset2fa(u.id); refetch(); }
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
          <thead><tr><SortTh t={usTT} k="username" label="Username"/><SortTh t={usTT} k="name" label="Full Name"/><SortTh t={usTT} k="email" label="Email"/><SortTh t={usTT} k="role" label="Role"/><th>Two-step</th><th style={{width:130}}></th></tr></thead>
          <tbody>
            {usTT.rows.map(u => (
              <tr key={u.id}>
                <td style={{fontFamily:'DM Mono',fontSize:13.5}}>{u.username}</td>
                <td style={{fontWeight:500}}>{u.full_name}</td>
                <td style={{fontSize:13,color:'var(--slate-500)'}}>{u.email || <span style={{color:'var(--slate-300)'}}>—</span>}</td>
                <td><span className={`badge ${u.role==='Admin'?'b-indigo':'b-slate'}`}>{u.role}</span></td>
                <td>{u.totp_enabled ? <span className="badge b-emerald"><i className="ti ti-shield-check"/> On</span> : <span className="badge b-slate">Off</span>}</td>
                <td>
                  <div style={{display:'flex',gap:4}}>
                    {!!u.totp_enabled && <button className="ghost xs" title="Reset two-step login (lost phone)" onClick={()=>handleReset2fa(u)}><i className="ti ti-shield-x"/></button>}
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
