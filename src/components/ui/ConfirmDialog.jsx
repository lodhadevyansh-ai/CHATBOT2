import { useState, useEffect, useId, useCallback } from 'react';
import { Modal } from './Modal';
import { normalizeUiError } from '../../utils/uiFeedback';
import './FeedbackUI.css';

/**
 * Phase 6.8: Reusable Accessible Confirmation Dialog
 * Built on Phase 6.6 shared Modal with async loading, duplicate-submit guard,
 * destructive styling, and inline error retention on failure.
 */
export function ConfirmDialog({
  isOpen,
  title = 'Confirm Action',
  description = '',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
  onCancel
}) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (isOpen) {
      setIsSubmitting(false);
      setErrorMessage('');
    }
  }, [isOpen]);

  const handleClose = useCallback(() => {
    if (isSubmitting) return;
    if (typeof onCancel === 'function') onCancel();
  }, [isSubmitting, onCancel]);

  const handleConfirmClick = useCallback(async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      if (typeof onConfirm === 'function') {
        await onConfirm();
      }
    } catch (err) {
      setErrorMessage(normalizeUiError(err, 'Operation failed. Please try again.') || 'Operation failed.');
      setIsSubmitting(false);
      return;
    }
    setIsSubmitting(false);
  }, [isSubmitting, onConfirm]);

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      labelledBy={titleId}
      describedBy={description ? descId : undefined}
      closeOnEscape={!isSubmitting}
      closeOnBackdrop={!isSubmitting}
      overlayClassName="ui-confirm-overlay"
      containerClassName="ui-confirm-card"
    >
      <div className="ui-confirm-header">
        <h2 id={titleId} className="ui-confirm-title">
          {title}
        </h2>
        <button
          type="button"
          className="ui-confirm-close"
          onClick={handleClose}
          disabled={isSubmitting}
          aria-label="Close confirmation dialog"
          title="Close"
        >
          ✕
        </button>
      </div>

      {description && (
        <p id={descId} className="ui-confirm-desc">
          {description}
        </p>
      )}

      {errorMessage && (
        <div className="ui-confirm-error" role="alert">
          ⚠️ {errorMessage}
        </div>
      )}

      <div className="ui-confirm-actions">
        <button
          type="button"
          className="ui-confirm-btn ui-confirm-btn--cancel"
          onClick={handleClose}
          disabled={isSubmitting}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className={`ui-confirm-btn ${destructive ? 'ui-confirm-btn--destructive' : 'ui-confirm-btn--primary'}`}
          onClick={handleConfirmClick}
          disabled={isSubmitting}
        >
          {isSubmitting ? 'Processing...' : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

export default ConfirmDialog;
