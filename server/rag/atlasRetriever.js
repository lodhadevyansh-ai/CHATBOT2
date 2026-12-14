import Document from '../models/Document.js';
import DocumentChunk from '../models/DocumentChunk.js';
import { config } from '../config/index.js';
import { validateVector } from '../services/embeddingService.js';
import {
  normalizeTopK,
  normalizeMinSimilarity,
  requireValidUserObjectId,
  resolveOwnedDocumentFilter,
  hydrateDocumentFilenames
} from './localRetriever.js';

/**
 * Phase 3.6: MongoDB Atlas `$vectorSearch` Document Chunk Retriever
 *
 * Executes server-side ANN vector search via `$vectorSearch` with mandatory
 * `userId` pre-filtering, optional owner-verified `documentId` pre-filtering,
 * and optional embedding provider/model pre-filtering. Never projects or
 * returns raw embedding vectors.
 */

const ATLAS_UNAVAILABLE_CODES = new Set([
  40324, // Unrecognized pipeline stage name: '$vectorSearch'
  291,   // NoQueryExecutionPlans / Atlas Search unavailable
  31082, // $vectorSearch only supported on Atlas
  26,    // NamespaceNotFound
  27     // IndexNotFound
]);

/**
 * Identifies MongoDB errors indicating Atlas `$vectorSearch` is unavailable
 * on the current deployment or the configured vector index is missing/unready.
 */
export function isAtlasUnsupportedError(err) {
  if (!err) return false;
  if (err.code === 'ATLAS_VECTOR_SEARCH_UNAVAILABLE') return true;
  const numericCode = Number(err.code);
  if (Number.isInteger(numericCode) && ATLAS_UNAVAILABLE_CODES.has(numericCode)) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('$vectorsearch') ||
    msg.includes('unrecognized pipeline stage') ||
    msg.includes('atlas search') ||
    msg.includes('vector search index') ||
    msg.includes('index not found') ||
    msg.includes('search index') ||
    msg.includes('mongot')
  );
}

/**
 * Builds the MongoDB `$vectorSearch` aggregation pipeline for `DocumentChunk`.
 * Exported separately for transparent testing and verification.
 */
export function buildAtlasVectorSearchPipeline({
  userObjectId,
  queryEmbedding,
  topK,
  minSimilarity,
  ownedDocIds = null,
  indexName = config.rag.atlasVectorIndexName,
  numCandidates = null,
  embeddingProvider = null,
  embeddingModel = null
}) {
  const filter = { userId: userObjectId };
  if (Array.isArray(ownedDocIds) && ownedDocIds.length > 0) {
    filter.documentId = { $in: ownedDocIds };
  }
  if (embeddingProvider) {
    filter.embeddingProvider = embeddingProvider;
  }
  if (embeddingModel) {
    filter.embeddingModel = embeddingModel;
  }

  const candidateLimit = Math.max(topK * 2, topK);
  const resolvedNumCandidates =
    Number.isInteger(numCandidates) && numCandidates >= candidateLimit
      ? numCandidates
      : Math.max(topK * 10, 50);

  return [
    {
      $vectorSearch: {
        index: indexName,
        path: 'embedding',
        queryVector: queryEmbedding,
        numCandidates: resolvedNumCandidates,
        limit: candidateLimit,
        filter
      }
    },
    {
      $project: {
        _id: 1,
        documentId: 1,
        chunkIndex: 1,
        page: 1,
        text: 1,
        embeddingProvider: 1,
        embeddingModel: 1,
        score: { $meta: 'vectorSearchScore' }
      }
    },
    {
      $match: {
        score: { $gte: minSimilarity }
      }
    },
    {
      $limit: topK
    }
  ];
}

/**
 * Performs MongoDB Atlas `$vectorSearch` over `DocumentChunk` records scoped to `userId`.
 */
export async function atlasRetrieveChunks({
  userId,
  queryEmbedding,
  topK = config.rag.topK,
  minSimilarity = config.rag.minSimilarity,
  documentIds = [],
  indexName = config.rag.atlasVectorIndexName,
  numCandidates = null,
  embeddingProvider = null,
  embeddingModel = null,
  chunkModel = DocumentChunk,
  documentModel = Document
} = {}) {
  const userObjectId = requireValidUserObjectId(userId);
  const vectorCheck = validateVector(queryEmbedding);
  if (!vectorCheck.valid) {
    const err = new Error(`Invalid query embedding vector: ${vectorCheck.reason}`);
    err.code = 'INVALID_QUERY_EMBEDDING';
    err.status = 400;
    throw err;
  }

  const safeTopK = normalizeTopK(topK);
  const safeMinSimilarity = normalizeMinSimilarity(minSimilarity);

  const docFilter = await resolveOwnedDocumentFilter({
    userObjectId,
    documentIds,
    documentModel
  });

  if (docFilter.filtered && docFilter.ownedDocIds.length === 0) {
    return {
      chunks: [],
      strategy: 'atlas',
      meta: {
        indexName,
        truncated: false
      }
    };
  }

  const pipeline = buildAtlasVectorSearchPipeline({
    userObjectId,
    queryEmbedding,
    topK: safeTopK,
    minSimilarity: safeMinSimilarity,
    ownedDocIds: docFilter.filtered ? docFilter.ownedDocIds : null,
    indexName,
    numCandidates,
    embeddingProvider,
    embeddingModel
  });

  let rows;
  try {
    rows = await chunkModel.aggregate(pipeline);
  } catch (err) {
    if (isAtlasUnsupportedError(err)) {
      const wrapped = new Error(
        `Atlas Vector Search is unavailable for index "${indexName}".`
      );
      wrapped.code = 'ATLAS_VECTOR_SEARCH_UNAVAILABLE';
      wrapped.status = 503;
      throw wrapped;
    }
    const wrapped = new Error('Vector search query failed.');
    wrapped.code = 'VECTOR_SEARCH_FAILED';
    wrapped.status = 500;
    throw wrapped;
  }

  const safeRows = Array.isArray(rows) ? rows : [];
  const filteredRows = safeRows
    .filter((row) => typeof row?.score === 'number' && Number.isFinite(row.score) && row.score >= safeMinSimilarity)
    .slice(0, safeTopK);

  const filenameMap = await hydrateDocumentFilenames({
    userObjectId,
    documentIds: filteredRows.map((r) => r.documentId),
    existingMap: docFilter.filenameMap,
    documentModel
  });

  const chunks = filteredRows.map((row) => ({
    chunkId: String(row._id),
    documentId: String(row.documentId),
    filename: filenameMap.get(String(row.documentId)) || 'Unknown document',
    page: typeof row.page === 'number' ? row.page : null,
    chunkIndex: row.chunkIndex,
    text: row.text,
    score: Number(row.score.toFixed(6))
  }));

  return {
    chunks,
    strategy: 'atlas',
    meta: {
      indexName,
      truncated: false
    }
  };
}
