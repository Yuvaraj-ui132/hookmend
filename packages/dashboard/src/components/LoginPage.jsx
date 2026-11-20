/**
 * src/components/LoginPage.jsx — (D43)
 * Asks for admin token at runtime. Never stores to localStorage.
 */

import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext.jsx';
import { REPO_URL } from '../constants.js';

export default function LoginPage() {
  const { login } = useAuth();
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    document.title = 'Hookmend — Sign In';
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!value.trim()) {
      setError('Token is required.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await fetch(
        `${import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000'}/api/stats`,
        { headers: { Authorization: `Bearer ${value.trim()}` } }
      );
      if (res.status === 401) {
        setError('Invalid token. Please check and try again.');
        setLoading(false);
        return;
      }
      setLoading(false);
      login(value.trim(), remember);
    } catch {
      setError('Could not reach the API. Check VITE_API_BASE_URL.');
      setLoading(false);
    }
  }

  return (
    <main className="login-page" aria-label="Login">
      <div className="login-card">
        <h1 className="login-logo">Hookmend</h1>
        <p className="login-sub">Self-healing webhook gateway — catch schema drift before it breaks your app.</p>

        <form onSubmit={handleSubmit} aria-label="Login form">
          <div className="form-group">
            <label className="form-label" htmlFor="token-input">Admin Token</label>
            <input
              id="token-input"
              type="password"
              className="form-input"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Enter your admin token"
              autoComplete="current-password"
              required
            />
          </div>

          <div className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: '.5rem' }}>
            <input
              type="checkbox"
              id="remember-tab"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <label htmlFor="remember-tab" className="form-label" style={{ marginBottom: 0 }}>
              Remember for this tab
            </label>
          </div>

          <p className="text-xs text-muted" style={{ marginBottom: '1rem', lineHeight: 1.5 }}>
            Your token is kept only in memory for this session (or this tab if you tick Remember). It is never sent to third parties or written to localStorage.
          </p>

          {error && <p className="form-error" role="alert">{error}</p>}

          <button
            id="login-btn"
            type="submit"
            className="btn btn-primary w-full"
            style={{ marginTop: '.25rem' }}
            disabled={loading}
          >
            {loading ? 'Connecting…' : 'Sign In'}
          </button>

          <div style={{ marginTop: '1.25rem', textAlign: 'center' }}>
            <a
              href={`${REPO_URL}#quickstart`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-muted"
              style={{ textDecoration: 'underline' }}
            >
              See the quickstart in the README →
            </a>
          </div>
        </form>
      </div>
    </main>
  );
}
