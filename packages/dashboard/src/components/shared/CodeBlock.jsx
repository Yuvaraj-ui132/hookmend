/**
 * src/components/shared/CodeBlock.jsx
 * Monospace code display with copy button.
 * NEVER renders payload data.
 */
import React, { useState } from 'react';

export default function CodeBlock({ code, language = 'json', label }) {
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    try {
      navigator.clipboard.writeText(typeof code === 'string' ? code : JSON.stringify(code, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore */
    }
  }

  const text = typeof code === 'string' ? code : JSON.stringify(code, null, 2);

  return (
    <div className="code-block-wrap" style={{ position: 'relative', borderRadius: 'var(--radius-sm)', overflow: 'hidden', border: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--surface-2)', padding: '0.35rem 0.75rem', borderBottom: '1px solid var(--border)', fontSize: '0.75rem' }}>
        <span className="text-muted font-mono">{label || language}</span>
        <button
          className="btn btn-ghost btn-sm"
          onClick={handleCopy}
          aria-label="Copy code"
          style={{ padding: '0.15rem 0.5rem', fontSize: '0.7rem' }}
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <pre
        className="font-mono text-xs"
        style={{
          background: 'var(--surface-2)',
          padding: '0.75rem',
          margin: 0,
          overflowX: 'auto',
          maxHeight: '350px',
          color: 'var(--text)',
        }}
      >
        <code>{text}</code>
      </pre>
    </div>
  );
}
