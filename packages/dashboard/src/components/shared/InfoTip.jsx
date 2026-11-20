/**
 * src/components/shared/InfoTip.jsx
 * Keyboard-accessible tooltip for jargon.
 * Opens on focus/hover, closes on Escape.
 */
import React, { useState, useRef } from 'react';

export default function InfoTip({ label, tip }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);

  function handleKeyDown(e) {
    if (e.key === 'Escape') {
      setOpen(false);
    }
  }

  return (
    <span className="tooltip-wrapper" style={{ position: 'relative', display: 'inline-block' }}>
      <span
        ref={triggerRef}
        className="infotip-trigger"
        tabIndex={0}
        role="button"
        aria-expanded={open}
        aria-label={`Explain: ${label}`}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onKeyDown={handleKeyDown}
        style={{ cursor: 'help', textDecoration: 'underline dotted', display: 'inline' }}
      >
        {label}
      </span>
      {open && (
        <div
          className="infotip-tip"
          role="tooltip"
          style={{
            position: 'absolute',
            bottom: '100%',
            left: 0,
            zIndex: 100,
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius-sm)',
            padding: '0.4rem 0.6rem',
            fontSize: '0.78rem',
            lineHeight: 1.4,
            whiteSpace: 'nowrap',
            boxShadow: 'var(--shadow)',
            color: 'var(--text)',
            minWidth: '180px',
          }}
        >
          {tip}
        </div>
      )}
    </span>
  );
}
