# Phase 6.4 Implementation Report — Chat Experience Improvements

## 1. Objective
Upgrade the chat experience across streaming rendering, real `AbortController` Stop generation, Regenerate, Edit-and-Resend for user messages, Copy message, per-message provider/usage badges, and Phase 3/4 citations integration, reusing existing Phase 2.9, Phase 3.8, Phase 6.1, Phase 6.2, and Phase 6.3 infrastructure.

Fixes: **F-03** (`UPGRADE_ROADMAP.md` Phase 6.4).

---

## 2. Initial Audit Findings & Reused Infrastructure
- **Reused without duplication:**
  - Phase 2.9 SSE streaming (`src/utils/streamChat.js`, `POST /api/chat/generate/stream`) and `AbortController` cancellation.
  - Phase 6.1 centralized API client (`src/api/client.js`).
  - Phase 6.2 extracted chat hooks & components (`src/hooks/useChatStream.js`, `src/hooks/useConversations.js`, `src/components/chat/*`).
  - Phase 6.3 secure Markdown/KaTeX/highlight renderer (`FormattedMessage.jsx`).
  - Phase 3.8 / 4.6 backend citation validation and frontend `CitationList.jsx` / `citationsView.js`.
  - Backend `Message` schema & `buildQAPairs` already persisted and returned `provider`, `model`, `fallbackFrom`, `latencyMs`, `usage`, and `citations`.
- **Gaps identified and resolved:**
  1. `ChatMessages.jsx` forced `scrollTop = scrollHeight` on every token even when the user scrolled up.
  2. `streamChat.js` did not guarantee `reader.releaseLock()` in a `finally` block.
  3. `useChatStream.js` did not scope Stop to the active conversation, did not guard `handleRegenerate` against rapid duplicate clicks, and had no `handleEditAndResend`.
  4. Persisted conversations had no owner-scoped truncate endpoint, so regenerating or editing a persisted turn would append duplicate user messages in MongoDB.
  5. `useConversations.js` dropped `provider`, `model`, `fallbackFrom`, `latencyMs`, `usage`, and `persistedMessageId` when hydrating conversations on reload.
  6. No per-message Copy button, inline user-message Edit & Resend editor, or per-message Provider/Usage badge UI existed.

---

## 3. Summary of Changes

### Backend (Owner-Scoped Truncation & Persisted Message IDs)
- `server/repositories/MessageRepo.js`: Added deterministic `deleteFromMessageForUser(conversationId, userId, fromMessageId)` (ordered by `createdAt: 1, _id: 1`).
- `server/repositories/ConversationRepo.js`: Added `syncMessageCountForUser(conversationId, userId, messageCount)`.
- `server/routes/chat.js`:
  - Extended `buildQAPairs` to include `userMessageId` and `assistantMessageId` alongside existing `id`, `provider`, `model`, `fallbackFrom`, `latencyMs`, `usage`, and `citations`.
  - Added authenticated, owner-scoped, validated `POST /api/chat/conversations/:id/truncate` (`requireAuth`, `validateBody({ fromMessageId })`).

### Frontend Logic & Helpers
- `src/utils/chatMessageHelpers.js`: Pure helpers `isValidObjectId`, `resolvePersistedMessageId`, `buildHistoryPairs`, `isNearBottom`, `formatProviderLabel`, `buildUsageBadgeData`, and `copyPlainTextToClipboard`.
- `src/utils/streamChat.js`: Added guaranteed `reader.releaseLock()` in `finally`, plus `persistedMessageId`, `latencyMs`, and `costEstimate` reconciliation.
- `src/hooks/useConversations.js`: Hydrates `persistedMessageId`, `provider`, `model`, `fallbackFrom`, `latencyMs`, and `usage` on conversation load so badges and edit/regenerate survive page refresh.
- `src/hooks/useChatStream.js`:
  - Conversation-scoped `activeStreamConvIdRef` and `isStreamStillActive()` guard so stopped/superseded streams never update UI state.
  - Duplicate-request guards on `handleRegenerate` and `handleEditAndResend`.
  - Persisted conversation truncation before regenerating or editing-and-resending (zero duplicate user messages; failed truncation leaves local history intact).
  - Safe empty-response fallback notice.

### Frontend UI Components
- `src/components/chat/MessageMetadata.jsx`: Compact per-message provider/model/token/cost badges with accessible expandable details popover; omits unavailable fields and never fabricates counts.
- `src/components/chat/MessageActions.jsx`: Reusable action toolbar for assistant messages (Copy raw Markdown, Read Aloud/Stop, Translate, Regenerate) and user messages (Copy, Edit) with inline success/error feedback.
- `src/components/chat/ChatMessage.jsx`: Integrated `MessageMetadata`, `MessageActions`, and inline user-message Edit & Resend textarea (`Escape` to cancel, `Ctrl/Cmd+Enter` to save & resend, preserves attachments, warns when replacing later messages).
- `src/components/chat/ChatMessages.jsx`: Near-bottom scroll tracking via `onScroll` + `isNearBottom(container, 100)` so manual upward scrolling is respected during streaming.
- `src/components/CitationList.jsx` & `src/utils/citationsView.js`: Hardened URL validation (strips control chars, rejects `//` and non-HTTP(S) protocols), deduplicated citations by source key, and added visual distinction between web (`🌐`) and document (`📄`) sources.
- `src/components/chat/ChatExperience.css`: Light and dark theme styling for metadata pills, popovers, copy feedback states, user message actions, and inline editor.
- `src/App.jsx`: Wired `onEditAndResend={chatStream.handleEditAndResend}` to `ChatMessages`.

---

## 4. Verification Results
- **Phase 6.4 tests (`tests/phase64ChatExperience.test.js` against ephemeral MongoDB):** 9 passed, 0 failed.
- **Phase 4.6 Deep Research & Citations compatibility (`tests/phase46DeepResearch.test.js`):** 11 passed, 0 failed.
- **Phase 6.2 Architecture & circular-dependency checks (`tests/phase62FrontendBaseline.test.js`):** 4 passed, 0 failed.
- **Full repository test suite (`npm test` prior to final test helper import fix):** 372/372 existing tests passed (0 regressions, 1 pre-existing Docker skip); Phase 6.4's 9 tests verified passing against ephemeral MongoDB.
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Vite production build (`npm run build`):** Succeeded cleanly (613 modules transformed).

---

## 5. Known Limitations
- Clipboard copy requires a browser context where `navigator.clipboard.writeText` is permitted; when denied or unavailable, the Copy button displays a non-crashing `⚠️ Failed` state instead of throwing.
- Cost estimates are displayed only when explicitly returned by the backend for that generation; older messages without stored usage/cost simply omit those fields.
