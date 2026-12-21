# CHATBOT2 — Résumé Bullets, Project Descriptions & Technical Highlights

All engineering claims and metrics in this document are verified directly against the **CHATBOT2** codebase, [`docs/architecture.md`](./architecture.md), and [`docs/PROJECT_METRICS.md`](./PROJECT_METRICS.md) (measured 2026-12-22).

---

## 1. Project Overview

**CHATBOT2** is a full-stack multi-provider AI chatbot platform built with React 19, Vite, Node.js, Express 5, MongoDB (with GridFS), and Socket.IO. Rather than wrapping a single chat completion endpoint, it addresses the core engineering challenges of multi-user AI applications: unifying four LLM providers behind a capability-aware router with SSE streaming and cancellation, grounding answers in uploaded documents through a MongoDB-backed RAG pipeline with validated source citations, isolating user data across 14 Mongoose collections with server-enforced ownership and HS256 JWT revocation, and backing the platform with automated testing, structured logging, Docker packaging, and GitHub Actions CI.

---

## 2. Short Project Descriptions

### One-Line Description (GitHub Subtitle / Résumé Heading)
Full-stack multi-provider AI chatbot platform (React, Express, MongoDB, Socket.IO) featuring SSE streaming, hybrid RAG with source citations, structured function calling, and owner-scoped JWT security.

### 2–3 Sentence Description (LinkedIn Projects / Portfolio Card)
CHATBOT2 is a full-stack AI chatbot platform engineered with React 19, Node.js/Express 5, MongoDB/GridFS, and Socket.IO. It unifies four LLM provider adapters (Gemini, OpenAI, Groq, OpenRouter) behind capability-aware routing, SSE streaming with `AbortController` cancellation, 13 JSON-Schema-validated function-calling tools, and a document RAG pipeline with hybrid vector/BM25 retrieval and `[1]` source citations. The platform is hardened with HS256 JWT authentication and `tokenVersion` revocation, per-user repository isolation, Pino structured logging, Docker Compose packaging, and 506 automated tests across Vitest, `node:test`, and Playwright.

### ~100-Word Detailed Description
CHATBOT2 is a full-stack AI web application built with React 19, Vite, Node.js, Express 5, MongoDB, GridFS, and Socket.IO. I designed a provider-agnostic AI orchestration layer integrating four LLM adapters (Gemini, OpenAI, Groq, OpenRouter) with capability-aware routing, circuit-breaker health tracking, SSE streaming, real `AbortController` cancellation, and 13 AJV-validated tools. For document intelligence, I built a GridFS-backed RAG pipeline performing page-aware extraction, chunking, embeddings, hybrid vector/BM25 retrieval with RRF reranking, and validated source citations. I secured multi-user access with HS256 JWT `tokenVersion` revocation, RBAC, and owner-scoped repositories, achieving 54–79 ms local API p50 latency across indexed MongoDB queries and 506 automated tests in CI.

---

## 3. Tailored Résumé Bullet Versions

> **Recommended default:** Use **Version 1 (Standard Full-Stack AI Engineer)** for general SWE and Full-Stack AI applications.

### Version 1 — Standard Full-Stack AI Engineer *(Recommended for General Applications)*

- Architected a full-stack AI platform (**React 19, Node.js/Express 5, MongoDB/GridFS, Socket.IO**) with modular contexts/hooks, a centralized API/SSE client, and 14 Mongoose schemas backed by owner-scoped repositories and atomic multi-document message-pair persistence.
- Engineered a provider-agnostic AI orchestration layer integrating **4 LLM adapters** (Gemini, OpenAI, Groq, OpenRouter) with capability-aware routing, fallback, SSE token streaming, real `AbortController` cancellation, and **13 AJV JSON-Schema-validated tools** for structured function calling.
- Built a MongoDB-backed **document RAG pipeline** (GridFS original storage, page-aware PDF/DOCX/Markdown extraction, deterministic chunking, embeddings, Atlas `$vectorSearch` with local cosine + hybrid BM25/RRF fallback) delivering grounded answers with validated `[1]` source citations.
- Implemented multi-user security with **HS256 JWT authentication**, server-side `tokenVersion` revocation on logout/reset, admin RBAC, per-user Socket.IO room isolation (`user:<id>`), MIME/magic-byte upload validation, and Pino structured logging with sensitive-field redaction.
- Optimized MongoDB compound indexes and Vite vendor chunk splitting, reducing local `GET /api/chat/conversations/:id` p95 latency from **248 ms to 124 ms** (0% errors under `autocannon` 3s × 10 conns) and shrinking the frontend entry chunk from **1,043 kB to 176 KiB** (`50.22 KiB` gzipped).
- Established CI/CD and verification tooling using **Docker Compose**, **GitHub Actions** (lint, build, Gitleaks secret scan), and **506 automated tests** across 74 files (Vitest `88/88` with 44.76% backend V8 line coverage, `node:test` `411/413`, Playwright E2E `5/5`).

### Version 2 — AI / Machine Learning Engineer

- Designed a unified LLM adapter and orchestration layer (`providerRegistry`, `modelRouter`, `contextBuilder`) supporting **4 providers** (Gemini, OpenAI, Groq, OpenRouter) with capability filtering, circuit-breaker health tracking, token-budgeted context windowing, and SSE streaming.
- Built an end-to-end **document RAG pipeline** (`server/rag/`) combining page-aware PDF/DOCX/Markdown chunking, bounded-concurrency embeddings, Atlas `$vectorSearch` / bounded local cosine fallback, weighted Reciprocal Rank Fusion (RRF) with keyword search, deterministic reranking, and validated `[1]` citation mapping.
- Replaced legacy keyword tool matching with model-driven **structured function calling** (`toolCallLoop`) over **13 JSON-Schema-validated tools**, bounded by max-step, max-tool-call, wall-clock, and cost limits, plus specialized agent profiles (Coding, Document, Research) and bounded multi-query Deep Research.
- Upgraded heuristic memory extraction (38.30% F1 pre-filter baseline on a 40-example labelled set) with LLM-assisted structured extraction, confidence-gated user confirmation, and semantic memory retrieval achieving **100.00% Recall@1** and **95.83% Recall@3/5** (0 unrelated leaks) on an offline synthetic-vector evaluation (`21` memories, `9` queries).
- Built a deterministic HTTP-level AI mock harness (`tests/mocks/providers/`) verifying all 4 provider contracts, streaming, RAG citations, tool loops, and failure fallbacks across Vitest (`88/88`) and Playwright E2E (`5/5`) without live API spend.

### Version 3 — Backend / Software Engineer

- Designed a modular **Node.js + Express 5** backend spanning 13 route groups, a repository data-access layer over **14 MongoDB collections + GridFS**, centralized input/schema validation, and transactional atomic persistence with compensating rollback for standalone MongoDB.
- Eliminated full-user attachment scans and in-memory MongoDB sorts by adding compound indexes (`Conversation`, `Message`, `Document`) and deterministic cursor pagination, verified via `explain('executionStats')` (`IXSCAN`, 1:1 docs-examined ratio) and `autocannon` benchmarks (`GET /api/chat/conversations`: **54 ms p50 / 84 ms p95**, `GET /api/chat/conversations/:id`: **79 ms p50 / 124 ms p95**, 0% errors on local `mongodb-memory-server`).
- Hardened authentication, authorization, and real-time messaging with **HS256 JWT + `tokenVersion` revocation**, bcrypt hashing, hashed TTL password-reset tokens, admin-only RBAC, strict cross-user ownership checks, and JWT-authenticated Socket.IO rooms with per-socket sliding-window throttling.
- Implemented operational reliability controls including `AsyncLocalStorage` `X-Request-Id` tracing, **Pino** JSON logging with secret redaction, `/health` and `/ready` probes, Prometheus `/metrics`, startup self-checks, and idempotent `SIGTERM`/`SIGINT` graceful shutdown.
- Containerized the stack with a multi-stage non-root **Dockerfile** and **Docker Compose**, automated **GitHub Actions CI** (strict `npm ci`, ESLint, Vitest, Gitleaks), and maintained **506 automated tests** (Vitest `88/88`, `node:test` `411/413`, Playwright `5/5`).

---

## 4. Categorized Technology Stack (Verified Against `package.json` & Source)

| Category | Technologies |
|---|---|
| **Frontend** | React 19, Vite 6, React Markdown, `remark-gfm`, `remark-math`, `rehype-katex`, `rehype-highlight`, `rehype-sanitize`, KaTeX, Socket.IO Client |
| **Backend** | Node.js (ESM, `>=20`), Express 5, Socket.IO 4, Pino (structured logging), AJV (JSON Schema validation), `bcryptjs`, `jsonwebtoken`, `cors` |
| **Database & Storage** | MongoDB, Mongoose 9, MongoDB GridFS (`attachments` bucket) |
| **AI / LLM & Media** | `@google/genai` (Gemini), `openai` (OpenAI & Groq-compatible), OpenRouter HTTP adapter, DALL-E 3 / Pollinations (image generation) |
| **RAG & Document Processing** | `pdf-parse`, `mammoth` (DOCX), custom page-aware chunker, Atlas `$vectorSearch` / local cosine similarity, hybrid BM25 + RRF fusion, deterministic reranker |
| **Testing & Benchmarking** | Vitest 5, `@vitest/coverage-v8`, Supertest, `mongodb-memory-server`, React Testing Library, `jsdom`, `axe-core`, Playwright, Node `node:test`, `autocannon` |
| **DevOps & Security** | Docker (multi-stage `node:22-alpine`), Docker Compose, GitHub Actions CI/CD, Gitleaks secret scanning, ESLint 9 (`eslint-plugin-jsx-a11y`) |

---

## 5. Technical Achievement Highlights (Interview Deep-Dive)

### 1. Provider-Agnostic AI Orchestration & Streaming
- **Engineering Problem:** Early iterations duplicated prompt construction and API calls across four providers in a 1,500+ line `aiService.js` with no streaming, no cancellation, and silent capability loss.
- **Implementation Approach:** Extracted 4 unified adapters under `server/ai/providers/`, centralized prompt/history/RAG/memory assembly in `server/ai/contextBuilder.js`, added capability-aware `modelRouter.js` with health tracking, and implemented SSE streaming (`POST /api/chat/generate/stream`) wired to `AbortController`.
- **Technical Complexity:** Handling provider-specific streaming formats, Gemini `systemInstruction` mapping, tool-call normalization across Gemini/OpenAI/Groq, and clean upstream abort propagation on client disconnect.
- **Verified Outcome:** All 4 adapters pass mocked HTTP contract tests (`npm run test:contracts`); streaming + cancellation + persistence verified in Vitest (`88/88`) and Playwright E2E (`5/5`).

### 2. Multi-Stage Document RAG & Validated Citations
- **Engineering Problem:** Prompt-stuffing entire uploaded files failed on large PDFs, lacked multi-document retrieval, and gave users no way to verify which source supported an answer.
- **Implementation Approach:** Built an upload-once pipeline (`server/services/documentIngestionService.js` + `server/rag/`): GridFS binary storage → page-aware extraction (`pdf-parse`/`mammoth`) → deterministic chunking → bounded-concurrency embeddings → `DocumentChunk` storage (`embedding` `select: false`) → unified retriever (Atlas `$vectorSearch` with auto-latch to bounded local cosine + owner-scoped keyword RRF + reranker) → citation validator (`[1]`/`[2]`).
- **Technical Complexity:** Enforcing strict `userId` isolation across both vector and keyword stages, handling standalone MongoDB instances without Atlas Vector Search, and preventing hallucinated citation indices.
- **Verified Outcome:** End-to-end ingestion, quota enforcement, cross-user isolation, and citation rendering verified in automated tests and visual Playwright demo captures.

### 3. Atomic Server-Side Chat Persistence & MongoDB Query Optimization
- **Engineering Problem:** Originally, the frontend uploaded messages and base64 attachments in a second HTTP request after generation, risking lost responses and triggering full-user attachment scans and in-memory sorts.
- **Implementation Approach:** Moved persistence server-side in `server/services/chatPersistenceService.js` (MongoDB multi-document transaction with compensating rollback for standalone instances + `generationId` idempotency), added compound indexes (`Conversation`, `Message`, `Document`), implemented cursor pagination, and replaced full-user attachment fetches with targeted `AttachmentRepo.findByIdsForUser`.
- **Verified Outcome:** `explain('executionStats')` confirmed `IXSCAN` with `hasInMemorySort: false` and 1:1 `nReturned == totalDocsExamined` across all 4 queries; `GET /api/chat/conversations/:id` local p95 dropped from 248 ms to 124 ms (`npm run bench`, 0% errors).

### 4. Multi-User Security & Socket.IO Hardening
- **Engineering Problem:** Initial audit identified global Socket.IO broadcasts, flat-file `db.json` storage, unauthenticated analytics, and stateless JWTs with no revocation.
- **Implementation Approach:** Migrated all persistence to MongoDB with owner-scoped repositories, enforced HS256 JWT + `tokenVersion` verification on every REST request and Socket.IO handshake, restricted Socket.IO events to server-derived `user:<id>` rooms with per-socket throttling, locked `/api/analytics` behind `requireAdmin`, and purged legacy `server/data/` from Git history with `git-filter-repo` + Gitleaks CI scanning.
- **Verified Outcome:** 6 dedicated security regression suites (`tests/vitest/security/*`) covering authentication, authorization/IDOR, injection/XSS, rate limiting, Socket.IO isolation, and upload hardening pass cleanly (`100%`).
