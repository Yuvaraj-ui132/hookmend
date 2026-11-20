/**
 * src/components/shared/PageHeader.jsx
 * Page header with title, subtitle, and optional InfoTip.
 */
import React from 'react';
import InfoTip from './InfoTip.jsx';

export default function PageHeader({ title, subtitle, helpText }) {
  return (
    <div className="page-header">
      <div>
        <h1 className="page-title">{title}</h1>
        {subtitle && (
          <p className="page-subtitle">
            {subtitle}
            {helpText && (
              <InfoTip label=" ?" tip={helpText} />
            )}
          </p>
        )}
      </div>
    </div>
  );
}
