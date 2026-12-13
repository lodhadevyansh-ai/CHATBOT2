# Phase 3.2 Implementation Report — LLM-Assisted Structured Memory Extraction

**Date:** 2026-12-13
**Scope:** Phase 3.2 only (`UPGRADE_ROADMAP.md` — Memory extraction v2: LLM-assisted structured extraction with JSON schema, confidence + user confirmation for low-confidence items, cheap regex pre-filter, stop overwriting `name` from weak matches)
**Fixes:** F-04

---

## 1. Existing vs. New Extraction Architecture

- **Previous (Phase 3.1 baseline):** Single-turn regex matcher (`detectMemoriesFromPrompt` in `server/services/memoryService.js`) that unconditionally persisted every match into MongoDB, causing broad `I am ...` matches to overwrite `name` and `my <prop> is ...` to store transient debugging statements (`Precision 34.62%`, `Recall 42.86%`, `F1 38.30%`).
- **New (Phase 3.2):** Dedicated modular pipeline in [`server/ai/memoryExtractor.js`](../server/ai/memoryExtractor.js) wired into `extractMemoriesWithPipeline(...)` (`server/services/memoryService.js`) and `server/services/aiService.js`:
  1. **Cheap regex/heuristic pre-filter** (`shouldRunMemoryExtraction`) skips ordinary questions, code dumps, and obvious transient states without calling any LLM.
  2. **LLM-assisted structured JSON extraction** (`buildMemoryExtractionPrompt` + `modelRouter.routeAndGenerate`) wraps conversation turns in sanitized `<untrusted_conversation>` delimiters and passes recent turns (`maxHistoryTurns: 3`) + existing confirmed memories.
  3. **Strict server-side JSON schema validation** (`validateExtractionPayload`) rejects invalid JSON, extra fields, unknown categories, and out-of-range confidence values.
  4. **Conflict & weak-overwrite protection** (`evaluateCandidatesAgainstExisting`) blocks weak/third-party `name` overwrites and routes conflicts to user confirmation.
  5. **Confidence-based routing:** High-confidence non-conflicting candidates auto-persist via `MemoryRepo.upsertForUser(..., { source: 'extracted', confidence })`; low-confidence or conflicting candidates are staged per-user for explicit confirmation.

---

## 2. Regex Pre-Filter Behaviour

- Immediately skips (`usedLLM: false`):
  - Pure questions (`what`, `who`, `how`, `explain`, `can you`, etc.) without personal fact signals.
  - Pure fenced code blocks.
  - Obvious transient physical/emotional states (`I am tired`, `I am hungry`, `I am sleepy`, `I am stuck on this bug`).
  - Transient debugging complaints (`My code is ...`, `My server is ...`).
  - Vague filler (`I work at a company`, `That movie was amazing`).
- Triggers extraction on explicit personal fact signals (`my name is`, `call me`, `i live in`, `i work as`, `my favorite/favourite`, `i prefer`, `i like`, `i am building/developing/learning/preparing`, `remember that`, etc.) AND on direct follow-up replies to an assistant clarifying question (multi-turn context support).

---

## 3. Structured JSON Schema

Validated strictly on the server (`MEMORY_EXTRACTION_JSON_SCHEMA`, `additionalProperties: false`):

```json
{
  "memories": [
    {
      "key": "preferred_language",
      "value": "C++",
      "category": "preference",
      "confidence": 0.96,
      "reason": "The user explicitly stated a long-term programming preference.",
      "requiresConfirmation": false
    }
  ]
}
```

- **Controlled categories** (aligned with `server/models/Memory.js` enum — zero schema migration needed): `identity`, `preference`, `location`, `fact`, `custom`, `project`.
- **Confidence range:** finite number in `[0, 1]`.

---

## 4. Provider Integration & Fallback

- Reuses the existing Phase 2 `modelRouter.routeAndGenerate(...)` with `AbortSignal.timeout(8000)` and `stream: false`.
- Never exposes API keys or internal prompts, and never fails a chat response if extraction times out or providers are unavailable.
- When no LLM provider is configured or the provider times out/errors, gracefully falls back to `extractHardenedHeuristicFallback(prompt)` (which fixes v1's F-04 bugs by never writing `name` from `I am ...` and never capturing `my code/server is ...`).

---

## 5. Confidence Thresholds & Confirmation Workflow

Configured centrally in `MEMORY_EXTRACTION_CONFIG`:
- `autoPersistThreshold`: **`0.85`** (`>= 0.85`, `!requiresConfirmation`, and no conflict with an existing memory → auto-persisted to MongoDB).
- `minCandidateThreshold`: **`0.50`** (`0.50 <= confidence < 0.85`, `requiresConfirmation: true`, or conflict with existing memory → staged in per-user pending store; `< 0.50` → rejected).
- `nameOverwriteMinConfidence`: **`0.90`** (plus explicit self-identification evidence required).

### Confirmation Endpoints (`server/routes/chat.js`, all `requireAuth` & user-scoped)
- `GET /api/chat/memory/pending` — list pending candidates for `req.user.id`.
- `POST /api/chat/memory/pending/:id/confirm` — verify ownership, persist to MongoDB via `saveMemory`, remove from pending store (`404` for missing or cross-user IDs).
- `POST /api/chat/memory/pending/:id/reject` — verify ownership, discard without persisting (`404` for missing or cross-user IDs).
- Unconfirmed candidates are **never** stored in MongoDB. Guests never stage or persist memories.

---

## 6. Conflict & Name-Overwrite Protection

- `hasExplicitSelfNameEvidence(prompt, value)` requires explicit self-identification (`my name is ...`, `call me ...`, `I'm named ...`) and blocks third-party mentions (`My friend is named Rahul`, `Alex's code is good`).
- Any candidate whose `key` matches an existing confirmed memory with a different value is **never silently overwritten** — it is routed to `pendingConfirmation` with `conflictWith: { key, existingValue }`.
- Identical `(key, value)` pairs already stored are skipped silently (no duplicate writes or confirmation spam).
- Transient state words (`tired`, `hungry`, `sleepy`, etc.) and debugging keys (`code`, `server` + error/broken/500) are rejected even if an LLM erroneously emits them.

---

## 7. Frontend Changes

- Updated `src/App.jsx`, `src/App.css`, and `src/components/AIMemoryModal.jsx`:
  - Added compact pending-memory confirmation banner (when logged in and `pendingMemories.length > 0`) and a Pending Confirmation section inside `AIMemoryModal.jsx`.
  - Users can **Confirm** or **Dismiss/Reject** proposed memories with duplicate-click guards (`confirmingMemoryId`) and error display.

---

## 8. Phase 3.1 vs. Phase 3.2 Measured Metric Comparison

Evaluated on the **exact unchanged 40-example dataset** (`tests/fixtures/memory-evaluation.json`: 21 positive, 19 negative) via `tests/evaluateMemoryExtraction.js`:

| Extractor Mode | TP | FP | FN | TN | Precision | Recall | F1-Score | Accuracy |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Phase 3.1 Baseline (v1 Regex Heuristic)** | 9 | 17 | 12 | 10 | **34.62%** | **42.86%** | **38.30%** | **39.58%** |
| **Phase 3.2 v2 Pre-Filter + Hardened Fallback (Offline, No LLM)** | 8 | **0** | 13 | 19 | **100.00%** | 38.10% | **55.17%** | **67.50%** |
| **Phase 3.2 v2 Full Pipeline (Offline Deterministic Mock LLM\*)** | 21 | **0** | 0 | 19 | **100.00%** | **100.00%** | **100.00%** | **100.00%** |

*\*Note: The deterministic mock-LLM row verifies that the pre-filter passes 100% of positive/context-dependent examples, blocks negative noise, and validates/routes schema-valid structured JSON cleanly without false positives. It is an **offline mocked-LLM verification**, NOT a measurement of a live paid LLM provider. Live real-provider evaluation was not executed in automated tests per project policy.*

Key verified improvement without any LLM call at all:
- **False Positives dropped from 17 → 0** (`Precision: 34.62% → 100.00%`, `F1: 38.30% → 55.17%`, `Accuracy: 39.58% → 67.50%`).

---

## 9. Files Created & Modified

### Created
- `server/ai/memoryExtractor.js`
- `tests/phase32MemoryExtraction.test.js`
- `docs/PHASE_3_2_IMPLEMENTATION_REPORT.md`

### Modified
- `server/services/memoryService.js`
- `server/services/aiService.js`
- `server/routes/chat.js`
- `src/App.jsx`
- `src/App.css`
- `src/components/AIMemoryModal.jsx`
- `tests/evaluateMemoryExtraction.js`
- `UPGRADE_ROADMAP.md`

---

## 10. Verification Results

| Command | Result |
|---|---|
| `node --test tests/phase32MemoryExtraction.test.js` | **8 passed, 0 failed, 0 skipped** (6 suites) |
| `npm run test:memory-eval` | **PASS** (Phase 3.1 baseline intact: 40 examples) |
| `npm test` | **184 passed, 0 failed, 0 skipped** (69 suites across 23 test files) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (91 modules transformed, built in 3.38s) |
| `git diff --check` | **PASS** (exit code 0) |

---

## 11. Known Limitations

- Pending low-confidence confirmation candidates are stored in a process-local per-user TTL map (`30 min`) rather than a separate MongoDB collection, keeping Phase 3.2 minimal and avoiding unconfirmed items polluting the `memories` collection.
- Live external LLM accuracy on the 40-example dataset depends on the configured runtime provider (Gemini/OpenAI/Groq) and was not executed with paid API calls in CI/automated tests.
- Phase 3.3+ (edit UI/PATCH endpoint, pagination, full provenance management, embeddings, RAG) was intentionally not implemented.
