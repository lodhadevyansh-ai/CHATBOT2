import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_ERROR_TYPES,
  classifyAIError,
  createAIError,
  normalizeAIError,
  toSafeClientError
} from '../server/ai/errors.js';
import { createAttemptSignal, fetchWithTimeout } from '../server/utils/fetchWithTimeout.js';
import { loadModelConfig } from '../server/config/index.js';
import { createProviderRegistry } from '../server/ai/providerRegistry.js';
import {
  CIRCUIT_STATES,
  computeBackoffMs,
  createCircuitBreaker,
  createModelRouter
} from '../server/ai/modelRouter.js';
import { createTestAppServer } from './helpers/testServer.js';
import { disconnectDB } from '../server/db/mongo.js';

/**
 * Phase 2.5 — Uniform Error Taxonomy, AbortSignal.timeout, Bounded Retries & Client Metadata Tests
 *
 * Strictly offline and deterministic; zero live AI provider calls.
 */

describe('Phase 2.5: Error Taxonomy, AbortSignal.timeout, Bounded Retries & Client Metadata', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('Uniform error taxonomy (server/ai/errors.js)', () => {
    it('classifies auth, quota, unavailable, timeout, and bad-request accurately', () => {
      const auth = classifyAIError({ status: 401 });
      assert.equal(auth.type, AI_ERROR_TYPES.AUTH);
      assert.equal(auth.retryable, false);
      assert.equal(auth.tripsCircuit, false);

      const quota = classifyAIError({ status: 429 });
      assert.equal(quota.type, AI_ERROR_TYPES.QUOTA);
      assert.equal(quota.retryable, true);
      assert.equal(quota.tripsCircuit, true);

      const timeout = classifyAIError(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
      assert.equal(timeout.type, AI_ERROR_TYPES.TIMEOUT);
      assert.equal(timeout.retryable, true);
      assert.equal(timeout.tripsCircuit, true);

      const callerAbort = classifyAIError(
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
        { callerAborted: true }
      );
      assert.equal(callerAbort.type, AI_ERROR_TYPES.TIMEOUT);
      assert.equal(callerAbort.retryable, false);
      assert.equal(callerAbort.tripsCircuit, false);

      const badReq = classifyAIError({ code: 'CAPABILITY_NOT_SUPPORTED', status: 400 });
      assert.equal(badReq.type, AI_ERROR_TYPES.BAD_REQUEST);
      assert.equal(badReq.retryable, false);
      assert.equal(badReq.tripsCircuit, false);

      const unavail = classifyAIError({ status: 503 });
      assert.equal(unavail.type, AI_ERROR_TYPES.UNAVAILABLE);
      assert.equal(unavail.retryable, true);
      assert.equal(unavail.tripsCircuit, true);

      const circuitOpen = classifyAIError({ code: 'CIRCUIT_OPEN', status: 503 });
      assert.equal(circuitOpen.type, AI_ERROR_TYPES.UNAVAILABLE);
      assert.equal(circuitOpen.retryable, false);
      assert.equal(circuitOpen.tripsCircuit, false);
    });

    it('redacts secrets in normalizeAIError and returns safe client errors without stack traces', () => {
      const secret = 'sk-super-secret-phase25-key';
      const raw = new Error(`Upstream failed for key ${secret}`);
      raw.status = 401;

      const normalized = normalizeAIError(raw, { provider: 'openai', secret });
      assert.equal(normalized.type, AI_ERROR_TYPES.AUTH);
      assert.equal(normalized.message.includes(secret), false);
      assert.ok(normalized.message.includes('[REDACTED]'));

      const safe = toSafeClientError(normalized);
      assert.equal(safe.type, AI_ERROR_TYPES.AUTH);
      assert.equal(safe.message.includes(secret), false);
      assert.equal(safe.stack, undefined);
    });
  });

  describe('Per-attempt timeout via AbortSignal.timeout (server/utils/fetchWithTimeout.js)', () => {
    it('aborts hanging fetch on timeoutMs and respects external AbortSignal', async () => {
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });

      await assert.rejects(
        () => fetchWithTimeout('https://example.test/slow', {}, 25),
        (err) => err.name === 'TimeoutError' || err.name === 'AbortError'
      );

      // External caller abort fires immediately
      const ac = new AbortController();
      const combined = createAttemptSignal(5000, ac.signal);
      assert.equal(combined.aborted, false);
      ac.abort(new Error('user-cancelled'));
      assert.equal(combined.aborted, true);
    });
  });

  describe('Bounded retries with exponential backoff (server/ai/modelRouter.js)', () => {
    it('computes capped exponential backoff and respects capped retryAfterMs', () => {
      assert.equal(computeBackoffMs(0, { baseBackoffMs: 100, maxBackoffMs: 500 }), 100);
      assert.equal(computeBackoffMs(1, { baseBackoffMs: 100, maxBackoffMs: 500 }), 200);
      assert.equal(computeBackoffMs(4, { baseBackoffMs: 100, maxBackoffMs: 500 }), 500);
      assert.equal(computeBackoffMs(0, { baseBackoffMs: 100, maxBackoffMs: 500, retryAfterMs: 250 }), 250);
      assert.equal(computeBackoffMs(0, { baseBackoffMs: 100, maxBackoffMs: 500, retryAfterMs: 9999 }), 500);
    });

    it('retries transient quota/503 errors up to maxRetries, passes per-attempt AbortSignal, and recovers cleanly', async () => {
      const registry = createProviderRegistry();
      const delays = [];
      let attempts = 0;
      let receivedSignal = false;

      registry.register({
        id: 'gemini',
        isConfigured: () => true,
        async generate(req) {
          attempts += 1;
          receivedSignal = Boolean(req.signal);
          if (attempts === 1) {
            throw createAIError('gemini', 'Rate limited', { status: 429, code: 'RATE_LIMIT', retryAfterMs: 50 });
          }
          return {
            text: 'Recovered on retry',
            usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
            provider: 'gemini',
            model: 'gemini-3.6-flash'
          };
        }
      });

      const breaker = createCircuitBreaker({ failureThreshold: 2 });
      const router = createModelRouter({
        registry,
        modelConfig: loadModelConfig(),
        circuitBreaker: breaker,
        maxRetries: 2,
        baseBackoffMs: 25,
        maxBackoffMs: 200,
        attemptTimeoutMs: 5000,
        sleep: async (ms) => {
          delays.push(ms);
        }
      });

      const res = await router.routeAndGenerate({
        requestedModel: 'gemini',
        messages: [{ role: 'user', content: 'hi' }]
      });

      assert.equal(res.text, 'Recovered on retry');
      assert.equal(res.provider, 'gemini');
      assert.equal(res.model, 'gemini-3.6-flash');
      assert.equal(res.fallbackFrom, null);
      assert.deepEqual(res.usage, { promptTokens: 8, completionTokens: 4, totalTokens: 12 });
      assert.equal(attempts, 2);
      assert.equal(receivedSignal, true);
      assert.deepEqual(delays, [50]);
      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.CLOSED);
      assert.equal(breaker.getState('gemini').consecutiveFailures, 0);
    });

    it('does NOT retry auth (401) errors and falls back to secondary provider with fallbackFrom after bounded retries exhaust', async () => {
      const registry = createProviderRegistry();
      let geminiAttempts = 0;
      let openaiAttempts = 0;

      registry.register({
        id: 'gemini',
        isConfigured: () => true,
        async generate() {
          geminiAttempts += 1;
          throw createAIError('gemini', 'Invalid API key', { status: 401, code: 'AUTH_ERROR' });
        }
      });
      registry.register({
        id: 'openai',
        isConfigured: () => true,
        async generate() {
          openaiAttempts += 1;
          return {
            text: 'Served by OpenAI fallback',
            usage: { promptTokens: 11, completionTokens: 6, totalTokens: 17 },
            provider: 'openai',
            model: 'gpt-4o-mini'
          };
        }
      });

      const router = createModelRouter({
        registry,
        modelConfig: loadModelConfig(),
        circuitBreaker: createCircuitBreaker(),
        maxRetries: 2,
        sleep: async () => {}
      });

      const res = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'hello' }]
      });

      assert.equal(geminiAttempts, 1, 'Non-retryable 401 auth error must not be retried');
      assert.equal(openaiAttempts, 1);
      assert.equal(res.provider, 'openai');
      assert.equal(res.model, 'gpt-4o-mini');
      assert.equal(res.fallbackFrom, 'gemini');
      assert.deepEqual(res.usage, { promptTokens: 11, completionTokens: 6, totalTokens: 17 });
    });
  });

  describe('Client response contract (POST /api/chat/generate)', () => {
    it('returns { provider, model, usage, fallbackFrom } alongside existing fields', async () => {
      const { providerRegistry } = await import('../server/ai/providerRegistry.js');
      const openaiAdapter = providerRegistry.get('openai');
      const origGen = openaiAdapter.generate;
      const origCfg = openaiAdapter.isConfigured;
      openaiAdapter.isConfigured = () => true;
      openaiAdapter.generate = async () => ({
        text: 'The result is 42.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
      });

      const srv = await createTestAppServer({ connectMongo: false });
      try {
        const res = await srv.request('POST', '/api/chat/generate', {
          body: { prompt: 'calculate 12 + 30', model: 'gpt-4o-mini', provider: 'openai' }
        });
        assert.equal(res.status, 200);
        assert.ok(typeof res.data.response === 'string' && res.data.response.includes('42'));
        assert.ok(Array.isArray(res.data.newMemories));
        assert.equal(typeof res.data.totalMemoriesCount, 'number');
        assert.equal(res.data.provider, 'openai');
        assert.equal(res.data.model, 'gpt-4o-mini');
        assert.deepEqual(res.data.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
        assert.equal(res.data.fallbackFrom, null);
      } finally {
        openaiAdapter.generate = origGen;
        openaiAdapter.isConfigured = origCfg;
        await srv.close();
        await disconnectDB();
      }
    });
  });
});
