import React, { createContext, useContext, useState, useCallback } from 'react';
import { auth as authApi, setToken, getToken } from '../api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  // Rehydrate from localStorage on first load. Only trust a cached user if
  // the matching token is still present — otherwise the app shell renders and
  // every API call fails with 401 (and the request helper would reload in a
  // loop). A user record without a token means the session expired.
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      if (!localStorage.getItem('axsys_token')) return null;
      const stored = localStorage.getItem('axsys_user');
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });

  const [loginError, setLoginError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  // Keep the session from a sign-in answer { token, user }.
  const completeLogin = useCallback(data => {
    setToken(data.token);
    localStorage.setItem('axsys_user', JSON.stringify(data.user));
    setCurrentUser(data.user);
  }, []);

  // Returns true when signed in, { step: 'mfa', mfaToken } when a code from the
  // authenticator app is needed, { step: 'setup', setupToken } when two-step login
  // must be set up first, or false on failure (loginError says why).
  const login = useCallback(async (username, password) => {
    setLoginError('');
    setLoginLoading(true);
    try {
      const data = await authApi.login(username, password);
      if (data && data.mfa_required) return { step: 'mfa', mfaToken: data.mfa_token };
      if (data && data.mfa_setup_required) return { step: 'setup', setupToken: data.setup_token };
      if (!data || !data.token) {
        setLoginError('Login failed — please try again');
        return false;
      }
      completeLogin(data);
      return true;
    } catch (err) {
      setLoginError(err.message || 'Login failed');
      return false;
    } finally {
      setLoginLoading(false);
    }
  }, [completeLogin]);

  const logout = useCallback(async () => {
    try { await authApi.logout(); } catch (_) {}
    setToken(null);
    localStorage.removeItem('axsys_user');
    setCurrentUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ currentUser, login, completeLogin, logout, loginError, loginLoading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
