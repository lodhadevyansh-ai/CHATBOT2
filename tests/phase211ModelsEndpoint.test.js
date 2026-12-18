import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelsJson = JSON.parse(
  readFileSyncSafe(path.resolve(__dirname, '../server/config/models.json'))
);

function readFileSyncSafe(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

const FAKE_KEYS = {
  gemini: 'AIzaSyTEST_PHASE211_GEMINI_SECRET',
  openai: 'sk-test-phase211-openai-secret',
  groq: 'gsk_test_phase211_groq_secret',
  openrouter: 'sk-or-v1-test-phase211-openrouter-secret'
};

describe('Phase 2.11 — Dynamic Model Picker & GET /api/models', () => {
  const savedEnv = {};
  let buildModelsCatalog;
  let modelsRouter;
  let createProviderRegistry;
  let createModelRouter;
  let modelsApi;
  let server;
  let baseUrl;

  before(async () => {
    for (const k of ['NODE_ENV', 'TEST_JWT_SECRET', 'JWT_SECRET', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase211-models-endpoint-test-secret-32-chars';
    }
    process.env.GEMINI_API_KEY = FAKE_KEYS.gemini;
    process.env.OPENAI_API_KEY = FAKE_KEYS.openai;
    process.env.GROQ_API_KEY = FAKE_KEYS.groq;
    process.env.OPENROUTER_API_KEY = FAKE_KEYS.openrouter;

    const [modelsRouteMod, regMod, routerMod, frontendModelsMod, expressMod] = await Promise.all([
      import('../server/routes/models.js'),
      import('../server/ai/providerRegistry.js'),
      import('../server/ai/modelRouter.js'),
      import('../src/utils/modelsApi.js'),
      import('express')
    ]);

    buildModelsCatalog = modelsRouteMod.buildModelsCatalog;
    modelsRouter = modelsRouteMod.default;
    createProviderRegistry = regMod.createProviderRegistry;
    createModelRouter = routerMod.createModelRouter;
    modelsApi = frontendModelsMod;

    const app = expressMod.default();
    app.use('/api/models', modelsRouter);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('A & B. GET /api/models response structure, providers, Groq support, and secret safety', () => {
    it('returns structured providers/models catalog including Groq with accurate labels and zero secrets', async () => {
      const res = await fetch(`${baseUrl}/api/models`);
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('cache-control') || '').includes('max-age=30'));

      const rawText = await res.text();
      for (const secret of Object.values(FAKE_KEYS)) {
        assert.equal(rawText.includes(secret), false, 'API key must NEVER appear in GET /api/models response');
      }

      const data = JSON.parse(rawText);
      assert.equal(data.defaultSelection, 'auto');
      assert.equal(data.auto.id, 'auto');
      assert.ok(Array.isArray(data.providers));

      const providerIds = data.providers.map((p) => p.id);
      assert.deepEqual(providerIds, ['gemini', 'openai', 'groq', 'openrouter']);

      // Verify OpenAI accurate label (GPT-4o Mini, not outdated GPT-4o)
      const openai = data.providers.find((p) => p.id === 'openai');
      assert.equal(openai.label, 'OpenAI');
      assert.equal(openai.models[0].id, 'gpt-4o-mini');
      assert.equal(openai.models[0].label, 'GPT-4o Mini');

      // Verify Groq models are exposed accurately
      const groq = data.providers.find((p) => p.id === 'groq');
      assert.equal(groq.label, 'Groq');
      assert.deepEqual(
        groq.models.map((m) => m.id),
        ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']
      );
      assert.equal(groq.models[1].label, 'Llama 3.3 70B Versatile');
      assert.equal(groq.models[1].providerId, 'groq');
    });

    it('reports available: false for unconfigured providers and excludes unregistered providers', () => {
      const customRegistry = createProviderRegistry();
      customRegistry.register({ id: 'openai', isConfigured: () => true, generate: async () => ({}) });
      customRegistry.register({ id: 'groq', isConfigured: () => false, generate: async () => ({}) });

      const catalog = buildModelsCatalog({
        modelConfig: {
          ...modelsJson,
          unsupported_fake: { defaultModel: 'fake-1', models: ['fake-1'], capabilities: {} }
        },
        registry: customRegistry
      });

      const ids = catalog.providers.map((p) => p.id);
      assert.deepEqual(ids, ['openai', 'groq'], 'Unregistered/unsupported providers must not be advertised');
      assert.equal(catalog.providers.find((p) => p.id === 'openai').available, true);
      assert.equal(catalog.providers.find((p) => p.id === 'groq').available, false);
    });
  });

  describe('C. Model metadata & verified capabilities', () => {
    it('exposes accurate verified capabilities matching models.json without inventing capabilities', () => {
      const catalog = buildModelsCatalog();
      const gemini = catalog.providers.find((p) => p.id === 'gemini');
      const groq = catalog.providers.find((p) => p.id === 'groq');
      const openrouter = catalog.providers.find((p) => p.id === 'openrouter');

      assert.deepEqual(gemini.models[0].capabilities, {
        text: true,
        vision: true,
        search: true,
        longContext: true,
        tools: true,
        streaming: true
      });
      assert.deepEqual(groq.models[0].capabilities, {
        text: true,
        vision: false,
        search: false,
        longContext: false,
        tools: true,
        streaming: true
      });
      assert.deepEqual(openrouter.models[0].capabilities, {
        text: true,
        vision: false,
        search: false,
        longContext: false,
        tools: false,
        streaming: false
      });
    });
  });

  describe('D. Frontend dynamic model picker integration (src/utils/modelsApi.js & Header.jsx)', () => {
    it('fetches catalog, filters models by provider, handles empty/error/unavailable states, and builds exact payload', async () => {
      // 1. Successful fetch
      const catalog = await modelsApi.fetchModelsCatalog({ url: `${baseUrl}/api/models` });
      assert.ok(catalog.providers.length === 4);

      // 2. Provider filtering returns only models belonging to that provider
      const groqModels = modelsApi.getModelsForProvider(catalog, 'groq');
      assert.deepEqual(
        groqModels.map((m) => m.id),
        ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']
      );

      // 3. Selection payload sends exact model + provider pair
      assert.deepEqual(
        modelsApi.buildGenerationModelPayload(catalog, 'llama-3.3-70b-versatile'),
        { model: 'llama-3.3-70b-versatile', provider: 'groq' }
      );
      assert.deepEqual(
        modelsApi.buildGenerationModelPayload(catalog, 'auto'),
        { model: 'auto' }
      );

      // 4. Removed / unavailable model falls back gracefully to 'auto'
      assert.equal(modelsApi.pickValidSelection(catalog, 'removed-legacy-model'), 'auto');

      // 5. Empty state when no providers are available returns null (never fabricates a choice)
      const emptyCatalog = {
        defaultSelection: 'auto',
        providers: [{ id: 'groq', label: 'Groq', available: false, models: [{ id: 'llama-3.1-8b-instant' }] }]
      };
      assert.equal(modelsApi.getAvailableProviders(emptyCatalog).length, 0);
      assert.equal(modelsApi.pickValidSelection(emptyCatalog, 'auto'), null);

      // 6. Error state throws safe error when endpoint fails
      await assert.rejects(
        () =>
          modelsApi.fetchModelsCatalog({
            fetchImpl: async () => new Response('Server Error', { status: 500 })
          }),
        /HTTP 500/
      );

      // 7. Verify hardcoded MODEL_OPTIONS array was removed from Header.jsx
      const headerSource = readFileSyncSafe(path.resolve(__dirname, '../src/components/Header.jsx'));
      assert.equal(headerSource.includes('const MODEL_OPTIONS ='), false, 'Hardcoded MODEL_OPTIONS must be removed');
    });
  });

  describe('E. Backend model validation & provider/model mismatch rejection', () => {
    it('routes explicit Groq model to Groq adapter and rejects unsupported models and provider/model mismatches', async () => {
      const registry = createProviderRegistry();
      let dispatchedModel = null;

      registry.register({
        id: 'groq',
        capabilities: modelsJson.groq.capabilities,
        isConfigured: () => true,
        async generate({ model }) {
          dispatchedModel = model;
          return {
            text: 'Groq explicit model reply',
            usage: null,
            provider: 'groq',
            model: model || modelsJson.groq.defaultModel
          };
        }
      });
      registry.register({
        id: 'openai',
        capabilities: modelsJson.openai.capabilities,
        isConfigured: () => true,
        async generate() {
          return { text: 'OpenAI reply', usage: null, provider: 'openai', model: 'gpt-4o-mini' };
        }
      });

      const router = createModelRouter({
        registry,
        modelConfig: modelsJson,
        fallbackOrder: ['openai', 'groq']
      });

      // Valid explicit Groq model selection dispatches that exact model
      const res = await router.routeAndGenerate({
        requestedModel: 'llama-3.3-70b-versatile',
        requestedProvider: 'groq',
        messages: [{ role: 'user', content: 'Hello Groq' }]
      });
      assert.equal(res.provider, 'groq');
      assert.equal(res.model, 'llama-3.3-70b-versatile');
      assert.equal(dispatchedModel, 'llama-3.3-70b-versatile');

      // Unsupported model rejected
      await assert.rejects(
        () =>
          router.routeAndGenerate({
            requestedModel: 'nonexistent-model-99',
            messages: [{ role: 'user', content: 'Hi' }]
          }),
        { code: 'INVALID_MODEL' }
      );

      // Provider/model mismatch rejected (Groq model requested under OpenAI provider)
      await assert.rejects(
        () =>
          router.routeAndGenerate({
            requestedModel: 'llama-3.3-70b-versatile',
            requestedProvider: 'openai',
            messages: [{ role: 'user', content: 'Hi' }]
          }),
        { code: 'PROVIDER_MODEL_MISMATCH' }
      );
    });
  });
});
