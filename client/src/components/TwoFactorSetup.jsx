// Set up two-step login: scan the QR code with an authenticator app (Microsoft
// Authenticator, Google Authenticator, ...), confirm with its first code, then save the
// backup codes. Used at sign-in (setupToken) and from the account dialog (signed in).
import React, { useEffect, useState } from 'react';
import { twoFactor as tfApi } from '../api.js';

export function BackupCodes({ codes, onDone, doneLabel = 'I have saved these codes' }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch (_) {} };
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([`AXSYS backup codes - each works once\n\n${text}\n`], { type: 'text/plain' }));
    a.download = 'axsys-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div>
      <div style={{ fontWeight:600, fontSize:14, marginBottom:6 }}>Save your backup codes</div>
      <div style={{ fontSize:13, color:'var(--slate-600)', lineHeight:1.5, marginBottom:10 }}>
        If you lose your phone, sign in with one of these instead of a code. Each works once.
        Keep them somewhere safe: they are not shown again.
      </div>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'4px 16px', fontFamily:'DM Mono, monospace', fontSize:14,
        background:'var(--slate-50, #f8fafc)', border:'1px solid var(--border)', borderRadius:8, padding:'10px 14px', marginBottom:10 }}>
        {codes.map(c => <div key={c}>{c}</div>)}
      </div>
      <div style={{ display:'flex', gap:8, marginBottom:14 }}>
        <button type="button" className="sm" onClick={copy}><i className="ti ti-copy"/> {copied ? 'Copied' : 'Copy'}</button>
        <button type="button" className="sm" onClick={download}><i className="ti ti-download"/> Download</button>
      </div>
      <button type="button" className="primary" style={{ width:'100%', padding:10 }} onClick={onDone}>{doneLabel}</button>
    </div>
  );
}

// onDone(result): result is the enable answer ({ backup_codes, token?, user? }).
export default function TwoFactorSetup({ setupToken = null, onDone, onCancel }) {
  const [setup, setSetup] = useState(null);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    tfApi.setup(setupToken).then(setSetup).catch(err => setError(err.message || 'Could not start the setup'));
  }, [setupToken]);

  const confirm = async e => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try { setResult(await tfApi.enable(code.replace(/\s/g, ''), setupToken)); }
    catch (err) { setError(err.message || 'That code is not right'); }
    finally { setBusy(false); }
  };

  if (result) return <BackupCodes codes={result.backup_codes} onDone={() => onDone(result)}/>;

  return (
    <form onSubmit={confirm}>
      <div style={{ fontWeight:600, fontSize:14, marginBottom:6 }}>Set up two-step login</div>
      <div className="tf-setup">
        <ol>
          <li>Open <b>Microsoft Authenticator</b> (or another authenticator app) on your phone.</li>
          <li>Add an account: choose <b>Other account</b> or <b>Scan a QR code</b>, and scan this code.</li>
          <li>Type the 6-digit code the app shows for AXSYS below.</li>
        </ol>
        <div className="tf-qr">
          {setup
            ? <img src={setup.qr} alt="QR code for the authenticator app" width={150} height={150} style={{ imageRendering:'pixelated' }}/>
            : !error && <div style={{ width:150, fontSize:13, color:'var(--slate-400)' }}>Preparing…</div>}
        </div>
        {setup && (
          <div style={{ gridColumn:'1 / -1', fontSize:12, color:'var(--slate-500)' }}>
            Can't scan? Enter this key in the app:{' '}
            <span style={{ fontFamily:'DM Mono, monospace', fontSize:12.5, color:'var(--slate-700)', userSelect:'all', wordBreak:'break-all' }}>{setup.secret}</span>
          </div>
        )}
      </div>
      <div className="field">
        <label htmlFor="tf-setup-code">Code from the app</label>
        <input id="tf-setup-code" name="code" value={code} onChange={e => setCode(e.target.value)}
          inputMode="numeric" autoComplete="one-time-code" placeholder="123 456" maxLength={7} autoFocus/>
      </div>
      {error && <div style={{ color:'var(--rose)', fontSize:13, marginBottom:10 }}>{error}</div>}
      <div style={{ display:'flex', gap:8 }}>
        {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
        <button className="primary" type="submit" style={{ flex:1, padding:10 }} disabled={busy || !setup || code.replace(/\s/g, '').length !== 6}>
          {busy ? 'Checking…' : 'Turn on two-step login'}
        </button>
      </div>
    </form>
  );
}
