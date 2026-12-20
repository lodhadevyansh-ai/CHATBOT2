# Phase 7.3 Implementation Report — AI Provider Mocks & Fixture-Based E2E Testing

**Date:** 2026-12-20  
**Roadmap Item:** Phase 7.3 — AI provider mocks (HTTP-level) and fixture-based E2E for chat/RAG/tools; deterministic, no paid calls (`AI testing`, Priority: P1)

---

## 1. Executive Summary

Implemented a centralized, zero-network **HTTP-level Mock AI Provider Harness** (`tests/mocks/providers/mockHttpProvider.js`), 7 modular Vitest AI contract & workflow integration suites (`tests/vitest/ai/*.test.js`), and 4 fixture-based Playwright E2E user journeys (`tests/e2e/ai-journeys.spec.js`). Every test runs deterministically with zero paid API calls, zero real credentials, and fails fast (`UNMOCKED_EXTERNAL_HTTP`) if any unmocked external host is ever contacted.

Running real `embeddingService` HTTP contracts against the RAG ingestion and retrieval pipeline uncovered and verified fixes for **two genuine production bugs** where `documentIngestionService.js` and `retriever.js` read `embedResult.embedding` while `embeddingService` returned `{ vector }`.

---

## 2. Architecture & Coverage Summary

### Centralized HTTP-Level Mock Provider Harness
- **`tests/mocks/providers/mockHttpProvider.js`**
  - Intercepts `globalThis.fetch` and injects `fetch: mockFetch` into OpenAI/Groq SDK clients (`maxRetries: 0`) so 100% of real provider adapter request construction, headers, auth, response parsing, SSE streaming, tool-call normalization, usage extraction, and error redaction execute unmodified.
  - Strictly rejects any unmocked external HTTP request with `UNMOCKED_EXTERNAL_HTTP`.
  - Provides deterministic response builders (`providerResponses`) for OpenAI, Groq, OpenRouter, Gemini (text, grounding citations, SSE streams, single & multi tool calls), OpenAI/Gemini embeddings, HTTP errors (401/429/500/502/503 + `Retry-After`), empty responses, malformed JSON, network errors, and timeouts/aborts.
  - Provides `bindToGlobalRegistry(vi, keyOptions)` to cleanly wire HTTP-mocked real provider adapters into Express Supertest tests and restore state in `afterEach`.

### Vitest AI Contract & Integration Suites (`tests/vitest/ai/`)

| Suite File | Coverage | Tests |
|---|---|---:|
| `tests/vitest/ai/providerContracts.test.js` | HTTP contract verification for **OpenAI**, **Groq**, **OpenRouter**, and **Gemini** adapters (URLs, methods, auth/Referer/X-Title headers, systemInstruction & message formatting, usage normalization, SSE streaming & malformed SSE chunk resilience, single/multi tool-call normalization, 401/429/500/empty/abort error normalization & secret redaction, fail-fast unmocked URL guard). | 6 |
| `tests/vitest/ai/providerFallback.test.js` | Real `createModelRouter` + `createCircuitBreaker`: primary healthy (`fallbackFrom: null`), primary 429/500/503/network/401 fallback (verifying 401 skips retry), all-providers-failed key redaction, vision capability-aware routing skipping `groq`, caller abort, and circuit breaker opening/bypassing after consecutive failures. | 5 |
| `tests/vitest/ai/chatIntegration.test.js` | Full-stack Supertest + `mongodb-memory-server` `POST /api/chat/generate`: new conversation creation, atomic user+assistant persistence with provider/model/usage metadata, `idempotencyKey` deduplication, conversation history forwarding, empty prompt 400 rejection, 401/429/500/malformed failure handling without credential leaks or history corruption, and unconfigured-provider resilience. | 4 |
| `tests/vitest/ai/streamingChat.test.js` | Real SSE `POST /api/chat/generate/stream`: ordered `token` delta frames matching final `done.response`, single atomic user+assistant message pair persistence, mid-stream upstream failure handling without key leakage, and pre-stream 400 validation. | 3 |
| `tests/vitest/ai/ragWorkflow.test.js` | End-to-end RAG pipeline using real `createEmbeddingService` (mocked `/v1/embeddings`), `ingestUploadedDocument`, `createDocumentRetriever` (local cosine), `retrieveChatDocumentContext`, `buildContext`, and `validateCitations`: ingestion, retrieval, user isolation (`User A` vs `User B`), citation mapping (`reference: 1`, `architecture-spec.txt`), no fabricated citations on empty retrieval, and failed-embedding rollback (0 orphaned chunks, original `Attachment` preserved). | 2 |
| `tests/vitest/ai/toolCalling.test.js` | Real `runToolCallingLoop` + `createToolRegistry` + `createConfirmationManager`: `calculate` tool execution and result feedback to LLM, unregistered/disallowed tool rejection via `requestedAllowList`, `maxToolCalls` budget enforcement, and Phase 4.7 non-blocking HITL confirmation lifecycle (unapproved blocked -> `confirmation:requested` -> `deny` keeps handler uncalled -> cross-user approve 403 -> owner `approve` + `verifyAndConsumeApproval` executes once -> replay rejected). | 4 |
| `tests/vitest/ai/agentsAndDeepResearch.test.js` | `GET /api/chat/profiles` & `agentProfileRegistry` (`general`, `coding`, `document`, `research`), plus bounded `runDeepResearch` end-to-end with mocked search/fetch/LLM: planning, partial source fetch failure tolerance, validated citations, progress events, and `AbortController` cancellation. | 3 |
| **Total AI Suites** | **7 suites** | **27** |

### Playwright Fixture-Based E2E Journeys (`tests/e2e/ai-journeys.spec.js`)
- **Journey A:** Authenticated conversation, deterministic mocked SSE response, reload persistence (`chatbot_token` + mocked `/api/chat/conversations`), and sidebar reload verification.
- **Journey B:** Multi-chunk streaming response accumulation and rendering.
- **Journey C & D:** Grounded RAG response displaying `architecture-spec.txt` citation alongside tool-call execution trace (`calculate`).
- **Journey E:** HTTP 503 provider failure displaying user-friendly error message and confirming app remains usable on subsequent retry.

---

## 3. Genuine Production Bugs Discovered & Fixed

1. **`documentIngestionService.js` Embedding Vector Property Mismatch (`server/services/documentIngestionService.js`)**
   - **Finding:** `embeddingService.embedText()` returns `{ vector, dimensions, provider, model }`, whereas `processDocumentById()` read `embedResult?.embedding`, causing `INVALID_EMBEDDING: empty_or_non_array_vector` whenever the real `embeddingService` was used.
   - **Fix:** Resolved `const resolvedVector = embedResult?.vector ?? embedResult?.embedding;` (preserving compatibility with both the real `embeddingService` and existing mocked unit tests).

2. **`retriever.js` Query Embedding Vector Property Mismatch (`server/rag/retriever.js`)**
   - **Finding:** `resolveQueryVector()` called `embedSvc.embedQuery()` and validated `embedRes?.embedding` instead of `embedRes?.vector`, causing RAG query embedding validation to fail against the real `embeddingService`.
   - **Fix:** Resolved `const resolvedVector = embedRes?.vector ?? embedRes?.embedding;`.

---

## 4. Scripts & Files Added / Updated

### Added
- `tests/mocks/providers/mockHttpProvider.js`
- `tests/vitest/ai/providerContracts.test.js`
- `tests/vitest/ai/providerFallback.test.js`
- `tests/vitest/ai/chatIntegration.test.js`
- `tests/vitest/ai/streamingChat.test.js`
- `tests/vitest/ai/ragWorkflow.test.js`
- `tests/vitest/ai/toolCalling.test.js`
- `tests/vitest/ai/agentsAndDeepResearch.test.js`
- `tests/e2e/ai-journeys.spec.js`
- `docs/PHASE_7_3_IMPLEMENTATION_REPORT.md`

### Updated
- `server/services/documentIngestionService.js` — Fixed `embedResult?.vector ?? embedResult?.embedding`.
- `server/rag/retriever.js` — Fixed `embedRes?.vector ?? embedRes?.embedding`.
- `package.json` — Added `test:ai` and `test:contracts` scripts (all AI suites also run automatically in `npm run test:vitest`, `npm test`, and `npm run test:ci`).
- `UPGRADE_ROADMAP.md` — Marked Phase 7.3 `[x]`.

---

## 5. Verification Results

| Command | Result |
|---|---|
| `npm run test:vitest` (Phases 7.1 + 7.2 + 7.3) | **PASSED** — 15/15 files, 65/65 tests (17.82s) |
| `npm run test:e2e` (Smoke + Journeys A–E) | **PASSED** — 5/5 Playwright tests (9.8s) |
| `npm run lint` | **PASSED** — 0 errors, 0 warnings |
| `npm run build` | **PASSED** — Clean Vite production build (630 modules, 4.08s) |

**Determinism Verification:** Zero live provider HTTP calls, zero paid API calls, zero real credentials, and zero production MongoDB connections occurred during any test run.
