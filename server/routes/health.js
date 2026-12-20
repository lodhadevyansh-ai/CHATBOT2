import express from 'express';
import { getReadinessStatus } from '../db/mongo.js';
import { createComponentLogger } from '../utils/logger.js';

const healthLog = createComponentLogger('health');

/**
 * Creates lightweight liveness (/health, /api/health) and readiness (/ready, /api/ready) routes.
 * - Liveness NEVER queries MongoDB or external AI providers.
 * - Readiness reflects mandatory dependencies (MongoDB + shutdown state) without exposing secrets.
 */
export function createHealthRouter({
  serviceName = 'chatbot-api',
  getReadiness = getReadinessStatus,
  isShuttingDown = () => false,
  isInitialized = () => true,
  getSocketCount = () => 0,
  getOptionalFeatures = () => ({})
} = {}) {
  const router = express.Router();

  const handleHealth = (_req, res) => {
    const nowIso = new Date().toISOString();
    return res.status(200).json({
      status: 'ok',
      service: serviceName,
      uptime: Number(process.uptime().toFixed(2)),
      timestamp: nowIso,
      time: nowIso,
      realtime: {
        socketConnectedCount: getSocketCount()
      },
      optionalFeatures: getOptionalFeatures()
    });
  };

  const handleReady = (req, res) => {
    const nowIso = new Date().toISOString();
    const shuttingDown = Boolean(isShuttingDown());
    const initialized = Boolean(isInitialized());
    const readiness = getReadiness();
    const dbReady = Boolean(readiness?.ready);

    const ready = !shuttingDown && initialized && dbReady;
    const status = shuttingDown
      ? 'shutting_down'
      : !initialized
        ? 'initializing'
        : dbReady
          ? 'ready'
          : 'not_ready';

    if (!ready) {
      healthLog.warn(
        {
          event: 'readiness_check_failed',
          requestId: req.requestId,
          status,
          database: dbReady ? 'available' : 'unavailable',
          shuttingDown
        },
        'Readiness check reported not ready'
      );
    }

    return res.status(ready ? 200 : 503).json({
      status,
      service: serviceName,
      timestamp: nowIso,
      time: nowIso,
      checks: {
        database: dbReady ? 'available' : 'unavailable',
        initialized: initialized ? 'ready' : 'pending',
        ...(shuttingDown ? { shutdown: 'in_progress' } : {})
      },
      database: readiness?.database || { connected: false, mode: 'disconnected' }
    });
  };

  router.get('/health', handleHealth);
  router.get('/api/health', handleHealth);
  router.get('/ready', handleReady);
  router.get('/api/ready', handleReady);

  return router;
}

export default createHealthRouter;
