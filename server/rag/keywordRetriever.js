import mongoose from 'mongoose';
import Document from '../models/Document.js';
import DocumentChunk from '../models/DocumentChunk.js';
import { config } from '../config/index.js';
import {
  normalizeTopK,
  normalizeCandidateCap,
  requireValidUserObjectId,
  resolveOwnedDocumentFilter,
  hydrateDocumentFilenames
} from './localRetriever.js';

/**
 * Phase 3.9: Owner-Scoped Keyword Retriever for Hybrid RAG
 *
 * Uses MongoDB `$text` search on `DocumentChunk.text` scoped strictly to
 * `userId` (and optional owner-verified `documentIds`). If the `$text` index is
 * not yet created in an ephemeral test DB, falls back to bounded tokenized
 * scoring over the user's capped chunks. Never returns embedding vectors.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'for', 'from',
  'how', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to',
  'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with'
]);

export function tokenizeQueryTerms(query = '') {
  if (typeof query !== 'string') return [];
  const raw = query
    .toLowerCase()
    .replace(/[^a-z0-9_.\-/]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return [...new Set(raw)].slice(0, 24);
}

function isMissingTextIndexError(err) {
  if (!err) return false;
  if (err.code === 27 || err.code === 291) return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('text index required') || msg.includes('no text index');
}

function scoreTokensLocally(text, terms) {
  if (!text || terms.length === 0) return 0;
  const lower = text.toLowerCase();
  let matchedTerms = 0;
  let totalHits = 0;
  for (const term of terms) {
    let idx = lower.indexOf(term);
    if (idx !== -1) {
      matchedTerms += 1;
      let count = 0;
      while (idx !== -1 && count < 10) {
        count += 1;
        idx = lower.indexOf(term, idx + term.length);
      }
      totalHits += count;
    }
  }
  if (matchedTerms === 0) return 0;
  const coverage = matchedTerms / terms.length;
  const tfBoost = Math.min(1, totalHits / (terms.length * 3));
  return Number((coverage * 0.7 + tfBoost * 0.3).toFixed(6));
}

/**
 * Performs bounded, owner-scoped keyword search over `DocumentChunk`s.
 */
export async function keywordRetrieveChunks({
  userId,
  query = '',
  topK = config.rag.topK,
  documentIds = [],
  maxCandidateChunks = config.rag.maxLocalCandidateChunks,
  chunkModel = DocumentChunk,
  documentModel = Document
} = {}) {
  const userObjectId = requireValidUserObjectId(userId);
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  const terms = tokenizeQueryTerms(cleanQuery);

  if (!cleanQuery || terms.length === 0) {
    return {
      chunks: [],
      strategy: 'keyword',
      meta: { mode: 'skipped_empty_terms', candidatesEvaluated: 0 }
    };
  }

  const safeTopK = normalizeTopK(topK);
  const candidateCap = normalizeCandidateCap(maxCandidateChunks);

  const docFilter = await resolveOwnedDocumentFilter({
    userObjectId,
    documentIds,
    documentModel
  });

  if (docFilter.filtered && docFilter.ownedDocIds.length === 0) {
    return {
      chunks: [],
      strategy: 'keyword',
      meta: { mode: 'empty_doc_filter', candidatesEvaluated: 0 }
    };
  }

  const baseFilter = { userId: userObjectId };
  if (docFilter.filtered) {
    baseFilter.documentId = mongoose.trusted({ $in: docFilter.ownedDocIds });
  }

  let rows = [];
  let mode = 'mongo_text';

  try {
    const textFilter = {
      ...baseFilter,
      $text: mongoose.trusted({ $search: cleanQuery })
    };
    const rawRows = await chunkModel
      .find(textFilter, {
        _id: 1,
        documentId: 1,
        chunkIndex: 1,
        page: 1,
        text: 1,
        textScore: { $meta: 'textScore' }
      })
      .sort({ textScore: { $meta: 'textScore' }, _id: 1 })
      .limit(Math.min(candidateCap, Math.max(safeTopK * 4, 20)))
      .lean();

    rows = rawRows.map((r) => ({
      chunk: r,
      score: typeof r.textScore === 'number' && Number.isFinite(r.textScore) ? r.textScore : 0
    }));
  } catch (err) {
    if (!isMissingTextIndexError(err)) {
      throw err;
    }
    mode = 'local_token_fallback';
    const candidates = await chunkModel
      .find(baseFilter)
      .select('_id documentId chunkIndex page text')
      .sort({ createdAt: -1, _id: -1 })
      .limit(candidateCap)
      .lean();

    for (const chunk of candidates) {
      const score = scoreTokensLocally(chunk.text, terms);
      if (score > 0) {
        rows.push({ chunk, score });
      }
    }
    rows.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const docCmp = String(a.chunk.documentId).localeCompare(String(b.chunk.documentId));
      if (docCmp !== 0) return docCmp;
      return (a.chunk.chunkIndex ?? 0) - (b.chunk.chunkIndex ?? 0);
    });
  }

  const topRows = rows.slice(0, safeTopK);
  const filenameMap = await hydrateDocumentFilenames({
    userObjectId,
    documentIds: topRows.map((r) => r.chunk.documentId),
    existingMap: docFilter.filenameMap,
    documentModel
  });

  const chunks = topRows.map(({ chunk, score }) => ({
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
    strategy: 'keyword',
    meta: {
      mode,
      candidatesEvaluated: rows.length
    }
  };
}
