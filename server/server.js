import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.js';
import chatRoutes from './routes/chat.js';
import analyticsRoutes from './routes/analytics.js';
import { connectDB } from './db/mongo.js';
import { config } from './config/index.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupSocketIO } from './socket/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = config.port;

app.disable('x-powered-by');
app.use(securityHeaders);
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
app.use(express.json({ limit: config.jsonBodyLimit }));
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

// Health check endpoint with socket status
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    realtime: {
      socketConnectedCount: connectedUsers.size
    }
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

// Connect to MongoDB Database
connectDB();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} is already in use. Please close the process using port ${PORT} or restart your terminal.`);
  } else {
    console.error('❌ Server error:', err.message);
  }
});

server.listen(PORT, () => {
  console.log(`🚀 Authentication & Real-Time Socket.io Server running on http://localhost:${PORT}`);
});

