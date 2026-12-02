# CHATBOT2-MAIN — PHASE 2.2 PROVIDER ADAPTER EXTRACTION REPORT

**Date:** 2026-12-02  
**Phase:** Phase 2.2 — Provider Adapter Extraction (`UPGRADE_ROADMAP.md`)  
**External API Calls / Credits Used:** **NONE** (100% offline mocked HTTP tests)  
**Scope Compliance:** Phase 2.2 only (no Phase 2.3–2.12 features, no route/frontend/auth/DB changes)

---

## 1. Architecture Before and After

- **Before Phase 2.2:** `server/services/aiService.js` (1,227 lines) embedded all four provider SDK/HTTP integrations (`callGemini`, `callOpenAI`, `callGroq`, `callOpenRouter`), duplicated model IDs across `aiService.js` and `server/config/index.js`, and executed an 8-request duplicate 4-model SDK + 4-model REST loop on Gemini failures (even on HTTP 401).
- **After Phase 2.2:**
  - `server/config/models.json` is the single source of truth for all provider model IDs, fallback ordering, endpoints/timeouts, and capability flags.
  - `server/ai/providers/{gemini,openai,groq,openrouter}.js` (backed by shared helpers in `server/ai/providers/base.js`) encapsulate each provider behind one unified `generate({ system, messages, images, tools, stream, signal })` → `{ text, usage, provider, model }` contract.
  - `server/ai/providerRegistry.js` manages provider registration, lookup, duplicate prevention, and safe execution for configured/unconfigured providers.
  - `server/services/aiService.js` delegates all LLM provider calls through `providerRegistry` while preserving every existing public export, signature, fallback chain, and response format expected by `server/routes/chat.js`, `server/services/toolsService.js`, and the React frontend.

---

## 2. Files Created

- `server/config/models.json` — Centralized, exact preserved model IDs, fallback ordering, endpoints, timeouts, and capability flags for Gemini, OpenAI, Groq, and OpenRouter.
- `server/ai/providers/base.js` — Shared adapter utilities (`normalizeUsage`, `redactSecret`, `extractErrorStatus`, `isAuthStatus`, `createProviderError`, `assertSupportedRequest`, `fetchWithTimeout`).
- `server/ai/providers/gemini.js` — Google Gemini adapter (`createGeminiProvider`, `geminiProvider`) with SDK model hierarchy, HTTP 401/403 short-circuiting, single controlled REST fallback, grounding citation formatting, and usage normalization.
- `server/ai/providers/openai.js` — OpenAI adapter (`createOpenAIProvider`, `openaiProvider`) preserving `gpt-4o-mini`, multimodal image input, abort signal forwarding, and usage normalization.
- `server/ai/providers/groq.js` — Groq adapter (`createGroqProvider`, `groqProvider`) preserving the 3-model hierarchy (`openai/gpt-oss-120b` → `llama-3.3-70b-versatile` → `llama-3.1-8b-instant`), HTTP 401 short-circuiting, and usage normalization.
- `server/ai/providers/openrouter.js` — OpenRouter adapter (`createOpenRouterProvider`, `openrouterProvider`) preserving direct HTTP `fetchWithTimeout` to `meta-llama/llama-3.3-70b-instruct:free`, abort signal forwarding, and strict response validation.
- `server/ai/providerRegistry.js` — Central provider registry (`createProviderRegistry`, `providerRegistry`).
- `tests/providerAdapters.test.js` — Unit tests for `models.json`, `providerRegistry`, and all 4 adapters.
- `docs/PHASE_2_2_PROVIDER_ADAPTER_REPORT.md` — This report.

---

## 3. Files Modified

- `server/config/index.js` — Loads `server/config/models.json` via `loadModelConfig()` and exposes both backward-compatible `config.ai.models` and full frozen `config.ai.modelConfig`.
- `server/services/aiService.js` — Replaced inline provider SDK/HTTP code with compatibility wrappers delegating to `providerRegistry` (removed `@google/genai` and `openai` SDK imports from `aiService.js`; reduced file by ~230 lines while preserving all public exports and behavior).
- `UPGRADE_ROADMAP.md` — Marked task `2.2` complete (`✅`).

---

## 4. Unified Provider Interface & Gemini Fix

- **Unified Request:** `generate({ system, messages, images, tools, stream, signal })`
- **Unified Response:** `{ text: string, usage: { promptTokens: number | null, completionTokens: number | null, totalTokens: number | null }, provider: string, model: string }`
- **Strict Guarantees:** Missing token counts are `null` (never fabricated); `stream: true` throws `STREAMING_NOT_SUPPORTED`; unsupported `tools` throws `TOOLS_NOT_SUPPORTED`; API keys are redacted from thrown errors and logs (`[REDACTED]`).
- **Gemini Duplicate Fallback Fix:**
  - On HTTP `401`/`403`, `gemini.js` now breaks immediately after **1 SDK call** with **0 REST calls** (previously 4 SDK + 4 REST = 8 calls).
  - On transient SDK failures (e.g., 429/503), `gemini.js` executes **1 controlled REST fallback** on `restFallbackModel` (`gemini-3.6-flash`) rather than a duplicate 4-model REST loop.

---

## 5. Compatibility Measures

- Zero changes to `server/routes/chat.js`, `server/services/imageService.js`, `server/services/toolsService.js`, `server/services/translationService.js`, frontend components, auth middleware, or MongoDB repositories.
- All 23 Phase 2.1 contract tests in `tests/providerContracts.test.js` pass unmodified as the regression baseline.

---

## 6. Verification Results

- `node --test tests/providerContracts.test.js tests/providerAdapters.test.js`: **Exit 0** — **32 passed, 0 failed, 0 skipped** (23 Phase 2.1 + 9 Phase 2.2 tests).
- `npm test` (`node tests/run-tests.js`): **Exit 0** — **91 passed, 0 failed, 0 skipped** (22 suites across 11 test files; +9 tests over the Phase 2.1 baseline of 82 passed).
- `npm run lint` (`eslint .`): **Exit 0** — **0 errors, 0 warnings**.
- `npm run build` (`vite build`): **Exit 0** — **89 modules transformed, built in 1.54s**.
- `git diff --check`: **Exit 0** — **clean**.

---

## 7. Known Limitations & Deferred Work (Phase 2.3–2.12)

- **Phase 2.3 (`contextBuilder`):** Prompt assembly, history windowing, and moving Gemini to `systemInstruction` remain in `aiService.js` for Phase 2.3.
- **Phase 2.4 (`modelRouter`):** Capability-aware routing (skipping vision-incapable providers) and circuit-breaker health tracking belong to Phase 2.4.
- **Phase 2.5 (Uniform Error Taxonomy & Bounded Retries):** Full cross-provider error taxonomy and unified `AbortSignal.timeout` retry policy belong to Phase 2.5.
- **Phase 2.6–2.12:** Usage persistence, `searchService` extraction, offline engine cleanup, streaming, server-side persistence, `GET /api/models`, and translation consolidation remain untouched.
