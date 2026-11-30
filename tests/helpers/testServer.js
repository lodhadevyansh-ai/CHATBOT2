import http from 'http';
import express from 'express';
import authRoutes from '../../server/routes/auth.js';
import chatRoutes from '../../server/routes/chat.js';
import analyticsRoutes from '../../server/routes/analytics.js';
import { config } from '../../server/config/index.js';
import { securityHeaders } from '../../server/middleware/securityHeaders.js';
import { errorHandler } from '../../server/middleware/errorHandler.js';

export async function createTestAppServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(express.json({ limit: config.jsonBodyLimit }));
  app.use('/api/auth', authRoutes);
  app.use('/api/chat', chatRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use(errorHandler);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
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
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
