import { AttachmentRepo, DocumentRepo, DocumentChunkRepo } from '../repositories/index.js';
import {
  DOCUMENT_UPLOAD_LIMITS,
  validateDocumentUpload,
  extractDocumentPages
} from './fileParserService.js';
import { chunkDocumentPages, DEFAULT_CHUNKER_CONFIG } from '../rag/chunker.js';
import { embeddingService, validateVector } from './embeddingService.js';

/**
 * Phase 3.5: Document Ingestion Service
 *
 * Orchestrates:
 *   Validate upload -> Store original in Attachment/GridFS -> Create Document
 *   -> Extract text (page-aware) -> Chunk text deterministically
 *   -> Generate embeddings (bounded concurrency) -> Store DocumentChunk records.
 *
 * Never logs document text or secrets. Preserves original Attachment on failure.
 */

export const DEFAULT_EMBEDDING_CONCURRENCY = 3;
const MAX_EMBEDDING_CONCURRENCY = 8;

const inFlightDocuments = new Set();

/**
 * Serializes a Document Mongoose record into a safe API response object
 * containing metadata only (never raw bytes, storageRef, text, or embeddings).
 * @param {Object | null} doc
 * @returns {Object | null}
 */
export function serializeDocument(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    filename: doc.filename,
    mimeType: doc.mimeType,
    size: doc.size,
    status: doc.status,
    pageCount: typeof doc.pageCount === 'number' ? doc.pageCount : null,
    extractedTextLength: doc.extractedTextLength || 0,
    chunkCount: doc.chunkCount || 0,
    embeddingProvider: doc.embeddingProvider || null,
    embeddingModel: doc.embeddingModel || null,
    error: doc.error || null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    processedAt: doc.processedAt ? new Date(doc.processedAt).toISOString() : null
  };
}

function sanitizeSafeErrorMessage(err) {
  if (!err) return 'Document processing failed.';
  const raw = typeof err.message === 'string' && err.message.trim()
    ? err.message.trim()
    : 'Document processing failed.';
  const redacted = raw
    .replace(/\b(?:sk|gsk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:api_?key|key|token)=)[^&\s]+/gi, '$1[REDACTED]');
  // Strip any accidental stack trace lines.
  const firstLine = redacted.split('\n')[0].trim();
  return firstLine.slice(0, 300) || 'Document processing failed.';
}

/**
 * Runs an async mapper over `items` with strictly bounded concurrency.
 * Stops dispatching new items as soon as any worker fails.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} workerFn
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, workerFn) {
  const limit = Math.max(
    1,
    Math.min(
      MAX_EMBEDDING_CONCURRENCY,
      Number.isInteger(concurrency) ? concurrency : DEFAULT_EMBEDDING_CONCURRENCY
    )
  );
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;

  async function worker() {
    while (!firstError) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      try {
        results[idx] = await workerFn(items[idx], idx);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  }

  const workerCount = Math.min(limit, items.length);
  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  if (firstError) {
    throw firstError;
  }
  return results;
}

function resolveFormatFromDoc(doc) {
  const name = String(doc?.filename || '').toLowerCase();
  const mime = String(doc?.mimeType || '').toLowerCase();
  if (name.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
  if (
    name.endsWith('.docx') ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/docx'
  ) {
    return 'docx';
  }
  if (name.endsWith('.md') || name.endsWith('.markdown') || mime === 'text/markdown') return 'md';
  return 'txt';
}

/**
 * Processes an already-uploaded Document by ID:
 * reads original bytes from Attachment/GridFS -> extracts text -> chunks -> embeds -> stores chunks.
 * Safe to re-run (idempotent via replaceForDocument + in-flight guard).
 * On failure, cleans up partial chunks and marks Document `failed` while preserving original Attachment.
 *
 * @param {{
 *   userId: string,
 *   documentId: string,
 *   embedSvc?: Object,
 *   concurrency?: number,
 *   chunkerOptions?: Object,
 *   maxExtractedChars?: number,
 *   pdfExtractor?: Function,
 *   docxExtractor?: Function
 * }} params
 * @returns {Promise<{ document: Object, failed: boolean, failureCode?: string }>}
 */
export async function processDocumentById({
  userId,
  documentId,
  embedSvc = embeddingService,
  concurrency = DEFAULT_EMBEDDING_CONCURRENCY,
  chunkerOptions = DEFAULT_CHUNKER_CONFIG,
  maxExtractedChars = DOCUMENT_UPLOAD_LIMITS.maxExtractedChars,
  pdfExtractor = null,
  docxExtractor = null
}) {
  const lockKey = String(documentId);
  if (inFlightDocuments.has(lockKey)) {
    const err = new Error('Document is already being processed.');
    err.code = 'DOCUMENT_ALREADY_PROCESSING';
    err.status = 409;
    throw err;
  }

  const existing = await DocumentRepo.findByIdForUser(documentId, userId);
  if (!existing) {
    const err = new Error('Document not found.');
    err.code = 'DOCUMENT_NOT_FOUND';
    err.status = 404;
    throw err;
  }

  inFlightDocuments.add(lockKey);
  try {
    await DocumentRepo.updateStatusForUser(documentId, userId, {
      status: 'processing',
      error: null
    });

    const stored = await AttachmentRepo.readBytesForUser(existing.attachmentId, userId);
    const buffer = stored?.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const err = new Error('Stored attachment bytes could not be read.');
      err.code = 'ATTACHMENT_MISSING';
      throw err;
    }

    const format = resolveFormatFromDoc(existing);
    const { pages, pageCount, extractedTextLength } = await extractDocumentPages(buffer, {
      format,
      maxExtractedChars,
      pdfExtractor,
      docxExtractor
    });

    const chunks = chunkDocumentPages(pages, chunkerOptions);
    if (chunks.length === 0) {
      const err = new Error('No text chunks could be produced from the document.');
      err.code = 'EMPTY_CHUNKS';
      throw err;
    }

    // Generate embeddings with bounded concurrency and validate every vector.
    let expectedDimensions = null;
    let embeddingProvider = null;
    let embeddingModel = null;

    const embeddedChunks = await mapWithConcurrency(chunks, concurrency, async (chunk) => {
      const embedResult = await embedSvc.embedText(chunk.text, {
        taskType: 'RETRIEVAL_DOCUMENT'
      });

      const validation = validateVector(embedResult?.embedding, expectedDimensions);
      if (!validation.valid) {
        const err = new Error(`Invalid embedding vector returned: ${validation.reason}`);
        err.code = 'INVALID_EMBEDDING';
        throw err;
      }

      if (expectedDimensions === null) {
        expectedDimensions = validation.dimensions;
      }
      if (!embeddingProvider && embedResult?.provider) {
        embeddingProvider = String(embedResult.provider);
      }
      if (!embeddingModel && embedResult?.model) {
        embeddingModel = String(embedResult.model);
      }

      return {
        chunkIndex: chunk.chunkIndex,
        page: chunk.page,
        text: chunk.text,
        charCount: chunk.charCount,
        embedding: embedResult.embedding,
        embeddingProvider: String(embedResult.provider || embeddingProvider || 'unknown'),
        embeddingModel: String(embedResult.model || embeddingModel || 'unknown')
      };
    });

    await DocumentChunkRepo.replaceForDocument(userId, existing._id, embeddedChunks);

    const completed = await DocumentRepo.updateStatusForUser(documentId, userId, {
      status: 'completed',
      pageCount,
      extractedTextLength,
      chunkCount: embeddedChunks.length,
      embeddingProvider,
      embeddingModel,
      error: null,
      processedAt: new Date()
    });

    return {
      document: serializeDocument(completed),
      failed: false
    };
  } catch (err) {
    // Cleanup any partial chunks; preserve the original Attachment in GridFS.
    try {
      await DocumentChunkRepo.deleteByDocumentForUser(documentId, userId);
    } catch {
      // Best-effort cleanup; document status will still be marked failed.
    }

    const safeMessage = sanitizeSafeErrorMessage(err);
    const failedDoc = await DocumentRepo.updateStatusForUser(documentId, userId, {
      status: 'failed',
      chunkCount: 0,
      error: safeMessage,
      processedAt: new Date()
    });

    return {
      document: serializeDocument(failedDoc),
      failed: true,
      failureCode: err?.code || 'INGESTION_FAILED'
    };
  } finally {
    inFlightDocuments.delete(lockKey);
  }
}

/**
 * Full Phase 3.5 upload + ingestion entrypoint:
 *   1. Validates file size, filename, declared format, and magic bytes.
 *   2. Stores original bytes once in Attachment + GridFS.
 *   3. Creates the Document metadata record (status: 'uploaded').
 *   4. Runs text extraction, chunking, embedding, and DocumentChunk persistence.
 *
 * @param {{
 *   userId: string,
 *   filename: string,
 *   mimeType?: string,
 *   buffer: Buffer,
 *   embedSvc?: Object,
 *   concurrency?: number,
 *   chunkerOptions?: Object,
 *   maxBytes?: number,
 *   maxExtractedChars?: number,
 *   pdfExtractor?: Function,
 *   docxExtractor?: Function
 * }} params
 * @returns {Promise<{ document: Object, failed: boolean, failureCode?: string }>}
 */
export async function ingestUploadedDocument({
  userId,
  filename,
  mimeType = '',
  buffer,
  embedSvc = embeddingService,
  concurrency = DEFAULT_EMBEDDING_CONCURRENCY,
  chunkerOptions = DEFAULT_CHUNKER_CONFIG,
  maxBytes = DOCUMENT_UPLOAD_LIMITS.maxBytes,
  maxExtractedChars = DOCUMENT_UPLOAD_LIMITS.maxExtractedChars,
  pdfExtractor = null,
  docxExtractor = null
}) {
  const validated = validateDocumentUpload({
    filename,
    mimeType,
    buffer,
    maxBytes
  });

  const attachment = await AttachmentRepo.uploadAndCreate({
    userId,
    name: validated.filename,
    mimeType: validated.canonicalMimeType,
    buffer
  });

  let doc;
  try {
    doc = await DocumentRepo.create({
      userId,
      attachmentId: attachment._id,
      filename: validated.filename,
      mimeType: validated.canonicalMimeType,
      size: validated.size,
      status: 'uploaded'
    });
  } catch (err) {
    // If Document record creation itself fails before ingestion begins, remove orphaned Attachment.
    try {
      await AttachmentRepo.deleteForUser(attachment._id, userId);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  return processDocumentById({
    userId,
    documentId: doc._id,
    embedSvc,
    concurrency,
    chunkerOptions,
    maxExtractedChars,
    pdfExtractor,
    docxExtractor
  });
}
