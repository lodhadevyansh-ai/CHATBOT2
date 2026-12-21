# CHATBOT2 — Full-Stack AI Chatbot Platform

A full-stack, multi-provider AI chatbot platform built with **React**, **Vite**, **Node.js**, **Express**, **MongoDB**, and **Socket.IO**. CHATBOT2 unifies multiple LLM providers behind a capability-aware router with real-time Server-Sent Events (SSE) streaming, document Retrieval-Augmented Generation (RAG) with source citations, structured function calling with execution budgets, specialized agent profiles, semantic user memory, and production-grade operational hardening.

---

## Table of Contents

- [Project Overview](#project-overview)
- [Product Screenshots & Demo](#product-screenshots--demo)
- [Key Features](#key-features)
- [Technology Stack](#technology-stack)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Prerequisites](#prerequisites)
- [Installation and Setup](#installation-and-setup)
- [Environment Variables](#environment-variables)
- [Application Usage](#application-usage)
- [Available Scripts](#available-scripts)
- [Testing and Quality Assurance](#testing-and-quality-assurance)
- [Verified Project Metrics](#verified-project-metrics)
- [Security and Privacy](#security-and-privacy)
- [Roadmap and Limitations](#roadmap-and-limitations)
- [License](#license)

---

## Project Overview

Single-provider chatbot prototypes break easily when an upstream model hits rate limits, lack persistent document grounding, and rarely enforce multi-user data isolation. CHATBOT2 addresses these engineering challenges in a single, maintainable codebase:

- **Provider-agnostic AI orchestration:** Connects to **Google Gemini**, **OpenAI**, **Groq**, and **OpenRouter** through a normalized adapter interface with capability-aware routing, circuit breaking, bounded retries, and automatic fallback.
- **Document-grounded answers (RAG):** Users upload PDF, DOCX, TXT, or Markdown files; original bytes are stored in MongoDB GridFS, extracted into page-aware chunks, embedded, retrieved via Atlas Vector Search or local cosine similarity, and cited inline (`[1]`, `[2]`).
- **Real-time streaming & collaboration primitives:** Chat responses stream token-by-token over SSE with real `AbortController` cancellation, while Socket.IO handles JWT-authenticated per-user rooms for typing indicators, execution status, and cancellation.
- **Per-user persistence & isolation:** All conversations, messages, memories, uploaded documents, prompt templates, and analytics events are stored in MongoDB with server-derived `req.user.id` ownership checks.

---

## Product Screenshots & Demo

All screenshots and GIFs below were captured directly from the running **CHATBOT2** application using synthetic demo data (`alex_rivera` and a fictional `nebula-cloud-handbook.md`). See [`docs/DEMO_GUIDE.md`](docs/DEMO_GUIDE.md) to reproduce each workflow and [`docs/screenshots/README.md`](docs/screenshots/README.md) for the complete asset inventory and capture notes.

### AI Chat & Streaming

![AI Chat Streaming Response](docs/screenshots/01-chat-streaming.png)

> **Live streaming walkthrough:** [`chat-streaming-demo.gif`](docs/screenshots/chat-streaming-demo.gif)

### Memory

![AI Memory Manager](docs/screenshots/02-memory-manager.png)

### Document Intelligence / RAG

![Document Library Ingestion](docs/screenshots/03-rag-document-library.png)

![RAG Grounded Answer with Citations](docs/screenshots/04-rag-answer-citations.png)

> **End-to-end RAG walkthrough:** [`rag-workflow-demo.gif`](docs/screenshots/rag-workflow-demo.gif)

### Analytics

![Admin Analytics Dashboard](docs/screenshots/05-analytics-dashboard.png)

### Responsive Mobile Experience

| Mobile Chat (`390×844`) | Mobile Sidebar Navigation Demo |
|---|---|
| ![Mobile Chat View](docs/screenshots/06-mobile-chat.png) | ![Mobile Responsive Navigation](docs/screenshots/mobile-responsive-demo.gif) |

---

## Key Features

### AI & Conversation
- **Multi-provider LLM integration:** Unified adapters for Google Gemini (`gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-flash-latest`, `gemini-pro-latest`), OpenAI (`gpt-4o-mini`), Groq (`openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`), and OpenRouter (`meta-llama/llama-3.3-70b-instruct:free`), plus automatic `Smart Auto AI` routing.
- **Dynamic model picker:** Driven by `GET /api/models` with live availability, capability hints (`vision`, `search`, `tools`, `streaming`), and circuit-breaker status.
- **Real-time SSE streaming & controls:** Incremental Markdown/LaTeX/code rendering with real `AbortController` Stop generation, Regenerate, inline Edit-and-Resend, Copy, and per-message provider/token usage badges.
- **Atomic server-side persistence:** User and assistant messages are persisted together with `idempotencyKey` deduplication and cursor-based conversation pagination.

### Knowledge & Retrieval (RAG)
- **Document ingestion pipeline:** Upload `.pdf`, `.docx`, `.txt`, and `.md` files with magic-byte & MIME validation, path-traversal sanitization, 10 MB size limits, and MongoDB GridFS original storage.
- **Hybrid vector + keyword retrieval:** Supports MongoDB Atlas `$vectorSearch` or bounded local cosine-similarity fallback with optional Reciprocal Rank Fusion (RRF) and deterministic reranking.
- **Grounded citations & quotas:** Inline `[1]`, `[2]` citations validated against retrieved chunks (never fabricated on empty retrieval), conversation-scoped or global document scopes, and per-user document/embedding quotas.
- **Optional OCR & structured summaries:** Document summarization with persisted summaries, plus optional Tesseract OCR boundary when explicitly enabled.

### AI Tools & Agents
- **Structured function calling:** Centralized JSON-Schema-validated tool registry (`calculate`, `uuid`, `hash`, `base64`, `json_format`, `unit_converter`, `bmi`, weather, currency, Wikipedia, GitHub, web search, and owner-scoped document search).
- **Execution control & audit UI:** Per-request tool allow-lists, max steps/tool-calls/wall-clock/cost budgets, ownership-verified cancellation, persisted tool execution audit logs, and an expandable Tool Call Trace UI.
- **Specialized agent profiles & Deep Research:** `General`, `Coding`, `Document`, and `Research` presets, plus a bounded Deep Research workflow (planning, multi-query search, SSRF-safe fetching, extraction, summarization, and citation-validated synthesis).
- **Human-in-the-loop confirmation hook:** Server-enforced, nonce-bound one-time approval flow (`confirmationPolicy.js`) for future side-effecting tools.

### Personalization & Productivity
- **Semantic user memory:** LLM-assisted structured extraction with confidence thresholds, user confirmation for low-confidence facts, full CRUD (`GET`/`POST`/`PATCH`/`DELETE`), and top-k embedding similarity retrieval.
- **Prompt library & global search:** Authenticated prompt templates with categories/favorites and multi-category search across conversations, messages, memories, and documents.
- **Translation, voice, code & image workflows:** Native LLM target-language responses plus on-demand `/api/chat/translate`, browser Web Speech + optional server STT/TTS voice controls, structured Code Assistant (with optional sandbox execution boundary), and image generation (DALL-E / Pollinations).
- **Admin analytics dashboard:** Admin-only (`requireAuth` + `requireAdmin`) event-based analytics with IANA timezone support, provider/latency/token breakdowns, and CSV/JSON export.

### Platform & Engineering
- **Authentication & RBAC:** JWT (`HS256`) with `tokenVersion` logout revocation, single-use hashed password-reset tokens, and configurable `ADMIN_EMAILS`.
- **Observability & lifecycle:** Centralized Pino structured JSON logging with secret/prompt redaction, validated `X-Request-ID` `AsyncLocalStorage` tracing, `/health` and `/ready` probes, protected Prometheus `/metrics`, optional scrubbed error reporting, and `SIGTERM`/`SIGINT` graceful shutdown.
- **Accessible, responsive UI:** Code-split React 19 UI (12 lazy-loaded modals, virtualized chat list, WAI-ARIA dialogs, `rehype-sanitize` XSS protection, mobile drawer).

---

## Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 19, Vite 6, JavaScript (ESM), `react-markdown`, `remark-gfm`, `remark-math`, `rehype-sanitize`, `rehype-katex`, `rehype-highlight`, KaTeX, `socket.io-client` |
| **Backend** | Node.js (>= 20, `.nvmrc` = 22 LTS), Express 5, Socket.IO 4, Pino, `bcryptjs`, `jsonwebtoken`, `ajv`, `pdf-parse`, `mammoth` |
| **Database & Storage** | MongoDB 8, Mongoose 9, MongoDB GridFS |
| **AI Integrations** | `@google/genai` (Gemini), `openai` SDK (OpenAI & Groq OpenAI-compatible API), OpenRouter REST API |
| **Testing & QA** | Vitest 5, `@vitest/coverage-v8`, Supertest, `mongodb-memory-server`, React Testing Library, `axe-core`, Playwright, `autocannon`, ESLint (`eslint-plugin-jsx-a11y`) |
| **DevOps & CI** | Docker (multi-stage `node:22-alpine`), Docker Compose, GitHub Actions (lint, coverage, Playwright E2E, Gitleaks secret scan, Docker Buildx) |

---

## Architecture

For complete system, request-lifecycle, RAG pipeline, MongoDB ER data-model, authentication, Socket.IO, and API-boundary diagrams, see **[`docs/architecture.md`](docs/architecture.md)**.

### System Overview

```mermaid
flowchart LR
  User["User Browser"] --> UI["React + Vite Frontend<br/>(src/components, hooks, context)"]
  UI -->|"REST / SSE (AbortController)"| API["Centralized API Client<br/>(src/api/client.js)"]
  UI <-->|"JWT Auth WebSockets"| SocketClient["Socket.IO Client<br/>(src/socket.js)"]

  API --> Express["Express 5 Server (server/server.js)<br/>requestId -> securityHeaders -> metrics -> httpLogger"]
  SocketClient <--> SocketServer["Hardened Socket.IO<br/>(Per-User Rooms)"]

  Express --> Auth["JWT Auth, RBAC,<br/>Rate Limit & Validation"]
  Auth --> Routes["API Routes<br/>(/auth, /chat, /documents, /models, /analytics, /health, /ready, /metrics)"]

  Routes --> Services["Application Services<br/>(aiService, memoryService, documentIngestionService, deepResearch)"]
  Services --> Orchestrator["AI Orchestration<br/>(contextBuilder, modelRouter, circuitBreaker, toolCallLoop)"]
  Orchestrator --> Providers["Provider Adapters<br/>(Gemini, OpenAI, Groq, OpenRouter)"]
  Orchestrator --> Tools["Tool Registry<br/>(Calculator, Search, Utilities, RAG)"]

  Services --> Repos["Repository Layer<br/>(Conversation, Message, Document, Chunk, Memory, Attachment)"]
  Repos --> Mongo[("MongoDB + GridFS")]
```

### Document RAG Pipeline

```mermaid
flowchart LR
  Upload["File Upload<br/>(.pdf, .docx, .txt, .md)"] --> Validate["MIME, Magic-Byte &<br/>Size Validation (<=10MB)"]
  Validate --> GridFS[("GridFS Original<br/>Attachment")]
  Validate --> Extract["Page-Aware Text &<br/>Table Extraction"]
  Extract --> Chunk["Deterministic Chunker<br/>(page & chunkIndex)"]
  Chunk --> Embed["Embedding Service<br/>(OpenAI / Gemini)"]
  Embed --> Store[("MongoDB DocumentChunk<br/>(userId-scoped)")]
  Store --> Retrieve["Unified Retriever<br/>(Atlas $vectorSearch or Local Cosine + RRF)"]
  Retrieve --> Cite["Context Builder &<br/>Validated [1] Citations"]
```

---

## Project Structure

```text
CHATBOT2/
├── .github/workflows/       # GitHub Actions CI (ci.yml) & release gate (deploy.yml)
├── benchmarks/              # Isolated autocannon + MongoDB explain() benchmarks
├── docs/                    # Architecture, deployment, and phase implementation reports
├── public/                  # Static frontend assets
├── server/
│   ├── agents/              # Specialized profiles, Deep Research, execution limits & HITL confirmation
│   ├── ai/                  # Provider adapters, modelRouter, contextBuilder, toolCallLoop, searchService
│   ├── config/              # Central env validation & models.json catalog
│   ├── db/                  # MongoDB connection lifecycle & read-only fallback
│   ├── middleware/          # JWT auth, RBAC, rate limiting, validation, requestId, httpLogger, errorHandler
│   ├── models/              # Mongoose schemas & compound indexes
│   ├── rag/                 # Chunker, Atlas/local retriever, hybrid RRF, reranker, citations
│   ├── repositories/        # Data-access layer scoped by userId
│   ├── routes/              # Express route handlers (/auth, /chat, /documents, /models, /analytics, /health, /metrics)
│   ├── services/            # Business logic (AI, memory, document ingestion, translation, voice, images)
│   ├── socket/              # JWT-authenticated Socket.IO server & per-user rooms
│   ├── tools/               # Validated tool registry & real tool implementations
│   ├── utils/               # Pino logger, Prometheus metrics, errorReporter, startupChecks, shutdownManager
│   └── server.js            # Express + Socket.IO entrypoint (serves dist/ in production)
├── src/
│   ├── api/                 # Centralized fetch/SSE client (src/api/client.js)
│   ├── components/          # Modular chat, layout, UI feedback, and lazy-loaded modal components
│   ├── context/             # AuthContext & ToastContext
│   ├── hooks/               # Streaming, conversations, preferences, and keyboard hooks
│   ├── styles/              # Responsive CSS & design tokens
│   └── utils/               # Markdown XSS sanitization, virtualization, error reporting
├── tests/
│   ├── e2e/                 # Playwright fixture-based E2E user journeys
│   ├── helpers/             # mongodb-memory-server & Supertest helpers
│   ├── mocks/               # HTTP-level deterministic AI provider mock harness
│   └── vitest/              # Backend, frontend, security, AI, logging, lifecycle, perf, and monitoring suites
├── Dockerfile               # Multi-stage non-root production image (node:22-alpine)
├── docker-compose.yml       # App + authenticated MongoDB 8 + persistent volume
├── dev.js                   # Combined local dev launcher (Express + Vite)
├── .env.example             # Documented environment variable template
├── .gitleaks.toml           # Gitleaks secret-scanning rules
├── .nvmrc                   # Node.js 22 LTS
├── LICENSE                  # MIT License
└── UPGRADE_ROADMAP.md       # Phased engineering roadmap
```

---

## Prerequisites

- **Node.js:** `>= 20.0.0` (Node `22` LTS recommended; see `.nvmrc` and `package.json`)
- **npm:** `10.x` or `11.x` (lockfile synchronized for strict `npm ci`)
- **Database:** MongoDB 7+ / 8+ (local instance, Docker Compose, or MongoDB Atlas)
- **Containerized deployment (optional):** Docker Engine 24+ and Docker Compose v2
- **AI Provider API key(s):** At least one of `GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY` (all providers are optional; configure only those you intend to use)

---

## Installation and Setup

### Option A: Docker Setup (Recommended for Production-Like Runs)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/lodhadevyansh-ai/CHATBOT2.git
   cd CHATBOT2
   ```
2. **Create `.env` from `.env.example`:**
   - macOS / Linux:
     ```bash
     cp .env.example .env
     ```
   - Windows PowerShell:
     ```powershell
     Copy-Item .env.example .env
     ```
3. **Configure mandatory variables in `.env`:**
   Set a strong 32+ character `JWT_SECRET`, `MONGO_INITDB_ROOT_PASSWORD`, and at least one AI provider key.
4. **Build and start the containers:**
   ```bash
   docker compose up --build -d
   docker compose ps
   ```
5. **Verify liveness and readiness:**
   ```bash
   curl -fsS http://127.0.0.1:5000/health
   curl -fsS http://127.0.0.1:5000/ready
   ```
6. **Open the application:** Visit `http://localhost:5000` (Express serves the built Vite frontend and API together).

**Operational commands:**
```bash
docker compose logs -f app   # Inspect structured Pino JSON logs
docker compose down          # Graceful SIGTERM shutdown (preserves mongo_data volume)
```
> **Warning:** Do **not** run `docker compose down -v` unless you intend to permanently delete the `mongo_data` MongoDB volume and all persisted user data.

### Option B: Manual Local Development Setup

1. **Clone and install dependencies:**
   ```bash
   git clone https://github.com/lodhadevyansh-ai/CHATBOT2.git
   cd CHATBOT2
   npm ci
   ```
2. **Create `.env`:**
   ```bash
   cp .env.example .env
   ```
   *(Windows PowerShell: `Copy-Item .env.example .env`)*
3. **Configure MongoDB & secrets in `.env`:**
   - Set `MONGODB_URI` (e.g., `mongodb://127.0.0.1:27017/chatbot` or a MongoDB Atlas connection string).
   - Set `JWT_SECRET` (generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
   - Add one or more AI provider API keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`).
4. **Start both backend (Express on `:5000`) and frontend (Vite on `:5173`) together:**
   ```bash
   npm run dev
   ```
   *(Or run them in separate terminals: `npm run server` and `npx vite`.)*
5. **Open the application:** Visit `http://localhost:5173` (Vite proxies `/api/*` to `http://localhost:5000`).

---

## Environment Variables

See [`.env.example`](.env.example) for the complete annotated template. **Never commit `.env` files or expose backend secrets through `VITE_` variables.**

### Core & Required Variables

| Variable | Required | Default / Notes | Description |
|---|---|---|---|
| `NODE_ENV` | Conditional | `development` | Set to `production` in production deployments |
| `PORT` | Optional | `5000` | Backend HTTP + Socket.IO port (`1–65535`) |
| `JWT_SECRET` | **Yes** | — | Signing secret for HS256 JWTs (`>= 32` chars required in production) |
| `JWT_EXPIRES_IN` | Optional | `7d` | Access token lifetime |
| `MONGODB_URI` | **Yes** | `mongodb://127.0.0.1:27017/chatbot` | MongoDB connection string (`mongodb://` or `mongodb+srv://`) |
| `MONGO_STARTUP_POLICY` | Optional | `fail-fast` | `fail-fast` exits if MongoDB cannot connect; `degraded` runs without DB |
| `JSON_READ_FALLBACK` | Optional | `false` | Legacy read-only fallback; keep `false` in production |
| `FRONTEND_URL` | Optional | `http://localhost:5173` | Frontend origin URL |
| `CORS_ORIGINS` | Optional | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated allowed CORS origins |
| `ADMIN_EMAILS` | Optional | — | Comma-separated emails granted `admin` role for `/api/analytics/*`, `/metrics`, and `/api/models/diagnostics` |
| `MONGO_INITDB_ROOT_USERNAME` | Docker Compose | `chatbot_admin` | MongoDB container root username |
| `MONGO_INITDB_ROOT_PASSWORD` | Docker Compose | — | MongoDB container root password (required by `docker-compose.yml`) |

### Optional AI Provider & Feature Variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Optional | Google Gemini API key (multimodal, tools, streaming, search grounding, embeddings) |
| `OPENAI_API_KEY` | Optional | OpenAI API key (`gpt-4o-mini`, embeddings, DALL-E, optional server STT/TTS) |
| `GROQ_API_KEY` | Optional | Groq API key (fast LPU inference & tool calling) |
| `OPENROUTER_API_KEY` | Optional | OpenRouter API key (open-weights model gateway) |
| `EMBEDDING_PROVIDER` / `EMBEDDING_MODEL` | Optional | Embedding provider (`openai` or `gemini`) and model ID |
| `VECTOR_SEARCH_STRATEGY` / `ATLAS_VECTOR_SEARCH_ENABLED` | Optional | `auto`, `local`, or `atlas` retrieval mode |
| `MODEL_DISCOVERY_MODE` | Optional | Set `static` to skip live startup model probes |
| `LOG_LEVEL` | Optional | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `SHUTDOWN_TIMEOUT_MS` | Optional | Graceful shutdown grace period in ms (default `10000`, range `1000–120000`) |
| `METRICS_AUTH_TOKEN` | Optional | Static Bearer token for Prometheus scrapers on `/metrics` |
| `ERROR_REPORTING_DSN` / `SENTRY_DSN` | Optional | Backend scrubbed error-reporting HTTP ingest URL (disabled when unset) |
| `GITHUB_TOKEN`, `WEATHER_API_KEY`, `CURRENCY_API_KEY`, `SEARCH_API_KEY` | Optional | Optional API keys to raise limits on external tool integrations |

### Frontend-Exposed Variables (Vite `VITE_` Prefix Only)

| Variable | Required | Description |
|---|---|---|
| `VITE_API_BASE_URL` | Optional | Override backend API base URL (leave unset to use same-origin / Vite proxy) |
| `VITE_ERROR_REPORTING_ENDPOINT` | Optional | Optional frontend scrubbed error-reporting endpoint (disabled when unset) |

---

## Application Usage

1. **Authentication:** Click **Log In / Sign Up** to create an account or sign in. Guests can test basic chat within guest rate limits, while authenticated users get persistent conversations, memory, document uploads, and prompt templates.
2. **Chat & Streaming:** Choose `Smart Auto AI` or a specific configured model from the header picker, type a prompt, and observe streamed Markdown/LaTeX/code output. Use **Stop** to abort in-flight generation, **Regenerate**, **Edit & Resend**, or **Copy**.
3. **Document RAG & Citations:** Open the **Document Library**, upload `.pdf`, `.docx`, `.txt`, or `.md` files, and ask questions about them. Grounded answers display validated `[1]` inline citations linked to filenames and pages.
4. **Tools, Agents & Deep Research:** Switch between `General`, `Coding`, `Document`, and `Research` agent profiles in the chat controls. Inspect executed tool calls and durations in the collapsible **Tool Call Trace** panel.
5. **Memory, Translation, Voice & Analytics:** Manage extracted facts in **AI Memory**, translate responses or switch reply language in **Multi-Language**, use browser/optional server **Voice** controls, and (for admin accounts listed in `ADMIN_EMAILS`) inspect usage and export CSV/JSON reports in the **Analytics Dashboard**.

---

## Available Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start Express backend (`:5000`) and Vite dev server (`:5173`) concurrently via `dev.js` |
| `npm run server` | Start Express + Socket.IO backend server only |
| `npm run build` | Build optimized, vendor-chunked production frontend bundle into `dist/` |
| `npm run preview` | Preview the built `dist/` bundle locally |
| `npm run lint` | Run ESLint (including React hooks & `jsx-a11y` accessibility checks) |
| `npm test` | Run unified test runner (Vitest + legacy `node:test` suites) |
| `npm run test:ci` | Run CI test suite |
| `npm run test:vitest` | Run all Vitest suites (unit, integration, security, AI, logging, lifecycle, perf, monitoring) |
| `npm run test:security` | Run Phase 7.2 security regression suite (`tests/vitest/security`) |
| `npm run test:ai` | Run Phase 7.3 deterministic HTTP-mocked AI workflow suites (`tests/vitest/ai`) |
| `npm run test:contracts` | Run AI provider HTTP contract tests |
| `npm run test:coverage` | Run Vitest with V8 coverage reporting (`coverage/`) |
| `npm run test:e2e` | Run Playwright fixture-based browser E2E journeys (`tests/e2e/`) |
| `npm run bench` | Run isolated `autocannon` + MongoDB `explain()` benchmark suite |

---

## Testing and Quality Assurance

All automated Vitest and Playwright tests run deterministically with **`mongodb-memory-server`** and an **HTTP-level AI provider mock harness** (`tests/mocks/providers/mockHttpProvider.js`) that fails fast on any unmocked external host—requiring **zero live API keys** and **zero paid provider calls**.

```bash
# Lint + all Vitest suites + production build
npm run lint
npm run test:vitest
npm run build

# Focused suites
npm run test:security    # Auth matrix, RBAC, NoSQL/XSS, rate limits, Socket.IO isolation, uploads
npm run test:ai          # Provider contracts, fallback, chat, SSE streaming, RAG, tools, Deep Research
npm run test:e2e         # Playwright browser E2E journeys
```

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs Gitleaks secret scanning, lockfile-strict `npm ci`, ESLint, Vitest with coverage, Vite production build, production `npm audit`, Playwright E2E, and Docker Buildx validation on pushes and pull requests to `main`.

---

## Verified Project Metrics

All figures below were measured directly from repository commands on 2026-12-22 (local development workstation, Node.js `v26.4.0`, isolated `mongodb-memory-server`). See [`docs/PROJECT_METRICS.md`](docs/PROJECT_METRICS.md) and [`docs/project-metrics.json`](docs/project-metrics.json) for complete tables, environment notes, and reproduction steps, or [`docs/RESUME.md`](docs/RESUME.md) and [`docs/PROJECT_INTERVIEW_PREPARATION.md`](docs/PROJECT_INTERVIEW_PREPARATION.md) for concise project summaries and technical deep-dives.

| Metric | Measured Result | Measurement Method |
|---|---|---|
| **Automated Tests** | **506 total** across 74 files (**504 passed**, 1 failed, 1 skipped) — Vitest `88/88`, Legacy `node:test` `411/413`, Playwright E2E `5/5` | `npm run test:coverage`, `npm run test:legacy`, `npm run test:e2e` |
| **V8 Test Coverage (Vitest)** | **34.54%** lines · **32.65%** statements · **28.15%** functions · **29.02%** branches (Backend `server/`: **44.76%** lines; Frontend `src/`: **7.07%** lines) | `npm run test:coverage` |
| **Local API p50 / p95 Latency** | `GET /health`: **6 / 11 ms** · `GET /ready`: **5 / 8 ms** · `GET /api/chat/conversations`: **54 / 84 ms** · `GET /api/chat/conversations/:id`: **79 / 124 ms** (0% errors, excludes external LLM latency) | `npm run bench` (`autocannon`, 3s × 10 conns) |
| **Memory Retrieval Recall@K** | **Recall@1: 100.00%** · **Recall@3: 95.83%** · **Recall@5: 95.83%** (synthetic-vector offline eval, 21 memories, 9 queries, 0 unrelated leaks) | `npm run test:memory-retrieval-eval` |
| **Document RAG Recall@K** | **Not measured** (no labelled document-IR dataset yet; retrieval verified by automated tests) | — |
| **Frontend Production Bundle** | **2,347.95 KiB** raw / **1,253.80 KiB** gzipped (94 files); JS **1,114.92 KiB** raw / **337.79 KiB** gz; App entry `index-*.js` **176.00 KiB** raw / **50.22 KiB** gz | `npm run build` (Vite `6.4.3`, no source maps) |
| **Integrated LLM Providers** | **4 implemented & contract-test verified** (`gemini`, `openai`, `groq`, `openrouter`); **0 live-verified** in this run | `server/ai/providerRegistry.js`, `npm run test:contracts` |
| **Registered Executable Tools** | **13 implemented, registered, enabled & test-verified** | `server/tools/registry.js` |

---

## Security and Privacy

- **Authentication & Isolation:** HS256 JWTs with `tokenVersion` revocation on logout, single-use hashed password-reset codes, strict `req.user.id` ownership filters on all user resources, and admin-only RBAC on `/api/analytics/*`, `/metrics`, and `/api/models/diagnostics`.
- **Input, Injection & XSS Defense:** Express payload/query validation rejecting MongoDB `$`-operator and prototype-pollution keys, Mongoose `sanitizeFilter: true`, `rehype-sanitize` + strict URL/image allow-listing in Markdown rendering, and upload MIME/magic-byte/size/path-traversal validation.
- **Abuse & Operational Controls:** Endpoint-specific rate limiters (`authLimiter`, `passwordResetLimiter`, `guestGenerateLimiter`, `aiLimiter`), Socket.IO JWT handshake + per-user rooms + event throttling, Pino structured logging with secret/prompt redaction, and non-root Docker execution (`USER node`).

> **Deployment Security Notice:** Never commit `.env` files. In production, always generate a unique 32+ character `JWT_SECRET`, enforce HTTPS via a reverse proxy, restrict `CORS_ORIGINS`, enable MongoDB authentication, and review [`docs/PRODUCTION_DEPLOYMENT_GUIDE.md`](docs/PRODUCTION_DEPLOYMENT_GUIDE.md) before exposing the application publicly.

---

## Roadmap and Limitations

### Roadmap Status
Full phased engineering history is tracked in [`UPGRADE_ROADMAP.md`](UPGRADE_ROADMAP.md):
- **Completed:** Phases 0–7 (Security & Auth Hardening, MongoDB Migration, Multi-Provider AI & Streaming, Semantic Memory & RAG with Citations, Structured Tool Calling & Deep Research, Feature Upgrades, Modular Accessible React Frontend, Testing, Logging, Graceful Shutdown, Benchmarking, Monitoring, Docker, CI/CD, Deployment Docs) and Phase 8.1 (Repository Hygiene, History Purge & License).
- **In Progress:** Phase 8 (README rewrite, architecture diagrams, screenshots/demo, verified metrics summary, and resume bullets).

### Known Limitations
- **Provider credentials:** AI chat, embeddings, and image generation depend on the API keys you configure and each external provider's quotas/rate limits.
- **Vector search scaling:** Local cosine similarity fallback is bounded per user (`MAX_LOCAL_CANDIDATE_CHUNKS=2000`); large multi-user corpora require MongoDB Atlas `$vectorSearch`.
- **Optional external capabilities:** Server-side OCR (Tesseract), code execution sandbox, and external error reporting are disabled by default unless explicitly configured.
- **Transitive dependency advisories:** Production `npm audit --omit=dev` flags transitive advisories in upstream packages (`mongoose`/`mongodb`, `rehype-katex`/`katex`, `engine.io`/`ws`); see [`docs/PHASE_7_9_CI_CD_REPORT.md`](docs/PHASE_7_9_CI_CD_REPORT.md) for the tracked remediation plan.

---

## License

This project is licensed under the **MIT License** — see the [`LICENSE`](LICENSE) file for details.
