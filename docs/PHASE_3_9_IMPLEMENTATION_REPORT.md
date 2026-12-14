# Phase 3.9 Implementation Report — Hybrid Search, Reranking, Document Lifecycle & Usage Quotas

**Phase:** 3.9 — Hybrid Search, Reranking, Reprocess/Delete Document & Usage Quotas (`UPGRADE_ROADMAP.md`)  
**Scope:** Production-hardening of the Phase 3 RAG pipeline with hybrid keyword+vector search (RRF), lightweight deterministic reranking, safe zero-data-loss document reprocessing, complete document deletion with safe GridFS cleanup, and atomic per-user usage quotas.

---

## 1. Initial Audit Findings

- **Existing:** Phase 3.5–3.8 provided `Document`/`DocumentChunk` models, GridFS `Attachment` storage, Atlas + local cosine vector retrieval (`retriever.js`), chat RAG integration (`chatRetrievalService.js`), and validated source citations (`citations.js`, `CitationList.jsx`).
- **Missing:** Keyword text index & keyword retriever, hybrid RRF fusion, optional deterministic reranker, safe reprocessing (without losing existing chunks on failure), document deletion with conversation & unreferenced attachment cleanup, and centralized per-user RAG quota enforcement.

---

## 2. Files Created & Modified

### Created
- [server/rag/keywordRetriever.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/keywordRetriever.js) — Owner-scoped MongoDB `$text` search on `DocumentChunk.text` (with bounded tokenized fallback when a text index is not yet built), reusing owner-verified `documentIds` filtering and filename hydration.
- [server/rag/reranker.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/reranker.js) — Lightweight deterministic reranker (`rerankChunks`) combining normalized base retrieval score (`0.55`), query term coverage (`0.25`), exact phrase match (`0.12`), and early-position match (`0.08`) with zero external model calls, configurable `enabled` flag, and `maxCandidates` cap.
- [server/models/RagUsageQuota.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/RagUsageQuota.js) — Per-user fixed-UTC-day usage counter schema (`{ userId, windowKey }` unique index tracking `embeddingOps` and `retrievalOps`).
- [server/services/documentQuotaService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/documentQuotaService.js) — Centralized quota enforcement (`reserveUploadQuota`, `assertChunkCountQuotaAllowed`, `consumeEmbeddingQuota`, `consumeRetrievalQuota`, `getUserQuotaSummary`) using in-flight upload reservations and atomic conditional MongoDB `$inc` (`$lte` guard) to prevent concurrent race conditions.
- [tests/phase39HybridLifecycleQuotas.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase39HybridLifecycleQuotas.test.js) — Automated unit and integration tests for RRF fusion, reranker, owner-scoped hybrid search, safe reprocessing, deletion, and atomic quotas.

### Modified
- [server/models/DocumentChunk.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/DocumentChunk.js) — Added `{ text: 'text' }` index.
- [server/repositories/DocumentChunkRepo.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/DocumentChunkRepo.js) — Added `preservePreviousOnFailure` rollback option on `replaceForDocument`.
- [server/config/index.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/index.js) & [.env.example](file:///c:/Users/lodha/Downloads/CHATBOT2/.env.example) — Added `RAG_HYBRID_ENABLED`, `RAG_VECTOR_WEIGHT`, `RAG_KEYWORD_WEIGHT`, `RAG_RRF_K`, `RAG_RERANK_ENABLED`, `RAG_RERANK_MAX_CANDIDATES`, and `RAG_QUOTA_*` settings.
- [server/rag/retriever.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/retriever.js) — Added `fuseHybridResults()` (weighted Reciprocal Rank Fusion) and optional `rerankChunks()` stage while preserving Atlas + local fallback compatibility.
- [server/rag/chatRetrievalService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/chatRetrievalService.js) — Enforced per-user daily retrieval quota (`consumeRetrievalQuota`).
- [server/services/documentIngestionService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/documentIngestionService.js) — Added `reprocessDocumentById()` (generates all new embeddings before swapping; preserves existing usable chunks on extraction/quota/embedding failure), `deleteDocumentById()` (deletes chunks, detaches from `Conversation.documentIds`, deletes `Document`, and deletes `Attachment`/GridFS blob only when unreferenced), and upload/chunk/embedding quota checks.
- [server/routes/documents.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/routes/documents.js) & [tests/helpers/testServer.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/helpers/testServer.js) — Added `GET /api/documents/quota`, `POST /api/documents/:id/reprocess`, and `DELETE /api/documents/:id`.
- [src/components/DocumentLibrary.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/DocumentLibrary.jsx) & [src/components/DocumentLibrary.css](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/DocumentLibrary.css) — Added compact quota bar, `Reprocess` action, `Delete` action with inline confirmation, per-document busy lock, and automatic list/quota refresh.
- [tests/phase36VectorSearch.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase36VectorSearch.test.js) — Passed `hybridEnabled: false, rerankEnabled: false` to the vector-only Atlas→local latching test.

---

## 3. Quota Configuration & Window Policy

| Dimension | Env Var | Default | Window |
|---|---|---|---|
| Max stored documents | `RAG_QUOTA_MAX_DOCUMENTS` | `50` | Live inventory |
| Max total uploaded bytes | `RAG_QUOTA_MAX_TOTAL_BYTES` | `104857600` (100 MB) | Live inventory |
| Max chunks per document | `RAG_QUOTA_MAX_CHUNKS_PER_DOC` | `500` | Per document |
| Max embedding ops/day | `RAG_QUOTA_MAX_EMBEDDINGS_PER_DAY` | `2000` | Fixed UTC day (`YYYY-MM-DD`, resets `00:00:00Z`) |
| Max retrieval ops/day | `RAG_QUOTA_MAX_RETRIEVALS_PER_DAY` | `500` | Fixed UTC day (`YYYY-MM-DD`, resets `00:00:00Z`) |

Quota rejections return HTTP `429` with `{ error, code: 'QUOTA_EXCEEDED', quota: { dimension, limit, used, requested, windowType, resetsAt? } }`.

---

## 4. Security Controls

- All endpoints use `requireAuth` and derive identity strictly from `req.user.id`.
- Cross-user document retrieval, reprocessing, and deletion return `404` without revealing existence.
- Concurrent reprocessing or deleting an in-flight document returns `409 DOCUMENT_ALREADY_PROCESSING`.
- Deleted documents are immediately removed from `DocumentChunk`, `Conversation.documentIds`, and `Document`, preventing stale retrieval or citation leaks.
- Raw chunk IDs, embeddings, and document text are never logged or exposed by document management APIs.

---

## 5. Verification Results

- **Automated Test Suite (`npm test`):** **243 passed, 0 failed, 0 cancelled, 0 skipped** across 94 suites (including all Phase 3.9 tests and all Phase 3.5–3.8 regression tests).
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (96 modules transformed).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).

---

## 6. Known Limitations & Deliberately Deferred Scope

- **Reranking Method:** Uses a deterministic, zero-cost lexical/coverage/position reranker rather than a paid cross-encoder API; designed as a clean seam if a neural reranker is ever configured later.
- **Multi-Instance Upload Reservation:** In-process `pendingUploadsByUser` prevents concurrent upload races within a single Node instance; multi-instance deployments would enforce inventory limits via MongoDB transactions on a replica set.
- **Deferred:** Phase 4 agents/tool-calling, OCR, and billing remain out of scope.
