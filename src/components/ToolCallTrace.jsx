import { useState } from 'react';
import {
  getStatusDisplay,
  formatToolDuration,
  normalizeToolTraceList
} from '../utils/toolTraceState';
import './ToolCallTrace.css';

/**
 * Phase 4.4: Compact Real-Time & Historical Tool-Call Trace UI
 *
 * Displays factual, secret-redacted tool execution events for an assistant message.
 * Supports multiple and repeated tool calls, real-time status updates,
 * and persisted conversation history without overwhelming normal chat messages.
 */
export function ToolCallTrace({
  trace = [],
  executionStatus = null,
  terminationReason = null,
  defaultExpanded = false
}) {
  const items = normalizeToolTraceList(trace);
  const hasActiveCall = items.some((i) => i.status === 'running' || i.status === 'requested');
  const [expanded, setExpanded] = useState(defaultExpanded || hasActiveCall);

  if (items.length === 0 && executionStatus !== 'timed_out' && executionStatus !== 'limit_reached') {
    return null;
  }

  const succeededCount = items.filter((i) => i.status === 'succeeded' || i.status === 'completed').length;
  const failedCount = items.filter((i) => ['failed', 'rejected', 'timed_out', 'cancelled'].includes(i.status)).length;

  const summaryLabel = hasActiveCall
    ? `Using tools (${items.length})…`
    : items.length > 0
      ? `Tool activity (${items.length} call${items.length === 1 ? '' : 's'}${failedCount > 0 ? `, ${failedCount} issue${failedCount === 1 ? '' : 's'}` : ''})`
      : executionStatus === 'timed_out'
        ? 'Execution timed out'
        : 'Execution limit reached';

  return (
    <div className="tool-trace-container" aria-label="Tool execution trace">
      <button
        type="button"
        className={`tool-trace-toggle ${hasActiveCall ? 'active' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="tool-trace-toggle-left">
          <span className="tool-trace-icon" aria-hidden="true">🛠️</span>
          <span className="tool-trace-title">{summaryLabel}</span>
          {!hasActiveCall && succeededCount > 0 && failedCount === 0 && (
            <span className="tool-trace-pill status-completed">✓ {succeededCount}</span>
          )}
          {executionStatus === 'timed_out' && (
            <span className="tool-trace-pill status-timed_out">⏱️ Timed out</span>
          )}
          {executionStatus === 'cancelled' && (
            <span className="tool-trace-pill status-cancelled">⏹️ Cancelled</span>
          )}
          {executionStatus === 'limit_reached' && (
            <span className="tool-trace-pill status-rejected">⚠️ Limit reached</span>
          )}
        </span>
        <span className="tool-trace-chevron" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>

      {expanded && (
        <div className="tool-trace-list" role="list">
          {items.map((item, index) => {
            const statusInfo = getStatusDisplay(item.status);
            const durationText = formatToolDuration(item.durationMs);
            return (
              <div
                key={`${item.toolCallId}-${index}`}
                className={`tool-trace-item status-${statusInfo.key}`}
                role="listitem"
              >
                <div className="tool-trace-item-header">
                  <div className="tool-trace-item-name-group">
                    <span className="tool-trace-item-name">{item.toolName}</span>
                    {item.description && (
                      <span className="tool-trace-item-desc">{item.description}</span>
                    )}
                  </div>
                  <div className="tool-trace-item-meta">
                    {durationText && (
                      <span className="tool-trace-duration">{durationText}</span>
                    )}
                    <span className={`tool-trace-status-badge status-${statusInfo.key}`}>
                      <span aria-hidden="true">{statusInfo.icon}</span> {statusInfo.label}
                    </span>
                  </div>
                </div>

                {item.argsSummary && (
                  <div className="tool-trace-detail">
                    <span className="tool-trace-detail-label">Input:</span>{' '}
                    <code className="tool-trace-detail-value">{item.argsSummary}</code>
                  </div>
                )}

                {item.resultSummary && !item.errorMessage && (
                  <div className="tool-trace-detail">
                    <span className="tool-trace-detail-label">Result:</span>{' '}
                    <span className="tool-trace-detail-value">{item.resultSummary}</span>
                  </div>
                )}

                {item.errorMessage && (
                  <div className="tool-trace-error" role="status">
                    {item.errorMessage}
                  </div>
                )}
              </div>
            );
          })}

          {terminationReason && (executionStatus === 'timed_out' || executionStatus === 'limit_reached' || executionStatus === 'cancelled') && (
            <div className="tool-trace-footer-notice">
              Status: <strong>{executionStatus.replace(/_/g, ' ')}</strong> ({terminationReason.replace(/_/g, ' ')})
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ToolCallTrace;
