# Phase 3.5 Implementation Report — Document Ingestion

**Phase:** 3.5 — Document Ingestion (`UPGRADE_ROADMAP.md`)  
**Fixes:** F-07, SEC-18  
**Scope:** Upload once → Store original (`Attachment` + GridFS) → Extract text (existing parsers + magic-byte validation & limits) → Chunk text (deterministic, page-aware, overlapping) → Generate embeddings (Phase 3.4 `embeddingService.js`, bounded concurrency) → Store `DocumentChunk` records with `userId`, `documentId`, `page`, `embedding`, and embedding metadata.

---

## 1. Architecture & Pipeline Overview

```
Client (DocumentLibrary / API)
  │  POST /api/documents (multipart/form-data OR JSON base64, JWT required)
  ▼
server/routes/documents.js
  │  Auth (req.user.id), rate limit (aiLimiter), bounded multipart/JSON parse
  ▼
server/services/documentIngestionService.js
  ├─ 1. validateDocumentUpload()      [fileParserService.js: size, sanitized filename, extension/MIME, magic bytes]
  ├─ 2. AttachmentRepo.uploadAndCreate() [existing GridFS bucket 'attachments', original bytes stored once]
  ├─ 3. DocumentRepo.create()         [Document status: 'uploaded', linked via unique attachmentId]
  ├─ 4. DocumentRepo.updateStatusForUser('processing')
  ├─ 5. AttachmentRepo.readBytesForUser()
  ├─ 6. extractDocumentPages()        [pdf-parse v2 page-aware / mammoth DOCX / UTF-8 TXT & MD]
  ├─ 7. chunkDocumentPages()          [server/rag/chunker.js: deterministic, paragraph/sentence/word boundaries + overlap]
  ├─ 8. mapWithConcurrency(3)         [Phase 3.4 embeddingService.embedText() + validateVector()]
  ├─ 9. DocumentChunkRepo.replaceForDocument() [idempotent replace, unique (userId, documentId, chunkIndex)]
  └─ 10. DocumentRepo.updateStatusForUser('completed', chunkCount, pageCount, provider/model, processedAt)
         └─ On error: delete partial chunks, mark Document 'failed' with safe redacted error, PRESERVE Attachment in GridFS
```

---

## 2. Files Created & Modified

### New Backend Files
- [server/models/Document.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/Document.js) — `Document` Mongoose schema with `userId`, unique `attachmentId`, `filename`, `mimeType`, `size`, `status` (`uploaded | processing | completed | failed`), `pageCount`, `extractedTextLength`, `chunkCount`, `embeddingProvider`, `embeddingModel`, `error`, `processedAt`, and `{ userId: 1, createdAt: -1, _id: -1 }` pagination index.
- [server/models/DocumentChunk.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/DocumentChunk.js) — `DocumentChunk` Mongoose schema with `userId`, `documentId`, `chunkIndex`, `page` (`Number | null`), `text`, `charCount`, `embedding` (`select: false`, finite-number validator), `embeddingProvider`, `embeddingModel`, unique `{ userId: 1, documentId: 1, chunkIndex: 1 }` index, and `{ userId: 1, createdAt: -1 }` index.
- [server/repositories/DocumentRepo.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/DocumentRepo.js) — Owner-scoped CRUD and DB-level paginated listing (`create`, `findByIdForUser`, `listPaginatedByUser`, `updateStatusForUser`, `deleteForUser`, `deleteAllForUser`).
- [server/repositories/DocumentChunkRepo.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/DocumentChunkRepo.js) — Owner-scoped chunk persistence (`replaceForDocument` with error cleanup, `listByDocumentForUser`, `countByDocumentForUser`, `deleteByDocumentForUser`, `deleteAllForUser`).
- [server/rag/chunker.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/chunker.js) — Zero-dependency deterministic page-aware chunker (`DEFAULT_CHUNKER_CONFIG`: `maxChunkSize: 1000`, `chunkOverlap: 150`, `minChunkSize: 40`).
- [server/services/documentIngestionService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/documentIngestionService.js) — Full ingestion orchestration, bounded concurrency (`DEFAULT_EMBEDDING_CONCURRENCY = 3`, max 8), in-flight lock, partial-failure cleanup, Attachment preservation, and safe metadata serialization.
- [server/routes/documents.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/routes/documents.js) — Authenticated `POST /api/documents` (zero-dependency bounded `multipart/form-data` + JSON base64), paginated `GET /api/documents`, and owner-scoped `GET /api/documents/:id`.

### Modified Backend & Test Harness Files
- [server/services/fileParserService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/fileParserService.js) — Added `DOCUMENT_UPLOAD_LIMITS` (10 MB max upload, 500k extracted char ceiling), `SUPPORTED_DOCUMENT_FORMATS` (`pdf`, `docx`, `txt`, `md`), `sanitizeFilename()`, `validateDocumentUpload()` with magic-byte verification, and `extractDocumentPages()` (page-preserving PDF extraction via `pdf-parse` v2 + `parser.destroy()` cleanup, DOCX via `mammoth`, UTF-8 TXT/MD). Preserved existing `parseAttachment()` untouched.
- [server/repositories/index.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/index.js) — Exported `DocumentRepo` and `DocumentChunkRepo`.
- [server/server.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/server.js) — Mounted `/api/documents`.
- [tests/helpers/testServer.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/helpers/testServer.js) — Mounted `/api/documents` with optional `documentsIngestFn` injection for deterministic testing.

### Frontend Files
- [src/components/DocumentLibrary.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/DocumentLibrary.jsx) & [src/components/DocumentLibrary.css](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/DocumentLibrary.css) — Basic Phase 3.5 document library modal supporting `.pdf`/`.docx`/`.txt`/`.md` uploads via `FormData`, listing filename, size, status badge, chunk count, page count, safe failure reason, refresh, pagination, and loading/empty/error states (no Q&A or citations).
- [src/components/Header.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/Header.jsx) & [src/App.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/App.jsx) — Added `Docs` button (desktop + overflow menu) and mounted `DocumentLibrary` modal.

### Tests
- [tests/phase35DocumentIngestion.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase35DocumentIngestion.test.js) — Automated unit, security, and end-to-end ingestion tests with mocked embeddings and programmatic PDF/DOCX/TXT fixtures.

---

## 3. Security, Limits & Reliability Controls

- **Ownership & Isolation:** Every endpoint uses `requireAuth` and derives ownership strictly from `req.user.id` (ignoring any `userId` in request body or query). Foreign document IDs return `404` without revealing existence.
- **Upload Validation & Magic Bytes:**
  - Max file size: `10 MB` (`413 DOCUMENT_TOO_LARGE`).
  - Max extracted text length: `500,000` characters (`422 DOCUMENT_TEXT_TOO_LARGE`).
  - Supported formats: `.pdf` (`%PDF-`), `.docx` (ZIP `PK\x03\x04` + OOXML `word/document.xml` or `[Content_Types].xml`), `.txt` / `.md` (UTF-8 text without null bytes or binary signatures).
  - Filenames sanitized against path traversal (`../`, `..\\`), control characters, and null bytes.
- **Chunking Strategy:** Paragraph-first → sentence-boundary → word-boundary splitting with configurable overlap (`150` chars default), preserving page numbers for PDFs and `page: null` for DOCX/TXT/MD.
- **Embedding Reuse & Bounded Concurrency:** Reuses Phase 3.4 `embeddingService.js` (`RETRIEVAL_DOCUMENT`) and `validateVector()` with bounded concurrency (`3` concurrent requests), verifying dimension consistency across all chunks of a document.
- **Failure Recovery & Privacy:** Processing failures delete partial chunks, mark the `Document` `failed` with a secret-redacted error message (never stack traces or API keys), and **preserve the original `Attachment` in GridFS**. Document text and embeddings are never logged or returned by `GET /api/documents`.

---

## 4. Known Limitations (Intentionally Deferred)

- **Scanned / Image-Only PDFs:** PDFs with no extractable text layer return `EMPTY_TEXT_LAYER` (OCR is explicitly out of scope).
- **Vector Search, Chat Q&A & Citations:** Intentionally deferred to Phases 3.6–3.8.
- **Document Deletion / Reprocessing UI & Quotas:** Intentionally deferred to Phase 3.9.

---

## 5. Verification Results

- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (93 modules transformed).
- **Automated Test Suite (`npm test`):** **210 passed, 0 failed, 0 cancelled, 0 skipped** across 79 suites (including 16 new Phase 3.5 tests in `tests/phase35DocumentIngestion.test.js` covering chunking, magic-byte validation, PDF/DOCX/TXT extraction, bounded embedding concurrency, partial-failure cleanup + Attachment preservation, secret redaction, idempotency, and per-user API/DB isolation).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).
