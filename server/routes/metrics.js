import crypto from 'crypto';
import express from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { metrics as defaultMetrics } from '../utils/metrics.js';

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Protects /metrics & /api/metrics:
 * - Allows authenticated administrators via existing JWT requireAuth + requireAdmin.
 * - Optionally accepts a static scraper Bearer token when METRICS_AUTH_TOKEN is explicitly configured.
 */
export function createMetricsRouter({
  registry = defaultMetrics,
  getMetricsToken = () => process.env.METRICS_AUTH_TOKEN || ''
} = {}) {
  const router = express.Router();

  const authorizeMetricsAccess = (req, res, next) => {
    const configuredToken = String(getMetricsToken() || '').trim();
    const authHeader = req.headers?.authorization;
    if (configuredToken && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const provided = authHeader.slice(7).trim();
      if (timingSafeStringEqual(provided, configuredToken)) {
        return next();
      }
    }
    return requireAuth(req, res, (err) => {
      if (err) return next(err);
      return requireAdmin(req, res, next);
    });
  };

  const handleMetrics = (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(registry.renderPrometheusText());
  };

  router.get('/metrics', authorizeMetricsAccess, handleMetrics);
  router.get('/api/metrics', authorizeMetricsAccess, handleMetrics);

  return router;
}

export default createMetricsRouter;
