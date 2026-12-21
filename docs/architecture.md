# System Architecture

This document describes the **actual implemented architecture** of **CHATBOT2-MAIN** across its React + Vite frontend, Node.js + Express backend, MongoDB + GridFS persistence layer, multi-provider AI orchestration, RAG document pipeline, Socket.IO real-time layer, and observability infrastructure.

Every component, route, model, and relationship below was verified directly against the repository source code.

---

## 1. Architecture Overview

CHATBOT2 is a single-repository full-stack AI chatbot platform designed around modular service boundaries rather than a monolithic handler:

- **Frontend (`src/`):** A React 19 single-page application built with Vite 7. State is split across React contexts (`AuthContext`, `ToastContext`) and focused hooks (`useChatStream`, `useConversations`, `useMemories`, `useSocket`, `useSpeech`, `useAppPreferences`), communicating with the backend through a single API client (`src/api/client.js`), an SSE stream consumer (`src/utils/streamChat.js`), and a Socket.IO client (`src/socket.js`).
- **Backend (`server/`):** An Express 5 + Socket.IO server (`server/server.js`) that enforces request tracing (`requestId`), security headers, CORS allow-listing, Pino structured logging, rate limiting, JWT authentication (`HS256` with `tokenVersion` revocation), and per-user data isolation via a repository layer (`server/repositories/`). In production, Express also serves the compiled Vite `dist/` bundle on port `5000`.
- **AI & Agent Layer (`server/ai/`, `server/agents/`, `server/tools/`):** A provider-agnostic adapter layer supporting Google Gemini, OpenAI, Groq, and OpenRouter behind a capability-aware `modelRouter`, unified `contextBuilder`, structured function-calling loop (`toolCallLoop`), centralized JSON-Schema tool registry, specialized agent profiles (`coding`, `document`, `research`), and bounded Deep Research.
- **RAG Pipeline (`server/rag/`, `server/services/documentIngestionService.js`):** Page-aware document ingestion into MongoDB GridFS + `Document` + `DocumentChunk` collections with bounded-concurrency embeddings, unified retrieval (MongoDB Atlas `$vectorSearch` or bounded local cosine fallback), optional hybrid RRF keyword fusion and deterministic reranking, and validated `[1]`/`[2]` citations.
- **Persistence (`server/models/`, `server/repositories/`, `server/db/`):** 14 Mongoose schemas plus a GridFS bucket (`attachments`) in MongoDB, with transactional atomic message-pair persistence (and compensating rollback on standalone MongoDB instances).

---

## 2. Technology and Application Layers

| Layer | Responsibility | Key Technologies & Modules |
|---|---|---|
| **User / Browser** | Interactive UI, local speech (optional), SSE consumption, WebSocket connection | React 19, Vite 7, Markdown + KaTeX + DOMPurify, Web Speech API |
| **Frontend Application** | Auth state, chat streaming, conversation management, document/memory/analytics/prompt modals | `src/api/client.js`, `src/context/`, `src/hooks/`, `src/components/`, `src/socket.js` |
| **API & Middleware** | Request IDs, security headers, CORS, Prometheus metrics, Pino HTTP logs, rate limits, auth/RBAC, body validation, shutdown gate | `server/server.js`, `server/middleware/*`, `server/routes/*` |
| **Application Services** | Chat persistence, memory extraction/retrieval, document ingestion/OCR/summary, translation, speech, image generation, code sandbox, analytics, account deletion | `server/services/*` |
| **AI & Agent Orchestration** | Context assembly, model discovery/routing, provider adapters, SSE streaming, structured tool calling, agent profiles, Deep Research, HITL confirmation policy | `server/ai/*`, `server/agents/*`, `server/tools/*` |
| **RAG Subsystem** | Chunker, Atlas/local vector retrievers, keyword retriever, RRF fusion, reranker, chat retrieval & citation validator | `server/rag/*` |
| **Persistence** | Schema enforcement, compound/text/TTL indexes, owner-scoped repositories, GridFS binary storage | MongoDB, Mongoose, `server/models/*`, `server/repositories/*`, `server/db/mongo.js` |
| **External Providers** | LLM chat/tool/streaming, embeddings, image generation, web search, translation, optional SMTP & Sentry | Gemini, OpenAI, Groq, OpenRouter, Pollinations, RSS/DDG/Wikipedia, GTX/MyMemory |

---

## 3. High-Level System Architecture

```mermaid
flowchart TB
  subgraph UserLayer["User & Browser Layer"]
    USER["User"]
    BROWSER["Web Browser"]
    WEBSPEECH["Web Speech API<br/>(Optional STT / TTS)"]
  end

  subgraph Frontend["Frontend Layer (React 19 + Vite)"]
    APP["App.jsx + ErrorBoundary"]
    CTX["Contexts & Hooks<br/>(AuthContext, ToastContext,<br/>useChatStream, useConversations,<br/>useMemories, useSocket, useSpeech)"]
    UI["Modular UI & Lazy Modals<br/>(Chat, Sidebar, Header, DocumentLibrary,<br/>AIMemory, Analytics, PromptLibrary, CodeAssistant)"]
    APIC["Centralized API Client<br/>(src/api/client.js + streamChat.js)"]
    SOCKC["Socket.IO Client<br/>(src/socket.js)"]
  end

  subgraph Backend["Backend Layer (Node.js + Express 5)"]
    MW["Middleware Pipeline<br/>(requestId, securityHeaders, httpMetrics,<br/>httpLogger, CORS, rateLimit, auth/RBAC, validate)"]
    ROUTES["Express Routers<br/>(/auth, /chat, /documents, /models,<br/>/analytics, /prompts, /images, /search,<br/>/languages, /code-execution, /voice)"]
    OBS["Observability & Lifecycle<br/>(/health, /ready, /metrics,<br/>Pino Logger, shutdownManager)"]
    SOCKS["Socket.IO Server<br/>(server/socket/index.js<br/>JWT handshake + user:id rooms)"]
    SVCS["Domain Services<br/>(aiService, chatPersistence, memory,<br/>documentIngestion, image, translation,<br/>speech, codeSandbox, analytics, accountDeletion)"]
    ORCH["AI & Agent Orchestration<br/>(contextBuilder, modelRouter, toolCallLoop,<br/>agentProfiles, deepResearch, toolRegistry)"]
    RAG["RAG Pipeline<br/>(chunker, atlas/local/keyword retrievers,<br/>RRF fusion, reranker, citations)"]
    REPOS["Repository Layer<br/>(User, Conversation, Message, Attachment,<br/>Document, DocumentChunk, Memory, etc.)"]
  end

  subgraph Persistence["Persistence Layer"]
    MONGO[("MongoDB<br/>14 Mongoose Collections")]
    GRIDFS[("MongoDB GridFS<br/>bucket: attachments")]
  end

  subgraph External["External Providers & APIs"]
    LLMS["LLM & Embedding APIs<br/>(Gemini, OpenAI, Groq, OpenRouter)"]
    EXTTOOLS["External Tool & Media APIs<br/>(RSS/DDG/Wikipedia, Open-Meteo,<br/>Frankfurter, GitHub, Pollinations, GTX/MyMemory)"]
    MONITOR["Optional Ops Integrations<br/>(SMTP Mailer, Sentry DSN)"]
  end

  USER --> BROWSER
  BROWSER --> APP
  BROWSER -.-> WEBSPEECH
  APP --> CTX
  APP --> UI
  CTX --> APIC
  CTX --> SOCKC

  APIC -->|"HTTPS JSON / SSE / FormData"| MW
  SOCKC <-->|"WebSocket (JWT auth)"| SOCKS
  MW --> ROUTES
  MW --> OBS
  ROUTES --> SVCS
  ROUTES -.->|"user:id room events"| SOCKS

  SVCS --> ORCH
  SVCS --> RAG
  SVCS --> REPOS
  ORCH --> RAG
  ORCH --> LLMS
  ORCH --> EXTTOOLS
  SVCS --> EXTTOOLS
  OBS -.-> MONITOR

  REPOS --> MONGO
  REPOS --> GRIDFS
```

---

## 4. Chat Request Lifecycle

This sequence reflects the actual execution order in `server/routes/chat.js` (`POST /api/chat/generate` and `POST /api/chat/generate/stream`) and `server/services/chatPersistenceService.js`:

1. **Pre-generation validation:** `optionalAuth`, rate limiting, body validation, conversation ownership check (`resolveOrValidateConversation`), and idempotency replay lookup (`findExistingGenerationPair`) execute **before** calling any AI provider.
2. **Generation & streaming:** `generateAIResponse` / `generateAIResponseStream` loads memories, runs optional RAG retrieval, constructs the prompt via `contextBuilder`, selects a provider via `modelRouter`, executes structured tool calling or Deep Research if requested, and streams SSE chunks (or computes the full response).
3. **Post-generation atomic persistence:** **After** generation completes, `persistMessagePairAtomic` writes **both** the user message and assistant message (plus any new conversation or GridFS attachments) together inside a MongoDB transaction (with compensating rollback on standalone MongoDB instances). The frontend does not perform a second upload request.

```mermaid
sequenceDiagram
  autonumber
  participant U as User / Browser
  participant FE as Frontend (useChatStream + client.js)
  participant MW as Express Middleware (requestId, optionalAuth, rateLimit, validate)
  participant RT as routes/chat.js (/generate or /generate/stream)
  participant PERS as chatPersistenceService + Repos
  participant AI as aiService + contextBuilder + modelRouter
  participant RAG as memoryService & chatRetrievalService
  participant EXT as Provider Adapter (Gemini/OpenAI/Groq/OpenRouter)
  participant IO as Socket.IO (user:id room)
  participant DB as MongoDB + GridFS

  U->>FE: Submit prompt (+ optional attachments, model, scope, profile)
  FE->>MW: POST /api/chat/generate/stream (Bearer JWT, AbortController signal)
  MW->>MW: Attach X-Request-Id, verify JWT (or mark guest), check rate limit & body
  MW->>RT: Forward req (req.user or req.isGuest)

  alt Authenticated user with conversationId
    RT->>PERS: resolveOrValidateConversation(userId, conversationId)
    PERS->>DB: Conversation.findOne({_id, userId})
    alt Invalid ID or not owned by user
      RT-->>FE: 400 / 404 Error JSON
    end
  end

  alt Client supplied idempotencyKey already persisted
    RT->>PERS: findExistingGenerationPair(generationId, userId)
    PERS-->>RT: Existing {userMessage, assistantMessage}
    RT-->>FE: 200 Deduplicated response (no AI call)
  end

  RT->>IO: io.to("user:" + userId).emit("bot_typing_start")
  RT->>AI: generateAIResponseStream(..., {signal})

  par Context Enrichment
    AI->>RAG: retrieveRelevantMemories(userId, prompt)
    AI->>RAG: retrieveChatContext(userId, prompt, documentScope, documentIds)
  end

  AI->>AI: contextBuilder.build() (system, memory, RAG chunks, token-budgeted history)
  AI->>EXT: modelRouter -> primary provider adapter (with signal & timeout)

  alt Primary provider error / rate limit / timeout (when fallback permitted)
    AI->>EXT: Retry with backoff or route to next healthy provider adapter
  end

  alt Client clicks Stop or disconnects
    FE--xRT: AbortController.abort() / HTTP close
    RT->>AI: Trigger AbortSignal -> cancel upstream provider & active execution
  end

  loop Streaming response
    EXT-->>AI: Text deltas / tool_call requests (handled via toolCallLoop)
    AI-->>RT: onChunk(delta)
    RT-->>FE: SSE event: chunk / tool_trace / research_progress
    FE-->>U: Progressive Markdown + LaTeX render
  end

  EXT-->>AI: Final response + usage + provider + model + citations + toolTrace
  AI-->>RT: Generation result

  alt Authenticated user (MongoDB connected)
    RT->>PERS: persistMessagePairAtomic(userMsg + assistantMsg + attachments + usage)
    PERS->>DB: MongoDB Transaction (or standalone compensating rollback)
    DB-->>PERS: Committed conversationId, userMessage, assistantMessage
  end

  RT->>DB: Record AnalyticsEvent (provider, model, usage, latencyMs, fallbackFrom)
  RT->>IO: io.to("user:" + userId).emit("instant_message_received")
  RT-->>FE: SSE event: done {conversationId, userMessage, assistantMessage, usage, citations}
  FE-->>U: Final message with metadata badge & citations
```

---

## 5. AI Provider Architecture

All LLM integrations live under `server/ai/` behind a unified adapter contract (`server/ai/providers/base.js`):

- **Configured Provider Adapters (`server/ai/providers/`):**
  - **Gemini** (`gemini.js`): `@google/genai` SDK + REST fallback, native `systemInstruction`, vision support, function calling, SSE streaming, optional Google Search grounding. Models in `server/config/models.json`: `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-flash-latest`, `gemini-pro-latest`.
  - **OpenAI** (`openai.js`): `openai` SDK, vision, function calling, SSE streaming. Model: `gpt-4o-mini`.
  - **Groq** (`groq.js`): OpenAI-compatible SDK (`https://api.groq.com/openai/v1`), function calling, SSE streaming. Models: `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`.
  - **OpenRouter** (`openrouter.js`): OpenAI-compatible HTTP client (`https://openrouter.ai/api/v1/chat/completions`), non-streaming / streaming normalization. Model: `meta-llama/llama-3.3-70b-instruct:free`.
- **Model Discovery & Catalog (`server/ai/modelDiscovery.js`, `server/config/models.json`, `server/routes/models.js`):** Static capability metadata is combined with live startup/cached provider discovery to serve `GET /api/models` with only genuinely configured providers and accurate capability hints.
- **Capability-Aware Routing & Health (`server/ai/modelRouter.js`, `server/ai/providerRegistry.js`):** Respects explicit user provider/model choices, filters candidates by required capabilities (e.g., vision, tools, streaming), tracks per-provider health/circuit-breaker state, classifies errors (`server/ai/errors.js`), and performs bounded retry/fallback while recording `fallbackFrom` in both `Message` and `AnalyticsEvent`.
- **Context Construction (`server/ai/contextBuilder.js`):** Single source of truth for system prompt, agent profile prompt, retrieved memories, RAG chunks (delimited as untrusted content), token-budgeted conversation history window, native output language instructions, and search-grounded rules (applied only on search turns).
- **Structured Function Calling & Agents (`server/ai/toolCallLoop.js`, `server/tools/`, `server/agents/`):**
  - Centralized tool registry (`server/tools/registry.js`) with JSON Schema argument validation (`validateToolArgs.js`) and permission scopes (`permissions.js`).
  - Execution controls (`server/agents/limits.js`, `executionContext.js`, `activeExecutions.js`) enforce max steps, max tool calls, per-request allow-lists, wall-clock timeout, cost budget, cancellation, and MongoDB `ToolExecutionLog` auditing.
  - Specialized profiles (`coding`, `document`, `research`) reuse the same orchestrator with tailored system prompts and tool allow-lists.
  - Bounded Deep Research (`server/agents/deepResearch/`) runs: *Plan → Multi-Query Search → SSRF-Safe Fetch → Content Extraction → Source Summarization → Evidence-Based Synthesis with Validated Citations*.
  - Human-in-the-Loop confirmation (`server/agents/confirmationPolicy.js`) provides server-enforced approval/denial hooks for future side-effecting tools (no side-effecting tools are currently registered).

---

## 6. RAG and Document Processing

Document ingestion (`server/services/documentIngestionService.js`) and chat-time retrieval (`server/rag/retriever.js`, `server/rag/chatRetrievalService.js`) are decoupled so documents are uploaded, parsed, chunked, and embedded once, then queried repeatedly across conversations.

```mermaid
flowchart TB
  subgraph Ingestion["Document Ingestion Pipeline (POST /api/documents/upload)"]
    UP["Authenticated Upload<br/>(.pdf, .docx, .txt, .md)"] --> VAL["MIME, Extension, Magic-Byte<br/>& Size Validation (<=10MB)"]
    VAL -->|"Invalid type / mismatch / oversized"| ERR_VAL["400 / 413 Reject Upload"]
    VAL --> QUOTA["Reserve Daily & Storage Quotas<br/>(RagUsageQuota + Document limits)"]
    QUOTA -->|"Quota exceeded"| ERR_QUOTA["429 Quota Limit Error"]
    QUOTA --> STORE_ORIG["Store Original Bytes in GridFS<br/>+ Create Attachment & Document (uploaded)"]
    STORE_ORIG --> EXTRACT["Page-Aware Extraction<br/>(fileParserService: PDF/DOCX/TXT/MD + tables)"]
    EXTRACT -->|"Scanned PDF / empty text<br/>& OCR enabled"| OCR["Optional OCR Service<br/>(server/services/ocrService.js)"]
    OCR -->|"OCR unavailable or empty"| ERR_EMPTY["Mark Document failed<br/>(Preserve GridFS Attachment)"]
    EXTRACT -->|"Parse error / empty text<br/>(no OCR)"| ERR_EMPTY
    EXTRACT --> CHUNK["Deterministic Page-Aware Chunker<br/>(server/rag/chunker.js)"]
    OCR --> CHUNK
    CHUNK --> EMBED["Bounded-Concurrency Embeddings<br/>(embeddingService: Gemini / OpenAI)"]
    EMBED -->|"Embedding API error<br/>or invalid vector"| ERR_EMB["Cleanup Partial Chunks,<br/>Mark Document failed"]
    EMBED --> SAVE_CHUNKS[("Persist DocumentChunk[]<br/>(userId, documentId, page, embedding)<br/>Mark Document completed")]
    SAVE_CHUNKS -.->|"Async optional"| SUMMARY["Document Summary<br/>(documentSummaryService)"]
  end

  subgraph Retrieval["Chat-Time RAG Retrieval (server/rag/retriever.js)"]
    Q["User Chat Question<br/>(documentScope: global | conversation)"] --> QEMB["Embed Query Once<br/>(embeddingService)"]
    QEMB -->|"Embedding unavailable"| ERR_RET["Graceful Fallback:<br/>Continue Chat Without RAG Context"]
    QEMB --> STRAT{"Vector Search Strategy<br/>(auto | atlas | local)"}
    STRAT -->|"Atlas enabled & index ready"| ATLAS["Atlas $vectorSearch<br/>(userId + optional documentIds pre-filter)"]
    ATLAS -->|"Atlas unsupported error<br/>(auto latches to local)"| LOCAL
    STRAT -->|"Local / standalone MongoDB"| LOCAL["Bounded Local Cosine Similarity<br/>(maxLocalCandidateChunks, userId-scoped)"]
    Q -.->|"Hybrid enabled"| KW["Owner-Scoped Keyword Search<br/>(DocumentChunk text index)"]
    ATLAS --> FUSE["Weighted RRF Fusion +<br/>Deterministic Reranker"]
    LOCAL --> FUSE
    KW --> FUSE
    FUSE --> CHECK{"Relevant Chunks Found<br/>(>= minSimilarity)?"}
    CHECK -->|"No matching chunks"| NO_CTX["No Document Context Injected<br/>(Standard LLM Answer)"]
    CHECK -->|"Top-k chunks selected"| CTX["contextBuilder Injects Delimited<br/>Chunks + Citation Instructions"]
    CTX --> LLM["LLM Provider Generation"]
    LLM --> CITE["Citation Mapping & Validation<br/>(server/rag/citations.js -> [1], [2])"]
    CITE --> RESP["Grounded Answer +<br/>Citations (filename, page, excerpt)"]
  end

  SAVE_CHUNKS -.->|"Indexed by userId & documentId"| STRAT
  SAVE_CHUNKS -.->|"MongoDB text index"| KW
```

**Distinction between storage stages:**
- **Original upload bytes:** Stored exclusively in MongoDB GridFS (`attachments.files` / `attachments.chunks`), referenced by `Attachment.storageRef`.
- **Document metadata:** Stored in `Document` (status, `pageCount`, `chunkCount`, `tablesCount`, `summary`, `ocr`, `embeddingProvider`/`embeddingModel`), referencing `Attachment` via a unique `attachmentId`.
- **Chunks & vectors:** Stored in `DocumentChunk` (`text`, `page`, `chunkIndex`, `embedding` with `select: false` so ordinary queries never pull vectors).
- **Vector index:** Atlas Vector Search index definition lives in `server/config/atlas-vector-index.documentChunks.json`; on standalone MongoDB instances, `auto` mode automatically latches to bounded local cosine similarity.

---

## 7. Database Data Model

All 14 Mongoose schemas under `server/models/` plus the GridFS `attachments` bucket are represented below.

> **MongoDB Reference Semantics:** MongoDB does not enforce database-level foreign-key constraints. All `ObjectId` references (`userId`, `conversationId`, `documentId`, `attachmentId`, `messageId`) are **application-enforced** via the repository layer (`server/repositories/`), which scopes every read, update, and delete to the authenticated `req.user.id`. Note also that `Memory.userId` is stored as a `String` (to support legacy migrated user IDs alongside ObjectId strings), whereas all other models store `userId` as `ObjectId`.

```mermaid
erDiagram
  USER {
    ObjectId _id PK
    string username UK
    string email UK
    string passwordHash
    string role "user | admin"
    number tokenVersion
    date lastLoginAt
    object voicePreferences "embedded"
    string legacyId UK
    date createdAt
    date updatedAt
  }

  CONVERSATION {
    ObjectId _id PK
    ObjectId userId FK
    string title
    number messageCount
    date lastMessageAt
    ObjectId-array documentIds FK "refs Document[]"
    string legacyId UK
    date createdAt
    date updatedAt
  }

  MESSAGE {
    ObjectId _id PK
    ObjectId conversationId FK
    ObjectId userId FK
    string role "user | assistant | system"
    string content
    ObjectId-array attachmentIds FK "refs Attachment[]"
    string provider
    string model
    string fallbackFrom
    string generationId UK "unique with role"
    number latencyMs
    object usage "embedded {prompt, completion, total}"
    object-array citations "embedded MessageCitation[]"
    object-array toolTrace "embedded MessageToolTrace[]"
    string agentProfile
    date createdAt
  }

  ATTACHMENT {
    ObjectId _id PK
    ObjectId userId FK
    string name
    string mimeType
    number size
    string storageRef "GridFS ObjectId"
    string storageBackend "gridfs"
    string kind "upload | generated_image"
    object generationMeta "embedded (opt conversationId)"
    date createdAt
  }

  GRIDFS_ATTACHMENTS {
    ObjectId _id PK "attachments.files"
    string filename
    number length
    date uploadDate
    binary chunks "attachments.chunks"
  }

  DOCUMENT {
    ObjectId _id PK
    ObjectId userId FK
    ObjectId attachmentId UK "unique ref Attachment"
    string filename
    string mimeType
    number size
    string status "uploaded|processing|completed|failed"
    number pageCount
    number chunkCount
    object summary "embedded"
    object ocr "embedded"
    string embeddingProvider
    string embeddingModel
    date processedAt
  }

  DOCUMENT_CHUNK {
    ObjectId _id PK
    ObjectId userId FK
    ObjectId documentId FK
    number chunkIndex
    number page
    string text
    number charCount
    number-array embedding "select: false"
    string embeddingProvider
    string embeddingModel
    date createdAt
  }

  MEMORY {
    ObjectId _id PK
    string userId "app-level ref (String)"
    string key
    string value
    string category
    string source "manual|extracted|user_confirmed|migrated"
    number confidence
    date lastUsedAt
    number-array embedding "select: false"
    string embeddingModel
    date updatedAt
  }

  PROMPT {
    ObjectId _id PK
    ObjectId userId FK
    string title
    string content
    string category
    string-array tags
    boolean isFavorite
    string clientFingerprint
    date updatedAt
  }

  RAG_USAGE_QUOTA {
    ObjectId _id PK
    ObjectId userId FK
    string windowKey "UTC YYYY-MM-DD"
    number embeddingOps
    number retrievalOps
    date updatedAt
  }

  ANALYTICS_EVENT {
    ObjectId _id PK
    ObjectId userId FK "nullable (guests)"
    string guestSessionId
    ObjectId conversationId FK "nullable"
    ObjectId messageId FK "nullable"
    string generationId UK "sparse"
    string type "message|signup|feature|error"
    string provider
    string model
    object usage "embedded"
    number latencyMs
    string status "ok | error"
    date createdAt
  }

  TOOL_EXECUTION_LOG {
    ObjectId _id PK
    string executionId
    ObjectId userId FK "nullable (guests)"
    ObjectId conversationId FK "nullable"
    string toolName
    string toolCallId
    string status
    number durationMs
    string argsSummary
    string resultSummary
    date createdAt "TTL 90d"
  }

  TRANSLATION_HISTORY {
    ObjectId _id PK
    ObjectId userId FK
    ObjectId conversationId FK "nullable"
    ObjectId messageId FK "nullable"
    string sourceLanguage
    string targetLanguage
    string sourceText
    string translatedText
    string provider
    date createdAt "TTL 90d"
  }

  PASSWORD_RESET_TOKEN {
    ObjectId _id PK
    ObjectId userId FK
    string tokenHash
    date expiresAt "TTL 0s"
    number attempts
    date usedAt
  }

  REFRESH_TOKEN {
    ObjectId _id PK
    ObjectId userId FK
    string tokenHash UK
    date expiresAt "TTL 0s"
    date revokedAt
    string userAgent
  }

  USER ||--o{ CONVERSATION : "owns"
  USER ||--o{ MESSAGE : "owns"
  USER ||--o{ ATTACHMENT : "owns"
  USER ||--o{ DOCUMENT : "owns"
  USER ||--o{ DOCUMENT_CHUNK : "owns"
  USER ||--o{ MEMORY : "owns (string userId)"
  USER ||--o{ PROMPT : "owns"
  USER ||--o{ RAG_USAGE_QUOTA : "tracks daily quota"
  USER ||--o{ ANALYTICS_EVENT : "generates (optional)"
  USER ||--o{ TOOL_EXECUTION_LOG : "triggers (optional)"
  USER ||--o{ TRANSLATION_HISTORY : "owns"
  USER ||--o{ PASSWORD_RESET_TOKEN : "has reset codes"
  USER ||--o{ REFRESH_TOKEN : "has tokens (schema ready)"

  CONVERSATION ||--o{ MESSAGE : "contains"
  CONVERSATION }o--o{ DOCUMENT : "scopes via documentIds[]"
  MESSAGE }o--o{ ATTACHMENT : "references via attachmentIds[]"
  ATTACHMENT ||--|| GRIDFS_ATTACHMENTS : "stores binary via storageRef"
  DOCUMENT ||--|| ATTACHMENT : "wraps original file (unique)"
  DOCUMENT ||--o{ DOCUMENT_CHUNK : "splits into ordered chunks"
```

### Key Indexes & Lifecycle Rules

- **Unique Constraints:** `User(email)`, `User(username)`, `Document(attachmentId)`, `DocumentChunk(userId, documentId, chunkIndex)`, `Memory(userId, key)`, `RagUsageQuota(userId, windowKey)`, `RefreshToken(tokenHash)`, `Message(generationId, role)` (partial unique when `generationId` is a string), `AnalyticsEvent(generationId)` (sparse), `Prompt(userId, clientFingerprint)` (sparse).
- **Compound Query Indexes:** `Conversation(userId, updatedAt: -1, _id: -1)`, `Message(conversationId, userId, createdAt: 1, _id: 1)`, `Document(userId, status, createdAt: -1, _id: -1)`, `Memory(userId, updatedAt: -1, _id: -1)`, `Attachment(userId, kind, createdAt: -1)`.
- **Text Indexes:** `Conversation(title)`, `Message(content)`, `Document(filename)`, `DocumentChunk(text)`, `Prompt(title, content, description)`.
- **TTL Indexes:** `PasswordResetToken(expiresAt, 0s)`, `RefreshToken(expiresAt, 0s)`, `ToolExecutionLog(createdAt, 90d)`, `TranslationHistory(createdAt, 90d)`.
- **Cascade & Cleanup Behavior:**
  - **Account Deletion (`server/services/accountDeletionService.js`):** Transactionally (or via ordered retry-safe fallback on standalone MongoDB) deletes `Attachment` + GridFS blobs, `Message`, `Conversation`, `Memory` (both ObjectId string and `legacyId`), `PasswordResetToken`, `RefreshToken`, `AnalyticsEvent`, and `User`. *(Note: `Document`, `DocumentChunk`, `Prompt`, `RagUsageQuota`, `ToolExecutionLog`, and `TranslationHistory` are not yet included in `AccountDeletionService` — see Section 12.)*
  - **Document Deletion (`server/services/documentIngestionService.js`):** Deletes `DocumentChunk` records, removes the `Document` ID from `Conversation.documentIds`, deletes the `Document` record, and removes the backing `Attachment` and GridFS blob.
  - **Conversation Deletion (`server/routes/chat.js`):** Deletes the owner-verified `Conversation` and its associated `Message` records.

---

## 8. Authentication and Authorization

Authentication determines **who the caller is** (`requireAuth` / `optionalAuth` in `server/middleware/`), while authorization determines **what they may access** (per-user `userId` scoping in repositories, `requireAdmin` for `/api/analytics`). All authorization decisions are enforced strictly on the backend.

```mermaid
sequenceDiagram
  autonumber
  participant FE as Browser / Frontend (AuthContext + client.js)
  participant AUTH as routes/auth.js (+ authLimiter)
  participant MW as requireAuth / requireAdmin
  participant SVC as Protected Route / Repository
  participant DB as MongoDB (User, PasswordResetToken)
  participant MAIL as Mailer (SMTP / Log)

  Note over FE,DB: 1. Registration & Login
  FE->>AUTH: POST /api/auth/signup {username, email, password}
  AUTH->>AUTH: validateBody + bcrypt.hash(password, 10)
  AUTH->>DB: UserRepo.create (unique email/username -> E11000 handled)
  AUTH-->>FE: 201 {token (HS256 JWT with id, tokenVersion), user}

  FE->>AUTH: POST /api/auth/login {loginIdentifier, password}
  AUTH->>DB: UserRepo.findByLoginIdentifier + bcrypt.compare
  alt Invalid credentials
    AUTH-->>FE: 401 "Invalid credentials." (generic message)
  else Valid credentials
    AUTH->>DB: UserRepo.updateLastLogin
    AUTH-->>FE: 200 {token (HS256 JWT), user}
  end

  Note over FE,SVC: 2. Authenticated Request & Authorization Boundary
  FE->>MW: API request with Authorization: Bearer <JWT>
  MW->>MW: jwt.verify(token, jwtSecret, {algorithms: ["HS256"]})
  MW->>DB: UserRepo.findById(decoded.id)
  MW->>MW: Verify decoded.tokenVersion === user.tokenVersion
  alt Missing / invalid / expired / revoked JWT
    MW-->>FE: 401 / 403 Unauthorized
  else Verified identity (req.user set)
    alt Admin-only route (/api/analytics)
      MW->>MW: requireAdmin checks req.user.role === "admin"
      alt Not admin
        MW-->>FE: 403 Forbidden
      end
    end
    MW->>SVC: Forward req with trusted req.user.id
    SVC->>DB: Query strictly scoped to { _id: resourceId, userId: req.user.id }
    alt Resource belongs to another user or missing
      SVC-->>FE: 404 Not Found (cross-user isolation enforced)
    else Owner verified
      SVC-->>FE: 200 Resource payload
    end
  end

  Note over FE,MAIL: 3. Password Reset (Hashed Code + Attempt Limit + TTL)
  FE->>AUTH: POST /api/auth/forgot-password {emailOrUsername}
  AUTH->>DB: Store SHA-256 hashed 6-digit code in PasswordResetToken (TTL)
  AUTH->>MAIL: Deliver reset code out-of-band (never returned in HTTP response)
  AUTH-->>FE: 200 Generic confirmation message
  FE->>AUTH: POST /api/auth/reset-password {emailOrUsername, code, newPassword}
  AUTH->>DB: Verify hash, enforce attempt limit, update passwordHash & increment tokenVersion
  AUTH-->>FE: 200 Password reset complete

  Note over FE,DB: 4. Logout & Token Revocation
  FE->>AUTH: POST /api/auth/logout (Bearer JWT)
  AUTH->>DB: UserRepo.incrementTokenVersion(req.user.id)
  AUTH-->>FE: 200 Logged out (all prior JWTs immediately invalidated)
```

> **Note on Refresh Tokens:** The `RefreshToken` Mongoose model and `RefreshTokenRepo` are implemented (with TTL and hash uniqueness) and cleaned up by `AccountDeletionService`, but `/api/auth/refresh` rotation is not currently exposed in `server/routes/auth.js`. Active sessions use HS256 Bearer JWTs invalidated server-side via `user.tokenVersion`.

---

## 9. Real-Time Communication (Socket.IO)

Socket.IO (`server/socket/index.js`, client `src/socket.js`) is **not** used for AI token streaming (chat streaming uses HTTP SSE via `POST /api/chat/generate/stream`). Instead, Socket.IO provides authenticated real-time presence, per-user typing/message notifications, latency checks, and ownership-verified agent execution cancellation.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (src/socket.js)
  participant IO as Socket.IO Server (server/socket/index.js)
  participant AUTH as resolveAuthenticatedUser (HS256 + tokenVersion)
  participant EXEC as activeExecutions Registry

  C->>IO: WebSocket connect { auth: { token } } (CORS allow-list checked)
  IO->>IO: io.use() handshake middleware

  alt Token provided
    IO->>AUTH: resolveAuthenticatedUser(token)
    alt Invalid / revoked token
      IO-->>C: Reject handshake (connect_error)
    else Valid user
      IO->>IO: Join server-derived room "user:<userId>"
      IO-->>C: emit("socket:connected", sanitizedUser, onlineCount)
      IO-->>C: emit("online_users_update", {count, users})
    end
  else No token (Guest)
    IO->>IO: Assign isGuest=true, room=null (no private room)
    IO-->>C: emit("socket:connected", Guest)
    IO-->>C: emit("online_users_update", {count, users: []})
  end

  Note over C,IO: Per-socket sliding-window throttle (default: 30 events / 10s)
  C->>IO: user:authenticate {token} (post-login upgrade)
  IO->>AUTH: Verify JWT, leave previous room, join "user:<userId>"

  C->>IO: typing:start / typing:stop {conversationId}
  IO->>IO: Validate payload; emit ONLY to socket.to("user:<userId>")

  C->>IO: execution:cancel {executionId}
  IO->>EXEC: Cancel only if ownerKey matches verified socket userId
  IO-->>C: ack({ok, cancelled})

  C->>IO: ping_check (clientTime)
  IO-->>C: callback(serverTimestamp)

  C--xIO: disconnect
  IO->>IO: Remove from connectedUsers, emit user_typing_stop to own room, update presence
```

---

## 10. API and Service Organization

All API routes are mounted in `server/server.js` behind the global `/api` rate limiter (`apiLimiter`), with per-route auth (`requireAuth`, `optionalAuth`, `requireAdmin`) and input validation (`validateBody`).

```mermaid
flowchart LR
  FE["Frontend API Client<br/>(src/api/client.js)"]

  subgraph Routes["Express Route Groups (server/routes/)"]
    R_AUTH["/api/auth<br/>auth.js"]
    R_CHAT["/api/chat<br/>chat.js"]
    R_DOCS["/api/documents<br/>documents.js"]
    R_MOD["/api/models<br/>models.js"]
    R_ANA["/api/analytics<br/>analytics.js (Admin)"]
    R_IMG["/api/images<br/>images.js"]
    R_PR["/api/prompts<br/>prompts.js"]
    R_SRCH["/api/search<br/>search.js"]
    R_CODE["/api/code-execution<br/>codeExecution.js"]
    R_VOC["/api/voice<br/>voice.js"]
    R_LANG["/api/languages<br/>languages.js"]
    R_OPS["/health, /ready, /metrics<br/>health.js, metrics.js"]
  end

  subgraph Services["Core Services & Orchestrators"]
    S_AUTH["UserRepo, PasswordResetTokenRepo,<br/>AccountDeletionService, mailer"]
    S_CHAT["aiService, chatPersistenceService,<br/>memoryService, translationService,<br/>codeAnalysis, activeExecutions"]
    S_DOCS["documentIngestionService, ocrService,<br/>documentQuotaService, documentSummaryService"]
    S_MOD["modelDiscoveryRegistry, providerRegistry"]
    S_ANA["analyticsService, analyticsAggregation"]
    S_IMG["imageService, AttachmentRepo"]
    S_CODE["codeSandboxService"]
    S_VOC["speechService"]
    S_OPS["startupChecks, shutdownManager, metrics"]
  end

  subgraph Models["Primary MongoDB Models"]
    M_USER[("User, RefreshToken,<br/>PasswordResetToken")]
    M_CHAT[("Conversation, Message,<br/>Memory, ToolExecutionLog,<br/>TranslationHistory")]
    M_DOCS[("Document, DocumentChunk,<br/>Attachment + GridFS, RagUsageQuota")]
    M_ANA[("AnalyticsEvent")]
    M_PR[("Prompt")]
  end

  FE --> R_AUTH & R_CHAT & R_DOCS & R_MOD & R_ANA & R_IMG & R_PR & R_SRCH & R_CODE & R_VOC & R_LANG & R_OPS

  R_AUTH --> S_AUTH --> M_USER
  R_CHAT --> S_CHAT --> M_CHAT
  R_CHAT --> S_IMG
  R_DOCS --> S_DOCS --> M_DOCS
  R_MOD --> S_MOD
  R_ANA --> S_ANA --> M_ANA
  R_IMG --> S_IMG --> M_DOCS
  R_PR --> M_PR
  R_SRCH --> M_CHAT & M_DOCS & M_PR
  R_CODE --> S_CODE
  R_VOC --> S_VOC
  R_OPS --> S_OPS
```

---

## 11. Error Handling, Logging and Monitoring

- **Request Tracing (`server/middleware/requestId.js`, `server/utils/logger.js`):** Every HTTP request receives a UUID `X-Request-Id` stored in `AsyncLocalStorage`, automatically attached to all downstream Pino log records along with `userId` once authenticated.
- **Structured Logging & Redaction (`server/utils/logger.js`, `server/middleware/httpLogger.js`):** Pino emits structured JSON logs with automatic redaction of `authorization`, `cookie`, `password`, `token`, API keys, and sensitive query parameters. Raw user prompts and AI completions are not logged.
- **Centralized Error Handling (`server/middleware/errorHandler.js`, `server/utils/errorReporter.js`):** Normalizes application errors (`ApiError`, Mongoose validation/duplicate-key errors, CORS errors) and never leaks stack traces or internal details on HTTP `500` responses. Optional Sentry forwarding activates when `SENTRY_DSN` is configured; frontend errors are caught by `src/components/ui/ErrorBoundary.jsx` and `src/utils/errorReporting.js`.
- **Health, Readiness & Metrics (`server/routes/health.js`, `server/routes/metrics.js`, `server/utils/metrics.js`):**
  - `GET /health` & `GET /api/health` — Liveness probe (uptime, process status, optional feature flags).
  - `GET /ready` & `GET /api/ready` — Readiness probe (returns `503` until startup completes, MongoDB is connected, and while shutting down).
  - `GET /metrics` & `GET /api/metrics` — Prometheus text-format metrics (HTTP request counts/latencies, AI provider requests/fallbacks, active sockets), protected by `METRICS_TOKEN` or admin JWT.
- **Startup Checks & Graceful Shutdown (`server/utils/startupChecks.js`, `server/utils/shutdownManager.js`):** Fails fast on missing/weak `JWT_SECRET` or invalid required config; on `SIGTERM`/`SIGINT`, rejects new non-health traffic, cancels active agent executions, closes Socket.IO connections before `httpServer.close()`, and cleanly disconnects MongoDB within the configured timeout.

---

## 12. Known Architectural Limitations

- **Standalone MongoDB transactions:** Multi-document transactions require a MongoDB replica set (e.g., Atlas). On standalone local/Docker MongoDB instances, `persistMessagePairAtomic` and `AccountDeletionService` automatically fall back to ordered writes with compensating rollback.
- **Vector search on standalone MongoDB:** Atlas `$vectorSearch` requires MongoDB Atlas with the index in `server/config/atlas-vector-index.documentChunks.json`. Non-Atlas deployments automatically use bounded local cosine similarity (`maxLocalCandidateChunks`), which does not scale to very large per-user document corpora.
- **Refresh token rotation not yet wired:** `RefreshToken` schema and repository exist, but `/api/auth/refresh` cookie rotation is not yet exposed; sessions rely on HS256 JWTs with `tokenVersion` revocation.
- **Account deletion coverage:** `AccountDeletionService` cleans up `User`, `Conversation`, `Message`, `Attachment` (+ GridFS), `Memory`, `PasswordResetToken`, `RefreshToken`, and `AnalyticsEvent`, but does not yet delete Phase 3–5 collections (`Document`, `DocumentChunk`, `Prompt`, `RagUsageQuota`, `ToolExecutionLog`, `TranslationHistory`).
- **Memory `userId` type:** `Memory.userId` is stored as a `String` rather than `ObjectId` for compatibility with migrated legacy records.
- **In-memory rate limiting & Socket.IO state:** Express rate limits, active execution tracking, and Socket.IO presence live in process memory, which targets single-instance deployment (horizontal scaling would require a shared store/adapter).
- **Optional external integrations:** Code execution sandbox, OCR, server-side Whisper/TTS, and SMTP email delivery are opt-in and require external binaries or API credentials.

---

## 13. Source-Code References

| Area | Repository Path |
|---|---|
| Server entry point & middleware registration | [`server/server.js`](../server/server.js) |
| Central config & model catalog | [`server/config/index.js`](../server/config/index.js), [`server/config/models.json`](../server/config/models.json) |
| Express routes | [`server/routes/`](../server/routes/) |
| Middleware (auth, RBAC, validation, logging, errors) | [`server/middleware/`](../server/middleware/) |
| Mongoose models (14 schemas) | [`server/models/`](../server/models/) |
| Repositories & MongoDB connection | [`server/repositories/`](../server/repositories/), [`server/db/mongo.js`](../server/db/mongo.js) |
| AI adapters, router, context builder & tool loop | [`server/ai/`](../server/ai/) |
| Agent profiles, limits, HITL & Deep Research | [`server/agents/`](../server/agents/) |
| Tool registry & real tools | [`server/tools/`](../server/tools/) |
| RAG chunker, retrievers, reranker & citations | [`server/rag/`](../server/rag/) |
| Domain services | [`server/services/`](../server/services/) |
| Socket.IO server | [`server/socket/index.js`](../server/socket/index.js) |
| Observability & lifecycle utilities | [`server/utils/`](../server/utils/) |
| Frontend entry, API client & Socket.IO client | [`src/App.jsx`](../src/App.jsx), [`src/api/client.js`](../src/api/client.js), [`src/socket.js`](../src/socket.js) |
| Frontend contexts, hooks & components | [`src/context/`](../src/context/), [`src/hooks/`](../src/hooks/), [`src/components/`](../src/components/) |
| Production deployment & operations guide | [`docs/PRODUCTION_DEPLOYMENT_GUIDE.md`](./PRODUCTION_DEPLOYMENT_GUIDE.md) |
