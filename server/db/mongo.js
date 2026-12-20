import mongoose from 'mongoose';
import { config } from '../config/index.js';
import { createComponentLogger } from '../utils/logger.js';

const dbLog = createComponentLogger('mongodb');

export class MongoConnectionError extends Error {
  constructor(message = 'Unable to connect to MongoDB.') {
    super(message);
    this.name = 'MongoConnectionError';
    this.code = 'MONGO_CONNECTION_FAILED';
  }
}

let isConnected = false;
let connectionMode = 'disconnected'; // 'connecting' | 'connected' | 'degraded' | 'disconnected'
let mongoStatusMessage = 'MongoDB not yet initialized.';
let listenersAttached = false;

/**
 * Apply central Mongoose security and query settings.
 */
export function configureMongoose() {
  mongoose.set('strictQuery', false);
  mongoose.set('sanitizeFilter', true);
}

function attachConnectionListeners() {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on('disconnected', () => {
    isConnected = false;
    connectionMode = 'disconnected';
    mongoStatusMessage = 'MongoDB connection lost.';
    dbLog.warn({ event: 'database_disconnected' }, 'MongoDB connection lost');
  });

  mongoose.connection.on('reconnected', () => {
    isConnected = true;
    connectionMode = 'connected';
    mongoStatusMessage = 'MongoDB reconnected.';
    dbLog.info({ event: 'database_reconnected' }, 'MongoDB reconnected');
  });

  mongoose.connection.on('error', (err) => {
    isConnected = false;
    if (connectionMode === 'connected') {
      connectionMode = 'disconnected';
      mongoStatusMessage = 'MongoDB connection error.';
    }
    dbLog.error({ event: 'database_error', err }, 'MongoDB connection error');
  });
}

// Configure Mongoose defaults immediately on module load
configureMongoose();

/**
 * Connect to MongoDB using an explicit startup policy:
 * - 'fail-fast' (default in production): throws MongoConnectionError without leaking URI/credentials.
 * - 'degraded' (default in dev/test before Phase 1E cut-over): marks mode='degraded' visibly.
 */
export async function connectDB({
  uri = config.mongoUri,
  startupPolicy = config.mongoStartupPolicy,
  serverSelectionTimeoutMS = 3000
} = {}) {
  configureMongoose();
  attachConnectionListeners();

  connectionMode = 'connecting';
  mongoStatusMessage = 'Connecting to MongoDB...';

  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS });
    isConnected = true;
    connectionMode = 'connected';
    mongoStatusMessage = 'Connected to MongoDB.';
    dbLog.info({ event: 'database_connected', mode: connectionMode }, 'Connected to MongoDB');
    return { connected: true, mode: connectionMode };
  } catch (err) {
    isConnected = false;
    if (startupPolicy === 'fail-fast') {
      connectionMode = 'disconnected';
      mongoStatusMessage = 'MongoDB connection failed under fail-fast policy.';
      dbLog.fatal(
        { event: 'database_connection_failed', startupPolicy, err },
        'MongoDB connection failed under fail-fast policy'
      );
      throw new MongoConnectionError('MongoDB connection failed under fail-fast startup policy.');
    }

    connectionMode = 'degraded';
    mongoStatusMessage = 'MongoDB unavailable; running in explicit degraded mode.';
    dbLog.warn(
      { event: 'database_degraded_mode', startupPolicy },
      'MongoDB unavailable; running in explicit degraded mode'
    );
    return { connected: false, mode: connectionMode };
  }
}

export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  isConnected = false;
  connectionMode = 'disconnected';
  mongoStatusMessage = 'MongoDB disconnected.';
}

export function isMongoConnected() {
  return isConnected && mongoose.connection.readyState === 1;
}

/**
 * Safe public MongoDB status (NEVER exposes URI, host, username, password, or raw driver errors).
 */
export function getMongoStatus() {
  const connected = isMongoConnected();
  return {
    connected,
    mode: connected ? 'connected' : connectionMode,
    readyState: mongoose.connection.readyState,
    statusMessage: mongoStatusMessage
  };
}

export function getReadinessStatus() {
  const database = getMongoStatus();
  return {
    ready: database.connected,
    status: database.connected ? 'ready' : 'not_ready',
    database
  };
}
