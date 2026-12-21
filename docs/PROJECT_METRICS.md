# Verified Project Metrics & Performance Report

**Measurement Date:** 2026-12-22 (UTC `2026-12-21T20:41Z–20:47Z`)  
**Repository:** CHATBOT2-MAIN  
**Runtime Environment:** Node.js `v26.4.0`, npm `11.17.0`, Windows x64, AMD Ryzen 7 7730U (16 logical CPUs), 16.5 GB RAM  
**Database (Tests & Benchmarks):** Isolated `mongodb-memory-server` (MongoDB `8.3.4`)

This document is the single source of truth for verified, command-reproducible metrics across **CHATBOT2-MAIN**. No numbers are estimated, extrapolated, or fabricated; metrics that cannot be reliably measured are explicitly marked **NOT MEASURED**.

---

## A. Executive Summary

| Category | Measured Result | Scope / Notes |
|---|---|---|
| **Automated Tests (All Runners)** | **506 tests** across **74 files** (**504 passed**, 1 failed, 1 skipped) | Vitest (`88/88`), Legacy `node:test` (`411/413`, 1 failed, 1 skipped), Playwright E2E (`5/5`) |
| **V8 Code Coverage (Vitest only)** | **34.54% lines**, **32.65% statements**, **28.15% functions**, **29.02% branches** | Combined (199 files); Backend `server/` = **44.76% lines**, Frontend `src/` = **7.07% lines** |
| **API Latency (Local Benchmark)** | `GET /health`: **6 ms p50 / 11 ms p95**; `GET /api/chat/conversations`: **54 ms p50 / 84 ms p95**; `GET /api/chat/conversations/:id`: **79 ms p50 / 124 ms p95** | `autocannon` (3s × 10 connections, 0 errors, isolated local `mongodb-memory-server`, excludes external LLM latency) |
| **Memory Retrieval Recall@K** | **Recall@1: 100.00%**, **Recall@3: 95.83%**, **Recall@5: 95.83%** | Synthetic-vector offline evaluation (`21` gold memories, `9` queries, `0` unrelated leaks) |
| **Document RAG Recall@K** | **NOT MEASURED** | Document retrieval is verified by automated tests, but no labelled document-IR dataset exists yet |
| **Frontend Production Bundle** | **2,347.95 KiB** raw / **1,253.80 KiB** gzipped (94 files); JS: **1,114.92 KiB** raw / **337.79 KiB** gzipped; App entry `index-*.js`: **176.00 KiB** raw / **50.22 KiB** gzipped | Vite `6.4.3`, `npm run build`, no source maps, `0` >500 kB chunk warnings |
| **Integrated LLM Providers** | **4 implemented & test-verified** (`gemini`, `openai`, `groq`, `openrouter`); **0 live-verified** in this run | Live keys hit external quota/billing limits (`OpenAI` 0 credits, `Gemini` 503/429, `Groq` 404) |
| **Registered Executable Tools** | **13 implemented, registered, enabled & test-verified** | All 13 registered in `server/tools/registry.js` with compiled JSON Schemas |

---

## B. Test Suite & Coverage

### Automated Test Counts (Zero Double-Counting)

| Runner / Layer | Command | Test Files | Total Tests | Passed | Failed | Skipped | Duration |
|---|---|---:|---:|---:|---:|---:|---:|
| **Vitest** (Unit, Integration, Security, AI Mocks, Lifecycle, Perf, RTL) | `npm run test:coverage` | 19 | 88 | 88 | 0 | 0 | 53.31s |
| **Legacy `node:test`** (Phases 1–6 backend & utility suites, 156 sub-suites) | `npm run test:legacy` | 53 | 413 | 411 | 1 | 1 | 217.58s |
| **Playwright E2E** (Fixture-based Chromium user journeys) | `npm run test:e2e` | 2 | 5 | 5 | 0 | 0 | 20.20s |
| **Total** | — | **74** | **506** | **504** | **1** | **1** | — |

> **Observed Legacy Failure:** `tests/phase39HybridLifecycleQuotas.test.js:369` (`enforces per-user upload, chunk, embedding & retrieval quotas atomically, isolates users, and resets on new UTC day`) failed with `QUOTA_EXCEEDED` (`used: 6`, `limit: 3`) when running against the local environment's `.env` `MONGODB_URI` due to residual quota state from prior runs. It was not weakened or excluded.

### V8 Coverage (`npm run test:coverage` — Vitest Suites Only)

| Scope | Files Instrumented | Lines | Statements | Functions | Branches |
|---|---:|---:|---:|---:|---:|
| **Combined (`src/` + `server/`)** | 199 | **34.54%** (5,028 / 14,555) | **32.65%** (5,193 / 15,901) | **28.15%** (672 / 2,387) | **29.02%** (5,390 / 18,571) |
| **Backend (`server/`)** | 129 | **44.76%** | **42.60%** | **44.80%** | **38.43%** |
| **Frontend (`src/`)** | 70 | **7.07%** | **6.66%** | **5.88%** | **5.89%** |

- **Configured exclusions (`vitest.config.js`):** `dist/**`, `coverage/**`, `tests/**`, `node_modules/**`, `server/scripts/**`, `src/main.jsx` (build outputs, test harnesses, one-off CLI scripts, and DOM mount entrypoint).
- **Important coverage note:** V8 instrumentation covers only the 19 Vitest suites (88 tests). The 53 legacy `node:test` suites (413 tests) and 2 Playwright E2E specs (5 tests) are not reflected in V8 coverage percentages.
- **Critical modules with low Vitest coverage:** Frontend shell/state modules (`src/App.jsx`, `src/hooks/useChatStream.js`, `src/hooks/useConversations.js`, `src/context/AuthContext.jsx`, `src/components/Sidebar.jsx`, `src/components/chat/ChatInput.jsx`, `src/utils/streamChat.js`) rely primarily on Playwright E2E and legacy tests rather than Vitest RTL unit tests.

---

## C. Performance Benchmarks (Phase 7 Methodology)

Executed via `npm run bench` (`node benchmarks/run-benchmarks.js`) on `2026-12-21T20:44:56Z`.

### Environment & Methodology
- **Tool:** `autocannon` (`duration = 3s`, `connections = 10` per scenario).
- **Target:** Local Express server (`127.0.0.1:0`) backed by isolated `mongodb-memory-server` (MongoDB `8.3.4`), seeded with 2 users, 80 conversations, 120 messages in target conversation, 150 attachments, 40 documents, and 25 memories.
- **Latency Scope:** Measures **application + MongoDB API latency only**. External LLM provider latency and end-to-end streaming LLM latency are **NOT included** (local dev benchmark — not production latency).
- **Process Memory:** RSS `186.62 MB` (before) → `335.82 MB` (after); Heap Used `60.53 MB` → `146.13 MB`.

### HTTP Endpoint Results (`0` errors, `0` timeouts, `0` non-2xx across all scenarios)

| Endpoint | Requests (3s) | Throughput (req/s) | Mean (ms) | p50 (ms) | p90 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Error Rate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /health` | 4,360 | 1,453.34 | 6.38 | **6** | 9 | **11** | 13 | 47 | 0.00% |
| `GET /ready` | 5,120 | 1,706.67 | 5.36 | **5** | 7 | **8** | 9 | 24 | 0.00% |
| `GET /api/chat/conversations` | 520 | 173.34 | 56.35 | **54** | 68 | **84** | 100 | 101 | 0.00% |
| `GET /api/chat/conversations/:id` | 370 | 123.34 | 80.30 | **79** | 90 | **124** | 125 | 126 | 0.00% |
| `GET /api/documents?status=completed` | 638 | 212.67 | 46.58 | **45** | 57 | **70** | 144 | 193 | 0.00% |
| `GET /api/chat/memory` | 680 | 226.67 | 43.75 | **42** | 50 | **68** | 94 | 95 | 0.00% |

### MongoDB `explain('executionStats')` Plans

| Query | Scan Type | Index Used | In-Memory Sort | Returned / Docs Examined | Exec Time |
|---|---|---|---|---:|---:|
| `conversationsList` (limit 20) | `IXSCAN` | `userId_1_updatedAt_-1__id_-1` | `false` | 20 / 20 | 1 ms |
| `messagesByConversation` (limit 50) | `IXSCAN` | `conversationId_1_userId_1_createdAt_1__id_1` | `false` | 50 / 50 | 3 ms |
| `documentsByStatus` (limit 20) | `IXSCAN` | `userId_1_status_1_createdAt_-1__id_-1` | `false` | 20 / 20 | 1 ms |
| `memoriesList` (limit 20) | `IXSCAN` | `userId_1_updatedAt_-1__id_-1` | `false` | 20 / 20 | 3 ms |

- **External LLM provider latency / end-to-end chat latency:** **NOT MEASURED** in this run because live third-party provider quotas were exhausted (see Section F).

---

## D. Phase 3 Retrieval & Memory Evaluation

### 1. Memory Retrieval Recall@K (`npm run test:memory-retrieval-eval`)
- **Dataset:** `tests/fixtures/memory-evaluation.json` (`21` positive gold memories as corpus, `9` evaluation queries: 8 positive + 1 unrelated negative control).
- **Configuration:** `rankMemoriesBySimilarity`, `minSimilarity = 0.25`, deterministic synthetic bag-of-concept vectors (`synthetic-vocab-v1`, offline — **not** live OpenAI/Gemini embeddings).
- **Date:** 2026-12-22.

| K | Recall@K | Precision@K | Unrelated Leaks |
|---:|---:|---:|---:|
| **k = 1** | **100.00%** | 100.00% | 0 |
| **k = 3** | **95.83%** | 85.42% | 0 |
| **k = 5** | **95.83%** | 84.38% | 0 |

### 2. Memory Extraction Heuristic Baseline (`npm run test:memory-eval`)
- **Dataset:** `tests/fixtures/memory-evaluation.json` (`40` labelled examples: `21` positive, `19` negative).
- **Measured Heuristic Baseline (Phase 3.1 pre-filter):** `TP = 9`, `FP = 17`, `FN = 12`, `TN = 10` → **Precision: 34.62%**, **Recall: 42.86%**, **F1-Score: 38.30%**, **Accuracy: 39.58%**. *(Phase 3.2 uses this heuristic only as a pre-filter before LLM-assisted structured extraction.)*

### 3. Document RAG Recall@K
- **Status:** **NOT MEASURED.** While `server/rag/retriever.js` (Atlas `$vectorSearch`, local cosine fallback, hybrid RRF, reranker, and citation mapping) is verified by automated tests (`tests/phase37ChatRagRetrieval.test.js`, `tests/vitest/ai/ragWorkflow.test.js`), the repository does not contain a labelled multi-document IR benchmark dataset with ground-truth chunk relevance judgments.

---

## E. Frontend Bundle Analysis

Measured directly from generated `dist/` artifacts after running `npm run build` (Vite `6.4.3`, React `19.0.0`, `build.sourcemap = false`, manual vendor chunk splitting enabled in `vite.config.js`).

> **Unit Note:** Asset table below uses binary KiB (`bytes / 1024`) computed directly from `dist/` files with Node `zlib.gzipSync`. Vite's CLI output reports decimal kB (`bytes / 1000`), e.g. `index-DZnB1Xp3.js` = `176.00 KiB` (`180.23 kB`).

### Summary by Asset Type (94 generated files)

| Asset Category | File Count | Raw Size (KiB) | Gzipped Size (KiB) |
|---|---:|---:|---:|
| **JavaScript (`.js`)** | 18 | 1,114.92 | 337.79 |
| **CSS (`.css`)** | 13 | 152.57 | 36.36 |
| **Other (KaTeX fonts, PNG icons, `index.html`)** | 63 | 1,080.46 | 879.66 |
| **Total Production `dist/`** | **94** | **2,347.95** | **1,253.80** |

### Largest JavaScript Chunks

| Chunk | Raw (KiB) | Gzipped (KiB) | Notes |
|---|---:|---:|---|
| `dist/assets/vendor-katex-*.js` | 254.96 | 75.68 | KaTeX math renderer (split vendor chunk) |
| `dist/assets/vendor-react-*.js` | 189.25 | 59.11 | React 19 + React DOM |
| `dist/assets/vendor-markdown-*.js` | 185.23 | 57.02 | `react-markdown`, `remark-gfm`, `remark-math`, `rehype-sanitize` |
| `dist/assets/index-*.js` | 176.00 | 50.22 | Main application entry chunk |
| `dist/assets/vendor-highlight-*.js` | 168.93 | 51.24 | `rehype-highlight` / `highlight.js` syntax highlighting |
| `dist/assets/vendor-socket-*.js` | 40.64 | 12.73 | `socket.io-client` |
| `dist/assets/CodeAssistantModal-*.js` | 13.85 | 4.50 | Lazy-loaded modal chunk |
| `dist/assets/AnalyticsDashboardModal-*.js` | 12.85 | 3.97 | Lazy-loaded modal chunk |

- **Source maps included:** `false` (`0` `.map` files).
- **Optimization opportunities:** KaTeX webfont assets (`~1,049 KiB` raw across `.woff2`/`.woff`/`.ttf`) account for most non-JS payload; dropping legacy `.ttf` fallbacks or lazy-loading KaTeX only when math syntax appears would further reduce total asset footprint.

---

## F. AI Provider Inventory

### LLM Provider Adapters (`server/ai/providerRegistry.js`)

| Provider | Adapter File | Models (`server/config/models.json`) | Implemented | Configured in Local `.env` | Test-Verified (Mocked HTTP) | Live-Verified (This Run) | Status |
|---|---|---|---|---|---|---|---|
| **Google Gemini** | `server/ai/providers/gemini.js` | `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-flash-latest`, `gemini-pro-latest` | Yes | Yes (`GEMINI_API_KEY`) | Yes (`providerContracts.test.js`) | No (HTTP 503/429 quota) | **IMPLEMENTED / CONFIGURED** |
| **OpenAI** | `server/ai/providers/openai.js` | `gpt-4o-mini` | Yes | Yes (`OPENAI_API_KEY`) | Yes (`providerContracts.test.js`) | No (0 billing credits) | **IMPLEMENTED / CONFIGURED** |
| **Groq** | `server/ai/providers/groq.js` | `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant` | Yes | Yes (`GROQ_API_KEY`) | Yes (`providerContracts.test.js`) | No (HTTP 404 key/endpoint) | **IMPLEMENTED / CONFIGURED** |
| **OpenRouter** | `server/ai/providers/openrouter.js` | `meta-llama/llama-3.3-70b-instruct:free` | Yes | Yes (`OPENROUTER_API_KEY`) | Yes (`providerContracts.test.js`) | Not run | **IMPLEMENTED / CONFIGURED** |

- **Counts:** **4** implemented LLM providers, **4** configured in local `.env`, **4** verified via mocked HTTP contract tests (`npm run test:contracts`), **0** live-verified in this run.
- **Additional Non-LLM Image Providers (`server/services/imageService.js`):** DALL-E 3 (`OPENAI_API_KEY`) and Pollinations (no API key required) — counted separately from the 4 LLM chat providers.

---

## G. Tool Inventory (`server/tools/registry.js`)

All **13** tools below are implemented, registered in `DEFAULT_REAL_TOOLS`, validated with compiled AJV JSON Schemas, enabled by default, and referenced in automated test suites.

| # | Tool Name | Category | Auth Required | Side-Effect Level | Timeout (ms) | Registered & Enabled | Automated Tests |
|---:|---|---|---|---:|---:|---|---|
| 1 | `calculate` | `math` | No | `local` | 2,000 | Yes | Yes (10 test files) |
| 2 | `get_weather` | `weather` | No | `read_only` | 8,000 | Yes | Yes (4 test files) |
| 3 | `search_wikipedia` | `knowledge` | No | `read_only` | 8,000 | Yes | Yes (2 test files) |
| 4 | `github_read` | `developer` | No | `read_only` | 8,000 | Yes | Yes (2 test files) |
| 5 | `convert_currency` | `finance` | No | `read_only` | 8,000 | Yes | Yes (1 test file) |
| 6 | `web_search` | `search` | No | `read_only` | 10,000 | Yes | Yes (3 test files) |
| 7 | `retrieve_documents` | `documents` | **Yes** | `read_only` | 10,000 | Yes | Yes (2 test files) |
| 8 | `generate_uuid` | `utility` | No | `local` | 1,000 | Yes | Yes (2 test files) |
| 9 | `generate_hash` | `utility` | No | `local` | 2,000 | Yes | Yes (1 test file) |
| 10 | `base64_transform` | `utility` | No | `local` | 2,000 | Yes | Yes (1 test file) |
| 11 | `format_json` | `utility` | No | `local` | 2,000 | Yes | Yes (2 test files) |
| 12 | `convert_units` | `utility` | No | `local` | 1,000 | Yes | Yes (1 test file) |
| 13 | `calculate_bmi` | `utility` | No | `local` | 1,000 | Yes | Yes (2 test files) |

- **Counts:** **13** implemented, **13** registered, **13** enabled, **13** covered by automated tests. (`0` side-effecting tools registered; HITL confirmation is a design hook only.)

---

## H. Measurement Limitations

1. **Local benchmarks ≠ production latency:** `npm run bench` runs against localhost Express and `mongodb-memory-server` on a single developer workstation (`AMD Ryzen 7 7730U`).
2. **External LLM & embedding latency not measured:** Live provider keys had exhausted/invalid external quotas during this run; all AI contract and E2E tests use deterministic HTTP-level mocks.
3. **Document RAG Recall@K is NOT MEASURED:** Only synthetic-vector Memory Retrieval Recall@K (`tests/evaluateMemoryRetrieval.js`) is implemented and measured.
4. **Partial V8 coverage scope:** `npm run test:coverage` instruments only the 19 Vitest suites (`88` tests), omitting the 53 legacy `node:test` suites (`413` tests) and Playwright E2E specs (`5` tests).
5. **1 legacy test failure:** `tests/phase39HybridLifecycleQuotas.test.js:369` failed against residual local MongoDB quota state (`used: 6`, `limit: 3`).

---

## I. Reproduction Guide

Run all commands from the repository root (`Node.js >= 20.0.0`, `npm install` completed, no paid API keys required):

```bash
# 1. Lint
npm run lint

# 2. Vitest suites + V8 coverage (generates coverage/coverage-summary.json)
npm run test:coverage

# 3. Legacy node:test suites (ensure clean MongoDB or unset MONGODB_URI for isolated DB)
npm run test:legacy

# 4. Playwright E2E fixture journeys
npm run test:e2e

# 5. Phase 7 HTTP & MongoDB explain() benchmarks (isolated mongodb-memory-server)
npm run bench

# 6. Phase 3 memory extraction baseline & synthetic-vector memory retrieval Recall@K
npm run test:memory-eval
npm run test:memory-retrieval-eval

# 7. Production frontend bundle build (outputs dist/)
npm run build
```
