import { config } from '../config/index.js';
import { requireAuth } from './requireAuth.js';

export const JWT_SECRET = config.jwtSecret;
export const authenticateToken = requireAuth;
export { requireAuth };
