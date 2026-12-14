import express from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../middleware/auth.js';
import { aiLimiter } from '../middleware/rateLimit.js';
import { ConversationRepo, DocumentRepo } from '../repositories/index.js';
import { DOCUMENT_UPLOAD_LIMITS } from '../services/fileParserService.js';
import {
  ingestUploadedDocument,
  serializeDocument
} from '../services/documentIngestionService.js';

const VALID_STATUSES = new Set(['uploaded', 'processing', 'completed', 'failed']);
const MAX_MULTIPART_BODY_BYTES = DOCUMENT_UPLOAD_LIMITS.maxBytes + 512 * 1024;

/**
 * Lightweight, bounded, zero-dependency parser for single-file multipart/form-data uploads.
 * Extracts the first file part's filename, content-type, and raw Buffer.
 * @param {Buffer} bodyBuffer
 * @param {string} contentTypeHeader
 * @returns {{ filename: string, mimeType: string, buffer: Buffer } | null}
 */
export function parseMultipartSingleFile(bodyBuffer, contentTypeHeader) {
  if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) return null;
  const ct = String(contentTypeHeader || '');
  const boundaryMatch = ct.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
  if (!boundaryMatch) return null;
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  if (!boundary) return null;

  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  let offset = bodyBuffer.indexOf(delimiter);
  while (offset !== -1) {
    const partStart = offset + delimiter.length;
    // Check for closing boundary `--`
    if (bodyBuffer[partStart] === 0x2d && bodyBuffer[partStart + 1] === 0x2d) {
      break;
    }

    const afterLineBreak =
      bodyBuffer[partStart] === 0x0d && bodyBuffer[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;

    const headerEnd = bodyBuffer.indexOf(headerSep, afterLineBreak);
    if (headerEnd === -1) break;

    const rawHeaders = bodyBuffer.subarray(afterLineBreak, headerEnd).toString('utf8');
    const contentStart = headerEnd + headerSep.length;
    const nextBoundaryIdx = bodyBuffer.indexOf(delimiter, contentStart);
    if (nextBoundaryIdx === -1) break;

    // Strip trailing CRLF before next boundary delimiter.
    let contentEnd = nextBoundaryIdx;
    if (
      contentEnd >= 2 &&
      bodyBuffer[contentEnd - 2] === 0x0d &&
      bodyBuffer[contentEnd - 1] === 0x0a
    ) {
      contentEnd -= 2;
    }

    const dispositionMatch = rawHeaders.match(/content-disposition:[^\r\n]*filename="([^"]*)"/i);
    if (dispositionMatch) {
      const filename = dispositionMatch[1] || 'document';
      const typeMatch = rawHeaders.match(/content-type:\s*([^\r\n;]+)/i);
      const mimeType = typeMatch ? typeMatch[1].trim() : '';
      const buffer = Buffer.from(bodyBuffer.subarray(contentStart, contentEnd));
      return { filename, mimeType, buffer };
    }

    offset = nextBoundaryIdx;
  }

  return null;
}

function parseJsonBase64Upload(body) {
  if (!body || typeof body !== 'object') return null;
  const filename = typeof body.filename === 'string' ? body.filename : body.name;
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType : '';
  const data = body.data;
  if (typeof filename !== 'string' || !filename.trim() || typeof data !== 'string' || !data.trim()) {
    return null;
  }
  const base64Payload = data.includes(',') ? data.split(',')[1] : data;
  const buffer = Buffer.from(base64Payload, 'base64');
  return { filename, mimeType, buffer };
}

/**
 * Creates the Phase 3.5 `/api/documents` router.
 * Accepts optional dependency overrides for deterministic testing.
 */
export function createDocumentsRouter({
  ingestFn = ingestUploadedDocument
} = {}) {
  const router = express.Router();

  const rawMultipartParser = express.raw({
    type: 'multipart/form-data',
    limit: MAX_MULTIPART_BODY_BYTES
  });

  // POST /api/documents — Upload and ingest a document for the authenticated user
  router.post(
    '/',
    requireAuth,
    aiLimiter,
    (req, res, next) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.startsWith('multipart/form-data')) {
        return rawMultipartParser(req, res, (err) => {
          if (err) {
            if (err.type === 'entity.too.large' || err.status === 413) {
              return res.status(413).json({
                error: 'File exceeds maximum allowed upload size.',
                code: 'DOCUMENT_TOO_LARGE'
              });
            }
            return res.status(400).json({
              error: 'Invalid multipart upload payload.',
              code: 'INVALID_UPLOAD'
            });
          }
          return next();
        });
      }
      return next();
    },
    async (req, res) => {
      try {
        const userId = req.user.id;
        const contentType = String(req.headers['content-type'] || '').toLowerCase();

        let uploaded = null;
        if (contentType.startsWith('multipart/form-data')) {
          uploaded = parseMultipartSingleFile(req.body, req.headers['content-type']);
        } else {
          uploaded = parseJsonBase64Upload(req.body);
        }

        if (!uploaded) {
          return res.status(400).json({
            error: 'No document file provided. Upload a file via multipart/form-data or JSON { filename, mimeType, data }.',
            code: 'MISSING_FILE'
          });
        }

        const result = await ingestFn({
          userId,
          filename: uploaded.filename,
          mimeType: uploaded.mimeType,
          buffer: uploaded.buffer
        });

        // Optional Phase 3.7 conversation association (owner-verified)
        const rawConvId =
          (typeof req.query.conversationId === 'string' && req.query.conversationId.trim()) ||
          (req.body && typeof req.body === 'object' && typeof req.body.conversationId === 'string'
            ? req.body.conversationId.trim()
            : '');
        if (rawConvId && mongoose.Types.ObjectId.isValid(rawConvId) && result?.document?.id) {
          await ConversationRepo.attachDocumentsForUser(rawConvId, userId, [result.document.id]);
        }

        if (result.failed) {
          return res.status(422).json({
            error: result.document?.error || 'Document ingestion failed.',
            code: result.failureCode || 'INGESTION_FAILED',
            document: result.document
          });
        }

        return res.status(201).json({
          document: result.document
        });
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
          ? err.status
          : 500;
        const message =
          status < 500 && err?.message
            ? err.message
            : 'Failed to process document upload.';
        return res.status(status).json({
          error: message,
          code: err?.code || (status === 500 ? 'INTERNAL_ERROR' : 'INVALID_UPLOAD')
        });
      }
    }
  );

  // GET /api/documents — Paginated list of the authenticated user's documents (metadata only)
  router.get('/', requireAuth, async (req, res) => {
    try {
      const userId = req.user.id;
      const rawPage = req.query.page !== undefined ? Number(req.query.page) : 1;
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 20;

      if (!Number.isInteger(rawPage) || rawPage < 1) {
        return res.status(400).json({ error: 'page must be a positive integer.' });
      }
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
        return res.status(400).json({ error: 'limit must be an integer between 1 and 50.' });
      }

      let statusFilter;
      if (req.query.status !== undefined && String(req.query.status).trim() !== '') {
        const candidate = String(req.query.status).trim().toLowerCase();
        if (!VALID_STATUSES.has(candidate)) {
          return res.status(400).json({
            error: 'status must be one of: uploaded, processing, completed, failed.'
          });
        }
        statusFilter = candidate;
      }

      const result = await DocumentRepo.listPaginatedByUser(userId, {
        page: rawPage,
        limit: rawLimit,
        status: statusFilter
      });

      return res.json({
        documents: result.items.map(serializeDocument),
        pagination: {
          page: result.page,
          limit: result.limit,
          total: result.total,
          totalPages: result.totalPages,
          hasMore: result.hasMore
        }
      });
    } catch {
      return res.status(500).json({ error: 'Failed to load documents.' });
    }
  });

  // GET /api/documents/:id — Single document metadata scoped to authenticated user
  router.get('/:id', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: 'Invalid document ID.' });
      }

      const doc = await DocumentRepo.findByIdForUser(id, req.user.id);
      if (!doc) {
        return res.status(404).json({ error: 'Document not found.' });
      }

      return res.json({ document: serializeDocument(doc) });
    } catch {
      return res.status(500).json({ error: 'Failed to load document.' });
    }
  });

  return router;
}

export default createDocumentsRouter();
