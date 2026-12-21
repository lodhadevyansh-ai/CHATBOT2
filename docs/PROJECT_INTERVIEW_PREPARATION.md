# CHATBOT2 — Technical Interview Preparation Guide

This guide prepares technically accurate, source-verified answers for deep-dive engineering interviews on **CHATBOT2**. Every explanation maps directly to real modules in the repository and transparently states design trade-offs and current limitations.

---

## 1. Overall Architecture & Technology Choices

- **Actual Implementation:** Single-repository full-stack architecture: React 19 + Vite 6 frontend (`src/`), Node.js + Express 5 + Socket.IO backend (`server/server.js`), MongoDB + GridFS (`server/models/`, `server/repositories/`). In production, Express serves the compiled `dist/` bundle and API on port `5000`.
- **Why this architecture:** Keeps frontend, API, SSE streaming, and real-time presence deployable as one container (`Dockerfile`) while maintaining clean internal boundaries (`routes → services → ai/rag/agents → repositories → models`).
- **Likely Question:** *Why not separate microservices for RAG, Auth, and Chat?*
- **Answer & Trade-offs:** A modular monolith avoids distributed network hops, duplicate auth/session plumbing, and operational overhead for a single-team product, while repository and adapter interfaces keep modules independently testable and extractable later if scaling demands it.

## 2. Why MongoDB (and GridFS)?

- **Actual Implementation:** 14 Mongoose schemas (`server/models/*`) plus GridFS bucket `attachments` for binary files, accessed through owner-scoped repositories (`server/repositories/*`).
- **Why MongoDB:** Fits heterogeneous chat payloads (messages with optional embedded `usage`, `citations[]`, `toolTrace[]`), flexible metadata (`Document.summary`, `Document.ocr`, `User.voicePreferences`), built-in text indexes, TTL indexes (`PasswordResetToken`, `RefreshToken`, `ToolExecutionLog`, `TranslationHistory`), GridFS for keeping binary blobs out of 16 MB BSON documents, and optional Atlas `$vectorSearch` in the same database.
- **Trade-offs & Limitations:** MongoDB does not enforce database-level foreign keys — ownership and referential integrity are enforced in application repositories. Multi-document ACID transactions require a replica set; standalone MongoDB falls back to compensating rollback (`server/services/chatPersistenceService.js`, `server/services/accountDeletionService.js`).

## 3. Provider Abstraction, Model Selection & Fallback

- **Actual Implementation:** `server/ai/providerRegistry.js` registers 4 adapters (`gemini.js`, `openai.js`, `groq.js`, `openrouter.js`) implementing a unified `generate({ system, messages, images, tools, stream, signal })` interface. `server/ai/modelRouter.js` handles `auto` vs. explicit selection, capability filtering (vision, tools, streaming), circuit-breaker health tracking, and error classification (`server/ai/errors.js`). `GET /api/models` (`server/routes/models.js`) dynamically serves only configured models from `server/config/models.json` + `modelDiscovery.js`.
- **Likely Question:** *What happens if the user explicitly picks OpenAI and it returns a 429?*
- **Answer & Trade-offs:** Explicit selections are respected first; if fallback is permitted in `auto` mode, `modelRouter` routes to the next healthy provider with matching capabilities and records `fallbackFrom` on both `Message` and `AnalyticsEvent` so the user and analytics dashboard see which provider actually answered.

## 4. Real-Time Streaming & Cancellation

- **Actual Implementation:** HTTP Server-Sent Events (`POST /api/chat/generate/stream` in `server/routes/chat.js`, consumed by `src/utils/streamChat.js` and `src/hooks/useChatStream.js`), with non-streaming `POST /api/chat/generate` as fallback. Clicking **Stop** triggers `AbortController.abort()`, which fires `req.on('aborted')` / `res.on('close')` on the backend and propagates `AbortSignal` to the upstream provider fetch and `activeExecutions`.
- **Likely Question:** *Why SSE instead of Socket.IO for AI token streaming?*
- **Answer:** Chat generation is request-response with unidirectional server-to-client token chunks, which maps naturally to HTTP POST + SSE with native `AbortController` cancellation and standard HTTP auth/rate-limit middleware. Socket.IO is reserved for bidirectional presence, per-user typing sync, and `execution:cancel`.

## 5. RAG Ingestion, Retrieval & Citation Generation

- **Actual Implementation:**
  - **Ingestion (`server/services/documentIngestionService.js`):** Validates MIME/extension/magic bytes (`fileParserService.js`, ≤10 MB), checks daily/storage quotas (`RagUsageQuota`), stores original bytes in GridFS, extracts page-aware text (plus optional `ocrService.js`), chunks deterministically (`server/rag/chunker.js`), embeds with bounded concurrency (`embeddingService.js`), and persists `DocumentChunk` records (`embedding` `select: false`).
  - **Retrieval (`server/rag/retriever.js`):** Embeds query once, runs Atlas `$vectorSearch` (with automatic latch to bounded local cosine similarity on non-Atlas MongoDB), optionally fuses with owner-scoped keyword search via weighted Reciprocal Rank Fusion (`fuseHybridResults`), and applies deterministic reranking (`reranker.js`).
  - **Citations (`server/rag/citations.js`):** Maps retrieved chunks to `[1]`, `[2]` indices, instructs the LLM via `contextBuilder.js` to cite them, validates returned indices against actual retrieved chunks, and persists `Message.citations[]` with filename, page, and excerpt.
- **Limitation to state honestly:** Document RAG Recall@K on a labelled multi-document IR corpus has not yet been measured (retrieval behavior is verified by automated tests; offline Recall@1/3/5 was measured on synthetic-vector memory retrieval).

## 6. AI Memory System

- **Actual Implementation:** `server/services/memoryService.js` + `server/ai/memoryExtractor.js` + `server/models/Memory.js`. Uses regex heuristics as a cheap pre-filter (Phase 3.1 baseline: 38.30% F1 on 40 labelled examples), followed by LLM-assisted structured extraction with confidence scores and user confirmation for low-confidence facts. Retrieved via semantic cosine similarity (`rankMemoriesBySimilarity`, achieving 100.00% Recall@1 and 95.83% Recall@3/5 on the Phase 3.4 offline synthetic-vector evaluation).
- **Trade-off / Limitation:** `Memory.userId` is stored as `String` rather than `ObjectId` for backwards compatibility with migrated legacy records.

## 7. Structured Tool Calling, Agents & Deep Research

- **Actual Implementation:** `server/tools/registry.js` registers 13 tools compiled with AJV JSON Schemas (`validateToolArgs.js`), permission scopes (`permissions.js`), and per-tool timeouts. `server/ai/toolCallLoop.js` executes model-requested tool calls bounded by `server/agents/limits.js` (max steps, max tool calls, wall-clock timeout, cost budget, allow-list) and logs every attempt to `ToolExecutionLog` (90-day TTL). Three specialized profiles (`coding`, `document`, `research`) reuse the same orchestrator; Deep Research (`server/agents/deepResearch/`) runs a bounded plan → multi-query search → SSRF-safe fetch → summarize → cited synthesis pipeline. `confirmationPolicy.js` provides a server-enforced HITL approval hook for future side-effecting tools (0 side-effecting tools currently registered).

## 8. Authentication, Authorization & User Data Isolation

- **Actual Implementation:** `server/routes/auth.js` + `server/middleware/{requireAuth,optionalAuth,requireAdmin}.js`. Passwords are hashed with `bcryptjs` (10 rounds). Sessions use `HS256` JWTs containing `id` and `tokenVersion`. On every protected request, `resolveAuthenticatedUser` verifies the signature, fetches the user from MongoDB, and compares `decoded.tokenVersion === user.tokenVersion`. Logout and password reset increment `tokenVersion`, immediately revoking prior JWTs. All repositories scope queries by `{ _id, userId: req.user.id }`, returning `404` on cross-user probes. `/api/analytics` enforces `requireAdmin`.
- **Socket.IO Isolation (`server/socket/index.js`):** Handshake verifies the same JWT via `io.use`, assigns the socket to server-derived `user:<userId>`, ignores client-supplied IDs, hides member usernames from guests, and applies per-socket sliding-window throttling (30 events / 10s).
- **Limitation to state honestly:** `RefreshToken` schema and repository exist, but `/api/auth/refresh` rotation is not yet exposed in `server/routes/auth.js`.

## 9. Error Handling, Logging, Monitoring & Shutdown

- **Actual Implementation:** `requestIdMiddleware` attaches a UUID `X-Request-Id` into `AsyncLocalStorage` (`server/utils/logger.js`), automatically enriching Pino JSON logs while redacting `authorization`, `cookie`, `password`, `token`, and API keys (never logging raw prompts/responses). `errorHandler.js` normalizes errors without leaking stack traces on `500`s and optionally forwards to Sentry (`errorReporter.js`). `/health`, `/ready` (checks startup + MongoDB + shutdown state), and protected Prometheus `/metrics` support container orchestration. `shutdownManager.js` handles `SIGTERM`/`SIGINT` idempotently, cancelling active executions and closing Socket.IO before `httpServer.close()` and `disconnectDB()`.

## 10. Testing, Docker, CI/CD & Benchmarks

- **Testing:** 506 automated tests across 74 files — Vitest (`88/88` covering security regression, mocked AI providers, logging, lifecycle, performance, monitoring, and RTL UI), legacy `node:test` (`411/413`, 1 local-quota failure, 1 skipped), and Playwright E2E (`5/5` fixture-based journeys). V8 coverage on Vitest suites: 34.54% combined / 44.76% backend / 7.07% frontend lines.
- **Docker & CI/CD:** Multi-stage non-root `Dockerfile` (`node:22-alpine`), `docker-compose.yml` (app + authenticated MongoDB + healthcheck), `.github/workflows/ci.yml` (strict `npm ci`, ESLint, Vitest, Vite build, Gitleaks secret scan), and `.github/workflows/deploy.yml` (release gate).
- **Benchmarks (`npm run bench`):** `autocannon` (`3s × 10` conns) + MongoDB `explain()` on isolated `mongodb-memory-server`: `GET /health` 6/11 ms (p50/p95), `GET /api/chat/conversations` 54/84 ms, `GET /api/chat/conversations/:id` 79/124 ms (0% errors). Explicitly local API latency only — excludes external LLM latency and is not a production SLA.
