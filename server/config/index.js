import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MODELS_CONFIG_PATH = path.resolve(__dirname, 'models.json');

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

export function loadModelConfig() {
  const raw = fs.readFileSync(MODELS_CONFIG_PATH, 'utf-8');
  return deepFreeze(JSON.parse(raw));
}

const MODEL_CONFIG = loadModelConfig();

if (process.env.NODE_ENV !== 'test') {
  dotenv.config();
}

const VALID_NODE_ENVS = new Set(['development', 'test', 'production']);

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'your_jwt_secret_key_here',
  'fallback_secret_key_change_in_production',
  'chatbot_secret_key_2026_super_secure',
  'changeme',
  'secret',
  'default'
]);

const KNOWN_PLACEHOLDER_API_KEYS = [
  'your_gemini_api_key_here',
  'your_actual_key_here',
  'your_openai_api_key_here',
  'your_openrouter_api_key_here',
  'your_groq_api_key_here'
];

export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function normalizeOptionalKey(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (KNOWN_PLACEHOLDER_API_KEYS.some((placeholder) => lower.includes(placeholder))) {
    return '';
  }
  return trimmed;
}

function parsePositiveInt(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(rawValue).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigError(`Invalid configuration: ${name} must be a positive integer.`);
  }
  return parsed;
}

function parsePort(rawValue, fallback = 5000) {
  const port = parsePositiveInt(rawValue, fallback, 'PORT');
  if (port < 1 || port > 65535) {
    throw new ConfigError('Invalid configuration: PORT must be between 1 and 65535.');
  }
  return port;
}

function parseCorsOrigins(rawOrigins, frontendUrl) {
  if (!rawOrigins || !String(rawOrigins).trim()) {
    return [frontendUrl];
  }
  return String(rawOrigins)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function resolveJwtSecret(env, nodeEnv) {
  const rawSecret = typeof env.JWT_SECRET === 'string' ? env.JWT_SECRET.trim() : '';

  if (nodeEnv === 'production') {
    if (!rawSecret) {
      throw new ConfigError(
        'Missing required configuration: JWT_SECRET must be set in production. ' +
        'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
      );
    }
    if (KNOWN_PLACEHOLDER_SECRETS.has(rawSecret.toLowerCase())) {
      throw new ConfigError(
        'Insecure configuration: JWT_SECRET cannot use a placeholder or default value in production.'
      );
    }
    if (rawSecret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
      throw new ConfigError(
        `Insecure configuration: JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters in production.`
      );
    }
    return rawSecret;
  }

  if (nodeEnv === 'test') {
    const testSecret = rawSecret || (typeof env.TEST_JWT_SECRET === 'string' ? env.TEST_JWT_SECRET.trim() : '');
    if (!testSecret) {
      throw new ConfigError(
        'Missing test configuration: set JWT_SECRET or TEST_JWT_SECRET in the test environment.'
      );
    }
    return testSecret;
  }

  // Development mode: require JWT_SECRET (no hardcoded fallback); warn if weak without printing the value.
  if (!rawSecret) {
    throw new ConfigError(
      'Missing required configuration: JWT_SECRET must be set in .env for development. ' +
      'See .env.example for generation instructions.'
    );
  }
  if (
    KNOWN_PLACEHOLDER_SECRETS.has(rawSecret.toLowerCase()) ||
    rawSecret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH
  ) {
    console.warn(
      `[Config Warning] JWT_SECRET is shorter than ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters or uses a placeholder. ` +
      'This is rejected in production. Generate a 32-byte random secret before deploying.'
    );
  }
  return rawSecret;
}

/**
 * Validate and construct a frozen configuration object from an env map.
 * Exported separately so automated tests can verify validation rules without mutating process.env.
 */
export function loadConfig(env = process.env) {
  const rawNodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const nodeEnv = VALID_NODE_ENVS.has(rawNodeEnv) ? rawNodeEnv : 'development';

  const port = parsePort(env.PORT, 5000);
  const jwtSecret = resolveJwtSecret(env, nodeEnv);

  const mongoUri = (env.MONGODB_URI || env.MONGO_URI || '').trim() || 'mongodb://127.0.0.1:27017/chatbot';
  const rawStartupPolicy = (env.MONGO_STARTUP_POLICY || '').trim().toLowerCase();
  const mongoStartupPolicy =
    rawStartupPolicy === 'fail-fast' || rawStartupPolicy === 'degraded'
      ? rawStartupPolicy
      : (nodeEnv === 'production' ? 'fail-fast' : 'degraded');
  const jsonReadFallback = String(env.JSON_READ_FALLBACK || '').trim().toLowerCase() === 'true';
  const frontendUrl = (env.FRONTEND_URL || env.RENDER_EXTERNAL_URL || 'http://localhost:5173').trim();
  const corsOrigins = parseCorsOrigins(env.CORS_ORIGINS, frontendUrl);

  const dataDir = env.DATA_DIR && String(env.DATA_DIR).trim()
    ? path.resolve(String(env.DATA_DIR).trim())
    : path.join(__dirname, '..', 'data');

  const jsonBodyLimit = (env.JSON_BODY_LIMIT || '1mb').trim();
  const uploadLimit = (env.UPLOAD_LIMIT || '20mb').trim();

  const adminEmails = (env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);

  const rateLimit = Object.freeze({
    windowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000, 'RATE_LIMIT_WINDOW_MS'),
    max: parsePositiveInt(env.RATE_LIMIT_MAX, 100, 'RATE_LIMIT_MAX')
  });

  const security = Object.freeze({
    passwordMinLength: 8,
    passwordResetTtlMs: 15 * 60 * 1000,
    passwordResetMaxAttempts: 5
  });

  const rawEmbeddingProvider = (env.EMBEDDING_PROVIDER || '').trim().toLowerCase();
  const geminiApiKey = normalizeOptionalKey(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  const openaiApiKey = normalizeOptionalKey(env.OPENAI_API_KEY);
  const embeddingProvider =
    rawEmbeddingProvider === 'gemini' || rawEmbeddingProvider === 'openai'
      ? rawEmbeddingProvider
      : openaiApiKey
        ? 'openai'
        : geminiApiKey
          ? 'gemini'
          : 'openai';
  const defaultEmbeddingModel =
    embeddingProvider === 'gemini' ? 'text-embedding-004' : 'text-embedding-3-small';
  const embeddingModel = (env.EMBEDDING_MODEL || '').trim() || defaultEmbeddingModel;
  const rawMinSim = Number.parseFloat(env.MEMORY_MIN_SIMILARITY);
  const memoryMinSimilarity =
    Number.isFinite(rawMinSim) && rawMinSim >= 0 && rawMinSim <= 1 ? rawMinSim : 0.25;
  const memoryTopK = Math.min(20, parsePositiveInt(env.MEMORY_RETRIEVAL_TOP_K, 5, 'MEMORY_RETRIEVAL_TOP_K'));

  // Phase 3.6: Document Vector Search configuration
  const rawVectorStrategy = (env.VECTOR_SEARCH_STRATEGY || 'auto').trim().toLowerCase();
  const vectorSearchStrategy =
    rawVectorStrategy === 'atlas' || rawVectorStrategy === 'local' || rawVectorStrategy === 'auto'
      ? rawVectorStrategy
      : 'auto';
  const isAtlasUri =
    mongoUri.startsWith('mongodb+srv://') || /\.mongodb\.net(?:[/?]|$)/i.test(mongoUri);
  const rawAtlasEnabled = (env.ATLAS_VECTOR_SEARCH_ENABLED || '').trim().toLowerCase();
  const atlasVectorSearchEnabled =
    rawAtlasEnabled === 'true'
      ? true
      : rawAtlasEnabled === 'false'
        ? false
        : isAtlasUri;
  const atlasVectorIndexName =
    (env.ATLAS_VECTOR_INDEX_NAME || '').trim() || 'document_chunks_vector_index';
  const maxLocalCandidateChunks = Math.min(
    20000,
    parsePositiveInt(env.MAX_LOCAL_CANDIDATE_CHUNKS, 2000, 'MAX_LOCAL_CANDIDATE_CHUNKS')
  );
  const rawRagMinSim = Number.parseFloat(env.RAG_MIN_SIMILARITY);
  const ragMinSimilarity =
    Number.isFinite(rawRagMinSim) && rawRagMinSim >= 0 && rawRagMinSim <= 1 ? rawRagMinSim : 0.3;
  const ragTopK = Math.min(20, parsePositiveInt(env.RAG_TOP_K, 5, 'RAG_TOP_K'));
  const ragMaxContextChars = Math.min(
    32000,
    parsePositiveInt(env.RAG_MAX_CONTEXT_CHARS, 6000, 'RAG_MAX_CONTEXT_CHARS')
  );
  const ragMaxDocuments = Math.min(
    50,
    parsePositiveInt(env.RAG_MAX_DOCUMENTS, 10, 'RAG_MAX_DOCUMENTS')
  );

  // Phase 3.9: Hybrid search, reranking, and per-user document quotas
  const hybridEnabled =
    String(env.RAG_HYBRID_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const rawVectorWeight = Number.parseFloat(env.RAG_VECTOR_WEIGHT);
  const vectorWeight =
    Number.isFinite(rawVectorWeight) && rawVectorWeight >= 0 ? rawVectorWeight : 0.65;
  const rawKeywordWeight = Number.parseFloat(env.RAG_KEYWORD_WEIGHT);
  const keywordWeight =
    Number.isFinite(rawKeywordWeight) && rawKeywordWeight >= 0 ? rawKeywordWeight : 0.35;
  const rrfK = Math.min(200, parsePositiveInt(env.RAG_RRF_K, 60, 'RAG_RRF_K'));
  const rerankEnabled =
    String(env.RAG_RERANK_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const rerankMaxCandidates = Math.min(
    100,
    parsePositiveInt(env.RAG_RERANK_MAX_CANDIDATES, 25, 'RAG_RERANK_MAX_CANDIDATES')
  );

  const quotas = Object.freeze({
    maxDocumentsPerUser: parsePositiveInt(env.RAG_QUOTA_MAX_DOCUMENTS, 50, 'RAG_QUOTA_MAX_DOCUMENTS'),
    maxTotalBytesPerUser: parsePositiveInt(
      env.RAG_QUOTA_MAX_TOTAL_BYTES,
      100 * 1024 * 1024,
      'RAG_QUOTA_MAX_TOTAL_BYTES'
    ),
    maxChunksPerDocument: parsePositiveInt(
      env.RAG_QUOTA_MAX_CHUNKS_PER_DOC,
      500,
      'RAG_QUOTA_MAX_CHUNKS_PER_DOC'
    ),
    maxEmbeddingOpsPerDay: parsePositiveInt(
      env.RAG_QUOTA_MAX_EMBEDDINGS_PER_DAY,
      2000,
      'RAG_QUOTA_MAX_EMBEDDINGS_PER_DAY'
    ),
    maxRetrievalOpsPerDay: parsePositiveInt(
      env.RAG_QUOTA_MAX_RETRIEVALS_PER_DAY,
      500,
      'RAG_QUOTA_MAX_RETRIEVALS_PER_DAY'
    ),
    windowType: 'fixed_utc_day'
  });

  const rag = Object.freeze({
    vectorSearchStrategy,
    atlasVectorSearchEnabled,
    atlasVectorIndexName,
    maxLocalCandidateChunks,
    topK: ragTopK,
    minSimilarity: ragMinSimilarity,
    maxContextChars: ragMaxContextChars,
    maxDocuments: ragMaxDocuments,
    isAtlasUri,
    hybridEnabled,
    vectorWeight,
    keywordWeight,
    rrfK,
    rerankEnabled,
    rerankMaxCandidates,
    quotas
  });

  const ai = Object.freeze({
    geminiApiKey,
    openaiApiKey,
    groqApiKey: normalizeOptionalKey(env.GROQ_API_KEY),
    openrouterApiKey: normalizeOptionalKey(env.OPENROUTER_API_KEY || env.COPILOT_API_KEY),
    embeddings: Object.freeze({
      provider: embeddingProvider,
      model: embeddingModel,
      timeoutMs: parsePositiveInt(env.EMBEDDING_TIMEOUT_MS, 8000, 'EMBEDDING_TIMEOUT_MS'),
      topK: memoryTopK,
      minSimilarity: memoryMinSimilarity
    }),
    models: Object.freeze({
      gemini: MODEL_CONFIG.gemini.models,
      openai: MODEL_CONFIG.openai.defaultModel,
      groq: MODEL_CONFIG.groq.models,
      openrouter: MODEL_CONFIG.openrouter.defaultModel
    }),
    modelConfig: MODEL_CONFIG
  });

  // Phase 4.1: Centralized Tool Registry external credentials (ALL OPTIONAL)
  const tools = Object.freeze({
    githubToken: normalizeOptionalKey(env.GITHUB_TOKEN),
    weatherApiKey: normalizeOptionalKey(env.WEATHER_API_KEY || env.OPENWEATHER_API_KEY),
    currencyApiKey: normalizeOptionalKey(env.CURRENCY_API_KEY || env.EXCHANGERATE_API_KEY),
    searchApiKey: normalizeOptionalKey(env.SEARCH_API_KEY)
  });

  return Object.freeze({
    nodeEnv,
    isProduction: nodeEnv === 'production',
    isTest: nodeEnv === 'test',
    isDevelopment: nodeEnv === 'development',
    port,
    jwtSecret,
    jwtExpiresIn: (env.JWT_EXPIRES_IN || '7d').trim(),
    mongoUri,
    mongoStartupPolicy,
    jsonReadFallback,
    frontendUrl,
    corsOrigins: Object.freeze(corsOrigins),
    adminEmails: Object.freeze(adminEmails),
    dataDir,
    jsonBodyLimit,
    uploadLimit,
    rateLimit,
    security,
    ai,
    rag,
    tools
  });
}

export const config = loadConfig(process.env);
export default config;
