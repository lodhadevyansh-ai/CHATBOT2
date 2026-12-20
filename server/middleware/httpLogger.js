import { logger as defaultLogger, setRequestContextUser } from '../utils/logger.js';

/**
 * Centralized HTTP request completion/abort logger.
 * Captures safe operational metadata only (never logs bodies, auth headers, cookies, or query secrets).
 */
export function createHttpLogger(log = defaultLogger) {
  const httpLog = typeof log?.child === 'function' ? log.child({ component: 'http' }) : log;

  return function httpLoggerMiddleware(req, res, next) {
    const startNs = process.hrtime.bigint();
    let logged = false;

    const extractSafePath = () => {
      const rawUrl = req.originalUrl || req.url || '/';
      const qIdx = rawUrl.indexOf('?');
      return qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    };

    const emitLog = (event, aborted = false) => {
      if (logged) return;
      logged = true;

      const durationMs = Number(((process.hrtime.bigint() - startNs) * 100n) / 1_000_000n) / 100;
      const statusCode = res.statusCode;
      const path = extractSafePath();
      const userId = req.user?.id ? String(req.user.id) : undefined;
      if (userId) {
        setRequestContextUser(userId);
      }

      const payload = {
        event,
        requestId: req.requestId,
        method: req.method,
        path,
        statusCode,
        durationMs,
        ...(userId ? { userId } : {})
      };

      // Avoid excessive health-check noise at info level
      if (!aborted && path === '/api/health' && statusCode < 400) {
        httpLog.debug(payload, 'Health check completed');
        return;
      }

      if (aborted) {
        httpLog.warn(payload, 'HTTP request aborted by client');
      } else if (statusCode >= 500) {
        httpLog.error(payload, 'HTTP request failed');
      } else if (statusCode >= 400) {
        httpLog.warn(payload, 'HTTP request completed with client error');
      } else {
        httpLog.info(payload, 'HTTP request completed');
      }
    };

    res.on('finish', () => emitLog('http_request_completed', false));
    res.on('close', () => {
      if (!res.writableEnded) {
        emitLog('http_request_aborted', true);
      }
    });

    return next();
  };
}

export const httpLogger = createHttpLogger();

export default httpLogger;
