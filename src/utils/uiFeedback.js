/**
 * Phase 6.8: Pure helpers for API error normalization, toast deduplication,
 * and safe user-facing feedback messages.
 */

export const TOAST_DEFAULTS = Object.freeze({
  MAX_VISIBLE: 5,
  DEDUPE_WINDOW_MS: 3000,
  DURATION_BY_TYPE: {
    success: 4000,
    info: 4500,
    warning: 5500,
    error: 6500
  }
});

/**
 * Normalizes an Error / ApiError into a safe, user-friendly message.
 * - Returns null for intentional user cancellations (AbortError / isAborted) so no false error appears.
 * - Preserves safe backend error messages while stripping stack traces, HTML, and credentials.
 */
export function normalizeUiError(err, fallback = 'Request failed. Please try again.') {
  if (!err) return fallback;

  if (err?.name === 'AbortError' || err?.isAborted || err?.aborted || err?.code === 'ABORTED') {
    return null;
  }

  const status = Number(err?.status || err?.statusCode || 0);
  const code = String(err?.code || '').toUpperCase();
  const rawMsg = typeof err?.message === 'string' ? err.message.trim() : '';

  if (err?.isNetworkError || code === 'NETWORK_ERROR') {
    return 'Unable to reach the server. Check your connection and try again.';
  }
  if (err?.isTimeout || status === 408 || code === 'TIMEOUT') {
    return 'The request timed out. Please try again.';
  }
  if (status === 401) {
    return rawMsg && rawMsg.length <= 200 ? rawMsg : 'Your session has expired. Please log in again.';
  }
  if (status === 403) {
    return rawMsg && rawMsg.length <= 200 ? rawMsg : 'You do not have permission to perform this action.';
  }
  if (status === 404) {
    return rawMsg && rawMsg.length <= 200 ? rawMsg : 'The requested resource was not found.';
  }
  if (status === 413 || code === 'PAYLOAD_TOO_LARGE' || code === 'FILE_TOO_LARGE') {
    return 'The uploaded file is too large. Please choose a smaller file.';
  }
  if (status === 429 || code === 'RATE_LIMIT' || code === 'RATE_LIMITED') {
    return rawMsg && rawMsg.length <= 200 ? rawMsg : 'Too many requests. Please wait a moment and try again.';
  }
  if (status === 503 || code === 'PROVIDER_UNAVAILABLE' || code === 'CIRCUIT_OPEN') {
    return rawMsg && rawMsg.length <= 200 ? rawMsg : 'Service is temporarily unavailable. Please try again shortly.';
  }

  const looksUnsafe =
    !rawMsg ||
    rawMsg.length > 260 ||
    /<html/i.test(rawMsg) ||
    /\bat\s+\S+\s*\(/.test(rawMsg) ||
    /\b(?:sk|gsk|AIza)[A-Za-z0-9_-]{8,}\b/.test(rawMsg) ||
    /Bearer\s+[A-Za-z0-9._-]{8,}/i.test(rawMsg);

  if (!looksUnsafe) {
    return rawMsg;
  }

  return fallback;
}

/**
 * Adds a toast to the queue while preventing duplicate notifications of the same
 * (type, message) within `dedupeWindowMs` and bounding max visible items.
 */
export function enqueueToast(currentList = [], incoming, {
  now = Date.now(),
  dedupeWindowMs = TOAST_DEFAULTS.DEDUPE_WINDOW_MS,
  maxVisible = TOAST_DEFAULTS.MAX_VISIBLE
} = {}) {
  if (!incoming || typeof incoming.message !== 'string' || !incoming.message.trim()) {
    return currentList;
  }

  const type = ['success', 'error', 'warning', 'info'].includes(incoming.type) ? incoming.type : 'info';
  const message = incoming.message.trim();

  const isDuplicate = currentList.some(
    (t) =>
      t.type === type &&
      t.message === message &&
      now - (t.createdAt || 0) < dedupeWindowMs
  );
  if (isDuplicate) {
    return currentList;
  }

  const nextToast = {
    id: incoming.id || `toast-${now}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    message,
    persistent: Boolean(incoming.persistent),
    duration:
      incoming.persistent
        ? 0
        : typeof incoming.duration === 'number' && incoming.duration > 0
          ? incoming.duration
          : TOAST_DEFAULTS.DURATION_BY_TYPE[type],
    createdAt: now
  };

  const next = [...currentList, nextToast];
  return next.length > maxVisible ? next.slice(next.length - maxVisible) : next;
}
