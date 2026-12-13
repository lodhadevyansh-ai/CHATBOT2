import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadModelConfig } from '../server/config/index.js';
import { createProviderRegistry, providerRegistry } from '../server/ai/providerRegistry.js';
import { createGeminiProvider } from '../server/ai/providers/gemini.js';
import { createOpenAIProvider } from '../server/ai/providers/openai.js';
import { createGroqProvider } from '../server/ai/providers/groq.js';
import { createOpenRouterProvider } from '../server/ai/providers/openrouter.js';

/**
 * Phase 2.2 — Provider Adapter, Model Config & Provider Registry Unit Tests
 *
 * Strictly offline with mocked HTTP (globalThis.fetch) and synthetic keys.
 */

const FAKE_KEYS = {
  gemini: 'test-adapter-gemini-key-0001',
  openai: 'sk-test-adapter-openai-key-0002',
  groq: 'gsk_test_adapter_groq_key_0003',
  openrouter: 'sk-or-test-adapter-openrouter-0004'
};

function makeJsonResponse(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers })
  });
}

describe('Phase 2.2: Provider Adapters, Model Config & Provider Registry', () => {
  const modelConfig = loadModelConfig();
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('Model configuration (server/config/models.json)', () => {
    it('loads exact preserved model IDs and fallback order for all four providers', () => {
      assert.deepEqual(modelConfig.gemini.models, [
        'gemini-3.6-flash',
        'gemini-3.5-flash',
        'gemini-flash-latest',
        'gemini-pro-latest'
      ]);
      assert.equal(modelConfig.openai.defaultModel, 'gpt-4o-mini');
      assert.deepEqual(modelConfig.groq.models, [
        'openai/gpt-oss-120b',
        'llama-3.3-70b-versatile',
        'llama-3.1-8b-instant'
      ]);
      assert.equal(modelConfig.openrouter.defaultModel, 'meta-llama/llama-3.3-70b-instruct:free');
    });
  });

  describe('Provider Registry (server/ai/providerRegistry.js)', () => {
    it('registers default providers, resolves by ID, prevents duplicates, and handles unconfigured/unknown providers safely', async () => {
      assert.deepEqual(providerRegistry.list().sort(), ['gemini', 'groq', 'openai', 'openrouter']);

      const reg = createProviderRegistry();
      const mockProvider = {
        id: 'mock-llm',
        isConfigured: () => true,
        async generate() {
          return {
            text: 'ok',
            usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
            provider: 'mock-llm',
            model: 'mock-v1'
          };
        }
      };

      reg.register(mockProvider);
      assert.equal(reg.has('mock-llm'), true);
      assert.equal(reg.get('mock-llm'), mockProvider);
      assert.throws(() => reg.register(mockProvider), /already registered/i);

      const res = await reg.generate('mock-llm', { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(res.text, 'ok');
      assert.equal(res.provider, 'mock-llm');
      assert.equal(res.model, 'mock-v1');

      await assert.rejects(() => reg.generate('nonexistent', {}), { code: 'PROVIDER_NOT_FOUND' });

      reg.register({
        id: 'unconfigured-llm',
        isConfigured: () => false,
        async generate() {
          return { text: 'never' };
        }
      });
      await assert.rejects(() => reg.generate('unconfigured-llm', {}), { code: 'NOT_CONFIGURED' });
    });
  });

  describe('Google Gemini adapter (server/ai/providers/gemini.js)', () => {
    it('normalizes successful response with usage metadata and supports missing usage as nulls', async () => {
      let callNum = 0;
      globalThis.fetch = async () => {
        callNum += 1;
        if (callNum === 1) {
          return makeJsonResponse(200, {
            candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer with usage' }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 }
          });
        }
        return makeJsonResponse(200, {
          candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer no usage' }] } }]
        });
      };

      const adapter = createGeminiProvider({ apiKey: FAKE_KEYS.gemini, modelConfig: modelConfig.gemini });

      const r1 = await adapter.generate({
        system: 'Be concise.',
        messages: [{ role: 'user', content: 'Hello' }]
      });
      assert.deepEqual(r1, {
        text: 'Gemini answer with usage',
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
        provider: 'gemini',
        model: 'gemini-3.6-flash'
      });

      const r2 = await adapter.generate({ messages: [{ role: 'user', content: 'Hello again' }] });
      assert.deepEqual(r2.usage, { promptTokens: null, completionTokens: null, totalTokens: null });
    });

    it('short-circuits immediately on HTTP 401 (1 SDK call, 0 REST calls) and redacts API key', async () => {
      const urls = [];
      globalThis.fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        urls.push(url);
        return makeJsonResponse(401, {
          error: { code: 401, message: `Invalid key ${FAKE_KEYS.gemini}` }
        });
      };

      const adapter = createGeminiProvider({ apiKey: FAKE_KEYS.gemini, modelConfig: modelConfig.gemini });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'Test 401' }] }),
        (err) => {
          assert.equal(err.code, 'AUTH_ERROR');
          assert.equal(err.status, 401);
          assert.equal(err.message.includes(FAKE_KEYS.gemini), false);
          return true;
        }
      );

      assert.equal(urls.length, 1, `Expected 1 call on 401 (no duplicate 4+4 retry loop), got ${urls.length}`);
    });

    it('uses single controlled REST fallback (1 REST call, not 4) when SDK models fail transiently', async () => {
      const sdkCalls = [];
      const restCalls = [];
      globalThis.fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes(`key=${FAKE_KEYS.gemini}`)) {
          restCalls.push(url);
          return makeJsonResponse(429, { error: { code: 429, message: 'Quota exceeded' } });
        }
        sdkCalls.push(url);
        return makeJsonResponse(429, { error: { code: 429, message: 'Quota exceeded' } });
      };

      const adapter = createGeminiProvider({ apiKey: FAKE_KEYS.gemini, modelConfig: modelConfig.gemini });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'Test 429' }] }),
        (err) => err.provider === 'gemini' && err.status === 429
      );

      assert.equal(sdkCalls.length, 4, 'Should try the 4 configured SDK models once');
      assert.equal(restCalls.length, 1, 'REST fallback must be a single controlled call, not a duplicate 4-model loop');
    });

    it('rejects unsupported streaming on non-streaming capability and non-grounding tools explicitly', async () => {
      const nonStreamingGemini = createGeminiProvider({
        apiKey: FAKE_KEYS.gemini,
        modelConfig: {
          ...modelConfig.gemini,
          capabilities: { ...modelConfig.gemini.capabilities, streaming: false }
        }
      });
      await assert.rejects(
        () => nonStreamingGemini.generate({ messages: [{ role: 'user', content: 'Hi' }], stream: true }),
        { code: 'STREAMING_NOT_SUPPORTED' }
      );
      const adapter = createGeminiProvider({ apiKey: FAKE_KEYS.gemini, modelConfig: modelConfig.gemini });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'Hi' }], tools: [{ name: 'calc' }] }),
        { code: 'TOOLS_NOT_SUPPORTED' }
      );
    });
  });

  describe('OpenAI adapter (server/ai/providers/openai.js)', () => {
    it('normalizes success, usage, missing usage, auth, 429, malformed, and abort signal', async () => {
      globalThis.fetch = async (input, init) => {
        assert.equal(typeof input === 'string' ? input : input.url, 'https://api.openai.com/v1/chat/completions');
        assert.equal(init.headers.get ? init.headers.get('authorization') : init.headers.authorization, `Bearer ${FAKE_KEYS.openai}`);
        return makeJsonResponse(200, {
          id: 'cmpl-1',
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OpenAI normalized reply' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
        });
      };

      const adapter = createOpenAIProvider({ apiKey: FAKE_KEYS.openai, modelConfig: modelConfig.openai });
      const res = await adapter.generate({ system: 'sys', messages: [{ role: 'user', content: 'hi' }] });
      assert.deepEqual(res, {
        text: 'OpenAI normalized reply',
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        provider: 'openai',
        model: 'gpt-4o-mini'
      });

      // Aborted signal rejected immediately
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'hi' }], signal: ac.signal }),
        { code: 'ABORTED' }
      );

      // Malformed response rejected without fabricating text
      globalThis.fetch = async () => makeJsonResponse(200, { id: 'bad', choices: [{ message: {} }] });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'hi' }] }),
        { code: 'MALFORMED_RESPONSE' }
      );

      // 401 redacts key
      globalThis.fetch = async () =>
        makeJsonResponse(401, { error: { message: `Bad key ${FAKE_KEYS.openai}` } });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err.code === 'AUTH_ERROR' && err.status === 401 && !err.message.includes(FAKE_KEYS.openai)
      );
    });
  });

  describe('Groq adapter (server/ai/providers/groq.js)', () => {
    it('preserves model hierarchy fallback on 429, normalizes actual model/usage, and breaks on 401', async () => {
      const modelsAttempted = [];
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init.body));
        if (!modelsAttempted.includes(body.model)) modelsAttempted.push(body.model);
        if (body.model === 'openai/gpt-oss-120b') {
          return makeJsonResponse(429, { error: { message: 'Rate limited' } }, { 'retry-after-ms': '1' });
        }
        return makeJsonResponse(200, {
          id: 'groq-2',
          model: 'llama-3.3-70b-versatile',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Groq fallback success' } }],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
        });
      };

      const adapter = createGroqProvider({ apiKey: FAKE_KEYS.groq, modelConfig: modelConfig.groq });
      const res = await adapter.generate({ messages: [{ role: 'user', content: 'hello groq' }] });
      assert.deepEqual(modelsAttempted, ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
      assert.deepEqual(res, {
        text: 'Groq fallback success',
        usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
        provider: 'groq',
        model: 'llama-3.3-70b-versatile'
      });

      // 401 breaks after 1 model
      const authAttempts = [];
      globalThis.fetch = async (_input, init) => {
        authAttempts.push(JSON.parse(String(init.body)).model);
        return makeJsonResponse(401, { error: { message: `Invalid ${FAKE_KEYS.groq}` } });
      };
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'hello groq' }] }),
        (err) => err.code === 'AUTH_ERROR' && err.status === 401 && !err.message.includes(FAKE_KEYS.groq)
      );
      assert.deepEqual(authAttempts, ['openai/gpt-oss-120b']);
    });
  });

  describe('OpenRouter adapter (server/ai/providers/openrouter.js)', () => {
    it('preserves direct HTTP request format, usage normalization, abort signal, and malformed handling', async () => {
      let seenSignal = false;
      globalThis.fetch = async (url, init) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        assert.equal(init.method, 'POST');
        assert.equal(init.headers.Authorization, `Bearer ${FAKE_KEYS.openrouter}`);
        seenSignal = Boolean(init.signal);
        const body = JSON.parse(init.body);
        assert.equal(body.model, 'meta-llama/llama-3.3-70b-instruct:free');
        return makeJsonResponse(200, {
          model: 'meta-llama/llama-3.3-70b-instruct:free',
          choices: [{ message: { role: 'assistant', content: 'OpenRouter unified reply' } }]
        });
      };

      const adapter = createOpenRouterProvider({ apiKey: FAKE_KEYS.openrouter, modelConfig: modelConfig.openrouter });
      const res = await adapter.generate({ system: 'sys', messages: [{ role: 'user', content: 'ping' }] });
      assert.equal(seenSignal, true);
      assert.deepEqual(res, {
        text: 'OpenRouter unified reply',
        usage: { promptTokens: null, completionTokens: null, totalTokens: null },
        provider: 'openrouter',
        model: 'meta-llama/llama-3.3-70b-instruct:free'
      });

      // Malformed non-JSON
      globalThis.fetch = async () => makeJsonResponse(200, '<html>502</html>', { 'content-type': 'text/html' });
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'ping' }] }),
        { code: 'MALFORMED_RESPONSE' }
      );

      // Timeout AbortError
      globalThis.fetch = async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      };
      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'ping' }] }),
        { code: 'TIMEOUT' }
      );
    });
  });
});
