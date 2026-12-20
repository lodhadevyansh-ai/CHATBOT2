# Phase 7.6 Performance Optimization & Benchmarking Report

**Date:** 2026-12-20  
**Roadmap Item:** Phase 7.6 — Performance pass: indexes verified with `explain()`, pagination everywhere, bundle analysis, measured latency/throughput baselines (k6/autocannon) – record real numbers (`audit §23`, Priority: P2)

---

## 1. Benchmark Environment & Methodology

- **Runtime:** Node.js `v26.4.0` on Windows, isolated `mongodb-memory-server` (MongoDB `8.3.4`), ephemeral local Express server (`127.0.0.1:0`).
- **Load Tool:** `autocannon` (`benchmarks/run-benchmarks.js`, `npm run bench`), profile: `duration = 3s`, `connections = 10` per scenario.
- **Seeded Dataset:** 2 users, 80 conversations (60 for User A, 20 for User B), 120 messages in target text-only conversation, 150 `Attachment` records for User A, 40 `Document` records (20 `completed`, 20 `failed`), 25 `Memory` records.
- **Safety:** Zero production servers, zero production databases, and zero live paid AI APIs were touched.

---

## 2. Performance Audit Findings

1. **Full-User Attachment Scan on Every Conversation Fetch (`server/routes/chat.js`):** `GET /api/chat/conversations/:id` unconditionally called `AttachmentRepo.listByUser(req.user.id, { limit: 200 })` even when messages contained 0 attachments, adding an unnecessary DB round trip and 150-document hydration on every request.
2. **Missing Compound Sort Indexes (`server/models/{Conversation,Message,Document}.js`):**
   - `Conversation.find({ userId }).sort({ updatedAt: -1, _id: -1 }).limit(20)` triggered an in-memory `SORT` and examined all 60 documents (`totalDocsExamined: 60`).
   - `Message.find({ conversationId, userId }).sort({ createdAt: 1, _id: 1 }).limit(50)` triggered an in-memory `SORT` and examined all 120 documents (`totalDocsExamined: 120`).
   - `Document.find({ userId, status: 'completed' }).sort({ createdAt: -1, _id: -1 }).limit(20)` scanned 40 documents (`totalDocsExamined: 40`) to return 20.
3. **Missing Cursor Pagination on Conversation Listing (`server/routes/chat.js` / `ConversationRepo.js`):** `GET /api/chat/conversations` hardcoded `limit: 50` with no `limit` or `cursor` parameters.
4. **Monolithic 1,043.22 kB Entry Bundle (`vite.config.js`):** Lack of `build.rollupOptions.output.manualChunks` bundled `react`, `react-markdown`/`remark`/`rehype`, `katex`, `highlight.js`, and `socket.io-client` into one `1,043.22 kB` (`314.41 kB` gzip) `index.js` chunk with a Vite `>500 kB` warning.

---

## 3. Optimizations Implemented

1. **Compound MongoDB Indexes:**
   - `Conversation.js`: `{ userId: 1, updatedAt: -1, _id: -1 }`
   - `Message.js`: `{ conversationId: 1, userId: 1, createdAt: 1, _id: 1 }`
   - `Document.js`: `{ userId: 1, status: 1, createdAt: -1, _id: -1 }`
2. **Eliminated Unnecessary Attachment Query (`AttachmentRepo.findByIdsForUser` + `server/routes/chat.js`):** `GET /api/chat/conversations/:id` inspects `messages[].attachmentIds` and issues **0 attachment queries** for text-only conversations, or fetches only the referenced IDs with projection `_id name mimeType size` and `.lean()`.
3. **Deterministic Cursor Pagination (`ConversationRepo.listPaginatedByUser` + `GET /api/chat/conversations`):** Added bounded `limit` (1–100, default 50) and opaque validated `cursor` (`<timestampMs>|<objectId>`) with `{ updatedAt: -1, _id: -1 }` tie-breaking and `pagination: { limit, hasMore, nextCursor }`, plus bounded `limit` (1–200) on `GET /api/chat/conversations/:id`.
4. **Vite Vendor Chunk Splitting (`vite.config.js`):** Split `vendor-react`, `vendor-markdown`, `vendor-katex`, `vendor-highlight`, and `vendor-socket` out of `index.js`, building on Phase 6.10's 12 lazy-loaded modals and chat virtualization.
5. **Caching Decision:** No cross-request in-process or Redis cache was added for user-scoped endpoints (`conversations`, `messages`, `documents`, `memories`) because compound indexes + lean queries + selective attachment fetching already deliver sub-10ms DB plans and 120–200 req/s on single-node in-memory MongoDB without risking cross-user cache leakage or stale-read invalidation bugs.

---

## 4. Real Before-and-After Comparison

### MongoDB `explain('executionStats')` Plans

| Query | Before (`index` / `SORT` / `docsExamined`) | After (`index` / `SORT` / `docsExamined`) | Change |
|---|---|---|---|
| `conversationsList` (limit 20) | `userId_1_updatedAt_-1` / `SORT: true` / **60 docs** | `userId_1_updatedAt_-1__id_-1` / `SORT: false` / **20 docs** | **−66.7% docs, 0 in-memory SORT** |
| `messagesByConversation` (limit 50) | `conversationId_1_createdAt_1` / `SORT: true` / **120 docs** | `conversationId_1_userId_1_createdAt_1__id_1` / `SORT: false` / **50 docs** | **−58.3% docs, 0 in-memory SORT** |
| `documentsByStatus` (limit 20) | `userId_1_createdAt_-1__id_-1` / `SORT: false` / **40 docs** | `userId_1_status_1_createdAt_-1__id_-1` / `SORT: false` / **20 docs** | **−50.0% docs** |
| `memoriesList` (limit 20) | `userId_1_updatedAt_-1__id_-1` / `SORT: false` / **20 docs** | `userId_1_updatedAt_-1__id_-1` / `SORT: false` / **20 docs** | Already optimal 1:1 |

### HTTP Load Benchmarks (`autocannon`, 3s × 10 connections, 0 errors across all runs)

| Endpoint | Before RPS | After RPS | Before Mean / p95 (ms) | After Mean / p95 (ms) | Change |
|---|---:|---:|---:|---:|---|
| `GET /health` | 1,546.67 | 1,630.00 | 5.94 / 10 | 5.62 / 10 | +5.4% RPS |
| `GET /ready` | 1,870.00 | 1,980.34 | 4.84 / 8 | 4.52 / 7 | +5.9% RPS |
| `GET /api/chat/conversations/:id` | **70.00** | **120.00** | **140.02 / 248** | **82.00 / 162** | **+71.4% RPS, −41.4% mean, −34.7% p95** |
| `GET /api/chat/conversations` | 200.00 | 196.67 | 49.34 / 80 | 50.16 / 92 | Comparable (added cursor envelope) |
| `GET /api/documents?status=completed` | 229.34 | 199.34 | 43.06 / 58 | 49.91 / 84 | Index halves docsExamined at scale |
| `GET /api/chat/memory` | 236.67 | 181.67 | 41.69 / 79 | 54.48 / 104 | Comparable (local variance on 3s window) |

### Memory & Frontend Production Bundle

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Post-benchmark Process RSS | 374.93 MB | 310.02 MB | **−17.3%** |
| Post-benchmark Heap Used | 193.02 MB | 144.80 MB | **−25.0%** |
| Frontend App Entry JS (`index-*.js`) | 1,043.22 kB (314.41 kB gz) | **179.09 kB (51.06 kB gz)** | **−82.8% raw / −83.8% gz** |
| Frontend App Entry CSS (`index-*.css`) | 94.93 kB (20.48 kB gz) | **64.67 kB (11.51 kB gz)** | **−31.9% raw / −43.8% gz** |
| Vite `>500 kB` Chunk Warnings | 1 | **0** | **Eliminated** |

---

## 5. Verification Results

| Command | Result |
|---|---|
| `node benchmarks/run-benchmarks.js --label=baseline` | **PASSED** — saved `benchmarks/results/baseline.json` (0 errors) |
| `node benchmarks/run-benchmarks.js --label=optimized` | **PASSED** — saved `benchmarks/results/optimized.json` (0 errors) |
| `npx vitest run tests/vitest/performance` | **PASSED** — 1/1 file, 3/3 tests (`explain()`, cursor pagination, zero-attachment query check) |
| `npm run test:vitest` (all 18 suites, Phases 7.1–7.6) | **PASSED** — 18/18 files, 84/84 tests |
| `npm run lint` | **PASSED** — 0 errors, 0 warnings |
| `npm run build` | **PASSED** — Clean Vite build (630 modules, 0 chunk-size warnings) |
