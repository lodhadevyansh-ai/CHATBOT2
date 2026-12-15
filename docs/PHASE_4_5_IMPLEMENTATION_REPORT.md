# Phase 4.5 Implementation Report — Specialized Agents (Coding, Document & Research)

## 1. Summary

Phase 4.5 introduces three specialized assistant profiles—**Coding Assistant** (`coding`), **Document Assistant** (`document`), and **Research Assistant** (`research`)—implemented strictly as declarative **prompt + tool-set presets** layered on top of the existing orchestrator (`server/ai/toolCallLoop.js`) and Phase 4.4 execution controls.

No external agent framework, second orchestration loop, or duplicate permission system was introduced. Default **General Chat** (`general`) behavior is fully preserved.

---

## 2. Architecture Discovered During Pre-Implementation Audit

- **Single Orchestrator (`server/ai/toolCallLoop.js`):** Already integrates Phase 4.3 structured function calling (`Gemini`, `OpenAI`, `Groq`) and Phase 4.4 execution controls (`limits.js`, `executionContext.js`, `activeExecutions.js`, `ToolExecutionLogRepo.js`).
- **Authoritative Tool Registry (`server/tools/registry.js`):** Exposes 13 registered real tools (`calculate`, `convert_currency`, `github_read`, `generate_uuid`, `generate_hash`, `base64_transform`, `format_json`, `convert_units`, `calculate_bmi`, `retrieve_documents`, `get_weather`, `web_search`, `search_wikipedia`) with Ajv JSON Schema validation and guest/authenticated permission scopes (`permissions.js`).
- **Central Context Builder (`server/ai/contextBuilder.js`):** Enforces immutable `SECURITY & DATA BOUNDARY RULE` and untrusted-content delimiters (`<untrusted_memory>`, `<untrusted_document>`, `<retrieved_document_context>`, `<untrusted_search_results>`).
- **Frontend (`src/App.jsx`, `src/components/ToolCallTrace.jsx`):** Already renders SSE streaming, cancellation, `ToolCallTrace`, and `CitationList`.

---

## 3. Files Created & Modified

### Created
- `server/agents/profiles/codingProfile.js` — Declarative Coding Assistant preset.
- `server/agents/profiles/documentProfile.js` — Declarative Document Assistant preset.
- `server/agents/profiles/researchProfile.js` — Declarative Research Assistant preset.
- `server/agents/profiles/index.js` — Validated `agentProfileRegistry`, `createAgentProfileRegistry`, `validateAgentProfile`, `GENERAL_PROFILE_ID`.
- `src/utils/agentProfiles.js` — Frontend profile catalog, normalization, badge labels, and `GET /api/chat/profiles` client helper.
- `tests/phase45SpecializedAgents.test.js` — 11 automated tests covering profile validation, all 3 profiles, provider compatibility, Phase 4.4 execution-control regression, API route, and frontend helpers.
- `docs/PHASE_4_5_IMPLEMENTATION_REPORT.md` — This report.

### Modified
- `server/ai/contextBuilder.js` — Added optional `profileInstructions` placed strictly *after* the immutable `SECURITY & DATA BOUNDARY RULE`.
- `server/ai/toolCallLoop.js` — Added `profileAllowList`, strictly intersected with `serverLimits.serverToolAllowList`, user/guest `checkToolPermission`, and optional narrowing `requestedAllowList`.
- `server/services/aiService.js` — Resolves server-side `agentProfile`, passes `profileInstructions` and `profileAllowList`, and returns `agentProfile` in response metadata.
- `server/models/Message.js`, `server/services/chatPersistenceService.js`, `server/routes/chat.js` — Added `GET /api/chat/profiles`, server-side `agentProfile` validation (HTTP 400 on invalid IDs) on `/generate` and `/generate/stream`, and backward-compatible `Message.agentProfile` persistence.
- `src/utils/streamChat.js`, `src/App.jsx`, `src/components/ToolCallTrace.css` — Added compact accessible Assistant Profile selector in `ChatInput`, subtle profile badge on specialized assistant messages, and historical conversation hydration.
- `UPGRADE_ROADMAP.md` — Marked `4.5 ✅`.

---

## 4. Specialized Agent Profiles

| Profile | ID | Allowed Tool Set (subset of Phase 4.1 Registry) | Focus & Guardrails |
|---|---|---|---|
| **Coding Assistant** | `coding` | `calculate`, `github_read`, `format_json`, `base64_transform`, `generate_hash`, `generate_uuid`, `retrieve_documents` | Debugging, code review, complexity analysis; preserves user's approach; no write/exec permissions. |
| **Document Assistant** | `document` | `retrieve_documents` | Grounded Q&A, multi-doc synthesis, inline `[n]` citations; preserves user/conversation isolation; states when evidence is missing. |
| **Research Assistant** | `research` | `web_search`, `search_wikipedia`, `retrieve_documents`, `calculate` | Evidence-based comparison & synthesis within existing orchestrator limits; distinguishes facts from uncertainty. (Not Phase 4.6 deep research.) |

---

## 5. Profile Selection, Permissions & Provider Compatibility

1. **Server-Side Validation:** `GET /api/chat/profiles` returns public metadata (never raw internal instructions) filtered by the caller's guest/auth permissions. `POST /api/chat/generate` and `/generate/stream` validate `agentProfile` via `agentProfileRegistry.resolve(...)` and reject invalid IDs with HTTP `400`.
2. **Defense-in-Depth Tool Authorization:**
   - Profile `allowedTools` are validated at startup against `toolRegistry.has(...)` (invalid/unregistered tool references fail safely).
   - At runtime, `profileAllowList` is intersected with `serverLimits.serverToolAllowList` and `checkToolPermission(tool, { userId, isGuest })`. Guests in Document/Coding/Research profiles still cannot see or invoke `retrieve_documents`.
   - Any model attempt to invoke an out-of-profile or unauthorized tool is rejected (`TOOL_NOT_ALLOWED` / `UNKNOWN_TOOL`) and logged to `ToolExecutionLog`.
3. **Provider Compatibility:** Reuses existing provider adapters (`Gemini`, `OpenAI`, `Groq` with `capabilities.tools: true`; `OpenRouter` with `capabilities.tools: false` omits tools and responds normally without pretending tools ran).
4. **Full Reuse of Phase 4.4 Controls:** Verified across all three profiles: `maxSteps`, `maxToolCalls`, `maxCallsPerTool`, `maxWallClockMs`, `maxCostUsd`, ownership-verified cancellation, `ToolExecutionLog` audit records, and `ToolCallTrace.jsx`.

---

## 6. Verification Results

| Check | Command | Result |
|---|---|---|
| Full test suite | `npm test` | **PASS** — **292 passed, 0 failed, 0 cancelled, 0 skipped** (119 suites) |
| Phase 4.5 suite | `node --test tests/phase45SpecializedAgents.test.js` | **PASS** — **11 passed, 0 failed** (4 suites) |
| Linter | `npm run lint` | **PASS** — **0 errors, 0 warnings** |
| Production build | `npm run build` | **PASS** — **100 modules transformed** (`built in 2.91s`) |

---

## 7. Known Limitations & Scope Confirmation

- **Document Assistant for guests:** Because `retrieve_documents` requires an authenticated `userId`, guest users selecting Document Assistant can still analyze directly attached files in-turn, but have 0 stored-document retrieval tools (enforced server-side).
- **Phases 4.6 & 4.7 not implemented:** Deep research (multi-query planning, SSRF-safe webpage fetcher) and human-in-the-loop confirmation hooks remain untouched under `4.6 [ ]` and `4.7 [ ]`.
- **Existing orchestrator reused:** Confirmed 100% reuse of `runToolCallingLoop` and Phase 4.4 execution controls across all three profiles.
