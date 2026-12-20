/**
 * Optional privacy-scrubbed frontend error reporter (Phase 7.7).
 * Disabled unless VITE_ERROR_REPORTING_ENDPOINT is configured.
 * Never transmits chat messages, user inputs, JWT tokens, or private state.
 */

function scrubClientText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(?:sk|gsk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .slice(0, 300);
}

export function reportFrontendError(error, { section = 'app', type = 'runtime_error' } = {}) {
  const endpoint = import.meta?.env?.VITE_ERROR_REPORTING_ENDPOINT || '';
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
    return false;
  }

  const payload = {
    service: 'chatbot-web',
    type,
    section: String(section || 'app').slice(0, 64),
    name: scrubClientText(error?.name || 'Error'),
    message: scrubClientText(error?.message || String(error || 'Unknown error')),
    pathname: typeof window !== 'undefined' ? window.location.pathname : '/',
    timestamp: new Date().toISOString()
  };

  try {
    const body = JSON.stringify(payload);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
      return true;
    }
    if (typeof fetch === 'function') {
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true
      }).catch(() => {});
      return true;
    }
  } catch {
    // Never throw from optional error reporter
  }
  return false;
}

let globalHandlersRegistered = false;

export function registerGlobalFrontendErrorHandlers() {
  if (globalHandlersRegistered || typeof window === 'undefined') return;
  globalHandlersRegistered = true;

  window.addEventListener('error', (event) => {
    reportFrontendError(event?.error || new Error(event?.message || 'Window error'), {
      section: 'window',
      type: 'window_error'
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    reportFrontendError(
      event?.reason instanceof Error ? event.reason : new Error(String(event?.reason || 'Unhandled rejection')),
      { section: 'window', type: 'unhandled_rejection' }
    );
  });
}
