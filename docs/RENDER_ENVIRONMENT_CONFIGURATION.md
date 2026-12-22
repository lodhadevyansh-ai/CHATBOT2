# Render Production Environment Configuration — CHATBOT2

Every variable below was verified directly against `server/config/index.js` and the `server/` and `src/` source trees. **Never commit real credentials** — set all sensitive values exclusively in the **Render Dashboard → Environment** tab.

---

## 1. Required Production Variables

| Variable | Required | Sensitive | Purpose | Production Render Configuration |
|---|---|---|---|---|
| `NODE_ENV` | **Yes** | No | Activates production security checks, `fail-fast` MongoDB policy, and safe error handling | `production` |
| `PORT` | **Supplied by Render** | No | Port Express & Socket.IO bind to (`0.0.0.0:$PORT`) | Do not hardcode — Render injects `PORT` automatically |
| `MONGODB_URI` | **Yes** | **Yes** | MongoDB Atlas TLS connection string (`mongodb+srv://...`) | Set in Render Environment from Atlas Connect dialog |
| `JWT_SECRET` | **Yes** | **Yes** | HS256 JWT signing key (`>= 32` chars; placeholders rejected in production) | Generate via Render `generateValue: true` or `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `FRONTEND_URL` | Recommended | No | Primary public HTTPS origin (automatically falls back to Render's `RENDER_EXTERNAL_URL` if unset) | `https://<your-service>.onrender.com` (or custom domain) |
| `CORS_ORIGINS` | Recommended | No | Comma-separated origin allow-list for Express CORS & Socket.IO (defaults to `[FRONTEND_URL]`) | `https://<your-service>.onrender.com` (never `localhost`) |

---

## 2. Database & RAG Variables

| Variable | Required | Sensitive | Purpose | Production Render Configuration |
|---|---|---|---|---|
| `MONGO_STARTUP_POLICY` | Recommended | No | Fails fast on startup if MongoDB Atlas is unreachable | `fail-fast` |
| `JSON_READ_FALLBACK` | Recommended | No | Disables legacy flat-file fallback on Render's ephemeral filesystem | `false` |
| `EMBEDDING_PROVIDER` | Optional | No | Embedding provider for RAG & semantic memory (`openai` or `gemini`; auto-detected from configured keys) | `openai` or `gemini` |
| `EMBEDDING_MODEL` | Optional | No | Override embedding model (`text-embedding-3-small` / `text-embedding-004`) | *(default)* |
| `VECTOR_SEARCH_STRATEGY` | Optional | No | Retrieval strategy (`auto`, `atlas`, or `local`) | `auto` (uses Atlas `$vectorSearch` when index exists, latches to local cosine otherwise) |
| `ATLAS_VECTOR_SEARCH_ENABLED` | Optional | No | Automatically `true` for `mongodb+srv://` URIs | `true` (or omit for auto) |
| `ATLAS_VECTOR_INDEX_NAME` | Optional | No | Atlas Vector Search index name on `documentchunks` | `document_chunks_vector_index` |
| `RAG_HYBRID_ENABLED` / `RAG_RERANK_ENABLED` | Optional | No | Enables weighted RRF hybrid search and deterministic reranking | `true` *(defaults)* |
| `RAG_TOP_K` / `RAG_MIN_SIMILARITY` / `RAG_MAX_CONTEXT_CHARS` | Optional | No | Retrieval chunk count, score threshold, and context character cap | `5` / `0.3` / `6000` *(defaults)* |
| `RAG_QUOTA_MAX_DOCUMENTS` / `RAG_QUOTA_MAX_TOTAL_BYTES` / `RAG_QUOTA_MAX_EMBEDDINGS_PER_DAY` / `RAG_QUOTA_MAX_RETRIEVALS_PER_DAY` | Optional | No | Per-user fixed-UTC-day RAG & storage quotas | `50` / `104857600` / `2000` / `500` *(defaults)* |

---

## 3. AI Provider & External Tool Credentials (Configure At Least One LLM Provider)

| Variable | Required | Sensitive | Purpose | Production Render Configuration |
|---|---|---|---|---|
| `GEMINI_API_KEY` | Optional* | **Yes** | Google Gemini chat, streaming, grounding & embeddings (`GOOGLE_API_KEY` alias supported) | Set in Render Environment |
| `OPENAI_API_KEY` | Optional* | **Yes** | OpenAI `gpt-4o-mini`, DALL-E 3 images, embeddings, optional server speech | Set in Render Environment |
| `GROQ_API_KEY` | Optional* | **Yes** | Groq models (`openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`) | Set in Render Environment |
| `OPENROUTER_API_KEY` | Optional* | **Yes** | OpenRouter models (`COPILOT_API_KEY` alias supported) | Set in Render Environment |
| `GITHUB_TOKEN` | Optional | **Yes** | Higher rate limits for `github_read` tool | Set only if needed |
| `WEATHER_API_KEY` / `CURRENCY_API_KEY` | Optional | **Yes** | Optional paid APIs (defaults use free Open-Meteo & Frankfurter) | Omit unless overriding |
| `SEARCH_API_KEY` / `TAVILY_SEARCH_API_KEY` / `BRAVE_SEARCH_API_KEY` | Optional | **Yes** | Optional paid web search (defaults use free RSS/DDG/Wikipedia) | Omit unless overriding |
| `GOOGLE_TRANSLATE_API_KEY` / `DEEPL_API_KEY` | Optional | **Yes** | Official translation API for `/api/chat/translate` | Omit unless needed |

*\*At least one of `GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY` is needed for AI chat responses.*

---

## 4. Security, Logging, Monitoring & Lifecycle

| Variable | Required | Sensitive | Purpose | Production Render Configuration |
|---|---|---|---|---|
| `ADMIN_EMAILS` | Optional | No | Comma-separated email(s) granted `admin` role for `/api/analytics` | Your admin email(s) |
| `JWT_EXPIRES_IN` | Optional | No | Access JWT lifetime | `7d` *(default)* |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | Optional | No | Global `/api` rate limit window (ms) & max requests | `900000` / `100` *(defaults)* |
| `JSON_BODY_LIMIT` / `UPLOAD_LIMIT` | Optional | No | Standard JSON & attachment upload body limits | `1mb` / `20mb` *(defaults)* |
| `LOG_LEVEL` | Recommended | No | Pino JSON log verbosity (streamed to Render Logs) | `info` |
| `SHUTDOWN_TIMEOUT_MS` | Recommended | No | Graceful shutdown deadline (ms) on `SIGTERM` | `10000` |
| `METRICS_AUTH_TOKEN` | Optional | **Yes** | Bearer token protecting `GET /metrics` & `GET /api/metrics` | Random 32-char token if scraping Prometheus |
| `SENTRY_DSN` / `ERROR_REPORTING_DSN` | Optional | **Yes** | External error reporting DSN (`server/utils/errorReporter.js`) | Set if using Sentry |
| `MODEL_DISCOVERY_MODE` | Optional | No | Set `static` to skip startup live provider model discovery | Omit (or `static` for faster cold starts) |

---

## 5. Features to Keep Disabled on Native Render Node.js

- `CODE_SANDBOX_ENABLED` — Keep unset/`false` (requires a Docker daemon, unavailable in Render's native Node.js runtime).
- `OCR_ENABLED` — Keep unset/`false` (requires native `tesseract` and `pdftoppm` binaries).
- `VITE_API_BASE_URL` / `VITE_SOCKET_URL` — **Leave unset** so the compiled React app uses same-origin `/api/*` and `window.location.origin` automatically; never expose API keys with a `VITE_` prefix.
