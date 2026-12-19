import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { ToastContext } from './toastContextValue';
import { ToastContainer } from '../components/ui/ToastContainer';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { enqueueToast } from '../utils/uiFeedback';

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const timersRef = useRef(new Map());

  const [confirmState, setConfirmState] = useState(null);
  const confirmResolverRef = useRef(null);

  const dismissToast = useCallback((id) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const clearToasts = useCallback(() => {
    for (const timer of timersRef.current.values()) {
      clearTimeout(timer);
    }
    timersRef.current.clear();
    setToasts([]);
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const showToast = useCallback(
    (message, { type = 'info', duration, persistent = false } = {}) => {
      if (typeof message !== 'string' || !message.trim()) return null;
      let createdToast = null;

      setToasts((prev) => {
        const next = enqueueToast(prev, { message, type, duration, persistent });
        if (next !== prev && next.length > 0) {
          createdToast = next[next.length - 1];
        }
        return next;
      });

      if (createdToast && !createdToast.persistent && createdToast.duration > 0) {
        const toastId = createdToast.id;
        const timer = setTimeout(() => {
          timersRef.current.delete(toastId);
          setToasts((prev) => prev.filter((t) => t.id !== toastId));
        }, createdToast.duration);
        timersRef.current.set(toastId, timer);
      }

      return createdToast?.id || null;
    },
    []
  );

  const showSuccess = useCallback((message, opts = {}) => showToast(message, { ...opts, type: 'success' }), [showToast]);
  const showError = useCallback((message, opts = {}) => showToast(message, { ...opts, type: 'error' }), [showToast]);
  const showWarning = useCallback((message, opts = {}) => showToast(message, { ...opts, type: 'warning' }), [showToast]);
  const showInfo = useCallback((message, opts = {}) => showToast(message, { ...opts, type: 'info' }), [showToast]);

  /**
   * Opens the accessible ConfirmDialog.
   * - If `onConfirm` is provided in options, executes it inside the dialog (keeping dialog open with inline error on failure).
   * - Resolves to `true` when confirmed (and async onConfirm succeeded), or `false` when cancelled.
   */
  const requestConfirm = useCallback((options = {}) => {
    return new Promise((resolve) => {
      if (confirmResolverRef.current) {
        confirmResolverRef.current(false);
      }
      confirmResolverRef.current = resolve;
      setConfirmState({
        title: options.title || 'Confirm Action',
        description: options.description || '',
        confirmLabel: options.confirmLabel || 'Confirm',
        cancelLabel: options.cancelLabel || 'Cancel',
        destructive: Boolean(options.destructive),
        onConfirm: options.onConfirm || null
      });
    });
  }, []);

  const handleConfirmCancel = useCallback(() => {
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmState(null);
    if (resolve) resolve(false);
  }, []);

  const handleConfirmAccept = useCallback(async () => {
    const action = confirmState?.onConfirm;
    if (typeof action === 'function') {
      // If action throws, ConfirmDialog catches and displays the error while keeping dialog open
      await action();
    }
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmState(null);
    if (resolve) resolve(true);
  }, [confirmState]);

  const value = useMemo(
    () => ({
      toasts,
      showToast,
      showSuccess,
      showError,
      showWarning,
      showInfo,
      dismissToast,
      clearToasts,
      requestConfirm
    }),
    [toasts, showToast, showSuccess, showError, showWarning, showInfo, dismissToast, clearToasts, requestConfirm]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      <ConfirmDialog
        isOpen={Boolean(confirmState)}
        title={confirmState?.title}
        description={confirmState?.description}
        confirmLabel={confirmState?.confirmLabel}
        cancelLabel={confirmState?.cancelLabel}
        destructive={confirmState?.destructive}
        onConfirm={handleConfirmAccept}
        onCancel={handleConfirmCancel}
      />
    </ToastContext.Provider>
  );
}

export default ToastProvider;
