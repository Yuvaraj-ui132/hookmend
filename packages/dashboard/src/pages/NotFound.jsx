/**
 * src/pages/NotFound.jsx — 404 page
 */
import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';

export default function NotFound() {
  useEffect(() => {
    document.title = 'Hookmend — Not Found';
  }, []);

  return (
    <div className="not-found-page">
      <svg
        viewBox="0 0 100 60"
        width="150"
        height="90"
        role="img"
        aria-label="Page not found"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <rect x="10" y="10" width="80" height="40" rx="6" stroke="var(--border)" strokeWidth="2" />
        <line x1="10" y1="22" x2="90" y2="22" stroke="var(--border)" strokeWidth="1.5" />
        <circle cx="20" cy="16" r="2.5" fill="var(--danger)" />
        <circle cx="28" cy="16" r="2.5" fill="var(--warning)" />
        <circle cx="36" cy="16" r="2.5" fill="var(--success)" />
        <text x="50" y="40" textAnchor="middle" fontSize="14" fill="var(--text-muted)" fontFamily="system-ui">
          404
        </text>
      </svg>
      <div className="not-found-code">404</div>
      <div className="not-found-title">Page not found</div>
      <p className="not-found-body">The page you're looking for doesn't exist.</p>
      <Link to="/" className="btn btn-primary" style={{ marginTop: '0.5rem' }}>
        Go to Overview
      </Link>
    </div>
  );
}
