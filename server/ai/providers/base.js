/**
 * Shared utilities for Phase 2.2 AI provider adapters.
 * Keeps usage normalization, secret redaction, timeout/abort forwarding,
 * and unsupported-capability checks consistent across all adapters.
 */

export function redactSecret(message, secret) {
  const text = String(message || 'Provider request failed');
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export function normalizeUsage({ promptTokens = null, completionTokens = null, totalTokens = null } = {}) {
  const toNullableNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    promptTokens: toNullableNumber(promptTokens),
    completionTokens: toNullableNumber(completionTokens),
    totalTokens: toNullableNumber(totalTokens)
  };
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

export function createProviderError(provider, message, { status = null, code = 'PROVIDER_ERROR', secret = null, cause = null } = {}) {
  const safeMessage = redactSecret(message, secret);
  const error = new Error(safeMessage);
  error.name = 'ProviderError';
  error.provider = provider;
  error.status = status;
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

export function assertSupportedRequest(provider, capabilities, { stream = false, tools = null } = {}) {
  if (stream && !capabilities?.streaming) {
    throw createProviderError(
      provider,
      `Streaming is not supported by provider "${provider}" in this release.`,
      { code: 'STREAMING_NOT_SUPPORTED' }
    );
  }

  if (Array.isArray(tools) && tools.length > 0 && !capabilities?.tools) {
    // Allow Gemini's native googleSearch grounding tool when searchGrounding is supported
    const isOnlySearchGrounding =
      Boolean(capabilities?.searchGrounding) &&
      tools.every((t) => t && typeof t === 'object' && Object.prototype.hasOwnProperty.call(t, 'googleSearch'));

    if (!isOnlySearchGrounding) {
      throw createProviderError(
        provider,
        `Structured tool calling is not supported by provider "${provider}".`,
        { code: 'TOOLS_NOT_SUPPORTED' }
      );
    }
  }
}

/**
 * Fetches with a bounded timeout while honoring an optional caller AbortSignal.
 */
export function fetchWithTimeout(url, options = {}, timeoutMs = 6000, externalSignal = null) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return fetch(url, { ...options, signal: controller.signal })
    .catch((err) => {
      if (timedOut && err?.name !== 'AbortError') {
        const abortErr = new Error(`Request timed out after ${timeoutMs}ms`);
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw err;
    })
    .finally(() => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    });
}
