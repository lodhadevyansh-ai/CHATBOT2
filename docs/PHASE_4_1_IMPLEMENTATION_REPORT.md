# Phase 4.1 Implementation Report — Centralized Tool Registry & Real Tool Integrations

**Phase:** 4.1 — Tool Registry & Real Tool Integrations (`UPGRADE_ROADMAP.md`)  
**Fixes:** F-01 (foundation), F-02 (foundation), SEC-23/27  
**Scope:** Provider-independent centralized tool registry with Ajv JSON Schema argument validation, per-tool `AbortController` timeouts, user permission scope enforcement, and 7 real tools (safe calculator, weather, Wikipedia, read-only GitHub, live currency conversion, web search, and Phase 3 document retrieval). Mock-tool cleanup (Phase 4.2), model-driven function-calling loop & `executeToolIfMatched` removal (Phase 4.3), and agent limits/UI trace (Phase 4.4) are intentionally deferred.

---

## 1. Initial Audit Findings

- `server/services/toolsService.js` previously used unsafe `Function(...)` for math evaluation (`calculateMath`), hardcoded exchange rates for currency (`convertCurrency`), and fabricated fallback data for weather, Wikipedia, and GitHub when external requests failed. `executeToolIfMatched` is preserved untouched per Phase 4.1 scope (removal is Phase 4.3).
- `server/ai/searchService.js` (Phase 2.7) already implemented parallel multi-source web/news search with `fetchWithTimeout` and URL validation — reused directly by `server/tools/webSearch.js`.
- `server/rag/chatRetrievalService.js` + `server/rag/citations.js` (Phases 3.5–3.9) already implemented owner-scoped hybrid document retrieval and citation mapping — reused directly by `server/tools/retrieve.js`.
- `ajv` v6.15.0 was already present in `node_modules/` and has been declared explicitly in `package.json`.

---

## 2. Architecture & Files Created / Modified

### Created (`server/tools/`)
- [server/tools/permissions.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/permissions.js) — `TOOL_SCOPES`, `resolveContextScopes()`, and `checkToolPermission()` enforcing public read-only scopes for guests/users and authenticated-only `documents:read` for private user documents.
- [server/tools/validateToolArgs.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/validateToolArgs.js) — Ajv-backed JSON Schema compiler/validator (`compileToolSchema`, `validateToolArgs`) enforcing `additionalProperties: false`, 16 KB payload cap, max nesting depth (6), prototype-pollution key rejection, and safe structured error messages.
- [server/tools/executeTool.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/executeTool.js) — Reusable execution wrapper enforcing: tool lookup → permission check → JSON Schema validation → `AbortController` timeout (linked to caller `signal`) → normalized `{ success, toolName, durationMs, data | error }` envelope with secret redaction (`sanitizeToolErrorMessage`).
- [server/tools/registry.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/registry.js) — `createToolRegistry` & default `toolRegistry` with eager schema compilation, unique-name enforcement, context-filtered tool listing, and provider schema helpers (`getToolDefinitions`, `toOpenAITools`, `toGeminiToolDeclarations`).
- [server/tools/calculator.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/calculator.js) — Safe tokenizer + recursive-descent math parser (zero `eval` / `new Function`), enforcing length (`256`), token (`128`), nesting (`16`), and exponent (`1000`) bounds, division-by-zero errors, and safe math functions/constants.
- [server/tools/weather.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/weather.js) — Live weather via OpenWeatherMap (when `WEATHER_API_KEY` is set) or official free Open-Meteo Geocoding + Forecast APIs; explicit errors on 404/429/malformed responses; never fabricates data.
- [server/tools/wikipedia.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/wikipedia.js) — Official Wikipedia MediaWiki Search + REST v1 Page Summary API with disambiguation awareness, extract truncation (`1500` chars), and official URLs.
- [server/tools/github.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/github.js) — Strictly read-only official GitHub REST API v3 (`search_repos`, `get_repo`, `list_issues` excluding PRs, `get_issue`) with optional `GITHUB_TOKEN`, strict owner/repo regex validation, and rate-limit/404 handling.
- [server/tools/currency.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/currency.js) — Live exchange-rate conversion via ExchangeRate-API v6 (`CURRENCY_API_KEY`) or official free `open.er-api.com/v6/latest/{from}`; ISO-4217 validation; never hardcodes rates.
- [server/tools/webSearch.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/webSearch.js) — Wraps existing `server/ai/searchService.js` with bounded result/snippet limits and normalized metadata.
- [server/tools/retrieve.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/tools/retrieve.js) — Connects to Phase 3 `retrieveChatDocumentContext` + `buildCitationRegistry`, strictly using `context.userId` & `context.conversationId`, preserving citation references and `untrusted: true`, never exposing embeddings.
- [tests/phase41ToolRegistry.test.js](file:///c:/Users/lodha/Downloads/CHATBOT2/tests/phase41ToolRegistry.test.js) — 10 comprehensive tests covering the registry, Ajv validation, permissions, timeouts, secret redaction, all 7 tools with mocked HTTP, and MongoDB document retrieval isolation/citations.

### Modified
- [package.json](file:///c:/Users/lodha/Downloads/CHATBOT2/package.json) — Declared `"ajv": "^6.15.0"` explicitly in `dependencies`.
- [server/config/index.js](file:///c:/Users/lodha/Downloads/CHATBOT2/server/config/index.js) & [.env.example](file:///c:/Users/lodha/Downloads/CHATBOT2/.env.example) — Added optional `config.tools` credentials (`GITHUB_TOKEN`, `WEATHER_API_KEY`, `CURRENCY_API_KEY`, `SEARCH_API_KEY`).
- [UPGRADE_ROADMAP.md](file:///c:/Users/lodha/Downloads/CHATBOT2/UPGRADE_ROADMAP.md) — Marked task `4.1 ✅`.

---

## 3. Registered Tools & Required Environment Variables

| Tool Name | Permission Scope | Timeout | Auth Required | Optional Env Var |
|---|---|---|---|---|
| `calculate` | `calculator:execute` | 2000 ms | No | None |
| `get_weather` | `weather:read` | 8000 ms | No | `WEATHER_API_KEY` (uses free Open-Meteo when unset) |
| `search_wikipedia` | `wikipedia:read` | 8000 ms | No | None |
| `github_read` | `github:read` | 8000 ms | No | `GITHUB_TOKEN` (public read works without it; token raises rate limits) |
| `convert_currency` | `currency:read` | 8000 ms | No | `CURRENCY_API_KEY` (uses free `open.er-api.com` when unset) |
| `web_search` | `web_search:read` | 10000 ms | No | `SEARCH_API_KEY` (uses `searchService.js` when unset) |
| `retrieve_documents` | `documents:read` | 10000 ms | **Yes** | Existing embedding provider keys |

---

## 4. Verification Results

- **Automated Test Suite (`npm test`):** **253 passed, 0 failed, 0 cancelled, 0 skipped** across 99 suites (including all 10 new Phase 4.1 tests and all Phase 1–3 regression tests).
- **ESLint (`npm run lint`):** 0 errors, 0 warnings.
- **Production Build (`npm run build`):** PASS (96 modules transformed).
- **Whitespace Check (`git diff --check`):** PASS (0 issues).

---

## 5. Known Limitations & Deferred Work

- `executeToolIfMatched` in `server/services/toolsService.js` and legacy mock tools remain intact until Phases 4.2 and 4.3 per roadmap sequencing.
- Model-driven function calling (`toOpenAITools` / `toGeminiToolDeclarations` loop) is intentionally deferred to Phase 4.3.
- Agent step/cost/wall-clock budgets and UI audit traces are deferred to Phase 4.4.
