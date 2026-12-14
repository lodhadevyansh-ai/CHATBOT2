import crypto from 'crypto';
import { config } from '../config/index.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';
import { createAIError, isAuthStatus, redactSecret } from '../ai/errors.js';

/**
 * Phase 3.4: Memory Embedding Service
 *
 * Generates and validates dense vector embeddings for saved user memories and chat queries
 * using the existing OpenAI or Gemini provider credentials and REST embedding APIs.
 * Never silently switches providers so stored vectors and query vectors stay in the same space.
 */

export const EMBEDDING_MODEL_DIMENSIONS = Object.freeze({
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
  'text-embedding-004': 768,
  'embedding-001': 768
});

export function buildMemoryEmbeddingText(memory) {
  if (!memory || typeof memory !== 'object') return '';
  const key = String(memory.key || '').trim();
  const value = String(memory.value || '').trim();
  const category = String(memory.category || 'fact').trim();
  if (!key || !value) return '';
  return `${category}: ${key} = ${value}`;
}

export function hashEmbeddingText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

/**
 * Validates that a vector is a non-empty array of finite numbers with non-zero norm
 * and optional exact dimension match.
 */
export function validateVector(vector, expectedDimensions = null) {
  if (!Array.isArray(vector) || vector.length === 0) {
    return { valid: false, reason: 'empty_or_non_array_vector' };
  }
  if (
    typeof expectedDimensions === 'number' &&
    expectedDimensions > 0 &&
    vector.length !== expectedDimensions
  ) {
    return {
      valid: false,
      reason: `dimension_mismatch: expected ${expectedDimensions}, got ${vector.length}`
    };
  }

  let normSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { valid: false, reason: 'non_finite_vector_element' };
    }
    normSq += v * v;
  }

  if (normSq === 0) {
    return { valid: false, reason: 'zero_norm_vector' };
  }

  return { valid: true, dimensions: vector.length, norm: Math.sqrt(normSq) };
}

/**
 * Computes cosine similarity between two equal-length non-zero finite vectors.
 * Returns null if vectors are invalid, zero-norm, or have mismatched dimensions.
 */
export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB)) return null;
  if (vecA.length === 0 || vecA.length !== vecB.length) return null;

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
      return null;
    }
    dot += a * b;
    normASq += a * a;
    normBSq += b * b;
  }

  if (normASq === 0 || normBSq === 0) return null;
  return dot / (Math.sqrt(normASq) * Math.sqrt(normBSq));
}

export function createEmbeddingService({
  provider = config.ai.embeddings.provider,
  model = config.ai.embeddings.model,
  apiKey = null,
  timeoutMs = config.ai.embeddings.timeoutMs,
  expectedDimensions = undefined,
  fetchImpl = null
} = {}) {
  const normalizedProvider = String(provider || 'openai').trim().toLowerCase();
  if (normalizedProvider !== 'openai' && normalizedProvider !== 'gemini') {
    throw new Error(`Unsupported embedding provider "${provider}". Use "openai" or "gemini".`);
  }

  const resolvedModel =
    String(model || '').trim() ||
    (normalizedProvider === 'gemini' ? 'text-embedding-004' : 'text-embedding-3-small');

  const resolvedExpectedDims =
    expectedDimensions !== undefined
      ? expectedDimensions
      : (EMBEDDING_MODEL_DIMENSIONS[resolvedModel] ?? null);

  function resolveApiKey() {
    if (typeof apiKey === 'string') return apiKey;
    return normalizedProvider === 'gemini' ? config.ai.geminiApiKey : config.ai.openaiApiKey;
  }

  async function doFetch(url, options, signal) {
    if (typeof fetchImpl === 'function') {
      return fetchImpl(url, { ...options, signal });
    }
    return fetchWithTimeout(url, options, timeoutMs, signal);
  }

  async function embedText(text, { taskType = 'RETRIEVAL_DOCUMENT', signal = null } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw createAIError(normalizedProvider, 'Cannot embed empty text.', {
        status: 400,
        code: 'EMPTY_EMBEDDING_INPUT'
      });
    }

    const key = resolveApiKey();
    if (!key) {
      throw createAIError(normalizedProvider, `Embedding provider "${normalizedProvider}" is not configured.`, {
        status: 503,
        code: 'NOT_CONFIGURED'
      });
    }

    if (signal?.aborted) {
      throw createAIError(normalizedProvider, 'Embedding request was aborted.', {
        code: 'ABORTED',
        callerAborted: true
      });
    }

    const cleanText = text.trim();

    try {
      let res;
      if (normalizedProvider === 'openai') {
        res = await doFetch(
          'https://api.openai.com/v1/embeddings',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${key}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: resolvedModel,
              input: cleanText
            })
          },
          signal
        );
      } else {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:embedContent?key=${encodeURIComponent(key)}`;
        res = await doFetch(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: `models/${resolvedModel}`,
              content: { parts: [{ text: cleanText }] },
              taskType
            })
          },
          signal
        );
      }

      let data;
      try {
        data = await res.json();
      } catch (parseErr) {
        throw createAIError(normalizedProvider, 'Embedding provider returned malformed JSON.', {
          status: res.status || null,
          code: 'MALFORMED_RESPONSE',
          secret: key,
          cause: parseErr
        });
      }

      if (!res.ok) {
        const safeMsg = redactSecret(data?.error?.message || `Embedding HTTP ${res.status}`, key);
        throw createAIError(normalizedProvider, safeMsg, {
          status: res.status,
          code: isAuthStatus(res.status) ? 'AUTH_ERROR' : res.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR',
          secret: key
        });
      }

      const rawVector =
        normalizedProvider === 'openai'
          ? data?.data?.[0]?.embedding
          : data?.embedding?.values;

      const check = validateVector(rawVector, resolvedExpectedDims);
      if (!check.valid) {
        throw createAIError(normalizedProvider, `Invalid embedding vector: ${check.reason}`, {
          status: res.status || null,
          code: 'INVALID_EMBEDDING_VECTOR'
        });
      }

      return {
        vector: rawVector,
        dimensions: check.dimensions,
        provider: normalizedProvider,
        model: resolvedModel
      };
    } catch (err) {
      if (err?.name === 'ProviderError') throw err;
      const safeMsg = redactSecret(err?.message || 'Embedding request failed.', key);
      throw createAIError(normalizedProvider, safeMsg, {
        code: signal?.aborted ? 'ABORTED' : err?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER_ERROR',
        callerAborted: Boolean(signal?.aborted),
        secret: key,
        cause: err
      });
    }
  }

  return {
    provider: normalizedProvider,
    model: resolvedModel,
    expectedDimensions: resolvedExpectedDims,

    isConfigured() {
      return Boolean(resolveApiKey());
    },

    embedText,

    embedMemory(memory, options = {}) {
      const text = typeof memory === 'string' ? memory : buildMemoryEmbeddingText(memory);
      return embedText(text, { ...options, taskType: 'RETRIEVAL_DOCUMENT' });
    },

    embedQuery(query, options = {}) {
      return embedText(query, { ...options, taskType: 'RETRIEVAL_QUERY' });
    }
  };
}

export const embeddingService = createEmbeddingService();
export default embeddingService;
