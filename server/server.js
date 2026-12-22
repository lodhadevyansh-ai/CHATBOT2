import 'dotenv/config';
import http from 'http';
import fs from 'fs';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.js';
import chatRoutes from './routes/chat.js';
import analyticsRoutes from './routes/analytics.js';
import modelsRoutes from './routes/models.js';
import documentsRoutes from './routes/documents.js';
import imagesRoutes from './routes/images.js';
import languagesRoutes from './routes/languages.js';
import promptsRoutes from './routes/prompts.js';
import searchRoutes from './routes/search.js';
import codeExecutionRoutes from './routes/codeExecution.js';
import voiceRoutes from './routes/voice.js';
import { loadSandboxConfig } from './services/codeSandboxService.js';
import { loadOcrConfig } from './services/ocrService.js';
import { loadSpeechConfig } from './services/speechService.js';
import { modelDiscoveryRegistry } from './ai/modelDiscovery.js';
import { connectDB, disconnectDB, getReadinessStatus } from './db/mongo.js';
import { config } from './config/index.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { httpLogger } from './middleware/httpLogger.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupSocketIO } from './socket/index.js';
import { createHealthRouter } from './routes/health.js';
import { createMetricsRouter } from './routes/metrics.js';
import { metrics } from './utils/metrics.js';
import { activeExecutions } from './agents/activeExecutions.js';
import { createComponentLogger } from './utils/logger.js';
import { parseShutdownTimeoutMs, runStartupSelfChecks } from './utils/startupChecks.js';
import { createShutdownManager } from './utils/shutdownManager.js';

const serverLog = createComponentLogger('server');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = config.port;
const HOST = process.env.HOST || '0.0.0.0';

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(requestIdMiddleware);
app.use(securityHeaders);
app.use(metrics.createHttpMetricsMiddleware());
app.use(httpLogger);
app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / server-to-server requests with no Origin header, or explicitly configured origins
      if (!origin || config.corsOrigins.includes(origin)) {
        return callback(null, true);
      }
      const corsErr = new Error('Origin not allowed by CORS');
      corsErr.code = 'CORS_NOT_ALLOWED';
      return callback(corsErr);
    },
    credentials: true
  })
);
const standardJsonParser = express.json({ limit: config.jsonBodyLimit });
const ATTACHMENT_UPLOAD_ROUTE_RE = /^\/api\/chat\/(?:generate(?:\/stream)?|conversations\/[^/]+\/messages)\/?$/i;

app.use((req, res, next) => {
  // Attachment-bearing chat routes use their own 20mb uploadBodyParser in server/routes/chat.js
  if (req.method === 'POST' && ATTACHMENT_UPLOAD_ROUTE_RE.test(req.path)) {
    return next();
  }
  return standardJsonParser(req, res, next);
});
app.use(express.urlencoded({ limit: config.jsonBodyLimit, extended: true }));

// HTTP Server & Hardened Socket.IO Setup (Phase 1C)
const server = http.createServer(app);
const { io, connectedUsers } = setupSocketIO(server);
let isAppInitialized = false;

const shutdownManager = createShutdownManager({
  httpServer: server,
  io,
  disconnectDB,
  activeExecutions,
  timeoutMs: parseShutdownTimeoutMs() ?? 10_000,
  log: serverLog
});

// Reject new non-health traffic once graceful shutdown begins
app.use(shutdownManager.rejectDuringShutdownMiddleware);

// Health, Readiness & Protected Prometheus Metrics endpoints
app.use(createMetricsRouter());
app.use(
  createHealthRouter({
    getReadiness: getReadinessStatus,
    isShuttingDown: () => shutdownManager.isShuttingDown(),
    isInitialized: () => isAppInitialized,
    getSocketCount: () => connectedUsers.size,
    getOptionalFeatures: () => ({
      codeSandboxEnabled: loadSandboxConfig().enabled,
      ocrEnabled: loadOcrConfig().enabled,
      serverSpeechEnabled: loadSpeechConfig().enabled
    })
  })
);

// Attach socket io instance to app for express route handlers
app.set('io', io);

// Routes
app.use('/api', apiLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/models', modelsRoutes);
app.use('/api/documents', documentsRoutes);
app.use('/api/images', imagesRoutes);
app.use('/api/languages', languagesRoutes);
app.use('/api/prompts', promptsRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/code-execution', codeExecutionRoutes);
app.use('/api/voice', voiceRoutes);

// Serve static frontend assets (built Vite app) in production
const distPath = path.resolve(__dirname, '../dist');
const distIndexPath = path.join(distPath, 'index.html');
const hasFrontendBuild = fs.existsSync(distIndexPath);

app.use(
  express.static(distPath, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    }
  })
);

// SPA fallback for client-side routing (never intercepts /api or /socket.io)
app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();

  if (!fs.existsSync(distIndexPath)) {
    return res.status(503).json({
      error: 'Frontend build is unavailable. Run "npm run build" before starting the production server.'
    });
  }

  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(distIndexPath, (err) => {
    if (err) next();
  });
});

// Centralized error handling middleware (never leaks internal details on 500)
app.use(errorHandler);

// Connect to MongoDB according to startup policy, then start HTTP server
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    serverLog.fatal({ event: 'server_port_in_use', port: PORT, err }, `Port ${PORT} is already in use.`);
  } else {
    serverLog.error({ event: 'server_error', port: PORT, err }, 'HTTP server error');
  }
});

async function startServer() {
  serverLog.info({ event: 'application_starting', port: PORT }, 'Starting CHATBOT2 API server');

  const startupCheck = runStartupSelfChecks({ appConfig: config, env: process.env, log: serverLog });
  if (!startupCheck.ok) {
    process.exit(1);
    return;
  }

  if (config.isProduction && !hasFrontendBuild) {
    serverLog.warn(
      { event: 'frontend_build_missing', distPath },
      'Production frontend build (dist/index.html) not found. Ensure "npm run build" ran during deployment.'
    );
  }

  shutdownManager.registerProcessHandlers(process);

  try {
    await connectDB();
    isAppInitialized = true;
    server.listen(PORT, HOST, () => {
      serverLog.info(
        {
          event: 'application_ready',
          host: HOST,
          port: PORT,
          frontendBuildPresent: hasFrontendBuild,
          optionalProviders: startupCheck.optionalProviders
        },
        `CHATBOT2 API & Socket.IO server listening on ${HOST}:${PORT}`
      );
      if (process.env.NODE_ENV !== 'test' && String(process.env.MODEL_DISCOVERY_MODE || '').toLowerCase() !== 'static') {
        modelDiscoveryRegistry
          .refreshAll({ force: true })
          .then((snap) => {
            const summary = (snap?.providers || []).map((p) => ({
              provider: p.id,
              validatedModels: p.models?.length || 0
            }));
            serverLog.info({ event: 'model_discovery_ready', providers: summary }, 'AI model discovery completed');
          })
          .catch((err) => {
            serverLog.warn({ event: 'model_discovery_partial_failure', err }, 'Initial AI model discovery completed with errors');
          });
      }
    });
  } catch (err) {
    serverLog.fatal({ event: 'startup_failed', err }, 'Fatal startup error');
    process.exit(1);
  }
}

startServer();

