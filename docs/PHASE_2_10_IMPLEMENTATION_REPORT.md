# Phase 2.10 Implementation Report — Server-Side Atomic Chat Message Persistence

**Date:** 2026-12-13
**Scope:** Phase 2.10 only (`UPGRADE_ROADMAP.md` — Server-side persistence on generate: user + assistant `Message` saved atomically with usage, removing the client's second upload)
**Fixes:** API-04, PF-01

---

## 1. Phase Objective

Make the backend the single source of truth for chat message persistence during both non-streaming (`POST /api/chat/generate`) and streaming (`POST /api/chat/generate/stream`) AI generation:
1. Save both the user message and the assistant response on the backend as one atomic logical unit.
2. Preserve all Phase 2.6 assistant metadata (`provider`, `model`, `usage`, `fallbackFrom`, `generationId`, `latencyMs`).
3. Remove the frontend's redundant second upload (`POST /api/chat/conversations` + `POST /api/chat/conversations/:id/messages`) after generation.
4. Reconcile optimistic frontend message IDs with persisted MongoDB IDs while preserving guest mode, streaming cancellation semantics, and existing APIs.

---

## 2. Previous Persistence Flow (Pre-2.10)

1. Frontend (`src/App.jsx`) sent `POST /api/chat/generate/stream` (or `/api/chat/generate`) **without** `conversationId`.
2. After generation completed, `src/App.jsx` executed a second upload sequence:
   - `POST /api/chat/conversations` (when no `activeConvId` existed)
   - `POST /api/chat/conversations/:id/messages` with `{ question, answer, attachments }`
3. The partial backend persistence block in `server/routes/chat.js` performed two separate non-atomic `MessageRepo.create(...)` calls without pre-generation ownership validation, rollback, attachment handling, or idempotency, and did not return persisted `userMessage` / `assistantMessage` objects to the frontend.

---

## 3. New Persistence Architecture

Created [`server/services/chatPersistenceService.js`](../server/services/chatPersistenceService.js) as the central server-side persistence layer shared by both `/api/chat/generate` and `/api/chat/generate/stream`:

- **`resolveOrValidateConversation({ userId, conversationId })`**: Runs **before** AI generation begins. Validates MongoDB ObjectId format (`400`) and enforces server-side ownership via `ConversationRepo.findByIdForUser(conversationId, userId)` (`404` for missing or foreign conversations).
- **`findExistingGenerationPair({ generationId, userId })`**: Enables idempotent replay when a client retries with the same `idempotencyKey`.
- **`persistMessagePairAtomic(...)`**: Persists the conversation (auto-creating one if omitted), user `Message` (with GridFS attachment references), assistant `Message` (with actual provider/model/usage/latency/fallback metadata), and `Conversation` metadata (`messageCount += 2`, `lastMessageAt`, auto-title) as one logical unit.

### Model & Repository Updates
- **`server/models/Message.js`**: Added a compound **partial unique index** on `{ generationId: 1, role: 1 }` with `partialFilterExpression: { generationId: { $type: 'string' } }`. This guarantees at most one `user` and one `assistant` message per `generationId` while remaining 100% compatible with legacy messages that do not have `generationId`.
- **`server/repositories/MessageRepo.js`**: Added optional `{ session }` support on `create(...)`, `findPairByGenerationIdForUser(generationId, userId)`, and `deleteByIdsForUser(ids, userId)` (using `mongoose.trusted({ $in: ids })` to stay compatible with `sanitizeFilter: true`).
- **`server/repositories/ConversationRepo.js`**: Added optional `{ session }` support on `create(...)`, `findByIdForUser(...)`, `renameForUser(...)`, and `touchOnNewMessage(...)`.

---

## 4. Transaction & Atomicity Strategy

1. **Primary path (Replica Set / Atlas / `mongos`):** Runs conversation creation/update, user `Message.create`, assistant `Message.create`, and `touchOnNewMessage` inside a single Mongoose `session.withTransaction(...)`. Any failure aborts the entire transaction automatically.
2. **Standalone MongoDB fallback (dev/test `mongod`, code 20):** When MongoDB reports that transactions require a replica set, executes the writes in order while tracking `createdConversationId`, `createdMessageIds`, and `uploadedAttachments`. If any step fails (e.g. assistant write fails after user write succeeds), runs an explicit compensating rollback deleting all partial messages, any newly created conversation, and any uploaded GridFS blobs, then rethrows `PERSISTENCE_ERROR`.
3. **Concurrent retry race protection:** Duplicate-key (`E11000`) errors on `{ generationId, role }` cleanly resolve by returning the already-committed message pair (`deduplicated: true`) and cleaning up unused uploads.

---

## 5. Non-Streaming & Streaming Endpoints

- **`POST /api/chat/generate`** (`server/routes/chat.js`):
  - Validates `conversationId` and ownership before invoking AI providers.
  - Supports optional `idempotencyKey` for duplicate-free retries.
  - Persists user + assistant messages atomically after successful generation (`generationSucceeded`).
  - Returns HTTP `500` on persistence failure (never returns a false success).
  - Returns backward-compatible JSON response enriched with `conversationId`, `conversationTitle`, `userMessage`, `assistantMessage`, and `messageId`.
- **`POST /api/chat/generate/stream`** (`server/routes/chat.js`):
  - Validates `conversationId` and ownership **before** sending SSE headers (returns clean HTTP `400`/`404` JSON on invalid/foreign IDs).
  - Accumulates streamed response on the backend and persists user + assistant messages atomically **only after successful stream completion** (never persists partial or cancelled streams).
  - Emits persisted `conversationId`, `conversationTitle`, `userMessage`, `assistantMessage`, and `messageId` in the final `metadata` and `done` SSE events.
  - On persistence failure, emits a single `error` SSE event (`code: 'PERSISTENCE_ERROR'`) and does **not** emit `done`.

---

## 6. Frontend Changes & Removed Duplicate Upload

- **`src/utils/streamChat.js`**: Added pure helper `reconcilePersistedMessages(...)` to replace optimistic frontend user/assistant IDs with persisted MongoDB IDs and attach final response metadata without creating duplicates.
- **`src/App.jsx`**:
  - Passes `conversationId` (when `activeConvId` is set) and a per-turn `idempotencyKey` directly to `/api/chat/generate/stream` (and `/api/chat/generate` fallback).
  - **Removed** the redundant `POST /api/chat/conversations` and `POST /api/chat/conversations/:id/messages` upload calls from `runStreamedGeneration`.
  - Reconciles optimistic message IDs via `reconcilePersistedMessages(...)`, sets `activeConvId` when a new conversation was auto-created server-side, and refreshes the sidebar list via `fetchConversations`.
  - Preserved `POST /api/chat/conversations/:id/messages` on the backend for backward compatibility with existing tests and external callers.

---

## 7. Security, Guest Mode & Analytics

- User identity is derived strictly from JWT middleware (`req.user.id`); client-supplied `userId` is never trusted.
- Foreign `conversationId` requests are rejected with `404` prior to invoking any AI provider.
- Guest generation remains strictly non-persistent (zero DB messages or conversations created) and subject to the existing 10-request rate limit.
- `AnalyticsEvent` continues using `generationId` idempotency; idempotent replays and cancelled/failed streams never double-count or record false successes.

---

## 8. Files Created & Modified

### Created
- `server/services/chatPersistenceService.js`
- `tests/phase210ServerSidePersistence.test.js`
- `docs/PHASE_2_10_IMPLEMENTATION_REPORT.md`

### Modified
- `server/models/Message.js`
- `server/repositories/MessageRepo.js`
- `server/repositories/ConversationRepo.js`
- `server/routes/chat.js`
- `src/utils/streamChat.js`
- `src/App.jsx`
- `UPGRADE_ROADMAP.md`

---

## 9. Verification Results

All tests ran with mocked AI providers and local ephemeral MongoDB — **zero live external AI calls were made**.

| Command | Result |
|---|---|
| `node --test tests/phase210ServerSidePersistence.test.js` | **8 passed, 0 failed, 0 skipped** |
| `npm test` | **161 passed, 0 failed, 0 skipped** (49 suites across 19 test files, including Phase 2.6 & Phase 2.9 tests) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (90 modules transformed) |
| `git diff --check` | **PASS** (exit code 0) |

---

## 10. Known Limitations

- The test runner's ephemeral `mongod` runs as a standalone instance (not a replica set), so real multi-document ACID commit/abort is verified via an injected transaction-session test (`B2`), while compensating rollback atomicity is verified live against the standalone `mongod` (`B`). In production on a MongoDB replica set / Atlas, `session.withTransaction(...)` executes natively.
- Phase 2.11+ and Phase 3 were not started.
