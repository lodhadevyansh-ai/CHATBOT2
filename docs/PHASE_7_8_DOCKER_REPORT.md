# Phase 7.8 Implementation Report — Docker & Containerization

**Date:** 2026-12-20  
**Roadmap Item:** Phase 7.8 — Docker (multi-stage build, non-root user), `docker-compose` with MongoDB, env validation at boot (`DEP-04`, Priority: P1)

---

## 1. Docker Architecture

- **Unified Runtime:** Express (`server/server.js`) serves both the REST/SSE/Socket.IO API and the pre-built Vite static bundle (`dist/`) on port `5000`. All file uploads and documents are persisted in **MongoDB GridFS**, requiring only a single persistent `mongo_data` volume.
- **Multi-Stage `Dockerfile` (`node:22-alpine`):**
  1. `builder` stage: installs all dependencies via `npm ci` (lockfile-strict) and builds `dist/` via `npm run build`.
  2. `prod-deps` stage: installs production-only dependencies via `npm ci --omit=dev`.
  3. `runtime` stage: copies only `package.json`, `node_modules`, `dist/`, and `server/`, runs as non-root `USER node`, exposes `5000`, defines `HEALTHCHECK` against `/health`, and launches with exec-form `CMD ["node", "server/server.js"]` so PID 1 receives `SIGTERM`/`SIGINT` directly for Phase 7.5 graceful shutdown.
- **`.dockerignore`:** Excludes `node_modules`, `.git`, `.env*` (never baked into image layers), `dist`, `coverage`, test artifacts, local `server/data/*.json`, and logs.
- **`docker-compose.yml`:**
  - `mongo` (`mongo:8`): isolated on internal bridge network `chatbot_internal` (not bound to host public ports), authenticated via `MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD`, persisted via named volume `mongo_data`, with `mongosh` ping healthcheck.
  - `app`: waits for `mongo` (`condition: service_healthy`), passes `MONGO_STARTUP_POLICY=fail-fast` and `JSON_READ_FALLBACK=false`, configures `stop_grace_period: 15s` (matching `SHUTDOWN_TIMEOUT_MS=10000`), and checks `/ready` for traffic readiness.
- **`.nvmrc`:** Pinned to Node `22` LTS.

## 2. Validation Results

| Check | Status | Notes |
|---|---|---|
| `docker compose config --quiet` (with required env placeholders) | **PASS** | Valid Compose v2 schema; rejects missing `MONGO_INITDB_ROOT_PASSWORD` / `JWT_SECRET` as designed |
| `docker build` / `docker compose up` | **BLOCKED** | Docker CLI is installed, but Docker Desktop Linux Engine daemon is not running on this host (`npipe:////./pipe/dockerDesktopLinuxEngine` unavailable) |

### Commands to Run When Docker Desktop Is Active
```bash
docker build -t chatbot2:prod .
docker compose up -d --build
curl -fsS http://127.0.0.1:5000/health
curl -fsS http://127.0.0.1:5000/ready
docker compose down
```
