/**
 * Phase 2.5 — Shared AbortSignal.timeout & fetchWithTimeout utility.
 *
 * Uses native AbortSignal.timeout(timeoutMs) combined with an optional caller
 * AbortSignal via AbortSignal.any(...) so every attempt has a strict bounded timeout
 * without leaking timers.
 */

export const DEFAULT_FETCH_TIMEOUT_MS = 6000;

/**
 * Creates a combined AbortSignal that fires when either `timeoutMs` elapses
 * or `externalSignal` aborts.
 */
export function createAttemptSignal(timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, externalSignal = null) {
  const effectiveTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_FETCH_TIMEOUT_MS;

  const timeoutSignal = AbortSignal.timeout(effectiveTimeout);

  if (!externalSignal) {
    return timeoutSignal;
  }

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }

  // Fallback for older runtimes without AbortSignal.any
  const controller = new AbortController();
  const forward = (src) => {
    if (!controller.signal.aborted) {
      controller.abort(src.reason);
    }
  };
  if (externalSignal.aborted) {
    forward(externalSignal);
  } else {
    externalSignal.addEventListener('abort', () => forward(externalSignal), { once: true });
    timeoutSignal.addEventListener('abort', () => forward(timeoutSignal), { once: true });
  }
  return controller.signal;
}

/**
 * Fetches `url` with a per-attempt AbortSignal.timeout and optional external AbortSignal.
 */
export function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, externalSignal = null) {
  const combinedSignal = createAttemptSignal(timeoutMs, externalSignal || options?.signal || null);
  return fetch(url, { ...options, signal: combinedSignal });
}

export default fetchWithTimeout;
