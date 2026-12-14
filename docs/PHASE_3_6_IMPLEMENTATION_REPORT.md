# Phase 3.6 Implementation Report — Vector Search for Document Chunks

**Phase:** 3.6 — Vector Search (`UPGRADE_ROADMAP.md`)  
**Scope:** Unified semantic vector search interface over stored `DocumentChunk` records supporting MongoDB Atlas `$vectorSearch` with automatic latching fallback to bounded local cosine similarity. No chat context injection (Phase 3.7), citations (Phase 3.8), or hybrid/reranking (Phase 3.9).

---

## 1. Files Created & Modified

### Created
- [server/rag/localRetriever.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/localRetriever.js) — Bounded local cosine-similarity fallback retriever reusing `cosineSimilarity` and `validateVector` from [embeddingService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/embeddingService.js), enforcing per-user isolation, owner-verified `documentIds` filtering, embedding dimension/model compatibility checks, and strict `MAX_LOCAL_CANDIDATE_CHUNKS` capping.
- [server/rag/atlasRetriever.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/atlasRetriever.js) — MongoDB Atlas `$vectorSearch` aggregation retriever with mandatory `userId` pre-filter, optional owner-verified `documentId` and provider/model pre-filters, `$project` excluding raw embeddings, `$match` score threshold, `$limit`, and safe error classification (`isAtlasUnsupportedError`).
- [server/rag/retriever.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/retriever.js) — Strategy-agnostic unified retriever (`createDocumentRetriever`, `defaultDocumentRetriever`, `retrieveRelevantChunks`) with one-time strategy logging, query embedding generation via Phase 3.4 `embeddingService.embedQuery`, and deterministic `auto`-mode Atlas → Local latching.
- [server/config/atlas-vector-index.documentChunks.json](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/atlas-vector-index.documentChunks.json) — Reference MongoDB Atlas Vector Search index definition for the `documentchunks` collection.
- [tests/phase36VectorSearch.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase36VectorSearch.test.js) — 12 automated tests covering RAG config, Atlas pipeline construction & error handling, local cosine ranking/thresholds/skipping/capping, cross-user isolation on both paths, unified retriever auto-latching, and fixed-vector Recall@k evaluation.

### Modified
- [server/config/index.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/index.js) — Added validated `config.rag` block (`vectorSearchStrategy`, `atlasVectorSearchEnabled`, `atlasVectorIndexName`, `maxLocalCandidateChunks`, `topK`, `minSimilarity`, `isAtlasUri`).
- [.env.example](file:///c:/Users/lodha/Downloads/CHATBOT2/.env.example) — Documented Phase 3.6 environment variables (`VECTOR_SEARCH_STRATEGY`, `ATLAS_VECTOR_SEARCH_ENABLED`, `ATLAS_VECTOR_INDEX_NAME`, `MAX_LOCAL_CANDIDATE_CHUNKS`, `RAG_TOP_K`, `RAG_MIN_SIMILARITY`).
- [UPGRADE_ROADMAP.md](file:///c:/Users/lodha/Downloads/CHATBOT2/UPGRADE_ROADMAP.md) — Marked task `3.6 ✅`.

---

## 2. Unified Retriever Interface & Usage

```javascript
import { retrieveRelevantChunks } from './server/rag/retriever.js';

const { chunks, strategy, meta } = await retrieveRelevantChunks({
  userId: req.user.id,         // Required: verified server-side user ObjectId
  query: 'How does auth work?',// Optional if queryEmbedding is already provided
  queryEmbedding: undefined,   // Optional pre-computed vector (avoids re-embedding)
  topK: 5,                     // Default: config.rag.topK (clamped 1..20)
  minSimilarity: 0.3,          // Default: config.rag.minSimilarity (clamped 0..1)
  documentIds: [],             // Optional owner-verified documentId filter
  signal: abortController.signal
});
```

Each returned chunk has the citation-ready shape (never includes `embedding`):
```json
{
  "chunkId": "...",
  "documentId": "...",
  "filename": "architecture.pdf",
  "page": 2,
  "chunkIndex": 0,
  "text": "...",
  "score": 0.912346
}
```

---

## 3. Database & Atlas Vector Search Configuration

- **Local / Standard MongoDB (default):** Uses `localRetriever.js` automatically (`VECTOR_SEARCH_STRATEGY=auto` detects non-Atlas URIs and starts directly in `local` mode).
- **MongoDB Atlas:** Create a Vector Search index named `document_chunks_vector_index` on collection `documentchunks` using [atlas-vector-index.documentChunks.json](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/atlas-vector-index.documentChunks.json):
  - `embedding` (`vector`, `similarity: "cosine"`, `numDimensions: 1536` for OpenAI `text-embedding-3-small`, `3072` for `text-embedding-3-large`, or `768` for Gemini `text-embedding-004`)
  - Filter fields: `userId`, `documentId`, `embeddingProvider`, `embeddingModel`
- **Strategy Latching (`auto` mode):** If `ATLAS_VECTOR_SEARCH_ENABLED=true` (or an Atlas URI is used) and `$vectorSearch` fails due to a missing index or unsupported deployment (`ATLAS_VECTOR_SEARCH_UNAVAILABLE`), the retriever logs a single diagnostic warning (no secrets or user data) and latches to `local` for subsequent requests rather than flapping per request. Explicit `VECTOR_SEARCH_STRATEGY=atlas` surfaces the controlled error rather than silently falling back.

---

## 4. Local Fallback & Hard Candidate Cap

- Controlled by `MAX_LOCAL_CANDIDATE_CHUNKS` (default `2000`, hard ceiling `20000`).
- Candidate selection is deterministic: newest chunks first (`{ createdAt: -1, _id: -1 }`), strictly limited by `.limit(candidateCap)`.
- `meta` reports `{ candidatesEvaluated, totalMatchingChunks, candidateCap, truncated, skippedInvalidVector, skippedDimensionMismatch, skippedIncompatibleModel }` so callers always know when the cap was reached (`truncated: true`) instead of assuming an exhaustive scan.

---

## 5. Embedding Compatibility & Security

- **Embedding Compatibility:** Query embeddings are generated once per request via Phase 3.4 `embeddingService.embedQuery(query)` (no duplicate provider code, no re-embedding of stored chunks). Both retrievers filter/skip chunks whose `embeddingProvider`, `embeddingModel`, or vector dimensions do not match the query vector.
- **Security & Per-User Isolation:**
  - `userId` must be a valid authenticated ObjectId (`INVALID_USER_ID` rejected before any embedding API call or DB query).
  - User filtering is enforced inside the database query (`$vectorSearch.filter.userId` in Atlas, `DocumentChunk.find({ userId })` in local).
  - Any `documentIds` filter is validated against the user's owned `Document` records first; foreign `documentIds` return empty `[]` without touching chunks or disclosing document existence.
  - Raw embedding vectors and internal database errors/URIs are never returned.

---

## 6. Verification & Measured Results

- **Automated Tests (`npm test`):** **222 passed, 0 failed, 0 cancelled, 0 skipped** across 83 suites (including all 12 new Phase 3.6 tests in `tests/phase36VectorSearch.test.js` and all 16 existing Phase 3.5 tests in `tests/phase35DocumentIngestion.test.js`).
- **Deterministic Fixed-Vector Evaluation** (3-query / 7-chunk multi-document corpus in `phase36VectorSearch.test.js`, including mismatched dimensions, foreign-model chunks, zero-norm vectors, and orthogonal distractors):
  - **Measured Recall@1:** `1.00` (3/3)
  - **Measured Recall@3:** `1.00` (3/3)
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (93 modules transformed).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).

---

## 7. Known Limitations

- **Local Fallback Scale Ceiling:** When a user's stored chunks exceed `MAX_LOCAL_CANDIDATE_CHUNKS`, only the newest `candidateCap` chunks are evaluated (`meta.truncated === true`). Deploying on MongoDB Atlas with the documented `$vectorSearch` index removes this cap.
- **Mixed Embedding Models:** Chunks embedded with an older provider/model are safely skipped when querying with a different provider/model until re-embedded.
- **Not Yet Wired Into Chat:** Injecting retrieved chunks into chat prompts, multi-document Q&A, and source citations are intentionally deferred to Phases 3.7–3.8.
