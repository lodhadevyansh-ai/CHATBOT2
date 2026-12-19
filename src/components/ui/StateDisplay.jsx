import './FeedbackUI.css';

/**
 * Phase 6.8: Standardized Loading, Empty, and Error UI States
 */
export function LoadingState({ message = 'Loading...' }) {
  return (
    <div className="ui-state-box ui-state-loading" role="status" aria-live="polite">
      <span className="ui-state-spinner" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

export function EmptyState({ icon = '📭', title, description = '', actionLabel = '', onAction = null }) {
  return (
    <div className="ui-state-box ui-state-empty">
      {icon && <span className="ui-state-icon" aria-hidden="true">{icon}</span>}
      {title && <h3 className="ui-state-title">{title}</h3>}
      {description && <p className="ui-state-desc">{description}</p>}
      {actionLabel && typeof onAction === 'function' && (
        <button type="button" className="ui-confirm-btn ui-confirm-btn--primary" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export function ErrorState({ message = 'Unable to load data.', onRetry = null, retryLabel = 'Retry' }) {
  return (
    <div className="ui-state-box ui-state-error" role="alert">
      <span className="ui-state-icon" aria-hidden="true">⚠️</span>
      <p className="ui-state-desc">{message}</p>
      {typeof onRetry === 'function' && (
        <button type="button" className="ui-confirm-btn ui-confirm-btn--cancel" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}
