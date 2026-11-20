/**
 * src/components/shared/Toast.jsx
 * Toast notification component + useToast hook.
 * info/success: role="status" aria-live="polite"
 * error: role="alert" aria-live="assertive"
 */
import React, { useState, useCallback, useId } from 'react';

export function Toast({ kind = 'info', message, onDismiss }) {
  const isError = kind === 'error';
  return (
    <div
      className={`toast toast-${kind}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
    >
      <span className="toast-message">{message}</span>
      {onDismiss && (
        <button
          className="toast-dismiss"
          onClick={onDismiss}
          aria-label="Dismiss notification"
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="currentColor">
            <path d="M12 4L8 8m0 0L4 12m4-4L4 4m4 4l4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
          </svg>
        </button>
      )}
    </div>
  );
}

let _toastId = 0;

export function useToast() {
  const [toasts, setToasts] = useState([]);

  const addToast = useCallback((message, kind = 'info') => {
    const id = ++_toastId;
    setToasts((prev) => [...prev, { id, message, kind }]);
    if (kind !== 'error') {
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4000);
    }
  }, []);

  const dismiss = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  function ToastContainer() {
    return (
      <div className="toast-container" aria-label="Notifications">
        {toasts.map((t) => (
          <Toast
            key={t.id}
            kind={t.kind}
            message={t.message}
            onDismiss={() => dismiss(t.id)}
          />
        ))}
      </div>
    );
  }

  return { addToast, ToastContainer };
}

export default Toast;
