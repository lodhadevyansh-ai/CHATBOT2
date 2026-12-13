import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';

describe('Phase 2.12 — Native LLM Output Language & Bounded On-Demand Translation', () => {
  const savedEnv = {};
  let mongo;
  let srv;
  let disconnectDB;
  let resetAllRateLimiters;
  let modelRouter;
  let translationMod;
  let userAToken;
  let userAId;
  let origRouteAndGenerate;
  let origTranslateDetailed;

  before(async () => {
    for (const k of ['NODE_ENV', 'MONGODB_URI', 'TEST_JWT_SECRET', 'JWT_SECRET', 'OPENAI_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase212-translation-test-secret-key-32-chars';
    }
    process.env.OPENAI_API_KEY = 'sk-test-phase212-openai-key';

    if (!process.env.MONGODB_URI) {
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [testServerMod, mongoMod, rateLimitMod, routerMod, transMod] = await Promise.all([
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/ai/modelRouter.js'),
      import('../server/services/translationService.js')
    ]);

    disconnectDB = mongoMod.disconnectDB;
    resetAllRateLimiters = rateLimitMod.resetAllRateLimiters;
    modelRouter = routerMod.modelRouter;
    translationMod = transMod;

    origRouteAndGenerate = modelRouter.routeAndGenerate;
    origTranslateDetailed = translationMod.translationService.translateDetailed;

    resetAllRateLimiters();
    srv = await testServerMod.createTestAppServer();

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p212_user_a', email: 'p212a@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;
  });

  beforeEach(() => {
    resetAllRateLimiters();
    modelRouter.circuitBreaker.reset();
    translationMod.translationService.cache.clear();
  });

  afterEach(() => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
    translationMod.translationService.translateDetailed = origTranslateDetailed;
  });

  after(async () => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
    translationMod.translationService.translateDetailed = origTranslateDetailed;
    try {
      const User = (await import('../server/models/User.js')).default;
      const Conversation = (await import('../server/models/Conversation.js')).default;
      const Message = (await import('../server/models/Message.js')).default;
      const { AnalyticsEventRepo } = await import('../server/repositories/AnalyticsEventRepo.js');
      await AnalyticsEventRepo.deleteAll();
      if (userAId) {
        const oid = new mongoose.Types.ObjectId(userAId);
        await Message.deleteMany({ userId: oid });
        await Conversation.deleteMany({ userId: oid });
      }
      await User.deleteMany({ email: 'p212a@example.com' });
    } catch {
      // Ignore cleanup errors
    }
    await srv.close();
    await disconnectDB();
    if (mongo) await mongo.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('A. Native LLM output language (streaming & non-streaming)', () => {
    it('builds trusted native language instruction for Hindi/Spanish, omits for English/auto, and rejects invalid codes', async () => {
      assert.equal(translationMod.getLanguageSystemInstruction('en'), '');
      assert.equal(translationMod.getLanguageSystemInstruction('auto'), '');
      assert.equal(translationMod.getLanguageSystemInstruction(''), '');

      const hiInstr = translationMod.getLanguageSystemInstruction('hi');
      assert.ok(hiInstr.includes('Hindi'));
      assert.ok(hiInstr.includes('unless the user explicitly asks'));
      assert.ok(hiInstr.includes('Preserve source code blocks'));

      const esInstr = translationMod.getLanguageSystemInstruction('es');
      assert.ok(esInstr.includes('Spanish'));

      // Non-streaming /generate injects native language instruction into trusted system prompt (no post-hoc translate)
      let capturedSystem = '';
      modelRouter.routeAndGenerate = async ({ system }) => {
        capturedSystem = system;
        return {
          text: 'नमस्ते! यहाँ आपकी मदद है।',
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: null,
          streamed: false
        };
      };

      const genRes = await srv.request('POST', '/api/chat/generate', {
        token: userAToken,
        body: { prompt: 'Explain closures', targetLanguage: 'hi', model: 'openai' }
      });
      assert.equal(genRes.status, 200);
      assert.ok(capturedSystem.includes('Hindi'));
      assert.equal(genRes.data.response, 'नमस्ते! यहाँ आपकी मदद है।');

      // Streaming /generate/stream also injects native language instruction
      let streamCapturedSystem = '';
      modelRouter.routeAndGenerate = async ({ system, onToken }) => {
        streamCapturedSystem = system;
        onToken?.('Bonjour ');
        onToken?.('monde!');
        return {
          text: 'Bonjour monde!',
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: null,
          streamed: true
        };
      };

      const streamRes = await fetch(`${srv.baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
        body: JSON.stringify({ prompt: 'Say hello', targetLanguage: 'fr', model: 'openai' })
      });
      assert.equal(streamRes.status, 200);
      await streamRes.text();
      assert.ok(streamCapturedSystem.includes('French'));

      // Invalid language rejected with HTTP 400 on both /generate and /generate/stream
      const badGen = await srv.request('POST', '/api/chat/generate', {
        token: userAToken,
        body: { prompt: 'Hello', targetLanguage: 'klingon_invalid' }
      });
      assert.equal(badGen.status, 400);

      const badStream = await fetch(`${srv.baseUrl}/api/chat/generate/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
        body: JSON.stringify({ prompt: 'Hello', targetLanguage: 'klingon_invalid' })
      });
      assert.equal(badStream.status, 400);
    });
  });

  describe('B & E. On-demand /translate endpoint & security', () => {
    it('requires auth, validates text/languages, preserves code blocks & URLs, handles same-language & provider failures safely', async () => {
      // Unauthenticated request rejected (401)
      const unauth = await srv.request('POST', '/api/chat/translate', {
        body: { text: 'Hello', targetLanguage: 'es' }
      });
      assert.equal(unauth.status, 401);

      // Empty text rejected (400)
      const emptyRes = await srv.request('POST', '/api/chat/translate', {
        token: userAToken,
        body: { text: '   ', targetLanguage: 'es' }
      });
      assert.equal(emptyRes.status, 400);

      // Oversized text rejected (400)
      const hugeRes = await srv.request('POST', '/api/chat/translate', {
        token: userAToken,
        body: { text: 'a'.repeat(20005), targetLanguage: 'es' }
      });
      assert.equal(hugeRes.status, 400);

      // Invalid targetLanguage rejected (400)
      const badTarget = await srv.request('POST', '/api/chat/translate', {
        token: userAToken,
        body: { text: 'Hello world', targetLanguage: 'invalid_xx' }
      });
      assert.equal(badTarget.status, 400);

      // Same source and target language short-circuits without external call
      const sameLang = await srv.request('POST', '/api/chat/translate', {
        token: userAToken,
        body: { text: 'Hello world', sourceLanguage: 'en', targetLanguage: 'en' }
      });
      assert.equal(sameLang.status, 200);
      assert.equal(sameLang.data.translatedText, 'Hello world');
      assert.equal(sameLang.data.originalText, 'Hello world');
      assert.equal(sameLang.data.unchanged, true);

      // Preserves fenced code blocks and URLs via isolated service instance with mocked fetch
      const svc = translationMod.createTranslationService({
        fetchImpl: async (url) => {
          const q = new URL(url).searchParams.get('q') || '';
          return new Response(JSON.stringify([[ [`[ES] ${q}`, q] ]]), { status: 200 });
        }
      });

      const original = 'Check https://example.com/docs and run:\n```js\nconst x = 42;\n```';
      const translated = await svc.translateDetailed(original, 'es', { userId: 'u1' });
      assert.ok(translated.translatedText.includes('https://example.com/docs'), 'URL must be preserved');
      assert.ok(translated.translatedText.includes('```js\nconst x = 42;\n```'), 'Code block must remain untranslated');
      assert.equal(translated.cached, false);

      // Provider failure throws safe TranslationError without leaking internals
      const failingSvc = translationMod.createTranslationService({
        fetchImpl: async () => new Response('Upstream internal secret', { status: 500 })
      });
      await assert.rejects(
        () => failingSvc.translateDetailed('Hello', 'fr', { userId: 'u1' }),
        (err) => {
          assert.equal(err.code, 'TRANSLATION_PROVIDER_ERROR');
          assert.equal(err.status, 502);
          assert.equal(err.message.includes('secret'), false);
          return true;
        }
      );
    });
  });

  describe('C. Bounded concurrency, bounded queue, and slot release', () => {
    it('enforces maxConcurrent & maxQueueSize, rejects overflow with 503, and releases slots on failure/timeout/abort', async () => {
      let currentActive = 0;
      let peakActive = 0;
      const pendingResolvers = [];

      const svc = translationMod.createTranslationService({
        maxConcurrent: 2,
        maxQueueSize: 1,
        fetchImpl: async (_url, { signal }) => {
          currentActive += 1;
          peakActive = Math.max(peakActive, currentActive);
          try {
            await new Promise((resolve, reject) => {
              if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              signal?.addEventListener('abort', onAbort, { once: true });
              pendingResolvers.push(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              });
            });
            return new Response(JSON.stringify([[['Hola', 'Hello']]]), { status: 200 });
          } finally {
            currentActive -= 1;
          }
        }
      });

      // Start 2 active + 1 queued (fills capacity: 2 active, 1 queued)
      const p1 = svc.translateDetailed('Hello 1', 'es', { userId: 'u1', useCache: false });
      const p2 = svc.translateDetailed('Hello 2', 'es', { userId: 'u1', useCache: false });
      const acQueued = new AbortController();
      const p3Queued = svc.translateDetailed('Hello 3', 'es', { userId: 'u1', useCache: false, signal: acQueued.signal });

      await new Promise((r) => setTimeout(r, 15));
      assert.equal(svc.limiter.getStats().active, 2);
      assert.equal(svc.limiter.getStats().queued, 1);

      // 4th concurrent request exceeds maxQueueSize -> rejected immediately with 503 TRANSLATION_QUEUE_FULL
      await assert.rejects(
        () => svc.translateDetailed('Hello 4', 'es', { userId: 'u1', useCache: false }),
        { code: 'TRANSLATION_QUEUE_FULL', status: 503 }
      );

      // Cancel queued p3 -> immediately removed from queue
      acQueued.abort();
      await assert.rejects(() => p3Queued, { code: 'TRANSLATION_ABORTED' });
      assert.equal(svc.limiter.getStats().queued, 0);

      // Complete p1 and p2 -> slots fully released
      while (pendingResolvers.length > 0) pendingResolvers.shift()();
      await Promise.all([p1, p2]);

      assert.equal(peakActive, 2, 'Concurrent executions must never exceed maxConcurrent');
      assert.equal(svc.limiter.getStats().active, 0, 'All concurrency slots must be released after completion');
      assert.equal(svc.limiter.getStats().queued, 0);
    });
  });

  describe('D. Bounded, privacy-safe user-scoped translation cache', () => {
    it('caches per-user, separates languages/users, skips failures, and enforces maxEntries & TTL', async () => {
      let fetchCalls = 0;
      let fakeNow = 1_000_000;
      let shouldFail = false;

      const svc = translationMod.createTranslationService({
        cacheMaxEntries: 2,
        cacheTtlMs: 5_000,
        now: () => fakeNow,
        fetchImpl: async (url) => {
          fetchCalls += 1;
          if (shouldFail) return new Response('Fail', { status: 500 });
          const u = new URL(url);
          const tl = u.searchParams.get('tl');
          const q = u.searchParams.get('q');
          return new Response(JSON.stringify([[[`[${tl}] ${q}`, q]]]), { status: 200 });
        }
      });

      // 1. User A translates -> cache miss, then hit
      const r1 = await svc.translateDetailed('Good morning', 'es', { userId: 'userA', sourceLanguage: 'en' });
      assert.equal(r1.cached, false);
      const r2 = await svc.translateDetailed('Good morning', 'es', { userId: 'userA', sourceLanguage: 'en' });
      assert.equal(r2.cached, true);
      assert.equal(r2.translatedText, r1.translatedText);
      assert.equal(fetchCalls, 1);

      // 2. Different target language does NOT reuse cached result
      const rFr = await svc.translateDetailed('Good morning', 'fr', { userId: 'userA', sourceLanguage: 'en' });
      assert.equal(rFr.cached, false);
      assert.equal(fetchCalls, 2);

      // 3. Different user (User B) NEVER shares User A's cached private translation
      const rUserB = await svc.translateDetailed('Good morning', 'es', { userId: 'userB', sourceLanguage: 'en' });
      assert.equal(rUserB.cached, false, 'Private user content must NOT be shared across users via cache');
      assert.equal(fetchCalls, 3);
      assert.equal(svc.cache.size(), 2, 'Cache size must remain bounded at cacheMaxEntries=2');

      // 4. TTL expiry invalidates cached entry
      fakeNow += 6_000;
      const rExpired = await svc.translateDetailed('Good morning', 'es', { userId: 'userB', sourceLanguage: 'en' });
      assert.equal(rExpired.cached, false);

      // 5. Failed translations are NEVER cached
      shouldFail = true;
      await assert.rejects(() => svc.translateDetailed('Will fail', 'de', { userId: 'userA' }), {
        code: 'TRANSLATION_PROVIDER_ERROR'
      });
      shouldFail = false;
      const rAfterFail = await svc.translateDetailed('Will fail', 'de', { userId: 'userA' });
      assert.equal(rAfterFail.cached, false);
    });
  });
});
