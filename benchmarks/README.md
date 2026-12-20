# CHATBOT2 Performance Benchmarks (Phase 7.6)

Reproducible, isolated local HTTP and MongoDB `explain()` benchmarks using **autocannon** and **`mongodb-memory-server`**.

> **Safety Rule:** Never point load tests at production servers, production databases, or live paid AI provider APIs. `benchmarks/run-benchmarks.js` starts an isolated in-memory MongoDB instance and an ephemeral local Express server on `127.0.0.1:0` and cleans up all data automatically on exit.

## Running Benchmarks

```bash
# Default smoke profile (3s per scenario, 10 concurrent connections)
node benchmarks/run-benchmarks.js --label=baseline

# Moderate load profile (5s per scenario, 20 concurrent connections)
node benchmarks/run-benchmarks.js --label=moderate --duration=5 --connections=20
```

## Scenarios Covered

1. `GET /health` — Lightweight liveness check
2. `GET /ready` — MongoDB readiness check
3. `GET /api/chat/conversations` — Authenticated conversation listing with pagination
4. `GET /api/chat/conversations/:id` — Authenticated conversation + 120 messages retrieval
5. `GET /api/documents?status=completed&page=1&limit=20` — Filtered paginated document listing
6. `GET /api/chat/memory?page=1&limit=20` — Paginated memory listing

## Outputs

Results (including MongoDB `explain('executionStats')` plans, `autocannon` RPS and p50/p90/p95/p99 latencies, error counts, and Node.js RSS/heap memory usage) are written to `benchmarks/results/<label>.json`.
