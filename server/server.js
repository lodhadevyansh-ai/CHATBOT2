import 'dotenv/config';
import http from 'http';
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
import { connectDB, getReadinessStatus } from './db/mongo.js';
import { config } from './config/index.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { httpLogger } from './middleware/httpLogger.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupSocketIO } from './socket/index.js';
import { createComponentLogger } from './utils/logger.js';

const serverLog = createComponentLogger('server');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = config.port;

app.disable('x-powered-by');
app.use(requestIdMiddleware);
app.use(securityHeaders);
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

// Liveness endpoint (process is alive)
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    realtime: {
      socketConnectedCount: connectedUsers.size
    },
    optionalFeatures: {
      codeSandboxEnabled: loadSandboxConfig().enabled,
      ocrEnabled: loadOcrConfig().enabled,
      serverSpeechEnabled: loadSpeechConfig().enabled
    }
  });
});

// Readiness endpoint (reports whether MongoDB is ready to serve DB-dependent requests)
app.get('/api/ready', (req, res) => {
  const readiness = getReadinessStatus();
  res.status(readiness.ready ? 200 : 503).json({
    status: readiness.status,
    time: new Date().toISOString(),
    database: readiness.database
  });
});

// Serve static frontend assets (built Vite app) in production
const distPath = path.join(__dirname, '../dist');
app.use(express.static(distPath));

// SPA fallback for client-side routing
app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();

  res.sendFile(path.join(distPath, 'index.html'), (err) => {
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
  try {
    await connectDB();
    server.listen(PORT, () => {
      console.log(`🚀 Authentication & Real-Time Socket.io Server running on http://localhost:${PORT}`);
      const configuredProviders = [
        ['gemini', Boolean(config.ai.geminiApiKey)],
        ['openai', Boolean(config.ai.openaiApiKey)],
        ['groq', Boolean(config.ai.groqApiKey)],
        ['openrouter', Boolean(config.ai.openrouterApiKey)]
      ];
      console.log(
        '[AI Providers] Configuration:',
        configuredProviders.map(([id, ok]) => `${id}=${ok ? 'configured' : 'missing'}`).join(', ')
      );
      if (process.env.NODE_ENV !== 'test' && String(process.env.MODEL_DISCOVERY_MODE || '').toLowerCase() !== 'static') {
        modelDiscoveryRegistry
          .refreshAll({ force: true })
          .then((snap) => {
            const summary = (snap?.providers || [])
              .map((p) => `${p.id}=${p.models?.length || 0} validated`)
              .join(', ');
            console.log(`[AI Model Discovery] Ready: ${summary}`);
          })
          .catch(() => {
            console.warn('[AI Model Discovery] Initial refresh completed with errors.');
          });
      }
    });
  } catch (err) {
    console.error('❌ Fatal startup error:', err.message);
    process.exit(1);
  }
}

startServer();

