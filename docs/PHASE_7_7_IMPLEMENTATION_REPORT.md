# Phase 7.7 Implementation Report — Monitoring & Error Reporting

**Date:** 2026-12-20  
**Roadmap Item:** Phase 7.7 — Monitoring: basic metrics endpoint (request count/latency/provider errors), optional Sentry-style error reporting (Priority: P2)

---

## 1. Architecture Summary

- **Prometheus-Compatible Metrics (`server/utils/metrics.js`):** Zero-dependency, bounded-cardinality registry emitting `text/plain; version=0.0.4; charset=utf-8` metrics:
  - **HTTP:** `chatbot_http_requests_total`, `chatbot_http_request_errors_total`, `chatbot_http_active_requests`, `chatbot_http_request_duration_seconds` (histogram).
  - **AI:** `chatbot_ai_requests_total`, `chatbot_ai_retries_total`, `chatbot_ai_timeouts_total`, `chatbot_ai_fallbacks_total`, `chatbot_ai_tokens_total` (only when real usage is reported), `chatbot_ai_request_duration_seconds`.
  - **Database & Runtime:** `chatbot_db_connected`, `chatbot_db_errors_total`, `chatbot_process_uptime_seconds`, `chatbot_process_memory_rss_bytes`, `chatbot_process_heap_used_bytes`, `chatbot_process_heap_total_bytes`.
- **Cardinality & Privacy Protection:** `normalizeMetricRoute()` maps dynamic ObjectIds (`/:id`), UUIDs (`/:uuid`), numeric IDs (`/:num`), strips query parameters, and maps unknown paths to `/unmatched`. User IDs, conversation IDs, prompts, and API keys are never used as metric labels.
- **Access Control (`server/routes/metrics.js`):** `GET /metrics` and `GET /api/metrics` strictly require either an authenticated **admin JWT** (`requireAuth` + `requireAdmin`) or a constant-time verified optional `METRICS_AUTH_TOKEN` scraper Bearer token.
- **Optional Privacy-Scrubbed Error Reporting:**
  - Backend: `server/utils/errorReporter.js` (enabled only when `ERROR_REPORTING_DSN` / `SENTRY_DSN` is set; scrubs secrets via `serializeError` + `redactSensitiveText`; non-blocking timeout; wired into `server/middleware/errorHandler.js`).
  - Frontend: `src/utils/errorReporting.js` (enabled only when `VITE_ERROR_REPORTING_ENDPOINT` is set; scrubs tokens/keys; wired into `src/components/ui/ErrorBoundary.jsx`).

## 2. Verification

- Executed `npx vitest run tests/vitest/monitoring` — verified route normalization, Prometheus exposition, HTTP/AI/DB metrics, admin/token access control, disabled-by-default behavior, secret scrubbing, and non-crashing delivery failure handling.
