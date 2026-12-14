import http from 'http';
import express from 'express';
import authRoutes from '../../server/routes/auth.js';
import chatRoutes from '../../server/routes/chat.js';
import analyticsRoutes from '../../server/routes/analytics.js';
import modelsRoutes from '../../server/routes/models.js';
import documentsRoutes, { createDocumentsRouter } from '../../server/routes/documents.js';
import { config } from '../../server/config/index.js';
import { securityHeaders } from '../../server/middleware/securityHeaders.js';
import { errorHandler } from '../../server/middleware/errorHandler.js';
import { setupSocketIO } from '../../server/socket/index.js';
import { connectDB, isMongoConnected, getReadinessStatus } from '../../server/db/mongo.js';

export async function createTestAppServer({
  withSocket = false,
  socketOptions = {},
  connectMongo = true,
  documentsIngestFn = null,
  documentsReprocessFn = null
} = {}) {
  if (connectMongo && !isMongoConnected()) {
    await connectDB({ uri: config.mongoUri, startupPolicy: 'fail-fast', serverSelectionTimeoutMS: 3000 });
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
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
  app.get('/api/ready', (req, res) => {
    const readiness = getReadinessStatus();
    res.status(readiness.ready ? 200 : 503).json({
      status: readiness.status,
      time: new Date().toISOString(),
      database: readiness.database
    });
  });
  app.use(errorHandler);

  const server = http.createServer(app);
  let socketCtx = null;
  if (withSocket) {
    socketCtx = setupSocketIO(server, socketOptions);
    app.set('io', socketCtx.io);
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    io: socketCtx?.io || null,
    connectedUsers: socketCtx?.connectedUsers || null,
    async request(method, pathname, { body, rawBody, token, headers: extraHeaders } = {}) {
      const headers = { ...(extraHeaders || {}) };
      if (body !== undefined || rawBody !== undefined) {
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      }
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined)
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { status: res.status, data, headers: res.headers };
    },
    async close() {
      if (socketCtx?.io) {
        await new Promise((resolve) => socketCtx.io.close(resolve));
      } else {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  };
}
