# Phase 3.8 Implementation Report — Source Citations for RAG Responses

**Phase:** 3.8 — Source Citations (`UPGRADE_ROADMAP.md`)  
**Scope:** End-to-end grounded `[1]`, `[2]` source citations backed by a per-request server-side citation registry, strict post-generation backend validation, backward-compatible `Message.citations` persistence, streaming & non-streaming delivery, and compact accessible frontend rendering (`CitationList.jsx`). Phase 3.9 (hybrid search/reranking/quotas/delete UI) is intentionally out of scope.

---

## 1. Citation Architecture & Data Flow

```
Retrieved Chunks (Phase 3.6/3.7)
  │
  ▼
server/rag/citations.js :: buildCitationRegistry(retrievedChunks)
  │  Assigns sequential [1], [2], ... keyed strictly by chunkId (deduplicated)
  ▼
server/ai/contextBuilder.js :: buildContext({ retrievedChunks, citationRegistry })
  │  Injects DOCUMENT [1] / Filename / Page / Chunk ID inside <retrieved_document_context>
  │  + trusted DOCUMENT CITATION RULES in system prompt (only when documents exist)
  ▼
LLM Generation (Streaming & Non-Streaming via modelRouter)
  │
  ▼
server/rag/citations.js :: validateCitations(aiResult, citationRegistry)
  │  Extracts prose [n] refs (ignores code blocks & markdown links)
  │  Drops unknown refs ([99]), strips invalid markers, deduplicates in first-appearance order,
  │  builds trusted metadata strictly from server-side registry (never model-generated filenames/pages)
  ▼
Atomic Persistence (chatPersistenceService.js -> MessageRepo.create -> Message.citations)
  │  Persists ONLY validated citations on assistant Message (absent on uncited/cancelled turns)
  ▼
API Delivery (POST /api/chat/generate, SSE metadata/done, GET /api/chat/conversations/:id)
  │
  ▼
Frontend (src/utils/streamChat.js -> src/App.jsx -> src/components/CitationList.jsx)
  Renders compact clickable [1] filename p.4 chips + accessible source detail popover
```

---

## 2. Files Created & Modified

### Created
- [server/rag/citations.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/citations.js) — `buildCitationRegistry`, `extractCitationReferences`, `stripInvalidCitationMarkers`, and `validateCitations`.
- [src/utils/citationsView.js](file:///c:/Users/lodha/Downloads/CHATBOT2/src/utils/citationsView.js) — Pure frontend citation helpers (`normalizeCitationList`, `formatCitationSource`, `getCitationAriaLabel`).
- [src/components/CitationList.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/CitationList.jsx) & [src/components/CitationList.css](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/CitationList.css) — Compact clickable `[1]`, `[2]` source chips and toggleable source detail popover using persisted server metadata only.
- [tests/phase38Citations.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase38Citations.test.js) — 6 comprehensive test cases across 4 suites covering registry building, backend validation, context builder rules, frontend helpers/reconciliation, multi-document end-to-end streaming/non-streaming generation, atomic persistence, and conversation reload.

### Modified
- [server/ai/contextBuilder.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/ai/contextBuilder.js) — Added `DOCUMENT [n]` + `Chunk ID` labels in `buildRetrievedDocumentBlock()` and conditional `DOCUMENT CITATION RULES` in `buildSystemPrompt()` while keeping retrieved content untrusted.
- [server/models/Message.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/Message.js) — Added optional backward-compatible `citations` array sub-schema (`reference`, `chunkId`, `documentId`, `filename`, `page`, `chunkIndex`).
- [server/repositories/MessageRepo.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/MessageRepo.js) & [server/services/chatPersistenceService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/chatPersistenceService.js) — Persisted validated `citations` on assistant messages across both ACID transaction and standalone fallback paths; included `citations` in `formatPersistedMessage()`.
- [server/services/aiService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/aiService.js) — Built per-request `citationRegistry` and validated citations identically for both streaming and non-streaming responses.
- [server/routes/chat.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/routes/chat.js) — Persisted and returned validated `citations` on `POST /api/chat/generate`, SSE completion `metadata`/`done` events (only after validation; never on cancelled/failed streams), idempotent replays, and `GET /api/chat/conversations/:id`.
- [src/utils/streamChat.js](file:///c:/Users/lodha/Downloads/CHATBOT2/src/utils/streamChat.js) & [src/App.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/App.jsx) — Reconciled and hydrated persisted `citations` and rendered `<CitationList />` beneath completed assistant messages.
- [tests/phase37ChatRagRetrieval.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase37ChatRagRetrieval.test.js) — Updated label assertion from `DOCUMENT 1` to `DOCUMENT [1]`.

---

## 3. Security & Correctness Protections

- **Per-Request Registry Isolation:** Every request creates a fresh registry strictly from the chunks retrieved for that request; citing `[1]` in a subsequent request with no retrieved chunks yields `citations: []`.
- **Untrusted Model Output:** Unknown/fabricated references (`[99]`, `[0]`) are rejected and stripped; model-generated filenames or page numbers cannot override trusted server-side chunk metadata.
- **No False Code/Link Matches:** Fenced/inline code blocks (`arr[1]`) and markdown links (`[1](https://...)`) are excluded from citation extraction while prose citations followed by parenthetical remarks (`[1] (note)`) are preserved.
- **No Inferred Metadata:** Missing `page` stays `null` (never guessed); missing `filename` falls back cleanly to `'Document'`.
- **Zero Embedding/Content Bloat:** Citation metadata stores only `{ reference, chunkId, documentId, filename, page, chunkIndex }` — never raw chunk text or embedding vectors.

---

## 4. Verification Results

- **Automated Test Suite (`npm test`):** **237 passed, 0 failed, 0 cancelled, 0 skipped** across 91 suites (including all Phase 3.8 citation tests and all Phase 3.5–3.7 & chat/persistence regression tests).
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (96 modules transformed).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).

---

## 5. Known Limitations (Intentionally Deferred)

- **Streaming In-Flight Marker Stripping:** In SSE streaming mode, tokens are emitted live as generated; validated `citations` are attached only upon stream completion (`metadata`/`done`) and persisted with the sanitized response.
- **Document Preview / Excerpt Modal:** Intentionally omitted as document preview is not part of the current architecture.
- **Hybrid Search, Reranking & Quotas:** Deferred to Phase 3.9.
