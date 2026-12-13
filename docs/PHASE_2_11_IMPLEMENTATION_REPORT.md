# Phase 2.11 Implementation Report — Dynamic Model Picker Using `GET /api/models`

**Date:** 2026-12-13
**Scope:** Phase 2.11 only (`UPGRADE_ROADMAP.md` — `GET /api/models` driving the frontend model picker; adds Groq, accurate labels)
**Fixes:** FE-08

---

## 1. Phase Objective

Replace the hardcoded, outdated frontend model picker with a dynamic picker backed by a new backend endpoint, `GET /api/models`, derived directly from the backend's single source of truth (`server/config/models.json` + `providerRegistry`), exposing Groq models and accurate model labels/capabilities.

---

## 2. Previous Model-Picker Architecture

- `src/components/Header.jsx` defined a static hardcoded `MODEL_OPTIONS` array (`auto`, `gemini`, `openai` mislabelled as `ChatGPT (GPT-4o)` instead of `gpt-4o-mini`, and legacy alias `copilot`).
- **Groq** was completely absent from the frontend picker despite being implemented in `server/ai/providers/groq.js` and `server/config/models.json`.
- Unavailable providers were not differentiated, and individual model IDs could not be selected.

---

## 3. New Endpoint Architecture (`GET /api/models`)

Created [`server/routes/models.js`](../server/routes/models.js) and registered it at `/api/models` in `server/server.js` and `tests/helpers/testServer.js`.

- Uses `buildModelsCatalog({ modelConfig, registry })` reading exclusively from `config.ai.modelConfig` (`server/config/models.json`) and `providerRegistry`.
- Only includes providers that have a registered backend adapter.
- Sets `available: Boolean(provider.isConfigured())` without making external network calls and without exposing API keys, env var names, or diagnostic error strings.
- Sets `Cache-Control: private, max-age=30`.

---

## 4. Provider/Model Registry Source of Truth

`server/config/models.json` remains the single source of truth for all providers, model IDs, default models, context limits, and verified capabilities. Added `label`, `subtitle`, and `modelLabels` directly to `server/config/models.json` so no duplicate model registry exists.

---

## 5. Providers & Models Actually Exposed

| Provider ID | Label | Models Exposed (ID → Readable Label) | Verified Capabilities |
|---|---|---|---|
| `gemini` | Google Gemini | `gemini-3.6-flash` → Gemini 3.6 Flash (default)<br>`gemini-3.5-flash` → Gemini 3.5 Flash<br>`gemini-flash-latest` → Gemini Flash Latest<br>`gemini-pro-latest` → Gemini Pro Latest | `text`, `vision`, `search`, `longContext`, `streaming` |
| `openai` | OpenAI | `gpt-4o-mini` → GPT-4o Mini (default) | `text`, `vision`, `longContext`, `streaming` |
| `groq` | Groq | `openai/gpt-oss-120b` → GPT-OSS 120B (Groq) (default)<br>`llama-3.3-70b-versatile` → Llama 3.3 70B Versatile<br>`llama-3.1-8b-instant` → Llama 3.1 8B Instant | `text`, `streaming` |
| `openrouter` | OpenRouter | `meta-llama/llama-3.3-70b-instruct:free` → Llama 3.3 70B Instruct (Free) (default) | `text` |

---

## 6. Groq Support Verification

- Confirmed `server/ai/providers/groq.js` is registered in `providerRegistry`, supports all 3 configured models in `server/config/models.json`, and supports both streaming and non-streaming generation.
- Updated `modelRouter.js` and `groq.js` (along with `gemini.js`, `openai.js`, and `openrouter.js`) to pass and honor `explicitModel` so selecting a specific Groq model (e.g. `llama-3.3-70b-versatile`) dispatches that exact model ID.

---

## 7. Frontend Integration

- Created [`src/utils/modelsApi.js`](../src/utils/modelsApi.js) exporting `fetchModelsCatalog`, `getAvailableProviders`, `getModelsForProvider`, `resolveSelectedModelMeta`, `pickValidSelection`, and `buildGenerationModelPayload`.
- Updated `src/App.jsx` to fetch `GET /api/models` on mount, track loading/error states with retry support, validate the active selection when the catalog loads, and send `{ model, provider }` via `buildGenerationModelPayload` on generation requests.
- Updated `src/components/Header.jsx` and `src/components/Header.css`:
  - Removed the hardcoded `MODEL_OPTIONS` array.
  - Preserved the existing header dropdown visual identity while adding provider filter pills, provider groups, capability sub-labels, unavailable-provider indicators, loading state, retryable error state, and empty state.

---

## 8. Model Validation & Routing Behaviour

- `server/ai/modelRouter.js` (`resolveTarget(requestedModel, requestedProvider)`):
  - Continues validating explicit provider IDs and model IDs against `server/config/models.json`.
  - Rejects unknown model/provider IDs with `INVALID_MODEL` (`400`).
  - Rejects provider/model mismatches (e.g. requesting a Groq model under OpenAI) with `PROVIDER_MODEL_MISMATCH` (`400`).
  - Preserves `auto` capability-aware routing, circuit breaker, and fallback order unchanged.

---

## 9. Security Considerations

- Zero API keys, environment variable names, or internal provider errors appear in `GET /api/models`.
- No external AI API calls or generation requests are triggered by `GET /api/models`.
- Protected by the existing global `/api` rate limiter (`apiLimiter`) and `securityHeaders` middleware.
- Backend remains authoritative for all model/provider validation during chat generation.

---

## 10. Files Created & Modified

### Created
- `server/routes/models.js`
- `src/utils/modelsApi.js`
- `tests/phase211ModelsEndpoint.test.js`
- `docs/PHASE_2_11_IMPLEMENTATION_REPORT.md`

### Modified
- `server/config/models.json`
- `server/server.js`
- `server/ai/modelRouter.js`
- `server/ai/providers/groq.js`
- `server/ai/providers/gemini.js`
- `server/ai/providers/openai.js`
- `server/ai/providers/openrouter.js`
- `server/services/aiService.js`
- `server/routes/chat.js`
- `src/components/Header.jsx`
- `src/components/Header.css`
- `src/App.jsx`
- `tests/helpers/testServer.js`
- `UPGRADE_ROADMAP.md`

---

## 11. Tests, Lint & Build Results

| Command | Result |
|---|---|
| `node --test tests/phase211ModelsEndpoint.test.js` | **5 passed, 0 failed, 0 skipped** (5 suites) |
| `npm test` | **166 passed, 0 failed, 0 skipped** (54 suites across 20 test files, including Phase 2.4, 2.9, and 2.10 regressions; zero live AI API calls) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (91 modules transformed, built in 2.12s) |
| `git diff --check` | **PASS** (exit code 0) |

---

## 12. Known Limitations

- Provider `available` reflects server-side key configuration (`isConfigured()`) rather than live external API health probes, avoiding unnecessary external calls on every `GET /api/models` request.
- Phase 2.12 and Phase 3 were not started.
