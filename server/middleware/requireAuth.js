import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { db } from '../db.js';

export function extractBearerToken(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== 'string') return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  const token = parts[1].trim();
  return token || null;
}

export function resolveAuthenticatedUser(token) {
  if (!token) return { ok: false, status: 401, error: 'Access token required. Please log in.' };

  let decoded;
  try {
    decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return { ok: false, status: 403, error: 'Invalid or expired session token.' };
  }

  if (!decoded || typeof decoded.id !== 'string' || !decoded.id) {
    return { ok: false, status: 403, error: 'Invalid or expired session token.' };
  }

  const user = db.findUserById(decoded.id);
  if (!user) {
    return { ok: false, status: 401, error: 'Session is no longer valid. Please log in again.' };
  }

  const currentVersion = Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0;
  const tokenVersion = Number.isInteger(decoded.tokenVersion) ? decoded.tokenVersion : 0;
  if (tokenVersion !== currentVersion) {
    return { ok: false, status: 401, error: 'Session has been revoked. Please log in again.' };
  }

  const isAdminByConfig = config.adminEmails.includes(String(user.email || '').toLowerCase());
  const role = user.role || (isAdminByConfig ? 'admin' : 'user');

  return {
    ok: true,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      role,
      tokenVersion: currentVersion
    }
  };
}

export function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  const result = resolveAuthenticatedUser(token);
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }
  req.user = result.user;
  req.isGuest = false;
  return next();
}

export default requireAuth;
