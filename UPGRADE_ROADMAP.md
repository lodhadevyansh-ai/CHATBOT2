# CHATBOT2-MAIN – UPGRADE ROADMAP

> Derived from `AUDIT.md` (Phase 0). Every task cites the audit finding it resolves (`SEC-xx`, `DB-xx`, `AI-xx`, `F-xx`, `FE-xx`, …). **Status:** Phase 0 and Phase 1A–1D complete; Phase 1E.1–1E.3 complete and live-verified; Phase 1E.4 partially complete (`server/data/` untracked in `b732a5c` and local `JWT_SECRET` rotated to 64 hex chars; Git history purge via `git filter-repo`, legacy account password resets, and MongoDB access control remain pending approval/execution before any public push or external deployment); Phase 2 and later phases have not been started.
>
> **Guiding rules (from the project brief):** keep React + Vite, Node + Express, MongoDB and the existing providers (Gemini, OpenAI, Groq, OpenRouter, DALL-E/Pollinations); no PostgreSQL, Redis, LangChain or other frameworks without a demonstrated need; improve existing services rather than rebuild; migrate incrementally and non-destructively; preserve working functionality; prioritise security, reliability, maintainability.

**Legend.** Priority: **P0** blocker · **P1** essential · **P2** important · **P3** optional. Completion status: **✅** completed · **[ ]** not started (with `[Optional]` noted for optional enhancements).

---

## 0. Dependency-aware phase sequence

```mermaid
flowchart TD
  P0["Phase 0 – Baseline audit (DONE)"]
  P1A["1A Safety net: backups + tests + config + lint (DONE)"]
  P1B["1B Auth and authorization hardening (DONE)"]
  P1C["1C Socket.IO hardening (DONE)"]
  P1D["1D MongoDB models + repositories (DONE)"]
  P1E["1E JSON→Mongo migration + cut-over (1E.1–1E.3 DONE; 1E.4 index & JWT done, history purge pending approval)"]
  P2["Phase 2 – AI service refactor"]
  P3["Phase 3 – Memory + RAG"]
  P4["Phase 4 – Tool calling + agents"]
  P5["Phase 5 – Feature improvements"]
  P6["Phase 6 – Frontend / UX"]
  P7["Phase 7 – Testing, ops, CI/CD"]
  P8["Phase 8 – GitHub + résumé"]
  P0 --> P1A --> P1B --> P1C
  P1A --> P1D --> P1E
  P1B --> P1E
  P1E --> P2
  P1B --> P2
  P2 --> P3 --> P4
  P2 --> P5
  P1E --> P5
  P2 --> P6
  P1B --> P6
  P1E --> P7
  P2 --> P7
  P3 --> P7
  P4 --> P7
  P5 --> P7
  P6 --> P7
  P7 --> P8
```

**Hard ordering constraints**

| Must finish first | Before | Reason |
|---|---|---|
| 1A (safety-net tests, central config) | everything that changes code | Provides regression protection and one config/secret source |
| 1B (auth/authz) | 1E data migration, Phase 2, Phase 6 | New repositories and endpoints must be built on the correct identity model; `userId` must come from the JWT |
| 1D (models/repositories) | 1E, Phase 3 | Migration and memory/RAG need the target schema |
| SEC-07 purge of `server/data` from git | Phase 8 (publishing) and ideally before any push | Hashes/PII in history |
| 1E (single source of truth in Mongo) | Phase 2 usage tracking, Phase 5 analytics rewrite | Avoids building on the JSON store |
| Phase 2 (provider abstraction, usage, streaming) | Phases 3, 4, 6 (model picker, streaming UI) | RAG/agents/UI depend on a clean AI core |
| Phase 3 (memory/RAG) | Phase 4 (agents using retrieval) | Agents use retrieval as a tool |

**Suggested effort (student-realistic, indicative only):** P1 ≈ 2–3 weeks, P2 ≈ 1–2 weeks, P3 ≈ 2 weeks, P4 ≈ 1–2 weeks, P5 ≈ 1–2 weeks, P6 ≈ 1–2 weeks, P7 ≈ 1–2 weeks, P8 ≈ 3–5 days. These are estimates, not measurements.

---

## Phase 0 – Baseline Audit ✅ (completed by this audit)

| Item | Detail |
|---|---|
| Objective | Evidence-based baseline of features, architecture, security, data, APIs, dependencies, build/lint status |
| Deliverables | `AUDIT.md`, `UPGRADE_ROADMAP.md` |
| Result summary | Build passes · Lint fails (4 errors, 1 warning) · 0 tests · 29 security findings (3 Critical / 8 High / 10 Medium / 6 Low / 2 Info) · JSON files are the real primary store |
| Not verified (carry forward) | `npm audit`, live provider calls/model ids, Mongo-connected behaviour (SEC-11, DB-03), ReDoS (SEC-21), browser a11y/responsive checks |

---

## Phase 1 – Security and Database Engineering (**P0 – blocker for all later phases**)

### Objective
Make authentication, authorization, API surface, sockets and persistence safe and consistent; make MongoDB the real primary database; migrate JSON data incrementally without data loss.

### Existing files involved
`server/server.js`, `server/middleware/auth.js`, `server/routes/{auth,chat,analytics}.js`, `server/db.js`, `server/db/mongo.js`, `server/models/Memory.js`, `server/services/{memoryService,analyticsService}.js`, `src/App.jsx` (token handling), `src/socket.js`, `src/components/{AuthModal,AnalyticsDashboardModal,DeleteAccountModal}.jsx`, `.env.example`, `.gitignore`, `package.json`.

### New files likely required
`server/config/index.js` (validated env), `server/middleware/{requireAuth,optionalAuth,requireAdmin,rateLimit,validate,errorHandler}.js`, `server/socket/index.js`, `server/models/{User,Conversation,Message,Attachment,PasswordResetToken,RefreshToken,AnalyticsEvent}.js`, `server/repositories/*.js`, `server/scripts/migrate-json-to-mongo.js` (dry-run first, idempotent), `server/scripts/backup-json.js`, `server/utils/mailer.js` (or a dev "console mailer"), `tests/` skeleton.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 1A.1 ✅ | **Back up** `server/data/*.json` outside git; verified SHA-256 checksums (`docs/PHASE_1A_REPORT.md`) | DB-01 | P0 | – |
| 1A.2 ✅ | **Characterization tests** (`node:test`, 30 tests across 5 suites) for config, auth, conversations, memory extraction, and tool-router | TS-01 | P0 | 1A.1 |
| 1A.3 ✅ | Central validated **config** module (`server/config/index.js`): fail fast if `JWT_SECRET` missing/short in prod; removed 3 fallback secrets; updated `.env.example` and backend consumers | SEC-06, AU-04, DOC-02 | P0 | 1A.2 |
| 1A.4 ✅ | Fixed ESLint to 0 errors, 0 warnings after tests existed | TS-02 | P1 | 1A.2 |
| 1B.1 ✅ | Remove the reset-code leak; generate with `crypto.randomInt`, store **hash + expiry + attempts**, single use, generic response, e-mail delivery (`server/utils/mailer.js`) | SEC-01, F-09 | P0 | 1A.3 |
| 1B.2 ✅ | `requireAuth` / `optionalAuth` middleware that verifies JWT (pin `HS256`), loads user, sets `req.user`; **deleted `resolveUserId` body/query fallbacks**; guests get an ephemeral server-issued session id | SEC-02, SEC-11, AZ-01 | P0 | 1A.3 |
| 1B.3 ✅ | Protected `/memory*`, `/search`, `/translate`, `/generate-image`, `/code-assistant`, `/generate` (guest mode allowed only with strict per-IP quota, no persistence) | SEC-10 | P0 | 1B.2 |
| 1B.4 ✅ | Added `role` (`user`/`admin` via `ADMIN_EMAILS`) and `requireAdmin`; guarded analytics; frontend sends `Authorization` for analytics and exports via `fetch` blob | SEC-04 | P0 | 1B.2 |
| 1B.5 ✅ | Rate limiting (login, signup, forgot/reset stricter; AI endpoints per user/guest), request body limits (`1mb` default; `20mb` on upload routes), `securityHeaders`, CORS allow-list from config | SEC-08, 09, 12, 13 | P0 | 1A.3 |
| 1B.6 ✅ | Input validation schemas (`server/middleware/validate.js`) rejecting operator keys; generic auth error messages; centralized `errorHandler` that never echoes internals | SEC-15, API-01/02 | P1 | 1B.2 |
| 1B.7 ✅ | Token revocation via `tokenVersion`, `POST /api/auth/logout`, password-reset & account-deletion invalidation *(rotating HttpOnly `RefreshToken` cookies deferred to Phase 1D)* | SEC-14 | P1 | 1D (RefreshToken) |
| 1B.8 ✅ | Password policy (≥8 chars enforced backend & frontend) *(optional e-mail verification deferred)* | SEC-24 | P2 | 1B.1 |
| 1C.1 ✅ | Socket.IO `io.use` JWT middleware (`server/socket/index.js`); removed client-supplied identity branch in `user:authenticate`; server-derived per-user rooms `user:<id>`; sanitized presence (count only for guests, no `userId`/email) | SEC-05, 17 | P0 | 1B.2 |
| 1C.2 ✅ | **Removed global `io.emit('instant_message_received')` and global bot-typing/user-typing**; scoped all private events to the requesting user's room (`io.to(userRoom)`) | SEC-03 | P0 | 1C.1 |
| 1C.3 ✅ *(Optional)* | Event payload validation + per-socket throttling; removed unused `message:send_instant`; enforced `config.corsOrigins` allow-list on Socket.IO | SEC-17 | P2 | 1C.1 |
| 1D.1 ✅ | Defined/extended all 8 Mongoose models + indexes per `AUDIT.md §10.4` (`User`, `Conversation`, `Message`, `Attachment` with GridFS bytes, `Memory`, `AnalyticsEvent`, `PasswordResetToken`, `RefreshToken`) | DB-01, 05 | P0 | 1A.3 |
| 1D.2 ✅ | Added 8 user-scoped repositories (`server/repositories/`) + `E11000` `DuplicateKeyError` translation; unique indexes on lowercase `email`/`username`; enabled `mongoose.set('sanitizeFilter', true)` centrally | DB-05, SEC-11 | P0 | 1D.1 |
| 1D.3 ✅ | Explicit Mongo startup policy (`fail-fast` in prod, `degraded` in dev/test); removed `getMongoStatus().uri` and URI/credential logs; added `GET /api/ready` readiness endpoint | DB-06, SEC-22 | P1 | 1D.1 |
| 1E.1 ✅ | **Migration script** (`server/scripts/migrate-json-to-mongo.js`): `--dry-run`, `--execute` (SHA-256 backup-verified), hardened record-level `--verify` (`verified: true`, `diffs: []` on live local MongoDB); idempotent upsert of users, conversations, messages, GridFS attachments, newest-`updatedAt` memories, and analytics events while preserving MongoDB-only records | DB-01/03 | P0 | 1D.2 |
| 1E.2 ✅ | **Cut-over**: routes & services read/write MongoDB exclusively; `JSON_READ_FALLBACK` (default `false`) verified read-only at the HTTP layer; removed obsolete `server/db.js` and all JSON writes | DB-01/02/04 | P0 | 1E.1 |
| 1E.3 ✅ | **Account deletion cascade** (`server/services/accountDeletionService.js`): removes user, conversations, messages, attachments + GridFS blobs, memories, reset/refresh tokens, and user analytics (standalone fallback verified; replica-set transaction branch UNVERIFIED on standalone test `mongod`) | SEC-19, DB-07 | P1 | 1D.2 |
| 1E.4 [ ] *(Partial)* | `.gitignore` updated, `server/data/*.json` untracked in `b732a5c` (`git ls-files server/data` empty), and local `.env` `JWT_SECRET` rotated to 64 hex chars (0 startup warnings); **pending before public push / external deploy:** `git filter-repo` history purge of 4 historical commits (`6220e35`..`ca241c8`), password resets for 3 legacy accounts, and enabling MongoDB access control (`docs/PHASE_1E_REMEDIATION_REPORT.md`) | SEC-07, DEP-01 | P0 | 1E.2 |
| 1E.5 [ ] *(Optional)* | Scheduled `mongodump`/export script and restore doc | DB backup gap | P2 | 1E.2 |

### Priority
P0 (everything except 1B.7–1B.8, 1C.3, 1E.5 which are P1–P2).

### Dependencies
Phase 0 only; internal order as in the table (1A → 1B/1D → 1C/1E).

### Potential risks
- Breaking existing sessions (new secret/algorithm): communicate re-login; keep a short dual-verify window only if needed.
- Migration data loss: mitigated by backups, dry-run, idempotency, count/checksum comparison, and keeping JSON read-only until verified.
- Guest-mode changes alter UX: keep guest chat working in-memory with quotas.
- E-mail provider not available locally: ship a console/ethereal dev mailer.
- Attachment storage choice (GridFS vs filesystem) – pick the simplest that avoids base64 in documents.

### Testing requirements
Auth matrix (no/forged/expired/foreign token on every route); `userId` in body/query ignored; operator-injection body rejected; reset flow (code never in response, attempt limit, expiry, single use); rate-limit tests; socket tests (unauthenticated policy, spoof attempt rejected, no cross-user events); migration tests (idempotent, dry-run, round-trip counts); unique-index race test; deletion completeness test.

### Acceptance criteria
- No endpoint returns or accepts a client-asserted identity; every private route requires a valid JWT.
- `forgot-password` response contains no secret; codes are hashed, expire, are attempt-limited.
- A second browser/socket never receives another user's AI response or memories.
- Analytics endpoints reject non-admins.
- Starting the server without a valid `JWT_SECRET` fails with a clear error.
- All users/conversations/messages/memories/analytics are read from and written to MongoDB; `server/data/` is untracked and absent from history; migration reports zero diffs.
- `npm run lint` and the characterization + security test suites pass.

### Expected deliverables
Hardened auth/authz layer; socket module; Mongo models + repositories; migration + backup scripts; test suite; updated `.env.example`; short `SECURITY.md`/changelog entry; verified-clean git history.

---

## Phase 2 – Backend and AI Architecture (**P1**)

### Objective
Decompose `aiService.js` into maintainable modules while preserving all current providers and behaviour; add robust fallback, error handling, usage tracking and streaming.

### Existing files involved
`server/services/aiService.js`, `imageService.js`, `translationService.js`, `routes/chat.js`, `analyticsService.js`, `src/App.jsx` (request/response handling), `src/components/Header.jsx` (model list).

### New files likely required
`server/ai/providers/{gemini,openai,groq,openrouter}.js` (adapters), `server/ai/providerRegistry.js`, `server/ai/modelRouter.js`, `server/ai/contextBuilder.js`, `server/ai/promptTemplates.js`, `server/ai/errors.js`, `server/ai/searchService.js` (extracted web search), `server/config/models.json` (model ids), `server/routes/models.js`, `server/utils/fetchWithTimeout.js`.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 2.1 ✅ | Extended characterization tests with **mocked-HTTP provider contract tests** (`tests/providerContracts.test.js`, 23 tests covering success, 429, 401, timeout, malformed across Gemini, OpenAI, Groq, OpenRouter, and DALL-E 3 + Pollinations fallback; `docs/PHASE_2_1_PROVIDER_CONTRACT_TEST_REPORT.md`) | AI-01, TS-01 | P1 | Phase 1A |
| 2.2 ✅ | Extracted provider adapters (`server/ai/providers/{gemini,openai,groq,openrouter}.js` + `base.js`) and `server/ai/providerRegistry.js` with unified `generate({system, messages, images, tools, stream, signal})` → `{text, usage, provider, model}`; moved model IDs to `server/config/models.json`; fixed Gemini duplicate 4+4 retry loop & 401 short-circuit (`docs/PHASE_2_2_PROVIDER_ADAPTER_REPORT.md`) | AI-01, AI-08, PF-03 | P1 | 2.1 |
| 2.3 ✅ | Implemented centralized `server/ai/contextBuilder.js` (trusted system prompt, delimited `<untrusted_memory>`/`<untrusted_document>`/`<untrusted_search_results>` with breakout sanitization, token-budgeted history windowing); fixed `gemini.js` to use native `systemInstruction` (SDK + REST); scoped current-news rules strictly to search-grounded turns (`docs/PHASE_2_3_CONTEXT_BUILDER_REPORT.md`) | AI-02, SEC-16 | P1 | 2.2 |
| 2.4 ✅ | Implemented `server/ai/modelRouter.js` (explicit provider/model enforcement without silent switching, capability-aware `vision`/`search`/`longContext`/`maxContextTokens` routing from `models.json`, and in-memory `CLOSED`/`OPEN`/`HALF_OPEN` circuit breaker) and integrated into `aiService.js` (`docs/PHASE_2_4_MODEL_ROUTER_REPORT.md`) | AI-04, AI-03 | P1 | 2.2 |
| 2.5 ✅ | Implemented uniform error taxonomy (`server/ai/errors.js`: `auth`/`quota`/`unavailable`/`timeout`/`bad-request`), per-attempt `AbortSignal.timeout` (`server/utils/fetchWithTimeout.js`), bounded retries with capped exponential backoff in `modelRouter.js`, and `{provider, model, usage, fallbackFrom}` client metadata in `aiService.js` + `routes/chat.js` (`docs/PHASE_2_5_IMPLEMENTATION_REPORT.md`) | AI-03, AI-06 | P1 | 2.2 |
| 2.6 ✅ | Persisted actual provider, model, nullable token usage, latency, fallback metadata, and idempotent `generationId` into `AnalyticsEvent` & `Message.usage` via repositories; updated analytics aggregation (`providerUsage`, `tokenUsage`, `fallbackStats`, `avgLatencyMs`, failed-generation exclusion) and added user-scoped `GET /api/chat/usage` (`docs/PHASE_2_6_IMPLEMENTATION_REPORT.md`) | F-06, AI-06 | P1 | Phase 1E |
| 2.7 ✅ | Extracted `server/ai/searchService.js` (parallel RSS/DDG/Wikipedia via `Promise.allSettled()`, per-source `fetchWithTimeout` + `AbortSignal`, strict HTTP/HTTPS URL normalization & deduplication); delegated `aiService.js` while preserving Gemini native grounding (`docs/PHASE_2_7_IMPLEMENTATION_REPORT.md`) | PF-03 | P2 | 2.2 |
| 2.8 ✅ | Removed dead offline document engine (`getSmartOfflineDocumentResponse` in `fileParserService.js`) and stale `getSmartOfflineResponse` logs; extracted & clearly labelled local heuristic `offlineCodeAnalysis.js` (never recorded as external AI generation, explicit UI badge in `CodeAssistantModal.jsx`); ESLint 0 errors / 0 warnings (`docs/PHASE_2_8_IMPLEMENTATION_REPORT.md`) | AI-07 | P2 | 2.1 |
| 2.9 ✅ | **Streaming**: Implemented SSE (`POST /api/chat/generate/stream`) streaming for OpenAI, Groq, and Gemini adapters (SDK + REST SSE fallback); OpenRouter remains on non-streaming fallback; unified router streaming with no mid-stream duplicate retries; frontend Fetch+ReadableStream SSE client (`src/utils/streamChat.js`), real `AbortController` Stop button, and Regenerate support (`docs/PHASE_2_9_IMPLEMENTATION_REPORT.md`) | F-03, streaming gap | P1 | 2.2 + Phase 6 hooks |
| 2.10 ✅ | **Server-side atomic persistence on generate**: Implemented `server/services/chatPersistenceService.js` (MongoDB `session.withTransaction` primary path + standalone compensating rollback fallback + `{ generationId, role }` partial unique index idempotency); wired pre-generation ownership validation and atomic user+assistant persistence with usage metadata into `POST /api/chat/generate` and `POST /api/chat/generate/stream`; removed the redundant frontend second upload (`POST /api/chat/conversations/:id/messages`) in `src/App.jsx` and reconciled optimistic IDs (`docs/PHASE_2_10_IMPLEMENTATION_REPORT.md`) | API-04, PF-01 | P1 | Phase 1E |
| 2.11 ✅ *(Optional)* | Implemented `GET /api/models` (`server/routes/models.js`) driven by `server/config/models.json` + `providerRegistry`; added Groq models, accurate labels, verified capabilities, and provider/model mismatch validation (`PROVIDER_MODEL_MISMATCH`); replaced hardcoded frontend `MODEL_OPTIONS` in `Header.jsx` with dynamic catalog picker (`src/utils/modelsApi.js`, loading/error/empty states) (`docs/PHASE_2_11_IMPLEMENTATION_REPORT.md`) | FE-08 | P2 | 2.4 |
| 2.12 ✅ | **Translation**: Consolidated chat responses onto native LLM output language (`contextBuilder` trusted system instruction, removed post-hoc LLM re-translation); hardened `/api/chat/translate` with strict 16-language validation, process-local bounded concurrency (`maxConcurrent: 3`, `maxQueueSize: 10`), `AbortSignal`/timeout slot release, URL/code preservation, user-scoped bounded TTL cache, and non-destructive frontend translation panel (`docs/PHASE_2_12_IMPLEMENTATION_REPORT.md`) | AI-05, SEC-26 | P2 | 2.2 |

### Priority
P1 (2.7, 2.8, 2.11, 2.12 P2).

### Dependencies
Phase 1A (tests/config), 1B (auth), 1E (Mongo) for tasks 2.6 and 2.10.

### Potential risks
Behaviour drift in prompts/answers (mitigate with golden-output tests on mocks); provider SDK differences for streaming; model ids unverified (**Unable to verify** in audit) – validate against provider docs/keys before locking `models.json`; SSE through the Vite proxy.

### Testing requirements
Adapter contract tests per provider with HTTP mocks; router tests (capability skip, explicit choice, fallback order); context-builder tests (windowing, injection delimiting); abort/timeout tests; streaming integration test with a fake provider; analytics event shape tests.

### Acceptance criteria
- `aiService.js` replaced by modules each < ~300 lines; no duplicated prompt-assembly code.
- Every response reports the provider/model that actually answered and token usage when available.
- A forced 429/timeout on the primary provider falls back deterministically within a bounded total time.
- Image prompts never reach a provider without vision support.
- Streaming works end-to-end and "Stop" cancels upstream work.
- Lint passes; all previously passing behaviours still pass.

### Expected deliverables
`server/ai/*` modules, model config, usage persistence, streaming endpoint, updated tests, architecture diagram (see AUDIT §12.4).

---

## Phase 3 – AI Memory and RAG (**P1/P2**)

### Objective
Turn the heuristic key/value memory into a reliable memory system and add real document retrieval (chunking, embeddings, vector search, multi-document Q&A, citations) using the existing MongoDB and providers.

### Existing files involved
`server/services/memoryService.js`, `server/models/Memory.js`, `server/services/fileParserService.js`, `server/ai/contextBuilder.js` (Phase 2), `src/components/AIMemoryModal.jsx`, `src/App.jsx` (attachments, citations rendering).

### New files likely required
`server/models/{Document,DocumentChunk}.js`, `server/rag/{chunker,embedder,retriever,citations}.js`, `server/routes/documents.js`, `server/services/embeddingService.js`, `src/components/DocumentLibrary.jsx` (or panel), `src/components/CitationList.jsx`.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 3.1 ✅ | Built a **labelled memory evaluation test set** (`tests/fixtures/memory-evaluation.json`, 40 examples across positive/negative/ambiguous/context-dependent), reproducible evaluator (`tests/evaluateMemoryExtraction.js`, `npm run test:memory-eval`), pure test seam (`detectMemoriesFromPrompt`), unit tests (`tests/phase31MemoryEvaluation.test.js`), and measured baseline report (`Precision 34.62%`, `Recall 42.86%`, `F1 38.30%`, `docs/PHASE_3_1_MEMORY_EVALUATION_REPORT.md`) | F-04 | P1 | Phase 2.1 |
| 3.2 ✅ | **Memory extraction v2**: Implemented `server/ai/memoryExtractor.js` (cheap regex pre-filter, LLM-assisted structured JSON schema extraction via `modelRouter`, strict server-side validation, confidence routing `>=0.85` auto-persist / `0.50–0.85` pending confirmation, weak/third-party `name` & conflict overwrite protection); wired authenticated `/api/chat/memory/pending*` confirmation routes + minimal UI in `App.jsx` & `AIMemoryModal.jsx`; reduced baseline FPs from `17 → 0` (`Precision 34.62% → 100.00%`, `F1 38.30% → 55.17%` offline fallback; `docs/PHASE_3_2_IMPLEMENTATION_REPORT.md`) | F-04 | P1 | 3.1, Phase 2 |
| 3.3 ✅ | **Memory CRUD completeness**: Implemented secure `PATCH /api/chat/memory/:id` (strict editable-field allow-list, owner-scoped `404`, protected-field `400`), provenance (`source`: `manual`/`extracted`/`user_confirmed`/`migrated`, `confidence`, batched `lastUsedAt` on chat context use only), DB-level paginated `GET /api/chat/memory` (`page`/`limit` validated & capped at 50 + `{userId, updatedAt, _id}` index), inline edit & pagination UI in `AIMemoryModal.jsx`, and per-user isolation tests (`tests/phase33MemoryCrud.test.js`, `docs/PHASE_3_3_IMPLEMENTATION_REPORT.md`) | memory gaps | P1 | Phase 1E |
| 3.4 ✅ | **Memory embeddings & top-k retrieval**: Implemented `server/services/embeddingService.js` (OpenAI `text-embedding-3-small` / Gemini `text-embedding-004` via `fetchWithTimeout`, vector validation, cosine similarity), extended `Memory` (`select: false` `embedding`, `embeddingModel`, `embeddingProvider`, `embeddingUpdatedAt`, `embeddingTextHash`), integrated lifecycle embedding + stale invalidation on edit, replaced all-memory chat injection with `retrieveRelevantMemories` (per-user top-k + `minSimilarity` + bounded fallback + selected-only `lastUsedAt`), added cursor-based `server/scripts/backfillMemoryEmbeddings.js`, synthetic retrieval eval (`npm run test:memory-retrieval-eval`), and tests (`tests/phase34MemoryEmbeddings.test.js`, `docs/PHASE_3_4_IMPLEMENTATION_REPORT.md`) | audit §13 | P2 | 3.3 |
| 3.5 ✅ | **Document ingestion**: Implemented `Document` & `DocumentChunk` models + owner-scoped repositories (`DocumentRepo`, `DocumentChunkRepo`), magic-byte/size/format validation & page-preserving PDF/DOCX/TXT/MD extraction (`fileParserService.js`), zero-dependency deterministic page-aware chunker (`server/rag/chunker.js`), bounded-concurrency ingestion pipeline (`documentIngestionService.js`, reusing Phase 3.4 `embeddingService.js` + Attachment/GridFS preservation on failure), authenticated `/api/documents` routes, basic `DocumentLibrary.jsx` upload/status UI, and 16 automated tests (`tests/phase35DocumentIngestion.test.js`, `docs/PHASE_3_5_IMPLEMENTATION_REPORT.md`) | F-07, SEC-18 | P1 | 3.4, Phase 1D |
| 3.6 ✅ | **Vector search**: Implemented unified `server/rag/retriever.js` over MongoDB Atlas `$vectorSearch` (`server/rag/atlasRetriever.js` + `server/config/atlas-vector-index.documentChunks.json`) and bounded local cosine fallback (`server/rag/localRetriever.js` with `MAX_LOCAL_CANDIDATE_CHUNKS` cap, `meta.truncated` reporting, and Phase 3.4 `embeddingService` reuse); enforced per-user & owner-verified `documentIds` isolation, `auto`-mode Atlas → local latching, RAG config in `server/config/index.js` + `.env.example`, and 12 tests (`tests/phase36VectorSearch.test.js`, Recall@1=1.00 / Recall@3=1.00 on fixed-vector set, `docs/PHASE_3_6_IMPLEMENTATION_REPORT.md`) | – | P1 | 3.5 |
| 3.7 ✅ | **Retrieval in chat (RAG)**: Implemented `server/rag/chatRetrievalService.js` (conversation-scoped via persisted `Conversation.documentIds` + `PUT /api/chat/conversations/:id/documents` and global user-library scope, multi-document Q&A, deduplication, `RAG_MAX_CONTEXT_CHARS` / `RAG_MAX_DOCUMENTS` limits, graceful fallback); extended `contextBuilder.js` with prompt-injection-resistant `<retrieved_document_context>` delimiting; wired parallel pre-token retrieval into streaming & non-streaming `aiService.js` + `routes/chat.js`; added compact scope selector in `App.jsx` and 9 automated tests (`tests/phase37ChatRagRetrieval.test.js`, `docs/PHASE_3_7_IMPLEMENTATION_REPORT.md`) | F-07, SEC-16 | P1 | 3.6, Phase 2.3 |
| 3.8 ✅ | **Source citations**: Implemented per-request citation registry & backend validation (`server/rag/citations.js`), `DOCUMENT [n]` + `Chunk ID` labels & citation rules in `contextBuilder.js`, backward-compatible `Message.citations` atomic persistence (`Message.js`, `MessageRepo.js`, `chatPersistenceService.js`), streaming/non-streaming validated citation delivery (`aiService.js`, `routes/chat.js`, `streamChat.js`), compact accessible `CitationList.jsx` UI, and end-to-end multi-document tests (`tests/phase38Citations.test.js`, `docs/PHASE_3_8_IMPLEMENTATION_REPORT.md`) | – | P1 | 3.7 |
| 3.9 ✅ *(Optional)* | **Hybrid search, reranking, document lifecycle & quotas**: Implemented owner-scoped keyword search (`server/rag/keywordRetriever.js` + `DocumentChunk` text index), weighted RRF hybrid fusion in `retriever.js`, deterministic zero-dependency reranker (`server/rag/reranker.js`), safe zero-data-loss reprocessing (`reprocessDocumentById` + `POST /api/documents/:id/reprocess`), secure deletion (`deleteDocumentById` + `DELETE /api/documents/:id` cleaning chunks, conversation refs & unreferenced GridFS attachments), atomic fixed-UTC-day per-user quotas (`RagUsageQuota.js`, `documentQuotaService.js`, `GET /api/documents/quota`), `DocumentLibrary.jsx` lifecycle/quota UI, and tests (`tests/phase39HybridLifecycleQuotas.test.js`, `docs/PHASE_3_9_IMPLEMENTATION_REPORT.md`) | – | P3 | 3.7 |

### Priority
P1 (3.4, 3.6 conditional P2; 3.9 optional).

### Dependencies
Phase 1 (Mongo, authz), Phase 2 (context builder, provider adapters incl. embeddings).

### Potential risks
Embedding cost/rate limits; vector search availability on non-Atlas MongoDB (use local cosine fallback); chunking quality; prompt injection inside documents (delimit + never treat as instructions); PDF scans without text (OCR out of scope unless optional).

### Testing requirements
Chunker unit tests (boundaries/overlap); retriever tests with fixed vectors; citation mapping tests; isolation tests (user A cannot retrieve user B chunks); fixture PDFs/DOCX/TXT; injection fixtures; evaluation set with expected source chunks (report recall@k – **only publish measured numbers**).

### Acceptance criteria
- Uploading a PDF once allows follow-up questions in later turns without re-uploading.
- Answers cite the source document/page; citations resolve to stored chunks.
- Multi-document questions retrieve from several files.
- Memory retrieval is relevance-based; extraction test-set precision meets the agreed threshold.
- No cross-user retrieval in tests.

### Expected deliverables
Memory v2, document ingestion + retrieval pipeline, citation UI, evaluation script and measured results.

---

## Phase 4 – Agents and Deep Research (**P2/P3**)

### Objective
Replace keyword tool routing with structured tool calling, then add controlled agent orchestration and a bounded deep-research mode.

### Existing files involved
`server/services/toolsService.js`, `server/ai/*`, `server/ai/searchService.js`, `routes/chat.js`, `src/App.jsx`.

### New files likely required
`server/tools/{registry,calculator,weather,currency,wikipedia,github,webSearch,retrieve,…}.js` (each with JSON schema, timeout, permission scope), `server/agents/{orchestrator,researchAgent,codingAgent,documentAgent}.js`, `server/agents/limits.js`, `src/components/ToolCallTrace.jsx`.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 4.1 ✅ | **Centralized tool registry & real tools**: Implemented provider-independent `server/tools/registry.js` (`toOpenAITools`, `toGeminiToolDeclarations`), Ajv JSON Schema validator (`validateToolArgs.js`), guest/user permission scopes (`permissions.js`), `AbortController` timeout + secret-redacting executor (`executeTool.js`), and 7 real tools (`calculator.js` safe parser without `eval`/`Function`, `weather.js` Open-Meteo/OpenWeatherMap, `wikipedia.js`, read-only `github.js`, live `currency.js`, `webSearch.js` wrapping `searchService.js`, and `retrieve.js` wrapping Phase 3 RAG + citations); added optional `config.tools` env vars and 10 tests (`tests/phase41ToolRegistry.test.js`, `docs/PHASE_4_1_IMPLEMENTATION_REPORT.md`) | F-01, F-02, SEC-23/27 | P1 | Phase 2 |
| 4.2 ✅ | **Removed mock tools & registered genuine local utilities**: Removed all 7 mock tools (crypto, movie, book, stopwatch, regex tester, URL shortener, image search) and dead helpers from `server/services/toolsService.js` & `CAPABILITIES_HELP_TEXT` (resolving F-01 `"something"` false positive & F-02 static mock prices); implemented and registered 6 genuine local utility tools (`generate_uuid`, `generate_hash`, `base64_transform`, `format_json`, `convert_units`, `calculate_bmi`) in `server/tools/localUtilities.js` & `registry.js` with `utility:execute` scope and Ajv schemas; added 10 tests (`tests/phase42MockRemovalAndLocalTools.test.js`, `docs/PHASE_4_2_IMPLEMENTATION_REPORT.md`) | F-02 | P1 | 4.1 |
| 4.3 ✅ | **Structured function calling & keyword router removal**: Enabled `capabilities.tools: true` for Gemini, OpenAI, and Groq (`openrouter` remains `false` and omits tools without switching providers); added provider-neutral tool-call normalization & schema converters in `server/ai/providers/base.js`, native/OpenAI-compatible tool calling (non-streaming + streaming) in `openai.js`, `groq.js`, and `gemini.js`, and `runToolCallingLoop` (`server/ai/toolCallLoop.js`, `DEFAULT_MAX_TOOL_ROUNDS = 5`) backed exclusively by Phase 4.1 `toolRegistry.execute`; deleted `server/services/toolsService.js` (`executeToolIfMatched`); verified with `tests/phase43FunctionCalling.test.js` and updated regression suites (`npm test`: 265 passed / 0 failed, `docs/PHASE_4_3_IMPLEMENTATION_REPORT.md`) | F-01 | P1 | 4.1 |
| 4.4 ✅ | **Execution control, limits, cancellation & tool audit UI**: Added server-side validated limits & honest model cost estimation (`server/agents/limits.js`, `models.json` pricing), isolated per-request `ExecutionContext` & allow-list policy (`server/agents/executionContext.js`), ownership-verified active cancellation (`server/agents/activeExecutions.js`, `POST /api/chat/executions/:executionId/cancel`, Socket.IO `execution:cancel`), `ToolExecutionLog` model/repo (`GET /api/chat/executions/:executionId/audit`) & `Message.toolTrace` persistence, real-time `agent:progress` / SSE `progress` events, and compact `src/components/ToolCallTrace.jsx` UI; verified with `tests/phase44ExecutionControl.test.js` (`npm test`: 281 passed / 0 failed, `docs/PHASE_4_4_IMPLEMENTATION_REPORT.md`) | AI-06, safety | P1 | 4.3 |
| 4.5 ✅ *(Optional)* | **Specialised agents (Coding, Document, Research)**: Implemented declarative prompt + tool-set presets (`server/agents/profiles/{codingProfile,documentProfile,researchProfile,index}.js`) validated against the Phase 4.1 `toolRegistry` and running on the same `runToolCallingLoop` orchestrator with full Phase 4.4 execution controls; added `profileInstructions` in `contextBuilder.js`, `GET /api/chat/profiles`, server-side `agentProfile` validation & backward-compatible `Message.agentProfile` persistence, and compact profile selector/badges in `src/App.jsx` (`tests/phase45SpecializedAgents.test.js`, `npm test`: 292 passed / 0 failed, `docs/PHASE_4_5_IMPLEMENTATION_REPORT.md`) | – | P2 | 4.3 |
| 4.6 ✅ *(Optional)* | **Deep research**: Implemented bounded opt-in Deep Research under Research Assistant (`server/agents/deepResearch/{planner,searchRunner,safeFetcher,contentExtractor,sourceSummarizer,synthesizer,index}.js`): validated JSON planning, bounded multi-query search with URL dedupe, DNS-pinned SSRF-safe fetcher (IPv4/IPv6/metadata/redirect/loop/size/content-type guards), deterministic HTML extraction, untrusted-source summarization, Phase 3.8 web+document citation validation & persistence, per-user Socket.IO `research:*` progress + reconnect status endpoint (`GET /api/chat/executions/:id/status`), and frontend toggle + `ResearchProgress.jsx` UI (`tests/phase46DeepResearch.test.js`, `npm test`: 303 passed / 0 failed, `docs/PHASE_4_6_IMPLEMENTATION_REPORT.md`) | – | P3 | 4.4, Phase 3.8 |
| 4.7 ✅ *(Optional)* | **Human-in-the-loop confirmation (design hook only)**: Added explicit `sideEffectLevel` (`read_only`, `local`, `side_effecting`) & `requiresConfirmation` metadata in `server/tools/registry.js` (zero production side-effecting tools added), server-enforced `confirmationPolicy.js` with SHA-256 canonical argument binding, one-time nonce replay protection, expiration, and atomic `PENDING → APPROVED/DENIED/EXPIRED/CANCELLED` transitions, integrated into `executeTool.js` & `toolCallLoop.js`, authenticated owner-scoped `/api/chat/confirmations/*` endpoints & per-user `confirmation:*` Socket.IO events, and compact `src/components/ToolConfirmationCard.jsx` UI (`tests/phase47HitlConfirmation.test.js`, `npm test`: 309 passed / 0 failed, `docs/PHASE_4_7_IMPLEMENTATION_REPORT.md`) | – | P3 | 4.4 |

### Priority
P1 for 4.1–4.4; P2/P3 optional for the rest.

### Dependencies
Phase 2 (adapters with tool support), Phase 3 (retrieval tool, citations).

### Potential risks
Provider differences in tool-call formats; runaway loops/cost (mitigated by 4.4); SSRF/prompt injection from fetched pages; free providers (OpenRouter free models) may lack tool support → capability flags.

### Testing requirements
Tool schema/validation tests; golden tests that the former false-positive prompts no longer trigger tools; loop-limit tests; mocked multi-step agent traces; SSRF fetcher tests (private IP/DNS rebinding blocked); permission tests.

### Acceptance criteria
- "tell me something interesting" no longer returns a crypto price; every tool call is model-decided, schema-validated and logged.
- No tool returns fabricated data; failures return explicit errors.
- Agent runs terminate within configured step/time/cost limits and can be cancelled.

### Expected deliverables
Tool registry, agent orchestrator, execution limits, tool-trace UI, regression suite.

---

## Phase 5 – Existing Feature Improvements (**P2**)

### Objective
Raise the quality of existing capabilities without adding duplicate features.

### Existing files involved
`aiService`/`ai/*` (code assistant), `fileParserService.js`, `imageService.js`, `translationService.js`, `analyticsService.js`, `routes/analytics.js`, `CodeAssistantModal.jsx`, `AnalyticsDashboardModal.jsx`, `MultiLanguageModal.jsx`, `VoiceAssistantControls.jsx`, `PromptLibraryModal.jsx`, `GlobalSearchModal.jsx`.

### New files likely required
`server/models/Prompt.js` + `routes/prompts.js`, `server/services/imageHistory` (or `Attachment` reuse), `server/routes/analyticsAdmin.js`, `server/services/codeAnalysis.js` (optional static analysis).

### Tasks in implementation order

| Area | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| Coding assistant | ✅ Structured JSON outputs per mode + syntax-aware language detection (`server/services/codeAnalysis.js`); offline heuristic clearly labelled (`offlineCodeAnalysis.js`); ✅ *(Optional P3)* Docker-isolated sandboxed code execution (`codeSandboxService.js`, `/api/code-execution/*`, `CodeAssistantModal.jsx`; off by default, mock-tested, opt-in live Docker test gated by `RUN_REAL_DOCKER_TESTS=true`, never falls back to host execution) | audit §15 | P2 | Phase 2 |
| Document intelligence | ✅ Large-file/page/table limits, HTML/Markdown table extraction, safe `.doc` OLE2 rejection (422), per-document bounded AI summary (`documentSummaryService.js`, `POST /api/documents/:id/summary`), reuses Phase 3 ingestion; ✅ *(Optional P3)* Local Tesseract + `pdftoppm` OCR for scanned/mixed PDFs (`ocrService.js`, `Document.ocr`, `GET /api/documents/ocr-status`, `DocumentLibrary.jsx`; off by default, mock-tested, live binary execution environment-dependent) | F-07/08, SEC-18 | P2 | Phase 3 |
| Web search | ✅ Official key-based search API abstraction (`server/ai/searchProvider.js` — Brave/Tavily) with bounded TTL cache, canonical URL dedupe, `isOfficialApi` metadata, and transparent legacy fallback; citations integrated in Phase 4.6 | audit §16 | P2 | Phase 4.1 |
| Image capabilities | ✅ Generated image persistence (`Attachment` + GridFS + signature validation) & owner-scoped gallery API (`/api/images`), honest moderation hook (`runImageModerationHook`), accurate provider transparency, capability-aware image understanding | audit §17 | P2 | Phase 1D, 2.4 |
| Voice | ✅ Per-account voice preferences (`User.voicePreferences`, `GET/PATCH /api/auth/voice-preferences`), push-to-talk & duplicate-final-transcript fix (`src/utils/voiceState.js`); ✅ *(Optional P3)* Server-side STT/TTS (`speechService.js`, `/api/voice/*`, OpenAI Whisper + TTS with browser-native fallback & editable transcript preview in `VoiceAssistantControls.jsx`; off by default, mock-tested) | audit §17 | P3 | Phase 6 |
| Translation | ✅ Single-source language catalogue (`GET /api/languages`), user-scoped persistent `TranslationHistory` (`GET/DELETE /api/chat/translations`), bounded provider-isolated cache, official API env configuration (`DEEPL_API_KEY` / `GOOGLE_TRANSLATE_API_KEY`) | AI-05, MT-02 | P2 | Phase 2.12 |
| Analytics | ✅ Event-based MongoDB `AnalyticsEvent` aggregations (`server/services/analyticsAggregation.js`), `generationId` dedupe & guest/auth separation, accurate provider/model/token/estimated-cost stats, admin-only (`requireAdmin`), authenticated formula-safe CSV/JSON export, IANA timezone date ranges (`docs/PHASE_5_IMPLEMENTATION_REPORT.md`) | F-05/06, SEC-04 | P1 | Phase 1B, 1E, 2.6 |
| Prompt library | ✅ Server-side per-user `Prompt` model & CRUD/filter/pagination/import/export API (`/api/prompts`), safe idempotent one-time `localStorage` migration (`src/utils/promptMigration.js`) | FE-07, MT-01 | P2 | Phase 1E |
| Search | ✅ Indexed, paginated, type/date-filtered global search API (`GET /api/search`) over conversations, messages, documents, and extracted `DocumentChunk` text with strict `userId` isolation & zero attachment bytes (`tests/phase5Features.test.js`, `tests/phase5SandboxExecution.test.js`, `tests/phase5DocumentOCR.test.js`, `tests/phase5ServerVoice.test.js`; `npm test`: 335 passed / 0 failed / 1 opt-in skipped; `docs/PHASE_5_OPTIONAL_UPGRADES_REPORT.md`) | PF-02, F-08 | P2 | Phase 1E, 3.5 |

### Priority
Analytics P1; others P2/P3.

### Dependencies
Phases 1, 2 (and 3/4 where noted).

### Potential risks
Scope creep (keep to existing features); third-party API keys/costs; execution sandbox is high-risk – keep optional/off by default.

### Testing requirements
Per-feature API tests; analytics aggregation tests with fixtures; search relevance/pagination tests; image history ownership tests; localStorage→server prompt migration test.

### Acceptance criteria
- Analytics numbers match test fixtures; actual provider/usage visible; admin-only.
- Prompts/images/translations are per-account and persistent.
- Search is paginated and indexed; no attachment bytes in list responses.
- Code assistant never presents heuristic output as an AI analysis.

### Expected deliverables
Improved features listed above with tests and updated docs.

---

## Phase 6 – Frontend and UI/UX (**P2**)

### Objective
Make the React app maintainable, accessible and responsive and expose the new backend capabilities (streaming, model picker, citations) **without redesigning the visual identity**.

### Existing files involved
`src/App.jsx`, `src/App.css`, all `src/components/*`, `src/socket.js`, `src/constants/*`, `vite.config.js`.

### New files likely required
`src/api/client.js`, `src/hooks/{useAuth,useConversations,useMemories,useSpeech,useSocket,useChatStream}.js`, `src/components/chat/{ChatInput,ChatMessage,FormattedMessage,GeneratedImageCard,ImageLightbox}.jsx`, `src/components/ui/{Modal,Toast,ConfirmDialog,ErrorBoundary}.jsx`, `src/context/AuthContext.jsx`.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 6.1 [x] | ✅ Extract a centralized API client (`src/api/client.js`: `VITE_API_BASE_URL`, JWT auth, `ApiError` normalization, deduplicated HTTP 401 session-expiry handling, JSON/FormData/Blob/SSE streaming) and replace all 46 ad hoc backend `fetch` calls across `src/` (`tests/apiClient.test.js`, `docs/PHASE_6_1_IMPLEMENTATION_REPORT.md`, `npm test`: 349 passed / 0 failed) | audit §6 | P1 | Phase 1B |
| 6.2 [x] | ✅ Split `App.jsx` (2,640 → 273 lines): extracted `components/chat/*`, `components/layout/*`, `AuthContext` + `useAuth`, and 6 custom hooks (`useConversations`, `useMemories`, `useSpeech`, `useSocket`, `useChatStream`, `useAppPreferences`) with baseline + architecture/cycle tests (`tests/phase62FrontendBaseline.test.js`, `docs/PHASE_6_2_IMPLEMENTATION_REPORT.md`, 0 lint errors/warnings, clean Vite build) | FE-01 | P2 | 6.1, tests |
| 6.3 [x] | ✅ Replaced mini-markdown with a sanitised `react-markdown` renderer (`FormattedMessage.jsx`, `FormattedMessage.css`, `src/utils/markdownConfig.js`: GFM lists/tables/links/inline code, KaTeX inline & block LaTeX, `rehype-highlight` syntax highlighting, `rehype-sanitize` XSS protection, remote image blocking with trusted generated-image preservation; `tests/phase63MarkdownRenderer.test.js`, `docs/PHASE_6_3_IMPLEMENTATION_REPORT.md`, `npm test`: 372 passed / 0 failed, 0 lint errors, clean Vite build) | FE-02, SEC-16 | P2 | – |
| 6.4 [x] | ✅ Chat experience improvements: scroll-respecting incremental streaming, conversation-scoped `AbortController` Stop with reader cleanup, duplicate-guarded Regenerate & inline Edit-and-Resend backed by owner-scoped `POST /api/chat/conversations/:id/truncate`, raw-Markdown Copy with error handling, per-message `MessageMetadata` provider/usage badges surviving reload, and hardened web/document `CitationList` (`tests/phase64ChatExperience.test.js`, `docs/PHASE_6_4_IMPLEMENTATION_REPORT.md`, 0 lint errors, clean Vite build) | F-03 | P1 | Phase 2.9, 3.8 |
| 6.5 [x] | ✅ Dynamic model selection from `/api/models`: added `tools` capability, deduplication, circuit-breaker availability status & per-model `availabilityReason` in `server/routes/models.js`; persisted validated `selectedModel` in `localStorage` with unavailable-fallback notice (`useAppPreferences.js`, `modelsApi.js`); added verified capability hints, context-window labels, accessible tooltips, and manual Refresh/Retry in `Header.jsx` (`tests/phase65ModelSelection.test.js`, `docs/PHASE_6_5_IMPLEMENTATION_REPORT.md`, `npm test`: 387 passed / 0 failed, 0 lint errors, clean Vite build) | FE-08 | P2 | Phase 2.11 |
| 6.6 [x] | ✅ Accessibility foundation: shared WAI-ARIA `Modal` (`src/components/ui/Modal.jsx` + `src/utils/focusManagement.js`: `role="dialog"`, `aria-modal`, `aria-labelledby`/`aria-describedby`, `Tab`/`Shift+Tab` focus trap, `Escape` close, opener focus restoration, nested modal stack) migrated across all 12 modals; transition-based `aria-live="polite"` announcements for typing & streaming (`src/utils/liveAnnouncements.js`, `ChatMessages.jsx`); `:focus-visible` rings, `.sr-only`, reduced-motion support, keyboard navigation fixes; `eslint-plugin-jsx-a11y` enabled (all 40 violations fixed, 0 errors/warnings) + `axe-core` tests (`tests/phase66Accessibility.test.js`, `docs/PHASE_6_6_IMPLEMENTATION_REPORT.md`, clean Vite build) | FE-03 | P2 | 6.2 |
| 6.7 [x] | ✅ Responsive pass: accessible mobile sidebar drawer (`src/utils/responsiveLayout.js`, `Sidebar.jsx`, `Sidebar.css`, `Header.jsx` `aria-expanded`/`aria-controls`, backdrop, Escape, scroll lock, auto-close on mobile select); consolidated `src/styles/responsive.css` (overflow-x guards, all-12-modal viewport containment, >=44px mobile/touch targets, dropdown clamping); responsive `@media` breakpoints across every component CSS file (`tests/phase67Responsive.test.js`, `docs/PHASE_6_7_IMPLEMENTATION_REPORT.md`, 0 lint errors, clean Vite build; live Chrome check blocked by inactive DevToolsActivePort) | FE-05 | P2 | 6.2 |
| 6.8 [x] | ✅ User feedback system: centralized `ToastProvider`/`useToast` (`Toast.jsx`, `ToastContainer.jsx`, `uiFeedback.js` deduplication & `normalizeUiError`), accessible async `ConfirmDialog` replacing all 11 native `alert()`/`confirm()` calls across `src/`, section-level `ErrorBoundary` in `App.jsx`, standardized `LoadingState`/`EmptyState`/`ErrorState` (`StateDisplay.jsx`), and honest storage messaging (`Database Unavailable`, post-API delete confirmation; `tests/phase68UserFeedback.test.js`, `docs/PHASE_6_8_IMPLEMENTATION_REPORT.md`, 0 lint errors, clean Vite build) | FE-04/06 | P2 | 6.2 |
| 6.9 [x] | ✅ Analytics UI (strict `isAdminUser` gate in `Header.jsx`/`AppModals.jsx`/`AnalyticsDashboardModal.jsx`, real `data.accurate` provider/model/daily charts, date/custom/IANA-timezone/provider filters, `AbortController` cancellation, authenticated CSV/JSON export with duplicate guard) + upgraded Phase 3 `DocumentLibrary.jsx` and `AIMemoryModal.jsx` with search/filter, `ConfirmDialog` delete flows, Toasts, and honest status states (`src/utils/analyticsView.js`, `tests/phase69AdminDocsMemoryUI.test.js`, `docs/PHASE_6_9_IMPLEMENTATION_REPORT.md`, 0 lint errors, clean Vite build) | audit §18 | P2 | Phase 5 |
| 6.10 [x] *(Optional)* | ✅ Frontend performance: code-split all 12 modals with `React.lazy`/`Suspense`/`ErrorBoundary` in `AppModals.jsx` (initial JS −91.93 kB, initial CSS −61.07 kB / −39.1%, 12 lazy JS + 11 lazy CSS chunks), memoized `ChatMessage` with `React.memo`, and implemented zero-dependency variable-height chat virtualization (`src/utils/chatVirtualization.js`, `ChatMessages.jsx` `ResizeObserver` + streaming-safe windowing for >60 messages; `tests/phase610Performance.test.js`, `docs/PHASE_6_10_IMPLEMENTATION_REPORT.md`, 49/49 Phase 6 tests passed, 0 lint errors, clean Vite build) | PF | P3 | 6.2 |

### Priority
P1 (6.1, 6.4); P2 for the rest; 6.10 optional.

### Dependencies
Phases 1B (auth), 2 (streaming, models), 3 (citations).

### Potential risks
Regression from refactors (mitigate with tests first); visual drift; markdown/image sanitisation gaps; accessibility fixes touching many CSS files.

### Testing requirements
React Testing Library for hooks/components; Playwright smoke (login, chat, stop, upload, memory, language); axe accessibility checks; manual responsive checks at 360/768/1280 px.

### Acceptance criteria
- `App.jsx` ≤ ~300 lines; no component > ~400 lines.
- Streaming responses render incrementally; Stop aborts the request.
- All modals pass automated a11y checks; keyboard-only flow works.
- Layout usable at 360 px width.
- No native `alert/confirm` remain.

### Expected deliverables
Refactored frontend structure, accessible modal system, streaming chat UI, model picker, citations UI, responsive CSS, UI test suite.

---

## Phase 7 – Testing and Production Readiness (**P1**)

### Objective
Establish automated quality gates, observability and reproducible deployment.

### Existing files involved
`package.json`, `eslint.config.js`, `vite.config.js`, `dev.js`, `server/server.js`, `.gitignore`, `.env.example`.

### New files likely required
`vitest.config.js`, `tests/{unit,integration,e2e}/…`, `server/utils/logger.js` (pino), `server/middleware/requestId.js`, `server/routes/health.js` (liveness/readiness), `Dockerfile`, `docker-compose.yml` (app + MongoDB), `.dockerignore`, `.github/workflows/ci.yml`, `.nvmrc` / `engines`, `docs/DEPLOYMENT.md`.

### Tasks in implementation order

| # | Task | Fixes | Priority | Depends on |
|---|---|---|---|---|
| 7.1 [x] | ✅ Consolidated test tooling: Vitest 5 (`vitest.config.js` + `@vitest/coverage-v8`), Supertest (`tests/helpers/supertestApp.js`), `mongodb-memory-server` (`tests/helpers/mongoMemory.js`), React Testing Library (`tests/vitest/renderWithProviders.jsx`, `uiComponents.test.jsx`), Playwright (`playwright.config.js`, `tests/e2e/smoke.spec.js`), unified `npm test`/`test:ci`/`test:coverage`/`test:e2e` preserving all Phase 1–6 `node:test` suites (`docs/PHASE_7_1_IMPLEMENTATION_REPORT.md`, 7/7 Vitest, 1/1 Playwright E2E, 0 lint errors, clean Vite build) | TS-01 | P1 | Phase 1A |
| 7.2 [x] | ✅ Security regression suite (`tests/vitest/security/{authentication,authorization,injection,rateLimiting,socketIsolation,uploads}.test.js`, `npm run test:security`, integrated into `npm test`/`test:ci`): 31 Vitest+Supertest+MongoMemoryServer+Socket.IO regression tests covering auth matrix, RBAC/isolation, NoSQL/XSS/validation, rate limits, socket rooms, and upload hardening; fixed `MIME_TYPE_MISMATCH` in `fileParserService.js` and `sanitizeFilter` `$text` crash in `ConversationRepo.js` (`docs/PHASE_7_2_IMPLEMENTATION_REPORT.md`, 31/31 security, 38/38 Vitest, 0 lint errors, clean Vite build) | SEC-* | P1 | Phase 1 |
| 7.3 [x] | ✅ AI provider HTTP mocks (`tests/mocks/providers/mockHttpProvider.js`), 7 Vitest contract & workflow suites (`tests/vitest/ai/{providerContracts,providerFallback,chatIntegration,streamingChat,ragWorkflow,toolCalling,agentsAndDeepResearch}.test.js`, `npm run test:ai`, `npm run test:contracts`), and 4 Playwright fixture-based E2E journeys (`tests/e2e/ai-journeys.spec.js`); fixed production `embedResult.vector` mismatch in `documentIngestionService.js` and `retriever.js` (`docs/PHASE_7_3_IMPLEMENTATION_REPORT.md`, 65/65 Vitest, 5/5 Playwright E2E, 0 lint errors, clean Vite build) | AI testing | P1 | Phases 2–4 |
| 7.4 [x] | ✅ Structured logging with Pino (`server/utils/logger.js` with `AsyncLocalStorage` context, redaction paths, inline secret scrubbing & safe error serializer), validated `X-Request-ID` tracing (`server/middleware/requestId.js`), centralized HTTP request logging (`server/middleware/httpLogger.js`), errorHandler/modelRouter/Socket.IO structured events, and removal of all 11 raw prompt `console.log` statements in `aiService.js` (`tests/vitest/logging/structuredLogging.test.js`, `docs/PHASE_7_4_IMPLEMENTATION_REPORT.md`, 72/72 Vitest, 0 lint errors, clean Vite build) | SEC-20, MT-03 | P1 | Phase 1B |
| 7.5 [x] | ✅ Liveness & readiness router (`server/routes/health.js` serving `/health`, `/api/health`, `/ready`, `/api/ready`), startup self-checks (`server/utils/startupChecks.js`), centralized idempotent graceful shutdown & process-error manager (`server/utils/shutdownManager.js` handling `SIGTERM`, `SIGINT`, `unhandledRejection`, `uncaughtException`, HTTP/Socket.IO/AI-execution/MongoDB ordered cleanup), and Pino MongoDB lifecycle events (`tests/vitest/lifecycle/healthAndShutdown.test.js`, `docs/PHASE_7_5_IMPLEMENTATION_REPORT.md`, 81/81 Vitest, 0 lint errors, clean Vite build) | DEP-04 | P1 | Phase 1D |
| 7.6 [x] | ✅ Performance pass & real benchmarks (`benchmarks/run-benchmarks.js` with `autocannon` + MongoDB `explain('executionStats')`, `benchmarks/README.md`, `npm run bench`): added compound indexes on `Conversation`/`Message`/`Document` (eliminating in-memory `SORT`, −50% to −66.7% `docsExamined`), eliminated full-user attachment scan on `GET /api/chat/conversations/:id` (+71.4% RPS, −41.4% mean latency), added deterministic cursor pagination on `GET /api/chat/conversations`, and split Vite vendor chunks (entry JS 1,043.22 → 179.09 kB, −82.8%, 0 >500 kB warnings) (`tests/vitest/performance/indexesAndPagination.test.js`, `docs/PHASE_7_6_PERFORMANCE_REPORT.md`, 84/84 Vitest, 0 lint errors, clean Vite build) | audit §23 | P2 | Phases 1–6 |
| 7.7 [x] | ✅ Prometheus-compatible metrics (`server/utils/metrics.js`, `server/routes/metrics.js` protected by admin JWT or optional `METRICS_AUTH_TOKEN`, bounded route normalization) & optional scrubbed error reporting (`server/utils/errorReporter.js`, `src/utils/errorReporting.js`, wired into `errorHandler.js`, `modelRouter.js`, `ErrorBoundary.jsx`) (`tests/vitest/monitoring/metricsAndErrorReporting.test.js`, `docs/PHASE_7_7_IMPLEMENTATION_REPORT.md`) | – | P2 | 7.4 |
| 7.8 [x] | ✅ Multi-stage non-root `Dockerfile` (`node:22-alpine`, `USER node`, `/health` check, exec-form `SIGTERM` shutdown), `.dockerignore`, `.nvmrc` (`22`), and `docker-compose.yml` (authenticated internal `mongo:8` + `mongo_data` volume + `/ready` check); validated via `docker compose config --quiet` (live `docker build` blocked by stopped local Docker Desktop daemon) (`docs/PHASE_7_8_DOCKER_REPORT.md`) | DEP-04 | P1 | Phase 1A.3 |
| 7.9 [x] | ✅ GitHub Actions CI/CD (`.github/workflows/ci.yml` with `contents: read`, `npm ci`, lint, coverage, Vite build, `npm audit`, Playwright E2E, Docker Buildx validation; `.github/workflows/deploy.yml` tag/manual release gate); removed unused `supersimpledev` and added `engines.node >= 20.0.0` (`docs/PHASE_7_9_CI_CD_REPORT.md`) | DEP-02/03 | P1 | 7.1 |
| 7.10 [x] *(Optional)* | ✅ Production deployment guide (`docs/PRODUCTION_DEPLOYMENT_GUIDE.md`), Phase 7.10 report, and Phases 7.7–7.10 master report (`docs/PHASE_7_7_TO_7_10_MASTER_IMPLEMENTATION_REPORT.md`) with transparent pre-production security blockers (Phase 1E.4 history purge, MongoDB auth, `npm audit fix`, backups) | – | P3 | 7.8–7.9 |

### Priority
P1 (7.6/7.7 P2, 7.10 optional).

### Dependencies
Parallelisable with earlier phases (tests should grow throughout), but completes after Phases 1–6.

### Potential risks
Flaky E2E tests; CI time; Atlas vs local Mongo feature differences (vector search); secrets handling in CI.

### Testing requirements
This phase *is* testing; target: all critical cases in `AUDIT.md §22` implemented; coverage thresholds agreed (set from measured baseline, not arbitrary).

### Acceptance criteria
- `npm run lint && npm test && npm run build` green locally and in CI.
- `docker compose up` yields a working app with MongoDB and no manual steps beyond `.env`.
- Logs contain no prompts/secrets; health/readiness endpoints reflect Mongo state.
- Documented, measured latency/throughput baselines.

### Expected deliverables
Test suite + CI pipeline, Dockerfiles, logging/monitoring, deployment docs, measured performance report.

---

## Phase 8 – GitHub and Resume Preparation (**P2**)

### Objective
Present the project accurately and professionally using **verified** claims only.

### Existing files involved
`README.md` (currently Vite boilerplate), `.env.example`, `package.json`, `AUDIT.md`, `UPGRADE_ROADMAP.md`.

### New files likely required
`README.md` (rewrite), `docs/architecture.md` (Mermaid diagrams from AUDIT), `docs/api.md` (OpenAPI optional), `docs/screenshots/*`, `LICENSE`, `CONTRIBUTING.md` (optional), `SECURITY.md`, `docs/RESUME.md` (internal notes, not committed if personal).

### Tasks in implementation order

| # | Task | Priority | Depends on |
|---|---|---|---|
| 8.1 [x] | ✅ Repository hygiene complete: `server/data/` purged from all 70 Git commits via `git-filter-repo` (mirror backup verified, force-pushed `main` to `origin` after approval, `git log --all -- server/data/` = 0), 0 active secrets in tracked files, Gitleaks CI secret-scan job added (`.github/workflows/ci.yml`, `.gitleaks.toml`), `.env.example` & `.gitignore` hardened, root MIT `LICENSE` added (`docs/PHASE_8_1_REPOSITORY_HYGIENE_REPORT.md`) | P0 | Phase 1E.4 |
| 8.2 [x] | ✅ Professional `README.md` rewrite complete: replaced default Vite boilerplate with verified project overview, feature list, tech stack, 2 Mermaid architecture diagrams, directory structure, Docker + local setup, env var reference, scripts, testing/CI, security notes, roadmap/limitations, and MIT `LICENSE` link; all 6 file links, 14 ToC anchors, and Mermaid fences validated (`docs/PHASE_8_2_README_IMPLEMENTATION_REPORT.md`) | P1 | Phase 7 |
| 8.3 [x] | ✅ Architecture & data-model diagrams complete: created `docs/architecture.md` (7 verified GitHub-native Mermaid diagrams: system overview, chat lifecycle, RAG pipeline, 14-model + GridFS MongoDB ER diagram, auth/RBAC flow, Socket.IO flow, and API/service boundaries), updated all 6 `AUDIT.md` Mermaid diagrams to post-Phase-7 state, linked `docs/architecture.md` from `README.md`, and validated all links/fences (`docs/PHASE_8_3_ARCHITECTURE_DIAGRAMS_REPORT.md`) | P1 | Phases 1–5 |
| 8.4 [x] | ✅ Screenshots & GIF demo complete: captured 6 dark-mode desktop/mobile PNG screenshots + 3 lightweight animated GIFs (<625 KB each) in `docs/screenshots/` via Playwright + ephemeral MongoDB, created `docs/screenshots/README.md` & `docs/DEMO_GUIDE.md`, added `## Product Screenshots & Demo` to `README.md`, verified 29/29 links, `npm run lint` & `npm run build` pass (`docs/PHASE_8_4_SCREENSHOTS_DEMO_REPORT.md`; optional hosted demo prerequisites documented, not publicly deployed) | P1 | Phase 6 |
| 8.5 [x] | ✅ Verified project metrics complete: executed Vitest+V8 coverage (`88/88`, 34.54% combined / 44.76% backend / 7.07% frontend lines), legacy `node:test` (`411/413`, 1 failed, 1 skipped), Playwright E2E (`5/5`), `autocannon`+`explain()` benchmarks (p50/p95 5–79 ms / 8–124 ms, 0 errors), Phase 3 synthetic-vector memory retrieval Recall@1/3/5 (`100%/95.83%/95.83%`), Vite bundle (`2,347.95 KiB` raw / `1,253.80 KiB` gz), 4 LLM providers & 13 registered tools; documented in `docs/PROJECT_METRICS.md`, `docs/project-metrics.json`, `README.md`, and `docs/PHASE_8_5_METRICS_IMPLEMENTATION_REPORT.md` (Document RAG Recall@K & live LLM latency explicitly marked NOT MEASURED) | P1 | Phases 3, 7 |
| 8.6 [x] | ✅ Résumé bullets, project descriptions & interview prep complete: created `docs/RESUME.md` (3 tailored versions: Full-Stack AI, AI/ML, Backend; 3 short descriptions; verified tech stack; 4 technical achievement highlights) and `docs/PROJECT_INTERVIEW_PREPARATION.md` (10 source-verified interview topics with trade-offs & limitations), linked from `README.md`, all claims grounded strictly in Phase 8.5 verified metrics (`docs/PHASE_8_6_RESUME_IMPLEMENTATION_REPORT.md`) | P1 | 8.5 |
| 8.7 [ ] *(Optional)* | Short blog/LinkedIn write-up; GitHub topics, pinned repo | P3 | 8.2 |

**Résumé description template (fill only with measured facts):**
> *Full-stack AI chatbot (React, Node/Express, MongoDB, Socket.IO).* Designed a provider-agnostic AI layer (Gemini, OpenAI, Groq, OpenRouter) with capability-aware routing, fallback and streaming; implemented JWT auth with refresh rotation, rate limiting and per-user data isolation; built a RAG pipeline (chunking, embeddings, vector search, cited answers) with measured recall@k of **[X]**; migrated JSON storage to MongoDB with an idempotent, tested migration; added **[N]** automated tests, Docker and GitHub Actions CI. Measured median chat latency **[Y ms]**.

### Priority
P1 (8.1 P0 before publishing).

### Dependencies
Phase 7 (metrics, Docker, CI), Phase 6 (screenshots), Phase 1E.4 (history purge).

### Potential risks
Overstating capabilities (e.g. calling heuristic memory "semantic" or prompt-stuffing "RAG" before they exist); publishing without purging history; leaking API keys in screenshots.

### Testing requirements
Fresh-clone test: following README on a clean machine yields a running app; link checker for docs; secret scanner (e.g. gitleaks) in CI.

### Acceptance criteria
- A new developer can run the app from the README in minutes.
- Every number in README/résumé is reproducible with a documented command.
- Secret scan and history check pass.

### Expected deliverables
Final README, diagrams, screenshots/demo, resume text with verified metrics, security/licence files.

---

## Essential vs optional summary

| Essential (do these) | Optional (only if time permits) |
|---|---|
| 1A–1E (all P0 items), 2.1–2.6, 2.9–2.10, 3.1–3.8, 4.1–4.4, Analytics rewrite, 6.1–6.9, 7.1–7.9, 8.1–8.6 | 1B.8, 1C.3, 1E.5, 2.11, 3.9, 4.5–4.7, code execution sandbox, OCR, server STT/TTS, 6.10, 7.10, 8.7 |

## Cross-reference: audit finding → roadmap task

| Audit finding | Roadmap task(s) |
|---|---|
| SEC-01 | 1B.1 |
| SEC-02, SEC-11 | 1B.2, 1B.3, 1D.2 |
| SEC-03 | 1C.2 |
| SEC-04 | 1B.4, Phase 5 analytics |
| SEC-05, SEC-17 | 1C.1, 1C.3 |
| SEC-06 | 1A.3 |
| SEC-07 | 1E.4 |
| SEC-08, 09, 10, 12, 13 | 1B.3, 1B.5 |
| SEC-14, 15 | 1B.6, 1B.7 |
| SEC-16, 18 | 2.3, 3.5, 3.7, 6.3 |
| SEC-19 | 1E.3 |
| SEC-20, 21 | 7.4, input caps in 1B.6 |
| SEC-22…27 | 1D.3, 4.1, 1B.8, 2.12, 7.4 |
| DB-01…08 | 1D, 1E |
| AI-01…09 | Phase 2 |
| F-01, F-02 | 4.1–4.3 |
| F-03 | 2.9, 6.4 |
| F-04, F-07, F-08 | Phase 3, Phase 5 |
| F-05, F-06 | Phase 5 analytics |
| FE-01…08 | Phase 6 |
| TS-01, TS-02 | 1A.2, 1A.4, Phase 7 |
| DEP-01…05, DOC-01/02 | 1E.4, 7.8, 7.9, 8.2 |

*End of roadmap. Phase 1A–1E.3 are complete (1E.4 history purge & secret rotation pending manual approval); Phase 2 has not been started.*

