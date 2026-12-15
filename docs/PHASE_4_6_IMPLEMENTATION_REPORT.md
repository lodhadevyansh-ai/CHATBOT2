# Phase 4.6 Implementation Report — Bounded Deep Research with Multi-Query Search, Safe Fetching & Citations

## 1. Summary

Phase 4.6 implements an explicit, bounded **Deep Research** workflow layered on top of the existing **Research Assistant** profile (Phase 4.5), provider abstraction (Phase 2), citation pipeline (Phase 3.8), execution controls & cancellation (Phase 4.4), and authenticated per-user Socket.IO rooms (Phase 1C):

`Research Request → Planning → Multi-Query Search → Deduplication → SSRF-Safe Fetching → Content Extraction → Source Summarization → Citation Validation → Evidence-Based Synthesis`

No external agent framework, headless browser, or second execution-control system was introduced. Phase 4.7 (human-in-the-loop confirmation) was not implemented.

---

## 2. Architecture Discovered During Audit

- `server/rag/citations.js` & `server/models/Message.js` already provided server-side per-request `[1]`, `[2]` citation registration, validation, invalid-marker stripping, and MongoDB persistence for document chunks.
- `server/ai/searchService.js` already provided multi-source public search (RSS, DDG, Wikipedia) with URL normalization (`{ url, hostname, dedupeKey }`).
- `server/agents/limits.js`, `executionContext.js`, `activeExecutions.js`, and `ToolExecutionLogRepo.js` already provided server-validated limits, wall-clock/cost tracking, ownership-verified cancellation, and redacted audit logging.
- `server/socket/index.js` already enforced HS256 JWT authentication into isolated `user:<userId>` rooms.

---

## 3. Deep Research Modules Implemented (`server/agents/deepResearch/`)

1. **Research Planner (`planner.js`):**
   - Generates a compact JSON plan (`objective`, `questions`, `queries`, `expectedSourceTypes`, `synthesisNeeds`) via `modelRouter`.
   - Server-side `validateResearchPlan` deduplicates queries case-insensitively, bounds query count (`<= maxSearchQueries`, default 4) and length (`<= 200` chars), and falls back cleanly to a deterministic single-query plan if the model returns malformed JSON or errors (while propagating aborts/timeouts).
2. **Multi-Query Search Runner (`searchRunner.js`):**
   - Reuses `server/ai/searchService.js` (`searchWeb`) with bounded concurrency (`maxConcurrentSearches`, default 2), canonical URL deduplication, per-domain diversity (`maxPerDomain = 2`), pre-fetch public URL/domain validation, and isolated per-query failure handling (`completed`, `partial`, `empty`, `failed`).
3. **SSRF-Safe Source Fetcher (`safeFetcher.js`):**
   - Uses Node's native `http`/`https` with **DNS-pinned `lookup`**, resolving all A/AAAA records pre-flight, rejecting if *any* resolved IP is private/reserved, and passing the validated IP directly to the socket (preventing DNS rebinding between check and connect).
   - Blocks `localhost`, loopback (`127.0.0.0/8`, `::1`), private IPv4 (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`), IPv6 ULA (`fc00::/7`), link-local (`169.254/16`, `fe80::/10`), IPv4-mapped IPv6 (`::ffff:<private>`), cloud metadata (`169.254.169.254`, `metadata.google.internal`), internal suffixes (`.local`, `.internal`, `.localhost`), non-HTTP protocols, and embedded credentials.
   - Manual redirect handling with loop detection (`visited` set), `maxRedirects` (default 3), and full URL/domain/DNS revalidation on every hop.
   - Exact/strict subdomain matching (`matchesDomainRule`) immune to suffix tricks (`evil-example.com` vs `example.com`), configurable `DEEP_RESEARCH_ALLOWED_DOMAINS` / `DEEP_RESEARCH_BLOCKED_DOMAINS`.
   - Allows ONLY `text/html` and `text/plain`, enforces hard byte limits (`maxPageBytes`, default 512 KB) on both raw and decompressed (`gzip`/`deflate`/`br`) streams, and aborts immediately on timeout or `AbortSignal`.
4. **Content Extractor (`contentExtractor.js`):**
   - Deterministic HTML-to-text extraction stripping `<script>`, `<style>`, `<noscript>`, `<svg>`, `<iframe>`, `<nav>`, `<header>`, `<footer>`, `<aside>`, and comments; prefers `<article>` / `<main>`, preserves headings/paragraphs, enforces `maxChars`, rejects empty pages, and sanitizes delimiter-spoofing tags.
5. **Source Summarizer (`sourceSummarizer.js`):**
   - Summarizes each fetched webpage strictly inside `<untrusted_source>` delimiters with explicit `SECURITY & DATA BOUNDARY RULE`, preserving title/URL/domain/date attribution and isolating single-source failures.
6. **Evidence Synthesizer & Citation Integration (`synthesizer.js`, `server/rag/citations.js`, `server/models/Message.js`):**
   - Extended Phase 3.8 `buildCitationRegistry` and `validateCitations` backward-compatibly to support both `sourceType: 'document'` and `sourceType: 'web'` (`url`, `domain`, `title`, `publishedAt`, `retrievedAt`, `excerpt`).
   - Validates all `[n]` references against the per-request registry, strips fabricated/unknown markers, persists citations via `Message.citations`, and returns an honest insufficient-evidence message when no usable sources are retrieved.
7. **Workflow Coordinator (`index.js`):**
   - Reuses Phase 4.4 `createExecutionContext`, `activeExecutions`, and `ToolExecutionLogRepo` (auditing planner, search, fetch, and summarization steps).
   - Enforces `loadDeepResearchLimits` strictly bounded by global Phase 4.4 `maxWallClockMs` and `maxCostUsd` (honest unknown-cost handling preserved).
   - Emits per-user `research:*` progress events exclusively to `io.to(userRoom)` and SSE `event: research` frames; exposes ownership-verified `GET /api/chat/executions/:executionId/status` for reconnect recovery.

---

## 4. Frontend Integration

- **`src/App.jsx`:** Added explicit `🔬 Deep: On/Off` toggle button inside `ChatInput` visible only when `agentProfile === 'research'` (auto-resets when switching profiles). Subscribes to per-user `research:*` Socket.IO events + SSE `onResearch`, recovers live status on Socket.IO reconnect via `GET /api/chat/executions/:executionId/status`, and cancels via existing Stop button (`POST /api/chat/executions/:executionId/cancel` + `execution:cancel`).
- **`src/components/ResearchProgress.jsx` & `src/utils/researchProgressState.js`:** Displays compact live stage progress and query/source/fetch/summary/failure counters, resilient to duplicate and out-of-order events via monotonic stage ranking and `executionId` correlation.
- **`src/components/CitationList.jsx` & `src/utils/citationsView.js`:** Renders validated web citations with clickable `target="_blank" rel="noopener noreferrer"` links alongside existing document citations (rejecting non-HTTP URLs like `javascript:`).

---

## 5. Files Created & Modified

### Created
- `server/agents/deepResearch/safeFetcher.js`
- `server/agents/deepResearch/contentExtractor.js`
- `server/agents/deepResearch/planner.js`
- `server/agents/deepResearch/searchRunner.js`
- `server/agents/deepResearch/sourceSummarizer.js`
- `server/agents/deepResearch/synthesizer.js`
- `server/agents/deepResearch/index.js`
- `src/utils/researchProgressState.js`
- `src/components/ResearchProgress.jsx`
- `tests/phase46DeepResearch.test.js`
- `docs/PHASE_4_6_IMPLEMENTATION_REPORT.md`

### Modified
- `server/agents/limits.js`
- `server/rag/citations.js`
- `server/models/Message.js`
- `server/services/aiService.js`
- `server/routes/chat.js`
- `src/utils/citationsView.js`
- `src/components/CitationList.jsx`
- `src/utils/streamChat.js`
- `src/App.jsx`
- `UPGRADE_ROADMAP.md`

---

## 6. Verification Results

| Check | Command | Result |
|---|---|---|
| Full test suite | `npm test` | **PASS** — **303 passed, 0 failed, 0 cancelled, 0 skipped** (124 suites) |
| Phase 4.6 suite (incl. SSRF, DNS rebinding, citations, cancellation) | `node --test tests/phase46DeepResearch.test.js` | **PASS** — **11 passed, 0 failed** (5 suites) |
| Linter | `npm run lint` | **PASS** — **0 errors, 0 warnings** |
| Production build | `npm run build` | **PASS** — **102 modules transformed** (`built in 3.02s`) |

---

## 7. Known Limitations & Optional Env Configuration

- **JavaScript-rendered pages:** Because `safeFetcher` intentionally avoids headless browsers, purely client-rendered SPAs with empty initial HTML will be rejected as `EMPTY_CONTENT` and skipped cleanly.
- **Process-local status recovery:** `GET /api/chat/executions/:executionId/status` reads from the process-local `activeExecutions` map (matching the current single-instance Node/Express architecture).
- **Optional server env vars:** `DEEP_RESEARCH_MAX_QUERIES`, `DEEP_RESEARCH_MAX_SOURCES`, `DEEP_RESEARCH_MAX_CONCURRENT_SEARCHES`, `DEEP_RESEARCH_MAX_CONCURRENT_FETCHES`, `DEEP_RESEARCH_MAX_REDIRECTS`, `DEEP_RESEARCH_FETCH_TIMEOUT_MS`, `DEEP_RESEARCH_MAX_PAGE_BYTES`, `DEEP_RESEARCH_MAX_WALL_CLOCK_MS`, `DEEP_RESEARCH_MAX_COST_USD`, `DEEP_RESEARCH_ALLOWED_DOMAINS`, `DEEP_RESEARCH_BLOCKED_DOMAINS`.
- **Phase 4.7 not implemented:** Human-in-the-loop confirmation remains untouched under `4.7 [ ]`.
