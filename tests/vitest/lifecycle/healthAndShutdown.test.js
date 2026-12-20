import { EventEmitter } from 'events';
import { spawnSync } from 'child_process';
import http from 'http';
import path from 'path';
import { pathToFileURL } from 'url';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createHealthRouter } from '../../../server/routes/health.js';
import { runStartupSelfChecks, parseShutdownTimeoutMs } from '../../../server/utils/startupChecks.js';
import { createShutdownManager } from '../../../server/utils/shutdownManager.js';
import { setupSocketIO } from '../../../server/socket/index.js';
import { connectSocketClient } from '../security/securityHelpers.js';

describe('Phase 7.5 — Health, Readiness, Startup Self-Checks & Graceful Shutdown', () => {
  describe('Liveness (/health) and Readiness (/ready) endpoints', () => {
    it('serves /health and /api/health with 200 independently of database availability', async () => {
      const app = express();
      app.use(
        createHealthRouter({
          getReadiness: () => ({
            ready: false,
            status: 'not_ready',
            database: { connected: false, mode: 'disconnected' }
          })
        })
      );

      for (const route of ['/health', '/api/health']) {
        const res = await request(app).get(route);
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ok');
        expect(res.body.service).toBe('chatbot-api');
        expect(typeof res.body.uptime).toBe('number');
        expect(typeof res.body.timestamp).toBe('string');
        expect(JSON.stringify(res.body)).not.toMatch(/JWT_SECRET|MONGODB_URI|mongodb:\/\//i);
      }
    });

    it('reflects DB connected/disconnected, initializing, and shutting_down states on /ready and /api/ready', async () => {
      let dbConnected = false;
      let initialized = false;
      let shuttingDown = false;

      const app = express();
      app.use(
        createHealthRouter({
          getReadiness: () => ({
            ready: dbConnected,
            status: dbConnected ? 'ready' : 'not_ready',
            database: { connected: dbConnected, mode: dbConnected ? 'connected' : 'disconnected' }
          }),
          isInitialized: () => initialized,
          isShuttingDown: () => shuttingDown
        })
      );

      // 1. Not initialized yet -> 503
      const initRes = await request(app).get('/ready');
      expect(initRes.status).toBe(503);
      expect(initRes.body.status).toBe('initializing');

      // 2. Initialized, DB still disconnected -> 503
      initialized = true;
      const downRes = await request(app).get('/api/ready');
      expect(downRes.status).toBe(503);
      expect(downRes.body.status).toBe('not_ready');
      expect(downRes.body.checks.database).toBe('unavailable');

      // 3. DB connects -> 200 ready (does not require AI providers)
      dbConnected = true;
      const upRes = await request(app).get('/ready');
      expect(upRes.status).toBe(200);
      expect(upRes.body.status).toBe('ready');
      expect(upRes.body.checks.database).toBe('available');

      // 4. Shutdown begins -> 503 shutting_down
      shuttingDown = true;
      const shutRes = await request(app).get('/ready');
      expect(shutRes.status).toBe(503);
      expect(shutRes.body.status).toBe('shutting_down');
      expect(shutRes.body.checks.shutdown).toBe('in_progress');
    });
  });

  describe('Startup self-checks', () => {
    it('passes when mandatory config is valid even if optional AI provider keys are missing', () => {
      const res = runStartupSelfChecks({
        appConfig: {
          port: 5000,
          isProduction: true,
          jwtSecret: 'a-strong-production-secret-key-at-least-32-chars',
          mongoUri: 'mongodb://127.0.0.1:27017/chatbot',
          ai: { geminiApiKey: '', openaiApiKey: '', groqApiKey: '', openrouterApiKey: '' }
        },
        env: { SHUTDOWN_TIMEOUT_MS: '12000' }
      });

      expect(res.ok).toBe(true);
      expect(res.errors).toHaveLength(0);
      expect(res.warnings.length).toBeGreaterThanOrEqual(1);
      expect(res.shutdownTimeoutMs).toBe(12000);
    });

    it('rejects missing/invalid mandatory configuration without leaking secret values', () => {
      const secretVal = 'short-secret-value';
      const res = runStartupSelfChecks({
        appConfig: {
          port: 99999,
          isProduction: true,
          jwtSecret: secretVal,
          mongoUri: 'http://not-mongo',
          ai: {}
        },
        env: { SHUTDOWN_TIMEOUT_MS: '50' }
      });

      expect(res.ok).toBe(false);
      expect(res.errors.length).toBeGreaterThanOrEqual(4);
      expect(JSON.stringify(res)).not.toContain(secretVal);
      expect(parseShutdownTimeoutMs('50')).toBeNull();
      expect(parseShutdownTimeoutMs(undefined)).toBe(10_000);
    });
  });

  describe('Graceful shutdown manager (HTTP, Socket.IO, DB, idempotency, timeout, signals)', () => {
    it('executes ordered cleanup once, closes HTTP + active Socket.IO + DB, and tolerates a failing cleanup hook', async () => {
      const order = [];
      const app = express();
      const httpServer = http.createServer(app);
      const { io } = setupSocketIO(httpServer);

      const exitSpy = vi.fn();
      const clearExecSpy = vi.fn(() => order.push('executions_cleared'));
      const disconnectSpy = vi.fn(async () => {
        order.push('db_disconnected');
      });

      const mgr = createShutdownManager({
        httpServer,
        io,
        activeExecutions: { clear: clearExecSpy },
        disconnectDB: disconnectSpy,
        cleanupTasks: [
          {
            name: 'failing_task',
            fn: async () => {
              order.push('failing_task');
              throw new Error('Non-fatal cleanup failure');
            }
          },
          {
            name: 'subsequent_task',
            fn: async () => {
              order.push('subsequent_task');
            }
          }
        ],
        timeoutMs: 5000,
        exitFn: exitSpy
      });

      app.use(mgr.rejectDuringShutdownMiddleware);
      app.get('/api/ping', (_req, res) => res.json({ ok: true }));

      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const { port } = httpServer.address();
      const clientSock = await connectSocketClient(`http://127.0.0.1:${port}`);
      expect(clientSock.connected).toBe(true);

      const disconnectPromise = new Promise((resolve) => clientSock.once('disconnect', resolve));

      // Trigger duplicate concurrent shutdowns — must run only ONCE
      await Promise.all([
        mgr.shutdown({ signal: 'SIGTERM', exitCode: 0 }),
        mgr.shutdown({ signal: 'SIGINT', exitCode: 0 })
      ]);

      await disconnectPromise;
      expect(clientSock.connected).toBe(false);
      expect(httpServer.listening).toBe(false);
      expect(clearExecSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['executions_cleared', 'failing_task', 'subsequent_task', 'db_disconnected']);
      // Failing task causes non-zero exit code 1 while still running all remaining cleanup steps
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('rejects new requests with 503 during shutdown while keeping /health and /ready reachable', async () => {
      const app = express();
      const exitSpy = vi.fn();
      let releaseSlowCleanup;
      const mgr = createShutdownManager({
        cleanupTasks: [
          {
            name: 'hold',
            fn: () => new Promise((resolve) => { releaseSlowCleanup = resolve; })
          }
        ],
        timeoutMs: 5000,
        exitFn: exitSpy
      });

      app.use(mgr.rejectDuringShutdownMiddleware);
      app.use(createHealthRouter({ isShuttingDown: () => mgr.isShuttingDown() }));
      app.get('/api/work', (_req, res) => res.json({ ok: true }));

      const shutdownPromise = mgr.shutdown({ signal: 'SIGTERM', exitCode: 0 });
      expect(mgr.isShuttingDown()).toBe(true);

      const workRes = await request(app).get('/api/work');
      expect(workRes.status).toBe(503);

      const healthRes = await request(app).get('/health');
      expect(healthRes.status).toBe(200);

      const readyRes = await request(app).get('/ready');
      expect(readyRes.status).toBe(503);
      expect(readyRes.body.status).toBe('shutting_down');

      releaseSlowCleanup();
      await shutdownPromise;
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('forces exit(1) when cleanup exceeds the configured shutdown grace period', async () => {
      const exitSpy = vi.fn();
      const mgr = createShutdownManager({
        cleanupTasks: [{ name: 'hung_task', fn: () => new Promise(() => {}) }],
        timeoutMs: 60,
        exitFn: exitSpy
      });

      mgr.shutdown({ signal: 'SIGTERM', exitCode: 0 });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('wires SIGTERM, SIGINT, unhandledRejection, and uncaughtException handlers once on process', async () => {
      const mockProc = new EventEmitter();
      const exitSpy = vi.fn();
      const mgr = createShutdownManager({ timeoutMs: 2000, exitFn: exitSpy });

      const unregister = mgr.registerProcessHandlers(mockProc);
      // Second registration is a no-op (no duplicate listeners)
      mgr.registerProcessHandlers(mockProc);
      expect(mockProc.listenerCount('SIGTERM')).toBe(1);
      expect(mockProc.listenerCount('unhandledRejection')).toBe(1);

      mockProc.emit('unhandledRejection', new Error('Simulated unhandled rejection'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(exitSpy).toHaveBeenCalledWith(1);

      unregister();
      expect(mockProc.listenerCount('SIGTERM')).toBe(0);
    });

    it('terminates with non-zero exit code on unhandledRejection in an isolated child process', () => {
      const moduleUrl = pathToFileURL(
        path.resolve(process.cwd(), 'server/utils/shutdownManager.js')
      ).href;
      const script = `
        import { createShutdownManager } from ${JSON.stringify(moduleUrl)};
        const mgr = createShutdownManager({ timeoutMs: 2000 });
        mgr.registerProcessHandlers(process);
        Promise.reject(new Error('Child process unhandled rejection'));
      `;

      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
        encoding: 'utf8',
        timeout: 5000
      });

      expect(result.status).toBe(1);
    });
  });
});
