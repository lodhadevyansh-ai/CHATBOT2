# Phase 8.3 Implementation Report — Architecture & Data-Model Diagrams

**Date:** 2026-12-22  
**Project:** CHATBOT2-MAIN (`c:\Users\lodha\Downloads\CHATBOT2`)  
**Roadmap Item:** Phase 8.3 — Architecture & Data-Model Diagrams  
**Status:** Complete

---

## A. Repository Audit

### Source Areas Inspected

- **Frontend (`src/`):** `src/App.jsx`, `src/api/client.js`, `src/utils/streamChat.js`, `src/socket.js`, `src/context/` (`AuthContext.jsx`, `ToastContext.jsx`), `src/hooks/` (`useChatStream`, `useConversations`, `useMemories`, `useSocket`, `useSpeech`, `useAppPreferences`, `useAuth`, `useToast`), and modular components under `src/components/`.
- **Backend Entry & Middleware (`server/`):** `server/server.js`, `server/middleware/*` (`auth.js`, `requireAuth.js`, `optionalAuth.js`, `requireAdmin.js`, `rateLimit.js`, `validate.js`, `requestId.js`, `httpLogger.js`, `securityHeaders.js`, `errorHandler.js`), `server/utils/*` (`logger.js`, `metrics.js`, `errorReporter.js`, `startupChecks.js`, `shutdownManager.js`).
- **Routes (13 modules):** `server/routes/{auth,chat,documents,models,analytics,images,languages,prompts,search,codeExecution,voice,health,metrics}.js`.
- **Database Models (14 Mongoose schemas + GridFS):** All 14 files in `server/models/` plus `server/repositories/*`, `server/services/chatPersistenceService.js`, and `server/services/accountDeletionService.js`.
- **AI, RAG, Agents & Tools:** `server/ai/*`, `server/ai/providers/*`, `server/config/models.json`, `server/rag/*`, `server/services/documentIngestionService.js`, `server/agents/*`, `server/tools/*`, `server/socket/index.js`.

### Existing Diagrams Found & Outdated Diagrams Identified

`AUDIT.md` contained 6 pre-Phase-1 Mermaid diagrams that no longer matched the completed application:

1. **§4.1 Existing application architecture:** Showed monolithic `App.jsx`, `db.json`/`analytics.json`, keyword tool router, unauthenticated `/api/analytics`, and global `io.emit`.
2. **§7.1 Authentication flow:** Showed `db.json` storage, plaintext `resetToken` returned in HTTP responses, and stateless JWT verification without revocation.
3. **§10.3 Current-state database architecture:** Showed `db.js` writing to `db.json`/`analytics.json` with MongoDB used only for memories.
4. **§11.1 Key workflow: chat generation:** Showed legacy `executeToolIfMatched`, global Socket.IO broadcast, and client-side second upload.
5. **§12.3 Service dependency diagram:** Showed monolithic 1,537-line `aiService.js` with dead offline engine.
6. **§12.4 Recommended modular AI architecture:** Labeled as recommended/unimplemented rather than implemented.

All 6 diagrams were updated in place with historical notes preserving the original audit findings.

---

## B. Architecture Documentation

### Files Created
- [`docs/architecture.md`](./architecture.md)
- [`docs/PHASE_8_3_ARCHITECTURE_DIAGRAMS_REPORT.md`](./PHASE_8_3_ARCHITECTURE_DIAGRAMS_REPORT.md)

### Files Modified
- [`AUDIT.md`](../AUDIT.md) — Updated all 6 Mermaid diagrams to the post-Phase-7 architecture and linked to `docs/architecture.md`.
- [`README.md`](../README.md) — Added prominent link to `docs/architecture.md` in the Architecture section and corrected `AuthContext & ToastContext` in the directory tree.
- [`UPGRADE_ROADMAP.md`](../UPGRADE_ROADMAP.md) — Marked Phase 8.3 `[x]`.

### Diagrams Added in `docs/architecture.md` (7 Mermaid Diagrams)
1. **High-Level System Architecture** (`flowchart TB`) — User/Browser, Frontend, Backend, Persistence, and External Provider subgraphs.
2. **Chat Request Lifecycle** (`sequenceDiagram`) — End-to-end SSE/non-streaming chat flow with `requestId`, `optionalAuth`, pre-generation conversation ownership check, idempotency replay, RAG + memory enrichment, provider routing/fallback, `AbortController` cancellation, and post-generation atomic message-pair persistence.
3. **RAG and Document Processing** (`flowchart TB`) — Upload validation, quota reservation, GridFS storage, page-aware extraction + optional OCR, deterministic chunking, bounded-concurrency embeddings, Atlas `$vectorSearch` vs. local cosine fallback, hybrid RRF + reranking, citation validation, and all verified error paths.
4. **Database Data Model** (`erDiagram`) — All 14 Mongoose collections + GridFS `attachments` bucket.
5. **Authentication and Authorization** (`sequenceDiagram`) — Signup, login, HS256 JWT + `tokenVersion` verification, `requireAdmin` RBAC, per-user repository ownership isolation, hashed password-reset code + TTL, and logout revocation.
6. **Real-Time Communication (Socket.IO)** (`sequenceDiagram`) — JWT handshake auth, server-derived `user:<userId>` rooms, guest restrictions, `user:authenticate`, `typing:start`/`typing:stop`, `execution:cancel`, `ping_check`, per-socket throttling, and disconnect cleanup.
7. **API and Service Organization** (`flowchart LR`) — All 13 Express route groups mapped to core services and primary MongoDB collections.

---

## C. Database Model Verification

### Actual Entities Documented (14 Collections + GridFS)
`User`, `Conversation`, `Message`, `Attachment` (+ GridFS bucket `attachments`), `Document`, `DocumentChunk`, `Memory`, `Prompt`, `RagUsageQuota`, `AnalyticsEvent`, `ToolExecutionLog`, `TranslationHistory`, `PasswordResetToken`, `RefreshToken`.

### Embedded vs. Referenced Structures Verified
- **Referenced (`ObjectId` / application-enforced):** `Conversation.userId`, `Conversation.documentIds[]`, `Message.conversationId`, `Message.userId`, `Message.attachmentIds[]`, `Attachment.userId`, `Attachment.storageRef` (GridFS ObjectId string), `Document.userId`, `Document.attachmentId` (unique), `DocumentChunk.userId`, `DocumentChunk.documentId`, `Prompt.userId`, `RagUsageQuota.userId`, `AnalyticsEvent.{userId,conversationId,messageId}`, `ToolExecutionLog.{userId,conversationId}`, `TranslationHistory.{userId,conversationId,messageId}`, `PasswordResetToken.userId`, `RefreshToken.userId`.
- **String application-level reference:** `Memory.userId` is `String` (not `ObjectId`) for legacy migration compatibility.
- **Embedded subdocuments:** `User.voicePreferences`, `Message.usage`, `Message.citations[]`, `Message.toolTrace[]`, `Attachment.generationMeta`, `Document.summary`, `Document.ocr`, `AnalyticsEvent.usage`.
- **Important indexes & ownership rules:** Verified unique constraints (`User.email`, `User.username`, `Document.attachmentId`, `DocumentChunk(userId, documentId, chunkIndex)`, `Memory(userId, key)`, `RagUsageQuota(userId, windowKey)`, `RefreshToken.tokenHash`, `Message(generationId, role)` partial unique), compound query indexes, text indexes, and TTL indexes (`PasswordResetToken`, `RefreshToken`, `ToolExecutionLog` 90d, `TranslationHistory` 90d).
- **Unverified relationships:** None — every relationship was traced directly in `server/models/*` and `server/repositories/*`.

---

## D. Architecture Accuracy Traceability

| Diagram | Source-Code Files Verified Against |
|---|---|
| High-Level System Architecture | `server/server.js`, `src/App.jsx`, `src/api/client.js`, `src/socket.js`, `src/context/*`, `src/hooks/*`, `server/ai/*`, `server/rag/*`, `server/repositories/*` |
| Chat Request Lifecycle | `server/routes/chat.js`, `server/services/chatPersistenceService.js`, `server/services/aiService.js`, `server/ai/contextBuilder.js`, `server/ai/modelRouter.js`, `server/socket/index.js` |
| RAG & Document Processing | `server/routes/documents.js`, `server/services/documentIngestionService.js`, `server/services/fileParserService.js`, `server/services/ocrService.js`, `server/services/documentQuotaService.js`, `server/rag/{chunker,retriever,atlasRetriever,localRetriever,keywordRetriever,reranker,citations}.js` |
| Database ER Diagram | All 14 files in `server/models/`, `server/services/accountDeletionService.js`, `server/services/documentIngestionService.js` |
| Authentication & Authorization | `server/routes/auth.js`, `server/middleware/{requireAuth,optionalAuth,requireAdmin,rateLimit,validate}.js`, `server/models/{User,PasswordResetToken,RefreshToken}.js` |
| Socket.IO Real-Time Flow | `server/socket/index.js`, `src/socket.js`, `server/agents/activeExecutions.js` |
| API & Service Organization | `server/server.js`, all 13 files in `server/routes/`, `server/services/*`, `server/models/*` |

---

## E. Documentation Updates

- **`docs/architecture.md`:** Created complete 13-section architecture reference with 7 GitHub-native Mermaid diagrams and 22 repository-relative links.
- **`AUDIT.md`:** Updated all 6 outdated Mermaid diagrams to reflect the final Phase 1–7 state while preserving historical audit tables and findings.
- **`README.md`:** Linked to `docs/architecture.md` in the Architecture section and fixed `AuthContext & ToastContext` in the project structure tree.

---

## F. Validation Results

| Check | Status | Details |
|---|---|---|
| `docs/architecture.md` Mermaid fences & syntax | **PASS** | 14 balanced fences (`even=True`), 7 valid diagrams (`flowchart TB` ×2, `sequenceDiagram` ×3, `erDiagram` ×1, `flowchart LR` ×1); ER attribute types sanitized (`ObjectId-array`, `number-array`, etc.) for strict GitHub Mermaid compatibility |
| `docs/architecture.md` relative links | **PASS** | 22/22 relative links exist on disk (`0` missing) |
| `AUDIT.md` Mermaid fences & links | **PASS** | 14 balanced fences (`even=True`), 6 updated Mermaid diagrams; all 4 new `docs/architecture.md` links exist (`0` broken links introduced) |
| `README.md` Mermaid fences & links | **PASS** | 10 balanced fences (`even=True`), 2 Mermaid diagrams, 7/7 relative file links exist (`0` missing) |
| `git diff --check` | **PASS** | Exit code `0` (zero whitespace/conflict issues) |
| Scope check (`git status`) | **PASS** | Documentation files only; zero application code modified |
| Mermaid CLI (`mmdc`) render check | **NOT RUN** | `mmdc` is not installed in the project (no dependencies added per Phase 8.3 rules); verified via structural and syntax inspection |

---

## G. Known Architectural Limitations

- Standalone MongoDB deployments fall back from multi-document transactions to compensating rollback and from Atlas `$vectorSearch` to bounded local cosine similarity.
- `RefreshToken` schema and repository exist, but `/api/auth/refresh` rotation is not yet wired in `server/routes/auth.js` (sessions use HS256 JWTs with `tokenVersion` revocation).
- `AccountDeletionService` does not yet cascade-delete Phase 3–5 collections (`Document`, `DocumentChunk`, `Prompt`, `RagUsageQuota`, `ToolExecutionLog`, `TranslationHistory`).
- `Memory.userId` is stored as `String` rather than `ObjectId` for legacy migration compatibility.
- Rate limiting, active execution tracking, and Socket.IO presence use in-process memory (single-instance target).
