# Product Screenshots & Demo Assets

All assets in this directory are genuine Playwright captures of the running **CHATBOT2** full-stack application (React 19 + Vite frontend served by Express 5 + Socket.IO + MongoDB + GridFS) using synthetic demo data (`alex_rivera` and a fictional `nebula-cloud-handbook.md` document) in an isolated ephemeral MongoDB instance.

> **Capture Transparency Note:** Because live third-party LLM/embedding API quotas were exhausted during capture, the full Express backend, MongoDB/GridFS persistence, page-aware chunker, 1536-dimensional cosine-similarity retriever, citation validator, SSE streaming pipeline, Socket.IO presence, and `AnalyticsEvent` aggregation ran end-to-end against deterministic HTTP-level OpenAI upstream fixtures. No screenshots were mocked or edited, and no real user data or credentials appear in any asset.

## Asset Inventory

| Filename | Type | Feature Demonstrated | What It Proves |
|---|---|---|---|
| [`01-chat-streaming.png`](./01-chat-streaming.png) | Screenshot (1440×900) | AI Chat & Markdown Rendering | Completed streamed response with Markdown formatting, inline code, `OpenAI · gpt-4o-mini` badge, token usage (`↑185 ↓184`), message actions (Copy, Read Aloud, Translate, Regenerate), saved conversation in sidebar, and live Socket.IO presence. |
| [`chat-streaming-demo.gif`](./chat-streaming-demo.gif) | Animated GIF (622 KB) | Real-Time SSE Streaming | Progressive token-by-token SSE rendering from prompt submission through completion, atomic persistence in the sidebar, and final metadata badge display. |
| [`02-memory-manager.png`](./02-memory-manager.png) | Screenshot (1440×900) | AI Memory Manager | MongoDB-backed memory management (`MongoDB Connected`), synthetic remembered facts with category badges (`identity`, `preference`, `project`), provenance (`Source: manual · Confidence: 100%`), search filter, and Edit/Delete CRUD controls. |
| [`03-rag-document-library.png`](./03-rag-document-library.png) | Screenshot (1440×900) | RAG Document Ingestion | Document Library upload of `nebula-cloud-handbook.md` showing real-time toast confirmation, quota counters (`Docs: 1/50`, `Daily embeds: 2/2000`), `COMPLETED` ingestion status, `2 chunks` indexed, and Reprocess/Delete actions. |
| [`04-rag-answer-citations.png`](./04-rag-answer-citations.png) | Screenshot (1440×900) | RAG Grounded Answer & Citations | Multi-fact question answered from indexed document chunks with inline `[1]` markers and the validated `Sources: [1] nebula-cloud-handbook.md` citation badge rendered below the message. |
| [`rag-workflow-demo.gif`](./rag-workflow-demo.gif) | Animated GIF (552 KB) | End-to-End RAG Workflow | Full workflow from opening the Document Library and indexing `nebula-cloud-handbook.md` to asking a handbook question and receiving a streamed, citation-backed answer. |
| [`05-analytics-dashboard.png`](./05-analytics-dashboard.png) | Screenshot (1440×900) | Admin Analytics Dashboard | Admin-only RBAC dashboard populated from real `AnalyticsEvent` documents showing total requests, tokens consumed, estimated cost, average latency, provider distribution, daily chart, and JSON/CSV export controls. |
| [`06-mobile-chat.png`](./06-mobile-chat.png) | Screenshot (390×844) | Mobile Responsiveness | True mobile device emulation (`isMobile: true`, `hasTouch: true`, `390×844`) displaying responsive header, readable Markdown message layout, metadata badges, and touch-friendly chat composer. |
| [`mobile-responsive-demo.gif`](./mobile-responsive-demo.gif) | Animated GIF (256 KB) | Mobile Sidebar Navigation | Mobile slide-over navigation drawer opening and closing smoothly over the active conversation without horizontal overflow. |

## Limitations

- **Live external provider quotas:** Captures used deterministic HTTP-level upstream responses for OpenAI chat/embeddings because live external provider billing/quotas were unavailable during recording. All application code paths (Express, MongoDB, GridFS, RAG retrieval, citations, SSE, Socket.IO, and Analytics) executed genuinely.
- **Optional features not shown:** Server-side OCR (`OCR: Disabled` in the capture environment), server-side Whisper/TTS, and Docker code-execution sandbox require optional external binaries/keys and were left in their default disabled state.
