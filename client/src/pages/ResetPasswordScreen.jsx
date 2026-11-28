import React, { useState } from 'react';
import { auth as authApi } from '../api.js';

/**
 * Landing page for the emailed password reset link (/?token=...).
 * Asks for a new password, submits it, then returns the user to login.
 */
export default function ResetPasswordScreen({ token }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  const backToLogin = () => {
    // Drop the token from the URL so the app returns to the normal flow.
    window.location.replace(window.location.pathname);
  };

  const submit = async e => {
    e.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match');
      return;
    }
    setLoading(true);
    try {
      await authApi.resetPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(err.message || 'Reset failed — please try again');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-logo">
          <i className="ti ti-lock-access"/>
          <span className="login-logo-text">AXSYS</span>
        </div>
        <div className="login-sub">Choose a new password</div>

        {done ? (
          <div style={{ textAlign:'center' }}>
            <div style={{ fontSize:34, color:'var(--emerald)', marginBottom:10 }}>
              <i className="ti ti-circle-check"/>
            </div>
            <div style={{ fontWeight:600, fontSize:14, marginBottom:6 }}>Password updated</div>
            <div style={{ fontSize:13, color:'var(--slate-600)', lineHeight:1.5, marginBottom:18 }}>
              Your password has been changed. Sign in with your new password.
            </div>
            <button className="primary" style={{ width:'100%', padding:10 }} onClick={backToLogin}>
              Back to login
            </button>
          </div>
        ) : (
          <form onSubmit={submit}>
            <div className="field">
              <label htmlFor="reset-password">New password</label>
              <div style={{ position:'relative' }}>
                <input
                  id="reset-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="Min 8 characters"
                  autoComplete="new-password"
                  autoFocus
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
            <div className="field">
              <label htmlFor="reset-confirm">Confirm new password</label>
              <input
                id="reset-confirm"
                name="confirm"
                type={showPassword ? 'text' : 'password'}
                value={confirm}
                onChange={e => setConfirm(e.target.value)}
                placeholder="Repeat password"
                autoComplete="new-password"
              />
            </div>

            {error && (
              <div style={{
                color:'var(--rose)', fontSize:13, marginBottom:12,
                background:'var(--rose-light)', padding:'8px 12px', borderRadius:6,
              }}>
                {error}
              </div>
            )}

            <button
              className="primary"
              type="submit"
              style={{ width:'100%', padding:10 }}
              disabled={loading || !password || !confirm}
            >
              {loading ? 'Saving…' : 'Set new password'}
            </button>

            <div style={{ textAlign:'center', marginTop:12 }}>
              <button
                type="button"
                onClick={backToLogin}
                style={{ background:'none', border:'none', cursor:'pointer', color:'var(--indigo)', fontSize:13, padding:0 }}
              >
                Back to login
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
