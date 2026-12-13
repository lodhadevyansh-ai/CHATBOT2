import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/**
 * Phase 2.6 — Persistent AI Usage, Provider, Latency & Fallback Analytics Tests
 *
 * Uses the existing ephemeral MongoDB test infrastructure and mocked HTTP
 * (globalThis.fetch) with synthetic test-only keys. Zero real AI calls or credits.
 */

const FAKE_KEYS = {
  GEMINI_API_KEY: 'test-p26-gemini-key-not-real-0001',
  OPENAI_API_KEY: 'sk-test-p26-openai-key-not-real-0002'
};

function makeJsonResponse(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers })
  });
}

describe('Phase 2.6: Persistent AI Usage, Provider, Latency & Fallback Analytics', () => {
  let srv;
  let mongo;
  let disconnectDB;
  let resetAllRateLimiters;
  let AnalyticsEvent;
  let AnalyticsEventRepo;
  let Message;
  let MessageRepo;
  let analyticsService;
  let aggregateAnalyticsEvents;
  let modelRouter;

  let userAToken;
  let userAId;
  let userBToken;
  let userBId;
  let adminToken;
  let savedEnv;
  let originalFetch;

  before(async () => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      ADMIN_EMAILS: process.env.ADMIN_EMAILS,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY
    };

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-key-at-least-32-chars-0123456789';
    process.env.ADMIN_EMAILS = 'admin@example.com';
    process.env.GEMINI_API_KEY = FAKE_KEYS.GEMINI_API_KEY;
    process.env.OPENAI_API_KEY = FAKE_KEYS.OPENAI_API_KEY;
    process.env.GROQ_API_KEY = '';
    process.env.OPENROUTER_API_KEY = '';

    // If running standalone outside tests/run-tests.js, spin up ephemeral MongoDB
    if (!process.env.MONGODB_URI) {
      const { startEphemeralMongo } = await import('./helpers/ephemeralMongo.js');
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [
      testServerMod,
      mongoMod,
      rateLimitMod,
      aeModelMod,
      aeRepoMod,
      msgModelMod,
      msgRepoMod,
      analyticsSvcMod,
      routerMod
    ] = await Promise.all([
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/models/AnalyticsEvent.js'),
      import('../server/repositories/AnalyticsEventRepo.js'),
      import('../server/models/Message.js'),
      import('../server/repositories/MessageRepo.js'),
      import('../server/services/analyticsService.js'),
      import('../server/ai/modelRouter.js')
    ]);

    disconnectDB = mongoMod.disconnectDB;
    resetAllRateLimiters = rateLimitMod.resetAllRateLimiters;
    AnalyticsEvent = aeModelMod.default;
    AnalyticsEventRepo = aeRepoMod.AnalyticsEventRepo;
    Message = msgModelMod.default;
    MessageRepo = msgRepoMod.MessageRepo;
    analyticsService = analyticsSvcMod.analyticsService;
    aggregateAnalyticsEvents = analyticsSvcMod.aggregateAnalyticsEvents;
    modelRouter = routerMod.modelRouter;

    resetAllRateLimiters();
    srv = await testServerMod.createTestAppServer();
    await Promise.all([AnalyticsEvent.syncIndexes(), Message.syncIndexes()]);

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p26_user_a', email: 'p26a@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p26_user_b', email: 'p26b@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userBToken = resB.data.token;
    userBId = resB.data.user.id;

    const resAdmin = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p26_admin', email: 'admin@example.com', password: 'AdminPassword123!' }
    });
    assert.equal(resAdmin.status, 201);
    adminToken = resAdmin.data.token;
  });

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    resetAllRateLimiters();
    modelRouter.circuitBreaker.reset();
    await AnalyticsEventRepo.deleteAll();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  after(async () => {
    try {
      const User = (await import('../server/models/User.js')).default;
      const Conversation = (await import('../server/models/Conversation.js')).default;
      const testUserIds = [userAId, userBId].filter(Boolean).map((id) => new mongoose.Types.ObjectId(id));
      await AnalyticsEventRepo.deleteAll();
      if (testUserIds.length > 0) {
        await Message.deleteMany({ userId: mongoose.trusted({ $in: testUserIds }) });
        await Conversation.deleteMany({ userId: mongoose.trusted({ $in: testUserIds }) });
      }
      await User.deleteMany({ email: mongoose.trusted({ $in: ['p26a@example.com', 'p26b@example.com', 'admin@example.com'] }) });
    } catch {
      // Ignore cleanup errors if DB already closed
    }
    await srv.close();
    await disconnectDB();
    if (mongo) {
      await mongo.stop();
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function mockProviderFetch(handler) {
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
        return originalFetch(input, init);
      }
      return handler(url, init);
    };
  }

  it('A & C. Usage persistence & message integration: stores actual provider/model, tokens, latency, and attaches usage to assistant message without duplicates', async () => {
    // Create a conversation for User A
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Phase 2.6 Usage Chat' }
    });
    assert.equal(convRes.status, 201);
    const convId = convRes.data.conversation.id;

    mockProviderFetch((url) => {
      assert.ok(url.includes('generativelanguage.googleapis.com'));
      return makeJsonResponse(200, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer with token counts.' }] } }],
        usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15, totalTokenCount: 40 }
      });
    });

    const genRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: {
        prompt: 'Explain recursion cleanly',
        model: 'auto',
        conversationId: convId
      }
    });

    assert.equal(genRes.status, 200);
    assert.equal(genRes.data.response, 'Gemini answer with token counts.');
    assert.equal(genRes.data.provider, 'gemini');
    assert.equal(genRes.data.model, 'gemini-3.6-flash');
    assert.deepEqual(genRes.data.usage, { promptTokens: 25, completionTokens: 15, totalTokens: 40 });
    assert.equal(genRes.data.fallbackFrom, null);
    assert.ok(typeof genRes.data.latencyMs === 'number' && genRes.data.latencyMs >= 0);
    assert.ok(genRes.data.generationId);
    assert.ok(genRes.data.messageId);

    // Verify exactly 2 messages (1 user + 1 assistant, zero duplicates) and usage attached to assistant only
    const msgs = await MessageRepo.listByConversationForUser(convId, userAId);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].usage, null);
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(msgs[1]._id.toString(), genRes.data.messageId);
    assert.equal(msgs[1].provider, 'gemini');
    assert.equal(msgs[1].model, 'gemini-3.6-flash');
    assert.equal(msgs[1].fallbackFrom, null);
    assert.equal(msgs[1].generationId, genRes.data.generationId);
    assert.deepEqual(msgs[1].usage, { prompt: 25, completion: 15, total: 40 });

    // Verify exactly 1 AnalyticsEvent persisted with matching generationId, messageId, and usage
    const ev = await AnalyticsEventRepo.findByGenerationId(genRes.data.generationId);
    assert.ok(ev);
    assert.equal(ev.userId.toString(), userAId);
    assert.equal(ev.conversationId.toString(), convId);
    assert.equal(ev.messageId.toString(), genRes.data.messageId);
    assert.equal(ev.provider, 'gemini');
    assert.equal(ev.model, 'gemini-3.6-flash');
    assert.equal(ev.status, 'ok');
    assert.deepEqual(ev.usage, { promptTokens: 25, completionTokens: 15, totalTokens: 40 });
  });

  it('A2. Missing token usage is stored as null without fabricating zeros', async () => {
    mockProviderFetch(() =>
      makeJsonResponse(200, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Answer without usage metadata.' }] } }]
      })
    );

    const genRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Explain queues briefly', model: 'gemini' }
    });
    assert.equal(genRes.status, 200);
    assert.deepEqual(genRes.data.usage, { promptTokens: null, completionTokens: null, totalTokens: null });

    const ev = await AnalyticsEventRepo.findByGenerationId(genRes.data.generationId);
    assert.ok(ev);
    assert.equal(ev.usage, null, 'Unavailable token usage must be stored as null, never fabricated');
  });

  it('B. Fallback tracking: Gemini failure -> OpenAI success records OpenAI as actual provider and fallbackFrom=gemini', async () => {
    mockProviderFetch((url) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        return makeJsonResponse(503, { error: { code: 503, message: 'Gemini temporarily unavailable' } });
      }
      if (url.includes('api.openai.com')) {
        return makeJsonResponse(200, {
          id: 'cmpl-fallback-1',
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OpenAI fallback response.' } }],
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 }
        });
      }
      return makeJsonResponse(503, { error: { message: 'Unavailable' } });
    });

    const genRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Explain binary trees', model: 'auto' }
    });
    assert.equal(genRes.status, 200);
    assert.equal(genRes.data.provider, 'openai');
    assert.equal(genRes.data.model, 'gpt-4o-mini');
    assert.equal(genRes.data.fallbackFrom, 'gemini');

    const ev = await AnalyticsEventRepo.findByGenerationId(genRes.data.generationId);
    assert.ok(ev);
    assert.equal(ev.provider, 'openai', 'Actual provider must be openai, never requested auto/gemini');
    assert.equal(ev.model, 'gpt-4o-mini');
    assert.equal(ev.fallbackFrom, 'gemini');
    assert.deepEqual(ev.usage, { promptTokens: 30, completionTokens: 20, totalTokens: 50 });

    const overview = await srv.request('GET', '/api/analytics/overview', { token: adminToken });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.data.providerUsage.openai, 1);
    assert.equal(overview.data.data.providerUsage.gemini, undefined);
    assert.equal(overview.data.data.fallbackStats.totalFallbacks, 1);
    assert.equal(overview.data.data.fallbackStats.byOriginalProvider.gemini, 1);
  });

  it('D. Analytics reliability: deduplicates generationId, excludes failed generations from successful usage, and survives DB write failure', async () => {
    // 1. Duplicate generationId does not double-count
    const genId = 'gen-idempotent-test-001';
    const r1 = await analyticsService.trackGeneration({
      generationId: genId,
      userId: userAId,
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      latencyMs: 120,
      status: 'ok'
    });
    const r2 = await analyticsService.trackGeneration({
      generationId: genId,
      userId: userAId,
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      latencyMs: 120,
      status: 'ok'
    });
    assert.equal(r1.recorded, true);
    assert.equal(r2.recorded, true);
    assert.equal(r2.event.deduplicated, true);
    assert.equal(await AnalyticsEvent.countDocuments({ generationId: genId }), 1);

    // 2. Failed generation is NOT counted as successful generation or token usage
    await analyticsService.trackGeneration({
      generationId: 'gen-failed-002',
      userId: userAId,
      provider: null,
      model: null,
      latencyMs: 300,
      status: 'error'
    });

    const dash = await analyticsService.getDashboardData('all', 0);
    assert.equal(dash.kpi.totalGenerations, 1);
    assert.equal(dash.kpi.failedGenerations, 1);
    assert.equal(dash.tokenUsage.totalTokens, 15);
    assert.equal(dash.kpi.avgLatencyMs, 120);

    // 3. Analytics write failure never breaks a successful chat generation
    const origRecord = AnalyticsEventRepo.record;
    AnalyticsEventRepo.record = async () => {
      throw new Error('Simulated MongoDB write outage');
    };
    try {
      mockProviderFetch(() =>
        makeJsonResponse(200, {
          candidates: [{ content: { role: 'model', parts: [{ text: 'Still succeeds despite analytics outage.' }] } }]
        })
      );
      const res = await srv.request('POST', '/api/chat/generate', {
        token: userAToken,
        body: { prompt: 'Explain stacks', model: 'gemini' }
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.response, 'Still succeeds despite analytics outage.');
    } finally {
      AnalyticsEventRepo.record = origRecord;
    }
  });

  it('E. Security: User A cannot access User B usage, client userId is ignored, and non-admins are blocked from global analytics', async () => {
    await analyticsService.trackGeneration({
      generationId: 'sec-uA-1',
      userId: userAId,
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      latencyMs: 200,
      status: 'ok'
    });
    await analyticsService.trackGeneration({
      generationId: 'sec-uB-1',
      userId: userBId,
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 400, completionTokens: 200, totalTokens: 600 },
      latencyMs: 500,
      status: 'ok'
    });

    // User A tries to spoof User B's userId via query param -> ignored; receives ONLY User A's usage
    const usageA = await srv.request('GET', `/api/chat/usage?userId=${userBId}`, { token: userAToken });
    assert.equal(usageA.status, 200);
    assert.equal(usageA.data.data.totalGenerations, 1);
    assert.equal(usageA.data.data.tokenUsage.totalTokens, 150);
    assert.equal(usageA.data.data.providerUsage.gemini, 1);
    assert.equal(usageA.data.data.providerUsage.openai, undefined);

    // User B sees ONLY User B's usage (600 tokens, openai)
    const usageB = await srv.request('GET', `/api/chat/usage?userId=${userAId}`, { token: userBToken });
    assert.equal(usageB.status, 200);
    assert.equal(usageB.data.data.totalGenerations, 1);
    assert.equal(usageB.data.data.tokenUsage.totalTokens, 600);
    assert.equal(usageB.data.data.providerUsage.openai, 1);
    assert.equal(usageB.data.data.providerUsage.gemini, undefined);

    // Non-admin blocked from global analytics
    const nonAdminGlobal = await srv.request('GET', '/api/analytics/overview', { token: userAToken });
    assert.equal(nonAdminGlobal.status, 403);

    // Admin sees combined global analytics (150 + 600 = 750 tokens, avg latency = 350ms)
    const adminGlobal = await srv.request('GET', '/api/analytics/overview', { token: adminToken });
    assert.equal(adminGlobal.status, 200);
    assert.equal(adminGlobal.data.data.kpi.totalGenerations, 2);
    assert.equal(adminGlobal.data.data.tokenUsage.promptTokens, 500);
    assert.equal(adminGlobal.data.data.tokenUsage.completionTokens, 250);
    assert.equal(adminGlobal.data.data.tokenUsage.totalTokens, 750);
    assert.equal(adminGlobal.data.data.kpi.avgLatencyMs, 350);
  });

  it('F. Backward compatibility: historical messages without usage metadata remain readable and aggregate cleanly', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Legacy History Chat' }
    });
    const convId = convRes.data.conversation.id;

    // Insert raw historical messages without usage/provider fields directly into MongoDB
    await Message.collection.insertMany([
      {
        conversationId: new mongoose.Types.ObjectId(convId),
        userId: new mongoose.Types.ObjectId(userAId),
        role: 'user',
        content: 'Historical question',
        createdAt: new Date('2026-01-01T10:00:00Z'),
        updatedAt: new Date('2026-01-01T10:00:00Z')
      },
      {
        conversationId: new mongoose.Types.ObjectId(convId),
        userId: new mongoose.Types.ObjectId(userAId),
        role: 'assistant',
        content: 'Historical answer',
        createdAt: new Date('2026-01-01T10:00:05Z'),
        updatedAt: new Date('2026-01-01T10:00:05Z')
      }
    ]);

    const readConv = await srv.request('GET', `/api/chat/conversations/${convId}`, { token: userAToken });
    assert.equal(readConv.status, 200);
    assert.equal(readConv.data.conversation.messages.length, 1);
    assert.equal(readConv.data.conversation.messages[0].question, 'Historical question');
    assert.equal(readConv.data.conversation.messages[0].answer, 'Historical answer');

    // Aggregation gracefully handles legacy events with missing usage/provider/status
    const agg = aggregateAnalyticsEvents([
      { type: 'message', model: 'auto', createdAt: new Date() },
      { type: 'message', provider: 'openai', model: 'gpt-4o-mini', status: 'ok', usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 }, latencyMs: 100, createdAt: new Date() }
    ]);
    assert.equal(agg.totalGenerations, 2);
    assert.equal(agg.tokenUsage.totalTokens, 20);
    assert.equal(agg.tokenUsage.eventsWithUsage, 1);
    assert.equal(agg.avgLatencyMs, 100);
  });
});
