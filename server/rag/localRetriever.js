import mongoose from 'mongoose';
import Document from '../models/Document.js';
import DocumentChunk from '../models/DocumentChunk.js';
import { config } from '../config/index.js';
import { cosineSimilarity, validateVector } from '../services/embeddingService.js';

/**
 * Phase 3.6: Local Cosine-Similarity Document Chunk Retriever
 *
 * Fallback vector search for standard/local MongoDB deployments where Atlas
 * `$vectorSearch` is unavailable. Enforces strict per-user ownership,
 * deterministic candidate capping (MAX_LOCAL_CANDIDATE_CHUNKS), and embedding
 * dimension/model compatibility. Never returns raw embedding vectors.
 */

export const DEFAULT_MAX_LOCAL_CANDIDATE_CHUNKS = 2000;
const HARD_MAX_LOCAL_CANDIDATE_CHUNKS = 20000;

function createRetrievalError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

export function normalizeTopK(topK, fallback = config.rag.topK) {
  const raw = topK === undefined || topK === null ? fallback : Number(topK);
  if (!Number.isFinite(raw) || raw < 1) return Math.max(1, fallback);
  return Math.min(20, Math.floor(raw));
}

export function normalizeMinSimilarity(minSimilarity, fallback = config.rag.minSimilarity) {
  const raw = minSimilarity === undefined || minSimilarity === null ? fallback : Number(minSimilarity);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(1, raw));
}

export function normalizeCandidateCap(maxCandidateChunks) {
  const fallback = config.rag?.maxLocalCandidateChunks || DEFAULT_MAX_LOCAL_CANDIDATE_CHUNKS;
  const raw =
    maxCandidateChunks === undefined || maxCandidateChunks === null
      ? fallback
      : Number(maxCandidateChunks);
  if (!Number.isFinite(raw) || raw < 1) return fallback;
  return Math.min(HARD_MAX_LOCAL_CANDIDATE_CHUNKS, Math.floor(raw));
}

/**
 * Validates `userId` and converts it to a Mongoose ObjectId.
 */
export function requireValidUserObjectId(userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw createRetrievalError('INVALID_USER_ID', 'Authenticated userId is required for retrieval.', 401);
  }
  return new mongoose.Types.ObjectId(String(userId));
}

/**
 * Validates optional `documentIds` filter against the authenticated user's owned `Document` records.
 * Returns:
 * - `{ filtered: false, ownedDocIds: null, filenameMap: Map }` when no filter was provided.
 * - `{ filtered: true, ownedDocIds: ObjectId[], filenameMap: Map }` when a filter was provided.
 *   (If `ownedDocIds.length === 0`, the caller should return empty results immediately.)
 */
export async function resolveOwnedDocumentFilter({
  userObjectId,
  documentIds = [],
  documentModel = Document
}) {
  if (!Array.isArray(documentIds) || documentIds.length === 0) {
    return { filtered: false, ownedDocIds: null, filenameMap: new Map() };
  }

  const validIds = [];
  const seen = new Set();
  for (const rawId of documentIds) {
    const str = String(rawId || '').trim();
    if (!str || seen.has(str) || !mongoose.Types.ObjectId.isValid(str)) continue;
    seen.add(str);
    validIds.push(new mongoose.Types.ObjectId(str));
  }

  if (validIds.length === 0) {
    return { filtered: true, ownedDocIds: [], filenameMap: new Map() };
  }

  const ownedDocs = await documentModel
    .find(
      {
        userId: userObjectId,
        _id: mongoose.trusted({ $in: validIds })
      },
      { _id: 1, filename: 1 }
    )
    .lean();

  const filenameMap = new Map();
  const ownedDocIds = [];
  for (const doc of ownedDocs) {
    ownedDocIds.push(doc._id);
    filenameMap.set(String(doc._id), doc.filename);
  }

  return { filtered: true, ownedDocIds, filenameMap };
}

/**
 * Hydrates filenames for a set of owner-scoped documentIds.
 */
export async function hydrateDocumentFilenames({
  userObjectId,
  documentIds,
  existingMap = new Map(),
  documentModel = Document
}) {
  const missingIds = [];
  const seen = new Set();
  for (const id of documentIds) {
    const str = String(id || '');
    if (!str || existingMap.has(str) || seen.has(str) || !mongoose.Types.ObjectId.isValid(str)) {
      continue;
    }
    seen.add(str);
    missingIds.push(new mongoose.Types.ObjectId(str));
  }

  if (missingIds.length === 0) return existingMap;

  const docs = await documentModel
    .find(
      {
        userId: userObjectId,
        _id: mongoose.trusted({ $in: missingIds })
      },
      { _id: 1, filename: 1 }
    )
    .lean();

  for (const doc of docs) {
    existingMap.set(String(doc._id), doc.filename);
  }
  return existingMap;
}

/**
 * Performs bounded, owner-scoped local cosine similarity retrieval over stored `DocumentChunk`s.
 *
 * Deterministic candidate selection: newest chunks first (`{ createdAt: -1, _id: -1 }`),
 * strictly capped at `maxCandidateChunks` (default `config.rag.maxLocalCandidateChunks`).
 */
export async function localRetrieveChunks({
  userId,
  queryEmbedding,
  topK = config.rag.topK,
  minSimilarity = config.rag.minSimilarity,
  documentIds = [],
  maxCandidateChunks = config.rag.maxLocalCandidateChunks,
  embeddingProvider = null,
  embeddingModel = null,
  chunkModel = DocumentChunk,
  documentModel = Document
} = {}) {
  const userObjectId = requireValidUserObjectId(userId);
  const vectorCheck = validateVector(queryEmbedding);
  if (!vectorCheck.valid) {
    throw createRetrievalError(
      'INVALID_QUERY_EMBEDDING',
      `Invalid query embedding vector: ${vectorCheck.reason}`,
      400
    );
  }

  const safeTopK = normalizeTopK(topK);
  const safeMinSimilarity = normalizeMinSimilarity(minSimilarity);
  const candidateCap = normalizeCandidateCap(maxCandidateChunks);

  const docFilter = await resolveOwnedDocumentFilter({
    userObjectId,
    documentIds,
    documentModel
  });

  if (docFilter.filtered && docFilter.ownedDocIds.length === 0) {
    return {
      chunks: [],
      strategy: 'local',
      meta: {
        candidatesEvaluated: 0,
        totalMatchingChunks: 0,
        candidateCap,
        truncated: false,
        skippedInvalidVector: 0,
        skippedDimensionMismatch: 0,
        skippedIncompatibleModel: 0
      }
    };
  }

  const queryFilter = { userId: userObjectId };
  if (docFilter.filtered) {
    queryFilter.documentId = mongoose.trusted({ $in: docFilter.ownedDocIds });
  }

  const [candidates, totalMatchingChunks] = await Promise.all([
    chunkModel
      .find(queryFilter)
      .select('_id documentId chunkIndex page text embeddingProvider embeddingModel +embedding')
      .sort({ createdAt: -1, _id: -1 })
      .limit(candidateCap)
      .lean(),
    chunkModel.countDocuments(queryFilter)
  ]);

  let skippedInvalidVector = 0;
  let skippedDimensionMismatch = 0;
  let skippedIncompatibleModel = 0;
  const scored = [];

  for (const chunk of candidates) {
    if (embeddingProvider && chunk.embeddingProvider && chunk.embeddingProvider !== embeddingProvider) {
      skippedIncompatibleModel += 1;
      continue;
    }
    if (embeddingModel && chunk.embeddingModel && chunk.embeddingModel !== embeddingModel) {
      skippedIncompatibleModel += 1;
      continue;
    }

    const emb = chunk.embedding;
    if (!Array.isArray(emb) || emb.length === 0) {
      skippedInvalidVector += 1;
      continue;
    }
    if (emb.length !== queryEmbedding.length) {
      skippedDimensionMismatch += 1;
      continue;
    }

    const score = cosineSimilarity(queryEmbedding, emb);
    if (score === null) {
      skippedInvalidVector += 1;
      continue;
    }
    if (score < safeMinSimilarity) continue;

    scored.push({
      chunk,
      score
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const docCmp = String(a.chunk.documentId).localeCompare(String(b.chunk.documentId));
    if (docCmp !== 0) return docCmp;
    return (a.chunk.chunkIndex ?? 0) - (b.chunk.chunkIndex ?? 0);
  });

  const topHits = scored.slice(0, safeTopK);
  const filenameMap = await hydrateDocumentFilenames({
    userObjectId,
    documentIds: topHits.map((h) => h.chunk.documentId),
    existingMap: docFilter.filenameMap,
    documentModel
  });

  const chunks = topHits.map(({ chunk, score }) => ({
    chunkId: String(chunk._id),
    documentId: String(chunk.documentId),
    filename: filenameMap.get(String(chunk.documentId)) || 'Unknown document',
    page: typeof chunk.page === 'number' ? chunk.page : null,
    chunkIndex: chunk.chunkIndex,
    text: chunk.text,
    score: Number(score.toFixed(6))
  }));

  return {
    chunks,
    strategy: 'local',
    meta: {
      candidatesEvaluated: candidates.length,
      totalMatchingChunks,
      candidateCap,
      truncated: totalMatchingChunks > candidates.length,
      skippedInvalidVector,
      skippedDimensionMismatch,
      skippedIncompatibleModel
    }
  };
}
