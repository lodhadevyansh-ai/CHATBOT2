# Phase 2.12 Implementation Report — Translation Improvements

**Date:** 2026-12-13
**Scope:** Phase 2.12 only (`UPGRADE_ROADMAP.md` — Native LLM output language + bounded `/translate` on-demand message translation)
**Fixes:** AI-05, SEC-26

---

## 1. Phase Objective

Consolidate chat response language onto **one primary mechanism** (native LLM output language), keep `POST /api/chat/translate` exclusively for on-demand message translation, bound translation concurrency and queue size, preserve original messages without overwriting them, and evaluate official translation API availability.

---

## 2. Previous Translation Architecture

- `server/services/aiService.js` ran **both** a native LLM language prompt AND a post-hoc `translateText(aiResult, targetLanguage)` call on non-streamed responses.
- `server/services/translationService.js` used unbounded `Promise.all` across chunks and paragraphs (SEC-26), imported `node-fetch` instead of `fetchWithTimeout`, lacked language validation, lacked caching, and silently returned untranslated text on upstream errors.
- `src/App.jsx` overwrote `m.message` in `chatMessages` during on-demand translation and had no per-message target language selector or error display.

---

## 3. Selected Primary Mechanism & Native LLM Implementation

- **Primary mechanism:** Native LLM output language via `getLanguageSystemInstruction(langCode)` injected into `server/ai/contextBuilder.js`'s trusted `system` prompt (strictly separated from untrusted user/memory/document content).
- Removed the redundant post-hoc `translateText(...)` call from `server/services/aiService.js`.
- Both `POST /api/chat/generate` and `POST /api/chat/generate/stream` validate `targetLanguage` / `language` against the canonical 16-language list (`en`, `hi`, `es`, `fr`, `de`, `zh`, `ja`, `ar`, `ru`, `pt`, `it`, `ko`, `nl`, `tr`, `pl`, `bn`, plus `'auto'`) and reject invalid language codes with HTTP `400`.
- Instruction explicitly directs the model to respond natively in the requested language unless the user asks for another language, while preserving code blocks, identifiers, URLs, JSON keys, and mathematical notation.

---

## 4. On-Demand `/api/chat/translate` Implementation

- Preserved `POST /api/chat/translate` behind `requireAuth` + `aiLimiter` + `validateBody`.
- Validates `text` (non-empty, max 20,000 chars), `targetLanguage` (strictly validated, `allowAuto: false`), and optional `sourceLanguage` (`allowAuto: true`).
- Short-circuits identical source and target languages (`unchanged: true`, zero external calls).
- Protects fenced code blocks (` ```...``` `), inline code spans (`` `...` ``), and HTTP/HTTPS URLs from translation corruption.
- Returns `{ translatedText, originalText, sourceLanguage, targetLanguage, cached, unchanged, provider }` without mutating any stored `Message` document.
- Returns structured `400`, `502`, `503`, or `504` errors without exposing secrets or upstream internals.

---

## 5. Official Translation API Evaluation & Integration Status

- Audited `.env.example` and `server/config/index.js`: **no official paid translation API** (such as Google Cloud Translate or DeepL) is currently configured.
- Per Phase 2.12 rules, no mandatory paid dependency was added and no false claim of official API integration is made. The existing free GTX + MyMemory engine is preserved behind `fetchWithTimeout`, bounded concurrency, and structured error handling; an official API can be plugged in via `createTranslationService({ fetchImpl })` or an env-gated adapter when credentials are configured.

---

## 6. Concurrency, Queue, Timeout & Cancellation Strategy

- Implemented a **process-local** bounded concurrency limiter (`createConcurrencyLimiter`) in `server/services/translationService.js`:
  - `maxConcurrent`: **3** (default, configurable)
  - `maxQueueSize`: **10** (default, configurable)
  - Excess requests beyond `maxQueueSize` are rejected immediately with HTTP `503` (`TRANSLATION_QUEUE_FULL`).
  - Within each translation request, chunks execute sequentially inside the acquired slot (eliminating unbounded `Promise.all` fan-out).
  - Slots are always released in `finally` on completion, provider error, timeout (`fetchWithTimeout`, 6000ms default), or HTTP disconnect (`AbortController` wired to `res.on('close')` and `req.on('aborted')`).
  - Queued requests cancelled via `AbortSignal` are immediately evicted from the wait queue.

---

## 7. Caching Strategy

- Implemented a bounded, TTL-enforced, **user-scoped** in-memory cache (`createTranslationCache`):
  - `cacheMaxEntries`: **200** (LRU eviction)
  - `cacheTtlMs`: **10 minutes**
  - Cache key: `userId | sourceLanguage | targetLanguage | engineVersion | sha256(text)`
  - Strictly scoped per authenticated `userId` (private user content is never shared across users; unauthenticated calls bypass cache).
  - Failed translations are never cached.

---

## 8. Frontend Changes

- Updated `src/App.jsx` and `src/App.css`:
  - Replaced destructive `originalMessagesMap` overwriting with `translatedMessagesMap` (`{ [msgId]: { text, targetLanguage, error } }`), rendering translations in a separate panel below the untouched original message with a **Show Original Only** button.
  - Added a compact per-message target language `<select>` next to the Translate button.
  - Guarded `handleTranslateMessage` against duplicate clicks while `translatingMsgId === msgId`.
  - Preserved `selectedLanguage` response-language selection across both streaming and non-streaming chat requests.

---

## 9. Security & Privacy Checks

- Language codes validated server-side on `/generate`, `/generate/stream`, and `/translate`.
- Input length bounded to 20,000 characters on `/translate`.
- `requireAuth` and `aiLimiter` preserved on `/translate`; user identity derived strictly from JWT (`req.user.id`).
- User-scoped SHA-256 cache prevents cross-user data leakage.
- No secrets or raw upstream error bodies are returned to clients.

---

## 10. Files Created & Modified

### Created
- `tests/phase212Translation.test.js`
- `docs/PHASE_2_12_IMPLEMENTATION_REPORT.md`

### Modified
- `server/services/translationService.js`
- `server/services/aiService.js`
- `server/routes/chat.js`
- `src/App.jsx`
- `src/App.css`
- `UPGRADE_ROADMAP.md`

---

## 11. Verification Results

All tests ran with mocked fetch/providers — **zero live AI or translation API calls were made**.

| Command | Result |
|---|---|
| `node --test tests/phase212Translation.test.js` | **4 passed, 0 failed, 0 skipped** (5 suites) |
| `npm test` | **170 passed, 0 failed, 0 skipped** (59 suites across 21 test files, including Phase 2.9, 2.10, and 2.11 regressions) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (91 modules transformed, built in 1.48s) |
| `git diff --check` | **PASS** (exit code 0) |

---

## 12. Known Limitations

- Concurrency limits and translation cache are **process-local** (suitable for single-instance Node.js deployment; multi-instance horizontal scaling would require a shared store in a later phase).
- No official paid translation API (Google Cloud Translate / DeepL) is configured yet; on-demand `/translate` uses the existing free GTX/MyMemory fallback behind bounded concurrency and timeouts.
- Phase 3 was not started.
