# CHATBOT2 Demo Guide

This guide explains how to launch **CHATBOT2** locally or with Docker, populate safe synthetic demo data, and reproduce every workflow shown in [`docs/screenshots/`](./screenshots/README.md).

---

## 1. Prerequisites & Required Environment Variables

Create a local `.env` file from [`.env.example`](../.env.example). Configure the following variables by name (never commit real values):

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB connection string (local MongoDB 7+, Docker Compose, or MongoDB Atlas) |
| `JWT_SECRET` | Random 32+ character signing secret for HS256 JWT sessions |
| `ADMIN_EMAILS` | Comma-separated email address(es) granted `admin` role for `/api/analytics` |
| `OPENAI_API_KEY` | Enables OpenAI chat (`gpt-4o-mini`), DALL-E 3 images, and OpenAI embeddings |
| `GEMINI_API_KEY` | Enables Google Gemini chat/streaming, grounding, and Gemini embeddings |
| `GROQ_API_KEY` | Enables Groq fast-inference models |
| `OPENROUTER_API_KEY` | Enables OpenRouter models |
| `EMBEDDING_PROVIDER` | Optional override (`openai` or `gemini`) for RAG & memory embeddings |

---

## 2. Starting the Application

### Option A: Local Development (`npm run dev`)

```bash
npm install
npm run dev
```

This launches the Express API + Socket.IO backend on `http://localhost:5000` and the Vite dev server on `http://localhost:5173`.

### Option B: Production Build (`npm run build && npm start`)

```bash
npm run build
npm start
```

Open `http://localhost:5000` (Express serves both the built frontend and API).

### Option C: Docker Compose

```bash
docker compose up --build -d
```

Verify readiness with `curl http://127.0.0.1:5000/ready`, then open `http://localhost:5000`.

---

## 3. Reproducing Each Demonstrated Workflow

### A. Account Setup & Theme

1. Open the app and click **Sign Up** to create a local synthetic demo user (e.g. `alex_rivera` with an email matching `ADMIN_EMAILS` if you want to inspect the Admin Analytics Dashboard).
2. Switch to **Dark** theme in the bottom-left sidebar footer if desired.

### B. Streaming Chat & Message Controls

1. Select **Smart Auto AI** (or an explicit provider/model) in the header picker.
2. Submit a technical question (e.g., *"Explain how hybrid vector + BM25 search with Reciprocal Rank Fusion improves RAG accuracy in 4 concise bullet points."*).
3. Observe progressive SSE token streaming, the live **Stop** button, and the final provider/model + token-usage badge (`Copy`, `Read Aloud`, `Translate`, `Regenerate`).

### C. AI Memory Manager

1. Click **Memory** in the top header.
2. Add synthetic facts (e.g., `role`: `Staff Full-Stack Engineer`, `preferred_stack`: `React, Node.js, Express, and MongoDB`) or share facts naturally in chat to trigger LLM-assisted extraction.
3. Filter, edit, or delete memories directly in the modal; confirm `MongoDB Connected` status.

### D. Document Library & RAG Citations

1. Click **Docs** in the top header to open the Document Library.
2. Upload a synthetic `.md`, `.txt`, `.pdf`, or `.docx` file (for example, a fictional engineering handbook with SLA and rate-limit numbers).
3. Wait until the document status badge changes to **COMPLETED** and shows its indexed chunk count.
4. Close the modal, start a new chat with **Docs: All mine** (or conversation scope), and ask a specific question about the uploaded file.
5. Verify inline `[1]` citation markers and the clickable **Sources** badge below the assistant response.

### E. Admin Analytics Dashboard

1. Sign in with an account whose email is listed in `ADMIN_EMAILS`.
2. Click **Analytics** in the top header.
3. Inspect total requests, token usage, estimated cost, average latency, provider distribution, daily activity, and JSON/CSV export buttons.

### F. Mobile Responsive Layout

1. Open browser DevTools device emulation (e.g. `390×844` iPhone viewport).
2. Verify responsive message cards, touch-friendly controls, and the slide-over sidebar navigation drawer (`☰`).

---

## 4. Hosted Demo Feasibility & Prerequisites

A public hosted demo is **not deployed** as part of Phase 8.4. Before hosting a public demo in the future, the following prerequisites are required:

- **Isolated environment:** Dedicated staging/demo MongoDB database and separate container deployment (never connected to real user data).
- **Seeded non-admin demo user:** Read-only or quota-capped synthetic demo account; **no public admin credentials** and `/api/analytics` kept strictly restricted.
- **Provider budget caps:** Strict daily spending caps on configured LLM/embedding API keys plus tight Express rate limits (`RATE_LIMIT_AI_MAX`).
- **Automated reset job:** Scheduled wipe-and-reseed job (e.g. hourly/daily) to clear user-submitted demo chats and uploaded documents.

---

## 5. Known Limitations

- Document RAG requires at least one embedding-capable provider key (`OPENAI_API_KEY` or `GEMINI_API_KEY`) with available quota.
- Optional features (OCR for scanned PDFs, Docker code sandbox, server-side Whisper/TTS) are disabled by default unless explicitly enabled in `.env`.
