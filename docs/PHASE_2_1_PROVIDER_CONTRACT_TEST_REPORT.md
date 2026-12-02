# CHATBOT2-MAIN — PHASE 2.1 PROVIDER CONTRACT TEST REPORT

**Date:** 2026-12-02  
**Phase:** Phase 2.1 — Mocked HTTP Provider Contract Tests (`UPGRADE_ROADMAP.md`)  
**Production Code Changed:** **NO** (0 production files modified; test-first phase)  
**External API Calls / Credits Used:** **NONE** (100% offline, deterministic mocked HTTP boundaries)

---

## 1. Summary of Implementation

Implemented a comprehensive, deterministic, offline mocked-HTTP provider contract test suite in `tests/providerContracts.test.js` covering all existing AI provider integrations in `server/services/aiService.js` and `server/services/imageService.js` without modifying any production code or adding new dependencies.

The suite uses Node's built-in `node:test` runner (automatically discovered by `tests/run-tests.js`), injects fake test-only provider keys before dynamic ESM import of `aiService.js` / `imageService.js`, mocks HTTP at the exact boundaries used by the existing code (`globalThis.fetch` for `@google/genai`, `openai`, Groq, and OpenRouter; `https.request` for `node-fetch` in `imageService.js`), and restores all mocks and environment variables after each test.

---

## 2. Files Created or Modified

- **Created:** `tests/providerContracts.test.js` (23 mocked HTTP provider contract tests across 5 provider sub-suites)
- **Created:** `docs/PHASE_2_1_PROVIDER_CONTRACT_TEST_REPORT.md` (this report)
- **Modified:** `UPGRADE_ROADMAP.md` (marked task `2.1` complete `✅`)
- **Production files modified:** **None**

---

## 3. Providers Covered & Scenarios Tested

| Provider | Existing Implementation | HTTP Boundary Mocked | Scenarios Verified |
|---|---|---|---|
| **Google Gemini (SDK + REST fallback)** | `callGemini` in `server/services/aiService.js` (`@google/genai` + `fetchWithTimeout` REST fallback) | `globalThis.fetch` (`generativelanguage.googleapis.com`) | **A.** SDK success (POST, API key auth, `contents` body, candidate parsing)<br>**A2.** REST fallback success (`?key=`, `Content-Type`, `AbortSignal` from `fetchWithTimeout`)<br>**B.** HTTP 429 (`Retry-After: 0`) -> safe `AI Service Notice`<br>**C.** HTTP 401 -> safe failure, no key leaked in output<br>**D.** Timeout / `AbortError` -> no hang, safe error boundary<br>**E.** Malformed JSON & missing candidate text -> safe handling, no fabricated output |
| **OpenAI (Chat)** | `callOpenAI` in `server/services/aiService.js` (`openai` SDK, model `gpt-4o-mini`) | `globalThis.fetch` (`api.openai.com/v1/chat/completions`) | **A.** Success (POST, `Bearer` auth, `model: gpt-4o-mini`, `messages` structure, parsed reply)<br>**B.** HTTP 429 (`retry-after-ms: 1`) -> SDK retry verified (>=2 calls), safe `AI Service Notice`<br>**C.** HTTP 401 -> no retry (1 call), no key leaked in output<br>**D.** Timeout / `AbortError` -> no hang, safe error boundary<br>**E.** Malformed response (empty `message` / invalid JSON) -> no fabricated output |
| **Groq** | `callGroq` in `server/services/aiService.js` (`openai` SDK with `baseURL: https://api.groq.com/openai/v1`) | `globalThis.fetch` (`api.groq.com/openai/v1/chat/completions`) | **A.** Success (`openai/gpt-oss-120b`, `Bearer` auth, parsed reply)<br>**B.** HTTP 429 (`retry-after-ms: 1`) -> falls through Groq model hierarchy (`openai/gpt-oss-120b` -> `llama-3.3-70b-versatile`)<br>**C.** HTTP 401 -> immediately short-circuits remaining Groq models (1 model tried), no key leaked<br>**D.** Timeout / `AbortError` -> no hang, safe error boundary<br>**E.** Malformed / empty content -> safe handling |
| **OpenRouter** | `callOpenRouter` in `server/services/aiService.js` (`fetchWithTimeout` to `openrouter.ai/api/v1/chat/completions`) | `globalThis.fetch` (`openrouter.ai`) | **A.** Success (POST, `Bearer` auth, `meta-llama/llama-3.3-70b-instruct:free`, `AbortSignal` verified)<br>**B.** HTTP 429 -> safe handling<br>**C.** HTTP 401 -> safe failure, no key leaked<br>**D.** Timeout / `AbortError` -> `AbortSignal` verified, safe error boundary<br>**E.** Malformed HTML 502 / empty choices -> safe handling |
| **OpenAI DALL-E 3 + Pollinations AI** | `generateAIImage` / `callOpenAIDallE` in `server/services/imageService.js` (`node-fetch` + Pollinations URL builder) | `https.request` (`api.openai.com/v1/images/generations`) | **A.** DALL-E 3 success (POST, `Bearer` auth, `dall-e-3` payload, Markdown formatting)<br>**B/C/D/E.** DALL-E 3 429, 401, network/timeout error, malformed JSON, and missing `data[0].url` -> safe fallback to Pollinations AI URL without leaking API key |

---

## 4. Mocking Approach

- **Zero live calls:** `globalThis.fetch` and `https.request` are replaced before each test (`beforeEach`) and unconditionally restored in `afterEach`.
- **Fake test-only keys:** `process.env.{GEMINI,OPENAI,GROQ,OPENROUTER}_API_KEY` are set to synthetic non-real test tokens in `before()` prior to dynamic import of `aiService.js` / `imageService.js` and restored in `after()`.
- **Offline & fast:** Uses `userId = null` (guest path) so memory extraction/reads do not require MongoDB when running `tests/providerContracts.test.js` standalone; uses `retry-after-ms: 1` for OpenAI/Groq SDK 429 tests so retries complete in milliseconds.

---

## 5. Verification Results

| Check | Command | Exit Code | Result | Comparison vs. Phase 1 Baseline |
|---|---|---:|---|---|
| Phase 2.1 tests only | `node --test tests/providerContracts.test.js` | `0` | **23 passed, 0 failed, 0 skipped** (6 suites, 14.78s) | New suite |
| Full test suite | `npm test` (`node tests/run-tests.js`) | `0` | **82 passed, 0 failed, 0 skipped** (15 suites across 10 test files, 66.45s) | Baseline was 59 passed / 9 suites; delta is **+23 tests / +6 suites** (0 regressions) |
| ESLint | `npm run lint` | `0` | **0 errors, 0 warnings** | Matches baseline (0/0) |
| Frontend Build | `npm run build` | `0` | **89 modules transformed, built in 2.72s** | Matches baseline (PASS) |
| Diff hygiene | `git diff --check` | `0` | **Clean** (0 whitespace/conflict issues) | Clean |

---

## 6. Uncovered Providers / Scenarios & Limitations

1. **Pollinations AI HTTP failure scenarios:** In `server/services/imageService.js`, Pollinations AI is not called over HTTP from the backend — it constructs a deterministic image URL embedded in Markdown for the browser to load. Accordingly, Pollinations is verified as the fallback contract when DALL-E fails.
2. **Translation external endpoints (`translationService.js` — Google GTX / MyMemory) and Web Search scrapers (`fetchWebSearchResults` — Google News RSS / DuckDuckGo / Wikipedia):** Deferred to Phase 2.7 / 2.12 as they are search/translation utilities rather than LLM generation providers.
3. **Observed baseline quirks documented for Phase 2.2–2.5:**
   - `callGemini` tries 4 models via SDK and then 4 models via REST even on HTTP `401` (8 upstream requests per failed Gemini call — unlike `callGroq`, which breaks on `401`).
   - `callOpenAI` and `callGroq` rely on the `openai` SDK default retry/timeout behavior rather than a shared `AbortSignal.timeout` / unified error taxonomy (addressed in Phase 2.2 / 2.5).
   - `callGemini` logs up to 180 chars of upstream error messages (`aiService.js:764,793`), which could echo an API key if an upstream provider ever includes it in an error message body (should be redacted in Phase 2.2 / 7.4).
   - `server/services/aiService.js` still routes some prompts (e.g. prompts containing `"hash"`) to legacy keyword tools before reaching LLM providers (F-01, Phase 4).

---

## 7. Confirmations

- **No real API calls or credits used:** Confirmed — all tests ran offline inside the sandbox with mocked `globalThis.fetch` and `https.request`.
- **Production code changed:** **No** — zero files under `server/` or `src/` were modified.
