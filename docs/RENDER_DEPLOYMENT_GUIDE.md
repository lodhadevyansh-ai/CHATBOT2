# Render + MongoDB Atlas Production Deployment Guide — CHATBOT2

This guide covers deploying **CHATBOT2** as **one single native Node.js Render Web Service** connected to **MongoDB Atlas** — serving the React + Vite frontend (`dist/`), Express 5 REST APIs, SSE streaming, and Socket.IO from one public HTTPS URL (e.g. `https://chatbot2.onrender.com`).

---

## 1. Deployment Architecture

```mermaid
flowchart LR
  USER["User Browser<br/>(HTTPS / WSS)"] --> RENDER["Render Reverse Proxy (TLS)<br/>Single Web Service (Node.js >=20)<br/>0.0.0.0:$PORT"]
  subgraph App["CHATBOT2 Express 5 + Socket.IO Process"]
    STATIC["dist/ Static SPA<br/>(Hashed assets: 1y immutable,<br/>index.html: no-cache)"]
    API["REST APIs & SSE<br/>(/api/auth, /api/chat, /api/documents,<br/>/api/models, /api/analytics, etc.)"]
    IO["Socket.IO Server<br/>(JWT handshake + user:id rooms)"]
    HEALTH["Health & Readiness<br/>(/health, /ready)"]
  end
  RENDER --> STATIC & API & IO & HEALTH
  API --> ATLAS[("MongoDB Atlas<br/>14 Collections + GridFS (attachments)<br/>+ Optional Atlas $vectorSearch")]
  API --> LLMS["External AI Providers<br/>(Gemini, OpenAI, Groq, OpenRouter)"]
```

- **No separate frontend service:** Vite builds `dist/` during Render's Build Command, and Express serves it directly.
- **No Docker required on Render:** Uses Render's native Node.js runtime (Node 22 via `.nvmrc` and `engines.node >= 20.0.0`). Existing `Dockerfile` and `docker-compose.yml` remain intact for local container testing.
- **Ephemeral filesystem safe:** All uploads, documents, and generated images are stored in **MongoDB GridFS (`attachments` bucket)** and Mongoose collections — no Render Persistent Disk is required.

---

## 2. MongoDB Atlas Setup

1. **Create a Cluster:** In [MongoDB Atlas](https://www.mongodb.com/atlas), create a cluster (M0 Free Tier works for initial testing; M10+ recommended for production workloads and dedicated resources) in a region close to your Render region (e.g. `us-east-1` / Virginia).
2. **Create a Restricted Database User:**
   - Go to **Database Access → Add New Database User** (Password authentication).
   - Assign **Built-in Role → `readWrite`** scoped to the `chatbot` database only (avoid Atlas Admin / cluster-wide privileges).
   - Store the generated password securely (never commit it).
3. **Configure Network Access:**
   - Go to **Network Access → Add IP Address**.
   - On Render paid tiers with static outbound IPs, add Render's static outbound IP addresses from your Render service's **Connect → Outbound** panel.
   - On Render Free/Starter tiers without static outbound IPs, allow `0.0.0.0/0` temporarily and rely on strong database user credentials + TLS (`mongodb+srv://`).
4. **Obtain the Connection String:**
   - Click **Connect → Drivers → Node.js** and copy the SRV URI:
     `mongodb+srv://<username>:<password>@<cluster>.mongodb.net/chatbot?retryWrites=true&w=majority`
   - Ensure the database name `/chatbot` is present before `?`.
5. **Optional — Atlas Vector Search Index:** To enable Atlas `$vectorSearch` for document RAG, create a Search Index named `document_chunks_vector_index` on the `documentchunks` collection using `server/config/atlas-vector-index.documentChunks.json`. (If omitted, `VECTOR_SEARCH_STRATEGY=auto` safely falls back to bounded local cosine similarity.)

---

## 3. Render Account & Service Setup

### Option A: Blueprint Deploy (`render.yaml` — Recommended)
1. Push your repository (including root [`render.yaml`](../render.yaml)) to GitHub.
2. In the [Render Dashboard](https://dashboard.render.com), click **New + → Blueprint**.
3. Connect your GitHub repository (`CHATBOT2`), review the single `chatbot2` Web Service, and click **Apply**.
4. Enter the prompted secret values (`MONGODB_URI`, at least one AI provider key, `ADMIN_EMAILS`, etc.).

### Option B: Manual Web Service Setup
1. Click **New + → Web Service** and connect your GitHub repository.
2. Configure the exact settings:
   - **Name:** `chatbot2`
   - **Runtime:** `Node` (Render detects Node `22` from `.nvmrc`)
   - **Region:** Closest to your MongoDB Atlas cluster
   - **Branch:** `main`
   - **Root Directory:** *(leave blank)*
   - **Build Command:** `npm ci && npm run build`
   - **Start Command:** `npm run server`
   - **Health Check Path:** `/health`

---

## 4. Environment Variable Configuration

In **Render Dashboard → Service → Environment**, add the variables documented in [`docs/RENDER_ENVIRONMENT_CONFIGURATION.md`](./RENDER_ENVIRONMENT_CONFIGURATION.md):

- **Required:** `NODE_ENV=production`, `MONGODB_URI`, `JWT_SECRET` (32+ random chars), `MONGO_STARTUP_POLICY=fail-fast`, `JSON_READ_FALLBACK=false`
- **Origin & Admin:** `FRONTEND_URL=https://<your-service>.onrender.com`, `CORS_ORIGINS=https://<your-service>.onrender.com`, `ADMIN_EMAILS=<your-admin-email>`
- **AI Providers (at least one):** `GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`
- **Observability:** `LOG_LEVEL=info`, `SHUTDOWN_TIMEOUT_MS=10000`, optional `METRICS_AUTH_TOKEN`, `SENTRY_DSN`

> Do **not** set `PORT` manually (Render injects it) and do **not** set `VITE_API_BASE_URL` or `VITE_SOCKET_URL`.

---

## 5. Health Check Configuration

- Configure Render's **Health Check Path** to **`/health`** (`GET /health` returns HTTP `200` with `{ status: "ok", uptime, realtime }` without hitting MongoDB or AI APIs — lightweight and prevents restart loops during brief Atlas failovers).
- Use **`/ready`** (`GET /ready`) after deployment to verify MongoDB Atlas connectivity (`200 { status: "ready", checks: { database: "available" } }`, or `503` if DB is unreachable or shutting down).

---

## 6. First Deployment & Verification Checklist

After Render marks the service **Live**, verify against your public URL (`https://<your-service>.onrender.com`):

1. **Liveness & Readiness:**
   ```bash
   curl -fsS https://<your-service>.onrender.com/health
   curl -fsS https://<your-service>.onrender.com/ready
   ```
2. **Frontend SPA & Nested Route Refresh:** Open `https://<your-service>.onrender.com/` and refresh a nested path (e.g. `/chat/demo`) — Express serves `dist/index.html` (`200`) with `Cache-Control: no-cache`, while `/assets/*.js` returns `Cache-Control: public, max-age=31536000, immutable`.
3. **API Isolation:** Confirm `GET /api/nonexistent` returns `404` JSON (never `index.html`).
4. **Auth & Chat:** Sign up, log in, send a streaming chat message, and verify persistence after page reload.
5. **Socket.IO:** Confirm the green `1 Online` badge connects over `wss://` in browser DevTools Network → WS tab.
6. **Document RAG:** Upload a small `.md`/`.txt`/`.pdf` file in **Docs**, verify status reaches `COMPLETED` (stored in Atlas GridFS), and ask a grounded question with `[1]` citations.

---

## 7. Troubleshooting Common Render Failures

| Symptom | Likely Cause | Fix |
|---|---|---|
| Startup crash: `JWT_SECRET must be at least 32 characters` | Missing or short `JWT_SECRET` | Generate a 64-hex-char secret in Render Environment |
| Startup crash: `MongoDB connection failed under fail-fast policy` | Wrong `MONGODB_URI`, password encoding, or Atlas IP not allowed | URL-encode special chars in password; verify Atlas Network Access |
| `503 Frontend build is unavailable` | Build command skipped `npm run build` | Ensure Build Command is `npm ci && npm run build` |
| CORS / Socket.IO blocked in browser | `CORS_ORIGINS` still set to `localhost` or mismatched domain | Set `FRONTEND_URL` & `CORS_ORIGINS` to exact `https://<your-service>.onrender.com` (no trailing slash) |
| Build fails with `npm ci` lockfile error | `package.json` and `package-lock.json` out of sync | Run `npm install --package-lock-only` locally and commit `package-lock.json` |

---

## 8. Redeployment, Logs, Monitoring & Cost Considerations

- **Redeployment:** Pushing to `main` triggers automatic zero-downtime Render deploys (`autoDeploy: true` in `render.yaml`). Render sends `SIGTERM` to old instances, triggering `server/utils/shutdownManager.js` (drains HTTP, closes Socket.IO, disconnects MongoDB within `10s`).
- **Logs & Monitoring:** Structured Pino JSON logs stream to **Render Dashboard → Logs** with automatic secret redaction and `X-Request-Id` tracing. Optional Sentry reporting activates when `SENTRY_DSN` is configured, and `/api/metrics` exposes Prometheus metrics behind `METRICS_AUTH_TOKEN` or admin JWT.
- **Render Plan & Cost Considerations:**
  - **Free Plan (`$0/mo`):** Spins down after 15 minutes of inactivity (30–60s cold start on first request) and has 512 MB RAM — suitable for portfolio/demo use.
  - **Starter Plan (`~$7/mo`) or Standard (`~$25/mo`):** Always-on (no spin-down), better for WebSockets/Socket.IO and PDF/DOCX RAG workloads (Phase 8.5 benchmarks measured `186–336 MB` RSS under load).
  - **Single-Instance Note:** Rate limits and Socket.IO presence use in-process memory; keep instance count at `1` unless a shared store is introduced later.
