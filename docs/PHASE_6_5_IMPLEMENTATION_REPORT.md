# Phase 6.5 Implementation Report — Dynamic Model Selection & Capability-Aware Model Picker

## 1. Objective
Complete Phase 6.5 (`UPGRADE_ROADMAP.md` — FE-08) by refining the backend `/api/models` catalogue, capability hints, availability rules, localStorage selection persistence, and frontend model picker UI without duplicating Phase 2.11's catalogue or provider registry.

---

## 2. Initial Audit & Reused Infrastructure
- **Reused directly:**
  - `server/routes/models.js` (`GET /api/models`, `GET /api/models/diagnostics`, `POST /api/models/refresh`) and `server/ai/modelDiscovery.js` (15-min TTL live discovery & validation cache).
  - `server/ai/modelRouter.js` (strict validation rejecting unknown models with `INVALID_MODEL`, provider/model mismatches with `PROVIDER_MODEL_MISMATCH`, unconfigured providers with `PROVIDER_UNAVAILABLE`, and open circuit breakers with `CIRCUIT_OPEN`).
  - `src/utils/modelsApi.js` (fetches `/api/models` through `src/api/client.js`; zero hardcoded model lists in `src/components/Header.jsx`).
- **Gaps fixed in Phase 6.5:**
  1. `buildModelsCatalog` in `server/routes/models.js` omitted `capabilities.tools`, did not deduplicate model IDs, did not emit per-model `available`/`status`/`availabilityReason`/`provider`/`description`, and did not reflect open circuit breakers from `modelRouter`.
  2. `selectedModel` in `src/hooks/useAppPreferences.js` was NOT persisted in `localStorage` across page refreshes.
  3. `resolveSelectedModelMeta` in `src/utils/modelsApi.js` only checked `provider.available`, not individual model availability/status.
  4. `Header.jsx` lacked a manual Refresh control in the model dropdown, lacked a Retry button in the empty-catalogue state, did not display known context-window hints or accessible capability tooltips, and did not notify the user when a persisted model became unavailable and fell back to Auto.

---

## 3. Summary of Changes

### Backend (`server/routes/models.js`)
- Included `tools: Boolean(caps.tools)` in `verifiedCapabilities` alongside `text`, `vision`, `search`, `longContext`, and `streaming`.
- Deduplicated model IDs case-insensitively per provider.
- Exposed per-model `provider`, `providerId`, `description`, `available`, `status`, and `availabilityReason` while preserving full backward compatibility.
- Integrated `modelRouter.circuitBreaker.getSnapshot()` so circuit-open providers report `available: false`, `status: 'temporarily_unavailable'`, and `availabilityReason` without performing live API calls on page load.

### Frontend (`src/utils/modelsApi.js`, `src/hooks/useAppPreferences.js`, `src/components/Header.jsx`, `src/components/Header.css`, `src/App.jsx`)
- Added `readStoredModelSelection`, `saveModelSelection`, `isModelAvailable`, `formatContextWindowLabel`, `formatModelCapabilities`, `getModelAvailabilityReason`, and `reconcileStoredSelection` in `src/utils/modelsApi.js`.
- Persisted `selectedModel` under `chatbot_selected_model` (ID string only; never secrets) in `useAppPreferences.js`, validated against `/api/models` on load, and surfaced `modelSelectionNotice` if a previously saved model became unavailable.
- Upgraded `Header.jsx` model dropdown with:
  - Compact `↻ Refresh` toolbar button and empty-state `Retry` button.
  - Verified capability hints (`Vision`, `Search`, `Tools`, `Stream`, `Reasoning`, context window like `128K ctx`) with accessible tooltips showing exact model ID and verified capabilities.
  - Non-blocking notice banner when a saved selection falls back to Smart Auto AI.
  - Disabled/non-selectable styling and clear availability reasons for unconfigured or unavailable providers/models.

---

## 4. Verification Results
- **Targeted model & architecture tests (`phase65ModelSelection.test.js`, `phase211ModelsEndpoint.test.js`, `modelRouter.test.js`, `phase62FrontendBaseline.test.js`):** 26 passed, 0 failed.
- **Full repository test suite (`npm test`):** **387 passed, 0 failed, 1 skipped** (388 total; 1 pre-existing Docker skip).
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Vite production build (`npm run build`):** Succeeded cleanly (613 modules transformed).

---

## 5. Known Limitations
- In `NODE_ENV=test` or `MODEL_DISCOVERY_MODE=static`, `/api/models` uses `buildModelsCatalog()` (configuration + adapter + circuit-breaker health) without external network calls; in dev/prod live discovery mode, `modelDiscoveryRegistry` caches live-validated models for 15 minutes and exposes admin-only `/api/models/refresh`.
