import mongoose from 'mongoose';
import Document from '../models/Document.js';
import { ConversationRepo } from '../repositories/index.js';
import { config } from '../config/index.js';
import { defaultDocumentRetriever } from './retriever.js';
import { consumeRetrievalQuota } from '../services/documentQuotaService.js';

/**
 * Phase 3.7: Chat Document Retrieval Service (RAG)
 *
 * Resolves conversation-scoped vs global user document scopes from persisted
 * server-side ownership, invokes the Phase 3.6 retriever, deduplicates and
 * bounds retrieved chunks within RAG_MAX_CONTEXT_CHARS and RAG_MAX_DOCUMENTS,
 * and falls back gracefully when no documents or no relevant chunks exist.
 */

export const VALID_DOCUMENT_SCOPES = Object.freeze(['global', 'conversation', 'none']);
const VALID_SCOPE_SET = new Set(VALID_DOCUMENT_SCOPES);

function createChatRetrievalError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

/**
 * Normalizes a requested documentScope. Returns null if an unsupported value is passed.
 */
export function normalizeDocumentScope(rawScope, fallback = 'global') {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    return fallback;
  }
  const normalized = String(rawScope).trim().toLowerCase();
  return VALID_SCOPE_SET.has(normalized) ? normalized : null;
}

function truncateTextCleanly(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const suffix = ' [...truncated]';
  if (maxChars <= suffix.length + 16) {
    return text.slice(0, Math.max(0, maxChars)).trim();
  }
  const budget = maxChars - suffix.length;
  let cut = text.lastIndexOf(' ', budget);
  if (cut < Math.floor(budget * 0.5)) {
    cut = budget;
  }
  return `${text.slice(0, cut).trim()}${suffix}`;
}

/**
 * Deterministically orders, deduplicates, and bounds retrieved chunks by
 * distinct document limit (`maxDocuments`) and total text character budget (`maxContextChars`).
 * Preserves chunkId, documentId, filename, page, chunkIndex, and score for Phase 3.8.
 */
export function selectAndBoundRetrievedChunks(
  chunks = [],
  {
    maxContextChars = config.rag.maxContextChars,
    maxDocuments = config.rag.maxDocuments
  } = {}
) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return { chunks: [], truncated: false, deduplicatedCount: 0, distinctDocumentCount: 0 };
  }

  const safeMaxChars =
    Number.isInteger(maxContextChars) && maxContextChars > 0
      ? maxContextChars
      : config.rag.maxContextChars;
  const safeMaxDocs =
    Number.isInteger(maxDocuments) && maxDocuments > 0
      ? maxDocuments
      : config.rag.maxDocuments;

  // Deterministic ordering: descending score, then documentId, then chunkIndex
  const sorted = [...chunks].sort((a, b) => {
    const scoreA = typeof a?.score === 'number' ? a.score : 0;
    const scoreB = typeof b?.score === 'number' ? b.score : 0;
    if (scoreB !== scoreA) return scoreB - scoreA;
    const docCmp = String(a?.documentId || '').localeCompare(String(b?.documentId || ''));
    if (docCmp !== 0) return docCmp;
    return (a?.chunkIndex ?? 0) - (b?.chunkIndex ?? 0);
  });

  const seenChunkIds = new Set();
  const seenNormalizedText = new Set();
  const seenDocIds = new Set();
  const selected = [];
  let usedChars = 0;
  let truncated = false;
  let deduplicatedCount = 0;

  for (const chunk of sorted) {
    if (!chunk || typeof chunk.text !== 'string') continue;
    const trimmedText = chunk.text.trim();
    if (!trimmedText) continue;

    const chunkId = String(chunk.chunkId || '');
    const docId = String(chunk.documentId || '');
    const normText = trimmedText.replace(/\s+/g, ' ').toLowerCase();

    if ((chunkId && seenChunkIds.has(chunkId)) || seenNormalizedText.has(normText)) {
      deduplicatedCount += 1;
      continue;
    }

    if (docId && !seenDocIds.has(docId) && seenDocIds.size >= safeMaxDocs) {
      truncated = true;
      continue;
    }

    const remainingChars = safeMaxChars - usedChars;
    if (remainingChars <= 0) {
      truncated = true;
      break;
    }

    let finalText = trimmedText;
    if (trimmedText.length > remainingChars) {
      // Avoid appending a tiny unreadable tail when we already have good context.
      if (selected.length > 0 && remainingChars < 120) {
        truncated = true;
        break;
      }
      finalText = truncateTextCleanly(trimmedText, remainingChars);
      truncated = true;
    }

    if (!finalText) continue;

    if (chunkId) seenChunkIds.add(chunkId);
    seenNormalizedText.add(normText);
    if (docId) seenDocIds.add(docId);
    usedChars += finalText.length;

    selected.push({
      chunkId,
      documentId: docId,
      filename: String(chunk.filename || 'Document'),
      page: typeof chunk.page === 'number' ? chunk.page : null,
      chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : 0,
      text: finalText,
      score: typeof chunk.score === 'number' ? chunk.score : 0
    });
  }

  return {
    chunks: selected,
    truncated,
    deduplicatedCount,
    distinctDocumentCount: seenDocIds.size
  };
}

/**
 * Resolves document scope, validates ownership, retrieves relevant document chunks via
 * Phase 3.6 `retriever`, and returns bounded chunks ready for `contextBuilder`.
 */
export async function retrieveChatDocumentContext({
  userId,
  query = '',
  queryEmbedding = undefined,
  conversationId = null,
  documentScope = 'global',
  documentIds = [],
  topK = config.rag.topK,
  minSimilarity = config.rag.minSimilarity,
  maxContextChars = config.rag.maxContextChars,
  maxDocuments = config.rag.maxDocuments,
  requireDocuments = false,
  signal = null,
  retriever = defaultDocumentRetriever,
  conversationRepo = ConversationRepo,
  documentModel = Document,
  enforceQuota = true,
  quotaConfig = null
} = {}) {
  const scope = normalizeDocumentScope(documentScope);
  if (!scope) {
    throw createChatRetrievalError(
      'INVALID_DOCUMENT_SCOPE',
      `Invalid documentScope "${documentScope}". Allowed values: global, conversation, none.`,
      400
    );
  }

  // Guests or unauthenticated requests never access stored user documents.
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return {
      chunks: [],
      scope: 'none',
      strategy: null,
      skipped: true,
      unavailable: false,
      truncated: false,
      reason: 'unauthenticated'
    };
  }

  if (scope === 'none') {
    return {
      chunks: [],
      scope: 'none',
      strategy: null,
      skipped: true,
      unavailable: false,
      truncated: false,
      reason: 'scope_disabled'
    };
  }

  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  if (!cleanQuery && !Array.isArray(queryEmbedding)) {
    return {
      chunks: [],
      scope,
      strategy: null,
      skipped: true,
      unavailable: false,
      truncated: false,
      reason: 'empty_query'
    };
  }

  const userObjectId = new mongoose.Types.ObjectId(String(userId));
  let scopedDocumentIds = [];

  if (scope === 'conversation') {
    if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
      return {
        chunks: [],
        scope: 'conversation',
        strategy: null,
        skipped: true,
        unavailable: false,
        truncated: false,
        reason: 'no_conversation'
      };
    }

    const conversation = await conversationRepo.findByIdForUser(conversationId, userId);
    if (!conversation) {
      throw createChatRetrievalError('CONVERSATION_NOT_FOUND', 'Conversation not found.', 404);
    }

    const persistedDocIds = Array.isArray(conversation.documentIds)
      ? conversation.documentIds.map((id) => String(id))
      : [];

    if (persistedDocIds.length === 0) {
      return {
        chunks: [],
        scope: 'conversation',
        strategy: null,
        skipped: true,
        unavailable: false,
        truncated: false,
        reason: 'no_conversation_documents'
      };
    }

    // If caller passes documentIds in conversation scope, strictly intersect with
    // server-side persisted conversation documents (never allow expanding scope).
    if (Array.isArray(documentIds) && documentIds.length > 0) {
      const persistedSet = new Set(persistedDocIds);
      scopedDocumentIds = documentIds
        .map((id) => String(id || '').trim())
        .filter((id) => persistedSet.has(id));
      if (scopedDocumentIds.length === 0) {
        return {
          chunks: [],
          scope: 'conversation',
          strategy: null,
          skipped: true,
          unavailable: false,
          truncated: false,
          reason: 'no_matching_conversation_documents'
        };
      }
    } else {
      scopedDocumentIds = persistedDocIds;
    }
  } else {
    // Global scope: short-circuit cleanly if user has no completed documents.
    const hasCompletedDocs = await documentModel.exists({
      userId: userObjectId,
      status: 'completed'
    });
    if (!hasCompletedDocs) {
      return {
        chunks: [],
        scope: 'global',
        strategy: null,
        skipped: true,
        unavailable: false,
        truncated: false,
        reason: 'no_user_documents'
      };
    }

    if (Array.isArray(documentIds) && documentIds.length > 0) {
      scopedDocumentIds = documentIds
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .slice(0, maxDocuments);
    }
  }

  try {
    if (enforceQuota) {
      await consumeRetrievalQuota(String(userId), 1, { quotaConfig });
    }

    const retrieval = await retriever.retrieveRelevantChunks({
      userId: String(userId),
      query: cleanQuery,
      queryEmbedding,
      topK,
      minSimilarity,
      documentIds: scopedDocumentIds,
      signal
    });

    const bounded = selectAndBoundRetrievedChunks(retrieval?.chunks || [], {
      maxContextChars,
      maxDocuments
    });

    return {
      chunks: bounded.chunks,
      scope,
      strategy: retrieval?.strategy || null,
      skipped: false,
      unavailable: false,
      truncated: bounded.truncated || Boolean(retrieval?.meta?.truncated),
      distinctDocumentCount: bounded.distinctDocumentCount,
      deduplicatedCount: bounded.deduplicatedCount,
      reason: bounded.chunks.length > 0 ? 'ok' : 'no_relevant_chunks'
    };
  } catch (err) {
    if (signal?.aborted || err?.callerAborted || err?.code === 'ABORTED') {
      throw err;
    }
    if (requireDocuments) {
      throw createChatRetrievalError(
        'DOCUMENT_RETRIEVAL_UNAVAILABLE',
        'Document retrieval is temporarily unavailable. Please try again shortly.',
        503
      );
    }
    return {
      chunks: [],
      scope,
      strategy: null,
      skipped: false,
      unavailable: true,
      truncated: false,
      reason: err?.code || 'retrieval_error'
    };
  }
}
