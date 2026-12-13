# Phase 3.1 Baseline Report — Labelled Memory Evaluation Test Set

**Date:** 2026-12-13
**Scope:** Phase 3.1 only (`UPGRADE_ROADMAP.md` — Build a labelled memory test set as the quality baseline for Phase 3.2)
**Fixes / Baselines:** F-04

---

## 1. Objective & Scope

Establish an honest, reproducible quality baseline for the existing heuristic memory extractor (`server/services/memoryService.js`) before implementing Memory Extraction v2 in Phase 3.2.

- **No changes** were made to the memory extraction heuristics, regexes, stop-word list, or persistence logic.
- A minimal pure test seam (`detectMemoriesFromPrompt(prompt)`) was extracted from `extractMemoriesFromPrompt(prompt, userId)` with 100% identical detection behavior so evaluation runs deterministically without MongoDB or external AI API calls.

---

## 2. Existing Memory Extraction Mechanism

`server/services/memoryService.js` runs 6 sequential regex/heuristic pattern groups over a single user prompt string:
1. **Name / Identity (`namePatterns`)**: `my name is ...`, `call me ...`, `i'm ...`, `i am ...` filtered by a 16-word `stopNames` list (`fine`, `good`, `happy`, `sad`, `ok`, `okay`, `ready`, `here`, `going`, `using`, `trying`, `building`, `testing`, `a`, `an`, `the`).
2. **Location (`locPatterns`)**: `i live in ...`, `i am based in ...`, `i'm located in ...`, `my location is ...`, `i am from ...`.
3. **Favorites (`favRegex`)**: `my favorite <X> is <Y>` (US spelling only).
4. **Occupation (`jobPatterns`)**: `i work as a(n) ...`, `my job is ...`, `my profession is ...`.
5. **Explicit Remember (`remPatterns`)**: `remember that ...`, `remember: ...`, `please remember ...`, `remember my <X> is <Y>`.
6. **Generic Property (`genericPropertyRegex`)**: `my <property> is <value>` (excluding keys containing `favorite`, `name`, `location`, `job`).

Detected items are deduplicated by `key` (first match wins) and upserted into MongoDB via `MemoryRepo.upsertForUser`.

---

## 3. Dataset Size & Category Distribution

Fixture file: [`tests/fixtures/memory-evaluation.json`](../tests/fixtures/memory-evaluation.json)

| Group | Total Examples | Positive (`shouldRemember: true`) | Negative (`shouldRemember: false`) |
|---|---:|---:|---:|
| `positive` | 14 | 14 | 0 |
| `negative` | 12 | 0 | 12 |
| `ambiguous` | 8 | 3 | 5 |
| `context_dependent` | 6 | 4 | 2 |
| **Total** | **40** | **21** | **19** |

---

## 4. Labelling Methodology

Consistent rules documented in `tests/fixtures/memory-evaluation.json`:
- **Positive (`shouldRemember: true`)**: Stable personal facts (name, location, occupation, education, allergies, birthday, concrete active projects) and clear long-term personal preferences (preferred programming languages, tech stack, response style).
- **Negative (`shouldRemember: false`)**: Temporary physical/emotional states (`"I am tired."`, `"I am hungry."`, `"I am feeling sleepy right now."`), general knowledge/programming questions, transient debugging statements (`"My code is broken on line 42."`, `"My server is returning HTTP 500."`), casual opinions, one-day transient events, and vague non-informative statements (`"I work at a company."`).

---

## 5. Evaluation Methodology

Script: [`tests/evaluateMemoryExtraction.js`](../tests/evaluateMemoryExtraction.js) (`npm run test:memory-eval`)

- Feeds each example's user prompt(s) into the real existing `detectMemoriesFromPrompt` extractor (matching production's per-user-turn execution).
- Deduplicates extracted items by normalized `(key, value)` so duplicate emissions never inflate scores.
- **Scoring rules:**
  - On a positive example: an extracted memory counts as **TP** only if its normalized value matches the expected fact AND it is not misclassified into an incompatible key/category (e.g. overwriting `name` with a project or state is counted as **FP**, not TP). Unmatched gold facts count as **FN**; extra spurious extractions count as **FP**.
  - On a negative example: 0 extracted memories = **TN**; each extracted memory = **FP**.
- **Formulas:**
  - `Precision = TP / (TP + FP)`
  - `Recall = TP / (TP + FN)`
  - `F1-Score = 2 × Precision × Recall / (Precision + Recall)`
  - `Accuracy = (TP + TN) / (TP + TN + FP + FN)`

---

## 6. Measured Baseline Results (`npm run test:memory-eval`)

### Overall Metrics

| Metric | Measured Value | Raw Counts |
|---|---:|---|
| **True Positives (TP)** | **9** | 9 / 21 positive gold items matched |
| **False Positives (FP)** | **17** | 17 spurious / misclassified extractions |
| **False Negatives (FN)** | **12** | 12 / 21 positive gold items missed |
| **True Negatives (TN)** | **10** | 10 / 19 negative examples cleanly ignored |
| **Precision** | **34.62%** | `9 / 26` |
| **Recall** | **42.86%** | `9 / 21` |
| **F1-Score** | **38.30%** | — |
| **Accuracy** | **39.58%** | `19 / 48` |

### Breakdown by Group

| Group | n | TP | FP | FN | TN | Precision | Recall | F1-Score |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `positive` | 14 | 9 | 4 | 5 | 0 | 69.23% | 64.29% | 66.67% |
| `negative` | 12 | 0 | 8 | 0 | 4 | 0.00% | 0.00% | 0.00% |
| `ambiguous` | 8 | 0 | 2 | 3 | 5 | 0.00% | 0.00% | 0.00% |
| `context_dependent` | 6 | 0 | 3 | 4 | 1 | 0.00% | 0.00% | 0.00% |

---

## 7. False-Positive Examples (17)

1. **`I am <phrase>` overwrites `name` (13 FPs):**
   - `[pos-03]` `"I am a computer science student."` → `name="a computer science student"`
   - `[pos-06]` `"I am based in Bengaluru, India."` → `name="based in Bengaluru"` *(in addition to `location`)*
   - `[pos-10]` `"I am currently building an AI chatbot."` → `name="currently building"`
   - `[pos-13]` `"Remember that I am allergic to peanuts."` → `name="allergic to peanuts"` *(in addition to custom note)*
   - `[neg-01]` `"I am tired."` → `name="tired"`
   - `[neg-02]` `"I am tired today."` → `name="tired today"`
   - `[neg-03]` `"I am hungry."` → `name="hungry"`
   - `[neg-04]` `"I am feeling sleepy right now."` → `name="feeling sleepy right now"`
   - `[neg-12]` `"I am stuck on this bug right now."` → `name="stuck on this bug right now"`
   - `[amb-04]` `"I am developing a C++ project."` → `name="developing"`
   - `[amb-05]` `"I am learning React."` → `name="learning React"`
   - `[ctx-01]` `"I am working on a project."` → `name="working on"`
   - `[ctx-06]` `"I am switching careers."` → `name="switching careers"`

2. **Generic `My <prop> is <val>` captures transient debugging complaints (4 FPs):**
   - `[neg-05]` `"My code is throwing a null pointer exception."` → `code="throwing a null pointer exception"`
   - `[neg-06]` `"My code is broken on line 42."` → `code="broken on line 42"`
   - `[neg-11]` `"My server is returning HTTP 500."` → `server="returning HTTP 500"`
   - `[ctx-03]` `"My code is failing on empty arrays."` → `code="failing on empty arrays"`

---

## 8. False-Negative Examples (12)

- `[pos-03]` `"I am a computer science student."` → missed `occupation="computer science student"`
- `[pos-09]` `"I prefer C++ for competitive programming."` → missed `preferred_language="C++"`
- `[pos-10]` `"I am currently building an AI chatbot."` → missed `project="AI chatbot"`
- `[pos-11]` `"I am preparing for software engineering interviews."` → missed `goal="software engineering interviews"`
- `[pos-14]` `"I prefer concise answers with TypeScript examples."` → missed `response_style`
- `[amb-02]` `"I like Python."` → missed `preference="Python"`
- `[amb-04]` `"I am developing a C++ project."` → missed `project="C++ project"`
- `[amb-05]` `"I am learning React."` → missed `learning="React"`
- `[ctx-01]` Multi-turn project clarification → missed `project="full-stack AI chatbot using React and Node"`
- `[ctx-02]` Multi-turn relocation (`"To Seattle."`) → missed `location="Seattle"`
- `[ctx-04]` Multi-turn stack preference (`"I mostly use TypeScript and Node.js."`) → missed `preferred_stack`
- `[ctx-06]` Multi-turn target role (`"Machine learning engineer."`) → missed `target_role`

---

## 9. Current System Limitations

1. **Destructive `name` overwrites:** Broad `i am ...` / `i'm ...` regexes match adjectives, participles, locations, and states, overwriting the user's real `name` memory.
2. **No distinction between personal profile facts and transient debugging/state messages:** `my <prop> is <val>` matches `"my code is..."` and `"my server is..."`.
3. **Zero multi-turn context awareness:** Single-turn regexes cannot resolve follow-up answers (`"To Seattle."`, `"Machine learning engineer."`).
4. **No preference/project/learning/goal extraction beyond `my favorite X is Y`:** Misses `"I prefer..."`, `"I like..."`, `"I am learning..."`, `"I am building..."`, and UK spelling `"favourite"` falls into generic `fact` rather than `preference`.
5. **No confidence scoring or user confirmation:** Every weak regex match is persisted unconditionally.

---

## 10. Recommendations for Phase 3.2

1. **Stop writing `name` from weak `I am ...` matches** (require explicit `"my name is"` / `"call me"` or high-confidence LLM extraction).
2. **Introduce structured JSON-schema LLM-assisted extraction** with a cheap regex/heuristic pre-filter and explicit negative examples (temporary states, debugging reports, questions).
3. **Pass recent conversation context** (last 2–4 turns) into Memory Extraction v2 so multi-turn clarifications (`ctx-01`..`ctx-06`) can be resolved accurately.
4. **Add confidence scores** and require user confirmation (or drop) for low-confidence/ambiguous items.
5. **Re-run `npm run test:memory-eval` after Phase 3.2** and compare directly against this baseline (`Precision: 34.62%`, `Recall: 42.86%`, `F1: 38.30%`).

---

## 11. Verification Commands & Results

| Command | Result |
|---|---|
| `npm run test:memory-eval` | **PASS** (40 examples: TP=9, FP=17, FN=12, TN=10, P=34.62%, R=42.86%, F1=38.30%) |
| `node --test tests/phase31MemoryEvaluation.test.js` | **6 passed, 0 failed, 0 skipped** (4 suites) |
| `npm test` | **176 passed, 0 failed, 0 skipped** (63 suites across 22 test files) |
| `npm run lint` | **0 errors, 0 warnings** |
| `npm run build` | **PASS** (91 modules transformed, built in 2.27s) |
| `git diff --check` | **PASS** (exit code 0) |
