import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createProviderRegistry } from '../../../server/ai/providerRegistry.js';
import { createCircuitBreaker, createModelRouter } from '../../../server/ai/modelRouter.js';
import { agentProfileRegistry } from '../../../server/agents/profiles/index.js';
import { runDeepResearch } from '../../../server/agents/deepResearch/index.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';
import { createSecurityTestContext } from '../security/securityHelpers.js';

describe('Phase 7.3 — Specialized Agents & Deep Research Integration Tests', () => {
  let ctx;
  let harness;
  let router;

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
  });

  beforeEach(async () => {
    await ctx.reset();
    harness = createMockHttpProviderHarness();
    harness.install();

    const providers = harness.createProviders();
    const providerReg = createProviderRegistry();
    providerReg.register(providers.openai);

    router = createModelRouter({
      registry: providerReg,
      circuitBreaker: createCircuitBreaker(),
      retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5, attemptTimeoutMs: 5000 }
    });
  });

  afterEach(() => {
    harness.restore();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('exposes specialized agent profiles (general, coding, document, research) via registry and GET /api/chat/profiles', async () => {
    const res = await ctx.agent.get('/api/chat/profiles');
    expect(res.status).toBe(200);
    const ids = res.body.profiles.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['general', 'coding', 'document', 'research']));

    const coding = agentProfileRegistry.resolve('coding');
    const document = agentProfileRegistry.resolve('document');
    const research = agentProfileRegistry.resolve('research');
    expect(coding.ok && document.ok && research.ok).toBe(true);
    expect(agentProfileRegistry.resolve('unknown_profile').ok).toBe(false);
  });

  it('executes bounded Deep Research end-to-end with mocked search/fetch/LLM, tolerates partial fetch failure, and validates citations', async () => {
    // 1. Planner JSON response
    // 2. Source summarizer JSON response (for the 1 surviving source)
    // 3. Final synthesizer response referencing [1]
    harness.enqueue(
      'openai',
      providerResponses.openaiText(JSON.stringify({ queries: ['vitest testing benefits'] })),
      providerResponses.openaiText(
        JSON.stringify({
          summary: 'Vitest provides fast native ESM execution and Vite integration.',
          keyPoints: ['Native ESM support', 'Fast HMR test execution']
        })
      ),
      providerResponses.openaiText(
        'Vitest improves JavaScript testing speed through native ESM execution and Vite integration [1].'
      )
    );

    const events = [];
    const mockSearchFn = async () => ({
      results: [
        { title: 'Vitest Docs', url: 'https://vitest.dev/guide/', snippet: 'Fast Vite-native unit testing' },
        { title: 'Broken Source', url: 'https://broken.example.com/404', snippet: 'Will fail fetch' }
      ]
    });

    const mockFetchFn = async (url) => {
      if (url.includes('broken.example.com')) {
        return { ok: false, error: 'HTTP 404 Not Found' };
      }
      return {
        ok: true,
        url,
        status: 200,
        contentType: 'text/html',
        body: '<html><head><title>Vitest Docs</title></head><body><main><p>Vitest provides fast native ESM execution and Vite integration for modern apps.</p></main></body></html>'
      };
    };

    const result = await runDeepResearch({
      question: 'Why use Vitest for modern web apps?',
      userId: 'user-research-1',
      isGuest: false,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4o-mini',
      router,
      searchFn: mockSearchFn,
      fetchFn: mockFetchFn,
      onResearchEvent: (evt) => events.push(evt)
    });

    expect(result.text).toContain('Vitest');
    expect(result.citations.length).toBeGreaterThanOrEqual(1);
    expect(result.citations[0].url).toBe('https://vitest.dev/guide');
    expect(events.length).toBeGreaterThan(0);
  });

  it('cancels Deep Research cleanly when AbortController is aborted', async () => {
    const ac = new AbortController();
    ac.abort();

    await expect(
      runDeepResearch({
        question: 'Cancelled research query',
        userId: 'user-research-2',
        isGuest: false,
        requestedProvider: 'openai',
        requestedModel: 'gpt-4o-mini',
        router,
        signal: ac.signal,
        searchFn: async () => ({ results: [] }),
        fetchFn: async () => ({ ok: false, error: 'aborted' })
      })
    ).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
