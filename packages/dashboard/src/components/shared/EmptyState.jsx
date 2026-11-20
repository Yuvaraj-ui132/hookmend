/**
 * src/components/shared/EmptyState.jsx
 * Renders a centered empty state with inline SVG illustration, heading, body, and optional action button.
 */
import React from 'react';

export default function EmptyState({ title, body, action }) {
  return (
    <div className="empty-state-box">
      <svg
        role="img"
        aria-label={title || 'Empty'}
        viewBox="0 0 120 80"
        width="120"
        height="80"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="empty-state-illustration"
      >
        {/* Simple geometric illustration: two overlapping rectangles and a circle */}
        <rect x="20" y="30" width="50" height="35" rx="4" fill="var(--surface-2)" stroke="var(--border)" strokeWidth="1.5" />
        <rect x="50" y="20" width="50" height="35" rx="4" fill="var(--surface)" stroke="var(--border)" strokeWidth="1.5" />
        <circle cx="60" cy="52" r="12" fill="var(--surface-2)" stroke="var(--accent)" strokeWidth="1.5" />
        <line x1="56" y1="52" x2="64" y2="52" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="60" y1="48" x2="60" y2="56" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <h3 className="empty-state-title">{title}</h3>
      {body && <p className="empty-state-body">{body}</p>}
      {action && (
        <button className="btn btn-primary" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}
