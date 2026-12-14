# Phase 3.4 Implementation Report — Memory Embeddings & Relevance-Ranked Retrieval (Top-k)

**Date:** 2026-12-14
**Scope:** Phase 3.4 only (`UPGRADE_ROADMAP.md` — Embeddings for memories via existing Gemini/OpenAI keys + relevance-ranked top-k retrieval replacing all-memory injection)

---

## 1. Existing Architecture Discovered

- `server/services/aiService.js` previously called `getUserMemories(userId)` and injected **all** stored memories for the user into `contextBuilder.js`, updating `lastUsedAt` for every memory on every chat turn.
- `server/models/Memory.js` stored `key`, `value`, `category`, `rawText`, `source`, `confidence`, and `lastUsedAt`, with no vector embedding fields.
- Existing provider credentials (`OPENAI_API_KEY` and `GEMINI_API_KEY`) were already centrally managed in `server/config/index.js`, and `server/utils/fetchWithTimeout.js` + `server/ai/errors.js` provided timeout, abort, and secret-redaction primitives.

---

## 2. Embedding Service (`server/services/embeddingService.js`)

Integrated REST embedding support for the existing **OpenAI** and **Google Gemini** credentials without introducing new frameworks or external vector databases:

| Provider | Default Model | Expected Dimensions | Endpoint |
|---|---|---:|---|
| `openai` | `text-embedding-3-small` | 1536 | `https://api.openai.com/v1/embeddings` |
| `gemini` | `text-embedding-004` | 768 | `https://generativelanguage.googleapis.com/v1beta/models/{model}:embedContent` |

- Configurable via `.env.example` / `server/config/index.js`: `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_TIMEOUT_MS` (default `8000`), `MEMORY_RETRIEVAL_TOP_K` (default `5`, max `20`), `MEMORY_MIN_SIMILARITY` (default `0.25`).
- Never silently switches providers (ensuring query vectors and stored memory vectors remain in the same vector space).
- Validates returned vectors (`validateVector`: non-empty finite numeric array, non-zero norm, exact dimension match when known).
- Maps `401`/`403` → `AUTH_ERROR`, `429` → `RATE_LIMIT`, timeout/abort → `TIMEOUT`/`ABORTED`, malformed/wrong-dim → `INVALID_EMBEDDING_VECTOR`, always redacting API keys.

---

## 3. Memory Schema & Lifecycle Integration

### Schema Changes (`server/models/Memory.js`)
Added optional, backward-compatible fields while keeping all Phase 3.3 provenance fields (`source`, `confidence`, `lastUsedAt`) intact:
- `embedding`: `[Number]` with **`select: false`** (never returned by ordinary queries or API responses).
- `embeddingModel`: `String | null`
- `embeddingProvider`: `String | null`
- `embeddingUpdatedAt`: `Date | null`
- `embeddingTextHash`: `String | null` (SHA-256 of canonical `${category}: ${key} = ${value}`)

### Lifecycle (`server/services/memoryService.js`, `server/repositories/MemoryRepo.js`)
- **Save (`saveMemory`)**: Persists memory first, then generates and stores its embedding via `syncMemoryEmbedding` (non-fatal if provider is unavailable/down). Unconfirmed pending candidates (`stagePendingMemories`) and rejected candidates never trigger embedding calls.
- **Edit (`updateMemory`)**: Compares SHA-256 hash of canonical embedding text; unchanged edits skip redundant regeneration. Changed edits immediately invalidate the stale vector (`clearEmbeddingForUser`) and regenerate without modifying provenance (`source`, `confidence`, `lastUsedAt`).
- **API safety**: `formatMemoryDoc` explicitly excludes `embedding` and `embeddingTextHash`.

---

## 4. Backfill Script (`server/scripts/backfillMemoryEmbeddings.js`)

Command:
```bash
npm run backfill:memory-embeddings
# Options: --dry-run --batch-size=20 --concurrency=2 --max-retries=2 --after-id=<objectId>
```

- Uses cursor-based pagination (`_id > afterId`) via `MemoryRepo.findBatchMissingEmbeddings` — never loads all users' memories into RAM at once.
- Bounded batch size (`default 20`, max `100`), bounded concurrency (`default 2`, max `10`), and bounded retries (`default 2`, skips retries on auth errors).
- Skips records that already have valid embeddings for the active `(provider, model)` and never modifies memory content or logs private values.

---

## 5. Relevance-Ranked Top-k Retrieval & Context Integration

- Implemented `rankMemoriesBySimilarity` and `retrieveRelevantMemories(userId, query, options)` in `server/services/memoryService.js`:
  - Strictly scoped to `userId` (`MemoryRepo.listForRetrievalByUser(userId, { limit: 500 })`).
  - Generates query embedding once per turn, excludes missing/invalid/zero-norm vectors and vectors from incompatible `(provider, model, dimensions)`, ranks by cosine similarity (`score >= minSimilarity`, default `0.25`), applies deterministic tie-breaking (`score DESC → updatedAt DESC → _id DESC`), and slices `topK` (`default 5`, max `20`).
- Updated `server/services/aiService.js`:
  - Replaced all-memory `getUserMemories(userId)` injection with `retrieveRelevantMemories(userId, prompt, { signal })`.
  - Updates `lastUsedAt` (`markMemoriesUsed`) **only** for the top-k memories actually selected for context.
  - Preserves `<untrusted_memory>` delimiting in `contextBuilder.js`, streaming, non-streaming, cancellation, provider routing, and atomic persistence.
- **Bounded Fallback**: When embedding retrieval fails, is unconfigured, or no compatible vectors exist yet, chat continues normally using a tightly bounded fallback (`fallbackLimit = Math.min(topK, 3)` most recent memories) — never silently injecting all stored memories.

---

## 6. Deterministic Retrieval Evaluation (`npm run test:memory-retrieval-eval`)

Evaluated on the **unchanged Phase 3.1 positive gold corpus** (21 memories, 9 queries including 1 unrelated general query, `minSimilarity = 0.25`) using **deterministic synthetic/mock vectors** (`tests/evaluateMemoryRetrieval.js`):

| Top-k | Recall@k | Precision@k | Unrelated Leaks |
|---|---:|---:|---:|
| `k = 1` | **100.00%** | **100.00%** | **0** |
| `k = 3` | **95.83%** | **85.42%** | **0** |
| `k = 5` | **95.83%** | **84.38%** | **0** |

*\*Explicitly a synthetic/mock-vector offline evaluation — NOT a measurement of live paid OpenAI/Gemini embedding quality.*

---

## 7. Files Created & Modified

### Created
- `server/services/embeddingService.js`
- `server/scripts/backfillMemoryEmbeddings.js`
- `tests/evaluateMemoryRetrieval.js`
- `tests/phase34MemoryEmbeddings.test.js`
- `docs/PHASE_3_4_IMPLEMENTATION_REPORT.md`

### Modified
- `server/config/index.js`
- `.env.example`
- `server/models/Memory.js`
- `server/repositories/MemoryRepo.js`
- `server/services/memoryService.js`
- `server/services/aiService.js`
- `package.json`
- `UPGRADE_ROADMAP.md`

---

## 8. Verification Results

| Command | Result |
|---|---|
| `node --test tests/phase34MemoryEmbeddings.test.js` | **6 passed, 0 failed, 0 skipped** (5 suites) |
| `npm run test:memory-eval` | **PASS** (Phase 3.1 baseline intact: 40 examples, P=34.62%, R=42.86%, F1=38.30%) |
| `npm run test:memory-retrieval-eval` | **PASS** (Synthetic-vector eval: R@1=100%, P@1=100%, R@3=95.83%, P@3=85.42%, 0 unrelated leaks) |
| `npm test` | **194 passed, 0 failed, 0 skipped** (75 suites across 25 test files) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (91 modules transformed, built in 5.25s) |
| `git diff --check` | **PASS** (exit code 0) |

---

## 9. Known Limitations

- Cosine similarity runs in-process over a bounded per-user slice (`limit = 500` memories per user), which is fast and dependency-free at personal scale; very large multi-thousand-memory accounts would require an indexed vector store in a later phase.
- Changing `EMBEDDING_PROVIDER` or `EMBEDDING_MODEL` requires running `npm run backfill:memory-embeddings` so stored vectors match the new model space.
- Phase 3.5+ (document ingestion, chunking, vector search for documents, RAG, citations) was intentionally not implemented.
