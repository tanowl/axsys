import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { auth as authApi } from '../api.js';
import TwoFactorSetup from '../components/TwoFactorSetup.jsx';

export default function LoginScreen() {
  const { login, completeLogin, loginError, loginLoading } = useAuth();
  // Second step after the password: { step: 'mfa', mfaToken } or { step: 'setup', setupToken }.
  const [pending, setPending] = useState(null);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);

  // Remember the username across refreshes so a failed attempt isn't lost.
  // The password is deliberately kept only in component state (never stored).
  const [username, setUsername] = useState(() => sessionStorage.getItem('axsys_username') || '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [resetMsg, setResetMsg] = useState('');
  const [resetError, setResetError] = useState('');

  const submit = async e => {
    e.preventDefault();
    if (!username || !password) return;
    setCodeError('');
    const ok = await login(username, password);
    if (ok && ok.step) { setPending(ok); setPassword(''); setCode(''); setCodeError(''); return; }
    if (ok) sessionStorage.removeItem('axsys_username');
    else sessionStorage.setItem('axsys_username', username);
  };

  const backToPassword = () => { setPending(null); setCode(''); setCodeError(''); };

  const submitCode = async e => {
    e.preventDefault();
    setCodeError('');
    setCodeBusy(true);
    try {
      const data = await authApi.loginMfa(pending.mfaToken, code.trim());
      sessionStorage.removeItem('axsys_username');
      completeLogin(data);
    } catch (err) {
      if (/expired/i.test(err.message || '')) backToPassword();
      setCodeError(err.message || 'That code is not right');
    } finally {
      setCodeBusy(false);
    }
  };

  const card = (body, wide = false) => (
    <div className="login-wrap">
      <div className={`login-card${wide ? ' wide' : ''}`}>
        <div className="login-logo">
          <i className="ti ti-lock-access"/>
          <span className="login-logo-text">AXSYS</span>
        </div>
        <div className="login-sub">Access Control Management System</div>
        {body}
      </div>
    </div>
  );

  if (pending && pending.step === 'setup') return card(<>
    <div style={{ fontSize:13, color:'var(--slate-600)', marginBottom:10, background:'var(--indigo-light)', padding:'6px 10px', borderRadius:6, lineHeight:1.4 }}>
      This site requires two-step login. Set it up once; after that you sign in with your password and a code from your phone.
    </div>
    <TwoFactorSetup setupToken={pending.setupToken} onCancel={backToPassword}
      onDone={data => { sessionStorage.removeItem('axsys_username'); completeLogin(data); }}/>
  </>, true);

  if (pending && pending.step === 'mfa') return card(
    <form onSubmit={submitCode}>
      <div style={{ fontSize:13.5, color:'var(--slate-600)', marginBottom:12, lineHeight:1.5 }}>
        Open <b>Microsoft Authenticator</b> on your phone and enter the 6-digit code for AXSYS.
      </div>
      <div className="field">
        <label htmlFor="login-code">Code</label>
        <input id="login-code" name="code" value={code} onChange={e => setCode(e.target.value)}
          inputMode="numeric" autoComplete="one-time-code" placeholder="123 456" autoFocus/>
        <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:4 }}>Lost your phone? Enter one of your backup codes instead.</div>
      </div>
      {codeError && (
        <div style={{ color:'var(--rose)', fontSize:13, marginBottom:12, background:'var(--rose-light)', padding:'8px 12px', borderRadius:6 }}>{codeError}</div>
      )}
      <button className="primary" type="submit" style={{ width:'100%', padding:10 }} disabled={codeBusy || !code.trim()}>
        {codeBusy ? 'Checking…' : 'Sign In'}
      </button>
      <div style={{ textAlign:'center', marginTop:12 }}>
        <button type="button" onClick={backToPassword}
          style={{ background:'none', border:'none', cursor:'pointer', color:'var(--indigo)', fontSize:13, padding:0 }}>
          Back
        </button>
      </div>
    </form>
  );

  const sendReset = async () => {
    setResetMsg('');
    setResetError('');
    const identifier = resetIdentifier.trim();
    if (!identifier) return;
    setResetLoading(true);
    try {
      await authApi.forgotPassword(identifier);
      setResetMsg('If that account exists, a reset link has been sent to its email address.');
    } catch (err) {
      setResetError(err.message || 'Something went wrong — try again later');
    } finally {
      setResetLoading(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-logo">
          <i className="ti ti-lock-access"/>
          <span className="login-logo-text">AXSYS</span>
        </div>
        <div className="login-sub">Access Control Management System</div>

        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="login-username">Username</label>
            <input
              id="login-username"
              name="username"
              value={username}
              onChange={e => {
                setUsername(e.target.value);
                sessionStorage.setItem('axsys_username', e.target.value);
              }}
              placeholder="username"
              autoComplete="username"
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <div style={{ position:'relative' }}>
              <input
                id="login-password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="current-password"
                style={{ paddingRight: 38 }}
              />
              <button
                type="button"
                onClick={() => setShowPassword(s => !s)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                title={showPassword ? 'Hide password' : 'Show password'}
                style={{
                  position:'absolute', right:6, top:'50%', transform:'translateY(-50%)',
                  background:'none', border:'none', cursor:'pointer', color:'var(--slate-400)',
                  padding:'4px 6px', fontSize:14, lineHeight:1,
                }}
              >
                <i className={`ti ${showPassword ? 'ti-eye-off' : 'ti-eye'}`}/>
              </button>
            </div>
          </div>

          <div style={{ textAlign:'right', marginTop:-6, marginBottom:14 }}>
            <button
              type="button"
              onClick={() => setShowReset(s => !s)}
              style={{ background:'none', border:'none', cursor:'pointer', color:'var(--indigo)', fontSize:13, padding:0 }}
            >
              Forgot password?
            </button>
          </div>

          {showReset && (
            <div style={{
              background:'var(--indigo-light)', border:'1px solid rgba(79,70,229,.2)',
              borderRadius:8, padding:'10px 12px', marginBottom:14,
            }}>
              <div style={{ fontWeight:600, fontSize:13.5, marginBottom:4 }}>Password reset</div>
              <div style={{ fontSize:13, color:'var(--slate-600)', lineHeight:1.5, marginBottom:8 }}>
                Enter your username or the email address on your account and we'll email you a link to
                reset your password.
              </div>
              <div className="field" style={{ marginBottom:8 }}>
                <input
                  id="reset-identifier"
                  name="reset_identifier"
                  value={resetIdentifier}
                  onChange={e => { setResetIdentifier(e.target.value); setResetMsg(''); setResetError(''); }}
                  placeholder="username or email"
                  autoComplete="username"
                />
              </div>
              {resetError && (
                <div style={{ color:'var(--rose)', fontSize:13, marginBottom:8 }}>{resetError}</div>
              )}
              {resetMsg && (
                <div style={{ color:'var(--emerald)', fontSize:13, marginBottom:8, lineHeight:1.4 }}>{resetMsg}</div>
              )}
              <button
                type="button"
                className="primary"
                onClick={sendReset}
                disabled={resetLoading || !resetIdentifier.trim()}
                style={{ padding:'6px 10px', fontSize:13 }}
              >
                {resetLoading ? 'Sending…' : 'Send reset link'}
              </button>
            </div>
          )}

          {(loginError || codeError) && (
            <div style={{ color:'var(--rose)', fontSize:13, marginBottom:12, background:'var(--rose-light)', padding:'8px 12px', borderRadius:6 }}>
              {loginError || codeError}
            </div>
          )}

          <button
            className="primary"
            type="submit"
            style={{ width:'100%', padding:10 }}
            disabled={loginLoading || !username || !password}
          >
            {loginLoading ? 'Signing in…' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
}
