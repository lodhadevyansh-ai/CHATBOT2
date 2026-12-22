# Render Environment Variables Checklist — CHATBOT2

Every variable below was derived directly from `server/config/index.js` and the `server/` and `src/` source code. Production does **not** depend on a local `.env` file — configure all variables directly in **Render Dashboard → Service → Environment**.

**Security Rule:** Never commit real credentials or expose API keys via `VITE_*` variables.

---

## 1. Required Production Variables

| Variable | Required | Purpose | Sensitive | Example Format (Placeholders Only) | Configure in Render |
|---|---|---|---|---|---|
| `NODE_ENV` | **Yes** | Activates production security checks, `fail-fast` DB policy, and safe 500 error responses | No | `production` | **Yes** (auto-set in `render.yaml`) |
| `PORT` | **Yes** | Listening port for Express + Socket.IO (`0.0.0.0:$PORT`) | No | `10000` | **No** (Render injects `PORT` automatically) |
| `MONGODB_URI` | **Yes** | MongoDB Atlas SRV connection string (`MONGO_URI` alias also supported) | **Yes** | `mongodb+srv://<user>:<password>@<cluster>.mongodb.net/chatbot?retryWrites=true&w=majority` | **Yes** |
| `JWT_SECRET` | **Yes** | HS256 JWT signing key (`>= 32` chars; placeholders rejected in production) | **Yes** | `<64-hex-character-random-secret>` | **Yes** (or `generateValue: true` in `render.yaml`) |
| `FRONTEND_URL` | Recommended | Public Render origin (auto-falls back to `RENDER_EXTERNAL_URL` if unset) | No | `https://your-chatbot-name.onrender.com` | Optional (set if using custom domain) |
| `CORS_ORIGINS` | Recommended | Comma-separated CORS & Socket.IO origin allow-list (defaults to `[FRONTEND_URL]`) | No | `https://your-chatbot-name.onrender.com` | Optional (set if using custom domain) |

---

## 2. Database & RAG Variables

| Variable | Required | Purpose | Sensitive | Example Format (Placeholders Only) | Configure in Render |
|---|---|---|---|---|---|
| `MONGO_STARTUP_POLICY` | Recommended | Fails fast if MongoDB Atlas is unreachable at startup | No | `fail-fast` | **Yes** (auto-set in `render.yaml`) |
| `JSON_READ_FALLBACK` | Recommended | Disables legacy flat-file fallback on Render's ephemeral disk | No | `false` | **Yes** (auto-set in `render.yaml`) |
| `EMBEDDING_PROVIDER` | Optional | Embedding provider (`openai` or `gemini`; auto-selected from configured keys) | No | `openai` | Optional |
| `EMBEDDING_MODEL` | Optional | Override embedding model name | No | `text-embedding-3-small` | Optional |
| `EMBEDDING_TIMEOUT_MS` | Optional | Per-embedding HTTP timeout in ms (default `8000`) | No | `8000` | Optional |
| `VECTOR_SEARCH_STRATEGY` | Optional | `auto`, `atlas`, or `local` (default `auto` latches to local cosine if Atlas index missing) | No | `auto` | **Yes** (auto-set in `render.yaml`) |
| `ATLAS_VECTOR_SEARCH_ENABLED` | Optional | Auto-enabled (`true`) when `MONGODB_URI` uses `mongodb+srv://` | No | `true` | Optional |
| `ATLAS_VECTOR_INDEX_NAME` | Optional | Atlas Vector Search index name on `documentchunks` | No | `document_chunks_vector_index` | Optional |
| `RAG_TOP_K` / `RAG_MIN_SIMILARITY` / `RAG_MAX_CONTEXT_CHARS` | Optional | Retrieval top-k (`5`), similarity threshold (`0.3`), context cap (`6000`) | No | `5` / `0.3` / `6000` | Optional |
| `RAG_HYBRID_ENABLED` / `RAG_RERANK_ENABLED` | Optional | Hybrid vector+BM25 RRF (`true`) and deterministic reranker (`true`) | No | `true` | Optional |
| `RAG_QUOTA_MAX_DOCUMENTS` / `RAG_QUOTA_MAX_TOTAL_BYTES` / `RAG_QUOTA_MAX_EMBEDDINGS_PER_DAY` / `RAG_QUOTA_MAX_RETRIEVALS_PER_DAY` | Optional | Per-user fixed-UTC-day storage & RAG quotas | No | `50` / `104857600` / `2000` / `500` | Optional |

---

## 3. AI Provider & Tool Credentials (Configure At Least One LLM Provider)

| Variable | Required | Purpose | Sensitive | Example Format (Placeholders Only) | Configure in Render |
|---|---|---|---|---|---|
| `GEMINI_API_KEY` | Optional* | Google Gemini chat/streaming/grounding & embeddings (`GOOGLE_API_KEY` alias supported) | **Yes** | `<gemini-api-key>` | **Yes** (if using Gemini) |
| `OPENAI_API_KEY` | Optional* | OpenAI `gpt-4o-mini`, DALL-E 3 images, embeddings, optional server speech | **Yes** | `<openai-api-key>` | **Yes** (if using OpenAI) |
| `GROQ_API_KEY` | Optional* | Groq models (`openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`) | **Yes** | `<groq-api-key>` | **Yes** (if using Groq) |
| `OPENROUTER_API_KEY` | Optional* | OpenRouter models (`COPILOT_API_KEY` alias supported) | **Yes** | `<openrouter-api-key>` | **Yes** (if using OpenRouter) |
| `GITHUB_TOKEN` | Optional | Higher rate limit for `github_read` tool | **Yes** | `<github-personal-access-token>` | Optional |
| `WEATHER_API_KEY` / `CURRENCY_API_KEY` | Optional | Override free Open-Meteo / Frankfurter defaults | **Yes** | `<provider-api-key>` | Optional |
| `SEARCH_API_KEY` / `TAVILY_SEARCH_API_KEY` / `BRAVE_SEARCH_API_KEY` | Optional | Paid web search override (default uses free RSS/DDG/Wikipedia) | **Yes** | `<search-api-key>` | Optional |
| `GOOGLE_TRANSLATE_API_KEY` / `DEEPL_API_KEY` | Optional | Official translation API for `/api/chat/translate` | **Yes** | `<translation-api-key>` | Optional |

*\*At least one LLM provider key is required for AI chat generation; `OPENAI_API_KEY` or `GEMINI_API_KEY` is required for RAG & memory embeddings.*

---

## 4. Security, Observability & Lifecycle Variables

| Variable | Required | Purpose | Sensitive | Example Format (Placeholders Only) | Configure in Render |
|---|---|---|---|---|---|
| `ADMIN_EMAILS` | Optional | Comma-separated email(s) granted `admin` role for `/api/analytics` | No | `admin@example.com` | **Yes** (if using Analytics Dashboard) |
| `JWT_EXPIRES_IN` | Optional | Access JWT lifetime (default `7d`) | No | `7d` | Optional |
| `LOG_LEVEL` | Recommended | Pino JSON log level streamed to Render Logs | No | `info` | **Yes** (auto-set in `render.yaml`) |
| `SHUTDOWN_TIMEOUT_MS` | Recommended | Graceful `SIGTERM` shutdown timeout in ms | No | `10000` | **Yes** (auto-set in `render.yaml`) |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | Optional | Global `/api` rate-limit window (`900000`) & max (`100`) | No | `900000` / `100` | Optional |
| `JSON_BODY_LIMIT` / `UPLOAD_LIMIT` | Optional | Express JSON (`1mb`) & attachment upload (`20mb`) limits | No | `1mb` / `20mb` | Optional |
| `METRICS_AUTH_TOKEN` | Optional | Bearer token protecting `GET /metrics` & `GET /api/metrics` | **Yes** | `<32-char-random-token>` | Optional |
| `SENTRY_DSN` / `ERROR_REPORTING_DSN` | Optional | Optional external error reporting DSN | **Yes** | `https://<key>@<org>.ingest.sentry.io/<project>` | Optional |
| `MODEL_DISCOVERY_MODE` | Optional | Set `static` to skip startup live provider model discovery | No | `static` | Optional |

---

## 5. Variables to Leave Unset on Render

- `VITE_API_BASE_URL` & `VITE_SOCKET_URL` — Leave unset so the frontend uses same-origin `/api/*` and `window.location.origin`.
- `CODE_SANDBOX_ENABLED` — Leave unset (`false`); requires Docker, which is not used on native Render Node.js.
- `OCR_ENABLED` — Leave unset (`false`); requires native `tesseract` & `pdftoppm` binaries.
