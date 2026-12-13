# CHATBOT2-MAIN — PHASE 2.6 IMPLEMENTATION REPORT

**Date:** 2026-12-13  
**Phase:** Phase 2.6 — Persist Usage, Latency, Provider & Fallback Metadata as `AnalyticsEvent` / `Message.usage` (`UPGRADE_ROADMAP.md`, fixes `F-06`, `AI-06`)  
**External API Calls / Credits Used:** **NONE** (100% offline mocked HTTP & ephemeral MongoDB tests)

---

## 1. Phase Objective

Persist actual provider, model, token usage, elapsed latency, and fallback metadata for every AI generation into MongoDB (`AnalyticsEvent` and assistant `Message.usage`), ensure idempotent/fault-tolerant analytics persistence, and update analytics aggregation to report accurate provider, model, token, latency, and fallback metrics while preserving strict per-user isolation and admin RBAC.

---

## 2. Architecture & Implementation Details

- **Usage Tracking Flow (`POST /api/chat/generate`):**
  1. Generates a unique `generationId` (`crypto.randomUUID()`) and records `startTime = Date.now()`.
  2. Executes `generateAIResponse(...)` (reusing Phase 2.5's `{ provider, model, usage, fallbackFrom }` output).
  3. Computes actual `latencyMs = Math.max(0, Date.now() - startTime)` and determines success (`Boolean(actualProvider)`).
  4. When an authenticated user passes `conversationId`, persists the user + assistant `Message` pair once via `MessageRepo.create(...)`, attaching `provider`, `model`, `fallbackFrom`, `generationId`, `latencyMs`, and `usage` directly to the assistant message (zero duplicate messages).
  5. Safely awaits `analyticsService.trackGeneration(...)` via `AnalyticsEventRepo.record(...)`; catches any DB write errors internally so analytics failures never break a successful chat generation.
  6. Also accepts optional validated usage metadata on `POST /api/chat/conversations/:id/messages` for two-step client flows and exposes metadata cleanly in `buildQAPairs` without breaking historical messages.
- **No Fabricated Token Usage:** Both `AnalyticsEventRepo.normalizeAnalyticsUsage` and `MessageRepo.normalizeMessageUsage` store unavailable token counts as `null` (deriving `total` only when both `prompt` and `completion` are finite non-negative numbers).
- **Idempotency:** `AnalyticsEvent.generationId` has a unique sparse index (`{ generationId: 1 }, { unique: true, sparse: true }`); duplicate `generationId` writes catch `E11000` and return the existing record without double-counting.

---

## 3. Files Created & Modified

- **Created:** `tests/phase26UsageAnalytics.test.js` (6 integration tests covering categories A–F against real ephemeral MongoDB 8.3)
- **Created:** `docs/PHASE_2_6_IMPLEMENTATION_REPORT.md` (this report)
- **Modified:** `server/models/AnalyticsEvent.js` — added optional `conversationId`, `messageId`, `generationId` (unique sparse index), `requestType`, `fallbackFrom`, `usage` (`promptTokens`, `completionTokens`, `totalTokens`), and `{ provider: 1, createdAt: -1 }` index.
- **Modified:** `server/models/Message.js` — updated `usage` sub-schema to nullable `{ prompt, completion, total }` (default `null`, no fabricated zeros) and added optional `fallbackFrom` and `generationId`.
- **Modified:** `server/repositories/AnalyticsEventRepo.js` — added `normalizeAnalyticsUsage`, `generationId` `E11000` deduplication, `findByGenerationId`, and user-scoped `queryByUser`.
- **Modified:** `server/repositories/MessageRepo.js` — added `normalizeMessageUsage` and support for `fallbackFrom` / `generationId`.
- **Modified:** `server/services/analyticsService.js` — added `trackGeneration`, `aggregateAnalyticsEvents`, `getUserUsage`, and updated `getDashboardData` with `totalGenerations`, `failedGenerations`, `providerUsage`, `modelUsage`, `tokenUsage`, `avgLatencyMs`, `fallbackStats`, and token/fallback `timeline`.
- **Modified:** `server/routes/chat.js` — wired `generationId`, actual provider/model/usage/fallback/latency persistence, optional single-pass `conversationId` persistence on `/generate`, metadata support on `/conversations/:id/messages`, and user-scoped `GET /api/chat/usage`.
- **Modified:** `server/middleware/validate.js` — added `number` and `object` field validation branches.
- **Modified:** `UPGRADE_ROADMAP.md` — marked task `2.6` complete (`✅`).

---

## 4. Security & Privacy Verification

- User IDs are derived strictly from JWT `req.user.id`; `GET /api/chat/usage` ignores any client-supplied `userId` query parameter and returns only the authenticated user's own events.
- Global `/api/analytics/*` endpoints remain strictly protected by `requireAuth` + `requireAdmin` (`403` for non-admins).
- No API keys, prompts, or message contents are stored in `AnalyticsEvent`.

---

## 5. Verification Commands & Actual Results

| Command | Exit Code | Result |
|---|---:|---|
| `node --test tests/phase26UsageAnalytics.test.js` | `0` | **6 passed, 0 failed, 0 skipped** (real ephemeral MongoDB 8.3) |
| `node --test tests/phase25Reliability.test.js tests/modelRouter.test.js` | `0` | **18 passed, 0 failed, 0 skipped** |
| `npm test` (`node tests/run-tests.js`) | `0` | **123 passed, 0 failed, 0 skipped** (34 suites across 15 test files; +6 tests over Phase 2.5 baseline of 117 passed) |
| `npm run lint` (`eslint .`) | `0` | **0 errors, 0 warnings** |
| `npm run build` (`vite build`) | `0` | **89 modules transformed, built in 1.39s** |
| `git diff --check` | `0` | **Clean** |

---

## 6. Known Limitations & Confirmations

- **Limitations:** Full atomic server-side persistence removing the React client's second message upload is scheduled for **Phase 2.10**; in the meantime, both single-pass (`conversationId` on `/generate`) and two-step (`/conversations/:id/messages`) persistence preserve usage metadata cleanly without creating duplicates.
- **Zero real AI calls or credits used:** Confirmed — all 123 tests ran 100% offline with mocked `globalThis.fetch` and synthetic test keys.
- **Production behaviour change:** Additive and backward-compatible — `POST /api/chat/generate` now records actual provider/model/usage/latency/fallback in MongoDB and returns `generationId` and `latencyMs` alongside existing fields; `GET /api/chat/usage` provides per-user usage; global `/api/analytics/overview` includes accurate `providerUsage`, `tokenUsage`, `fallbackStats`, `totalGenerations`, `failedGenerations`, and `avgLatencyMs`.
