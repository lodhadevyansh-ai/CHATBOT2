import crypto from 'crypto';
import { runWithRequestContext } from '../utils/logger.js';

/**
 * Strict allow-list for client-provided X-Request-ID headers:
 * 8-128 chars, alphanumeric plus `.`, `_`, `-` only.
 * Blocks control chars, whitespace, CRLF log-forging, and oversized headers.
 */
const VALID_REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

export function isValidRequestId(value) {
  return typeof value === 'string' && VALID_REQUEST_ID_RE.test(value);
}

export function resolveRequestId(req) {
  const incoming = req?.headers?.['x-request-id'];
  if (typeof incoming === 'string') {
    const trimmed = incoming.trim();
    // Reject if trimming changed control chars or whitespace inside/around the header
    if (trimmed === incoming && isValidRequestId(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

/**
 * Express middleware that assigns a validated or cryptographically random Request ID,
 * exposes it via `req.requestId` and `X-Request-ID` response header, and propagates it
 * through Node.js AsyncLocalStorage for all downstream async operations.
 */
export function requestIdMiddleware(req, res, next) {
  const requestId = resolveRequestId(req);
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);

  return runWithRequestContext({ requestId }, () => next());
}

export default requestIdMiddleware;
