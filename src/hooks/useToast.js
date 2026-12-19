import { useContext } from 'react';
import { ToastContext } from '../context/toastContextValue';

const NOOP_TOAST = {
  toasts: [],
  showToast: () => null,
  showSuccess: () => null,
  showError: () => null,
  showWarning: () => null,
  showInfo: () => null,
  dismissToast: () => {},
  clearToasts: () => {},
  requestConfirm: async () => false
};

export function useToast() {
  const ctx = useContext(ToastContext);
  return ctx || NOOP_TOAST;
}

export default useToast;
