# LLM Providers, Live Model Discovery, Weather & Web Search Guide

This guide documents how CHATBOT2 discovers and validates LLM models across **Google Gemini**, **OpenAI**, **Groq**, and **OpenRouter**, handles HTTP 429 rate limits, and grounds live weather and current-news responses.

---

## 1. Required Environment Variables

Configure provider keys in your local, git-ignored `.env` file (never commit `.env`, never use `VITE_` prefixes, and never expose keys in frontend code or logs). See `.env.example` for empty placeholders:

```dotenv
GEMINI_API_KEY=
OPENAI_API_KEY=
GROQ_API_KEY=
OPENROUTER_API_KEY=
```

Each provider is independently optional — if one key is missing or invalid, the other configured providers continue working normally.

---

## 2. How Model Discovery & Validation Work

Implemented in `server/ai/modelDiscovery.js` and exposed via `GET /api/models`:

1. **Official Model Listing:** On startup and on cache expiration (default TTL: 15 minutes), the backend calls each configured provider's official models endpoint:
   - **Gemini:** `GET https://generativelanguage.googleapis.com/v1beta/models` (`x-goog-api-key` header), filtering to `generateContent`-capable text models and excluding embedding/imagen/veo/audio/deprecated models.
   - **OpenAI:** `GET https://api.openai.com/v1/models`, filtering to chat-completion-compatible models.
   - **Groq:** `GET https://api.groq.com/openai/v1/models`, filtering out `active === false` and non-chat (whisper/guard/tts/embed) models.
   - **OpenRouter:** `GET https://openrouter.ai/api/v1/models`, filtering to text-in/text-out models and preserving pricing & capability metadata.
2. **Real Minimal Generation Probe:** Candidate models are tested sequentially per provider with a minimal generation request (`"Reply with OK."`) against the actual provider adapter.
3. **Validated-Only Catalogue:** Only models that pass generation validation are marked `available` and selectable in the frontend model picker. Untested or failing models are excluded.
4. **Availability States:** `available`, `unavailable`, `validation_failed`, `provider_not_configured`, `temporarily_unavailable`.

---

## 3. Refreshing Model Availability & Admin Diagnostics

Authorized administrators (`requireAuth` + `requireAdmin`) can inspect sanitized provider health and force a refresh:

- `GET /api/models/diagnostics` — Returns per-provider `configured`, `reachable`, `discoverySucceeded`, `validatedModelCount`, `totalDiscoveredCount`, `lastValidatedAt`, `lastErrorCategory`, `rateLimitIncidents`, `latencyMs`, and circuit-breaker state. Never exposes API keys or Authorization headers.
- `POST /api/models/refresh` — Forces immediate live model discovery and validation across all configured providers.

---

## 4. HTTP 429 & Provider Reliability

Handled in `server/ai/modelRouter.js` and provider adapters:

- Detects HTTP `429` rate limits and parses `Retry-After` headers when present.
- Applies bounded exponential backoff with jitter (`computeBackoffMs`).
- Never retries permanent `401`/`403` authentication or `400`/`404` invalid-model errors.
- Respects caller cancellation (`AbortSignal`) and never retries after partial streaming chunks have been emitted.
- Tracks per-provider circuit breaker state (`CLOSED` → `OPEN` → `HALF_OPEN`) and records sanitized failure metrics for admin diagnostics.
- Never silently switches away from an explicitly selected model.

---

## 5. Live Weather Retrieval

Implemented in `server/tools/weather.js` and grounded in `server/services/aiService.js` (Path W):

- Uses **Open-Meteo** Geocoding + Forecast APIs by default (free, no key required) or OpenWeatherMap if `WEATHER_API_KEY` is configured.
- Detects weather and multi-city comparison queries (`detectWeatherQuery`, `extractWeatherLocations`), resolves locations, detects ambiguous city names (`ambiguous: true` + `candidates`), and fetches both **current conditions** (temperature, apparent temperature, condition, humidity, wind speed, precipitation, local time/timezone) and **7-day daily forecast**.
- Injects verified live weather data into the selected LLM's context before generation so all four providers answer accurately without fabricating values.

---

## 6. Current World News & Web Search

Implemented in `server/ai/searchService.js`, `server/ai/searchProvider.js`, and `server/services/aiService.js` (Path B):

- Detects current-information and breaking-news queries via `isCurrentInfoQuery` while excluding ordinary static/conceptual questions.
- Retrieves fresh results from configured official search APIs (`SEARCH_PROVIDER=brave|tavily`) or parallel multi-source fallback (Google News RSS, DuckDuckGo, Wikipedia) with per-source timeouts and URL validation/deduplication.
- Supplies retrieved evidence with source titles, clickable URLs, and publication dates to the selected LLM, instructing it never to invent citations.

---

## 7. Running Automated & Live Verification Tests

### Mocked Automated Tests (CI-Safe, Zero API Credits)
```bash
node --test tests/providerDiscoveryAndLiveFeatures.test.js
npm test
```

### Opt-In Live Provider Verification (Uses Local `.env`)
```bash
node server/scripts/verify-live-providers.js
```

---

## 8. Common API Errors & Troubleshooting

| Error Category | Cause | Resolution |
|---|---|---|
| `provider_not_configured` | Missing key in `.env` | Add the provider's API key to local `.env` and restart or call `POST /api/models/refresh`. |
| `auth_error` (`401`/`403`) | Invalid, expired, or wrong-format API key (e.g., Vertex/OAuth token instead of Google AI Studio key) | Generate a valid API key from the provider's console and update `.env`. |
| `rate_limit` (`429`) | Provider quota or RPM limit exhausted | Backoff/retry handles transient bursts; check provider billing/quota if persistent. |
| `validation_failed` | Account lacks access to listed models or billing is inactive | Verify account credits/billing and inspect `GET /api/models/diagnostics`. |
