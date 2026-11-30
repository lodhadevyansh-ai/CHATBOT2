import crypto from 'crypto';
import { extractBearerToken, resolveAuthenticatedUser } from './requireAuth.js';

/**
 * Optional authentication middleware:
 * - If a valid Bearer JWT is supplied, attaches req.user (with req.isGuest = false).
 * - Otherwise, never trusts req.body.userId / req.query.userId; assigns an ephemeral
 *   server-generated guest session id and marks req.isGuest = true.
 */
export async function optionalAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);
    if (token) {
      const result = await resolveAuthenticatedUser(token);
      if (result.ok) {
        req.user = result.user;
        req.isGuest = false;
        return next();
      }
    }

    req.user = null;
    req.isGuest = true;
    req.guestId = `guest_${crypto.randomUUID()}`;
    return next();
  } catch (err) {
    return next(err);
  }
}

export default optionalAuth;
