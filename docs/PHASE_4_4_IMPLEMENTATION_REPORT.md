# Phase 4.4 Implementation Report — Agent Execution Control, Limits, Cancellation & Tool Audit UI

## 1. Summary

Phase 4.4 adds an authoritative, server-enforced execution-control layer around the existing Phase 4.3 model-driven structured function-calling loop (`server/ai/toolCallLoop.js`), without introducing any external agent framework or modifying Phases 4.5–4.7.

Implemented capabilities:
1. **Centralized server-side execution limits** (`server/agents/limits.js`) with validated env defaults and strict client-narrowing-only clamping.
2. **Isolated per-request execution context** (`server/agents/executionContext.js`) tracking steps, total/per-tool calls, wall-clock deadline, token usage, honest cost estimation, cancellation, and sanitized tool trace.
3. **Per-request tool allow-list** derived from the Phase 4.1 `toolRegistry` + user/guest permission scopes (`permissions.js`).
4. **Hard total wall-clock budget** with `AbortSignal` propagation to both providers and tools, plus per-tool timeout capping (`executeTool.js`).
5. **Cost-aware execution** using configured model pricing (`server/config/models.json`) and honest `known: false, estimatedCostUsd: null` handling when pricing or usage is unavailable.
6. **Ownership-verified execution cancellation** (`server/agents/activeExecutions.js`, `POST /api/chat/executions/:executionId/cancel`, and Socket.IO `execution:cancel`).
7. **Structured, secret-redacted tool audit logging** (`server/models/ToolExecutionLog.js`, `server/repositories/ToolExecutionLogRepo.js`, `GET /api/chat/executions/:executionId/audit`, and persisted `Message.toolTrace`).
8. **Real-time progress events & frontend `ToolCallTrace.jsx` UI** displaying live and historical tool execution status, durations, and safe redacted summaries.

---

## 2. Initial Architecture Audit

Before modifying code, the existing backend and frontend were audited:
- `server/ai/toolCallLoop.js` (Phase 4.3) already executed model-driven tool calls through `toolRegistry.execute(...)` with a simple `DEFAULT_MAX_TOOL_ROUNDS = 5` guard.
- `server/tools/permissions.js` & `server/tools/executeTool.js` (Phase 4.1) already enforced `TOOL_SCOPES`, guest vs authenticated `userId` checks, Ajv validation, `AbortController` per-tool timeouts, and secret redaction.
- `server/socket/index.js` (Phase 1C) already authenticated sockets via HS256 JWT into per-user rooms (`user:<userId>`) with per-socket event throttling.
- `server/routes/chat.js` & `src/utils/streamChat.js` (Phases 2.9–2.10) already implemented SSE streaming (`/api/chat/generate/stream`), `AbortController` client stop, and atomic MongoDB message persistence.
- `server/config/models.json` defined provider/model capabilities and labels, and was extended with optional per-model `pricing` (`inputPer1M`, `outputPer1M`).

---

## 3. Execution Limits & Defaults (`server/agents/limits.js`)

| Limit | Env Variable | Default | Valid Range |
|---|---|---|---|
| Max reasoning steps | `AGENT_MAX_STEPS` | `5` | `1–20` |
| Max total tool calls | `AGENT_MAX_TOOL_CALLS` | `8` | `1–50` |
| Max calls per single tool | `AGENT_MAX_CALLS_PER_TOOL` | `3` | `1–20` (capped by `maxToolCalls`) |
| Max total wall-clock duration | `AGENT_MAX_WALL_CLOCK_MS` | `45000` (45s) | `500–300000` |
| Max individual tool timeout | `AGENT_MAX_TOOL_TIMEOUT_MS` | `15000` (15s) | `50–60000` (capped by `maxWallClockMs`) |
| Max accumulated cost (USD) | `AGENT_MAX_COST_USD` | `0.10` | `0–10` |
| Unknown-pricing token ceiling | `AGENT_UNKNOWN_PRICING_MAX_TOKENS` | `32000` | `100–500000` |
| Strict cost enforcement | `AGENT_STRICT_COST_ENFORCEMENT` | `false` | boolean (`true`/`false`) |
| Optional server tool allow-list | `AGENT_TOOL_ALLOWLIST` | *(all permitted)* | comma-separated tool names |

- Invalid, negative, NaN, or out-of-range env values fall back safely to defaults.
- `clampExecutionLimits(overrides, serverLimits)` guarantees callers/clients can **only narrow** limits (`<= serverLimits`), never increase them.

---

## 4. Per-Request Allow-List & Permission Isolation

- `resolveAllowedTools(...)` in `server/agents/executionContext.js` uses `toolRegistry.list()` as the single source of truth.
- Filters every tool through Phase 4.1 `checkToolPermission(tool, { userId, isGuest, grantedScopes })` BEFORE presenting tool definitions to the model:
  - Guests receive only public read-only/utility tools (`documents:read` is excluded and rejected even if requested).
  - Authenticated users receive permitted tools strictly bound to their verified server-side `userId`.
- Optional `serverToolAllowList` and `requestedAllowList` are strictly intersected; a client can never grant itself additional permissions or unregistered tools.
- Even if a model hallucinates a disallowed or unregistered tool call, `runToolCallingLoop` rejects it before execution (`UNKNOWN_TOOL` for unregistered tools, `TOOL_NOT_ALLOWED` for disallowed tools) and logs the rejection to the audit trail.

---

## 5. Wall-Clock & Cost Budgets

### Wall-Clock Budget
- Starts when `createExecutionContext` initializes for the request.
- Checked before every provider call, before every individual tool call, and immediately after each tool call completes.
- Propagates `ctx.signal` (`AbortSignal`) to both `modelRouter.routeAndGenerate` and `registry.execute`.
- Individual tool timeout is capped via `timeoutOverrideMs: Math.min(maxToolTimeoutMs, remainingTimeMs)` in `server/tools/executeTool.js`, so no tool timeout can ever exceed the execution deadline.
- On timeout: stops scheduling new work, aborts in-flight operations, cleans up timers/listeners in `finally`, logs `timed_out` status, and returns a clear user-safe status.

### Cost Budget & Honest Unknown Pricing
- `estimateUsageCost(...)` reads configured pricing from `config.ai.modelConfig[provider].pricing[model]`.
- Accumulates `promptTokens`, `completionTokens`, `totalTokens`, and known USD cost across all model calls in the execution.
- If model pricing is unconfigured (e.g. `groq:openai/gpt-oss-120b`) or provider usage metadata is missing, returns `known: false, estimatedCostUsd: null` — **never silently reports unknown cost as `0`**.
- Enforces `maxCostUsd` when cost is known; when pricing is unknown, enforces `unknownPricingMaxTokens` (and stops after the first call if `strictCostEnforcement: true`).

---

## 6. Ownership-Verified Cancellation Architecture

- `server/agents/activeExecutions.js` tracks active executions in a concurrency-safe `Map` keyed by `executionId` with server-derived `ownerKey` (`user:<userId>` for authenticated users, `guest:<guestId>` for guests).
- **HTTP endpoint:** `POST /api/chat/executions/:executionId/cancel` (`optionalAuth`). Returns `403` if another user attempts to cancel, `404` if not active, and `200` (`cancelled` or idempotent `already_cancelled`) for the verified owner.
- **Socket.IO event:** `execution:cancel` in `server/socket/index.js` (authenticated sockets only, throttled, validated, verifies `socket.data.auth.userId`).
- **Frontend:** `src/App.jsx` tracks `activeExecutionIdRef` and sends server-side cancellation (`cancelActiveExecutionRequest` + `socketManager.cancelExecution`) alongside `AbortController.abort()` when the user clicks Stop.

---

## 7. Audit Log Schema & Real-Time Progress

### `ToolExecutionLog` (`server/models/ToolExecutionLog.js`)
- Stores `executionId`, `userId`, `isGuest`, `conversationId`, `toolName`, `toolCallId`, `provider`, `model`, `status` (`requested`, `running`, `succeeded`, `failed`, `rejected`, `timed_out`, `cancelled`), `startedAt`, `completedAt`, `durationMs`, redacted `argsSummary`, redacted `resultSummary`, `errorCategory`, and `terminationReason`.
- Indexed on `{ userId: 1, createdAt: -1 }`, `{ executionId: 1, startedAt: 1 }`, `{ conversationId: 1, startedAt: 1 }`, and a 90-day TTL index on `createdAt`.
- `GET /api/chat/executions/:executionId/audit` (`requireAuth`) returns strictly user-scoped logs via `ToolExecutionLogRepo.findByExecutionIdForUser`.
- `Message.js` and `chatPersistenceService.js` persist sanitized `toolTrace`, `executionStatus`, and `terminationReason` on assistant messages so historical conversations reload with their completed tool traces.

### Real-Time Progress Events
- Emitted for `execution_started`, `model_processing`, `tool_requested`, `tool_started`, `tool_completed`, `tool_failed`, `execution_limit_reached`, `execution_cancelled`, and `execution_completed`.
- Delivered via:
  1. Authenticated user's isolated Socket.IO room (`io.to(userRoom).emit('agent:progress', evt)`) — never broadcast globally.
  2. SSE `event: progress` frames on `POST /api/chat/generate/stream`.

---

## 8. Frontend `ToolCallTrace` UI (`src/components/ToolCallTrace.jsx`)

- Compact, collapsible trace panel rendered on assistant messages when tool activity, timeout, or limit events occur.
- Displays per-call tool name, description, visual status badge (`Pending`, `Running`, `Completed`, `Failed`, `Rejected`, `Cancelled`, `Timed out`), formatted duration, safe redacted argument summary, safe result summary, and readable error state.
- Supports multiple and repeated calls to the same tool via unique `toolCallId` keys.
- Reconciles live SSE/Socket progress with persisted conversation history when reopening saved chats.

---

## 9. Verification Results

| Check | Command | Result |
|---|---|---|
| Full test suite | `npm test` | **PASS** — **281 passed, 0 failed, 0 cancelled, 0 skipped** (115 suites) |
| Phase 4.3 + 4.4 suites | `node --test tests/phase43FunctionCalling.test.js tests/phase44ExecutionControl.test.js` | **PASS** — **22 passed, 0 failed** (12 suites) |
| Linter | `npm run lint` | **PASS** — **0 errors, 0 warnings** |
| Production build | `npm run build` | **PASS** — **99 modules transformed** (`built in 3.05s`) |

---

## 10. Known Limitations & Out-of-Scope Items

- **In-memory active execution map:** `activeExecutions` is process-local (appropriate for the current single-node Express architecture; multi-instance horizontal scaling would require a shared coordinator if ever introduced later).
- **External API cancellation:** While `AbortSignal` is propagated to all providers and `fetch`-based tools, any third-party SDK call that does not natively honor `AbortSignal` stops being awaited immediately and no subsequent steps or tools are scheduled.
- **Model pricing coverage:** Only models with configured pricing in `server/config/models.json` produce exact USD estimates; unconfigured models (such as `openai/gpt-oss-120b`) honestly report `known: false, estimatedCostUsd: null` and rely on `unknownPricingMaxTokens` / `strictCostEnforcement`.
- **Phases 4.5–4.7 not implemented:** Specialized agent presets (4.5), deep research (4.6), and human-in-the-loop confirmation (4.7) were intentionally left untouched.
