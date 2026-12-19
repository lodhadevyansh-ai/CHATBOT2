import { memo } from 'react';
import './FeedbackUI.css';

const TYPE_META = {
  success: { icon: '✓', label: 'Success' },
  error: { icon: '!', label: 'Error' },
  warning: { icon: '⚠', label: 'Warning' },
  info: { icon: 'i', label: 'Info' }
};

function ToastComponent({ toast, onDismiss }) {
  const meta = TYPE_META[toast.type] || TYPE_META.info;
  const isUrgent = toast.type === 'error';

  return (
    <div
      className={`ui-toast ui-toast--${toast.type}`}
      role={isUrgent ? 'alert' : 'status'}
      aria-live={isUrgent ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <span className="ui-toast-icon" aria-hidden="true">
        {meta.icon}
      </span>
      <div className="ui-toast-body">
        <span className="sr-only">{meta.label}: </span>
        <span className="ui-toast-message">{toast.message}</span>
      </div>
      <button
        type="button"
        className="ui-toast-dismiss"
        onClick={() => onDismiss(toast.id)}
        aria-label={`Dismiss ${meta.label.toLowerCase()} notification`}
        title="Dismiss"
      >
        ✕
      </button>
    </div>
  );
}

export const Toast = memo(ToastComponent);
export default Toast;
