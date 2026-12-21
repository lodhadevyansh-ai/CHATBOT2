# CHATBOT2-MAIN – COMPLETE TECHNICAL AUDIT

> **Phase 0 – baseline audit. Analysis only.** No application source, configuration, dependency or data file was modified. The only files created are `AUDIT.md` and `UPGRADE_ROADMAP.md`.
> Audit date: 2026-11-29. Environment: Windows, Node v26.4.0, existing `node_modules` (no install performed).

### Evidence conventions

| Label | Meaning |
|---|---|
| **Confirmed** | Established by reading the code path end-to-end (and, where noted, by running a side-effect-free probe). |
| **Potential risk** | Code evidence exists but the behaviour was not (or could not be) exercised. Needs verification. |
| **Recommendation** | A suggested change. Nothing here has been implemented. |
| **Unable to verify** | Depends on live third-party services, credentials, a running MongoDB, a browser, or network access that was unavailable or prohibited. |

> [!IMPORTANT]
> **Scope of "verified".** No end-to-end run of the application was performed (that would need real API keys, a MongoDB instance and a browser, and would write to `server/data/*.json`). Feature statuses in §5 therefore come from **static tracing of the execution path**, not from live testing. The only executed checks were `npm run build`, `npm run lint`, `node -e` read-only inspections of the JSON data files, and one probe of the pure keyword router `executeToolIfMatched` with network-free prompts.
>
> No secret values are reproduced in this report. Where a secret-like item exists, only its file and location are given.

---

## 1. Executive Summary

**What it is.** CHATBOT2 is a personal, multi-provider AI chatbot: React 19 + Vite frontend, Node/Express 5 backend, Socket.IO presence, and a hybrid persistence layer (JSON files for users/conversations/analytics, MongoDB only for AI "memories", with a JSON fallback).

**What works (by static tracing).** Signup/login with bcrypt + JWT; per-user conversation CRUD with ownership checks; a Gemini → OpenAI → Groq → OpenRouter fallback chain; web-search grounding for "current information" queries; PDF/DOCX/text extraction and prompt injection; regex-based memory extraction; code-assistant modes; Pollinations/DALL-E image generation; translation through unofficial endpoints; browser speech recognition/synthesis; a JSON-backed analytics dashboard; and a local prompt library.

**What is not implemented** (despite UI or naming that may suggest otherwise): RAG / embeddings / vector search, streaming responses, structured function calling, code execution, token/cost tracking, image history, translation history, Socket.IO rooms, server-side prompt library, roles/admin permissions, refresh tokens.

**Headline problems.**

1. **Three Critical security flaws.** The password-reset code is returned in the API response (unauthenticated account takeover); the memory/search endpoints trust a client-supplied `userId` (cross-user read/write/delete, shared `default_user` pool); and every AI response plus extracted memories is broadcast to **all** connected sockets.
2. **Eight High security flaws**, including a fully unauthenticated analytics API (user e-mail directory + reset), Socket.IO identity spoofing, hard-coded fallback JWT secrets (two different ones), user data committed to git, no rate limiting, a 200 MB body limit and a potential NoSQL operator injection.
3. **"MongoDB as primary" is only true for memories.** Users, conversations, messages and analytics live in whole-file synchronous JSON (`server/data/db.json`, `analytics.json`). MongoDB silently falls back to JSON, and memories are dual-written to both stores with mismatched IDs.
4. **Architecture.** `aiService.js` (1,537 lines) mixes provider SDK calls, prompt building, routing heuristics, web scraping, an offline canned-response engine (dead code) and a code analyser. `App.jsx` (1,931 lines) holds ~45 `useState` hooks and most UI components.
5. **Trustworthiness of tools.** A greedy keyword router runs *before* the LLM and hijacks ordinary prompts (e.g. "tell me something interesting" returns a Bitcoin price). Several "tools" return fabricated static data (crypto, movie, book, stopwatch, URL shortener).
6. **Quality gates.** `npm run build` passes; `npm run lint` **fails** (4 errors, 1 warning); **zero automated tests** exist.

**Counts.** 76 features/capabilities inspected · 28 REST endpoints + SPA fallback · 29 security findings (3 Critical, 8 High, 10 Medium, 6 Low, 2 Informational) · 60 tracked issue rows in §24 (51 distinct from the security findings).

---

## 2. Project Overview

| Item | Value |
|---|---|
| Package name | `chatbot` v0.0.0, `"type": "module"`, private |
| Entry points | Backend `server/server.js` (port `PORT` or 5000); frontend `src/main.jsx`; dev launcher `dev.js` (spawns server + `npx vite`) |
| Production serving | Express serves `dist/` and an SPA fallback (`server/server.js:203-214`) |
| Git state at audit start | Clean working tree (`git status --short` empty); `.env` untracked; `dist/` ignored |
| README | Unmodified Vite template (8 lines) – no project documentation |
| Size | `src/App.jsx` 1,931 lines · `aiService.js` 1,537 · `toolsService.js` 726 · `chat.js` 469 · 14 CSS files |

---

## 3. Technology Stack

| Layer | Technology (installed version) |
|---|---|
| Frontend | React 19.2.7, Vite 6.4.3, `@vitejs/plugin-react` 4.7.0, plain CSS (14 files), `socket.io-client` 4.8.3 |
| Backend | Node (audited on v26.4.0), Express 5.2.1, `cors` 2.8.6, `dotenv` 17.4.2, `socket.io` 4.8.3 |
| Auth | `bcryptjs` 3.0.3 (cost 10), `jsonwebtoken` 9.0.3 (HS256 default, 7-day expiry) |
| Database | `mongoose` 9.9.1 (one model: `Memory`) + JSON files via `fs` sync |
| AI SDKs | `@google/genai` 2.16.0, `openai` 7.8.0 (used for OpenAI **and** Groq via `baseURL`), raw `fetch` for OpenRouter and Gemini REST |
| Documents | `pdf-parse` 2.4.5, `mammoth` 1.12.0 |
| Free external APIs | Google News RSS, DuckDuckGo HTML, Wikipedia, wttr.in, ipapi.co, dictionaryapi.dev, GitHub API, Google Translate `gtx` (unofficial), MyMemory, Pollinations, api.qrserver.com |
| Quality tooling | ESLint 9.39.4 + react / react-hooks / react-refresh plugins. No test framework, no formatter, no TypeScript |

---

## 4. Repository Structure

Verified against `git ls-files` and the filesystem (60 tracked files). The known structure matches reality, with these **additions/differences**:

| Item | Finding |
|---|---|
| Extra untracked directories | `dist/` (build output, git-ignored, matches current source hashes), `node_modules/`, `.env` (git-ignored, exists) |
| Extra source files not in the known list | `src/components/*.jsx` + paired `*.css` (AIMemoryModal, AnalyticsDashboardModal, AuthModal, CodeAssistantModal, DeleteAccountModal, GlobalSearchModal, Header, Icons, MultiLanguageModal, PromptLibraryModal, RealTimeStatusModal, Sidebar, VoiceAssistantControls); `src/constants/languages.js`, `src/constants/prompts.js`; `src/assets/{react.svg,robot.png,user.png}`; `public/vite.svg` |
| **Tracked data files** | `server/data/db.json` and `server/data/analytics.json` are **committed to git** and are not in `.gitignore` (see SEC-07) |
| Missing files | No `Dockerfile`, CI config, tests, `.editorconfig`, `.nvmrc`/`engines`, LICENSE, or real README |

```
CHATBOT2/
├─ server/
│  ├─ server.js            Express + Socket.IO bootstrap, presence, static hosting
│  ├─ db.js                JSON "database" (users, conversations, memories fallback)
│  ├─ db/mongo.js          Mongoose connect + status
│  ├─ middleware/auth.js   authenticateToken (JWT)
│  ├─ models/Memory.js     the only Mongoose model
│  ├─ routes/{auth,chat,analytics}.js
│  ├─ services/{aiService,analyticsService,fileParserService,imageService,
│  │            memoryService,toolsService,translationService}.js
│  └─ data/{db.json,analytics.json}      (tracked in git)
└─ src/ App.jsx (1931 lines), socket.js, constants/, components/ (13 .jsx + 13 .css), assets/
```

### 4.1 Current implemented application architecture (updated post-Phase 7)

> **Historical note:** The original pre-Phase-1 audit documented a monolithic `App.jsx`, `server/data/db.json` flat-file storage, keyword-based tool routing, unauthenticated `/api/analytics`, and global `io.emit` broadcasts. Those findings are preserved in the tables below; the diagram reflects the **final implemented architecture** (for full detailed diagrams, see [`docs/architecture.md`](docs/architecture.md)).

```mermaid
flowchart LR
  subgraph Browser["Browser (React 19 + Vite 7)"]
    APP["Modular App.jsx + Contexts & Hooks"]
    UI["Chat, Sidebar, Header & Lazy Modals"]
    APIC["Centralized API Client (client.js + streamChat.js)"]
    SOCKCLIENT["Socket.IO Client (socket.js)"]
    WEB["Web Speech API (Optional STT / TTS)"]
  end
  subgraph Server["Express 5 + Socket.IO (server/server.js)"]
    MW["Middleware (requestId, Helmet, CORS, Pino, rateLimit, JWT/RBAC, validate)"]
    ROUTES["13 Route Modules (/auth, /chat, /documents, /models, /analytics, /prompts, /images, /search, /voice, /code-execution, /health, /metrics)"]
    IO["Socket.IO (JWT handshake, user:id rooms, per-socket throttle)"]
  end
  subgraph Core["Services, AI, RAG & Repositories"]
    AI["AI & Agents (modelRouter, contextBuilder, toolCallLoop, profiles, deepResearch)"]
    RAG["RAG (ingestion, chunker, Atlas/local retriever, RRF, citations)"]
    SVC["Domain Services (chatPersistence, memory, image, translation, speech, analytics, accountDeletion)"]
    REPOS["Owner-Scoped Repositories (server/repositories/)"]
  end
  MONGO[("MongoDB (14 Mongoose models) + GridFS (attachments)")]
  EXT["Gemini / OpenAI / Groq / OpenRouter\nRSS/DDG/Wikipedia, Pollinations, GTX/MyMemory"]
  APP --> UI & APIC & SOCKCLIENT
  APP -.-> WEB
  APIC -->|JSON / SSE / FormData| MW
  SOCKCLIENT <-->|ws + JWT| IO
  MW --> ROUTES
  ROUTES --> AI & RAG & SVC
  ROUTES -.->|user:id room| IO
  AI & RAG & SVC --> REPOS --> MONGO
  AI & SVC --> EXT
```

---

## 5. Existing Feature Inventory

Status vocabulary: Fully implemented · Partially implemented · UI only · Backend only · Broken · Not implemented · Unable to verify. "Fully implemented" means the traced code path is complete; it does **not** imply it has been exercised live or is secure.

### A. Authentication and user management

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 1 | Registration | `AuthModal.jsx:90-146` | `routes/auth.js:12-78` | Fully implemented | Validates length ≥3, regex e-mail, password ≥6. Uniqueness check and insert are separated by an `await` (race, ISSUE DB-05). |
| 2 | Login (email or username) | `AuthModal.jsx:43-88` | `routes/auth.js:81-125` | Fully implemented | Distinct "user not found" / "incorrect password" messages (enumeration). No rate limit. |
| 3 | Password hashing | – | `auth.js:43-44, 203-204` | Fully implemented | `bcryptjs`, cost 10. Min length only 6. |
| 4 | JWT issue / verify / expiry | `App.jsx:1237-1258` | `auth.js:58,105`; `middleware/auth.js:5-20` | Partially implemented | HS256, 7d, payload `{id,username,email}`. No revocation, refresh, or user-existence check in middleware. Three separate secret fallbacks (SEC-06). |
| 5 | Session restore | `App.jsx:1237-1258` | `auth.js:128-141` | Fully implemented | Token in `localStorage`; `/me` validates and checks user exists. |
| 6 | Forgot password | `AuthModal.jsx:148-180` | `auth.js:144-173` | **Broken (insecure)** | The 6-digit code is **returned in the HTTP response** and displayed in the UI (`AuthModal.jsx:171`). No e-mail is sent. `Math.random` code. |
| 7 | Reset password | `AuthModal.jsx:182-225` | `auth.js:176-216` | Partially implemented | Works, but no attempt limiting; if `resetTokenExpiresAt` is missing, no expiry is enforced (`auth.js:198`). |
| 8 | Account deletion | `DeleteAccountModal.jsx` | `auth.js:219-248` | Partially implemented | Requires JWT + password (good). Removes user/conversations/JSON memories but **not** MongoDB memories and does not revoke tokens (SEC-19). |
| 9 | Multi-account switching | `App.jsx:908-921, 1560-1626`; `Sidebar.jsx` | – | Fully implemented | Client-only: saved accounts **including tokens** kept in `localStorage`. |
| 10 | Guest mode | `App.jsx` (no token) | `chat.js:75-87` | Partially implemented | Guests can chat; chats are not persisted. Guest memory is stored under the shared id `default_user` (SEC-02). |

### B. AI chatbot functionality

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 11 | Chat UI and message generation | `App.jsx:27-382, 547-875, 1397-1533` | `chat.js:90-154`; `aiService.js:1123-1347` | Fully implemented | Plain request/response (no streaming). |
| 12 | Conversation persistence | `App.jsx:1485-1532` | `chat.js:346-448`; `db.js:106-224` | Fully implemented | Logged-in users only. Whole-file JSON; the client posts the Q&A in a *second* request after generation. |
| 13 | Provider selection | `Header.jsx:28-32` | `aiService.js:1243-1261` | Partially implemented | UI offers auto/gemini/openai/copilot; **`groq` is supported by the backend but not selectable**. UI label "ChatGPT (GPT-4o)" vs backend `gpt-4o-mini` (`aiService.js:388`). |
| 14 | Automatic provider fallback | – | `aiService.js:1263-1289` | Fully implemented | Gemini → OpenAI → Groq → OpenRouter, sequential. The client is not told which provider answered. |
| 15 | Conversation history context | `App.jsx:1426-1433` | `aiService.js:356-361` etc. | Partially implemented | Whole history re-sent each turn, no truncation/summarisation/token budget. Attachments are **not** part of history, so follow-ups lose the document. |
| 16 | Stop generation | `App.jsx:1392-1395` | – | Broken | Only toggles UI state; no `AbortController`, server work continues and the late response still overwrites the chat (`App.jsx:1467-1478`). |
| 17 | Token usage / cost tracking | – | – | Not implemented | No usage fields, no `max_tokens`. |
| 18 | Streaming | – | – | Not implemented | No `stream: true` anywhere. |

### C. AI memory system

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 19 | Memory extraction | – | `memoryService.js:131-267` | Partially implemented | **Heuristic regexes only** (name, location, favourites, job, "remember that", generic "my X is Y"). High false-positive rate (ISSUE F-04). |
| 20 | Persistence | `AIMemoryModal.jsx` | `memoryService.js:8-125`; `models/Memory.js`; `db.js:253-310` | Partially implemented | Dual write (Mongo + JSON); reads from Mongo when connected else JSON; IDs differ between stores (ISSUE DB-03). |
| 21 | Retrieval and injection | – | `memoryService.js:272-283`; `aiService.js:1153-1162` | Fully implemented | **All** user memories are injected into the system prompt every turn; no relevance filtering. |
| 22 | Memory UI (add / delete / clear) | `AIMemoryModal.jsx`; `App.jsx:1034-1081` | `chat.js:159-215` | Fully implemented | Category list in UI omits `project`, which the schema allows. Toast always says "Saved to MongoDB" (`App.jsx:1455`) even when the JSON fallback was used. |
| 23 | Memory editing | `AIMemoryModal.jsx` | `memoryService.js:48-84` | Partially implemented | No edit UI; re-adding the same key upserts. |
| 24 | Semantic / vector memory | – | – | Not implemented | No embeddings, no vector index anywhere. |
| 25 | Duplicate detection | – | `memoryService.js:254-264`; `Memory.js:36` | Partially implemented | Exact lower-cased key match only (unique index `userId+key`). |

### D. Document processing

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 26 | File upload / drag-drop | `App.jsx:145-225` | – (base64 in JSON body) | Partially implemented | Client-side 200 MB limit only; files are sent as base64 data-URLs inside `/generate` and again inside `/conversations/:id/messages`. |
| 27 | PDF text extraction | – | `fileParserService.js:23-49, 84-102` | Fully implemented | `pdf-parse` v1/v2 compat shim. Scanned PDFs return "No extractable text". |
| 28 | DOCX / DOC extraction | – | `fileParserService.js:105-130` | Partially implemented | `mammoth` handles `.docx`; legacy binary `.doc` is routed to mammoth and will fail with an error string embedded in the prompt. |
| 29 | Plain text / code files | – | `fileParserService.js:133-148` | Fully implemented | Any unrecognised file is decoded as UTF-8 (binary becomes garbage). No MIME/magic-byte validation. |
| 30 | Document context injection | – | `aiService.js:1165-1167` | Fully implemented | Full text injected in the user turn, **no truncation or chunking**. |
| 31 | RAG (chunking, embeddings, retrieval, citations) | – | – | Not implemented | Direct extraction + prompt stuffing only. |
| 32 | Persistence of uploaded documents | – | `db.js:149-166` | Partially implemented | Only attachment metadata + **base64 `data`** stored inside the conversation message (bloats `db.json`); extracted text is not stored. |

### E. Coding assistant

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 33 | Explain / bugs / optimize / complexity / full | `CodeAssistantModal.jsx:82-130` | `chat.js:51-72`; `aiService.js:1481-1536` | Fully implemented | LLM prompt per mode; 15 language options in the UI; "auto" detection only in the offline fallback. |
| 34 | Offline structural analyser | – | `aiService.js:1352-1476` | Partially implemented | Substring heuristics (e.g. `includes('for')`); "optimised code" is the input code with a comment prepended. Misleading output if all providers fail. |
| 35 | Code execution | – | – | Not implemented | No sandbox; nothing executes generated code (also good for safety). |
| 36 | Formatting | `CodeAssistantModal.jsx`, `App.jsx:547-635` | – | Partially implemented | Custom renderer supports fences, headings, bold, images only (see §6). |

### F. Web search and external tools

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 37 | Tool selection logic | – | `toolsService.js:58-300` | Partially implemented | **Greedy `includes()` keyword matching**, no function calling; runs before the LLM (`aiService.js:1137`). Probe confirmed false positives (§16). |
| 38 | Current-information detection | – | `aiService.js:559-697` | Partially implemented | ~140 lines of regex heuristics; explicit historical/future years force `false`. |
| 39 | Web search (Gemini grounding → Google News RSS + DDG HTML → Wikipedia) | – | `aiService.js:798-989, 1182-1237` | Partially implemented | Regex scraping of RSS/HTML (brittle); depends on live services (Unable to verify). |
| 40 | Calculator | – | `toolsService.js:304-376, 471-480` | Fully implemented | Whitelisted characters then `Function(...)` (SEC-23). |
| 41 | Weather | – | `toolsService.js:645-667` | Partially implemented | wttr.in; on any failure returns **fabricated** "Partly Cloudy 24 °C". |
| 42 | Currency conversion | – | `toolsService.js:445-469` | Partially implemented | **Hard-coded static rates** (7 currencies), unknown currency silently treated as rate 1. |
| 43 | Wikipedia | – | `toolsService.js:689-706` | Partially implemented | Real REST call; fabricated generic text on failure. |
| 44 | GitHub user lookup | – | `toolsService.js:708-726` | Partially implemented | Real API call, unauthenticated (60 req/h/IP); fabricated profile on failure. No repository/issue integration. |
| 45 | Real utilities (UUID, hash, base64, JSON, password, QR, BMI, age, countdown, units, text stats, dictionary, IP lookup, jokes, trivia) | – | `toolsService.js` | Fully implemented | Genuine logic or real third-party calls; dictionary/IP have fabricated fallbacks. |
| 46 | Mock tools presented as real (crypto prices, movie, book, stopwatch, regex tester, URL shortener, image search) | – | `toolsService.js:232-261, 271-291, 566-586, 638-643` | **Broken (fabricated data)** | Return static/invented data; "short.link" URLs do not exist. |
| 47 | Structured function calling / agent loop | – | – | Not implemented | – |

### G. Image functionality

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 48 | Image **generation** | `App.jsx:386-535` (card, lightbox) | `imageService.js:120-155`; `chat.js:33-48` | Partially implemented | DALL-E 3 if `OPENAI_API_KEY`, else Pollinations URL (remote-hosted, no server fetch, so no verification the image rendered). Triggered by regex in chat or `/generate-image`. |
| 49 | Image **understanding** | `App.jsx:145-173` | `aiService.js:371-379, 1049` | Partially implemented | Image parts passed to **Gemini and OpenAI only**. `callGroq` accepts `imageParts` but never uses it and `callOpenRouter` has no parameter; if the chain reaches them the image is **silently dropped**. |
| 50 | Image history / storage | – | – | Not implemented | Images only live in message text as URLs/base64. |

### H. Translation and multilingual support

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 51 | Translation endpoint | `App.jsx:975-1012` | `chat.js:16-30`; `translationService.js` | Fully implemented | Unofficial Google `gtx` endpoint → MyMemory (500-char truncation) → returns original text silently. Unauthenticated. |
| 52 | Language selection (16 languages) | `MultiLanguageModal.jsx`; `constants/languages.js` | `translationService.js:8-25` | Fully implemented | Language list duplicated in three places. |
| 53 | Per-reply translation | – | `aiService.js:1331-1338` | Partially implemented | LLM is told to answer in the language **and** the reply is post-translated (double handling). |
| 54 | Translation history | – | – | Not implemented | – |

### I. Voice assistant

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 55 | Speech recognition | `App.jsx:79-136` | – | Fully implemented | `SpeechRecognition`/`webkit…`, language from selection, auto-send on end; alerts on error. Chromium-centric (Unable to verify in browser). |
| 56 | Speech synthesis + auto-speak | `App.jsx:1136-1214` | – | Fully implemented | Voice/rate/pitch UI; markdown stripped before speaking. |
| 57 | Voice controls UI | `VoiceAssistantControls.jsx` | – | Fully implemented | – |

### J. Analytics

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 58 | Usage tracking | – | `analyticsService.js:113-196` | Partially implemented | Whole JSON rewritten on every event. "Provider" stats are the **requested** model (`auto/gemini/…`), not the provider that answered. |
| 59 | Dashboard / charts | `AnalyticsDashboardModal.jsx` | `routes/analytics.js:7-25` | Partially implemented | CSS bar charts; **no authentication or authorization** (SEC-04). |
| 60 | Export | `AnalyticsDashboardModal.jsx:52-54` | `analytics.js:43-53` | Partially implemented | `window.open` (cannot send headers → only works because unauthenticated). |
| 61 | Reset | `AnalyticsDashboardModal.jsx:56-72` | `analytics.js:28-40` | Partially implemented | Anyone can reset. |
| 62 | Admin user directory | `AnalyticsDashboardModal.jsx:417-` | `analyticsService.js:295-300` | Partially implemented | Exposes id/username/email/createdAt of **all users** to any caller. No role model exists. |

### K. Prompt library and search

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 63 | Built-in prompt library | `PromptLibraryModal.jsx`; `constants/prompts.js` | `chat.js:236-244` (7 duplicate examples) | Fully implemented | Prompt lists duplicated client/server. |
| 64 | Custom prompt create / edit / delete / favourite | `PromptLibraryModal.jsx:59-120` | – | Partially implemented | **`localStorage` only** – not per-account, not synced, lost on browser clear. |
| 65 | Global search (Ctrl+K) | `GlobalSearchModal.jsx` | `chat.js:218-342` | Partially implemented | Linear scan of all conversations; empty query returns everything incl. attachment base64; `att.text` is never stored so `matchedInText` is always false. Accepts `userId` query (SEC-02). |
| 66 | Sidebar conversation search | `Sidebar.jsx`; `App.jsx:1260-1279` | `chat.js:346-356`; `db.js:108-126` | Fully implemented | Substring match, no pagination. |
| 67 | Pagination / filtering | – | – | Not implemented | All list endpoints return everything. |

### L. Real-time features

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 68 | Presence / online users | `RealTimeStatusModal.jsx`; `Sidebar.jsx` | `server.js:36-100` | Fully implemented | Broadcasts **every** user's userId/username to everyone. |
| 69 | User typing indicators | `App.jsx:1097-1107, 1127-1133` | `server.js:136-153` | Partially implemented | Broadcast to **all** sockets regardless of conversation. |
| 70 | Bot typing events | `App.jsx:1109-1115` | `chat.js:102-104, 131-150` | Partially implemented | Global `io.emit` – every client shows "bot typing" for anyone's request. |
| 71 | Instant message relay | `socket.js:89-93` (unused) | `server.js:156-163`; `chat.js:131-140` | Backend only | Frontend never subscribes to `instant_message_received` (grep). Server still broadcasts AI replies to all (SEC-03). |
| 72 | Latency ping | `socket.js:95-103` | `server.js:166-170` | Fully implemented | – |
| 73 | Rooms / per-user channels | – | – | Not implemented | No `socket.join` anywhere. |

### M. Frontend architecture

| # | Feature | Frontend file | Backend file | Status | Observations |
|---|---|---|---|---|---|
| 74 | Theme (system/light/dark) | `App.jsx:886-889, 1216-1230` | – | Fully implemented | Persisted in `localStorage`. |
| 75 | Conversation management (new/rename/delete/clear) | `Sidebar.jsx`; `App.jsx:1309-1390` | `chat.js:358-448` | Fully implemented | Uses native `confirm()`. |
| 76 | Routing / responsive layout | `App.jsx`, 14 CSS files | – | Partially implemented | No router (all state-driven). `@media` present in only 5 of 14 CSS files, one query each. Visual responsiveness **Unable to verify** (no browser run). |

**Totals (counted programmatically from the tables above):** 76 features inspected — Fully implemented 27 · Partially implemented 35 · Broken 3 (#6, #16, #46) · Backend only 1 (#71) · Not implemented 10 (#17, #18, #24, #31, #35, #47, #50, #54, #67, #73) · UI only 0 · Unable to verify 0 as a primary status (live-service and browser-dependent behaviour is flagged in the Observations column).

---

## 6. Frontend Architecture

**Hierarchy.** `main.jsx` → `App` (`src/App.jsx:878`) which owns **all** state and renders `Header`, `Sidebar`, `ChatMessages` (`:768`) → `ChatMessage` (`:665`) → `FormattedMessage` (`:547`), `GeneratedImageCard` (`:386`), `ChatInput` (`:27`), plus 11 modal components (`:1796-1890`).

| Aspect | Finding |
|---|---|
| State management | 45 `useState` hooks in `App` (`:879-961`), prop-drilling into modals. No Context, reducer, router, or data layer. |
| API communication | Raw `fetch('/api/...')` with relative URLs, repeated ad hoc; no API client module, no base-URL config. Vite dev proxy forwards `/api` to `localhost:5000` (`vite.config.js:7-14`). Socket URL is derived from `window.location` (`socket.js:4-6`). |
| Auth header handling | Manually added per call in `App.jsx`; **omitted** for analytics (`AnalyticsDashboardModal.jsx:17,61`), translate (`App.jsx:993`), and code-assistant. |
| Token persistence | `localStorage['chatbot_token']`; additional `chatbot_saved_accounts` (includes tokens) at `App.jsx:908-921`. |
| Error handling | Ad hoc `try/catch` with `console` + native `alert()`/`confirm()` (`App.jsx:82,119,148`; `Sidebar.jsx:90,97`; `Analytics…:57,69`). No error boundary. AI failures are rendered as chat text. |
| Loading/empty states | Loading spinner message `__loading__` sentinel; modals have loading states; empty states exist in several modals. |
| Rendering | Custom mini-markdown: fenced code, `#` headings, `**bold**`, `![img](url)`. **No** lists, tables, links, inline code or LaTeX – although the backend emits all of these (tables in offline memory reply, `$\mathcal{O}$` in code analysis). No `dangerouslySetInnerHTML` (grep) – XSS surface is low. |
| Image rendering | Any `![alt](url)` in model output is loaded in the browser (`App.jsx:588-600`) – exfiltration channel under prompt injection (SEC-16). |
| CSS | 14 plain CSS files, global class names, no design tokens beyond `App.css`; one `@media` in 5 files. |
| Accessibility | `aria-label` on only the Auth/Delete close buttons; `aria-hidden` on SVG icons; **no** `role="dialog"`, `aria-modal`, focus trap, `aria-live` for streaming/typing, or keyboard handling beyond Enter/Escape in a few places. |
| Reusable components | Modal chrome is re-implemented per modal; `Icons.jsx` (30+ SVG icons) is shared. |

**Refactor candidates (no redesign):** `App.jsx` (extract `ChatInput`, `ChatMessage`, `FormattedMessage`, `GeneratedImageCard`, `ImageLightboxModal` into files; extract hooks `useAuth`, `useConversations`, `useMemories`, `useSpeech`, `useSocket`); `Header.jsx` (22 KB) and `Sidebar.jsx` (20 KB) for the same reason; a shared `Modal` primitive; a single `apiClient`.

---

## 7. Backend Architecture

| Module | Responsibilities (actual) | Issues |
|---|---|---|
| `server.js` (240 lines) | Express setup, CORS, Socket.IO event handling, presence map, health, static/SPA hosting, error handler, Mongo bootstrap | Socket logic embedded in the bootstrap file; `connectDB()` not awaited (`:227`); own JWT secret fallback (`:17`). |
| `db.js` (333 lines) | Whole-file JSON store: users, conversations, legacy chatHistory, memories | Sync I/O on every call, swallows write errors, non-atomic writes, returns shared `defaultData` object (`:27, 40`). |
| `db/mongo.js` | Mongoose connect, status | Silent fallback; status leaks URI. |
| `middleware/auth.js` | `authenticateToken`; exports `JWT_SECRET` | Different default secret from `server.js`/`chat.js`. |
| `routes/chat.js` (469 lines) | 18 endpoints: AI, memory, search (with inline prompt/command catalogues), conversations, legacy history | Mixed concerns; own `resolveUserId`; inline data. |
| `services/aiService.js` (1,537 lines) | Providers (4), prompt building, web search scraping, current-info classifier, offline canned engine (dead), code assistant, orchestration | God module; ~25% dead code; heavy duplication across `call*` functions. |
| Other services | Single-purpose, reasonably cohesive; `toolsService` mixes 30 handlers + router. | Fabricated fallback data; no timeouts on tool fetches. |

**Cross-cutting.**

| Topic | Finding |
|---|---|
| Validation | Hand-written `if` checks only; no schema validation; `req.body` fields passed straight to services (e.g. `history`, `attachments`, `model`, `userId`). |
| Response consistency | Mixed shapes: `{error}`, `{message}`, `{success:true,…}`, `{response}`, raw `{conversation}`; status codes mix 400/401/403 usage (invalid token → 403). |
| Error handling | Route-level try/catch returns generic 500s (good); global handler echoes `err.message` (`server.js:223`). No `unhandledRejection` handler. |
| Async | Mostly correct `async/await`; sync `fs` in request path; `executeToolIfMatched` fire-and-forget `.catch(()=>{})` swallowing memory errors. |
| Config | `process.env` read in 11+ places, no central config or validation, three JWT defaults. |
| Logging | `console.*` only, includes prompts and user ids (SEC-20); no levels/request ids. |
| Coupling | `memoryService` imports `db` and Mongo; `analyticsService` imports `db` (for user directory); `toolsService` imports `imageService`; `aiService` imports 5 services. |

### Architectural weaknesses (current → problem → consequence → improvement → priority)

| ID | Weakness | Current implementation | Why problematic / consequence | Recommended improvement | Priority |
|---|---|---|---|---|---|
| ARCH-01 | Split-brain persistence | Users/conversations/analytics in JSON; memories in Mongo+JSON (`db.js`, `memoryService.js`) | Not scalable, no atomicity, divergent copies, "primary DB" claim false | Move all entities to MongoDB behind repositories; keep JSON only as one-time migration source | P0 |
| ARCH-02 | `aiService.js` god module | 1,537 lines, 4 providers copy-pasted | Hard to test/extend; every provider re-implements prompt/history/doc/search assembly | Provider adapters + prompt builder + router + search service (preserve current providers) | P1 |
| ARCH-03 | Identity not centralised | `resolveUserId` (chat.js), socket JWT code, middleware – 3 different mechanisms | Authorization bypass (SEC-02) | One `requireAuth` / `optionalAuth` middleware producing `req.user`; never read `userId` from body/query | P0 |
| ARCH-04 | Routes carry business logic and data | `chat.js:223-244` catalogues, search logic inline | Not testable, duplicated with client | Move to services/controllers; serve catalogues from one source | P2 |
| ARCH-05 | Sockets in bootstrap | `server.js:53-182` | No auth middleware, no rooms, global broadcast | `socket/` module with `io.use` JWT auth and per-user rooms | P0 |
| ARCH-06 | Keyword tool router before the LLM | `toolsService.js:58-300` | Hijacks normal prompts; fabricated results | Structured tool/function calling with LLM routing; delete fabricated tools or label them | P1 |
| ARCH-07 | No config / validation layer | scattered `process.env`, no schemas | Silent misconfiguration (default secrets) | Central validated config (fail fast on missing `JWT_SECRET`) + request schemas | P0 |
| ARCH-08 | Frontend monolith | `App.jsx` 1,931 lines | Slow to change, hard to test | Extract components/hooks incrementally | P2 |

### 7.1 Authentication flow (updated post-Phase 7)

> **Historical note:** The pre-Phase-1 audit flagged `db.json` storage, plaintext reset codes returned in HTTP responses, distinct login errors, and stateless JWT verification without revocation. The diagram below reflects the **implemented hardened flow**; see [`docs/architecture.md` §8](docs/architecture.md#8-authentication-and-authorization) for full detail.

```mermaid
sequenceDiagram
  participant U as Browser
  participant A as /api/auth (+ authLimiter)
  participant MW as requireAuth / requireAdmin
  participant D as MongoDB (User, PasswordResetToken)
  U->>A: POST /signup {username, email, password}
  A->>A: validateBody + bcrypt.hash(password, 10)
  A->>D: UserRepo.create (unique indexes -> E11000 handled)
  A-->>U: 201 {token (HS256 JWT + tokenVersion), user}
  U->>A: POST /login {loginIdentifier, password}
  A->>D: UserRepo.findByLoginIdentifier + bcrypt.compare
  A-->>U: 200 {token, user} or 401 "Invalid credentials."
  Note over U,D: Forgot / reset password (hashed code + attempt limit + TTL)
  U->>A: POST /forgot-password {emailOrUsername}
  A->>D: Store SHA-256 hash of crypto.randomInt code (TTL) & email via mailer
  A-->>U: 200 Generic confirmation (code never returned in response)
  U->>A: POST /reset-password {emailOrUsername, code, newPassword}
  A->>D: Verify hash, update passwordHash & increment tokenVersion
  Note over U,MW: Authenticated API calls verify HS256 signature, DB user existence,<br/>tokenVersion match, role (requireAdmin), and per-user ownership.
  U->>A: POST /logout (Bearer JWT)
  A->>D: UserRepo.incrementTokenVersion (invalidates prior JWTs)
```

---

## 8. Authentication and Authorization Audit

| Area | Finding | Status |
|---|---|---|
| Registration | Validated, bcrypt-hashed, unique e-mail/username (case-insensitive). Race window between check and insert (`auth.js:34-54`). | Confirmed |
| Password hashing | `bcryptjs` cost 10 – acceptable; minimum length 6 – weak. | Confirmed |
| JWT | HS256 (library default), `expiresIn: '7d'`, no `iss/aud/jti`. Verified with `jwt.verify` (no algorithm pinning). | Confirmed |
| Secrets | `middleware/auth.js:3` fallback A; `server.js:17` and `chat.js:13` fallback B (different value). Local `.env` defines `JWT_SECRET`, non-placeholder but shorter than 32 characters. | Confirmed |
| Token lifecycle | No logout invalidation, refresh token, rotation or revocation list. A deleted account's token still passes `authenticateToken`; only `/me` checks existence. | Confirmed |
| Protected routes | `authenticateToken` guards `/api/auth/me`, `/delete-account`, `/conversations*`, `/history`. **Not** guarded: `/generate` (optional), `/translate`, `/generate-image`, `/code-assistant`, `/memory*`, `/search`, all `/api/analytics/*`. | Confirmed |
| Ownership checks | Conversations: `db.js` filters by `c.userId === userId` on every operation (good). Memories/search: userId comes from `resolveUserId` which falls back to **client-controlled** body/query (`chat.js:86`). | Confirmed |
| Roles/admin | No role field exists; "Admin" tab is cosmetic. | Confirmed |
| Account deletion | Requires JWT + password confirmation; leaves Mongo memories and analytics entries. | Confirmed |
| Socket auth | Optional; token failure → guest; `user:authenticate` accepts an unsigned client-supplied user (`server.js:122-127`). | Confirmed |

---

## 9. Security Findings

All findings are evidence-based. Secret values are never reproduced.

| ID | Severity | File and location | Finding | Impact | Recommended fix |
|---|---|---|---|---|---|
| SEC-01 | **Critical** | `server/routes/auth.js:158-168`; `src/components/AuthModal.jsx:171-172`; `server/db.js:80-88` | `/forgot-password` generates a 6-digit code with `Math.random` and **returns it in the response** (also the user's e-mail); UI auto-fills it. Code stored in plaintext. Confirmed. | Anyone who knows or guesses a username/e-mail can reset that account's password and take it over. | Never return the code. Use `crypto.randomBytes`, store a hash with TTL index, deliver via e-mail, generic response, single use, attempt limits. |
| SEC-02 | **Critical** | `server/routes/chat.js:75-87` (`resolveUserId`), used at `:99,161,174,193,208,220` | If no valid JWT, user id = `req.body.userId` \|\| `req.query.userId` \|\| `'default_user'`. Memory CRUD and `/search` therefore act on **any** user id supplied by the caller; all guests share one memory pool (`default_user`). `/search` returns that user's conversations, attachment `data` (base64) and memories. Confirmed. | Cross-user read/modify/delete of memories and read of other users' chats and files; guest-to-guest leakage. | Use `authenticateToken` on memory/search; derive identity only from `req.user`; per-session guest ids; remove id fallbacks. |
| SEC-03 | **Critical** | `server/routes/chat.js:102-104, 131-140, 148-150` | `io.emit('instant_message_received', { response, newMemories, … })` after **every** `/generate` call sends the AI answer and extracted memories to **all** connected sockets (guests included). Frontend ignores the event but any socket client receives it. Confirmed. | Real-time cross-user leakage of private conversations and personal facts. | Emit only to the requesting user's room (`io.to('user:'+id)`), or remove; authenticate sockets first. |
| SEC-04 | High | `server/routes/analytics.js:7,28,43`; `analyticsService.js:295-300`; `AnalyticsDashboardModal.jsx:17,53,61` | No auth on `/overview`, `/reset`, `/export`. Overview returns **id, username, e-mail, createdAt for all users**. Confirmed. | Unauthenticated PII disclosure and destruction of analytics data. | Require auth + `role=admin`; remove `userList` from payload or restrict; use `Authorization` header for export. |
| SEC-05 | High | `server/server.js:103-133` (esp. `:122-127`) | `user:authenticate` falls back to the client-supplied `data.user` (username/id) with `isGuest=false` when no valid token. Confirmed. | Identity spoofing in presence/typing/broadcast; impersonation of any username. | Authenticate in `io.use` using the JWT only; ignore client user objects. |
| SEC-06 | High | `server/middleware/auth.js:3`; `server/server.js:17`; `server/routes/chat.js:13` | Hard-coded default JWT secrets (two different values) used when `JWT_SECRET` unset; local `.env` secret is < 32 chars. Confirmed. | If deployed without the env var, anyone can forge tokens for any user id; mismatch makes sockets/`resolveUserId` reject tokens REST accepts. | Single config module; fail fast if missing/short; ≥32-byte random secret. |
| SEC-07 | High | `server/data/db.json`, `server/data/analytics.json` (tracked: `git ls-files`) | Runtime data committed to git: 3 user records (e-mail, bcrypt hash, one **pending reset token**), 9 memories, analytics. Not in `.gitignore`. Confirmed (counts via read-only inspection; values not reproduced). | Credential hashes and PII in repo history; will be published if the repo goes public (Phase 8). | Untrack and git-ignore `server/data/`; purge history (`git filter-repo`) before publishing; rotate affected passwords/secret. |
| SEC-08 | High | `server/routes/auth.js:81-125, 144-216`; `server/server.js` (no limiter) | No rate limiting/lockout on login, signup, forgot or reset; 6-digit code (10⁶ space) valid 15 min with unlimited guesses. No `express-rate-limit` in dependencies. Confirmed. | Credential stuffing and code brute force. | Per-IP/per-account rate limits, exponential lockout, attempt-bound reset tokens. |
| SEC-09 | High | `server/server.js:23-24`; `src/App.jsx:147`; `server/db.js:158-164` | `express.json({limit:'200mb'})` and urlencoded 200 MB; client allows 200 MB files sent as base64 JSON, parsed and also persisted into `db.json`. No server-side type/size validation. Confirmed. | Memory exhaustion / DoS by any caller; unbounded `db.json` growth. | Per-route limits (e.g. 1 MB JSON), `multer` with size/type limits, store files outside JSON. |
| SEC-10 | High | `server/routes/chat.js:16,33,51,90` | `/translate`, `/generate-image`, `/code-assistant` have no auth; `/generate` allows anonymous use. Each spends paid provider quota or third-party calls. Confirmed. | Quota/cost abuse; anonymous automation. | Require auth for paid features; quotas per user; rate limits. |
| SEC-11 | High (potential) | `server/routes/chat.js:86` → `memoryService.js:13,57,95-98,117` | `userId` from JSON body is used unvalidated in Mongoose filters (`Memory.find({userId})`, `deleteMany({userId})`). A body such as `{"userId":{"$ne":null}}` is an operator object, truthy, and not sanitised (`sanitizeFilter` not set). Potential risk – code path established, **not exercised** (Mongo writes prohibited this phase). | Read/delete memories of all users when Mongo is connected. | Fixed by SEC-02 (derive from JWT); additionally enforce `typeof userId === 'string'` and enable `mongoose.set('sanitizeFilter', true)`. |
| SEC-12 | Medium | `server/server.js:22, 29-32` | `cors()` default (all origins) and Socket.IO `origin:'*'`. Bearer-token auth limits CSRF, but any website can call the open endpoints from a victim's browser. Confirmed. | Cross-origin abuse of unauthenticated endpoints. | Allow-list origins via env. |
| SEC-13 | Medium | `server/server.js` | No security headers (`helmet` absent), no CSP, `X-Powered-By` enabled. Confirmed. | Clickjacking, MIME sniffing, weaker XSS defence. | Add `helmet` + CSP. |
| SEC-14 | Medium | `src/App.jsx:907-921, 1543`; `middleware/auth.js` | JWT (7 days) and a list of other accounts' tokens in `localStorage`; no revocation; token of a deleted account still accepted by guarded routes. Confirmed. | Token theft via any XSS lasts 7 days and survives account deletion. | Short-lived access token + rotating refresh token (HttpOnly cookie); verify user exists/tokenVersion. |
| SEC-15 | Medium | `auth.js:92,102,154,190,35,39`; `server.js:223` | Distinct errors reveal which usernames/e-mails exist (login, signup, forgot); global handler returns `err.message`. Confirmed. | Account enumeration; internal error leakage. | Generic auth errors; sanitise error responses. |
| SEC-16 | Medium (potential) | `aiService.js:1165-1167, 1206-1208`; `memoryService.js:272-283`; `App.jsx:588-600` | Uploaded document text and scraped search snippets are inserted into prompts without delimiting/sanitising; memories (regex-extracted from any user text, incl. "remember that …") are injected into the **system** prompt every turn; client `history` roles are trusted; model-output `![](url)` images are fetched by the browser. | Persistent prompt injection; data exfiltration via image URL; spoofed assistant turns. | Delimit and label untrusted content, cap size, allow-list image hosts or proxy, validate history server-side, treat memories as data. |
| SEC-17 | Medium | `server/server.js:38-51, 95-100, 136-163` | Presence broadcast exposes every connected user's id/username/connect time to all clients including guests; `message:send_instant` re-broadcasts arbitrary client payload (`...msgData`); no event rate limiting or schema validation. Confirmed. | Information disclosure, spam/relay abuse. | Per-user rooms, validated schemas, throttling; drop unused relay. |
| SEC-18 | Medium | `fileParserService.js:56-148` | Untrusted base64 uploads parsed with `pdf-parse`/`mammoth` without size/page/zip-ratio limits or content sniffing; extension/MIME taken from the client. Confirmed. | Parser DoS/zip-bomb; exploitation of parser CVEs (not assessed). | Size caps, magic-byte validation, timeouts, isolate parsing. |
| SEC-19 | Medium | `server/routes/auth.js:237`; `db.js:312-331`; `memoryService.js` | Account deletion removes JSON data only; Mongo memories (`Memory` collection) and analytics user ids remain. Confirmed. | Incomplete erasure of personal data. | Delete memories (and future Mongo entities) in a single deletion service. |
| SEC-20 | Medium | `aiService.js:1125-1129, 300, 1297`; `chat.js` | Full prompts, user ids and attachment counts are logged to stdout. Confirmed. | PII/sensitive content in logs. | Structured logging with redaction; log lengths/ids only. |
| SEC-21 | Medium (potential) | `aiService.js:559-697`; `memoryService.js:139-250` | Many regexes with nested/lazy quantifiers (e.g. `[a-z0-9\s.'-]+` within `\b…\b` groups) run on unbounded user input (body limit 200 MB). Potential ReDoS – **not tested**. | CPU stalls blocking the single event loop (also blocks synchronous JSON I/O). | Input length caps; benchmark/safe-regex review. |
| SEC-22 | Low | `server/db/mongo.js:16, 41-47`; `chat.js:164,183` | `/memory` responses include `mongoStatus.uri` and a status message containing the URI. Current `.env` URI is local with no credentials, so no secret exposed today. | Would leak credentials if an Atlas URI is configured. | Return only `{connected}`; mask URI. |
| SEC-23 | Low | `toolsService.js:471-480` | Calculator evaluates user text with `Function()` after whitelisting `[0-9+\-*/().%^\s]`. Code execution is not reachable under the whitelist, but expression size/complexity is unbounded. | CPU abuse only. | Use a parser (e.g. a small expression evaluator) with limits. |
| SEC-24 | Low | `auth.js:29,183` | Password minimum 6 chars; no e-mail verification; no complexity/breach check. | Weak accounts, fake registrations. | Min 8–12, e-mail verification. |
| SEC-25 | Low | `aiService.js:999, 1084` | Gemini REST fallback puts the API key in the URL query string; key length is logged. | Key may appear in proxy/error logs. | Send via `x-goog-api-key` header; stop logging key metadata. |
| SEC-26 | Low | `translationService.js:69,94`; `aiService.js:825,882`; `imageService.js:143` | User text/prompts are sent to third parties (Google `gtx`, MyMemory, Google News, DDG, Pollinations) without disclosure. | Privacy exposure; unofficial endpoints may break/ban. | Disclose; prefer official APIs. |
| SEC-27 | Low | `toolsService.js:525,647,671,691,710` | External tool `fetch` calls have no timeout/abort. | Hung requests tie up the server. | Reuse `fetchWithTimeout`. |
| SEC-28 | Info | multiple | Positives: bcrypt hashing; `.env` correctly git-ignored and **not** tracked; `.env.example` has placeholders only; no `dangerouslySetInnerHTML`; tool URLs use `encodeURIComponent`; conversation operations enforce ownership; no server-side fetch of user-supplied URLs (no SSRF vector found); API keys are read from env only. | – | Keep. |
| SEC-29 | Info | – | `npm audit` could not run (no network: `ENOTFOUND registry.npmjs.org`). Dependency advisories are **Unable to verify**. | – | Run `npm audit` in CI/online. |

**Severity totals:** Critical 3 · High 8 · Medium 10 · Low 6 · Informational 2 = **29** Of these, three are **potential risks** needing runtime verification (SEC-11, SEC-16, SEC-21); the other 26 are confirmed from code.

---

## 10. Database and Persistence Audit

### 10.1 What is stored where

| Data | Store | File / location | Notes |
|---|---|---|---|
| Users (id, username, email, passwordHash, reset token) | JSON | `server/data/db.json` `users[]` | Not in Mongo. Reset code stored plaintext. |
| Conversations + messages (Q/A pair per message, attachments incl. base64) | JSON | `db.json` `conversations[]` (embedded `messages[]`) | Read-modify-write of the entire file per message. Currently 0 conversations in the committed file. |
| Legacy flat history | JSON | `db.json` `chatHistory{}` | Only via `/history` endpoints (unused by the frontend). |
| Memories | **MongoDB** `memories` (Mongoose `Memory`) **and** JSON `memories[]` | `models/Memory.js`; `db.js:253-310` | **Duplicated persistence** (always dual-write `memoryService.js:73`). |
| Analytics counters/daily stats | JSON | `server/data/analytics.json` | Rewritten on every event (`analyticsService.js:164,176,192`). |
| Prompt library (custom) | Browser `localStorage` | `PromptLibraryModal.jsx` | Not server-side. |
| Presence | In-memory `Map` | `server.js:36` | Lost on restart; not shared across instances. |

### 10.2 Direct answers

| Question | Answer |
|---|---|
| What is in MongoDB? | Only the `Memory` collection (userId, key, value, category, rawText, timestamps). |
| What is in JSON? | Users, conversations, messages, attachments, legacy history, memory copy, analytics. |
| Duplicated persistence? | Yes – memories (see ISSUE DB-03). |
| Silent DB switching? | **Yes.** `connectDB()` failure (3 s timeout) only logs a warning (`mongo.js:18-22`); `isMongoConnected()` gates every memory read/write; a later disconnect silently reroutes reads to JSON (`mongo.js:24-28`). Frontend shows `mongoStatus` only inside the memory modal. |
| Sync vs async writes? | JSON writes are **synchronous** (`fs.writeFileSync`, `db.js:46`, `analyticsService.js:84`) on the event loop; Mongo calls are async. |
| Concurrent overwrite? | Within one process each `db.*` call is a sync read-modify-write, so individual calls cannot interleave. But multi-step sequences across `await` (signup check→insert) race, `writeDb` is non-atomic (crash mid-write corrupts the file), and multiple processes/instances would overwrite each other. `readDb` returns the default object on a parse error and the next write overwrites the file (`db.js:38-41`) → data-loss path. |
| User isolation? | Conversations: yes (userId filter). Memories: broken for the unauthenticated path (SEC-02). |
| Indexes? | Only `Memory`: `userId` index and unique `{userId,key}`. No others needed yet because nothing else is in Mongo. |
| Migration needed? | Yes: JSON → Mongo for users, conversations/messages, analytics; reconcile memory duplicates; map JSON UUIDs to ObjectIds or keep UUID `_id`s. |
| Backups? | None. No backup, export, or retention strategy; data directory is only git-tracked by accident. |
| Data deletion? | Partial (SEC-19). |

### 10.3 Current-state database architecture (updated post-Phase 7)

> **Historical note:** `db.json` and `analytics.json` were migrated to MongoDB in Phase 1E and purged from Git history in Phase 8.1. All 14 Mongoose collections and the GridFS `attachments` bucket are now accessed through owner-scoped repositories. See [`docs/architecture.md` §7](docs/architecture.md#7-database-data-model) for the complete ER diagram.

```mermaid
flowchart TB
  subgraph API["Express Routes"]
    A1["routes/auth.js"]
    A2["routes/chat.js"]
    A3["routes/documents.js"]
    A4["routes/analytics.js (Admin)"]
    A5["routes/prompts.js · images.js · search.js"]
  end
  subgraph Svc["Services & Repositories"]
    REPOS["Owner-Scoped Repositories<br/>(User, Conversation, Message, Attachment,<br/>Document, DocumentChunk, Memory, etc.)"]
    PERS["chatPersistenceService<br/>(MongoDB transaction / rollback)"]
    DEL["AccountDeletionService"]
  end
  MDB[("MongoDB<br/>14 Mongoose Collections<br/>(compound, unique, text & TTL indexes)")]
  GFS[("MongoDB GridFS<br/>bucket: attachments")]
  A1 --> REPOS & DEL
  A2 --> PERS & REPOS
  A3 --> REPOS
  A4 --> REPOS
  A5 --> REPOS
  PERS --> REPOS
  DEL --> MDB & GFS
  REPOS --> MDB & GFS
```

### 10.4 Proposed target MongoDB data model (not implemented)

Only models justified by current functionality are proposed. `Message` is split from `Conversation` because messages are unbounded and carry attachments (embedding would hit the 16 MB document limit and slow list queries).

| Model | Justification (current requirement) | Key fields | Indexes |
|---|---|---|---|
| `User` | Replaces `db.json users[]` | `_id`, `username` (unique, lowercase), `email` (unique), `passwordHash`, `role` (`user`/`admin`), `tokenVersion`, `createdAt`, `lastLoginAt` | unique `email`, unique `username` |
| `PasswordResetToken` (or fields on User with TTL) | Replaces plaintext code (SEC-01) | `userId`, `tokenHash`, `expiresAt`, `attempts`, `usedAt` | TTL on `expiresAt`; `userId` |
| `Conversation` | Replaces `conversations[]` | `userId`, `title`, `createdAt`, `updatedAt`, `messageCount`, `lastMessageAt` | `{userId:1, updatedAt:-1}`; text index on `title` |
| `Message` | Replaces embedded Q/A pairs | `conversationId`, `userId`, `role` (`user`/`assistant`), `content`, `attachmentIds[]`, `provider`, `model`, `latencyMs`, `usage{prompt,completion}`, `createdAt` | `{conversationId:1, createdAt:1}`; text index on `content` |
| `Attachment` (metadata; bytes in GridFS or object storage) | Removes base64 from messages | `userId`, `name`, `mimeType`, `size`, `storageRef`, `extractedText` | `{userId:1, createdAt:-1}` |
| `Memory` (exists) | Keep; add `source`, `confidence`, later `embedding` | existing + `lastUsedAt` | existing unique `{userId,key}` |
| `AnalyticsEvent` | Replaces `analytics.json` | `userId?`, `type`, `provider`, `model`, `latencyMs`, `status`, `createdAt` | `{createdAt:-1}`, `{type:1,createdAt:-1}`; optional TTL |
| `RefreshToken` | Needed once short-lived access tokens are adopted (SEC-14) | `userId`, `tokenHash`, `expiresAt`, `revokedAt`, `userAgent` | TTL on `expiresAt`; `userId` |
| *(Phase 3 only)* `Document`, `DocumentChunk` | Needed only for RAG | chunk text, embedding, `userId`, `documentId` | vector index |

Not recommended: PostgreSQL, Redis (no justification at current scale).

---

## 11. API Endpoint Inventory

Mounted in `server/server.js:188-190`. Auth column: **JWT** = `authenticateToken` middleware; **Optional** = token parsed by `resolveUserId`, falls back to body/query/`default_user`; **None** = open.

| Method | Endpoint | Route file | Authentication | Request fields | Response | Status |
|---|---|---|---|---|---|---|
| POST | `/api/auth/signup` | `auth.js:12` | None | `username,email,password` | `201 {message,token,user}`; 400/500 `{error}` | Working; no rate limit |
| POST | `/api/auth/login` | `auth.js:81` | None | `loginIdentifier,password` | `{message,token,user}`; 401 | Working; enumeration |
| GET | `/api/auth/me` | `auth.js:128` | JWT | – | `{user}`; 404 | Working |
| POST | `/api/auth/forgot-password` | `auth.js:144` | None | `emailOrUsername` | `{message,resetToken,email,username}` | **Insecure (SEC-01)** |
| POST | `/api/auth/reset-password` | `auth.js:176` | None | `emailOrUsername,resetToken,newPassword` | `{message}`; 400/404 | Working; brute-forceable |
| DELETE | `/api/auth/delete-account` | `auth.js:219` | JWT | `password` (body) | `{message}` | Partial (SEC-19) |
| POST | `/api/chat/translate` | `chat.js:16` | None | `text,targetLanguage` | `{translatedText,targetLanguage}` | Working; open |
| POST | `/api/chat/generate-image` | `chat.js:33` | None | `prompt` | `{response}` (markdown) | **Unused by frontend** |
| POST | `/api/chat/code-assistant` | `chat.js:51` | None | `code,language,mode,model` | `{analysis}` | Working; open |
| POST | `/api/chat/generate` | `chat.js:90` | Optional | `prompt,history[],attachments[],model,targetLanguage\|language` (+`userId`) | `{response,newMemories,totalMemoriesCount}`; 400/500 | Working; broadcasts to all sockets |
| GET | `/api/chat/memory` | `chat.js:159` | Optional | `?userId` | `{memories,mongoStatus}` | **IDOR (SEC-02)** |
| POST | `/api/chat/memory` | `chat.js:172` | Optional | `key,value,category,rawText,userId` | `201 {memory,mongoStatus}` | **IDOR** |
| DELETE | `/api/chat/memory/:id` | `chat.js:191` | Optional | `:id`, `userId` | `{message}`; 404 | **IDOR** |
| DELETE | `/api/chat/memory` | `chat.js:206` | Optional | `userId` | `{message}` | **IDOR / NoSQL (SEC-11)** |
| GET | `/api/chat/search` | `chat.js:218` | Optional | `?q,userId` | `{success,query,resultsCount,results{chats,files,prompts,commands,memories}}` | **IDOR; returns attachment data** |
| GET | `/api/chat/conversations` | `chat.js:347` | JWT | `?search` | `{conversations}` | Working (no pagination) |
| POST | `/api/chat/conversations` | `chat.js:359` | JWT | `title` | `201 {conversation}` | Working |
| GET | `/api/chat/conversations/:id` | `chat.js:371` | JWT | – | `{conversation}`; 404 | Working (ownership enforced) |
| POST | `/api/chat/conversations/:id/messages` | `chat.js:385` | JWT | `question,answer,attachments[]` | `201 {conversation,message}` | Working; auto-creates conversation with client id |
| PATCH | `/api/chat/conversations/:id` | `chat.js:405` | JWT | `title` | `{message,conversation}` | Working |
| DELETE | `/api/chat/conversations/:id` | `chat.js:425` | JWT | – | `{message}` | Working |
| DELETE | `/api/chat/conversations` | `chat.js:440` | JWT | – | `{message}` | Working |
| GET | `/api/chat/history` | `chat.js:453` | JWT | – | `{history}` | Legacy; **unused** |
| POST | `/api/chat/history` | `chat.js:459` | JWT | `messages[]` | `{message,history}` | Legacy; **unused** |
| GET | `/api/analytics/overview` | `analytics.js:7` | **None** | `?timeRange` | `{success,timestamp,data}` incl. user directory | **Open (SEC-04)** |
| POST | `/api/analytics/reset` | `analytics.js:28` | **None** | – | `{success,message,data}` | **Open** |
| GET | `/api/analytics/export` | `analytics.js:43` | **None** | – | JSON attachment | **Open** |
| GET | `/api/health` | `server.js:193` | None | – | `{status,time,realtime}` | Unused by frontend |
| GET | `/{*splat}` | `server.js:208` | None | – | SPA `index.html` (non-`/api`) | Working in production |

**Frontend ↔ backend mismatches.**

| Finding | Detail |
|---|---|
| Unused backend endpoints | `/api/chat/generate-image`, `/api/chat/history` (GET/POST), `/api/health`; Socket event `message:send_instant` and `instant_message_received` never used by UI. |
| Frontend calls without matching route | None found – every `fetch('/api/…')` in `src/` resolves to a registered route. |
| Missing auth headers in the frontend | Analytics (3 calls), translate, code-assistant. |
| API base URL | Relative `/api` (Vite proxy in dev, same-origin in prod); no env-based base URL, so a split deployment is unsupported. |
| Inconsistency | Two-step persistence (generate, then POST messages) can leave the answer shown but unsaved if the second call fails (error only logged, `App.jsx:1529-1531`). Language param accepted as `targetLanguage` or `language`. |

### 11.1 Key workflow: chat generation (updated post-Phase 7)

> **Historical note:** The legacy keyword tool router, global Socket.IO broadcasts, and client-side second upload were replaced in Phases 1C, 2.9, 2.10, 3.7–3.8, and 4.3–4.6. See [`docs/architecture.md` §4](docs/architecture.md#4-chat-request-lifecycle) for the complete sequence diagram.

```mermaid
sequenceDiagram
  participant FE as Frontend (useChatStream + client.js)
  participant R as POST /api/chat/generate(/stream)
  participant PERS as chatPersistenceService
  participant AI as aiService + contextBuilder + modelRouter
  participant RAG as memoryService & chatRetrievalService
  participant P as Provider Adapters + toolCallLoop
  participant IO as Socket.IO (user:id room)
  FE->>R: prompt, attachments, model, scope, profile (+Bearer JWT, AbortSignal)
  R->>R: optionalAuth, rateLimit, validateBody
  R->>PERS: resolveOrValidateConversation & idempotency check
  R->>IO: io.to("user:" + userId).emit("bot_typing_start")
  R->>AI: generateAIResponseStream / generateAIResponse
  AI->>RAG: retrieveRelevantMemories + retrieveChatContext (parallel)
  AI->>P: modelRouter -> adapter (streaming + structured tool calling + fallback)
  P-->>R: SSE chunks / tool_trace / final response + usage + citations
  R->>PERS: persistMessagePairAtomic (user + assistant + GridFS + usage)
  R->>IO: io.to("user:" + userId).emit("instant_message_received")
  R-->>FE: SSE done / JSON {conversationId, userMessage, assistantMessage, citations}
```

---

## 12. AI Provider Integration Audit

### 12.1 Providers actually integrated

| Provider | Implementation | Models (as coded) | Lines |
|---|---|---|---|
| Google Gemini | `@google/genai` SDK `ai.models.generateContent`, then raw REST `generativelanguage.googleapis.com/v1beta/…:generateContent?key=` fallback; optional `googleSearch` grounding tool | `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-flash-latest`, `gemini-pro-latest` (tried in order) | `aiService.js:994-1111` |
| OpenAI | `openai` SDK `chat.completions.create`, temperature 0.7; images via `image_url` data URIs | `gpt-4o-mini` | `:332-401` |
| Groq | `openai` SDK with `baseURL: https://api.groq.com/openai/v1`; tries 3 models in order; breaks on 401/403 | `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant` | `:462-546` |
| OpenRouter ("Copilot") | raw `fetch` to `openrouter.ai/api/v1/chat/completions`, 6 s timeout, key from `OPENROUTER_API_KEY` or `COPILOT_API_KEY` | `meta-llama/llama-3.3-70b-instruct:free` | `:406-454` |
| DALL-E 3 / Pollinations | `imageService.js` | `dall-e-3` / URL generation | `:78-155` |

> Model identifiers (e.g. `gemini-3.6-flash`) could not be validated against provider catalogues offline – **Unable to verify**. They are hard-coded in four places.

### 12.2 Behaviour and gaps

| Topic | Finding |
|---|---|
| Provider selection | `model` from the request body; `auto`/`gemini`/unknown → Gemini first. `groq`, `openai`, `copilot` route explicitly (`:1243-1261`). |
| Fallback chain | If the primary returns `null`, tries OpenAI (if key) → Groq (if key) → OpenRouter (if key) (`:1263-1289`), regardless of the user's explicit selection and without telling the user. |
| Failure notice | Hard-coded text always names Gemini/OpenAI/Groq even when keys are absent (`:1312-1321`). The previous offline engine is intentionally bypassed (dead code, lint errors). |
| Prompt construction | Four near-identical copies of system prompt + history + doc/search injection (`:341-382`, `:410-431`, `:478-507`, `:1014-1050`). |
| System prompt | Gemini's system text is *always* the "STRICT CURRENT NEWS RULES" prompt (`:1015`), even for non-news prompts, and is sent as a fake user/model turn pair rather than a system instruction. |
| Conversation history | `[{question, answer}]` from the client, trusted and unbounded; no token counting or windowing. |
| Memory injection | All memories appended to system prompt (`:1162`). |
| Document context | Entire extracted text in the user turn; no truncation. |
| Search integration | Gemini native grounding first; fallback scrapes Google News RSS + DDG HTML (regex), Wikipedia as background, then synthesises with Gemini→OpenAI→Groq. |
| Retry/backoff | None. "Fallback" = try next model. Gemini SDK and REST loops attempt the same four models twice with the same key. |
| Timeouts | Explicit only on OpenRouter, Gemini REST (6 s) and search fetches (4–5 s). OpenAI/Groq/Gemini-SDK calls use SDK defaults (no explicit timeout). Worst-case sequential latency across all attempts is very large. |
| Token limits / cost | No `max_tokens`; no usage capture; no per-user budgets. |
| Streaming | Not implemented. |
| Error handling | Provider errors swallowed to `null`; only `console.warn`; no error classification returned to the caller. |
| Duplication | Prompt assembly (×4), model-loop logic (×3), search-intent code, key presence checks, `new Date().toISOString()` date strings. |
| Silent capability loss | Images are dropped when the chain reaches Groq/OpenRouter (§5 #49). |
| Provider stats | Analytics records the *requested* model, not the provider that answered. |

### 12.3 Service dependency diagram (updated post-Phase 7)

> **Historical note:** `aiService.js` was decomposed in Phase 2 into `server/ai/` (provider adapters, `providerRegistry`, `modelRouter`, `contextBuilder`, `searchService`, `toolCallLoop`, `errors`), `server/tools/` (centralized registry), `server/agents/` (profiles, limits, Deep Research), and `server/rag/`. The dead offline engine was removed in Phase 2.8 (offline code analysis remains clearly separated in `server/services/offlineCodeAnalysis.js`).

```mermaid
flowchart LR
  CHAT["routes/chat.js"] --> AIS["services/aiService.js"]
  CHAT --> PERS["chatPersistenceService.js"]
  CHAT --> IMGS["imageService.js"]
  CHAT --> TRS["translationService.js"]
  CHAT --> MEMS["memoryService.js"]
  CHAT --> ANS["analyticsService.js"]
  AIS --> CTX["ai/contextBuilder.js"]
  AIS --> ROUTER["ai/modelRouter.js"]
  AIS --> LOOP["ai/toolCallLoop.js"]
  AIS --> DR["agents/deepResearch/"]
  AIS --> RAG["rag/chatRetrievalService.js"]
  AIS --> SRCH["ai/searchService.js"]
  LOOP --> TREG["tools/registry.js"]
  ROUTER --> PREG["ai/providerRegistry.js"]
  PREG --> ADAP["providers/{gemini,openai,groq,openrouter}.js"]
  ADAP --> EXT["External LLM APIs"]
  SRCH --> WEB["RSS / DDG / Wikipedia"]
  PERS & MEMS & ANS & RAG --> REPOS["repositories/ -> MongoDB + GridFS"]
```

### 12.4 Implemented modular AI architecture (Phase 2–4 complete)

```mermaid
flowchart LR
  ROUTE["routes/chat.js"] --> ORCH["aiService + agentProfiles"]
  ORCH --> CTX["ai/contextBuilder.js<br/>(history window, memories, RAG, citations)"]
  ORCH --> ROUTER["ai/modelRouter.js<br/>(capabilities, health, fallback)"]
  ORCH --> TOOLSX["ai/toolCallLoop.js + tools/registry.js<br/>(JSON Schema validation, limits, audit)"]
  ROUTER --> REG["ai/providerRegistry.js"]
  REG --> GEM["providers/gemini.js"]
  REG --> OAI["providers/openai.js"]
  REG --> GRQ["providers/groq.js"]
  REG --> ORT["providers/openrouter.js"]
  ORCH --> USAGE["chatPersistenceService & analyticsService<br/>-> Message.usage + AnalyticsEvent"]
```

Each adapter implements `generate({messages, system, images, tools, stream, signal})` and returns `{text, usage, provider, model}`; shared timeout/retry/backoff, error taxonomy (auth/quota/unavailable), and optional SSE streaming live in one place. Existing models/providers stay the same.

---

## 13. Memory System Audit

| Question | Answer (evidence) |
|---|---|
| Type | **Heuristic, structured key/value** memory. Not semantic, not vector-based. No embeddings/vector code exists (grep of `embedding`, vector libs: none). |
| Extraction | Regex patterns (`memoryService.js:139-250`): name, location, favourites, occupation, explicit "remember", generic "my X is Y". |
| Categorisation | Pattern-assigned: identity, location, preference, custom, fact. Schema enum also has `project` (never assigned automatically). |
| Persistence | MongoDB (when connected) + always JSON copy; reads prefer Mongo. |
| User isolation | Keyed by `userId`; **bypassable** and guests share `default_user` (SEC-02). |
| Retrieval | `getUserMemories` (all, sorted by `updatedAt`) – no ranking. |
| Injection | `formatMemoriesForContext` → appended to system prompt for every provider (OpenRouter included). |
| Edit/delete | Delete one / clear all via UI; "edit" only by re-adding the same key. |
| Duplicate detection | Exact lower-cased key; semantic duplicates (`name` vs `full_name`) not handled. |
| UI | `AIMemoryModal.jsx` (add form with 5 categories, list, delete, clear, Mongo status). |

**Confirmed accuracy problems:** (a) `"I am tired"` / `"I'm exhausted"` stores `name = tired` because only a short stop-list is applied (`:138-157`), overwriting a real name via upsert on key `name`; (b) generic "my X is Y" captures arbitrary statements ("my code is not working" → key `code`); (c) memory IDs differ between Mongo (`ObjectId`) and JSON (UUID), so delete/reappear inconsistencies occur after a Mongo outage (ISSUE DB-03); (d) a Mongo write with an invalid `category` throws and is swallowed, leaving only the JSON copy (`:57-69`).

---

## 14. Document Processing and RAG Audit

| Question | Answer |
|---|---|
| Supported types | PDF (`pdf-parse`), DOCX (`mammoth`), images (passed to vision-capable providers), everything else decoded as UTF-8 text. |
| Validation | None server-side (type from client MIME/extension); size limit only in the browser (200 MB) and the 200 MB JSON body cap. |
| Pipeline | Browser → base64 data-URL in JSON → `parseAttachment` → full text injected as `--- BEGIN ATTACHED FILE … ---` in the user turn (`aiService.js:1165-1167`). |
| Context limits | None – large documents can exceed provider context and fail with a generic notice. |
| Persistence | Base64 stored inside the conversation message (`db.js:158-164`); extracted text is not stored. The follow-up turn does **not** include prior attachments (history is Q/A text only), so the model "forgets" the document. |
| Error handling | Parser errors are returned as a text string embedded into the prompt (`fileParserService.js:93-100`). |
| **RAG?** | **No.** No chunking, embeddings, retrieval, ranking, multi-document selection or citations. This is direct extraction + prompt stuffing. |

---

## 15. Coding Assistant Audit

| Capability | Status | Evidence |
|---|---|---|
| Code explanation / debugging / review / optimisation / Big-O | LLM prompts per mode | `aiService.js:1481-1503`; UI buttons in `CodeAssistantModal.jsx:82-130` |
| Language support | 15 selectable languages (UI), passed as a label to the prompt | `CodeAssistantModal.jsx:176-194` |
| Auto-detect | Only inside offline fallback (`detectLanguage`, substring checks) | `aiService.js:1352-1364` |
| Offline fallback | Heuristic text templates; "Optimized code" = original code + comment; bug list from 2 regex checks | `:1366-1476` – should not be presented as analysis |
| Execution | Not implemented (no sandbox) | – |
| Formatting | Fenced code with copy button in chat | `App.jsx:557-577` |
| Model choice | Inherits the global model selector; chain Gemini→OpenAI→Groq→OpenRouter→offline | `:1505-1533` |
| Security | Code is only sent to LLMs; nothing executed. Endpoint is unauthenticated (SEC-10). | – |

---

## 16. Search and External Tools Audit

**Tool selection mechanism: hard-coded rules + keyword matching** (`toolsService.js:58-300`), not function calling. The router executes *before* the LLM for non-"current info" prompts without attachments (`aiService.js:1137-1149`).

**Executed probe (network-free, side-effect-free) of `executeToolIfMatched`:**

| Prompt | Result | Verdict |
|---|---|---|
| "tell me something interesting" | Crypto Market Overview (Bitcoin) | **False positive** – substring `eth` in "something" (`:134`) |
| "I wonder whether it will rain" | Crypto Market Overview | **False positive** – "whether" |
| "book a flight to Delhi" | Fabricated "Book Search" result | **False positive** (`startsWith('book')`, `:283`) |
| "movie recommendations for tonight" | Fabricated Inception card | **False positive** (`:272`) |
| "image processing basics" | Fixed Unsplash image "search" | **False positive** (`:253`) |
| "What is a hashmap?" | Hash generator output | **False positive** (`includes('hash')`, `:188`) |
| "Explain the language model architecture" | `null` (falls through to LLM) | Correct |
| "2+2" | Calculator result | Correct |

**Tool reality table**

| Tool | Real? | Notes |
|---|---|---|
| Calculator, BMI, age, countdown, unit converter, text stats, UUID, base64, hash, JSON format, password, QR (via qrserver.com) | Real logic | Password uses `Math.random` (not CSPRNG) – unsuitable for real passwords. MD5 provided. |
| Weather (wttr.in), dictionary, IP lookup (ipapi.co), Wikipedia summary, GitHub user | Real call, **fabricated fallback** on failure | e.g. `toolsService.js:662-666` returns invented weather. |
| Currency | Static table of 7 rates (`:459`) | Not live; unknown code → rate 1. |
| Crypto, movie, book, stopwatch, regex tester, URL shortener, image search | **Mock/static** | Output looks authoritative but is invented. |
| Real-time web search | Real (Gemini grounding / RSS+DDG scraping) | Regex-scraped HTML; depends on external services (Unable to verify live). |
| GitHub | Profile lookup only | No repos/issues/PR integration despite GitHub being listed as a feature area. |

**Search result processing:** URL de-duplication, domain credibility scoring list, junk meta-description regex filter, Wikipedia demotion (`aiService.js:798-989`). Snippet text is placed in the prompt unsanitised (SEC-16).

---

## 17. Image, Voice and Translation Audit

**Image.** Generation and understanding are distinct: *generation* = `imageService.generateAIImage` (DALL-E 3 else Pollinations URL; triggered by regex `isImageGenerationPrompt` before the LLM, or `/generate-image`); *understanding* = image bytes passed as multimodal parts to Gemini and OpenAI only (silently dropped for Groq/OpenRouter). No image history/storage, no moderation, Pollinations URL embeds the prompt (privacy), the browser loads the remote image directly. `imageService.js` imports `node-fetch`, which is **not a declared dependency** (ISSUE DEP-02).

**Voice.** Entirely browser-side: `SpeechRecognition` (`App.jsx:79-136`, `continuous=false`, interim results, language from the selected translation language, auto-send on end, alerts for unsupported/denied) and `speechSynthesis` (`:1136-1214`, voices, rate, pitch, auto-speak, markdown stripped). No server involvement, no recording state beyond `isListening`; works only on supporting browsers (**Unable to verify** in a browser).

**Translation.** `translationService.translateText` splits around code fences, chunks long paragraphs (~600 chars), runs chunks in unbounded `Promise.all`, tries the unofficial Google `gtx` endpoint then MyMemory (truncates to 500 chars) then returns the original text silently. 16 languages with BCP-47 speech codes duplicated in `translationService.js`, `constants/languages.js` and `MultiLanguageModal.jsx`. No translation history. Reply translation is applied on top of an LLM instruction to answer in the target language (double handling, ISSUE AI-05).

---

## 18. Analytics Audit

| Item | Finding |
|---|---|
| Storage | `server/data/analytics.json` (in-memory object persisted with `writeFileSync` on **every** event). |
| Tracked | Total messages, daily messages/active users/signups/commands/models, per-model latency (min/max/avg), feature counters, language counters, guest count. |
| Dashboard | KPI cards, 7-day timeline, command/model/feature bars, latency table, admin user table (`AnalyticsDashboardModal.jsx`). |
| Export / reset | Both exist; both unauthenticated (SEC-04). |
| Accuracy defects | (a) `guestCount` increments on every guest message because `'guest'` is never pushed to `activeUsers` while the identifier is `default_user` (`analyticsService.js:123-131`); (b) `/image` and `/code` endpoints are tracked as messages with `userId:'system'` and a hard-coded model (`chat.js:42,65`) and code assistant is counted twice in `modelUsage` (`trackFeature` + `trackMessage`); (c) provider stats reflect the requested model, not the actual provider; (d) `groq` not in default model keys; (e) timelines use UTC dates. |
| Scale | Whole-file rewrite per event; unbounded `dailyStats` growth; `activeUsers` arrays. |
| Authorization | None; no role model. |

---

## 19. Real-Time Communication Audit

Configured in `server/server.js:27-182`; client in `src/socket.js`.

| Aspect | Finding |
|---|---|
| Config | `new Server(server, {cors:{origin:'*'}})`; default transports, default `maxHttpBufferSize` (1 MB). |
| Authentication | Handshake `auth.token` verified with `jwt.verify` using `server.js`'s secret (differs from REST middleware default); failure → guest. `user:authenticate` event allows unsigned identity (SEC-05). |
| Events | `users:get_online`, `user:authenticate`, `typing:start/stop`, `message:send_instant`, `ping_check`, `disconnect`; server emits `socket:connected`, `online_users_update`, `user_typing_*`, `instant_message_received`, `bot_typing_*`. |
| Rooms | None. Everything uses `io.emit` / `socket.broadcast.emit`. |
| Authorization | None per event. |
| Validation / rate limiting | None; payloads spread into outgoing events (`:156-163`). |
| Disconnect handling | Removes from the Map, emits typing stop, re-broadcasts presence. Multiple tabs appear as multiple users. |
| Scalability | In-memory `Map`; breaks under multi-instance without an adapter. |
| Frontend | Reconnect (10 attempts); every token change does `disconnect().connect()` plus a redundant `user:authenticate` emit. Subscribes to presence, typing, bot-typing; ignores `instant_message_received`. |

---

## 20. Dependency Audit

Versions from `package.json`, `package-lock.json` (lockfileVersion 3) and `node_modules/*/package.json` (all three agree for direct dependencies unless stated).

| Package | Installed version | Purpose | Usage found | Recommendation |
|---|---|---|---|---|
| `@google/genai` | 2.16.0 | Gemini SDK | `aiService.js:1` | Keep |
| `bcryptjs` | 3.0.3 | Password hashing | `routes/auth.js` | Keep (consider native `bcrypt`/`argon2` later) |
| `cors` | 2.8.6 | CORS | `server.js` | Keep; configure allow-list |
| `dotenv` | 17.4.2 | Env loading | `server.js:1` | Keep |
| `express` | 5.2.1 | HTTP server | all routes | Keep |
| `jsonwebtoken` | 9.0.3 | JWT | auth, middleware, sockets | Keep; pin algorithm, add claims |
| `mammoth` | 1.12.0 | DOCX text | `fileParserService.js` | Keep; add limits |
| `mongoose` | 9.9.1 | MongoDB ODM | `models/Memory.js`, `db/mongo.js`, `memoryService.js` | Keep; expand usage |
| `openai` | 7.8.0 | OpenAI + Groq (OpenAI-compatible) | `aiService.js:2` | Keep |
| `pdf-parse` | 2.4.5 | PDF text | `fileParserService.js` (compat shim for v1/v2) | Keep; remove shim after pinning |
| `react` / `react-dom` | 19.2.7 / 19.2.7 | UI | `src/` | Keep |
| `socket.io` | 4.8.3 | Realtime server | `server.js` | Keep |
| `socket.io-client` | 4.8.3 | Realtime client | `src/socket.js` | Keep |
| `supersimpledev` | 8.6.4 | (course helper package) | **No import found** in `server/`, `src/`, config | **Unused – remove in a later phase** |
| `node-fetch` | 3.3.2 (**not declared**; transitive via `gaxios`) | HTTP | `imageService.js:1`, `translationService.js:1` | **Undeclared dependency** – replace with built-in `fetch` (Node ≥18) or declare it |
| `@eslint/js` | 9.39.4 | Lint | `eslint.config.js` | Keep |
| `eslint`, `eslint-plugin-react`, `-react-hooks` (5.2.0), `-react-refresh`, `globals` | 9.39.4, 7.37.5, 5.2.0, 0.4.26, 15.15.0 | Lint | config | Keep |
| `@types/react`, `@types/react-dom` | 19.2.17, 19.2.3 | Types | **No TypeScript in repo** | Optional/removable |
| `@vitejs/plugin-react` | 4.7.0 | React plugin | `vite.config.js` | Keep |
| `vite` | 6.4.3 | Build/dev | scripts | Keep |

**Findings.**

| Topic | Result |
|---|---|
| Unused | `supersimpledev`; `@types/*` (no TS). |
| Undeclared | `node-fetch` (works only through a transitive dependency). |
| Duplicate functionality | `node-fetch` vs native `fetch` (both used); two Gemini call mechanisms (SDK + REST). |
| Missing runtime deps | `helmet`, rate limiter, validation library (`zod`/`joi`), upload middleware (`multer`), structured logger. |
| Missing dev deps | Test runner (Vitest/Jest), Supertest, React Testing Library, Prettier, `eslint-plugin-jsx-a11y`. |
| Missing scripts | `test`, `start`, `lint:fix`, `format`; no `engines` field. |
| ESLint config | `settings.react.version: '18.3'` while React 19 is installed; `ecmaVersion` 2020 with parser `latest`; Node and browser globals merged for all files. |
| Outdated | Direct deps resolve to current-looking majors; **latest-version/outdated status is Unable to verify** (no network). |
| Security advisories | **Unable to verify** – `npm audit --omit=dev` failed with `ENOTFOUND registry.npmjs.org`. |
| Config | `.gitignore` ignores `.env*` (except `.env.example`) and `dist`, but **not** `server/data/`. `.env.example` lacks `GOOGLE_API_KEY`/`COPILOT_API_KEY`/`MONGO_URI` aliases that the code also reads. `dev.js` spawns with `shell:true` and hand-rolled SIGINT handling. `vite.config.js` has only the `/api` proxy (no `/socket.io` proxy; the client connects directly to `:5000`). |

---

## 21. Build and Lint Results

| Command | Executed | Exit code | Result | Notes |
|---|---|---|---|---|
| `npm run build -- --outDir <temp audit dir> --emptyOutDir` | Yes | **0** | ✅ Success – Vite 6.4.3, 89 modules, built in 3.21 s | Output directed to a temporary directory under the audit scratch area; the existing `dist/` was **not** touched. Bundle: JS 380.02 kB (gzip 110.26 kB), CSS 91.50 kB (gzip 15.50 kB). Bundle file names match the existing `dist/`, i.e. `dist/` corresponds to current source. No warnings. |
| `npm run lint` (`eslint .`) | Yes | **1** | ❌ **Fails: 5 problems (4 errors, 1 warning)** | See table below. |
| `npm test` | Not applicable | – | No `test` script exists | Not run, **not counted as passed**. |
| `npm audit --omit=dev` | Executed, failed | 1 | Unable to verify | No network (`ENOTFOUND`). |

**Lint details**

| File:line | Rule | Issue |
|---|---|---|
| `server/server.js:117` | `no-unused-vars` (error) | `err` in catch unused |
| `server/services/aiService.js:4` | `no-unused-vars` (error) | `getSmartOfflineDocumentResponse` imported, never used |
| `server/services/aiService.js:12` | `no-unused-vars` (error) | `getSmartOfflineResponse` defined, never used (≈300 dead lines) |
| `src/components/Header.jsx:53` | `no-unused-vars` (error) | prop `onLogout` unused |
| `src/components/DeleteAccountModal.jsx:44` | `react-hooks/exhaustive-deps` (warning) | missing dependency `accountList` |

Environment note: no install/update was run; `node_modules` was already present and consistent with the lockfile for direct dependencies. Vite may write its cache under `node_modules/.vite` (ignored by git).

---

## 22. Testing Status

| Type | Status |
|---|---|
| Unit / integration / API / frontend / E2E / security / provider-mock tests | **None exist.** No test files, no test framework, no `test` script, no CI. |
| Auth tests, error-path tests | None. |

**Critical test cases for future phases** (not created now):

1. Auth: signup validation, duplicate race, login errors, JWT expiry/tamper/`alg` confusion, reset flow (code never in response, attempt limits, single use), deleted-user token rejection.
2. Authorization: every route with no/foreign/forged token; `userId` in body/query ignored; operator-injection bodies rejected; analytics admin-only.
3. Socket: unauthenticated connection policy, spoofed `user:authenticate`, no cross-user broadcasts, rate limits.
4. AI: provider adapter contract tests with mocked HTTP (success, 429, 401, timeout, malformed); fallback ordering; history windowing; image-capable provider selection.
5. Tools: router false-positive regression suite (the probe prompts above), calculator limits.
6. Memory: extraction precision on a labelled prompt set ("I am tired"), dedup, delete consistency, user isolation.
7. Documents: PDF/DOCX/TXT fixtures, oversize/corrupt files, scanned PDF, prompt-injection fixtures.
8. Persistence: repository tests against an in-memory MongoDB; JSON→Mongo migration idempotency and dry-run.
9. Frontend: `FormattedMessage` rendering, auth flow, stop-generation abort, modal accessibility (axe).
10. Load: large-attachment and large-body rejection.

---

## 23. Performance and Scalability

| Area | Finding (evidence) | Recommendation |
|---|---|---|
| Sync file I/O | Every request-path DB/analytics operation calls `readFileSync`/`writeFileSync` on a pretty-printed whole-file JSON (`db.js:23-50`; `analyticsService.js:81-88`). | Move to MongoDB (async, indexed). |
| Large JSON | Base64 attachments embedded in conversation messages; `getConversationsByUser` returns full messages incl. attachments (`db.js:108-126`; `chat.js:347-356`). | Metadata list endpoint + paginated messages; external file storage. |
| Search | `/chat/search` scans all conversations/messages in memory; empty query returns all attachment data (`chat.js:287-298`). | Mongo text indexes, pagination, limits. |
| Unbounded history | Client sends full history each turn; server forwards all of it. | Window/summarise; server-side history by conversation id. |
| Payload size | 200 MB bodies; attachments uploaded twice (generate + save). | Upload once, reference by id; 1–10 MB limits. |
| Latency | Sequential provider/model fallbacks (up to 4 Gemini SDK + 4 Gemini REST + OpenAI + 3 Groq + OpenRouter), partial timeouts only; translation adds a second network hop; web search runs RSS then DDG sequentially. | Provider health/circuit breaker, per-attempt timeout (`AbortSignal.timeout`), parallelise search sources, drop Gemini REST duplicate. |
| Blocking | Regex heuristics and sync I/O share the single event loop. | Length caps; async I/O. |
| Frontend | 1,931-line component with 45 states re-renders broadly; no code splitting; single 380 kB JS bundle; `setChatMessages` on every keystroke state in `ChatInput` is local (good). | Extract components, `React.memo`, lazy-load modals. |
| Repeated requests | `fetchMemories()` on every token/user change and after each AI reply; conversations refetched after each message. | Update local state from responses. |
| Background work | Memory extraction runs inline (awaited before responding); analytics writes inline. | Fire-and-forget with queue; batch analytics writes. |
| Memory | `connectedUsers` Map and `analyticsState` held in memory; `activeUsers` arrays unbounded. | Aggregate in DB. |

No performance measurements were taken in this phase; the above are code-based observations, not benchmarks.

---

## 24. Technical Debt

Issue IDs: **F** functional, **AU** authentication, **AZ** authorization, **DB** database, **AI** AI integration, **API**, **FE** frontend, **PF** performance, **MT** maintainability, **TS** testing, **DOC** documentation, **DEP** deployment. Items marked *(potential)* are not conclusively established. Security items are detailed in §9 and cross-referenced here.

| ID | Sev | File:line | Existing behaviour | Expected | Why it matters | Resolution | Prereq |
|---|---|---|---|---|---|---|---|
| F-01 | High | `toolsService.js:117,134,188,253,272,283`; `aiService.js:1137` | Greedy substring tool router intercepts ordinary prompts (probe-confirmed) | Tools fire only on clear intent | Wrong answers before LLM is consulted | Structured tool calling / anchored intents | – |
| F-02 | High | `toolsService.js:232-261,271-291,459,566-586,638-667` | Fabricated/static data presented as real | Real data or explicit "unavailable" | Misleading users, résumé risk | Remove/label/replace with real APIs | – |
| F-03 | Medium | `App.jsx:1392-1395,1467-1478` | "Stop" doesn't abort; late reply still appears | Cancel request and ignore reply | Wasted quota, confusing UX | `AbortController` + request id guard | – |
| F-04 | Medium | `memoryService.js:138-157,234-250` | Over-eager extraction ("I am tired" → name) | Precise, confirmable extraction | Corrupts user profile data | LLM-assisted/structured extraction + confirmation | AI-refactor |
| F-05 | Medium | `analyticsService.js:123-131` | `guestCount` increments per guest message | Count unique guests | Wrong KPIs | Fix identity model (sessions) | AZ fixes |
| F-06 | Medium | `analyticsService.js:182-195`; `chat.js:64-65` | Code assistant double-counted; provider = requested model | Accurate usage | Misleading stats | `AnalyticsEvent` with actual provider | DB migration |
| F-07 | Medium | `App.jsx:1426-1433`; `db.js:158-164` | Documents not in follow-up context | Documents persist per conversation | Follow-ups about the file fail | Store extracted text/chunks per conversation | Phase 3 |
| F-08 | Low | `chat.js:284`; `db.js:158-164` | `att.text` never stored; `matchedInText` always false | Search file contents | Dead feature | Store extracted text | F-07 |
| F-09 | Low | `auth.js:198` | Missing `resetTokenExpiresAt` → no expiry | Always enforce expiry | Edge-case bypass | Require expiry | SEC-01 |
| AU-01 | Critical | → SEC-01 | Reset code returned | E-mail delivery | Account takeover | see §9 | e-mail provider |
| AU-02 | High | → SEC-06, SEC-08 | Default secrets, no rate limit | Fail-fast config, limiter | Token forgery, brute force | see §9 | config module |
| AU-03 | Medium | → SEC-14, SEC-15 | Long-lived un-revocable tokens in localStorage; enumeration | Short-lived + refresh | Persistent compromise | see §9 | `RefreshToken` model |
| AU-04 | Medium | `server.js:17` vs `middleware/auth.js:3` | Two different default secrets | One secret | Sockets/`resolveUserId` reject valid REST tokens when env unset | Central config | – |
| AZ-01 | Critical | → SEC-02, SEC-03 | Client-supplied userId; global broadcast | Identity from JWT; per-user rooms | Cross-user leakage | see §9 | – |
| AZ-02 | High | → SEC-04, SEC-05, SEC-10 | Open analytics, spoofed sockets, open paid endpoints | RBAC/auth | PII, cost abuse | see §9 | role field |
| DB-01 | High | `db.js:23-50` | JSON store: sync, non-atomic, errors swallowed | Transactional DB | Data loss/corruption | MongoDB repositories | – |
| DB-02 | High | `db.js:25-41` | Parse error → returns default object; next write overwrites file | Fail loudly, keep backup | Total data loss path | Remove JSON store | DB-01 |
| DB-03 | Medium | `memoryService.js:48-125`; `db.js:260-302` | Dual write with different ids; delete by id fails across stores; JSON never read when Mongo up | Single source | Divergence, resurrected memories | Mongo only; one-time reconcile | DB-01 |
| DB-04 | Medium | `db.js:27,40` | `defaultData` constant returned then mutated | Fresh object | In-memory state leak | Clone | – |
| DB-05 | Medium | `auth.js:34-54` | Check→hash(await)→insert race | Unique index | Duplicate accounts | Unique indexes + handle E11000 | DB-01 |
| DB-06 | Medium | `mongo.js`; `server.js:227` | Silent fallback; server starts before DB; no readiness | Explicit startup policy | Surprising persistence mode | Fail fast or visible degraded state | – |
| DB-07 | Medium | → SEC-19 | Incomplete deletion | Full erasure | Privacy | Deletion service | – |
| DB-08 | Low | `db.js:179-193` | Message POST auto-creates conversation with client-provided id | Reject unknown id | Duplicate/colliding ids | Validate | – |
| AI-01 | High | `aiService.js` whole file | God module, 4× duplicated prompt code | Adapters | Hard to extend/test | §12.4 | tests |
| AI-02 | Medium | `aiService.js:1015` | News-rules system prompt for every Gemini call; fake user/model priming turn | Task-appropriate `systemInstruction` | Degrades answers | Prompt builder | AI-01 |
| AI-03 | Medium | `aiService.js:1263-1289,1312-1321` | Silent fallback; generic failure text names providers regardless of config | Report actual provider/error | Debuggability, honesty | Return provider + error class | AI-01 |
| AI-04 | Medium | `callGroq` (`:462`), `callOpenRouter` (`:406`) | Images silently dropped | Skip incapable providers when images present | Hallucinated answers about images | Capability flags | AI-01 |
| AI-05 | Medium | `translationService.js:45-57`; `aiService.js:1331-1338` | LLM instructed to answer in language and then post-translated | One mechanism | Latency, quality, privacy | Prefer native LLM output | – |
| AI-06 | Medium | `aiService.js` (no `max_tokens`, no timeouts on SDK calls) | No token limits/cost/timeouts | Budgets, deadlines | Runaway cost/latency | Adapter-level limits | AI-01 |
| AI-07 | Low | `aiService.js:12-317,4,67-69` | ~300 lines of dead offline engine, duplicate `if (toolResult)` | Remove | Lint errors, confusion | Delete after tests | – |
| AI-08 | Low | `aiService.js:1007-1012,388,472-476` | Hard-coded model ids in four places | Config-driven | Breakage on model retirement; unverified ids | Model config file | – |
| AI-09 | Medium | → SEC-16 | Prompt-injection surfaces | Delimited, bounded context | Safety | see §9 | – |
| API-01 | Medium | `chat.js` | Inconsistent response envelopes/status codes (invalid token → 403, mixed `{error}` / `{message}`) | Uniform contract | Client complexity | Response helper + error middleware | – |
| API-02 | Medium | `chat.js:90-154` | No input validation/size caps for `history/attachments/model/language` | Schema validation | Abuse, crashes | `zod`/`joi` | – |
| API-03 | Low | `chat.js:33`, `:453-467` | Unused endpoints (`generate-image`, `history`) | Remove or document | Attack surface | Deprecate | – |
| API-04 | Medium | `chat.js:131-140` | Two-step persist (generate then save) can drop answers | Server persists on generate | Lost messages | Persist server-side atomically | DB-01 |
| FE-01 | Medium | `App.jsx` | 1,931-line monolith, 45 states | Modular components/hooks | Maintainability | Incremental extraction | tests |
| FE-02 | Medium | `App.jsx:547-635` | Mini-markdown lacks lists/tables/links/inline code/LaTeX | Full markdown renderer (sanitised) | Broken rendering of model output | `react-markdown` + sanitise | – |
| FE-03 | Medium | repo-wide | Accessibility gaps (no dialog roles, focus management, live regions) | WCAG basics | Usability | Modal primitive with focus trap | FE-01 |
| FE-04 | Low | `App.jsx:82,119,148`; `Sidebar.jsx:90,97` | Native `alert/confirm` | In-app dialogs/toasts | UX consistency | Toast + confirm component | – |
| FE-05 | Low | CSS | `@media` in 5/14 files | Responsive by default | Mobile usability *(potential – unverified visually)* | Responsive audit | – |
| FE-06 | Low | `App.jsx:1455` | Toast always says "Saved to MongoDB" | Accurate storage message | Misleading | Use `source` | – |
| FE-07 | Low | `PromptLibraryModal.jsx` | Custom prompts only in localStorage | Server-side per user | Data loss | `Prompt` model | DB-01 |
| FE-08 | Low | `Header.jsx:28-32` | Groq not selectable; model labels inaccurate | Model list from backend | Confusion | `/api/models` | AI-01 |
| PF-01 | High | → SEC-09 | 200 MB bodies, double upload | Limits, single upload | DoS/perf | see §9 | – |
| PF-02 | Medium | `chat.js:218-342` | Full-scan search, returns attachment bytes | Indexed paginated search | Slow/huge responses | Mongo text index | DB-01 |
| PF-03 | Medium | `aiService.js` | Sequential fallbacks, duplicate Gemini SDK+REST attempts | Bounded latency | Slow worst-case | Timeouts, circuit breaker | AI-01 |
| PF-04 | Low | `analyticsService.js` | Whole-file rewrite per event | Async event inserts | Contention | `AnalyticsEvent` | DB-01 |
| MT-01 | Medium | `chat.js:223-244` | Prompt/command catalogues duplicated server/client | Single source | Drift | Shared constants/API | – |
| MT-02 | Low | repo-wide | Languages list ×3; JWT secret ×3; `fetchWithTimeout` partial reuse | DRY | Drift | Shared modules | – |
| MT-03 | Low | repo-wide | `console.log` debugging noise | Structured logger | Operability | `pino` | – |
| TS-01 | High | repo | No automated tests of any kind | Test pyramid | Refactors unsafe | Phase 7 (but seed tests in Phase 1) | – |
| TS-02 | Medium | `eslint.config.js:23` | Lint fails; React version setting says 18.3 | Green lint in CI | Gate unusable | Fix rules/config | – |
| DOC-01 | Medium | `README.md` | Vite template, no setup/architecture/env docs | Real README | Onboarding, résumé | Phase 8 | – |
| DOC-02 | Low | `.env.example` | Missing alias variables (`GOOGLE_API_KEY`, `COPILOT_API_KEY`, `MONGO_URI`) | Complete | Misconfig | Update | – |
| DEP-01 | High | `server/data/*` | Runtime data tracked in git | Untracked | Data/PII in history | → SEC-07 | – |
| DEP-02 | Medium | `imageService.js:1`; `translationService.js:1` | Undeclared `node-fetch` | Declared or removed | Breaks on tree change | Use built-in `fetch` | – |
| DEP-03 | Low | `package.json` | Unused `supersimpledev`, `@types/*` | Clean deps | Supply chain/bloat | Remove | – |
| DEP-04 | Medium | repo | No Docker, CI, health/readiness, graceful shutdown, `engines`, `start` script | Reproducible deploys | Phase 7 gap | Phase 7 | – |
| DEP-05 | Low | `dev.js` | `shell:true`, manual signal handling, no Windows-safe kill of child tree | Robust launcher | Orphan processes | `concurrently` or npm-run-all | – |

**Total tracked issues: 60** (F 9, AU 4, AZ 2, DB 8, AI 9, API 4, FE 8, PF 4, MT 3, TS 2, DOC 2, DEP 5). Nine rows (AU-01…03, AZ-01/02, AI-09, PF-01, DB-07, DEP-01) are cross-references to §9 security findings rather than separate defects, so there are 51 issues that are not security-duplicates.

---

## 25. Critical Issues

Must be resolved before any public deployment or publishing the repository:

1. **SEC-01** – reset code returned in HTTP response (account takeover).
2. **SEC-02** – client-controlled `userId` on memory/search (cross-user data access; shared guest pool).
3. **SEC-03** – AI replies and memories broadcast to every socket.
4. **SEC-04** – unauthenticated analytics incl. user e-mail directory and reset.
5. **SEC-05 / SEC-17** – socket identity spoofing and presence disclosure.
6. **SEC-06** – default JWT secrets in source.
7. **SEC-07 / DEP-01** – user data tracked in git (purge before publishing).
8. **SEC-08 / SEC-09 / SEC-10** – no rate limiting, 200 MB bodies, open paid endpoints.
9. **DB-01 / DB-02** – whole-file synchronous JSON as primary store with a data-loss path.
10. **F-01 / F-02** – tool router hijacks prompts and fabricates data.

---

## 26. Recommended Improvements

Recommendations only – nothing implemented. Sequenced in `UPGRADE_ROADMAP.md`.

| Rank | Recommendation | Addresses |
|---|---|---|
| 1 | Remove the reset-code leak; implement hashed, expiring, attempt-limited tokens (e-mail delivery) | SEC-01, 08 |
| 2 | One auth layer: central config (fail-fast `JWT_SECRET`), `requireAuth`/`optionalAuth`, never trust body/query ids, admin role for analytics | SEC-02/04/06, AU-04 |
| 3 | Authenticate Socket.IO in `io.use`, per-user rooms, remove global `io.emit` of AI replies | SEC-03/05/17 |
| 4 | Untrack/purge `server/data`, rotate secrets/passwords | SEC-07 |
| 5 | Migrate all data to MongoDB (User, Conversation, Message, Attachment, Memory, AnalyticsEvent, RefreshToken); incremental, idempotent JSON→Mongo migration; remove silent fallback | DB-01…08 |
| 6 | Rate limiting, body size limits, upload validation, helmet, CORS allow-list | SEC-08…13, 18 |
| 7 | Refactor `aiService.js` into provider adapters + router + context builder with timeouts, retries, usage tracking, streaming | AI-01…08 |
| 8 | Replace keyword tool router with structured tool calling; delete or label fabricated tools | F-01/02 |
| 9 | Real memory (LLM-assisted extraction, relevance retrieval) then RAG with embeddings and citations | F-04/07 |
| 10 | Test harness and CI (lint green, API/security tests) before and during refactors | TS-01/02 |

---

## 27. Overall Project Assessment

**Method (no numeric score).** Assessment is qualitative, based on: (1) feature completeness traced in §5, (2) severity-weighted security findings in §9, (3) data-integrity risk in §10, (4) maintainability evidence (file size, duplication, lint, tests), (5) build/lint/test execution in §21–22.

| Dimension | Assessment |
|---|---|
| Functionality breadth | Strong for a personal/student project – chat, memory, documents, coding, images, translation, voice, analytics, real-time presence, multi-account. Several advertised capabilities are shallow or mocked. |
| Security posture | **Not deployment-ready.** Multiple unauthenticated/IDOR paths and a reset-code leak. All are fixable without changing the stack. |
| Data layer | **Weakest area.** MongoDB is a bolt-on for one collection; JSON store is the real database. |
| Architecture | Reasonable service separation at file level; two god files (`aiService.js`, `App.jsx`) and no config/validation layers. |
| Quality gates | Build passes; lint fails; tests absent. |
| Résumé potential | High, **after** Phases 1–3 and 7: secure auth, real MongoDB data model, provider abstraction, RAG, tests/CI. |

The existing stack (React/Vite, Express, MongoDB, current providers) is adequate; no replacement is justified by evidence.

---

## 28. Final Recommendations

1. Treat Phase 1 (security + MongoDB) as a blocker for everything else; fix **before** adding features or publishing.
2. Before refactoring, add a small characterization test suite (auth, conversations, tool-router probes, memory extraction) so that "preserve working functionality" is verifiable.
3. Purge `server/data/*.json` from git history and rotate the JWT secret and any exposed user passwords before the repository is made public.
4. Keep providers and UI; refactor behind adapters and routes incrementally (strangler pattern), migrating data with a dry-run-first, idempotent script and backups.
5. Be honest in the README/résumé about what is real: heuristics vs semantic memory, prompt-stuffing vs RAG, and mock tools until they are replaced. Publish only metrics that are measured (Phase 8).
6. Items to verify when the environment allows: `npm audit`; live provider calls and model-id validity; MongoDB-connected behaviour of SEC-11, DB-03; ReDoS (SEC-21); browser accessibility/responsiveness.

*End of audit. No source files were modified.*
