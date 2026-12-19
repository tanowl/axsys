// "Two-step login" dialog for the signed-in user: turn it on, replace backup codes, turn it off.
import React, { useState } from 'react';
import { twoFactor as tfApi } from '../api.js';
import { useApi } from '../hooks/useApi.js';
import { Modal } from './shared.jsx';
import TwoFactorSetup, { BackupCodes } from './TwoFactorSetup.jsx';

export default function TwoFactorModal({ onClose }) {
  const { data: st, loading, error, refetch } = useApi(() => tfApi.status(), []);
  const [mode, setMode] = useState(null);       // null | 'setup' | 'codes' | 'off'
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [newCodes, setNewCodes] = useState(null);
  const [notice, setNotice] = useState('');

  const withCode = async (fn, after) => {
    setErr(''); setBusy(true);
    try { after(await fn(code.trim())); setCode(''); }
    catch (e) { setErr(e.message || 'That code is not right'); }
    finally { setBusy(false); }
  };

  const codeField = (label, action, run) => (
    <form onSubmit={e => { e.preventDefault(); run(); }}>
      <div className="field">
        <label htmlFor="tf-code">{label}</label>
        <input id="tf-code" value={code} onChange={e => setCode(e.target.value)} inputMode="numeric"
          autoComplete="one-time-code" placeholder="123 456" autoFocus/>
      </div>
      {err && <div style={{ color:'var(--rose)', fontSize:13, marginBottom:10 }}>{err}</div>}
      <div style={{ display:'flex', gap:8 }}>
        <button type="button" onClick={() => { setMode(null); setErr(''); setCode(''); }}>Cancel</button>
        <button className="primary" type="submit" style={{ flex:1 }} disabled={busy || !code.trim()}>{busy ? 'Checking…' : action}</button>
      </div>
    </form>
  );

  let body;
  if (loading || !st) body = error ? <div style={{ color:'var(--rose)' }}>{error}</div> : <div style={{ color:'var(--slate-400)' }}>Loading…</div>;
  else if (newCodes) body = <BackupCodes codes={newCodes} doneLabel="Done" onDone={() => { setNewCodes(null); refetch(); }}/>;
  else if (mode === 'setup') body = (
    <TwoFactorSetup onCancel={() => setMode(null)} onDone={() => { setMode(null); setNotice('Two-step login is on.'); refetch(); }}/>
  );
  else if (mode === 'codes') body = codeField('Code from your authenticator app', 'Make new backup codes',
    () => withCode(tfApi.backupCodes, r => { setMode(null); setNewCodes(r.backup_codes); }));
  else if (mode === 'off') body = codeField('Code from your authenticator app (or a backup code)', 'Turn off two-step login',
    () => withCode(tfApi.disable, () => { setMode(null); setNotice('Two-step login is off.'); refetch(); }));
  else body = (
    <div>
      <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:12 }}>
        <i className={`ti ${st.enabled ? 'ti-shield-check' : 'ti-shield'}`} style={{ fontSize:26, color: st.enabled ? 'var(--emerald)' : 'var(--slate-400)' }}/>
        <div>
          <div style={{ fontWeight:600 }}>{st.enabled ? 'Two-step login is on' : 'Two-step login is off'}</div>
          <div style={{ fontSize:13, color:'var(--slate-500)' }}>
            {st.enabled
              ? `You sign in with your password and a code from your phone. ${st.backup_codes_left} backup code${st.backup_codes_left === 1 ? '' : 's'} left.`
              : 'Add a code from Microsoft Authenticator (or another authenticator app) to your password.'}
          </div>
        </div>
      </div>
      {notice && <div style={{ color:'var(--emerald)', fontSize:13, marginBottom:10 }}>{notice}</div>}
      {st.required && <div style={{ fontSize:12.5, color:'var(--slate-500)', marginBottom:10 }}>This site requires two-step login for every user.</div>}
      <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
        {!st.enabled && <button className="primary" onClick={() => { setNotice(''); setMode('setup'); }}>Set up two-step login</button>}
        {st.enabled && <button onClick={() => { setNotice(''); setMode('codes'); }}><i className="ti ti-key"/> New backup codes</button>}
        {st.enabled && !st.required && <button style={{ color:'var(--rose)' }} onClick={() => { setNotice(''); setMode('off'); }}>Turn off</button>}
        <button className="ghost" style={{ marginLeft:'auto' }} onClick={onClose}>Close</button>
      </div>
    </div>
  );

  return <Modal title="Two-step login" onClose={onClose}>{body}</Modal>;
}
