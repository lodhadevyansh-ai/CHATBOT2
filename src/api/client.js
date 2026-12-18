/**
 * Centralized Frontend API Client (Phase 6.1)
 *
 * Single source of truth for frontend-to-backend HTTP communication:
 * - Configurable API base URL via VITE_API_BASE_URL (preserves Vite /api proxy when unset)
 * - Automatic JWT Bearer token attachment from existing 'chatbot_token' storage
 * - Centralized HTTP 401 expired-session handling (excluding public auth endpoints, deduplicated)
 * - Consistent ApiError normalization across JSON, non-JSON, network, timeout, and abort errors
 * - Full support for JSON, FormData uploads, Blob downloads, text, and SSE streaming responses
 */

export const TOKEN_STORAGE_KEY = 'chatbot_token';

const PUBLIC_AUTH_PATH_PREFIXES = Object.freeze([
  '/api/auth/login',
  '/api/auth/signup',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/logout'
]);

export class ApiError extends Error {
  constructor(
    message,
    {
      status = 0,
      code = 'API_ERROR',
      details = null,
      isNetworkError = false,
      isTimeout = false,
      isAborted = false
    } = {}
  ) {
    super(message || 'An unexpected API error occurred.');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.isNetworkError = Boolean(isNetworkError);
    this.isTimeout = Boolean(isTimeout);
    this.isAborted = Boolean(isAborted);
  }
}

export function resolveApiBaseUrl(rawBaseUrl = undefined) {
  let candidate = rawBaseUrl;
  if (candidate === undefined) {
    try {
      candidate = import.meta?.env?.VITE_API_BASE_URL ?? '';
    } catch {
      candidate = '';
    }
  }
  if (typeof candidate !== 'string') return '';
  return candidate.trim().replace(/\/+$/, '');
}

export function buildApiUrl(path, baseUrl = resolveApiBaseUrl()) {
  if (typeof path !== 'string' || !path.trim()) {
    throw new ApiError('API request path must be a non-empty string.', {
      status: 0,
      code: 'INVALID_REQUEST_PATH'
    });
  }

  const trimmedPath = path.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return trimmedPath;
  }

  const normalizedPath = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
  const cleanBase = resolveApiBaseUrl(baseUrl);
  if (!cleanBase) {
    return normalizedPath;
  }

  // Prevent duplicated /api prefix when VITE_API_BASE_URL ends with /api and path starts with /api/
  if (cleanBase.endsWith('/api') && (normalizedPath === '/api' || normalizedPath.startsWith('/api/'))) {
    return `${cleanBase.slice(0, -4)}${normalizedPath}`;
  }

  return `${cleanBase}${normalizedPath}`;
}

export function isPublicAuthPath(path) {
  if (typeof path !== 'string') return false;
  let pathname = path.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return false;
    }
  }
  const cleanPath = pathname.split('?')[0].toLowerCase();
  return PUBLIC_AUTH_PATH_PREFIXES.some((prefix) => cleanPath === prefix || cleanPath.startsWith(`${prefix}/`));
}

export function getStoredAuthToken(storage = globalThis.localStorage) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return null;
    const tok = storage.getItem(TOKEN_STORAGE_KEY);
    return typeof tok === 'string' && tok.trim() ? tok.trim() : null;
  } catch {
    return null;
  }
}

export function clearStoredAuthToken(storage = globalThis.localStorage) {
  try {
    if (storage && typeof storage.removeItem === 'function') {
      storage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function defaultCodeForStatus(status) {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 422:
      return 'UNPROCESSABLE_ENTITY';
    case 429:
      return 'RATE_LIMITED';
    default:
      return status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR';
  }
}

function defaultMessageForStatus(status) {
  switch (status) {
    case 400:
      return 'Invalid request.';
    case 401:
      return 'Your session has expired. Please sign in again.';
    case 403:
      return 'You do not have permission to perform this action.';
    case 404:
      return 'The requested resource was not found.';
    case 413:
      return 'The uploaded payload is too large.';
    case 429:
      return 'Too many requests. Please try again later.';
    default:
      return status >= 500 ? 'Server error. Please try again shortly.' : `Request failed (HTTP ${status}).`;
  }
}

function parseFilenameFromDisposition(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) return null;
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const basicMatch = /filename="?([^";]+)"?/i.exec(headerValue);
  return basicMatch?.[1]?.trim() || null;
}

async function normalizeHttpError(response) {
  const status = response?.status || 500;
  const contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase();

  let payload = null;
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null);
  } else {
    const rawText = await response.text().catch(() => '');
    if (rawText) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        // Non-JSON response (e.g., HTML error page from proxy/CDN): never expose raw HTML
        payload = null;
      }
    }
  }

  const message =
    (typeof payload?.error === 'string' && payload.error.trim()) ||
    (typeof payload?.message === 'string' && payload.message.trim()) ||
    defaultMessageForStatus(status);

  const code =
    (typeof payload?.code === 'string' && payload.code.trim()) ||
    defaultCodeForStatus(status);

  const details = payload?.details ?? payload?.quota ?? null;

  return new ApiError(message, { status, code, details });
}

export function createApiClient({
  baseUrl = undefined,
  getToken = () => getStoredAuthToken(),
  clearToken = () => clearStoredAuthToken(),
  onUnauthorized = null,
  fetchImpl = undefined
} = {}) {
  let unauthorizedHandler = typeof onUnauthorized === 'function' ? onUnauthorized : null;
  let lastHandledExpiredToken = null;

  function setUnauthorizedHandler(fn) {
    unauthorizedHandler = typeof fn === 'function' ? fn : null;
  }

  function resetUnauthorizedGuard() {
    lastHandledExpiredToken = null;
  }

  function handleExpiredSession(sentToken, error) {
    if (!sentToken) return;
    if (lastHandledExpiredToken === sentToken) return;
    lastHandledExpiredToken = sentToken;
    clearToken();
    if (typeof unauthorizedHandler === 'function') {
      try {
        unauthorizedHandler({ error, status: 401 });
      } catch {
        // Never allow handler errors to mask the original ApiError
      }
    }
  }

  async function executeFetch(path, options = {}) {
    const {
      method = 'GET',
      body = undefined,
      headers: customHeaders = {},
      token: explicitToken = undefined,
      auth = true,
      signal = undefined,
      timeoutMs = 0,
      fetchImpl: perCallFetch = undefined
    } = options;

    const url = buildApiUrl(path, baseUrl);
    const activeFetch = perCallFetch || fetchImpl || globalThis.fetch;
    const reqHeaders = new Headers();

    if (customHeaders && typeof customHeaders === 'object') {
      if (customHeaders instanceof Headers) {
        customHeaders.forEach((v, k) => reqHeaders.set(k, v));
      } else {
        for (const [k, v] of Object.entries(customHeaders)) {
          if (v !== undefined && v !== null) {
            reqHeaders.set(k, String(v));
          }
        }
      }
    }

    // Attach JWT Bearer token when auth is enabled and not already manually set
    let sentToken = null;
    if (auth !== false) {
      const existingAuth = reqHeaders.get('Authorization');
      if (existingAuth && existingAuth.toLowerCase().startsWith('bearer ')) {
        sentToken = existingAuth.slice(7).trim() || null;
      } else {
        const resolvedToken = explicitToken !== undefined ? explicitToken : getToken();
        if (typeof resolvedToken === 'string' && resolvedToken.trim()) {
          sentToken = resolvedToken.trim();
          reqHeaders.set('Authorization', `Bearer ${sentToken}`);
        }
      }
    }

    // Reset expired-session dedupe guard whenever a new valid token is in use
    if (sentToken && lastHandledExpiredToken && sentToken !== lastHandledExpiredToken) {
      lastHandledExpiredToken = null;
    }

    // Prepare body: auto-serialize plain objects as JSON; leave FormData/Blob/string untouched
    let requestBody = body;
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;
    const isArrayBuffer = body instanceof ArrayBuffer || ArrayBuffer.isView(body);

    if (isFormData) {
      // Never manually set multipart Content-Type so the browser generates the boundary
      reqHeaders.delete('Content-Type');
    } else if (body !== undefined && body !== null && typeof body === 'object' && !isBlob && !isArrayBuffer) {
      if (!reqHeaders.has('Content-Type')) {
        reqHeaders.set('Content-Type', 'application/json');
      }
      requestBody = JSON.stringify(body);
    }

    // Combine external AbortSignal with optional timeoutMs
    let effectiveSignal = signal;
    let timeoutController = null;
    let timeoutId = null;
    let timedOut = false;

    const onExternalAbort = () => {
      timeoutController?.abort(signal?.reason);
    };

    if (timeoutMs > 0) {
      timeoutController = new AbortController();
      effectiveSignal = timeoutController.signal;
      if (signal) {
        if (signal.aborted) {
          timeoutController.abort(signal.reason);
        } else {
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      timeoutId = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(new Error('REQUEST_TIMEOUT'));
      }, timeoutMs);
    }

    const plainHeaders = {};
    reqHeaders.forEach((v, k) => {
      const canonical =
        k === 'authorization'
          ? 'Authorization'
          : k === 'content-type'
            ? 'Content-Type'
            : k === 'accept'
              ? 'Accept'
              : k;
      plainHeaders[canonical] = v;
    });

    let response;
    try {
      response = await activeFetch(url, {
        method: String(method).toUpperCase(),
        headers: plainHeaders,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        ...(effectiveSignal ? { signal: effectiveSignal } : {})
      });
    } catch (err) {
      if (timedOut) {
        throw new ApiError('Request timed out. Please try again.', {
          status: 408,
          code: 'TIMEOUT',
          isTimeout: true
        });
      }
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw new ApiError('Request was cancelled.', {
          status: 0,
          code: 'ABORTED',
          isAborted: true
        });
      }
      throw new ApiError('Network error. Please check your connection and try again.', {
        status: 0,
        code: 'NETWORK_ERROR',
        isNetworkError: true
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (signal && timeoutController) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (!response.ok) {
      const apiErr = await normalizeHttpError(response);
      if (apiErr.status === 401 && sentToken && !isPublicAuthPath(path)) {
        handleExpiredSession(sentToken, apiErr);
      }
      throw apiErr;
    }

    return response;
  }

  async function request(path, options = {}) {
    const responseType = options.responseType || 'json';
    const response = await executeFetch(path, options);

    if (responseType === 'raw' || responseType === 'stream') {
      return response;
    }

    if (response.status === 204 || response.status === 205) {
      return null;
    }

    if (responseType === 'blob') {
      const blob = await response.blob();
      return {
        blob,
        response,
        headers: response.headers,
        filename: parseFilenameFromDisposition(response.headers?.get?.('content-disposition'))
      };
    }

    if (responseType === 'text') {
      return response.text();
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('application/json') && !contentType.includes('+json')) {
      const text = await response.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new ApiError('Received an unexpected non-JSON response from the server.', {
          status: response.status,
          code: 'MALFORMED_RESPONSE'
        });
      }
    }

    try {
      return await response.json();
    } catch {
      throw new ApiError('Received malformed JSON from the server.', {
        status: response.status,
        code: 'MALFORMED_RESPONSE'
      });
    }
  }

  return {
    request,
    get(path, options = {}) {
      return request(path, { ...options, method: 'GET' });
    },
    post(path, body = undefined, options = {}) {
      return request(path, { ...options, method: 'POST', body });
    },
    put(path, body = undefined, options = {}) {
      return request(path, { ...options, method: 'PUT', body });
    },
    patch(path, body = undefined, options = {}) {
      return request(path, { ...options, method: 'PATCH', body });
    },
    delete(path, options = {}) {
      return request(path, { ...options, method: 'DELETE' });
    },
    blob(path, options = {}) {
      return request(path, { ...options, responseType: 'blob' });
    },
    stream(path, body = undefined, options = {}) {
      const mergedHeaders = {
        Accept: 'text/event-stream',
        ...(options.headers || {})
      };
      return executeFetch(path, {
        ...options,
        method: options.method || 'POST',
        body,
        headers: mergedHeaders
      });
    },
    setUnauthorizedHandler,
    resetUnauthorizedGuard
  };
}

export const api = createApiClient();

export default api;
