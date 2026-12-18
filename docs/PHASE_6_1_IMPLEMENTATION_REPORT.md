# Phase 6.1 — Centralized Frontend API Client Implementation Report

## 1. Summary

Implemented a single, reusable frontend HTTP API client in `src/api/client.js` (zero new dependencies) and migrated **all 46 backend HTTP API calls** across `src/App.jsx`, `src/components/*`, and `src/utils/*` to use it.

---

## 2. Initial Frontend Audit Findings

Before Phase 6.1, direct `fetch()` calls were scattered across 16 frontend files (48 total call sites: 46 backend `/api/*` endpoints and 2 external image-download Blob fetches):

- Duplicated `Authorization: Bearer ${token}` header assembly in every modal and handler.
- Inconsistent JSON vs non-JSON error handling (some callers assumed JSON, others threw raw text or ignored status codes).
- No centralized HTTP `401` expired-session handling — expired tokens failed silently across components without clearing auth state or prompting re-login.
- Hardcoded relative `/api/...` paths with no `VITE_API_BASE_URL` configuration support for standalone/production frontend deployments.

---

## 3. Centralized API Client Architecture (`src/api/client.js`)

- **Base URL (`VITE_API_BASE_URL`):**
  - `resolveApiBaseUrl()` and `buildApiUrl()` read `import.meta.env.VITE_API_BASE_URL` (default `""`, preserving Vite's `/api` dev proxy in `vite.config.js`).
  - Normalizes trailing slashes and prevents duplicated `/api/api/...` prefixes.
  - Documented as an empty public placeholder in `.env.example` (zero secrets in `VITE_*` variables).
- **JWT Authentication:**
  - Reuses the existing `localStorage` key (`chatbot_token`) via `getStoredAuthToken()` / `clearStoredAuthToken()` — no duplicate token store or auth context.
  - Supports explicit `token` overrides (account switching), automatic token attachment, and `auth: false` for public endpoints (`/api/auth/login`, `/signup`, `/forgot-password`, `/reset-password`).
- **Centralized HTTP 401 Handling:**
  - Distinguishes genuinely expired authenticated sessions (Bearer token was sent on a non-public endpoint) from public login/signup failures and unauthenticated guest requests.
  - Deduplicates concurrent `401` responses per expired token so parallel requests trigger session cleanup and login modal opening **only once** (preventing redirect loops).
  - Registered once in `src/App.jsx` via `api.setUnauthorizedHandler(...)` and reset on re-login via `api.resetUnauthorizedGuard()`.
- **Normalized Error Model (`ApiError`):**
  - Consistent `{ name: 'ApiError', status, code, message, details, isNetworkError, isTimeout, isAborted }`.
  - Handles JSON errors, non-JSON/HTML errors (never leaks raw HTML or stack traces), malformed JSON, network failures, `AbortSignal` cancellation, and optional `timeoutMs`.
- **Special Request Types:**
  - **JSON:** Auto-serializes plain object bodies and sets `Content-Type: application/json`; handles `204 No Content` as `null`.
  - **FormData:** Leaves `FormData` untouched and deletes any manual `Content-Type` header so the browser generates the multipart boundary (used by document uploads and voice audio transcription).
  - **Blob (`api.blob`):** Validates HTTP status, extracts `Content-Disposition` filename when present, and returns `{ blob, response, headers, filename }` (used by analytics CSV/JSON export and server TTS playback).
  - **SSE Streaming (`api.stream`):** Integrated into `src/utils/streamChat.js` without buffering the `ReadableStream`, preserving incremental token rendering, `AbortController` Stop cancellation, progress/research/confirmation events, and automatic non-streaming fallback.
  - **Socket.IO:** Left untouched in `src/socket.js` as required.

---

## 4. Files Migrated

- **New:** `src/api/client.js`, `tests/apiClient.test.js`, `docs/PHASE_6_1_IMPLEMENTATION_REPORT.md`
- **Config:** `.env.example` (added `VITE_API_BASE_URL=`)
- **Application & Components (35 calls migrated):**
  - `src/App.jsx` (15 calls + centralized 401 handler registration)
  - `src/components/AnalyticsDashboardModal.jsx` (3 calls, including Blob export)
  - `src/components/AuthModal.jsx` (4 public auth calls with `auth: false`)
  - `src/components/CodeAssistantModal.jsx` (3 calls, including `AbortController` execution cancel)
  - `src/components/DeleteAccountModal.jsx` (1 call)
  - `src/components/DocumentLibrary.jsx` (6 calls, including `FormData` upload)
  - `src/components/GlobalSearchModal.jsx` (1 call)
  - `src/components/VoiceAssistantControls.jsx` (2 calls)
- **Utilities (11 calls migrated while preserving `fetchImpl` test injection):**
  - `src/utils/streamChat.js` (SSE stream + fallback)
  - `src/utils/modelsApi.js`
  - `src/utils/agentProfiles.js`
  - `src/utils/voiceState.js` (FormData STT + Blob TTS + status)
  - `src/utils/confirmationState.js`
  - `src/utils/promptMigration.js`
  - `src/utils/researchProgressState.js`
  - `src/utils/toolTraceState.js`

---

## 5. Remaining Direct `fetch()` Calls in `src/`

Only **2** intentional direct `fetch()` calls remain across all of `src/`:

1. `src/App.jsx:495` — `fetch(url)` (downloads external/generated image URL as a Blob for the user's Save Image action).
2. `src/App.jsx:595` — `fetch(imageData.url)` (downloads lightbox image URL as a Blob for the user's Download button).

Both fetch arbitrary image URLs (e.g., Pollinations / external CDN URLs) rather than backend `/api/*` endpoints and intentionally do not attach backend JWT credentials.

---

## 6. Verification

- `node --test tests/apiClient.test.js`: **6 passed, 0 failed** (covers Base URL, auth lifecycle, all HTTP statuses 200/201/204/400/401/403/404/429/500, 401 deduplication & public-path exclusion, network/malformed/timeout/abort errors, FormData, Blob, and SSE streaming + cancellation).
- `npm run lint`: **0 errors, 0 warnings**.
- `npm run build`: **Passed** (`vite build`, 106 modules).
- `npm test`: **349 passed, 0 failed, 1 skipped** (opt-in real-Docker test) across 135 suites.
