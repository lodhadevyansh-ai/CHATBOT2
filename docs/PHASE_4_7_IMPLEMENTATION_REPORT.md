# Phase 4.7 Implementation Report — Human-in-the-Loop (HITL) Confirmation Design Hook

## 1. Objective

Phase 4.7 introduces a reusable, server-enforced **Human-in-the-Loop (HITL) confirmation design hook** so that future side-effecting tools cannot execute without explicit, authenticated, cryptographically bound user approval.

**Explicit Scope Confirmation:** **No real side-effecting tools were introduced or registered in production.** All 13 existing tools remain classified as `read_only` or `local` with `requiresConfirmation: false` and continue executing unchanged.

---

## 2. Existing Architecture Audited

- `server/tools/registry.js` & `server/tools/executeTool.js` (Phase 4.1): Centralized tool registration, Ajv JSON Schema validation, permission scopes, timeouts, and secret redaction.
- `server/ai/toolCallLoop.js` (Phases 4.3–4.4): Model-driven structured function-calling loop with Phase 4.4 execution limits, cancellation, and audit logging.
- `server/agents/activeExecutions.js` & `server/repositories/ToolExecutionLogRepo.js` (Phase 4.4): Ownership-verified cancellation and user-scoped tool audit records.
- `server/routes/chat.js`, `server/socket/index.js`, `src/App.jsx`: Authenticated REST routes, HS256 JWT Socket.IO per-user rooms (`user:<userId>`), and `ToolCallTrace.jsx`.

---

## 3. Files Created & Modified

### Created
- `server/agents/confirmationPolicy.js` — `SIDE_EFFECT_LEVELS`, `CONFIRMATION_STATES`, `canonicalizeValue`, `computeCanonicalArgsHash`, `evaluateConfirmationPolicy`, and `createConfirmationManager` / `confirmationManager`.
- `src/utils/confirmationState.js` — Frontend confirmation reducer (`upsertConfirmation`), expiration check, decision API helper (`submitConfirmationDecision`), and reconnect recovery (`fetchExecutionConfirmations`).
- `src/components/ToolConfirmationCard.jsx` — Compact confirmation UI rendered only when the backend emits a valid confirmation request.
- `tests/phase47HitlConfirmation.test.js` — Comprehensive 6-test suite (using a test-only mocked side-effecting tool never registered in production).
- `docs/PHASE_4_7_IMPLEMENTATION_REPORT.md` — This report.

### Modified
- `server/tools/registry.js` — Re-exports `SIDE_EFFECT_LEVELS`, validates explicit `sideEffectLevel` (`read_only`, `local`, `side_effecting`), `requiresConfirmation`, and `confirmationDescription`.
- `server/tools/executeTool.js` — Enforces server-side confirmation policy gate after permission & schema validation and before `tool.execute(...)`.
- `server/ai/toolCallLoop.js` — Creates `PENDING` confirmation requests for side-effecting tools after schema validation (never letting the model self-approve or counting pending calls as succeeded); invalidates pending confirmations on execution cancellation.
- `server/services/aiService.js` — Propagates `onConfirmationEvent`.
- `server/routes/chat.js` — Adds authenticated, owner-scoped confirmation endpoints (`GET /executions/:executionId/confirmations`, `GET /confirmations/:approvalId`, `POST /confirmations/:approvalId/approve`, `POST /confirmations/:approvalId/deny`), cancels pending confirmations on execution cancellation, and emits per-user `confirmation:*` Socket.IO / SSE events.
- `src/utils/streamChat.js` & `src/App.jsx` — Subscribes to `confirmation:*` Socket.IO events and SSE `confirmation` frames, renders `ToolConfirmationCard`, prevents duplicate submissions, and reconciles state on reconnect.
- `UPGRADE_ROADMAP.md` — Marked `4.7 ✅` while preserving all prior Phase 4.1–4.6 notes.

---

## 4. Confirmation Lifecycle & Cryptographic Approval Binding

### Lifecycle States
`NOT_REQUIRED` | `PENDING` | `APPROVED` | `DENIED` | `EXPIRED` | `CANCELLED` | `REJECTED`

- **Safe Default:** Any unknown or unclassified tool (`!tool || !SIDE_EFFECT_LEVELS`) cannot bypass the policy (`evaluateConfirmationPolicy` returns `required: true, state: 'REJECTED'`).
- **Cryptographic Binding:** Every `PENDING` request binds:
  - `approvalId` (`crypto.randomUUID()`)
  - One-time `nonce` (`crypto.randomBytes(16).toString('hex')`, verified with `crypto.timingSafeEqual`)
  - Authenticated `userId` (guests cannot create or approve side-effecting requests)
  - `conversationId` and `executionId`
  - `toolName` and `permissionScope`
  - Server-computed SHA-256 hash (`computeCanonicalArgsHash`) of canonically sorted validated arguments (client-supplied hashes are never trusted)
  - Expiration timestamp (`expiresAt`, default 5 minutes) and one-time `consumed` flag
- **Invalidation & Replay Protection:** Changing even one argument, tool name, user, conversation, execution, scope, or nonce fails verification (`APPROVAL_BINDING_MISMATCH`). Reusing a consumed approval fails (`APPROVAL_REPLAY_REJECTED`). Duplicate/concurrent approve+deny calls resolve atomically to one terminal state (409 on subsequent attempts).

---

## 5. Backend Security, Socket.IO & Audit Logging

- All four confirmation endpoints require `requireAuth` (JWT), verify strict ownership (`rec.userId === req.user.id`, returning `403` for other users and `404` for unknown IDs), and ignore any client-supplied status/hash fields.
- Real-time events (`confirmation:requested`, `confirmation:approved`, `confirmation:denied`, `confirmation:expired`, `confirmation:cancelled`) are emitted strictly to `io.to(getUserRoom(userId))` — never broadcast globally.
- Every lifecycle transition, ownership validation failure, expiration, cancellation, and replay rejection is logged to `ToolExecutionLogRepo` with redacted `argsPreview` and consistent `executionId` / `approvalId` correlation.

---

## 6. Verification Results

| Check | Command | Result |
|---|---|---|
| Full test suite | `npm test` | **PASS** — **309 passed, 0 failed, 0 cancelled, 0 skipped** (128 suites) |
| Phase 4.7 suite | `node --test tests/phase47HitlConfirmation.test.js` | **PASS** — **6 passed, 0 failed** (4 suites) |
| Linter | `npm run lint` | **PASS** — **0 errors, 0 warnings** |
| Production build | `npm run build` | **PASS** — **104 modules transformed** (`built in 2.71s`) |

---

## 7. Security Limitations & Confirmation of Zero Side-Effecting Tools

- **In-memory confirmation store:** Pending confirmation records live in process memory (matching the current single-instance architecture and `activeExecutions`); if multi-instance deployment is introduced later, pending confirmations should be moved to a shared MongoDB collection with atomic `findOneAndUpdate` state transitions.
- **No real side-effecting tools added:** Verified programmatically in `tests/phase47HitlConfirmation.test.js` that zero tools in `toolRegistry` have `sideEffectLevel === 'side_effecting'` or `requiresConfirmation === true`.
