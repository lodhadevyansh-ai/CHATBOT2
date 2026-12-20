import { AsyncLocalStorage } from 'async_hooks';
import pino from 'pino';

export const VALID_LOG_LEVELS = Object.freeze([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent'
]);

const VALID_LEVEL_SET = new Set(VALID_LOG_LEVELS);

export const REDACT_PATHS = Object.freeze([
  // Authentication & session secrets
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'resetToken',
  'authorization',
  'Authorization',
  'cookie',
  'set-cookie',
  'jwtSecret',
  'secret',
  // Provider & database credentials
  'apiKey',
  'api_key',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'mongoUri',
  'mongodbUri',
  'MONGODB_URI',
  'connectionString',
  // Private AI & user content
  'prompt',
  'systemPrompt',
  'system',
  'messages',
  'documentContent',
  'chunkText',
  'retrievedContext',
  // Nested object protection
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.resetToken',
  '*.authorization',
  '*.Authorization',
  '*.cookie',
  '*.apiKey',
  '*.api_key',
  '*.secret',
  '*.mongoUri',
  '*.MONGODB_URI',
  '*.connectionString',
  '*.prompt',
  '*.systemPrompt',
  '*.documentContent',
  '*.chunkText',
  '*.retrievedContext',
  'headers.authorization',
  'headers.Authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.*.password',
  '*.*.token',
  '*.*.apiKey',
  '*.*.authorization',
  '*.*.prompt'
]);

/**
 * Shared AsyncLocalStorage store for per-request tracing context.
 * Prevents global mutable state and guarantees zero cross-request leakage.
 */
const requestContextStorage = new AsyncLocalStorage();

export function runWithRequestContext(context, fn) {
  return requestContextStorage.run({ ...context }, fn);
}

export function getRequestContext() {
  return requestContextStorage.getStore() || null;
}

export function setRequestContextUser(userId) {
  const store = requestContextStorage.getStore();
  if (store && userId) {
    store.userId = String(userId);
  }
}

/**
 * Scrubs secrets that may appear embedded inside arbitrary error messages or strings.
 */
export function redactSensitiveText(input) {
  if (typeof input !== 'string') return '';
  return input
    // MongoDB connection URI credentials: mongodb(+srv)://user:pass@host
    .replace(/(mongodb(?:\+srv)?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    // Bearer tokens & JWTs
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Provider API keys (OpenAI, Groq, Gemini, OpenRouter, etc.)
    .replace(/\b(?:sk|gsk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
    // Query parameter secrets
    .replace(/([?&](?:api_?key|key|token|password|secret)=)[^&\s]+/gi, '$1[REDACTED]');
}

/**
 * Safe error serializer that extracts diagnostic fields without exposing secrets,
 * raw HTTP headers, SDK config objects, or full request payloads.
 */
export function serializeError(err, { includeStack = process.env.NODE_ENV !== 'production' } = {}) {
  if (!err || typeof err !== 'object') {
    return { name: 'Error', message: redactSensitiveText(String(err || 'Unknown error')) };
  }

  const out = {
    name: typeof err.name === 'string' ? err.name : 'Error',
    message: redactSensitiveText(typeof err.message === 'string' ? err.message : 'Unknown error')
  };

  if (err.code !== undefined && err.code !== null) {
    out.code = String(err.code);
  }
  if (Number.isInteger(err.status)) {
    out.status = err.status;
  } else if (Number.isInteger(err.statusCode)) {
    out.status = err.statusCode;
  }
  if (typeof err.provider === 'string' && err.provider) {
    out.provider = err.provider;
  }
  if (includeStack && typeof err.stack === 'string') {
    out.stack = redactSensitiveText(err.stack);
  }

  return out;
}

/**
 * Resolves a validated Pino log level with safe environment defaults.
 */
export function resolveLogLevel({
  rawLevel = process.env.LOG_LEVEL,
  nodeEnv = process.env.NODE_ENV || 'development'
} = {}) {
  if (typeof rawLevel === 'string' && rawLevel.trim()) {
    const normalized = rawLevel.trim().toLowerCase();
    if (VALID_LEVEL_SET.has(normalized)) {
      return normalized;
    }
  }
  if (nodeEnv === 'production') return 'info';
  if (nodeEnv === 'test') return 'silent';
  return 'debug';
}

/**
 * Creates a configured Pino logger instance.
 * Accepts an optional `destination` stream for deterministic in-memory test capture.
 */
export function createLogger({
  level,
  nodeEnv = process.env.NODE_ENV || 'development',
  service = 'chatbot-api',
  destination = undefined
} = {}) {
  const resolvedLevel = resolveLogLevel({ rawLevel: level, nodeEnv });

  const options = {
    level: resolvedLevel,
    base: {
      service,
      environment: nodeEnv
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return { level: label };
      }
    },
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[REDACTED]'
    },
    serializers: {
      err: (err) => serializeError(err, { includeStack: nodeEnv !== 'production' }),
      error: (err) =>
        err instanceof Error || (err && typeof err === 'object' && 'message' in err)
          ? serializeError(err, { includeStack: nodeEnv !== 'production' })
          : typeof err === 'string'
            ? redactSensitiveText(err)
            : err
    },
    mixin() {
      const ctx = getRequestContext();
      if (!ctx) return {};
      const fields = {};
      if (ctx.requestId) fields.requestId = ctx.requestId;
      if (ctx.userId) fields.userId = ctx.userId;
      return fields;
    }
  };

  return destination ? pino(options, destination) : pino(options);
}

export const logger = createLogger();

export function createComponentLogger(component) {
  return logger.child({ component });
}

export default logger;
