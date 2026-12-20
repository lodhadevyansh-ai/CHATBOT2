import mongoose from 'mongoose';
import Document from '../models/Document.js';
import Conversation from '../models/Conversation.js';
import { AttachmentRepo, DocumentRepo, DocumentChunkRepo } from '../repositories/index.js';
import {
  DOCUMENT_UPLOAD_LIMITS,
  validateDocumentUpload,
  extractDocumentPages
} from './fileParserService.js';
import { ocrService } from './ocrService.js';
import { chunkDocumentPages, DEFAULT_CHUNKER_CONFIG } from '../rag/chunker.js';
import { embeddingService, validateVector } from './embeddingService.js';
import {
  reserveUploadQuota,
  assertChunkCountQuotaAllowed,
  consumeEmbeddingQuota
} from './documentQuotaService.js';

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
    tablesCount: doc.tablesCount || 0,
    summary: doc.summary
      ? {
          text: doc.summary.text || null,
          status: doc.summary.status || 'pending',
          provider: doc.summary.provider || null,
          model: doc.summary.model || null,
          generatedAt: doc.summary.generatedAt ? new Date(doc.summary.generatedAt).toISOString() : null,
          error: doc.summary.error || null
        }
      : { text: null, status: 'pending', provider: null, model: null, generatedAt: null, error: null },
    ocr: doc.ocr
      ? {
          attempted: Boolean(doc.ocr.attempted),
          completed: Boolean(doc.ocr.completed),
          required: Boolean(doc.ocr.required),
          status: doc.ocr.status || 'not_needed',
          pageCount: doc.ocr.pageCount || 0,
          engine: doc.ocr.engine || null,
          engineVersion: doc.ocr.engineVersion || null,
          processedAt: doc.ocr.processedAt ? new Date(doc.ocr.processedAt).toISOString() : null,
          error: doc.ocr.error || null
        }
      : { attempted: false, completed: false, required: false, status: 'not_needed', pageCount: 0, engine: null, engineVersion: null, processedAt: null, error: null },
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
  docxExtractor = null,
  ocrSvc = ocrService,
  preserveExistingOnFailure = false,
  quotaConfig = null,
  documentRepo = DocumentRepo,
  attachmentRepo = AttachmentRepo,
  chunkRepo = DocumentChunkRepo,
  documentModel = Document,
  consumeEmbeddingQuotaFn = consumeEmbeddingQuota
}) {
  const lockKey = String(documentId);
  if (inFlightDocuments.has(lockKey)) {
    const err = new Error('Document is already being processed.');
    err.code = 'DOCUMENT_ALREADY_PROCESSING';
    err.status = 409;
    throw err;
  }

  const existing = await documentRepo.findByIdForUser(documentId, userId);
  if (!existing) {
    const err = new Error('Document not found.');
    err.code = 'DOCUMENT_NOT_FOUND';
    err.status = 404;
    throw err;
  }

  const previousStatus = existing.status;
  const previousChunkCount = existing.chunkCount || 0;

  inFlightDocuments.add(lockKey);
  try {
    await documentRepo.updateStatusForUser(documentId, userId, {
      status: 'processing',
      error: null
    });

    const stored = await attachmentRepo.readBytesForUser(existing.attachmentId, userId);
    const buffer = stored?.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const err = new Error('Stored attachment bytes could not be read.');
      err.code = 'ATTACHMENT_MISSING';
      throw err;
    }

    const format = resolveFormatFromDoc(existing);
    let extractedPages = [];
    let pageCount = null;
    let extractedTextLength = 0;
    let ocrMeta = {
      attempted: false,
      completed: false,
      required: false,
      status: 'not_needed',
      pageCount: 0,
      engine: null,
      engineVersion: null,
      processedAt: null,
      error: null
    };

    try {
      const extracted = await extractDocumentPages(buffer, {
        format,
        maxExtractedChars,
        pdfExtractor,
        docxExtractor
      });
      extractedPages = extracted.pages;
      pageCount = extracted.pageCount;
      extractedTextLength = extracted.extractedTextLength;
    } catch (extractErr) {
      // For fully scanned PDFs where normal text extraction yields no text, allow OCR to attempt page 1..N
      if (
        format === 'pdf' &&
        (extractErr?.code === 'EMPTY_EXTRACTED_TEXT' ||
          extractErr?.code === 'EMPTY_TEXT' ||
          extractErr?.code === 'EMPTY_TEXT_LAYER')
      ) {
        extractedPages = [{ page: 1, text: '' }];
        pageCount = 1;
        extractedTextLength = 0;
      } else {
        throw extractErr;
      }
    }

    // Phase 5 Upgrade B: Detect scanned pages in PDFs and run local OCR ONLY on pages needing it
    if (format === 'pdf' && ocrSvc) {
      // extractDocumentPages omits empty pages from `extractedPages` while preserving `pageCount`.
      // Reconstruct the full 1..pageCount list so blank/scanned pages in mixed PDFs are detected.
      if (typeof pageCount === 'number' && pageCount > 0) {
        const byPage = new Map(extractedPages.map((p) => [p.page, p]));
        const fullPages = [];
        for (let pNum = 1; pNum <= pageCount; pNum += 1) {
          fullPages.push(byPage.get(pNum) || { page: pNum, text: '' });
        }
        extractedPages = fullPages;
      }
      const pagesNeedingOcr = ocrSvc.identifyPagesNeedingOcr(extractedPages);
      if (pagesNeedingOcr.length > 0) {
        ocrMeta.required = true;
        try {
          const ocrRes = await ocrSvc.runPdfOcrForPages({
            pdfBuffer: buffer,
            pagesToOcr: pagesNeedingOcr,
            userId
          });
          extractedPages = ocrSvc.mergeExtractedAndOcrPages(extractedPages, ocrRes.pageTextMap);
          extractedTextLength = extractedPages.reduce((sum, p) => sum + String(p.text || '').length, 0);
          ocrMeta = {
            attempted: ocrRes.attempted,
            completed: ocrRes.completed,
            required: true,
            status: 'completed',
            pageCount: ocrRes.ocrPageCount,
            engine: ocrRes.engine,
            engineVersion: ocrRes.engineVersion,
            processedAt: new Date(),
            error: null
          };
        } catch (ocrErr) {
          const isUnavail = ocrErr?.code === 'OCR_UNAVAILABLE';
          ocrMeta = {
            attempted: !isUnavail,
            completed: false,
            required: true,
            status: isUnavail ? 'unavailable' : 'failed',
            pageCount: 0,
            engine: 'tesseract',
            engineVersion: null,
            processedAt: new Date(),
            error: sanitizeSafeErrorMessage(ocrErr)
          };
          // Persist honest OCR status; if there is still normal text from other pages (mixed PDF), continue non-destructively!
          await documentModel.updateOne({ _id: documentId, userId }, { $set: { ocr: ocrMeta } }).catch(() => {});
          if (extractedTextLength === 0) {
            throw ocrErr;
          }
        }
      }
    }

    const pages = extractedPages.filter((p) => String(p?.text || '').trim().length > 0);
    await documentModel.updateOne({ _id: documentId, userId }, { $set: { ocr: ocrMeta } }).catch(() => {});

    const chunks = chunkDocumentPages(pages, chunkerOptions);
    if (chunks.length === 0) {
      const err = new Error('No text chunks could be produced from the document.');
      err.code = 'EMPTY_CHUNKS';
      throw err;
    }

    // Enforce per-document chunk quota and daily embedding quota BEFORE calling embedding provider.
    assertChunkCountQuotaAllowed(chunks.length, { quotaConfig });
    await consumeEmbeddingQuotaFn(userId, chunks.length, { quotaConfig });

    // Generate ALL new embeddings in memory before touching existing stored chunks.
    let expectedDimensions = null;
    let embeddingProvider = null;
    let embeddingModel = null;

    const embeddedChunks = await mapWithConcurrency(chunks, concurrency, async (chunk) => {
      const embedResult = await embedSvc.embedText(chunk.text, {
        taskType: 'RETRIEVAL_DOCUMENT'
      });

      const resolvedVector = embedResult?.vector ?? embedResult?.embedding;
      const validation = validateVector(resolvedVector, expectedDimensions);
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
        embedding: resolvedVector,
        embeddingProvider: String(embedResult.provider || embeddingProvider || 'unknown'),
        embeddingModel: String(embedResult.model || embeddingModel || 'unknown')
      };
    });

    await chunkRepo.replaceForDocument(userId, existing._id, embeddedChunks, {
      preservePreviousOnFailure: preserveExistingOnFailure
    });

    const completed = await documentRepo.updateStatusForUser(documentId, userId, {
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
    const safeMessage = sanitizeSafeErrorMessage(err);

    if (preserveExistingOnFailure && previousStatus === 'completed' && previousChunkCount > 0) {
      // Safe reprocessing rollback: keep existing usable chunks intact and record last error.
      const restored = await documentRepo.updateStatusForUser(documentId, userId, {
        status: 'completed',
        chunkCount: previousChunkCount,
        error: `Reprocessing failed (existing chunks preserved): ${safeMessage}`.slice(0, 300)
      });
      return {
        document: serializeDocument(restored),
        failed: true,
        preservedExistingChunks: true,
        failureCode: err?.code || 'REPROCESS_FAILED',
        ...(err?.quota ? { quota: err.quota } : {})
      };
    }

    // Initial ingestion failure: remove any partial chunks while preserving original Attachment in GridFS.
    try {
      await chunkRepo.deleteByDocumentForUser(documentId, userId);
    } catch {
      // Best-effort cleanup; document status will still be marked failed.
    }

    const failedDoc = await documentRepo.updateStatusForUser(documentId, userId, {
      status: 'failed',
      chunkCount: 0,
      error: safeMessage,
      processedAt: new Date()
    });

    return {
      document: serializeDocument(failedDoc),
      failed: true,
      preservedExistingChunks: false,
      failureCode: err?.code || 'INGESTION_FAILED',
      ...(err?.quota ? { quota: err.quota } : {})
    };
  } finally {
    inFlightDocuments.delete(lockKey);
  }
}

/**
 * Safely reprocesses an existing owned Document from its stored GridFS Attachment.
 * Preserves existing usable chunks if extraction, quota checks, or embedding fails.
 */
export async function reprocessDocumentById({
  userId,
  documentId,
  embedSvc = embeddingService,
  concurrency = DEFAULT_EMBEDDING_CONCURRENCY,
  chunkerOptions = DEFAULT_CHUNKER_CONFIG,
  maxExtractedChars = DOCUMENT_UPLOAD_LIMITS.maxExtractedChars,
  pdfExtractor = null,
  docxExtractor = null,
  quotaConfig = null
}) {
  return processDocumentById({
    userId,
    documentId,
    embedSvc,
    concurrency,
    chunkerOptions,
    maxExtractedChars,
    pdfExtractor,
    docxExtractor,
    preserveExistingOnFailure: true,
    quotaConfig
  });
}

/**
 * Securely deletes an owned Document, all its DocumentChunk records, any references
 * in the user's Conversations, and cleans up the underlying Attachment/GridFS blob
 * only when no other Document references that Attachment.
 */
export async function deleteDocumentById({ userId, documentId }) {
  const lockKey = String(documentId);
  if (inFlightDocuments.has(lockKey)) {
    const err = new Error('Cannot delete a document while it is currently being processed.');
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
    const deletedChunks = await DocumentChunkRepo.deleteByDocumentForUser(documentId, userId);

    // Detach from any user conversations so conversation-scoped retrieval never references a deleted doc.
    await Conversation.updateMany(
      { userId: new mongoose.Types.ObjectId(String(userId)) },
      { $pull: { documentIds: existing._id } }
    );

    await DocumentRepo.deleteForUser(documentId, userId);

    // Clean up original Attachment + GridFS blob ONLY if no other Document references it.
    let attachmentDeleted = false;
    if (existing.attachmentId) {
      const stillReferenced = await Document.exists({ attachmentId: existing.attachmentId });
      if (!stillReferenced) {
        attachmentDeleted = await AttachmentRepo.deleteForUser(existing.attachmentId, userId);
      }
    }

    return {
      deleted: true,
      documentId: String(existing._id),
      deletedChunks,
      attachmentDeleted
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
  docxExtractor = null,
  quotaConfig = null
}) {
  const validated = validateDocumentUpload({
    filename,
    mimeType,
    buffer,
    maxBytes
  });

  // Enforce per-user document count and total storage quotas BEFORE storing bytes or embedding.
  const releaseUploadQuota = await reserveUploadQuota(userId, validated.size, { quotaConfig });

  let doc;
  try {
    const attachment = await AttachmentRepo.uploadAndCreate({
      userId,
      name: validated.filename,
      mimeType: validated.canonicalMimeType,
      buffer
    });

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
      try {
        await AttachmentRepo.deleteForUser(attachment._id, userId);
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }
  } finally {
    releaseUploadQuota();
  }

  return processDocumentById({
    userId,
    documentId: doc._id,
    embedSvc,
    concurrency,
    chunkerOptions,
    maxExtractedChars,
    pdfExtractor,
    docxExtractor,
    quotaConfig
  });
}
