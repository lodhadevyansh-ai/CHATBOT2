/**
 * Phase 2.5 — Uniform AI Error Taxonomy
 *
 * Canonical error categories:
 * - 'auth'        : 401/403 authentication or authorization failure (non-retryable, does not trip breaker)
 * - 'quota'       : 429 rate-limit or quota exhaustion (retryable with backoff, trips breaker)
 * - 'unavailable' : 5xx, network failure, circuit open, unconfigured, malformed upstream (trips breaker for upstream failures)
 * - 'timeout'     : AbortSignal.timeout / AbortError / 408 / 504 (retryable unless caller aborted, trips breaker)
 * - 'bad-request' : 400/422, invalid model, unsupported capability/streaming/tools (non-retryable, does not trip breaker)
 */

export const AI_ERROR_TYPES = Object.freeze({
  AUTH: 'auth',
  QUOTA: 'quota',
  UNAVAILABLE: 'unavailable',
  TIMEOUT: 'timeout',
  BAD_REQUEST: 'bad-request'
});

const BAD_REQUEST_CODES = new Set([
  'INVALID_MODEL',
  'INVALID_REQUEST',
  'CAPABILITY_NOT_SUPPORTED',
  'TOOLS_NOT_SUPPORTED',
  'STREAMING_NOT_SUPPORTED'
]);

const NON_RETRYABLE_UNAVAILABLE_CODES = new Set([
  'NOT_CONFIGURED',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_UNAVAILABLE',
  'CIRCUIT_OPEN',
  'NO_ELIGIBLE_PROVIDER'
]);

export function redactSecret(message, secret) {
  const text = String(message || 'AI provider request failed.');
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export function extractErrorStatus(err) {
  if (!err || typeof err !== 'object') return null;
  const candidate = err.status ?? err.statusCode ?? err.code;
  const num = Number(candidate);
  return Number.isInteger(num) && num >= 100 && num <= 599 ? num : null;
}

export function isAuthStatus(status) {
  return status === 401 || status === 403;
}

/**
 * Classifies any error into the canonical Phase 2.5 taxonomy.
 */
export function classifyAIError(err, { callerAborted = false } = {}) {
  const status = extractErrorStatus(err);
  const code = err?.code || null;
  const name = err?.name || '';

  // 1. Auth errors
  if (isAuthStatus(status) || code === 'AUTH_ERROR' || err?.type === AI_ERROR_TYPES.AUTH) {
    return { type: AI_ERROR_TYPES.AUTH, status: status || 401, retryable: false, tripsCircuit: false };
  }

  // 2. Bad request / invalid model / unsupported capability
  if (
    status === 400 ||
    status === 422 ||
    (code && BAD_REQUEST_CODES.has(code)) ||
    err?.type === AI_ERROR_TYPES.BAD_REQUEST
  ) {
    return { type: AI_ERROR_TYPES.BAD_REQUEST, status: status || 400, retryable: false, tripsCircuit: false };
  }

  // 3. Quota / Rate limit
  if (
    status === 429 ||
    code === 'RATE_LIMIT' ||
    code === 'RATE_LIMIT_429' ||
    err?.type === AI_ERROR_TYPES.QUOTA
  ) {
    return { type: AI_ERROR_TYPES.QUOTA, status: 429, retryable: true, tripsCircuit: true };
  }

  // 4. Timeout / Abort
  if (
    status === 408 ||
    status === 504 ||
    code === 'TIMEOUT' ||
    code === 'ABORTED' ||
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    err?.type === AI_ERROR_TYPES.TIMEOUT
  ) {
    return {
      type: AI_ERROR_TYPES.TIMEOUT,
      status: status || 504,
      retryable: !callerAborted && code !== 'ABORTED',
      tripsCircuit: !callerAborted && code !== 'ABORTED'
    };
  }

  // 5. Unavailable (5xx, malformed, network, unconfigured, circuit open)
  const nonRetryableUnavailable = Boolean(code && NON_RETRYABLE_UNAVAILABLE_CODES.has(code));
  return {
    type: AI_ERROR_TYPES.UNAVAILABLE,
    status: status || 503,
    retryable: !nonRetryableUnavailable,
    tripsCircuit: !nonRetryableUnavailable
  };
}

/**
 * Creates a normalized, secret-safe AI provider error carrying the Phase 2.5 taxonomy.
 */
export function createAIError(
  provider,
  message,
  { status = null, code = 'PROVIDER_ERROR', type = null, retryAfterMs = null, secret = null, cause = null, callerAborted = false } = {}
) {
  const safeMessage = redactSecret(message, secret);
  const base = { status, code, type, name: cause?.name || '' };
  const classified = classifyAIError(base, { callerAborted });

  const error = new Error(safeMessage);
  error.name = 'ProviderError';
  error.provider = provider;
  error.type = type || classified.type;
  error.status = status ?? classified.status;
  error.code = code;
  error.retryable = classified.retryable;
  error.tripsCircuit = classified.tripsCircuit;
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    error.retryAfterMs = retryAfterMs;
  }
  if (cause) error.cause = cause;
  return error;
}

/**
 * Ensures any thrown error is normalized into the Phase 2.5 AIError shape.
 */
export function normalizeAIError(err, { provider = 'unknown', secret = null, callerAborted = false } = {}) {
  const classified = classifyAIError(err, { callerAborted });
  const safeMessage = redactSecret(err?.message || 'AI provider request failed.', secret);

  if (err && typeof err === 'object' && err.name === 'ProviderError') {
    err.type = err.type || classified.type;
    err.retryable = typeof err.retryable === 'boolean' ? err.retryable : classified.retryable;
    err.tripsCircuit = typeof err.tripsCircuit === 'boolean' ? err.tripsCircuit : classified.tripsCircuit;
    if (secret && typeof err.message === 'string' && err.message.includes(secret)) {
      err.message = safeMessage;
    }
    return err;
  }

  return createAIError(err?.provider || provider, safeMessage, {
    status: extractErrorStatus(err),
    code: err?.code || (classified.type === AI_ERROR_TYPES.TIMEOUT ? 'TIMEOUT' : 'PROVIDER_ERROR'),
    type: classified.type,
    retryAfterMs: err?.retryAfterMs ?? null,
    secret,
    cause: err,
    callerAborted
  });
}

/**
 * Produces a safe, client-facing error object without stack traces or internal secrets.
 */
export function toSafeClientError(err) {
  const normalized = normalizeAIError(err);
  const safeMessages = {
    [AI_ERROR_TYPES.AUTH]: 'AI provider authentication failed. Please contact the administrator.',
    [AI_ERROR_TYPES.QUOTA]: 'AI provider rate limit or quota reached. Please try again shortly.',
    [AI_ERROR_TYPES.TIMEOUT]: 'The AI provider request timed out. Please try again.',
    [AI_ERROR_TYPES.BAD_REQUEST]: normalized.message || 'Invalid AI request parameters.',
    [AI_ERROR_TYPES.UNAVAILABLE]: 'AI service is temporarily unavailable. Please try again shortly.'
  };

  return {
    type: normalized.type,
    code: normalized.code,
    message: safeMessages[normalized.type] || safeMessages[AI_ERROR_TYPES.UNAVAILABLE]
  };
}
