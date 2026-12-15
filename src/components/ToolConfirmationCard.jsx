import { useState } from 'react';
import { isConfirmationExpired } from '../utils/confirmationState';
import './ToolCallTrace.css';

/**
 * Phase 4.7: Compact Human-in-the-Loop Tool Confirmation Card
 *
 * Rendered ONLY when the backend returns a valid confirmation request for a
 * side-effecting tool. Displays tool name, description, why confirmation is required,
 * redacted argument preview, expiration, and single-submit Approve/Deny actions.
 */
export function ToolConfirmationCard({
  confirmation = null,
  onDecision = null
}) {
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState(null);

  if (!confirmation || typeof confirmation !== 'object' || !confirmation.approvalId) {
    return null;
  }

  const expired = isConfirmationExpired(confirmation);
  const effectiveStatus = expired ? 'EXPIRED' : (confirmation.status || 'PENDING');
  const isPending = effectiveStatus === 'PENDING';

  const handleAction = async (decision) => {
    if (!isPending || submitting || typeof onDecision !== 'function') return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await onDecision(confirmation.approvalId, decision);
      if (res && !res.ok && res.error) {
        setErrorText(res.error);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tool-trace-container" role="region" aria-label={`Tool confirmation for ${confirmation.toolName}`}>
      <div className="tool-trace-toggle" style={{ cursor: 'default' }}>
        <span className="tool-trace-toggle-left">
          <span aria-hidden="true">🔐</span>
          <span className="tool-trace-title">
            Action Confirmation: <code>{confirmation.toolName}</code>
          </span>
          {effectiveStatus === 'PENDING' && <span className="tool-trace-status-badge status-running">Pending approval</span>}
          {effectiveStatus === 'APPROVED' && <span className="tool-trace-status-badge status-completed">Approved</span>}
          {effectiveStatus === 'DENIED' && <span className="tool-trace-status-badge status-rejected">Denied</span>}
          {effectiveStatus === 'EXPIRED' && <span className="tool-trace-status-badge status-timed_out">Expired</span>}
          {effectiveStatus === 'CANCELLED' && <span className="tool-trace-status-badge status-cancelled">Cancelled</span>}
        </span>
      </div>

      <div className="tool-trace-list">
        {confirmation.description && (
          <div className="tool-trace-detail">{confirmation.description}</div>
        )}
        {confirmation.confirmationDescription && (
          <div className="tool-trace-detail">
            <span className="tool-trace-detail-label">Why confirmation is required:</span>{' '}
            <span>{confirmation.confirmationDescription}</span>
          </div>
        )}
        {confirmation.argsPreview && (
          <div className="tool-trace-detail">
            <span className="tool-trace-detail-label">Exact action preview:</span>{' '}
            <code className="tool-trace-detail-value">{confirmation.argsPreview}</code>
          </div>
        )}
        <div className="tool-trace-footer-notice">
          Approving authorizes <strong>only this exact action</strong> (expires {confirmation.expiresAt ? new Date(confirmation.expiresAt).toLocaleTimeString() : 'soon'}).
        </div>

        {errorText && (
          <div className="tool-trace-error" role="alert">{errorText}</div>
        )}

        {isPending && (
          <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
            <button
              type="button"
              className="tool-trace-pill status-completed"
              style={{ border: '1px solid rgba(16,185,129,0.4)', cursor: submitting ? 'not-allowed' : 'pointer' }}
              disabled={submitting}
              onClick={() => handleAction('approve')}
            >
              {submitting ? 'Submitting…' : 'Approve'}
            </button>
            <button
              type="button"
              className="tool-trace-pill status-rejected"
              style={{ border: '1px solid rgba(239,68,68,0.4)', cursor: submitting ? 'not-allowed' : 'pointer' }}
              disabled={submitting}
              onClick={() => handleAction('deny')}
            >
              Deny
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default ToolConfirmationCard;
