import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadModelConfig } from '../server/config/index.js';
import { createProviderRegistry } from '../server/ai/providerRegistry.js';
import { createProviderError } from '../server/ai/providers/base.js';
import {
  CIRCUIT_STATES,
  createCircuitBreaker,
  createModelRouter
} from '../server/ai/modelRouter.js';

/**
 * Phase 2.4 — Model Router, Capability-Aware Routing & Circuit Breaker Tests
 *
 * Deterministic, offline tests using isolated fake providers and injected clocks.
 * Zero real API calls, zero shared mutable state across tests.
 */

function makeFakeProvider(id, { configured = true, handler = null } = {}) {
  const calls = [];
  return {
    id,
    calls,
    isConfigured: () => configured,
    async generate(req) {
      calls.push(req);
      if (handler) {
        return handler(req, calls.length);
      }
      return {
        text: `reply from ${id}`,
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        provider: id,
        model: `${id}-default`
      };
    }
  };
}

function buildTestRouter({ providers = {}, failureThreshold = 3, cooldownMs = 30_000, clock = () => 1000 } = {}) {
  const registry = createProviderRegistry();
  const modelConfig = loadModelConfig();
  const created = {};

  for (const id of ['gemini', 'openai', 'groq', 'openrouter']) {
    const p = makeFakeProvider(id, providers[id] || {});
    registry.register(p);
    created[id] = p;
  }

  const breaker = createCircuitBreaker({ failureThreshold, cooldownMs, now: clock });
  const router = createModelRouter({ registry, modelConfig, circuitBreaker: breaker, maxRetries: 0 });
  return { router, breaker, providers: created };
}

describe('Phase 2.4: Model Router, Capability-Aware Routing & Circuit Breaker', () => {
  describe('Explicit model and provider selection', () => {
    it('routes explicitly to gemini, openai, groq, openrouter (and copilot alias), and specific model IDs', async () => {
      const { router, providers } = buildTestRouter();

      const rGem = await router.routeAndGenerate({ requestedModel: 'gemini', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rGem.provider, 'gemini');
      assert.equal(providers.gemini.calls.length, 1);

      const rOai = await router.routeAndGenerate({ requestedModel: 'openai', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rOai.provider, 'openai');

      const rGroq = await router.routeAndGenerate({ requestedModel: 'groq', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rGroq.provider, 'groq');

      const rOr = await router.routeAndGenerate({ requestedModel: 'openrouter', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rOr.provider, 'openrouter');

      const rCopilot = await router.routeAndGenerate({ requestedModel: 'copilot', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rCopilot.provider, 'openrouter');

      const rModelId = await router.routeAndGenerate({ requestedModel: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(rModelId.provider, 'openai');
    });

    it('rejects invalid model selection with a safe INVALID_MODEL error', async () => {
      const { router } = buildTestRouter();
      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'nonexistent-model-xyz', messages: [] }),
        (err) => err.code === 'INVALID_MODEL' && err.status === 400
      );
    });

    it('never silently switches providers when an explicitly selected provider fails or is unconfigured', async () => {
      const { router, providers } = buildTestRouter({
        providers: {
          openai: {
            handler: () => {
              throw createProviderError('openai', 'OpenAI upstream 503', { status: 503, code: 'PROVIDER_ERROR' });
            }
          }
        }
      });

      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'openai', messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err.provider === 'openai' && err.status === 503
      );
      assert.equal(providers.openai.calls.length, 1);
      assert.equal(providers.gemini.calls.length, 0);
      assert.equal(providers.groq.calls.length, 0);
      assert.equal(providers.openrouter.calls.length, 0);

      // Unconfigured explicit provider returns PROVIDER_UNAVAILABLE without switching
      const { router: r2, providers: p2 } = buildTestRouter({
        providers: { groq: { configured: false } }
      });
      await assert.rejects(
        () => r2.routeAndGenerate({ requestedModel: 'groq', messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err.code === 'PROVIDER_UNAVAILABLE'
      );
      assert.equal(p2.gemini.calls.length, 0);
    });
  });

  describe('Automatic routing and fallback order', () => {
    it('selects healthy primary provider in auto mode and falls back in configured order on failure', async () => {
      const { router, providers } = buildTestRouter({
        providers: {
          gemini: {
            handler: () => {
              throw createProviderError('gemini', 'Rate limited', { status: 429, code: 'RATE_LIMIT' });
            }
          }
        }
      });

      const res = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'hello' }]
      });
      assert.equal(res.provider, 'openai');
      assert.equal(res.fallbackFrom, 'gemini');
      assert.equal(providers.gemini.calls.length, 1);
      assert.equal(providers.openai.calls.length, 1);
      assert.equal(providers.groq.calls.length, 0);
    });

    it('handles no eligible providers safely with NO_ELIGIBLE_PROVIDER', async () => {
      const { router } = buildTestRouter({
        providers: {
          gemini: { configured: false },
          openai: { configured: false },
          groq: { configured: false },
          openrouter: { configured: false }
        }
      });

      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: 'hello' }] }),
        (err) => err.code === 'NO_ELIGIBLE_PROVIDER' && err.status === 503
      );
    });
  });

  describe('Capability-aware routing (vision, search, longContext)', () => {
    it('routes image requests only to vision-capable providers and excludes text-only providers (groq, openrouter)', async () => {
      const sampleImage = [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }];

      // Explicit text-only provider with images -> rejected cleanly (never sent to Groq)
      const { router, providers } = buildTestRouter();
      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'groq', messages: [{ role: 'user', content: 'describe' }], images: sampleImage }),
        (err) => err.code === 'CAPABILITY_NOT_SUPPORTED'
      );
      assert.equal(providers.groq.calls.length, 0);

      // Auto mode with Gemini unconfigured -> selects OpenAI (vision-capable), never Groq/OpenRouter
      const { router: r2, providers: p2 } = buildTestRouter({
        providers: { gemini: { configured: false } }
      });
      const res = await r2.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'describe' }],
        images: sampleImage
      });
      assert.equal(res.provider, 'openai');
      assert.equal(p2.groq.calls.length, 0);
      assert.equal(p2.openrouter.calls.length, 0);

      // Auto mode when no vision-capable provider is available -> safe NO_ELIGIBLE_PROVIDER error
      const { router: r3, providers: p3 } = buildTestRouter({
        providers: { gemini: { configured: false }, openai: { configured: false } }
      });
      await assert.rejects(
        () => r3.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: 'describe' }], images: sampleImage }),
        (err) => err.code === 'NO_ELIGIBLE_PROVIDER' && /vision\/image/i.test(err.message)
      );
      assert.equal(p3.groq.calls.length, 0);
      assert.equal(p3.openrouter.calls.length, 0);
    });

    it('respects search grounding capability and rejects search requests on non-search providers', async () => {
      const { router, providers } = buildTestRouter();

      const autoSearch = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'latest news' }],
        requiresSearch: true
      });
      assert.equal(autoSearch.provider, 'gemini');

      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'openai', messages: [{ role: 'user', content: 'news' }], requiresSearch: true }),
        (err) => err.code === 'CAPABILITY_NOT_SUPPORTED'
      );
      assert.equal(providers.openai.calls.length, 0);
    });

    it('respects longContext capability and maxContextTokens limits', async () => {
      const { router, providers } = buildTestRouter({
        providers: { gemini: { configured: false } }
      });

      // 60,000 tokens exceeds Groq/OpenRouter (32,768) -> selects OpenAI (128,000)
      const res = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: 'analyze long doc' }],
        requiresLongContext: true,
        estimatedTokens: 60_000
      });
      assert.equal(res.provider, 'openai');
      assert.equal(providers.groq.calls.length, 0);

      // Explicit Groq with 60,000 tokens -> rejected cleanly
      await assert.rejects(
        () => router.routeAndGenerate({ requestedModel: 'groq', messages: [{ role: 'user', content: 'hi' }], estimatedTokens: 60_000 }),
        (err) => err.code === 'CAPABILITY_NOT_SUPPORTED'
      );
      assert.equal(providers.groq.calls.length, 0);
    });
  });

  describe('Provider health tracking (Circuit Breaker)', () => {
    it('starts CLOSED, opens after threshold, skips OPEN provider, transitions to HALF_OPEN after cooldown, and recovers on probe success', async () => {
      let currentTime = 1_000;
      let geminiShouldFail = true;

      const { router, breaker, providers } = buildTestRouter({
        failureThreshold: 2,
        cooldownMs: 10_000,
        clock: () => currentTime,
        providers: {
          gemini: {
            handler: () => {
              if (geminiShouldFail) {
                throw createProviderError('gemini', 'Upstream 503', { status: 503, code: 'PROVIDER_ERROR' });
              }
              return { text: 'gemini recovered', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, provider: 'gemini', model: 'gemini-3.6-flash' };
            }
          }
        }
      });

      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.CLOSED);

      // Failure 1 -> falls back to openai, circuit still CLOSED
      const r1 = await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '1' }] });
      assert.equal(r1.provider, 'openai');
      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.CLOSED);

      // Failure 2 -> hits threshold (2), circuit transitions to OPEN
      const r2 = await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '2' }] });
      assert.equal(r2.provider, 'openai');
      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.OPEN);
      assert.equal(providers.gemini.calls.length, 2);

      // While OPEN (before cooldown) -> gemini is skipped completely!
      currentTime += 5_000;
      const r3 = await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '3' }] });
      assert.equal(r3.provider, 'openai');
      assert.equal(providers.gemini.calls.length, 2, 'OPEN provider must be skipped without invoking adapter');

      // Advance past cooldown -> transitions to HALF_OPEN, probe succeeds -> CLOSED
      currentTime += 6_000;
      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.HALF_OPEN);
      geminiShouldFail = false;

      const r4 = await router.routeAndGenerate({ requestedModel: 'auto', messages: [{ role: 'user', content: '4' }] });
      assert.equal(r4.provider, 'gemini');
      assert.equal(r4.text, 'gemini recovered');
      assert.equal(breaker.getState('gemini').state, CIRCUIT_STATES.CLOSED);
      assert.equal(breaker.getState('gemini').consecutiveFailures, 0);
    });

    it('reopens circuit on failed HALF_OPEN probe and prevents concurrent probes', async () => {
      let currentTime = 10_000;
      const breaker = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: () => currentTime });

      breaker.recordFailure('openai', createProviderError('openai', 'Timeout', { code: 'TIMEOUT' }));
      assert.equal(breaker.getState('openai').state, CIRCUIT_STATES.OPEN);

      // Advance past cooldown -> 1st canAttempt gets probe lock; 2nd concurrent attempt is blocked
      currentTime += 6_000;
      const probe1 = breaker.canAttempt('openai');
      const probe2 = breaker.canAttempt('openai');
      assert.equal(probe1.allowed, true);
      assert.equal(probe1.isProbe, true);
      assert.equal(probe2.allowed, false, 'Concurrent requests must not trigger unlimited probes');

      // Failed probe reopens the circuit with fresh cooldown
      breaker.recordFailure('openai', createProviderError('openai', 'Still down', { status: 503 }));
      assert.equal(breaker.getState('openai').state, CIRCUIT_STATES.OPEN);
      currentTime += 1_000;
      assert.equal(breaker.canAttempt('openai').allowed, false);
    });

    it('does NOT open circuit on 401 authentication errors and resets failure counts on success', () => {
      const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000 });

      // Repeated 401 auth errors must NOT trip circuit breaker
      breaker.recordFailure('groq', createProviderError('groq', 'Invalid API key', { status: 401, code: 'AUTH_ERROR' }));
      breaker.recordFailure('groq', createProviderError('groq', 'Invalid API key', { status: 401, code: 'AUTH_ERROR' }));
      breaker.recordFailure('groq', createProviderError('groq', 'Invalid API key', { status: 401, code: 'AUTH_ERROR' }));
      assert.equal(breaker.getState('groq').state, CIRCUIT_STATES.CLOSED);
      assert.equal(breaker.getState('groq').consecutiveFailures, 0);

      // One transient failure followed by success resets consecutiveFailures
      breaker.recordFailure('groq', createProviderError('groq', 'Rate limited', { status: 429, code: 'RATE_LIMIT' }));
      assert.equal(breaker.getState('groq').consecutiveFailures, 1);
      breaker.recordSuccess('groq');
      assert.equal(breaker.getState('groq').consecutiveFailures, 0);
      assert.equal(breaker.getState('groq').state, CIRCUIT_STATES.CLOSED);
    });
  });
});
