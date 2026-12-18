import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModelsCatalog } from '../server/routes/models.js';
import { createModelRouter } from '../server/ai/modelRouter.js';
import {
  MODEL_SELECTION_STORAGE_KEY,
  readStoredModelSelection,
  saveModelSelection,
  isModelAvailable,
  getAvailableProviders,
  formatContextWindowLabel,
  formatModelCapabilities,
  getModelAvailabilityReason,
  resolveSelectedModelMeta,
  pickValidSelection,
  reconcileStoredSelection,
  buildGenerationModelPayload
} from '../src/utils/modelsApi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

function makeMockRegistry(configuredMap = {}) {
  return {
    get(id) {
      if (!(id in configuredMap)) return null;
      return {
        id,
        isConfigured: () => Boolean(configuredMap[id]),
        generate: async () => ({ text: 'ok', provider: id, model: 'test', usage: null })
      };
    },
    has(id) {
      return id in configuredMap;
    },
    listIds() {
      return Object.keys(configuredMap);
    }
  };
}

describe('Phase 6.5 — Backend Model Catalogue, Deduplication & Availability Rules', () => {
  it('exposes all four providers with accurate tools/streaming/vision capabilities, deduplicates models, and distinguishes unconfigured vs circuit-open', () => {
    const modelConfig = {
      gemini: {
        label: 'Google Gemini',
        subtitle: 'Fast multimodal & live search',
        defaultModel: 'gemini-3.6-flash',
        models: ['gemini-3.6-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'],
        modelLabels: { 'gemini-3.6-flash': 'Gemini 3.6 Flash', 'gemini-3.5-flash': 'Gemini 3.5 Flash' },
        maxContextTokens: 128000,
        capabilities: { vision: true, search: true, longContext: true, tools: true, streaming: true }
      },
      openai: {
        label: 'OpenAI',
        subtitle: 'Reliable reasoning & vision',
        defaultModel: 'gpt-4o-mini',
        models: ['gpt-4o-mini'],
        modelLabels: { 'gpt-4o-mini': 'GPT-4o Mini' },
        maxContextTokens: 128000,
        capabilities: { vision: true, search: false, longContext: true, tools: true, streaming: true }
      },
      groq: {
        label: 'Groq',
        subtitle: 'Ultra-fast LPU inference',
        defaultModel: 'llama-3.3-70b-versatile',
        models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
        modelLabels: {
          'llama-3.3-70b-versatile': 'Llama 3.3 70B Versatile',
          'llama-3.1-8b-instant': 'Llama 3.1 8B Instant'
        },
        maxContextTokens: 32768,
        capabilities: { vision: false, search: false, longContext: false, tools: true, streaming: true }
      },
      openrouter: {
        label: 'OpenRouter',
        subtitle: 'Open-weights model gateway',
        defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
        models: ['meta-llama/llama-3.3-70b-instruct:free'],
        modelLabels: { 'meta-llama/llama-3.3-70b-instruct:free': 'Llama 3.3 70B Instruct (Free)' },
        maxContextTokens: 32768,
        capabilities: { vision: false, search: false, longContext: false, tools: false, streaming: false }
      }
    };

    const registry = makeMockRegistry({
      gemini: true,
      openai: false,
      groq: true,
      openrouter: true
    });

    const catalog = buildModelsCatalog({
      modelConfig,
      registry,
      circuitSnapshot: { openrouter: { state: 'open' } }
    });

    assert.equal(catalog.providers.length, 4);

    // Gemini: deduplicated from 3 -> 2 models, tools: true included
    const gemini = catalog.providers.find((p) => p.id === 'gemini');
    assert.equal(gemini.available, true);
    assert.equal(gemini.models.length, 2);
    assert.equal(gemini.models[0].provider, 'gemini');
    assert.equal(gemini.models[0].capabilities.tools, true);
    assert.equal(gemini.models[0].capabilities.vision, true);
    assert.equal(gemini.models[0].capabilities.streaming, true);

    // OpenAI: unconfigured
    const openai = catalog.providers.find((p) => p.id === 'openai');
    assert.equal(openai.available, false);
    assert.equal(openai.configured, false);
    assert.equal(openai.status, 'provider_not_configured');
    assert.equal(openai.availabilityReason, 'API key not configured');
    assert.equal(openai.models[0].available, false);

    // Groq: configured and available with tools & streaming
    const groq = catalog.providers.find((p) => p.id === 'groq');
    assert.equal(groq.available, true);
    assert.equal(groq.models.length, 2);
    assert.equal(groq.models[0].capabilities.tools, true);
    assert.equal(groq.models[0].capabilities.vision, false);

    // OpenRouter: configured but circuit breaker open -> temporarily_unavailable
    const openrouter = catalog.providers.find((p) => p.id === 'openrouter');
    assert.equal(openrouter.configured, true);
    assert.equal(openrouter.available, false);
    assert.equal(openrouter.status, 'temporarily_unavailable');
    assert.equal(openrouter.models[0].available, false);
  });

  it('rejects unsupported model IDs, provider/model mismatches, and unconfigured providers in modelRouter', () => {
    const registry = makeMockRegistry({ gemini: true, groq: false });
    const modelConfig = {
      gemini: { defaultModel: 'gemini-3.6-flash', models: ['gemini-3.6-flash'], capabilities: { streaming: true } },
      groq: { defaultModel: 'llama-3.3-70b-versatile', models: ['llama-3.3-70b-versatile'], capabilities: { streaming: true } }
    };
    const router = createModelRouter({ registry, modelConfig });

    // Invalid model ID -> INVALID_MODEL
    assert.throws(
      () => router.selectCandidates({ requestedModel: 'nonexistent-model-999' }),
      (err) => err?.code === 'INVALID_MODEL'
    );

    // Provider/model mismatch -> PROVIDER_MODEL_MISMATCH
    assert.throws(
      () => router.selectCandidates({ requestedModel: 'gemini-3.6-flash', requestedProvider: 'groq' }),
      (err) => err?.code === 'PROVIDER_MODEL_MISMATCH'
    );

    // Unconfigured provider -> PROVIDER_UNAVAILABLE
    assert.throws(
      () => router.selectCandidates({ requestedModel: 'llama-3.3-70b-versatile', requestedProvider: 'groq' }),
      (err) => err?.code === 'PROVIDER_UNAVAILABLE'
    );
  });
});

describe('Phase 6.5 — Frontend Capability Hints, Persistence & Selection Validation', () => {
  const sampleCatalog = {
    defaultSelection: 'auto',
    auto: { id: 'auto', label: 'Smart Auto AI', subtitle: 'Automatic capability-aware routing' },
    providers: [
      {
        id: 'gemini',
        label: 'Google Gemini',
        available: true,
        configured: true,
        status: 'available',
        defaultModel: 'gemini-3.6-flash',
        models: [
          {
            id: 'gemini-3.6-flash',
            label: 'Gemini 3.6 Flash',
            providerId: 'gemini',
            isDefault: true,
            available: true,
            status: 'available',
            maxContextTokens: 128000,
            capabilities: { text: true, vision: true, search: true, tools: true, streaming: true }
          },
          {
            id: 'gemini-broken',
            label: 'Gemini Broken',
            providerId: 'gemini',
            available: false,
            status: 'validation_failed',
            availabilityReason: 'Model probe failed'
          }
        ]
      },
      {
        id: 'groq',
        label: 'Groq',
        available: true,
        configured: true,
        status: 'available',
        defaultModel: 'llama-3.3-70b-versatile',
        models: [
          {
            id: 'llama-3.3-70b-versatile',
            label: 'Llama 3.3 70B Versatile',
            providerId: 'groq',
            isDefault: true,
            available: true,
            status: 'available',
            maxContextTokens: 32768,
            capabilities: { text: true, vision: false, search: false, tools: true, streaming: true }
          }
        ]
      },
      {
        id: 'openai',
        label: 'OpenAI',
        available: false,
        configured: false,
        status: 'provider_not_configured',
        availabilityReason: 'API key not configured',
        models: [
          { id: 'gpt-4o-mini', label: 'GPT-4o Mini', providerId: 'openai', available: false, status: 'provider_not_configured' }
        ]
      }
    ]
  };

  it('formats verified capability hints and context windows without guessing or advertising image generation', () => {
    assert.equal(formatContextWindowLabel(128000), '128K ctx');
    assert.equal(formatContextWindowLabel(1_000_000), '1M ctx');
    assert.equal(formatContextWindowLabel(null), null);

    const geminiCaps = formatModelCapabilities(sampleCatalog.providers[0].models[0]);
    assert.deepEqual(geminiCaps.tags, ['Vision', 'Search', 'Tools', 'Stream', '128K ctx']);
    assert.ok(geminiCaps.tooltip.includes('gemini-3.6-flash'));
    assert.ok(!geminiCaps.tooltip.toLowerCase().includes('image generation'));

    const groqCaps = formatModelCapabilities(sampleCatalog.providers[1].models[0]);
    assert.deepEqual(groqCaps.tags, ['Tools', 'Stream', '32K ctx']);
  });

  it('blocks selection of individually unavailable models and unconfigured providers', () => {
    assert.equal(isModelAvailable(sampleCatalog.providers[0], sampleCatalog.providers[0].models[0]), true);
    assert.equal(isModelAvailable(sampleCatalog.providers[0], sampleCatalog.providers[0].models[1]), false);
    assert.equal(isModelAvailable(sampleCatalog.providers[2], sampleCatalog.providers[2].models[0]), false);

    assert.equal(getAvailableProviders(sampleCatalog).map((p) => p.id).join(','), 'gemini,groq');
    assert.equal(resolveSelectedModelMeta(sampleCatalog, 'gemini-broken').isValid, false);
    assert.equal(resolveSelectedModelMeta(sampleCatalog, 'gpt-4o-mini').isValid, false);
    assert.equal(resolveSelectedModelMeta(sampleCatalog, 'llama-3.3-70b-versatile').isValid, true);
    assert.equal(getModelAvailabilityReason(sampleCatalog.providers[0], sampleCatalog.providers[0].models[1]), 'Model probe failed');
  });

  it('persists model selection safely and reconciles unavailable saved selections on reload', () => {
    const store = makeMemoryStorage();
    assert.equal(readStoredModelSelection(store), 'auto');

    saveModelSelection('llama-3.3-70b-versatile', store);
    assert.equal(store.getItem(MODEL_SELECTION_STORAGE_KEY), 'llama-3.3-70b-versatile');
    assert.equal(readStoredModelSelection(store), 'llama-3.3-70b-versatile');

    // Valid persisted model is preserved on reload
    const validReconciled = reconcileStoredSelection(sampleCatalog, 'llama-3.3-70b-versatile');
    assert.equal(validReconciled.selection, 'llama-3.3-70b-versatile');
    assert.equal(validReconciled.fallbackNotice, null);

    // Unavailable persisted model falls back to 'auto' with an explicit notice
    const fallbackReconciled = reconcileStoredSelection(sampleCatalog, 'gpt-4o-mini');
    assert.equal(fallbackReconciled.selection, 'auto');
    assert.ok(fallbackReconciled.fallbackNotice.includes('gpt-4o-mini'));

    // Empty catalogue returns null (never silently selects an invalid model)
    const emptyCatalog = { defaultSelection: 'auto', providers: [] };
    assert.equal(pickValidSelection(emptyCatalog, 'llama-3.3-70b-versatile'), null);
    assert.equal(reconcileStoredSelection(emptyCatalog, 'llama-3.3-70b-versatile').selection, null);
  });

  it('builds exact provider/model request payloads and keeps Header free of hardcoded model arrays', () => {
    assert.deepEqual(buildGenerationModelPayload(sampleCatalog, 'auto'), { model: 'auto' });
    assert.deepEqual(buildGenerationModelPayload(sampleCatalog, 'llama-3.3-70b-versatile'), {
      model: 'llama-3.3-70b-versatile',
      provider: 'groq'
    });

    const headerSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'Header.jsx'), 'utf8');
    assert.ok(!headerSrc.includes('gpt-4o'), 'Header must not hardcode OpenAI model IDs');
    assert.ok(!headerSrc.includes('gemini-3'), 'Header must not hardcode Gemini model IDs');
    assert.ok(!headerSrc.includes('llama-3'), 'Header must not hardcode Groq model IDs');
    assert.ok(headerSrc.includes('formatModelCapabilities'), 'Header must use formatModelCapabilities');
    assert.ok(headerSrc.includes('isModelAvailable'), 'Header must enforce isModelAvailable');
  });
});
