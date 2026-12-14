import { config } from '../config/index.js';
import { embeddingService, validateVector } from '../services/embeddingService.js';
import {
  localRetrieveChunks,
  normalizeTopK,
  normalizeMinSimilarity,
  requireValidUserObjectId
} from './localRetriever.js';
import { atlasRetrieveChunks, isAtlasUnsupportedError } from './atlasRetriever.js';

/**
 * Phase 3.6: Unified Document Chunk Vector Retriever
 *
 * Exposes a strategy-agnostic interface (`retrieveRelevantChunks`) over MongoDB
 * Atlas `$vectorSearch` and local cosine-similarity fallback. Automatically
 * latches from Atlas to local fallback in `auto` mode when Atlas Vector Search
 * or its index is unavailable, avoiding unpredictable per-request switching.
 */

function createRetrieverError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

export function createDocumentRetriever({
  strategy = config.rag.vectorSearchStrategy,
  atlasEnabled = config.rag.atlasVectorSearchEnabled,
  atlasIndexName = config.rag.atlasVectorIndexName,
  maxLocalCandidateChunks = config.rag.maxLocalCandidateChunks,
  embedSvc = embeddingService,
  atlasRetrieverFn = atlasRetrieveChunks,
  localRetrieverFn = localRetrieveChunks,
  logger = console
} = {}) {
  const configuredStrategy =
    strategy === 'atlas' || strategy === 'local' || strategy === 'auto' ? strategy : 'auto';

  let activeStrategy =
    configuredStrategy === 'local'
      ? 'local'
      : configuredStrategy === 'atlas'
        ? 'atlas'
        : atlasEnabled
          ? 'atlas'
          : 'local';

  let strategyLogged = false;

  function logActiveStrategyOnce(reason = null) {
    if (strategyLogged) return;
    strategyLogged = true;
    if (logger && typeof logger.info === 'function') {
      const suffix = reason ? ` (${reason})` : '';
      logger.info(`[RAG Retriever] Active vector search strategy: ${activeStrategy}${suffix}`);
    }
  }

  /**
   * Resolves a validated query embedding vector + optional model metadata.
   * Reuses a caller-provided `queryEmbedding` without calling the embedding API;
   * otherwise embeds `query` once via the existing Phase 3.4 `embeddingService`.
   */
  async function resolveQueryVector({ query, queryEmbedding, embeddingProvider, embeddingModel, signal }) {
    if (queryEmbedding !== undefined && queryEmbedding !== null) {
      const check = validateVector(queryEmbedding);
      if (!check.valid) {
        throw createRetrieverError(
          'INVALID_QUERY_EMBEDDING',
          `Invalid query embedding vector: ${check.reason}`,
          400
        );
      }
      return {
        vector: queryEmbedding,
        provider: embeddingProvider || null,
        model: embeddingModel || null
      };
    }

    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery) {
      throw createRetrieverError(
        'INVALID_RETRIEVAL_QUERY',
        'Either a non-empty query string or a valid queryEmbedding vector is required.',
        400
      );
    }

    const embedRes = await embedSvc.embedQuery(cleanQuery, { signal });
    const check = validateVector(embedRes?.embedding);
    if (!check.valid) {
      throw createRetrieverError(
        'INVALID_QUERY_EMBEDDING',
        `Embedding service returned an invalid query vector: ${check.reason}`,
        502
      );
    }

    return {
      vector: embedRes.embedding,
      provider: embeddingProvider || embedRes.provider || null,
      model: embeddingModel || embedRes.model || null
    };
  }

  /**
   * Retrieves the top-k most semantically relevant document chunks for the authenticated user.
   *
   * @param {{
   *   userId: string,
   *   query?: string,
   *   queryEmbedding?: number[],
   *   topK?: number,
   *   minSimilarity?: number,
   *   documentIds?: string[],
   *   embeddingProvider?: string | null,
   *   embeddingModel?: string | null,
   *   signal?: AbortSignal
   * }} params
   * @returns {Promise<{
   *   chunks: Array<{
   *     chunkId: string,
   *     documentId: string,
   *     filename: string,
   *     page: number | null,
   *     chunkIndex: number,
   *     text: string,
   *     score: number
   *   }>,
   *   strategy: 'atlas' | 'local',
   *   meta: Object
   * }>}
   */
  async function retrieveRelevantChunks({
    userId,
    query,
    queryEmbedding,
    topK = config.rag.topK,
    minSimilarity = config.rag.minSimilarity,
    documentIds = [],
    embeddingProvider = null,
    embeddingModel = null,
    signal
  } = {}) {
    // Enforce authenticated userId before any embedding API call or DB query.
    requireValidUserObjectId(userId);

    const safeTopK = normalizeTopK(topK);
    const safeMinSimilarity = normalizeMinSimilarity(minSimilarity);

    const resolved = await resolveQueryVector({
      query,
      queryEmbedding,
      embeddingProvider,
      embeddingModel,
      signal
    });

    const commonArgs = {
      userId,
      queryEmbedding: resolved.vector,
      topK: safeTopK,
      minSimilarity: safeMinSimilarity,
      documentIds,
      embeddingProvider: resolved.provider,
      embeddingModel: resolved.model
    };

    if (activeStrategy === 'atlas') {
      try {
        const res = await atlasRetrieverFn({
          ...commonArgs,
          indexName: atlasIndexName
        });
        logActiveStrategyOnce(`index=${atlasIndexName}`);
        return res;
      } catch (err) {
        if (configuredStrategy === 'auto' && isAtlasUnsupportedError(err)) {
          activeStrategy = 'local';
          strategyLogged = true;
          if (logger && typeof logger.warn === 'function') {
            logger.warn(
              `[RAG Retriever] Atlas Vector Search unavailable (index="${atlasIndexName}"); ` +
              `latching to local cosine fallback (cap=${maxLocalCandidateChunks}).`
            );
          }
          return localRetrieverFn({
            ...commonArgs,
            maxCandidateChunks: maxLocalCandidateChunks
          });
        }
        throw err;
      }
    }

    logActiveStrategyOnce(`cap=${maxLocalCandidateChunks}`);
    return localRetrieverFn({
      ...commonArgs,
      maxCandidateChunks: maxLocalCandidateChunks
    });
  }

  return {
    getActiveStrategy() {
      return activeStrategy;
    },
    retrieveRelevantChunks
  };
}

export const defaultDocumentRetriever = createDocumentRetriever();

export function retrieveRelevantChunks(params) {
  return defaultDocumentRetriever.retrieveRelevantChunks(params);
}

export default defaultDocumentRetriever;
