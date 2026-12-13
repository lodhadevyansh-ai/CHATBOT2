# CHATBOT2-MAIN — PHASE 2.7 IMPLEMENTATION REPORT

**Date:** 2026-12-13  
**Phase:** Phase 2.7 — Search Service Extraction (`server/ai/searchService.js`, fixes `PF-03`)  
**External API Calls / Credits Used:** **NONE** (100% offline mocked `globalThis.fetch` tests)

---

## 1. Objective

Extract all external web-search logic (Google News RSS, DuckDuckGo HTML, Wikipedia API) out of `server/services/aiService.js` into a dedicated `server/ai/searchService.js` with parallel source execution, per-source bounded timeouts, graceful fault tolerance, URL validation/normalization, deduplication, and full preservation of the Gemini native grounding path.

---

## 2. Architecture Before vs. After

- **Before Phase 2.7:** `server/services/aiService.js` contained ~195 lines of inline sequential search scraping (`fetchWebSearchResults`: RSS → DDG → conditional Wikipedia), raw URL string deduplication, no incoming `AbortSignal` support, and no URL protocol validation.
- **After Phase 2.7:**
  - `server/ai/searchService.js` owns `searchRSS`, `searchDuckDuckGo`, `searchWikipedia`, `searchWeb(query, options)`, and backward-compatible `fetchWebSearchResults(query, options)`.
  - Enabled sources execute **concurrently** via `Promise.allSettled()`, each guarded by its own per-source timeout through `server/utils/fetchWithTimeout.js` (`AbortSignal.timeout` + optional caller `AbortSignal`).
  - `server/services/aiService.js` delegates `fetchWebSearchResults` to `searchService` (removing ~190 lines) while keeping Gemini native Google Search Grounding (`PATH B Step 1`), `contextBuilder`, `modelRouter`, Phase 2.5 metadata, and Phase 2.6 analytics completely intact.

---

## 3. Files Created & Modified

- **Created:** `server/ai/searchService.js`
- **Created:** `tests/phase27SearchService.test.js` (8 tests across 6 suites A–F)
- **Created:** `docs/PHASE_2_7_IMPLEMENTATION_REPORT.md` (this report)
- **Modified:** `server/services/aiService.js` (delegated `fetchWebSearchResults` to `server/ai/searchService.js`; removed inline RSS/DDG/Wikipedia scraping)
- **Modified:** `UPGRADE_ROADMAP.md` (marked task `2.7` complete `✅`)

---

## 4. Timeout, Cancellation, Normalization & Deduplication

- **Timeouts & Cancellation:** Defaults (`rss: 5000ms`, `ddg: 5000ms`, `wikipedia: 4000ms`), customizable via `timeoutMs` or per-source `timeouts`, all powered by shared `fetchWithTimeout` (`AbortSignal.timeout` + `AbortSignal.any` with incoming `signal`). Pre-aborted signals reject immediately with `ABORTED`.
- **Normalization (`normalizeSearchUrl` & `normalizeSearchResult`):** Accepts strictly `http:`/`https:` URLs (rejects `javascript:`, `file:`, malformed URLs), strips fragments and trailing slashes, lowercases hostnames, trims strings, rejects empty/junk entries, and stores missing `publishedAt` as `null` (never fabricated).
- **Deduplication (`deduplicateResults`):** Deduplicates by normalized URL while preserving the highest-scoring / richest metadata entry (retaining `publishedAt` when present on either duplicate), ranks primary news/web results before background Wikipedia results, and caps output at `maxResults`.

---

## 5. Gemini Grounding Preservation & Security

- **Gemini Grounding Preserved:** `PATH B Step 1` in `aiService.js` still invokes native Gemini `googleSearch` grounding through `modelRouter` (`requiresSearch: true`, `tools: [{ googleSearch: {} }]`) without touching `searchService`. `searchService` is invoked strictly as the multi-source fallback (`PATH B Step 2`) when native grounding is unavailable.
- **Security:** Queries validated (`validateSearchQuery`: non-empty string, max `500` chars); source names allow-listed (`rss`, `ddg`, `wikipedia`); outbound URLs hardcoded to the 3 trusted provider endpoints (zero user-controlled host fetching / zero SSRF); no API keys or prompts logged.

---

## 6. Verification Commands & Actual Results

| Command | Exit Code | Result |
|---|---:|---|
| `node --test tests/phase27SearchService.test.js` | `0` | **8 passed, 0 failed, 0 skipped** (7 suites, 2.16s) |
| `npm test` (`node tests/run-tests.js`) | `0` | **131 passed, 0 failed, 0 skipped** (41 suites across 16 test files; +8 tests over Phase 2.6 baseline of 123 passed) |
| `npm run lint` (`eslint .`) | `0` | **0 errors, 0 warnings** |
| `npm run build` (`vite build`) | `0` | **89 modules transformed, built in 1.45s** |
| `git diff --check` | `0` | **Clean** |

---

## 7. Known Limitations & Confirmations

- **Limitations:** DuckDuckGo HTML and Google News RSS rely on upstream HTML/XML structure; malformed responses are safely caught per-source so other sources still succeed.
- **Zero external API calls or credits used:** Confirmed — all 131 tests ran 100% offline with mocked `globalThis.fetch` and synthetic test keys.
