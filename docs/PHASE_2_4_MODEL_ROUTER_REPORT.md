# CHATBOT2-MAIN — PHASE 2.4 MODEL ROUTER & CIRCUIT BREAKER REPORT

**Date:** 2026-12-03  
**Phase:** Phase 2.4 — Model Router, Capability-Aware Routing & Provider Health Tracking (`UPGRADE_ROADMAP.md`)  
**External API Calls / Credits Used:** **NONE** (100% offline mocked providers & HTTP boundaries)  
**Scope Compliance:** Phase 2.4 only (no Phase 2.5–2.12, frontend, auth, or MongoDB schema changes)

---

## 1. Implementation Summary

Implemented `server/ai/modelRouter.js` with capability-aware routing (`vision`, `search`, `longContext`, `maxContextTokens`) backed by trusted metadata in `server/config/models.json`, explicit provider/model enforcement without silent cross-provider switching, deterministic automatic fallback ordering (`gemini` → `openai` → `groq` → `openrouter`), and a lightweight in-memory per-provider circuit breaker (`CLOSED` / `OPEN` / `HALF_OPEN`). Integrated `modelRouter` into `server/services/aiService.js` (`routeWithContext`), replacing ad-hoc provider selection and manual fallback chains while preserving all Phase 2.1, 2.2, and 2.3 contracts and public exports.

---

## 2. Files Created and Modified

- **Created:** `server/ai/modelRouter.js` (`CIRCUIT_STATES`, `DEFAULT_FALLBACK_ORDER`, `PROVIDER_ALIASES`, `isCircuitTrippingError`, `createCircuitBreaker`, `createModelRouter`, `modelRouter`)
- **Created:** `tests/modelRouter.test.js` (11 deterministic tests across 4 sub-suites)
- **Created:** `docs/PHASE_2_4_MODEL_ROUTER_REPORT.md` (this report)
- **Modified:** `server/config/models.json` — added verified `search`, `longContext`, and `maxContextTokens` metadata alongside `vision` and `searchGrounding` for all 4 providers.
- **Modified:** `server/services/aiService.js` — routed both standard generation (`PATH A`), real-time search grounding/synthesis (`PATH B`), and `processCodeAssistantTask` through `modelRouter.routeAndGenerate(...)` + `buildContext(...)`.
- **Modified:** `UPGRADE_ROADMAP.md` — marked task `2.4` complete (`✅`).

---

## 3. Model Capability Configuration (`server/config/models.json`)

| Provider | Default Model | `vision` | `search` | `longContext` | `maxContextTokens` |
|---|---|---:|---:|---:|---:|
| `gemini` | `gemini-3.6-flash` | `true` | `true` | `true` | `128000` |
| `openai` | `gpt-4o-mini` | `true` | `false` | `true` | `128000` |
| `groq` | `openai/gpt-oss-120b` | `false` | `false` | `false` | `32768` |
| `openrouter` | `meta-llama/llama-3.3-70b-instruct:free` | `false` | `false` | `false` | `32768` |

---

## 4. Routing & Circuit-Breaker Design

- **Explicit selection:** Resolves provider IDs (`gemini`, `openai`, `groq`, `openrouter`), legacy alias (`copilot` → `openrouter`), and specific model IDs in `models.json` (e.g., `gpt-4o-mini`). Invalid model IDs throw `INVALID_MODEL` (`400`). Explicit selections **never** silently switch to an unrelated provider on failure, missing configuration (`PROVIDER_UNAVAILABLE`), unsupported capability (`CAPABILITY_NOT_SUPPORTED`), or open circuit (`CIRCUIT_OPEN`).
- **Automatic routing (`auto`):** Filters `DEFAULT_FALLBACK_ORDER` (`gemini` → `openai` → `groq` → `openrouter`) by configured status, trusted capability flags (`vision` when `images.length > 0`, `search` when `requiresSearch`, `longContext` / `maxContextTokens` against `estimatedTokens`), and circuit-breaker health. Returns safe `NO_ELIGIBLE_PROVIDER` (`503`) if no candidate is eligible.
- **Circuit Breaker (`createCircuitBreaker`):**
  - Default `failureThreshold = 3`, `cooldownMs = 30_000` (30s), injectable `now` clock for deterministic tests.
  - States: `CLOSED` → `OPEN` (after `failureThreshold` consecutive breaker-tripping failures) → `HALF_OPEN` (after `cooldownMs`, allowing **1** single probe via `probeInFlight` lock to prevent probe storms) → `CLOSED` on probe success or back to `OPEN` on probe failure.
  - **Failure classification:** Auth errors (`401`/`403`, `AUTH_ERROR`) and invalid client/capability errors (`400`/`422`) do **not** trip the circuit breaker. Rate limits (`429`), timeouts (`TIMEOUT`), `5xx` availability errors, and malformed responses do.

---

## 5. Verification Results

| Command | Exit Code | Result |
|---|---:|---|
| `node --test tests/modelRouter.test.js tests/providerContracts.test.js tests/providerAdapters.test.js tests/contextBuilder.test.js` | `0` | **51 passed, 0 failed, 0 skipped** (19 suites, 7.66s) |
| `npm test` (`node tests/run-tests.js`) | `0` | **110 passed, 0 failed, 0 skipped** (28 suites across 13 test files; +11 tests over the Phase 2.3 baseline of 99 passed) |
| `npm run lint` (`eslint .`) | `0` | **0 errors, 0 warnings** |
| `npm run build` (`vite build`) | `0` | **89 modules transformed, built in 1.22s** |
| `git diff --check` | `0` | **Clean** |

---

## 6. Known Limitations & Deferred Work

- Circuit-breaker state is lightweight in-memory per Node.js process (sufficient for single-node deployment; no Redis dependency introduced).
- Unified cross-provider error taxonomy, bounded retry/backoff policy, and exposing `{ provider, model, usage, fallbackFrom }` to clients belong to **Phase 2.5**.
- Persisting actual provider/model/usage to `AnalyticsEvent` / `Message.usage` belongs to **Phase 2.6**.
- `GET /api/models` endpoint for dynamic frontend model picker belongs to **Phase 2.11**.

---

## 7. Confirmation of Zero Live API Calls

Confirmed — all 110 tests ran 100% offline with fake providers, injected clocks, and mocked HTTP boundaries; zero real provider endpoints or API credits were used.
