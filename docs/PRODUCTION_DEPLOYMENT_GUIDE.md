# CHATBOT2 Production Deployment Guide

This guide covers deploying **CHATBOT2** (React + Vite frontend served by Node.js + Express + Socket.IO + MongoDB) using the repository's multi-stage `Dockerfile` and `docker-compose.yml`.

> [!CAUTION]
> **MANDATORY PRE-PRODUCTION SECURITY BLOCKERS (DO NOT DEPLOY PUBLICLY UNTIL RESOLVED):**
> 1. **Phase 1E.4 Git History Secret Purge:** Historical commits in the repository may still contain rotated credentials until a deliberate, approved `git filter-repo` purge + force-push is executed. Ensure every previously exposed API key and secret has been revoked and rotated.
> 2. **MongoDB Access Control:** Local development MongoDB previously ran without authentication. Production deployments **MUST** enforce authentication (`MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD` in Docker Compose or MongoDB Atlas RBAC + IP allow-list).
> 3. **Production Dependency Audit (`npm audit --omit=dev`):** 15 transitive advisories (including 3 critical, 6 high) were reported in Phase 7.9. Run a controlled `npm audit fix` and full regression suite before public launch.
> 4. **Legacy Account Password Resets:** Verify any migrated legacy accounts from Phase 1E have completed password rotation if legacy credentials were ever exposed.

---

## 1. Production Architecture

- **Single Container App (`app`):** `Dockerfile` builds the Vite frontend (`dist/`) in Stage 1, installs production-only dependencies in Stage 2, and runs `node server/server.js` as non-root `USER node` in Stage 3. Express serves both `dist/` and `/api/*`, `/health`, `/ready`, `/metrics`, and Socket.IO on port `5000`.
- **Database & Storage (`mongo`):** MongoDB 8 stores all users, conversations, messages, documents, vector chunks, memories, analytics events, and GridFS attachments (`mongo_data` named volume). No local disk upload volume is needed.
- **Reverse Proxy / TLS:** Place Caddy, Nginx, or a managed host TLS terminator (Render, Railway, Fly.io) in front of port `5000` to enforce HTTPS, WebSocket upgrades (`Upgrade` / `Connection`), and SSE buffering disabled (`X-Accel-Buffering: no`).

---

## 2. Prerequisites

- Linux/macOS/Windows host with **Docker Engine 24+** and **Docker Compose v2**, OR a managed container host (Render / Railway / Fly.io) + **MongoDB Atlas**.
- **Node.js 22 LTS** (`.nvmrc`, `"engines": { "node": ">=20.0.0" }`) if running outside Docker.

---

## 3. Environment Configuration

Copy `.env.example` to `.env` (never commit `.env` to Git):

```bash
cp .env.example .env
```

### Mandatory Production Variables

| Variable | Requirement | Example Placeholder |
|---|---|---|
| `NODE_ENV` | Required | `production` |
| `PORT` | Required (1–65535) | `5000` |
| `JWT_SECRET` | Required (>= 32 random chars) | `openssl rand -hex 32` |
| `MONGO_INITDB_ROOT_USERNAME` | Required (Compose) | `chatbot_admin` |
| `MONGO_INITDB_ROOT_PASSWORD` | Required (Compose) | `openssl rand -base64 24` |
| `MONGODB_URI` | Required (Standalone / Atlas) | `mongodb+srv://<user>:<pass>@<cluster>/<db>?retryWrites=true&w=majority` |
| `MONGO_STARTUP_POLICY` | Required | `fail-fast` |
| `JSON_READ_FALLBACK` | Required | `false` |
| `FRONTEND_URL` | Required | `https://chat.example.com` |
| `CORS_ORIGINS` | Required | `https://chat.example.com` |

### Optional Provider & Operational Variables

- **AI Providers (at least one recommended):** `GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`
- **Admin & Monitoring:** `ADMIN_EMAILS`, `LOG_LEVEL` (`info`), `SHUTDOWN_TIMEOUT_MS` (`10000`), `METRICS_AUTH_TOKEN`, `ERROR_REPORTING_DSN`, `VITE_ERROR_REPORTING_ENDPOINT`

---

## 4. Step-by-Step Docker Deployment

```bash
# 1. Clone and inspect repository
git clone https://github.com/lodhadevyansh-ai/CHATBOT2.git
cd CHATBOT2

# 2. Configure .env with strong generated secrets (never commit .env)
cp .env.example .env

# 3. Validate Compose configuration before starting
docker compose config --quiet

# 4. Build and start MongoDB + App
docker compose up -d --build

# 5. Verify liveness and readiness
curl -fsS http://127.0.0.1:5000/health
curl -fsS http://127.0.0.1:5000/ready

# 6. Inspect structured JSON logs (secrets & prompts are redacted)
docker compose logs -f app
```

### Graceful Restart & Shutdown

```bash
# Graceful SIGTERM shutdown (drains Socket.IO, HTTP, AI executions, MongoDB within SHUTDOWN_TIMEOUT_MS)
docker compose down
```

> [!WARNING]
> Never run `docker compose down -v` in production — the `-v` flag permanently deletes the `mongo_data` volume and all user data!

---

## 5. Production Security Checklist

- [ ] Strong 32+ character `JWT_SECRET` generated with a CSPRNG.
- [ ] `CORS_ORIGINS` and `FRONTEND_URL` restricted to exact HTTPS production origins.
- [ ] HTTPS enforced via reverse proxy with WebSocket & SSE support.
- [ ] MongoDB authentication enabled and port `27017` NOT exposed publicly.
- [ ] `ADMIN_EMAILS` restricted to verified administrator addresses.
- [ ] `/metrics` protected by admin JWT or strong `METRICS_AUTH_TOKEN` (and restricted at reverse proxy).
- [ ] Container runs as non-root `USER node` (verified in `Dockerfile`).
- [ ] `LOG_LEVEL=info` (no raw prompts, tokens, passwords, or API keys in logs).
- [ ] Phase 1E.4 Git history secret purge & `npm audit fix` completed.

---

## 6. Backup & Recovery (MongoDB + GridFS)

> **Note:** Automated backups are **not** pre-configured in this repository. Configure scheduled `mongodump` or MongoDB Atlas continuous backups before production launch.

```bash
# Backup (includes all collections + GridFS fs.files / fs.chunks)
docker compose exec -T mongo mongodump \
  --username="${MONGO_INITDB_ROOT_USERNAME}" \
  --password="${MONGO_INITDB_ROOT_PASSWORD}" \
  --authenticationDatabase=admin \
  --db="${MONGO_DB_NAME:-chatbot}" \
  --archive > backup-$(date +%Y%m%d).archive

# Restore (WARNING: --drop replaces existing collections)
docker compose exec -T mongo mongorestore \
  --username="${MONGO_INITDB_ROOT_USERNAME}" \
  --password="${MONGO_INITDB_ROOT_PASSWORD}" \
  --authenticationDatabase=admin \
  --archive --drop < backup-YYYYMMDD.archive
```

---

## 7. Monitoring & Troubleshooting

| Check | Endpoint / Command | Expected Result |
|---|---|---|
| Liveness | `GET /health` | `200 OK`, `status: "ok"` (independent of MongoDB/AI) |
| Readiness | `GET /ready` | `200 OK`, `status: "ready"` when MongoDB connected; `503` otherwise |
| Prometheus Metrics | `GET /metrics` (Admin JWT or `METRICS_AUTH_TOKEN`) | `200 OK`, `text/plain; version=0.0.4` |
| Request Tracing | `X-Request-ID` response header | Matches `requestId` in Pino JSON logs |

- **Startup exits immediately (`startup_validation_failed`):** Check `JWT_SECRET` (>= 32 chars in prod), `MONGODB_URI`, and `PORT`.
- **`/ready` returns 503:** Verify `mongo` container health (`docker compose ps`) and `MONGODB_URI` credentials.
- **CI/CD & Rollback:** GitHub Actions (`.github/workflows/ci.yml`) validates lint, coverage, Playwright E2E, production build, and Docker build on every push/PR to `main`. Tag releases (`vX.Y.Z`) trigger `.github/workflows/deploy.yml`; roll back by redeploying the previous verified Git tag/image digest.
