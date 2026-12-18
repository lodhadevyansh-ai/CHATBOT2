/**
 * Phase 4.4: Pure Frontend Tool-Call Trace State Helpers
 *
 * Manages real-time tool-call progress events, status badge mapping,
 * duration formatting, and historical trace normalization without global state libraries.
 */

export const STATUS_DISPLAY = Object.freeze({
  requested: { key: 'pending', label: 'Pending', icon: '⏳' },
  pending: { key: 'pending', label: 'Pending', icon: '⏳' },
  running: { key: 'running', label: 'Running', icon: '⚙️' },
  succeeded: { key: 'completed', label: 'Completed', icon: '✅' },
  completed: { key: 'completed', label: 'Completed', icon: '✅' },
  failed: { key: 'failed', label: 'Failed', icon: '❌' },
  rejected: { key: 'rejected', label: 'Rejected', icon: '🚫' },
  cancelled: { key: 'cancelled', label: 'Cancelled', icon: '⏹️' },
  timed_out: { key: 'timed_out', label: 'Timed out', icon: '⏱️' }
});

export function getStatusDisplay(rawStatus) {
  const key = typeof rawStatus === 'string' ? rawStatus.toLowerCase().trim() : 'pending';
  return STATUS_DISPLAY[key] || STATUS_DISPLAY.pending;
}

export function formatToolDuration(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function normalizeToolTraceList(rawTrace) {
  if (!Array.isArray(rawTrace)) return [];
  return rawTrace
    .filter((item) => item && typeof item === 'object' && typeof item.toolName === 'string')
    .map((item, idx) => ({
      toolCallId: String(item.toolCallId || item.id || `tool-${idx + 1}`),
      toolName: String(item.toolName),
      description: typeof item.description === 'string' ? item.description : '',
      status: typeof item.status === 'string' ? item.status : 'completed',
      durationMs: typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? item.durationMs : null,
      argsSummary: typeof item.argsSummary === 'string' ? item.argsSummary : '',
      resultSummary: typeof item.resultSummary === 'string' ? item.resultSummary : '',
      errorCategory: typeof item.errorCategory === 'string' ? item.errorCategory : null,
      errorMessage: typeof item.errorMessage === 'string' ? item.errorMessage : null
    }));
}

/**
 * Pure reducer that applies a single backend `agent:progress` / SSE `progress` event
 * onto an existing `toolTrace` array (preserving multiple and repeated tool calls by `toolCallId`).
 */
export function applyProgressEventToTrace(existingTrace = [], event = null) {
  if (!event || typeof event !== 'object') return existingTrace;
  const list = Array.isArray(existingTrace) ? existingTrace.map((t) => ({ ...t })) : [];

  if (
    event.type === 'tool_requested' ||
    event.type === 'tool_started' ||
    event.type === 'tool_completed' ||
    event.type === 'tool_failed'
  ) {
    const toolCallId = String(event.toolCallId || `${event.toolName || 'tool'}-${list.length + 1}`);
    const idx = list.findIndex((item) => item.toolCallId === toolCallId);
    const defaultStatus =
      event.type === 'tool_requested'
        ? 'requested'
        : event.type === 'tool_started'
          ? 'running'
          : event.type === 'tool_completed'
            ? 'succeeded'
            : 'failed';

    const nextEntry = {
      toolCallId,
      toolName: String(event.toolName || (idx >= 0 ? list[idx].toolName : 'tool')),
      description: typeof event.description === 'string' ? event.description : (idx >= 0 ? list[idx].description : ''),
      status: typeof event.status === 'string' ? event.status : defaultStatus,
      durationMs: typeof event.durationMs === 'number' ? event.durationMs : (idx >= 0 ? list[idx].durationMs : null),
      argsSummary: typeof event.argsSummary === 'string' ? event.argsSummary : (idx >= 0 ? list[idx].argsSummary : ''),
      resultSummary: typeof event.resultSummary === 'string' ? event.resultSummary : (idx >= 0 ? list[idx].resultSummary : ''),
      errorCategory: event.errorCategory !== undefined ? event.errorCategory : (idx >= 0 ? list[idx].errorCategory : null),
      errorMessage: event.errorMessage !== undefined ? event.errorMessage : (idx >= 0 ? list[idx].errorMessage : null)
    };

    if (idx >= 0) {
      list[idx] = nextEntry;
    } else {
      list.push(nextEntry);
    }
    return list;
  }

  // If execution was cancelled or timed out while any tool was still running/requested, mark those entries accurately
  if (event.type === 'execution_cancelled') {
    return list.map((item) =>
      item.status === 'running' || item.status === 'requested'
        ? { ...item, status: 'cancelled', errorMessage: item.errorMessage || 'Execution cancelled by user.' }
        : item
    );
  }

  if (event.type === 'execution_limit_reached' && event.limitType === 'wall_clock') {
    return list.map((item) =>
      item.status === 'running' || item.status === 'requested'
        ? { ...item, status: 'timed_out', errorMessage: item.errorMessage || 'Execution time budget exceeded.' }
        : item
    );
  }

  return list;
}

/**
 * Pure state helper: updates a target assistant message with an incoming real-time progress event.
 */
export function applyExecutionProgressToMessages(messages, messageId, event) {
  if (!Array.isArray(messages) || !messageId || !event) return messages;
  return messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    const nextTrace = applyProgressEventToTrace(msg.toolTrace || [], event);
    const nextStatus =
      event.type === 'execution_cancelled'
        ? 'cancelled'
        : event.type === 'execution_limit_reached'
          ? (event.status || 'limit_reached')
          : event.type === 'execution_completed'
            ? (event.status || 'completed')
            : msg.executionStatus || 'running';
    const nextReason =
      event.terminationReason !== undefined
        ? event.terminationReason
        : msg.terminationReason || null;
    return {
      ...msg,
      toolTrace: nextTrace,
      executionStatus: nextStatus,
      ...(nextReason ? { terminationReason: nextReason } : {})
    };
  });
}

import { api } from '../api/client.js';

/**
 * Sends a server-side cancellation request for a specific active executionId.
 */
export async function cancelActiveExecutionRequest({
  executionId,
  token = null,
  fetchImpl = undefined
} = {}) {
  if (!executionId || typeof executionId !== 'string') {
    return { ok: false, status: 'missing_execution_id' };
  }
  try {
    const data = await api.post(
      `/api/chat/executions/${encodeURIComponent(executionId)}/cancel`,
      undefined,
      { token: token || undefined, ...(fetchImpl ? { fetchImpl } : {}) }
    );
    return {
      ok: true,
      httpStatus: 200,
      ...(data || {})
    };
  } catch (err) {
    if (err?.isNetworkError) {
      return { ok: false, status: 'network_error' };
    }
    return {
      ok: false,
      httpStatus: err?.status || 0,
      error: err?.message || 'Cancellation failed.'
    };
  }
}
