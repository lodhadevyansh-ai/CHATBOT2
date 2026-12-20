import { createComponentLogger, getRequestContext, redactSensitiveText, serializeError } from './logger.js';

const reporterLog = createComponentLogger('error-reporter');

/**
 * Optional, privacy-scrubbed external error reporter (Sentry-compatible webhook / HTTP ingest).
 * - Disabled cleanly when ERROR_REPORTING_DSN / SENTRY_DSN is unset (zero external calls).
 * - Scrubs all secrets, tokens, API keys, DB URIs, prompts, and PII before transmission.
 * - Never crashes the application if the external monitoring endpoint fails or times out.
 */
export function createErrorReporter({
  dsn = process.env.ERROR_REPORTING_DSN || process.env.SENTRY_DSN || '',
  service = 'chatbot-api',
  environment = process.env.NODE_ENV || 'development',
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = 3000,
  log = reporterLog
} = {}) {
  const trimmedDsn = typeof dsn === 'string' ? dsn.trim() : '';
  const enabled = Boolean(trimmedDsn && /^https?:\/\//i.test(trimmedDsn));

  function buildSafePayload(err, context = {}) {
    const reqCtx = getRequestContext();
    const serialized = serializeError(err, { includeStack: true });
    const safeTags = {};
    if (context.component) safeTags.component = String(context.component).slice(0, 64);
    if (context.event) safeTags.event = String(context.event).slice(0, 64);
    if (context.method) safeTags.method = String(context.method).slice(0, 16);
    if (context.path) safeTags.path = redactSensitiveText(String(context.path)).slice(0, 128);
    if (Number.isInteger(context.statusCode)) safeTags.statusCode = context.statusCode;

    return {
      service,
      environment,
      timestamp: new Date().toISOString(),
      requestId: context.requestId || reqCtx?.requestId || null,
      error: serialized,
      tags: safeTags
    };
  }

  async function captureException(err, context = {}) {
    if (!enabled) return { sent: false, reason: 'disabled' };
    const payload = buildSafePayload(err, context);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const res = await fetchImpl(trimmedDsn, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      return { sent: Boolean(res?.ok), status: res?.status ?? null, payload };
    } catch (sendErr) {
      log.warn({ event: 'error_reporting_delivery_failed', err: sendErr }, 'Failed to deliver error report');
      return { sent: false, reason: 'delivery_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled,
    buildSafePayload,
    captureException
  };
}

export const errorReporter = createErrorReporter();

export default errorReporter;
