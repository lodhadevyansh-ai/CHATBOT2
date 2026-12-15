# Phase 4.3 Implementation Report — Structured Function Calling & Removal of Keyword Tool Routing

## 1. Summary

Phase 4.3 replaces the legacy keyword-based tool router (`executeToolIfMatched` in `server/services/toolsService.js`) with genuine, model-driven structured function calling across the three capable AI provider adapters (`Gemini`, `OpenAI`, `Groq`), backed exclusively by the Phase 4.1 centralized `toolRegistry`.

- **Providers with structured tool calling enabled:** `gemini`, `openai`, `groq` (`capabilities.tools: true` in `server/config/models.json`).
- **Providers without structured tool calling:** `openrouter` (`capabilities.tools: false`); continues answering normally without tools and without silently switching providers.
- **Legacy keyword router removed:** `server/services/toolsService.js` and all imports/calls to `executeToolIfMatched` have been deleted.
- **Scope discipline:** Only Phase 4.3 was implemented. Phase 4.4 (execution budgets, per-request allow-lists, audit-log UI, advanced cancellation controls) and later phases were intentionally left untouched.

---

## 2. Initial Architecture Audit

Before modifying code, the existing AI pipeline and tool architecture were audited:

1. **Provider adapters (`server/ai/providers/`):**
   - `openai.js`, `groq.js`, `gemini.js`, and `openrouter.js` all had `capabilities.tools: false` in `server/config/models.json` and rejected `tools` with `TOOLS_NOT_SUPPORTED`.
   - `base.js` provided shared response normalization (`normalizeUsage`, `normalizeResult`) and error normalization, making it the natural home for provider-neutral tool-call normalization and schema conversion.
2. **Model router (`server/ai/modelRouter.js`):**
   - Already routed requests across configured providers using `capabilities` metadata, with explicit model pinning and automatic fallback (`auto`).
3. **Tool registry (`server/tools/registry.js`):**
   - Already exposed 13 real tools (7 external/domain tools from Phase 4.1 + 6 local utility tools from Phase 4.2) with Ajv JSON Schema validation (`validateToolArgs.js`), guest/user permission scopes (`permissions.js`), and timeout/secret-redacting execution (`executeTool.js`).
4. **Legacy keyword router (`server/services/toolsService.js`):**
   - Called from `server/services/aiService.js` before LLM routing via `executeToolIfMatched(...)`, intercepting prompts with regex/keyword matching.
   - Referenced by legacy unit/integration tests (`tests/toolRouter.test.js`, `tests/phase42MockRemovalAndLocalTools.test.js`, and indirectly by `tests/phase25Reliability.test.js` and `tests/socket.test.js` which used `"calculate 2 + 2"` as a mock-free shortcut).

---

## 3. Changes Implemented

### 3.1 Capability Metadata (`server/config/models.json`)
- Updated `capabilities.tools` to `true` for `gemini`, `openai`, and `groq`.
- Kept `capabilities.tools: false` for `openrouter`.

### 3.2 Unified Tool-Calling Normalization & Conversion (`server/ai/providers/base.js`)
Added shared helpers used by all capable adapters:
- `normalizeToolCall({ id, name, arguments })`: produces a consistent `{ id, name, arguments, parseError }` object, safely parsing JSON string arguments and capturing malformed JSON in `parseError` without throwing raw parse errors into the provider layer.
- `convertToolsForOpenAI(tools)`: maps registry definitions to OpenAI/Groq `{ type: 'function', function: { name, description, parameters } }`.
- `convertToolsForGemini(tools)`: maps registry definitions to Gemini `functionDeclarations` and recursively strips schema keywords unsupported by the Gemini API (`additionalProperties`, `default`, `exclusiveMinimum`, etc.).
- `accumulateStreamToolCallDeltas(accumulator, deltaToolCalls)` & `finalizeAccumulatedToolCalls(accumulator)`: incrementally reassembles streamed `delta.tool_calls` chunks by index.

### 3.3 Provider Adapter Function Calling
- **`server/ai/providers/openai.js`:**
  - Sends `tools` + `tool_choice: 'auto'` when tools are supplied.
  - Serializes `assistant` messages with `tool_calls` and `role: 'tool'` messages with `tool_call_id` in conversation turns.
  - Extracts `toolCalls` from both non-streaming `message.tool_calls` and streaming `delta.tool_calls`.
- **`server/ai/providers/groq.js`:**
  - Uses the same OpenAI-compatible `tools` / `tool_choice: 'auto'`, `role: 'tool'`, and `assistant.tool_calls` conventions for both non-streaming and streaming responses.
- **`server/ai/providers/gemini.js`:**
  - Attaches `tools: [{ functionDeclarations }]` when tools are provided.
  - Encodes assistant `functionCall` parts and groups consecutive `role: 'tool'` results into Gemini `user` `functionResponse` parts in `buildGeminiContents`.
  - Extracts `functionCall` parts from both non-streaming and streaming Gemini responses.
- **`server/ai/modelRouter.js`:**
  - Checks `capabilities.tools` per candidate provider: passes `tools` only when supported and cleanly omits `tools` for unsupported providers (such as OpenRouter) without switching providers or failing.
  - Suppresses non-streaming fallback text emission during intermediate tool-call turns so raw tool-call rounds do not corrupt streamed output.

### 3.4 Provider-Neutral Function-Calling Loop (`server/ai/toolCallLoop.js`)
Created `runToolCallingLoop(...)`:
- Supplies registry tool definitions to `modelRouter.generate(...)` on each turn.
- Pins subsequent tool-result rounds to the exact same `provider` and `model` selected in round 1.
- Executes every model-requested tool call strictly through `toolRegistry.execute(name, args, context)`:
  - Unknown tools, schema validation failures, permission denials, execution errors, and timeouts return structured error payloads to the model rather than crashing the request.
  - Malformed JSON arguments (`parseError`) are returned to the model as `INVALID_TOOL_ARGS` without executing the tool.
- Accumulates token `usage` across all rounds and records `toolCallsExecuted` metadata.
- Enforces a minimal safety guard (`DEFAULT_MAX_TOOL_ROUNDS = 5`): if the model continues requesting tools after `maxRounds`, issues one final synthesis turn with `tools: null` so the user receives a coherent answer.

### 3.5 AI Service Integration & Keyword Router Removal
- **`server/services/aiService.js`:**
  - Removed the `executeToolIfMatched` import and keyword pre-routing branch.
  - Wired `runToolCallingLoop` into `routeWithContext` (Path A) for both streaming and non-streaming chat requests, preserving the dedicated `isImageGenerationPrompt` / `generateAIImage` path, Phase 2.6 usage/latency analytics, Phase 2.9 SSE streaming, Phase 2.10 atomic persistence, and Phase 3 RAG/citations.
- **Deleted `server/services/toolsService.js`:**
  - Verified zero remaining code references or imports to `executeToolIfMatched` across `server/`, `src/`, and `tests/` (only an explanatory doc comment in `server/ai/toolCallLoop.js:7`).

---

## 4. Security & Validation Measures

- **Single execution gate:** Every tool call is validated and executed through Phase 4.1 `toolRegistry.execute(...)` using Ajv strict JSON Schema validation and guest/user permission scopes (`permissions.js`).
- **Safe argument parsing:** Malformed JSON tool arguments are never passed to tool handlers; they are caught during normalization and surfaced back to the model as `INVALID_TOOL_ARGS`.
- **No silent provider switching:** Explicit selection of an unsupported provider (e.g. OpenRouter) omits tools and answers normally instead of silently rerouting to another provider.
- **Bounded loop:** `DEFAULT_MAX_TOOL_ROUNDS = 5` prevents infinite tool-calling loops while leaving comprehensive execution budgets and UI controls for Phase 4.4.
- **Secret redaction & timeouts:** Inherited from Phase 4.1 `executeTool.js` (`AbortController` timeouts and secret redaction on tool outputs/errors).

---

## 5. Regression & Verification Results

### 5.1 New and Updated Tests
- **`tests/phase43FunctionCalling.test.js` (new):**
  - OpenAI single-tool, multi-tool, and streaming `delta.tool_calls` execution loops.
  - Groq OpenAI-compatible multi-step tool chaining.
  - Gemini `functionDeclarations` conversion, `functionCall` parsing, and grouped `functionResponse` round-trips.
  - OpenRouter (`capabilities.tools: false`) clean tool omission without provider switching.
  - Error resilience: unknown tool names, malformed JSON arguments (`INVALID_TOOL_ARGS`), Ajv schema violations, tool execution errors (e.g. division by zero), and `maxRounds` safety guard with final `tools: null` synthesis.
- **`tests/toolRouter.test.js` (updated):**
  - Verifies `server/services/toolsService.js` no longer exists and ordinary conversational probe prompts (e.g. `"I have something to ask"`, `"What is the weather like in general?"`, `"Calculate your chances"`) trigger 0 tool executions.
- **`tests/phase42MockRemovalAndLocalTools.test.js` (updated):**
  - Removed obsolete `toolsService.js` import and asserts `toolsService.js` deletion while keeping all Phase 4.2 local utility assertions intact.
- **`tests/providerAdapters.test.js` (updated):**
  - Tests `TOOLS_NOT_SUPPORTED` explicitly with `capabilities: { ...modelConfig.gemini.capabilities, streaming: false, tools: false }`.
- **`tests/phase25Reliability.test.js` & `tests/socket.test.js` (updated):**
  - Stubbed `providerRegistry.get('openai')` cleanly instead of relying on the deleted keyword calculator shortcut.

### 5.2 Command Verification Results
| Check | Command | Result |
|---|---|---|
| Full test suite | `npm test` | **PASS** — 265 passed, 0 failed, 0 cancelled, 0 skipped (108 suites) |
| Linter | `npm run lint` | **PASS** — 0 errors, 0 warnings |
| Production build | `npm run build` | **PASS** — 96 modules transformed |
| Legacy router grep | `Select-String "executeToolIfMatched"` | **0 code references** (only 1 doc comment in `server/ai/toolCallLoop.js:7`) |

---

## 6. Known Limitations & Out-of-Scope Items (Deferred to Phase 4.4+)

- **Phase 4.4 (Not implemented):** Per-request tool allow-lists, wall-clock/cost budgets, fine-grained mid-loop cancellation controls, and frontend `ToolCallTrace` audit-log UI remain unimplemented by design and are tracked under `4.4 [ ]` in `UPGRADE_ROADMAP.md`.
- **OpenRouter:** Remains `capabilities.tools: false` because free OpenRouter models do not reliably support structured function calling; it answers normally without tools.
