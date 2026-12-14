# Phase 3.7 Implementation Report — Document Retrieval in Chat (RAG)

**Phase:** 3.7 — Retrieval in Chat (`UPGRADE_ROADMAP.md`)  
**Fixes:** F-07, SEC-16  
**Scope:** Integrate the Phase 3.6 vector retriever into both streaming and non-streaming chat pipelines with conversation-scoped and global document scopes, multi-document Q&A, bounded deduplicated context, and prompt-injection-resistant `<retrieved_document_context>` delimiting. Source citations (`[1]` / UI) are intentionally deferred to Phase 3.8; hybrid search/reranking to Phase 3.9.

---

## 1. Architecture Before & After Integration

### Before (Phase 3.6)
- Documents could be uploaded, chunked, embedded (`Phase 3.5`), and searched via `server/rag/retriever.js` (`Phase 3.6`), but chat generation (`POST /api/chat/generate` and `POST /api/chat/generate/stream`) only used per-turn file attachments and Phase 3.4 user memories.

### After (Phase 3.7)
```
POST /api/chat/generate | POST /api/chat/generate/stream
  │  Auth (optionalAuth / req.user.id) + validate documentScope ('global'|'conversation'|'none')
  │  + pre-generation conversation ownership check (resolveOrValidateConversation)
  ▼
server/services/aiService.js (generateAIResponse / generateAIResponseStream)
  ├─ Parallel pre-generation retrieval (runs BEFORE first streamed token):
  │    1. retrieveRelevantMemories()        [Phase 3.4]
  │    2. parseAttachment()                 [Per-turn attachments]
  │    3. retrieveChatDocumentContext()     [Phase 3.7 -> server/rag/chatRetrievalService.js]
  │         ├─ Resolves 'conversation' (Conversation.documentIds) vs 'global' (user library)
  │         ├─ Calls Phase 3.6 defaultDocumentRetriever.retrieveRelevantChunks()
  │         └─ Deduplicates, ranks deterministically, bounds by RAG_MAX_DOCUMENTS & RAG_MAX_CONTEXT_CHARS
  ▼
server/ai/contextBuilder.js (buildContext)
  ├─ Trusted system prompt (explicitly marks <retrieved_document_context> as untrusted data)
  ├─ Untrusted blocks: <untrusted_memory>, <untrusted_document>, <retrieved_document_context>, <untrusted_search_results>
  └─ Token-budgeted history + latest user message
  ▼
modelRouter.routeAndGenerate() -> Existing streaming/non-streaming providers & atomic persistence
```

---

## 2. Files Created & Modified

### Created
- [server/rag/chatRetrievalService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/rag/chatRetrievalService.js) — Scope resolution (`global` / `conversation` / `none`), persisted conversation ownership enforcement, Phase 3.6 retriever invocation, deterministic ordering, chunk deduplication, `RAG_MAX_DOCUMENTS` & `RAG_MAX_CONTEXT_CHARS` bounding, and graceful fallback on empty libraries or retriever errors.
- [tests/phase37ChatRagRetrieval.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase37ChatRagRetrieval.test.js) — 9 automated tests covering prompt-injection delimiting, truncation boundary integrity, deduplication & bounds, conversation vs global scopes, multi-document Q&A, cross-user isolation, streaming pre-token ordering, non-streaming grounding, and route validation.

### Modified
- [server/models/Conversation.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/models/Conversation.js) — Added backward-compatible `documentIds` (`[ObjectId]`, ref `'Document'`, default `[]`).
- [server/repositories/ConversationRepo.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/repositories/ConversationRepo.js) — Added owner-scoped `attachDocumentsForUser()` and `setDocumentsForUser()`.
- [server/config/index.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/index.js) & [.env.example](file:///c:/Users/lodha/Downloads/CHATBOT2/.env.example) — Added `RAG_MAX_CONTEXT_CHARS` (default `6000`, max `32000`) and `RAG_MAX_DOCUMENTS` (default `10`, max `50`).
- [server/ai/contextBuilder.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/ai/contextBuilder.js) — Added `buildRetrievedDocumentBlock()`, extended `sanitizeUntrustedText()` to neutralize `<retrieved_document_context>` delimiter breakouts, updated `buildSystemPrompt()` boundary rules, and integrated `retrievedChunks` into `buildContext()`.
- [server/services/aiService.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/services/aiService.js) — Wired parallel RAG retrieval into `generateAIResponse` and fixed option forwarding in `generateAIResponseStream` so both streaming and non-streaming modes receive `conversationId`, `documentScope`, and `documentIds` before the first token.
- [server/routes/chat.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/routes/chat.js) — Added `documentScope` & `documentIds` validation on `/api/chat/generate` and `/api/chat/generate/stream`, exposed `documentIds` in conversation summaries, and added owner-verified `PUT /api/chat/conversations/:id/documents`.
- [server/routes/documents.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/routes/documents.js) — Automatically attaches newly uploaded documents to an optional owned `conversationId` when provided.
- [src/App.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/App.jsx), [src/App.css](file:///c:/Users/lodha/Downloads/CHATBOT2/src/App.css), [src/components/DocumentLibrary.jsx](file:///c:/Users/lodha/Downloads/CHATBOT2/src/components/DocumentLibrary.jsx) — Added compact document scope selector (`Docs: All mine` / `Docs: This chat` / `Docs: Off`) for authenticated users and passed `activeConversationId` on document uploads.

---

## 3. Retrieval Scopes, Multi-Document Q&A & Security

- **Conversation Scope (`documentScope: 'conversation'`):** Requires an authenticated user and an owned `conversationId`. Reads persisted `Conversation.documentIds` from MongoDB; frontend-supplied `documentIds` can only narrow (intersect) within the conversation's persisted documents, never expand outside them.
- **Global Scope (`documentScope: 'global'`):** Searches across all completed documents owned by `req.user.id` (short-circuits without calling the embedding API when the user has 0 completed documents). Supports multi-document Q&A across multiple files up to `RAG_MAX_DOCUMENTS`.
- **Prompt-Injection Protection:** Retrieved chunks are placed inside `<retrieved_document_context>...</retrieved_document_context>` in the user turn (never in the trusted `system` prompt). Any embedded closing or spoofed tags (`</retrieved_document_context>`, `<system_instruction>`, `<untrusted_*>`) are replaced with `[delimiter-removed]`, and truncation always preserves balanced opening and closing tags.
- **Streaming & Non-Streaming Compatibility:** Retrieval completes before the first streamed token is emitted, respects `AbortSignal`, emits no raw document chunks as SSE events, and preserves existing SSE contracts and atomic message persistence.

---

## 4. Verification Results

- **Automated Test Suite (`npm test`):** **231 passed, 0 failed, 0 cancelled, 0 skipped** across 86 suites (including all 9 new Phase 3.7 tests, all 12 Phase 3.6 tests, all 16 Phase 3.5 tests, and all existing chat/streaming/persistence tests).
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (93 modules transformed).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).

---

## 5. Known Limitations (Intentionally Deferred)

- **Source Citations (`[1]` markers & UI):** Chunk metadata (`chunkId`, `documentId`, `filename`, `page`, `chunkIndex`, `score`) is preserved end-to-end; citation generation and UI rendering are deferred to Phase 3.8.
- **Hybrid Search, Reranking & Document Deletion/Reprocess UI:** Deferred to Phase 3.9.
- **Guest Users:** Guests do not have stored document libraries, so document retrieval is disabled (`scope: 'none'`) for guest sessions.
