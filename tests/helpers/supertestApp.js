import express from 'express';
import request from 'supertest';
import authRoutes from '../../server/routes/auth.js';
import chatRoutes from '../../server/routes/chat.js';
import analyticsRoutes from '../../server/routes/analytics.js';
import modelsRoutes from '../../server/routes/models.js';
import documentsRoutes, { createDocumentsRouter } from '../../server/routes/documents.js';
import { config } from '../../server/config/index.js';
import { securityHeaders } from '../../server/middleware/securityHeaders.js';
import { requestIdMiddleware } from '../../server/middleware/requestId.js';
import { createHttpLogger } from '../../server/middleware/httpLogger.js';
import { errorHandler } from '../../server/middleware/errorHandler.js';
import { getReadinessStatus } from '../../server/db/mongo.js';

/**
 * Builds the Express application without binding a network port,
 * ready for in-process Supertest API integration testing.
 */
export function createExpressTestApp({
  documentsIngestFn = null,
  documentsReprocessFn = null,
  loggerInstance = null
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestIdMiddleware);
  app.use(securityHeaders);
  if (loggerInstance) {
    app.use(createHttpLogger(loggerInstance));
  }
  app.use(express.json({ limit: config.jsonBodyLimit }));

  app.use('/api/auth', authRoutes);
  app.use('/api/chat', chatRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/models', modelsRoutes);
  app.use(
    '/api/documents',
    documentsIngestFn || documentsReprocessFn
      ? createDocumentsRouter({
          ...(documentsIngestFn ? { ingestFn: documentsIngestFn } : {}),
          ...(documentsReprocessFn ? { reprocessFn: documentsReprocessFn } : {})
        })
      : documentsRoutes
  );

  app.get('/api/ready', (_req, res) => {
    const readiness = getReadinessStatus();
    res.status(readiness.ready ? 200 : 503).json({
      status: readiness.status,
      time: new Date().toISOString(),
      database: readiness.database
    });
  });

  app.use(errorHandler);
  return app;
}

export function createSupertestClient(options = {}) {
  const app = createExpressTestApp(options);
  return {
    app,
    agent: request(app)
  };
}

export async function signupTestUser(agent, { username, email, password = 'TestPassword123!' }) {
  const res = await agent.post('/api/auth/signup').send({ username, email, password });
  return {
    status: res.status,
    token: res.body?.token || null,
    user: res.body?.user || null,
    body: res.body
  };
}
