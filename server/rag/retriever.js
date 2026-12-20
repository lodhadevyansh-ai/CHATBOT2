import { config } from '../config/index.js';
import { embeddingService, validateVector } from '../services/embeddingService.js';
import {
  localRetrieveChunks,
  normalizeTopK,
  normalizeMinSimilarity,
  requireValidUserObjectId
} from './localRetriever.js';
import { atlasRetrieveChunks, isAtlasUnsupportedError } from './atlasRetriever.js';
import { keywordRetrieveChunks } from './keywordRetriever.js';
import { rerankChunks } from './reranker.js';

/**
 * Phase 3.6 + 3.9: Unified Document Chunk Retriever (Vector + Hybrid RRF + Reranker)
 *
 * Exposes a strategy-agnostic interface (`retrieveRelevantChunks`) over MongoDB
 * Atlas `$vectorSearch` and local cosine-similarity fallback, enhanced with
 * optional owner-scoped keyword search (Reciprocal Rank Fusion) and lightweight
 * deterministic reranking. Automatically latches from Atlas to local fallback in
 * `auto` mode when Atlas Vector Search or its index is unavailable.
 */

/**
 * Combines ranked vector and keyword candidate lists using weighted Reciprocal Rank Fusion (RRF).
 * Deduplicates by `chunkId` and preserves deterministic ordering on ties.
 */
export function fuseHybridResults(
  vectorChunks = [],
  keywordChunks = [],
  {
    vectorWeight = config.rag.vectorWeight,
    keywordWeight = config.rag.keywordWeight,
    rrfK = config.rag.rrfK
  } = {}
) {
  const k = Number.isInteger(rrfK) && rrfK > 0 ? rrfK : 60;
  const vWeight = typeof vectorWeight === 'number' && vectorWeight >= 0 ? vectorWeight : 0.65;
  const kWeight = typeof keywordWeight === 'number' && keywordWeight >= 0 ? keywordWeight : 0.35;

  const byId = new Map();

  vectorChunks.forEach((chunk, idx) => {
    const id = String(chunk?.chunkId || '');
    if (!id) return;
    const contrib = vWeight / (k + idx + 1);
    byId.set(id, {
      chunk,
      fusedScore: contrib,
      sources: new Set(['vector'])
    });
  });

  keywordChunks.forEach((chunk, idx) => {
    const id = String(chunk?.chunkId || '');
    if (!id) return;
    const contrib = kWeight / (k + idx + 1);
    const existing = byId.get(id);
    if (existing) {
      existing.fusedScore += contrib;
      existing.sources.add('keyword');
    } else {
      byId.set(id, {
        chunk,
        fusedScore: contrib,
        sources: new Set(['keyword'])
      });
    }
  });

  const fused = Array.from(byId.values()).map(({ chunk, fusedScore }) => ({
    ...chunk,
    score: Number(fusedScore.toFixed(6))
  }));

  fused.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const docCmp = String(a.documentId || '').localeCompare(String(b.documentId || ''));
    if (docCmp !== 0) return docCmp;
    return (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0);
  });

  return fused;
}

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
  hybridEnabled = config.rag.hybridEnabled,
  vectorWeight = config.rag.vectorWeight,
  keywordWeight = config.rag.keywordWeight,
  rrfK = config.rag.rrfK,
  rerankEnabled = config.rag.rerankEnabled,
  rerankMaxCandidates = config.rag.rerankMaxCandidates,
  embedSvc = embeddingService,
  atlasRetrieverFn = atlasRetrieveChunks,
  localRetrieverFn = localRetrieveChunks,
  keywordRetrieverFn = keywordRetrieveChunks,
  rerankerFn = rerankChunks,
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
    const resolvedVector = embedRes?.vector ?? embedRes?.embedding;
    const check = validateVector(resolvedVector);
    if (!check.valid) {
      throw createRetrieverError(
        'INVALID_QUERY_EMBEDDING',
        `Embedding service returned an invalid query vector: ${check.reason}`,
        502
      );
    }

    return {
      vector: resolvedVector,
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

    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    const useHybrid = Boolean(hybridEnabled && cleanQuery);
    const candidateTopK = useHybrid || rerankEnabled
      ? Math.min(20, Math.max(safeTopK * 2, safeTopK))
      : safeTopK;

    const commonArgs = {
      userId,
      queryEmbedding: resolved.vector,
      topK: candidateTopK,
      minSimilarity: safeMinSimilarity,
      documentIds,
      embeddingProvider: resolved.provider,
      embeddingModel: resolved.model
    };

    async function runVectorSearch() {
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

    const [vectorRes, keywordRes] = await Promise.all([
      runVectorSearch(),
      useHybrid
        ? keywordRetrieverFn({
            userId,
            query: cleanQuery,
            topK: candidateTopK,
            documentIds,
            maxCandidateChunks: maxLocalCandidateChunks
          }).catch(() => ({ chunks: [], strategy: 'keyword', meta: { failed: true } }))
        : Promise.resolve({ chunks: [], strategy: 'keyword', meta: { skipped: true } })
    ]);

    const vectorChunks = Array.isArray(vectorRes?.chunks) ? vectorRes.chunks : [];
    const keywordChunks = Array.isArray(keywordRes?.chunks) ? keywordRes.chunks : [];

    let combinedChunks = useHybrid
      ? fuseHybridResults(vectorChunks, keywordChunks, {
          vectorWeight,
          keywordWeight,
          rrfK
        })
      : vectorChunks;

    if (rerankEnabled && cleanQuery && combinedChunks.length > 0) {
      combinedChunks = rerankerFn(cleanQuery, combinedChunks, {
        enabled: true,
        topK: safeTopK,
        maxCandidates: rerankMaxCandidates
      });
    } else {
      combinedChunks = combinedChunks.slice(0, safeTopK);
    }

    return {
      chunks: combinedChunks,
      strategy: vectorRes?.strategy || activeStrategy,
      meta: {
        ...(vectorRes?.meta || {}),
        hybrid: useHybrid,
        reranked: Boolean(rerankEnabled && cleanQuery && combinedChunks.length > 0),
        vectorCandidates: vectorChunks.length,
        keywordCandidates: keywordChunks.length
      }
    };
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
