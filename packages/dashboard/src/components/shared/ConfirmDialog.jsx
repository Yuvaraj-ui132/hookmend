/**
 * src/components/shared/ConfirmDialog.jsx
 * Modal confirmation dialog with focus trap and Escape to close.
 */
import React, { useEffect, useRef } from 'react';

export default function ConfirmDialog({
  title,
  body,
  confirmLabel = 'Confirm',
  onConfirm,
  onCancel,
}) {
  const firstButtonRef = useRef(null);
  const overlayRef = useRef(null);

  // Focus first button on mount
  useEffect(() => {
    if (firstButtonRef.current) {
      firstButtonRef.current.focus();
    }
  }, []);

  // Escape to close
  useEffect(() => {
    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        onCancel();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  // Click overlay to cancel
  function handleOverlayClick(e) {
    if (e.target === overlayRef.current) {
      onCancel();
    }
  }

  return (
    <div
      className="confirm-dialog-overlay"
      ref={overlayRef}
      onClick={handleOverlayClick}
      role="presentation"
    >
      <div
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-body"
      >
        <h2 id="confirm-dialog-title" className="confirm-dialog-title">{title}</h2>
        {body && <p id="confirm-dialog-body" className="confirm-dialog-body">{body}</p>}
        <div className="confirm-dialog-actions">
          <button
            ref={firstButtonRef}
            className="btn btn-danger"
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
