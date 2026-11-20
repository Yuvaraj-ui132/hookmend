/**
 * src/components/shared/ThemeToggle.jsx
 * Toggles data-theme on document.documentElement between 'light' and 'dark'.
 * Persists to localStorage key 'hm_theme' with try/catch.
 * Does not throw when localStorage is unavailable.
 */
import React, { useState, useEffect } from 'react';

function getSystemTheme() {
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
  } catch {
    // ignore
  }
  return 'light';
}

function readStoredTheme() {
  try {
    return localStorage.getItem('hm_theme') || null;
  } catch {
    return null;
  }
}

function writeTheme(theme) {
  try {
    localStorage.setItem('hm_theme', theme);
  } catch {
    // ignore — localStorage may be unavailable
  }
}

export default function ThemeToggle() {
  const [theme, setTheme] = useState(() => {
    return readStoredTheme() || getSystemTheme();
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  function toggle() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    writeTheme(next);
    document.documentElement.setAttribute('data-theme', next);
  }

  const isDark = theme === 'dark';

  return (
    <button
      className="theme-toggle"
      onClick={toggle}
      aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
    >
      {isDark ? (
        // Sun icon
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
          <circle cx="8" cy="8" r="3.5" />
          <line x1="8" y1="1" x2="8" y2="2.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="8" y1="13.5" x2="8" y2="15" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="1" y1="8" x2="2.5" y2="8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="13.5" y1="8" x2="15" y2="8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="3" y1="3" x2="4.1" y2="4.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="11.9" y1="11.9" x2="13" y2="13" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="13" y1="3" x2="11.9" y2="4.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="4.1" y1="11.9" x2="3" y2="13" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      ) : (
        // Moon icon
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
          <path d="M8 1a7 7 0 1 0 7 7A7 7 0 0 0 8 1zm0 1.5a5.5 5.5 0 1 1-5.5 5.5A5.5 5.5 0 0 1 8 2.5z" opacity="0" />
          <path d="M9.5 2a6 6 0 1 1-6 6 6 6 0 0 1 6-6z" opacity="0" />
          <path d="M6 2.5A5.5 5.5 0 1 0 13.5 10 5.5 5.5 0 0 0 6 2.5z" />
        </svg>
      )}
    </button>
  );
}
