import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  createModelDiscoveryRegistry,
  listProviderModelsRaw,
  MODEL_AVAILABILITY
} from '../server/ai/modelDiscovery.js';
import { createModelRouter, computeBackoffMs } from '../server/ai/modelRouter.js';
import { createModelsRouter } from '../server/routes/models.js';
import {
  weatherTool,
  detectWeatherQuery,
  extractWeatherLocations
} from '../server/tools/weather.js';
import { isCurrentInfoQuery } from '../server/services/aiService.js';

function createMockFetchMap(routes) {
  return async (url) => {
    for (const [pattern, handler] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        return handler(url);
      }
    }
    return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 });
  };
}

test('Part 12A/B — model discovery validates all 4 providers, filters unsupported/inactive models, and excludes failed probes', async () => {
  const mockFetch = createMockFetchMap({
    'generativelanguage.googleapis.com': () =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000000 },
            { name: 'models/gemini-broken-preview', displayName: 'Gemini Broken', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] }
          ]
        }),
        { status: 200 }
      ),
    'api.openai.com/v1/models': () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-4o-mini' },
            { id: 'text-embedding-3-small' },
            { id: 'whisper-1' },
            { id: 'gpt-4o-broken' }
          ]
        }),
        { status: 200 }
      ),
    'api.groq.com/openai/v1/models': () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'llama-3.3-70b-versatile', active: true, context_window: 131072 },
            { id: 'inactive-model', active: false },
            { id: 'whisper-large-v3', active: true }
          ]
        }),
        { status: 200 }
      ),
    'openrouter.ai/api/v1/models': () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'meta-llama/llama-3.3-70b-instruct:free',
              name: 'Llama 3.3 70B (Free)',
              context_length: 65536,
              architecture: { input_modalities: ['text'], output_modalities: ['text'] },
              pricing: { prompt: '0', completion: '0' },
              supported_parameters: ['tools']
            },
            {
              id: 'image-only/flux',
              architecture: { input_modalities: ['text'], output_modalities: ['image'] }
            }
          ]
        }),
        { status: 200 }
      )
  });

  const mockAdapter = (id) => ({
    id,
    capabilities: { vision: id === 'gemini' || id === 'openai', streaming: true, tools: true, searchGrounding: id === 'gemini' },
    isConfigured: () => true,
    async generate({ model }) {
      if (String(model).includes('broken')) {
        const err = new Error(`Model ${model} unavailable for key sk-secret-1234567890`);
        err.status = 404;
        throw err;
      }
      return { text: 'OK', provider: id, model, usage: { totalTokens: 5 } };
    }
  });

  const fakeRegistry = {
    get: (id) => mockAdapter(id)
  };

  const discovery = createModelDiscoveryRegistry({
    registry: fakeRegistry,
    getApiKeys: () => ({
      gemini: 'gem-key-secret-value',
      openai: 'sk-secret-1234567890',
      groq: 'gsk_secret_1234567890',
      openrouter: 'sk-or-v1-secret-1234567890'
    }),
    fetchImpl: mockFetch
  });

  const snapshot = await discovery.refreshAll({ force: true });
  const byId = Object.fromEntries(snapshot.providers.map((p) => [p.id, p]));

  assert.equal(byId.gemini.available, true);
  assert.deepEqual(byId.gemini.models.map((m) => m.id), ['gemini-2.5-flash']);

  assert.equal(byId.openai.available, true);
  assert.deepEqual(byId.openai.models.map((m) => m.id), ['gpt-4o-mini']);

  assert.equal(byId.groq.available, true);
  assert.deepEqual(byId.groq.models.map((m) => m.id), ['llama-3.3-70b-versatile']);

  assert.equal(byId.openrouter.available, true);
  assert.deepEqual(byId.openrouter.models.map((m) => m.id), ['meta-llama/llama-3.3-70b-instruct:free']);

  // Security: ensure NO API key ever appears in snapshot or admin diagnostics
  const serialized = JSON.stringify({ snapshot, diag: discovery.getAdminDiagnostics() });
  assert.ok(!serialized.includes('gem-key-secret'));
  assert.ok(!serialized.includes('sk-secret-1234567890'));
  assert.ok(!serialized.includes('gsk_secret'));
  assert.ok(!serialized.includes('sk-or-v1-secret'));
});

test('Part 12A/B — missing keys, invalid credentials (401), empty catalog, and timeouts do not crash discovery', async () => {
  const mockFetch = createMockFetchMap({
    'api.openai.com/v1/models': () => new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }),
    'api.groq.com/openai/v1/models': () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    'openrouter.ai/api/v1/models': () => new Promise((_, reject) => setTimeout(() => reject(new Error('network timeout')), 20))
  });

  const discovery = createModelDiscoveryRegistry({
    registry: { get: () => ({ capabilities: {}, generate: async () => ({ text: 'OK' }) }) },
    getApiKeys: () => ({
      gemini: '', // missing
      openai: 'bad-key',
      groq: 'empty-catalog-key',
      openrouter: 'timeout-key'
    }),
    fetchImpl: mockFetch
  });

  const snap = await discovery.refreshAll({ force: true });
  const byId = Object.fromEntries(snap.providers.map((p) => [p.id, p]));

  assert.equal(byId.gemini.status, MODEL_AVAILABILITY.PROVIDER_NOT_CONFIGURED);
  assert.equal(byId.gemini.available, false);
  assert.equal(byId.openai.status, MODEL_AVAILABILITY.VALIDATION_FAILED);
  assert.equal(byId.groq.available, false);
  assert.equal(byId.openrouter.available, false);
});

test('Part 12C — modelRouter resolves dynamically validated models and computes jittered exponential backoff with Retry-After', async () => {
  const calls = [];
  const fakeDiscovery = {
    hasRefreshed: () => true,
    getValidatedModelIds: (pid) => (pid === 'openrouter' ? ['google/gemma-3-27b-it:free'] : []),
    getSnapshot: () => ({
      providers: [
        {
          id: 'openrouter',
          available: true,
          models: [{ id: 'google/gemma-3-27b-it:free', label: 'Gemma 3 27B (Free)' }]
        }
      ]
    }),
    recordRuntimeFailure: () => {}
  };

  let attemptCount = 0;
  const fakeRegistry = {
    get: (id) =>
      id === 'openrouter'
        ? { id: 'openrouter', isConfigured: () => true, capabilities: { streaming: true, tools: true } }
        : null,
    async generate(providerId, req) {
      calls.push({ providerId, model: req.model });
      attemptCount += 1;
      if (attemptCount === 1) {
        const err = new Error('Rate limit exceeded');
        err.status = 429;
        err.code = 'RATE_LIMIT';
        err.retryAfterMs = 250;
        throw err;
      }
      return { text: 'Recovered after 429', provider: providerId, model: req.model, usage: { totalTokens: 12 } };
    }
  };

  const router = createModelRouter({
    registry: fakeRegistry,
    discoveryRegistry: fakeDiscovery,
    maxRetries: 1,
    sleep: async () => {}
  });

  const res = await router.routeAndGenerate({
    requestedModel: 'google/gemma-3-27b-it:free',
    messages: [{ role: 'user', content: 'Hello' }]
  });

  assert.equal(res.provider, 'openrouter');
  assert.equal(res.model, 'google/gemma-3-27b-it:free');
  assert.equal(res.text, 'Recovered after 429');
  assert.equal(calls.length, 2);

  // Jittered backoff stays bounded
  const d1 = computeBackoffMs(1, { baseBackoffMs: 100, maxBackoffMs: 1000, jitterRatio: 0.25, randomFn: () => 0.5 });
  assert.ok(d1 >= 200 && d1 <= 250);
  const dRetryAfter = computeBackoffMs(0, { baseBackoffMs: 100, maxBackoffMs: 1000, retryAfterMs: 600 });
  assert.equal(dRetryAfter, 600);
});

test('Part 12D — weather tool returns live current + forecast, handles ambiguous & invalid locations, and extracts multi-city queries', async () => {
  assert.equal(detectWeatherQuery('What is the weather in Pune?'), true);
  assert.equal(detectWeatherQuery('Will it rain in Delhi this weekend?'), true);
  assert.equal(detectWeatherQuery("Compare today's weather in Pune and Bengaluru."), true);
  assert.equal(detectWeatherQuery('Explain what a cyclone is'), false);

  assert.deepEqual(extractWeatherLocations('What is the weather in Pune?'), ['Pune']);
  assert.deepEqual(extractWeatherLocations('What is the weather in Mumbai tomorrow?'), ['Mumbai']);
  assert.deepEqual(extractWeatherLocations("Compare today's weather in Pune and Bengaluru."), ['Pune', 'Bengaluru']);
  assert.deepEqual(extractWeatherLocations('What is the temperature in London right now?'), ['London']);

  // Valid location with forecast
  const wxFetch = createMockFetchMap({
    'geocoding-api.open-meteo.com': () =>
      new Response(
        JSON.stringify({
          results: [{ name: 'Pune', admin1: 'Maharashtra', country: 'India', latitude: 18.52, longitude: 73.85, population: 3124458, timezone: 'Asia/Kolkata' }]
        }),
        { status: 200 }
      ),
    'api.open-meteo.com/v1/forecast': () =>
      new Response(
        JSON.stringify({
          timezone: 'Asia/Kolkata',
          current: {
            time: '2026-12-16T22:00',
            temperature_2m: 24.5,
            apparent_temperature: 25.1,
            relative_humidity_2m: 58,
            precipitation: 0,
            weather_code: 1,
            wind_speed_10m: 9.2
          },
          daily: {
            time: ['2026-12-16', '2026-12-17'],
            weather_code: [1, 61],
            temperature_2m_max: [31, 29],
            temperature_2m_min: [16, 17],
            precipitation_sum: [0, 4.2],
            precipitation_probability_max: [5, 70]
          }
        }),
        { status: 200 }
      )
  });

  const pune = await weatherTool.execute({ location: 'Pune' }, { fetchImpl: wxFetch, deps: { weatherApiKey: '' } });
  assert.equal(pune.ambiguous, false);
  assert.equal(pune.temperature, 24.5);
  assert.equal(pune.feelsLike, 25.1);
  assert.equal(pune.timezone, 'Asia/Kolkata');
  assert.equal(pune.forecast.length, 2);
  assert.equal(pune.forecast[1].precipitationProbabilityPercent, 70);
  assert.equal(pune.source, 'Open-Meteo');

  // Ambiguous location
  const ambigFetch = createMockFetchMap({
    'geocoding-api.open-meteo.com': () =>
      new Response(
        JSON.stringify({
          results: [
            { name: 'Springfield', admin1: 'Illinois', country: 'United States', latitude: 39.78, longitude: -89.65, population: 114394 },
            { name: 'Springfield', admin1: 'Missouri', country: 'United States', latitude: 37.21, longitude: -93.29, population: 169176 }
          ]
        }),
        { status: 200 }
      )
  });
  const ambig = await weatherTool.execute({ location: 'Springfield' }, { fetchImpl: ambigFetch, deps: { weatherApiKey: '' } });
  assert.equal(ambig.ambiguous, true);
  assert.equal(ambig.candidates.length, 2);

  // Invalid location
  const notFoundFetch = createMockFetchMap({
    'geocoding-api.open-meteo.com': () => new Response(JSON.stringify({ results: [] }), { status: 200 })
  });
  await assert.rejects(
    () => weatherTool.execute({ location: 'ZzzzzNowhereCity' }, { fetchImpl: notFoundFetch, deps: { weatherApiKey: '' } }),
    (err) => err.code === 'LOCATION_NOT_FOUND'
  );
});

test('Part 12E — current world news queries trigger web search while ordinary static questions do not', () => {
  const newsPrompts = [
    'What is happening around the world today?',
    'Give me the latest major world news.',
    'What are the latest developments in AI?',
    'What happened in India today?',
    'What are the latest technology developments this week?',
    'Who won a recent election?'
  ];
  for (const p of newsPrompts) {
    assert.equal(isCurrentInfoQuery(p), true, `Expected live search for: "${p}"`);
  }

  const staticPrompts = [
    'What is binary search?',
    'Explain how JWT authentication works',
    'Write a Python function to sort a list'
  ];
  for (const p of staticPrompts) {
    assert.equal(isCurrentInfoQuery(p), false, `Did not expect web search for static prompt: "${p}"`);
  }
});

test('Part 12F — unauthorized requests to admin diagnostics and refresh endpoints are rejected with 401', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/models', createModelsRouter());

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const diagRes = await fetch(`${baseUrl}/api/models/diagnostics`);
    assert.equal(diagRes.status, 401);

    const refreshRes = await fetch(`${baseUrl}/api/models/refresh`, { method: 'POST' });
    assert.equal(refreshRes.status, 401);

    // Public /api/models returns safe catalog without secrets
    const modelsRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(modelsRes.status, 200);
    const body = await modelsRes.json();
    assert.ok(Array.isArray(body.providers));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Part 12B — listProviderModelsRaw rejects missing key cleanly without leaking secrets', async () => {
  await assert.rejects(
    () => listProviderModelsRaw('openai', ''),
    (err) => err.code === 'NOT_CONFIGURED'
  );
});
