# Phase 6.2 — `App.jsx` Refactor, Component Extraction, Custom Hooks & `AuthContext` Report

## 1. Executive Summary

Refactored the monolithic `src/App.jsx` (**2,640 lines → 273 lines**, an ~89.7% reduction) into focused chat/layout components, `AuthContext` + `useAuth`, and 6 reusable feature custom hooks — preserving 100% of existing UI design, CSS class names, API contracts, and application features without adding any new state-management libraries.

---

## 2. Original `src/App.jsx` Structure (Before Refactor)

`src/App.jsx` previously combined 8 inline UI components and all application state in a single 2,640-line file:
- `ChatInput`, `GeneratedImageCard`, `ImageLightboxModal`, `formatBold`/`FormattedMessage`, `FileBadge`, `ChatMessage`, `TypingIndicator`, `ChatMessages`
- All authentication, multi-account switching, conversation CRUD, memory CRUD, Web Speech synthesis, Socket.IO subscriptions, SSE chat streaming, translation, theme, model catalog, agent profile, and modal state inside `App()`.

---

## 3. Components Extracted

| File | Responsibility |
|---|---|
| `src/components/chat/ChatInput.jsx` | Message input, drag-and-drop & file picker (10 MB cap + filename normalization), voice dictation, agent profile & document scope selectors, Stop/Send controls |
| `src/components/chat/ChatMessage.jsx` | `FileBadge` + `ChatMessage` (user/robot message bubbles, citations, tool traces, research progress, tool confirmations, translation panel, Read Aloud & Regenerate toolbar) |
| `src/components/chat/ChatMessages.jsx` | `TypingIndicator` + `ChatMessages` (guest banner, welcome hero prompt chips, auto-scrolling message list) |
| `src/components/chat/FormattedMessage.jsx` | Code blocks with Copy button, headings, bold text, inline generated image rendering |
| `src/components/chat/GeneratedImageCard.jsx` | Generated image preview skeleton, error fallback, lightbox trigger, download & copy link |
| `src/components/chat/ImageLightbox.jsx` | Fullscreen generated image viewer & download modal |
| `src/components/layout/MemoryBanners.jsx` | Memory toast banner & pending low-confidence memory confirmation banner |
| `src/components/layout/AppModals.jsx` | Centralized composition of all 12 application modals (`AuthModal`, `DeleteAccountModal`, `VoiceAssistantControls`, `RealTimeStatusModal`, `AIMemoryModal`, `PromptLibraryModal`, `CodeAssistantModal`, `MultiLanguageModal`, `AnalyticsDashboardModal`, `DocumentLibrary`, `GlobalSearchModal`, `ImageLightboxModal`) |
| `src/utils/id.js` | Shared `generateId()` UUID helper |

---

## 4. Context & Custom Hooks Created

| File | Responsibility |
|---|---|
| `src/context/AuthContext.jsx` + `src/context/authContextValue.js` | Global `AuthProvider` managing `user`, `token`, `savedAccounts`, `/api/auth/me` session restore, Phase 6.1 `api.setUnauthorizedHandler` 401 expiry handling, login/signup, account switching, logout, and account deletion (memoized context value; zero duplicate token stores) |
| `src/hooks/useAuth.js` | Hook consuming `AuthContext` |
| `src/hooks/useConversations.js` | Conversation list, search, history loading, create/new chat, select, rename, delete, clear current/all |
| `src/hooks/useMemories.js` | Memory pagination, fetch, add, edit, delete, clear all, pending confirmation/rejection, memory toast notifications |
| `src/hooks/useSpeech.js` | Browser Web Speech synthesis voices, rate/pitch/autoSpeak preferences, Read Aloud & Stop with unmount cleanup |
| `src/hooks/useSocket.js` | Single Socket.IO connection lifecycle, online users/typing indicators, live `agent:progress`, deep-research, and confirmation event subscriptions + reconnect recovery + full unsubscribe cleanup |
| `src/hooks/useChatStream.js` | SSE streaming lifecycle (`streamChatResponse`), `AbortController` Stop & server execution cancel, Regenerate, confirmation decisions, message translation, normalized error formatting, and unmount abort cleanup |
| `src/hooks/useAppPreferences.js` | Theme (`dark`/`light`/`system`), dynamic `/api/models` catalog loading, agent profiles, language, document scope, and Deep Research toggle |

---

## 5. State Management Decisions

- **Global Context (`AuthContext`):** Used strictly for authentication/session state shared across the entire application (`user`, `token`, `savedAccounts`, auth modal triggers).
- **Feature Custom Hooks:** Used for cohesive domain features (`useConversations`, `useMemories`, `useSpeech`, `useSocket`, `useChatStream`, `useAppPreferences`) with clean unmount cleanup.
- **Local Component State:** Kept inside components when purely local (e.g., `inputText`, `attachments`, `isDragging`, `isListening` in `ChatInput`; `translateTarget` in `ChatMessage`; `loading`/`copied` in `GeneratedImageCard`).

---

## 6. Verification Results

- **Baseline & Architecture Tests (`tests/phase62FrontendBaseline.test.js`):** **4 passed, 0 failed** (auth lifecycle + 401, streaming + stop + reconciliation, model/profile/voice/tool helpers, `App.jsx <= 300` lines, effect cleanup check, and zero circular dependency graph check).
- **Related Phase 6.1 & PDF Fix Tests (`apiClient.test.js`, `pdfSummarizationFix.test.js`):** **11 passed, 0 failed** (**15/15 total**).
- **ESLint (`npm run lint`):** **0 errors, 0 warnings**.
- **Production Build (`npm run build`):** **Passed** (`vite build`, 124 modules transformed).

---

## 7. Remaining Technical Debt (Deferred to Later Phases)

- `ChatInput.jsx` (~360 lines) and `useChatStream.js` (~370 lines) remain cohesive single-purpose modules; further splitting voice dictation or translation can be done in Phase 6.4/6.6 if needed.
- Native `alert()`/`confirm()` calls in `ChatInput`, `useConversations`, and modals remain intentionally untouched for Phase 6.8 (Toasts & Confirm Dialogs).
- Accessible shared `Modal` primitives and `jsx-a11y` checks are scoped to Phase 6.6.
