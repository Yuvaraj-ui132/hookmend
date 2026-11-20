/**
 * src/components/shared/Skeleton.jsx
 * Animated skeleton loading placeholder.
 */
import React from 'react';

export default function Skeleton({ lines = 3, width }) {
  return (
    <div className="skeleton-wrap" aria-hidden="true">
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
  );
}
