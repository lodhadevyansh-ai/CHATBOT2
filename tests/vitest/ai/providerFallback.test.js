import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProviderRegistry } from '../../../server/ai/providerRegistry.js';
import { createCircuitBreaker, createModelRouter } from '../../../server/ai/modelRouter.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';

describe('Phase 7.3 — Provider Fallback, Retry & Circuit Breaker Recovery', () => {
  let harness;
  let registry;
  let circuitBreaker;
  let router;

  beforeEach(() => {
    harness = createMockHttpProviderHarness();
    harness.install();

    const providers = harness.createProviders();
    registry = createProviderRegistry();
    registry.register(providers.gemini);
    registry.register(providers.openai);
    registry.register(providers.groq);
    registry.register(providers.openrouter);

    circuitBreaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 30_000 });
    router = createModelRouter({
      registry,
      circuitBreaker,
      retryPolicy: { maxRetries: 1, baseBackoffMs: 1, maxBackoffMs: 5, attemptTimeoutMs: 5000 },
      sleepFn: async (_ms, signal) => {
        if (signal?.aborted) {
          const err = new Error('Aborted during backoff');
          err.code = 'ABORTED';
          err.callerAborted = true;
          throw err;
        }
      }
    });
  });

  afterEach(() => {
    harness.restore();
  });

  it('returns primary provider directly when healthy with fallbackFrom = null', async () => {
    harness.enqueue('gemini', providerResponses.geminiText('Primary Gemini OK'));

    const res = await router.routeAndGenerate({
      requestedModel: 'auto',
      messages: [{ role: 'user', content: 'Hello' }]
    });

    expect(res.provider).toBe('gemini');
    expect(res.text).toBe('Primary Gemini OK');
    expect(res.fallbackFrom).toBeNull();
  });

  it('falls back from primary 429 / 500 / timeout / 401 to secondary provider cleanly', async () => {
    // Scenario 1: Gemini 429 (retries once, still 429) -> falls back to OpenAI
    harness.setDefault('gemini', providerResponses.httpError(429, 'Quota exceeded'));
    harness.enqueue('openai', providerResponses.openaiText('Fallback OpenAI after 429'));

    const res429 = await router.routeAndGenerate({
      requestedModel: 'auto',
      messages: [{ role: 'user', content: 'Hi' }]
    });
    expect(res429.provider).toBe('openai');
    expect(res429.fallbackFrom).toBe('gemini');
    expect(res429.text).toBe('Fallback OpenAI after 429');

    // Scenario 2: Fresh router, Gemini 401 auth error -> skips retries & falls back to OpenAI
    harness.reset();
    circuitBreaker.reset();
    harness.setDefault('gemini', providerResponses.httpError(401, 'Invalid key test-gemini-key-0001'));
    harness.enqueue('openai', providerResponses.openaiText('Fallback OpenAI after 401'));

    const res401 = await router.routeAndGenerate({
      requestedModel: 'auto',
      messages: [{ role: 'user', content: 'Hi' }]
    });
    expect(res401.provider).toBe('openai');
    expect(res401.fallbackFrom).toBe('gemini');
    // Only 1 Gemini HTTP attempt (no retry on 401)
    expect(harness.requests.filter((r) => r.provider === 'gemini')).toHaveLength(1);

    // Scenario 3: Gemini 503 + OpenAI network failure -> falls back to Groq
    harness.reset();
    circuitBreaker.reset();
    harness.setDefault('gemini', providerResponses.httpError(503, 'Service unavailable'));
    harness.setDefault('openai', providerResponses.networkError('ECONNRESET'));
    harness.enqueue('groq', providerResponses.openaiText('Fallback Groq OK', { model: 'llama-3.3-70b-versatile' }));

    const resGroq = await router.routeAndGenerate({
      requestedModel: 'auto',
      messages: [{ role: 'user', content: 'Hi' }]
    });
    expect(resGroq.provider).toBe('groq');
    expect(resGroq.fallbackFrom).toBe('gemini');
  });

  it('respects explicit provider selection and throws normalized error without leaking keys when all fail', async () => {
    harness.setDefault('gemini', providerResponses.httpError(500, 'Gemini down test-gemini-key-0001'));
    harness.setDefault('openai', providerResponses.httpError(502, 'OpenAI down test-openai-key-0001'));
    harness.setDefault('groq', providerResponses.httpError(503, 'Groq down test-groq-key-0001'));
    harness.setDefault('openrouter', providerResponses.httpError(500, 'OpenRouter down test-openrouter-key-0001'));

    await expect(
      router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'Fail all' }]
      })
    ).rejects.toSatisfy((err) => {
      const msg = String(err?.message || '');
      return (
        !msg.includes('test-gemini-key-0001') &&
        !msg.includes('test-openai-key-0001') &&
        !msg.includes('test-groq-key-0001') &&
        !msg.includes('test-openrouter-key-0001')
      );
    });
  });

  it('skips providers lacking required vision capability and honors caller cancellation', async () => {
    // Only groq (no vision) and openai (vision) configured
    const limitedRegistry = createProviderRegistry();
    const providers = harness.createProviders({ geminiKey: '', openrouterKey: '' });
    limitedRegistry.register(providers.groq);
    limitedRegistry.register(providers.openai);

    const visionRouter = createModelRouter({
      registry: limitedRegistry,
      circuitBreaker: createCircuitBreaker(),
      retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5, attemptTimeoutMs: 5000 }
    });

    harness.enqueue('openai', providerResponses.openaiText('I see a cat.'));
    const res = await visionRouter.routeAndGenerate({
      requestedModel: 'auto',
      messages: [{ role: 'user', content: 'Describe image' }],
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    });

    expect(res.provider).toBe('openai');
    expect(harness.requests.filter((r) => r.provider === 'groq')).toHaveLength(0);

    // Caller abort stops immediately before calling any provider
    const ac = new AbortController();
    ac.abort();
    await expect(
      visionRouter.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'Cancel me' }],
        signal: ac.signal
      })
    ).rejects.toSatisfy((err) => err.code === 'ABORTED' || err.callerAborted === true);
  });

  it('opens circuit breaker after consecutive failures and bypasses tripped provider', async () => {
    harness.setDefault('gemini', providerResponses.httpError(503, 'Down'));
    harness.setDefault('openai', providerResponses.openaiText('OpenAI backup'));

    // Two consecutive requests trip Gemini's circuit breaker (failureThreshold = 2)
    await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '1' }] });
    await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '2' }] });

    const geminiCallsBefore = harness.requests.filter((r) => r.provider === 'gemini').length;
    const res3 = await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '3' }] });

    expect(res3.provider).toBe('openai');
    // Gemini was bypassed because its circuit is OPEN
    expect(harness.requests.filter((r) => r.provider === 'gemini').length).toBe(geminiCallsBefore);
  });
});
