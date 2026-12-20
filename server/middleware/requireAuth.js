import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { isMongoConnected } from '../db/mongo.js';
import { UserRepo } from '../repositories/UserRepo.js';
import { jsonReadFallback } from '../db/jsonFallback.js';
import { setRequestContextUser } from '../utils/logger.js';

export function extractBearerToken(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== 'string') return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  const token = parts[1].trim();
  return token || null;
}

export async function resolveAuthenticatedUser(token) {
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

  let user = null;
  if (isMongoConnected()) {
    user = await UserRepo.findById(decoded.id);
  } else if (config.jsonReadFallback) {
    user = jsonReadFallback.findUserById(decoded.id);
  } else {
    return { ok: false, status: 503, error: 'Database temporarily unavailable.' };
  }

  if (!user) {
    return { ok: false, status: 401, error: 'Session is no longer valid. Please log in again.' };
  }

  const currentVersion = Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0;
  const tokenVersion = Number.isInteger(decoded.tokenVersion) ? decoded.tokenVersion : 0;
  if (tokenVersion !== currentVersion) {
    return { ok: false, status: 401, error: 'Session has been revoked. Please log in again.' };
  }

  const normalizedId = user._id ? user._id.toString() : user.id;
  const isAdminByConfig = config.adminEmails.includes(String(user.email || '').toLowerCase());
  const role = user.role || (isAdminByConfig ? 'admin' : 'user');

  return {
    ok: true,
    user: {
      id: normalizedId,
      username: user.username,
      email: user.email,
      role,
      tokenVersion: currentVersion
    }
  };
}

export async function requireAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);
    const result = await resolveAuthenticatedUser(token);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    req.user = result.user;
    req.isGuest = false;
    setRequestContextUser(result.user.id);
    return next();
  } catch (err) {
    return next(err);
  }
}

export default requireAuth;
