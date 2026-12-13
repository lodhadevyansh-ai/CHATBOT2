import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelsJson = JSON.parse(
  readFileSync(path.resolve(__dirname, '../server/config/models.json'), 'utf8')
);

const FAKE_KEYS = {
  gemini: 'AIzaSyTEST_PHASE29_GEMINI_KEY_REDACTED',
  openai: 'sk-test-phase29-openai-key-redacted',
  groq: 'gsk_test_phase29_groq_key_redacted',
  openrouter: 'sk-or-v1-test-phase29-openrouter-key'
};

function makeAsyncStream(items, { delayMs = 0, onStep = null } = {}) {
  return {
    controller: { aborted: false, abort() { this.aborted = true; } },
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < items.length; i++) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (typeof onStep === 'function') {
          onStep(i, items[i]);
        }
        const item = items[i];
        if (item instanceof Error) {
          throw item;
        }
        yield item;
      }
    }
  };
}

function makeReadableSSEStream(chunks, { delayMs = 0 } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    }
  });
}

describe('Phase 2.9 — Real-Time AI Response Streaming (SSE)', () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = {};

  let createOpenAIProvider;
  let createGroqProvider;
  let createGeminiProvider;
  let createOpenRouterProvider;
  let createProviderRegistry;
  let createModelRouter;
  let createCircuitBreaker;
  let streamChatModule;

  before(async () => {
    for (const k of ['NODE_ENV', 'TEST_JWT_SECRET', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase29-streaming-test-secret-key-minimum-32-chars';
    }
    process.env.GEMINI_API_KEY = FAKE_KEYS.gemini;
    process.env.OPENAI_API_KEY = FAKE_KEYS.openai;
    process.env.GROQ_API_KEY = FAKE_KEYS.groq;
    process.env.OPENROUTER_API_KEY = FAKE_KEYS.openrouter;

    ({ createOpenAIProvider } = await import('../server/ai/providers/openai.js'));
    ({ createGroqProvider } = await import('../server/ai/providers/groq.js'));
    ({ createGeminiProvider } = await import('../server/ai/providers/gemini.js'));
    ({ createOpenRouterProvider } = await import('../server/ai/providers/openrouter.js'));
    ({ createProviderRegistry } = await import('../server/ai/providerRegistry.js'));
    ({ createModelRouter, createCircuitBreaker } = await import('../server/ai/modelRouter.js'));
    streamChatModule = await import('../src/utils/streamChat.js');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('1. Model capability configuration (models.json)', () => {
    it('enables streaming only on Gemini, OpenAI, and Groq while keeping OpenRouter non-streaming', () => {
      assert.equal(modelsJson.gemini.capabilities.streaming, true);
      assert.equal(modelsJson.openai.capabilities.streaming, true);
      assert.equal(modelsJson.groq.capabilities.streaming, true);
      assert.equal(modelsJson.openrouter.capabilities.streaming, false);
    });
  });

  describe('2. Provider-level streaming adapters', () => {
    it('OpenAI adapter streams incremental deltas, preserves usage & model, and passes stream_options', async () => {
      let capturedParams = null;
      let capturedOpts = null;
      const tokens = [];

      const adapter = createOpenAIProvider({
        apiKey: FAKE_KEYS.openai,
        modelConfig: modelsJson.openai,
        createClient: () => ({
          chat: {
            completions: {
              async create(params, opts) {
                capturedParams = params;
                capturedOpts = opts;
                return makeAsyncStream([
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'Hello ' } }] },
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'streaming ' } }] },
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'world!' } }] },
                  { model: 'gpt-4o-mini', choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }
                ]);
              }
            }
          }
        })
      });

      const ac = new AbortController();
      const result = await adapter.generate({
        system: 'Be concise.',
        messages: [{ role: 'user', content: 'Say hi' }],
        stream: true,
        signal: ac.signal,
        onToken: (delta) => tokens.push(delta)
      });

      assert.equal(capturedParams.stream, true);
      assert.deepEqual(capturedParams.stream_options, { include_usage: true });
      assert.equal(capturedOpts.signal, ac.signal);
      assert.deepEqual(tokens, ['Hello ', 'streaming ', 'world!']);
      assert.deepEqual(result, {
        text: 'Hello streaming world!',
        usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
        provider: 'openai',
        model: 'gpt-4o-mini'
      });
    });

    it('OpenAI adapter aborts mid-stream cleanly and marks partialOutput when aborted after chunks', async () => {
      const ac = new AbortController();
      const tokens = [];

      const adapter = createOpenAIProvider({
        apiKey: FAKE_KEYS.openai,
        modelConfig: modelsJson.openai,
        createClient: () => ({
          chat: {
            completions: {
              async create() {
                return makeAsyncStream([
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'First ' } }] },
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'Second ' } }] },
                  { model: 'gpt-4o-mini', choices: [{ delta: { content: 'Third' } }] }
                ]);
              }
            }
          }
        })
      });

      await assert.rejects(
        () =>
          adapter.generate({
            messages: [{ role: 'user', content: 'Stream' }],
            stream: true,
            signal: ac.signal,
            onToken: (delta) => {
              tokens.push(delta);
              if (tokens.length === 1) ac.abort();
            }
          }),
        (err) => {
          assert.equal(err.code, 'ABORTED');
          assert.equal(err.partialOutput, true);
          return true;
        }
      );

      assert.deepEqual(tokens, ['First ']);
    });

    it('Groq adapter streams incremental chunks, preserves usage, and stops retrying after partial emission', async () => {
      const tokens = [];
      let callCount = 0;

      const adapter = createGroqProvider({
        apiKey: FAKE_KEYS.groq,
        modelConfig: modelsJson.groq,
        createClient: () => ({
          chat: {
            completions: {
              async create(params) {
                callCount += 1;
                assert.equal(params.stream, true);
                return makeAsyncStream([
                  { model: params.model, choices: [{ delta: { content: 'Fast ' } }] },
                  { model: params.model, choices: [{ delta: { content: 'Groq!' } }] },
                  { model: params.model, choices: [], x_groq: { usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } } }
                ]);
              }
            }
          }
        })
      });

      const res = await adapter.generate({
        messages: [{ role: 'user', content: 'Hi Groq' }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });

      assert.equal(callCount, 1);
      assert.deepEqual(tokens, ['Fast ', 'Groq!']);
      assert.equal(res.text, 'Fast Groq!');
      assert.equal(res.provider, 'groq');
      assert.deepEqual(res.usage, { promptTokens: 8, completionTokens: 3, totalTokens: 11 });

      // Mid-stream error must NOT retry next Groq model
      let retryCalls = 0;
      const failMidAdapter = createGroqProvider({
        apiKey: FAKE_KEYS.groq,
        modelConfig: modelsJson.groq,
        createClient: () => ({
          chat: {
            completions: {
              async create() {
                retryCalls += 1;
                return makeAsyncStream([
                  { choices: [{ delta: { content: 'Partial' } }] },
                  new Error(`Upstream reset with ${FAKE_KEYS.groq}`)
                ]);
              }
            }
          }
        })
      });

      await assert.rejects(
        () => failMidAdapter.generate({ messages: [{ role: 'user', content: 'Hi' }], stream: true, onToken: () => {} }),
        (err) => {
          assert.equal(err.partialOutput, true);
          assert.equal(err.message.includes(FAKE_KEYS.groq), false, 'Secret must be redacted');
          return true;
        }
      );
      assert.equal(retryCalls, 1, 'Must not retry another Groq model after partial chunks were emitted');
    });

    it('Gemini adapter streams via SDK generateContentStream with grounding citations and usageMetadata', async () => {
      const tokens = [];
      let capturedConfig = null;

      const adapter = createGeminiProvider({
        apiKey: FAKE_KEYS.gemini,
        modelConfig: modelsJson.gemini,
        createClient: () => ({
          models: {
            async generateContentStream({ config }) {
              capturedConfig = config;
              return makeAsyncStream([
                { text: 'Live ' },
                {
                  text: 'update.',
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
                  candidates: [
                    {
                      groundingMetadata: {
                        groundingChunks: [{ web: { uri: 'https://example.com/news', title: 'Example News' } }]
                      }
                    }
                  ]
                }
              ]);
            }
          }
        })
      });

      const res = await adapter.generate({
        system: 'System rules',
        messages: [{ role: 'user', content: 'Latest news?' }],
        tools: [{ googleSearch: {} }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });

      assert.equal(capturedConfig.systemInstruction, 'System rules');
      assert.deepEqual(capturedConfig.tools, [{ googleSearch: {} }]);
      assert.equal(tokens[0], 'Live ');
      assert.equal(tokens[1], 'update.');
      assert.ok(tokens.join('').includes('[Example News](https://example.com/news)'));
      assert.equal(res.provider, 'gemini');
      assert.deepEqual(res.usage, { promptTokens: 20, completionTokens: 5, totalTokens: 25 });
    });

    it('Gemini adapter falls back to REST SSE stream when SDK fails before emitting chunks', async () => {
      const tokens = [];
      globalThis.fetch = async (url) => {
        assert.ok(String(url).includes(':streamGenerateContent?alt=sse&'));
        return new Response(
          makeReadableSSEStream([
            'data: {"candidates":[{"content":{"parts":[{"text":"REST "}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"stream"}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n'
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      };

      const adapter = createGeminiProvider({
        apiKey: FAKE_KEYS.gemini,
        modelConfig: { ...modelsJson.gemini, models: ['gemini-3.6-flash'] },
        createClient: () => ({
          models: {
            async generateContentStream() {
              const e = new Error('Temporary 503');
              e.status = 503;
              throw e;
            }
          }
        })
      });

      const res = await adapter.generate({
        messages: [{ role: 'user', content: 'Test REST SSE' }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });

      assert.deepEqual(tokens, ['REST ', 'stream']);
      assert.equal(res.text, 'REST stream');
      assert.deepEqual(res.usage, { promptTokens: 5, completionTokens: 2, totalTokens: 7 });
    });

    it('OpenRouter rejects direct stream: true with STREAMING_NOT_SUPPORTED', async () => {
      const adapter = createOpenRouterProvider({
        apiKey: FAKE_KEYS.openrouter,
        modelConfig: modelsJson.openrouter
      });

      await assert.rejects(
        () => adapter.generate({ messages: [{ role: 'user', content: 'Hi' }], stream: true }),
        { code: 'STREAMING_NOT_SUPPORTED' }
      );
    });
  });

  describe('3. Model Router streaming, fallback, and circuit breaker safety', () => {
    it('falls back to non-streaming cleanly when an explicitly selected provider lacks streaming capability', async () => {
      const registry = createProviderRegistry();
      const tokens = [];
      let receivedStreamFlag = null;

      registry.register({
        id: 'openrouter',
        capabilities: modelsJson.openrouter.capabilities,
        isConfigured: () => true,
        async generate({ stream }) {
          receivedStreamFlag = stream;
          return {
            text: 'Non-streaming OpenRouter reply',
            usage: { promptTokens: null, completionTokens: null, totalTokens: null },
            provider: 'openrouter',
            model: modelsJson.openrouter.defaultModel
          };
        }
      });

      const router = createModelRouter({
        registry,
        modelConfig: modelsJson,
        fallbackOrder: ['openrouter']
      });

      const res = await router.routeAndGenerate({
        requestedModel: 'openrouter',
        messages: [{ role: 'user', content: 'Hi' }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });

      assert.equal(receivedStreamFlag, false, 'Must invoke non-streaming generate on non-streaming provider');
      assert.equal(res.streamed, false);
      assert.equal(res.provider, 'openrouter');
      assert.deepEqual(tokens, ['Non-streaming OpenRouter reply']);
    });

    it('falls back to next healthy provider before first token, but never duplicates after partial emission', async () => {
      const registry = createProviderRegistry();
      const tokens = [];

      registry.register({
        id: 'gemini',
        capabilities: modelsJson.gemini.capabilities,
        isConfigured: () => true,
        async generate() {
          const e = new Error('429 quota');
          e.status = 429;
          throw e;
        }
      });

      registry.register({
        id: 'openai',
        capabilities: modelsJson.openai.capabilities,
        isConfigured: () => true,
        async generate({ onToken }) {
          onToken?.('Hello ');
          onToken?.('from OpenAI');
          return {
            text: 'Hello from OpenAI',
            usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
            provider: 'openai',
            model: 'gpt-4o-mini'
          };
        }
      });

      const router = createModelRouter({
        registry,
        modelConfig: modelsJson,
        fallbackOrder: ['gemini', 'openai'],
        maxRetries: 0
      });

      const res = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'Hi' }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });

      assert.equal(res.provider, 'openai');
      assert.equal(res.fallbackFrom, 'gemini');
      assert.equal(res.streamed, true);
      assert.deepEqual(tokens, ['Hello ', 'from OpenAI']);

      // Now verify mid-stream failure does NOT fall back to openai
      const registry2 = createProviderRegistry();
      let openaiCalled = false;
      registry2.register({
        id: 'gemini',
        capabilities: modelsJson.gemini.capabilities,
        isConfigured: () => true,
        async generate({ onToken }) {
          onToken?.('Partial ');
          const e = new Error('Connection dropped');
          e.status = 503;
          e.partialOutput = true;
          throw e;
        }
      });
      registry2.register({
        id: 'openai',
        capabilities: modelsJson.openai.capabilities,
        isConfigured: () => true,
        async generate() {
          openaiCalled = true;
          return { text: 'Duplicate', usage: null, provider: 'openai', model: 'gpt-4o-mini' };
        }
      });

      const router2 = createModelRouter({
        registry: registry2,
        modelConfig: modelsJson,
        fallbackOrder: ['gemini', 'openai'],
        maxRetries: 1
      });

      await assert.rejects(
        () =>
          router2.routeAndGenerate({
            requestedModel: 'auto',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: true,
            onToken: () => {}
          }),
        (err) => err.partialOutput === true
      );
      assert.equal(openaiCalled, false, 'Must never fall back to another provider after partial tokens were emitted');
    });

    it('does not trip circuit breaker when caller aborts a stream', async () => {
      const breaker = createCircuitBreaker({ failureThreshold: 1 });
      const registry = createProviderRegistry();
      const ac = new AbortController();

      registry.register({
        id: 'openai',
        capabilities: modelsJson.openai.capabilities,
        isConfigured: () => true,
        async generate({ signal, onToken }) {
          onToken?.('Start');
          ac.abort();
          if (signal?.aborted) {
            const e = new Error('Aborted');
            e.code = 'ABORTED';
            e.callerAborted = true;
            throw e;
          }
          return { text: 'Start', usage: null, provider: 'openai', model: 'gpt-4o-mini' };
        }
      });

      const router = createModelRouter({
        registry,
        modelConfig: modelsJson,
        fallbackOrder: ['openai'],
        circuitBreaker: breaker
      });

      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'openai', messages: [{ role: 'user', content: 'Hi' }], stream: true, signal: ac.signal, onToken: () => {} }),
        { code: 'ABORTED' }
      );

      assert.equal(breaker.getState('openai').state, 'CLOSED', 'User cancellation must not open circuit breaker');
    });
  });

  describe('4. SSE Endpoint (POST /api/chat/generate/stream) integration', () => {
    let app;
    let server;
    let baseUrl;
    let modelRouter;
    let analyticsService;
    const origRouteAndGenerate = {};
    const trackedGenerations = [];
    let origTrackGeneration;

    before(async () => {
      const expressMod = await import('express');
      const chatRouterMod = await import('../server/routes/chat.js');
      ({ modelRouter } = await import('../server/ai/modelRouter.js'));
      ({ analyticsService } = await import('../server/services/analyticsService.js'));

      origRouteAndGenerate.fn = modelRouter.routeAndGenerate;
      origTrackGeneration = analyticsService.trackGeneration;
      analyticsService.trackGeneration = async (payload) => {
        trackedGenerations.push(payload);
        return payload;
      };

      app = expressMod.default();
      app.use(expressMod.default.json());
      app.use('/api/chat', chatRouterMod.default);

      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(() => {
      modelRouter.routeAndGenerate = origRouteAndGenerate.fn;
      trackedGenerations.length = 0;
    });

    after(async () => {
      modelRouter.routeAndGenerate = origRouteAndGenerate.fn;
      analyticsService.trackGeneration = origTrackGeneration;
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('returns HTTP 400 JSON when prompt and attachments are both missing', async () => {
      const res = await originalFetch(`${baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '' })
      });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.ok(data.error);
    });

    it('sets SSE headers, streams start -> token -> metadata -> done, and persists single ok AnalyticsEvent', async () => {
      modelRouter.routeAndGenerate = async ({ onToken }) => {
        onToken?.('Hello ');
        onToken?.('SSE ');
        onToken?.('world!');
        return {
          text: 'Hello SSE world!',
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 15, completionTokens: 5, totalTokens: 20 },
          fallbackFrom: null,
          streamed: true
        };
      };

      const res = await originalFetch(`${baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Explain SSE briefly', model: 'openai' })
      });

      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type').includes('text/event-stream'));
      assert.ok(res.headers.get('cache-control').includes('no-cache'));
      assert.equal(res.headers.get('x-accel-buffering'), 'no');

      const rawBody = await res.text();
      const events = [];
      streamChatModule.parseSSEBuffer(rawBody, (event, data) => events.push({ event, data }));

      assert.equal(events[0].event, 'start');
      const tokenEvents = events.filter((e) => e.event === 'token');
      assert.deepEqual(tokenEvents.map((e) => e.data.delta), ['Hello ', 'SSE ', 'world!']);

      const metaEvent = events.find((e) => e.event === 'metadata');
      const doneEvent = events.find((e) => e.event === 'done');
      assert.ok(metaEvent);
      assert.ok(doneEvent);
      assert.equal(doneEvent.data.response, 'Hello SSE world!');
      assert.equal(doneEvent.data.provider, 'openai');
      assert.equal(doneEvent.data.model, 'gpt-4o-mini');
      assert.deepEqual(doneEvent.data.usage, { promptTokens: 15, completionTokens: 5, totalTokens: 20 });
      assert.equal(events.filter((e) => e.event === 'done' || e.event === 'error').length, 1, 'Exactly one terminal event');

      assert.equal(trackedGenerations.length, 1, 'Exactly one AnalyticsEvent per generation');
      assert.equal(trackedGenerations[0].status, 'ok');
      assert.equal(trackedGenerations[0].generationId, doneEvent.data.generationId);
      assert.equal(trackedGenerations[0].provider, 'openai');
    });

    it('aborts upstream provider on client disconnect and does NOT record cancelled stream as ok', async () => {
      let upstreamAborted = false;

      modelRouter.routeAndGenerate = async ({ signal, onToken }) => {
        onToken?.('Chunk 1 ');
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            upstreamAborted = true;
            const err = new Error('Client disconnected');
            err.code = 'ABORTED';
            err.callerAborted = true;
            reject(err);
          }, { once: true });
        });
        return { text: 'Chunk 1', provider: 'openai', model: 'gpt-4o-mini', usage: null, streamed: true };
      };

      const ac = new AbortController();
      const res = await originalFetch(`${baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Long streamed answer', model: 'openai' }),
        signal: ac.signal
      });

      const reader = res.body.getReader();
      const firstRead = await reader.read();
      assert.equal(firstRead.done, false);

      // Abort client mid-stream
      ac.abort();
      try { await reader.cancel(); } catch { /* expected */ }

      // Wait briefly for server close handler & analytics call to settle
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(upstreamAborted, true, 'Server must abort upstream provider signal on client disconnect');
      assert.equal(trackedGenerations.length, 1);
      assert.equal(trackedGenerations[0].status, 'error', 'Cancelled stream must NOT be recorded as status ok');
    });

    it('emits a single safe error event on mid-stream failure and records status error', async () => {
      modelRouter.routeAndGenerate = async ({ onToken }) => {
        onToken?.('Partial ');
        const err = new Error(`Secret leak ${FAKE_KEYS.openai}`);
        err.code = 'PROVIDER_ERROR';
        err.partialOutput = true;
        throw err;
      };

      const res = await originalFetch(`${baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Trigger failure', model: 'openai' })
      });

      const rawBody = await res.text();
      assert.equal(rawBody.includes(FAKE_KEYS.openai), false, 'SSE error must never expose secrets');

      const events = [];
      streamChatModule.parseSSEBuffer(rawBody, (event, data) => events.push({ event, data }));

      const errorEvents = events.filter((e) => e.event === 'error');
      assert.equal(errorEvents.length, 1);
      assert.equal(errorEvents[0].data.partial, true);
      assert.equal(events.filter((e) => e.event === 'done').length, 0);
      assert.equal(trackedGenerations.length, 1);
      assert.equal(trackedGenerations[0].status, 'error');
    });
  });

  describe('5. Frontend SSE client & message state helpers (src/utils/streamChat.js)', () => {
    it('parseSSEBuffer reassembles frames split across arbitrary network chunk boundaries', () => {
      const received = [];
      let buf = '';
      buf = streamChatModule.parseSSEBuffer(buf + 'event: tok', (e, d) => received.push({ e, d }));
      buf = streamChatModule.parseSSEBuffer(buf + 'en\ndata: {"delta":"Hel', (e, d) => received.push({ e, d }));
      buf = streamChatModule.parseSSEBuffer(buf + 'lo"}\n\nevent: token\r\ndata: {"delta":" world"}\r\n\r\n', (e, d) => received.push({ e, d }));

      assert.equal(buf, '');
      assert.deepEqual(received, [
        { e: 'token', d: { delta: 'Hello' } },
        { e: 'token', d: { delta: ' world' } }
      ]);
    });

    it('streamChatResponse streams tokens progressively and supports AbortController cancellation', async () => {
      const tokens = [];
      const ac = new AbortController();

      const fakeFetch = async () =>
        new Response(
          makeReadableSSEStream(
            [
              'event: start\ndata: {"generationId":"g1"}\n\n',
              'event: token\ndata: {"delta":"Chunk 1 "}\n\n',
              'event: token\ndata: {"delta":"Chunk 2"}\n\n',
              'event: done\ndata: {"response":"Chunk 1 Chunk 2","provider":"gemini"}\n\n'
            ],
            { delayMs: 5 }
          ),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );

      // Normal streaming run
      const done = await streamChatModule.streamChatResponse({
        fetchImpl: fakeFetch,
        onToken: (delta) => tokens.push(delta)
      });
      assert.deepEqual(tokens, ['Chunk 1 ', 'Chunk 2']);
      assert.equal(done.response, 'Chunk 1 Chunk 2');

      // Aborted run stops appending tokens
      const abortTokens = [];
      await assert.rejects(
        () =>
          streamChatModule.streamChatResponse({
            fetchImpl: fakeFetch,
            signal: ac.signal,
            onToken: (delta) => {
              abortTokens.push(delta);
              if (abortTokens.length === 1) ac.abort();
            }
          }),
        (err) => err.aborted === true && err.name === 'AbortError'
      );
      assert.deepEqual(abortTokens, ['Chunk 1 ']);
    });

    it('streamChatResponse falls back to /api/chat/generate when SSE is unavailable before chunks arrive', async () => {
      const calledUrls = [];
      const fakeFetch = async (url) => {
        calledUrls.push(url);
        if (url === '/api/chat/generate/stream') {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          JSON.stringify({ response: 'Fallback response', provider: 'openai', model: 'gpt-4o-mini' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const result = await streamChatModule.streamChatResponse({ fetchImpl: fakeFetch });
      assert.deepEqual(calledUrls, ['/api/chat/generate/stream', '/api/chat/generate']);
      assert.equal(result.response, 'Fallback response');
      assert.equal(result.usedFallback, true);
    });

    it('state helpers update a single assistant placeholder cleanly, preserve markdown/code, and mark stopped', () => {
      let msgs = [
        { id: 'u1', sender: 'user', message: 'Show JS code' },
        { id: 'a1', sender: 'robot', message: '__loading__', isStreaming: true, stopped: false }
      ];

      msgs = streamChatModule.appendTokenToMessage(msgs, 'a1', '```js\n');
      msgs = streamChatModule.appendTokenToMessage(msgs, 'a1', 'const x = 1;\n```');
      assert.equal(msgs.length, 2, 'Must update single assistant message, never duplicate');
      assert.equal(msgs[1].message, '```js\nconst x = 1;\n```');
      assert.equal(msgs[1].isStreaming, true);

      // Stop mid-stream preserves partial markdown
      const stoppedMsgs = streamChatModule.markMessageStopped(msgs, 'a1');
      assert.equal(stoppedMsgs[1].stopped, true);
      assert.equal(stoppedMsgs[1].isStreaming, false);
      assert.equal(stoppedMsgs[1].message, '```js\nconst x = 1;\n```');

      // Finalize completes cleanly
      const finalMsgs = streamChatModule.finalizeStreamedMessage(msgs, 'a1', msgs[1].message, {
        provider: 'openai',
        model: 'gpt-4o-mini'
      });
      assert.equal(finalMsgs[1].isStreaming, false);
      assert.equal(finalMsgs[1].provider, 'openai');
      assert.equal(finalMsgs[1].model, 'gpt-4o-mini');
    });
  });
});
