import { createComponentLogger } from '../utils/logger.js';
import { errorReporter } from '../utils/errorReporter.js';

const errLog = createComponentLogger('error-handler');

/**
 * Centralized Express error handler.
 * Logs structured, redacted server errors with requestId and never leaks
 * internal error messages or stack traces on 500 HTTP responses.
 */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON request payload.' });
  }

  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Request payload exceeds allowed size limit.' });
  }

  if (err && err.code === 'CORS_NOT_ALLOWED') {
    return res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
  }

  const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  const rawUrl = req?.originalUrl || req?.url || '/';
  const qIdx = rawUrl.indexOf('?');
  const safePath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

  if (status >= 500) {
    errLog.error(
      {
        event: 'unhandled_http_error',
        requestId: req?.requestId,
        method: req?.method,
        path: safePath,
        statusCode: status,
        userId: req?.user?.id,
        err
      },
      'Unhandled server error'
    );
    errorReporter
      .captureException(err, {
        component: 'error-handler',
        event: 'unhandled_http_error',
        requestId: req?.requestId,
        method: req?.method,
        path: safePath,
        statusCode: status
      })
      .catch(() => {});
    return res.status(500).json({ error: 'Internal server error.' });
  }

  return res.status(status).json({ error: err?.publicMessage || 'Request failed.' });
}

export default errorHandler;
