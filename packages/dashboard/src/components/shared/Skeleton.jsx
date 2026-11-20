/**
 * src/components/shared/Skeleton.jsx
 * Animated skeleton loading placeholder.
 */
import React from 'react';

export default function Skeleton({ lines = 3, width, label = 'Loading…' }) {
  return (
    <div className="skeleton-wrap" role="status" aria-busy="true">
      <span className="sr-only" style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }}>
        {label}
      </span>
      <div aria-hidden="true">
        {Array.from({ length: lines }).map((_, i) => (
          <div
            key={i}
            className="skeleton"
            style={{
              width: width || (i === lines - 1 ? '60%' : '100%'),
              marginBottom: i < lines - 1 ? '0.5rem' : 0,
            }}
          />
        ))}
      </div>
    </div>
  );
}
