/**
 * Centralized Express error handler.
 * Never leaks internal error messages or stack traces on 500 responses.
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

  if (status >= 500) {
    console.error('[Server Error]', err?.message || err);
    return res.status(500).json({ error: 'Internal server error.' });
  }

  return res.status(status).json({ error: err?.publicMessage || 'Request failed.' });
}

export default errorHandler;
