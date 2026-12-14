import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';

describe('Phase 3.4 — Memory Embeddings & Relevance-Ranked Retrieval (Top-k)', () => {
  const savedEnv = {};
  let mongo;
  let srv;
  let disconnectDB;
  let resetAllRateLimiters;
  let Memory;
  let MemoryRepo;
  let memoryService;
  let embeddingMod;
  let backfillMod;
  let retrievalEvalMod;
  let modelRouter;
  let origRouteAndGenerate;

  let userAToken;
  let userAId;
  let userBId;

  function makeMockEmbedSvc({
    provider = 'openai',
    model = 'text-embedding-3-small',
    vectorMap = null,
    shouldFailWith = null,
    onCall = null
  } = {}) {
    return {
      provider,
      model,
      expectedDimensions: 4,
      isConfigured: () => true,
      async embedMemory(text) {
        if (onCall) onCall('memory', text);
        if (shouldFailWith) throw shouldFailWith;
        const vec = vectorMap ? vectorMap(text) : [1, 0, 0, 0];
        return { vector: vec, dimensions: vec.length, provider, model };
      },
      async embedQuery(query) {
        if (onCall) onCall('query', query);
        if (shouldFailWith) throw shouldFailWith;
        const vec = vectorMap ? vectorMap(query) : [1, 0, 0, 0];
        return { vector: vec, dimensions: vec.length, provider, model };
      }
    };
  }

  before(async () => {
    for (const k of ['NODE_ENV', 'MONGODB_URI', 'TEST_JWT_SECRET', 'JWT_SECRET', 'OPENAI_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase34-memory-embeddings-test-secret-32-chars';
    }
    process.env.OPENAI_API_KEY = 'sk-test-phase34-openai-key';

    if (!process.env.MONGODB_URI) {
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [
      testServerMod,
      mongoMod,
      rateLimitMod,
      memModelMod,
      memRepoMod,
      memSvcMod,
      embMod,
      bfMod,
      retEvalMod,
      routerMod
    ] = await Promise.all([
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/models/Memory.js'),
      import('../server/repositories/MemoryRepo.js'),
      import('../server/services/memoryService.js'),
      import('../server/services/embeddingService.js'),
      import('../server/scripts/backfillMemoryEmbeddings.js'),
      import('./evaluateMemoryRetrieval.js'),
      import('../server/ai/modelRouter.js')
    ]);

    disconnectDB = mongoMod.disconnectDB;
    resetAllRateLimiters = rateLimitMod.resetAllRateLimiters;
    Memory = memModelMod.default;
    MemoryRepo = memRepoMod.MemoryRepo;
    memoryService = memSvcMod;
    embeddingMod = embMod;
    backfillMod = bfMod;
    retrievalEvalMod = retEvalMod;
    modelRouter = routerMod.modelRouter;
    origRouteAndGenerate = modelRouter.routeAndGenerate;

    resetAllRateLimiters();
    srv = await testServerMod.createTestAppServer();
    await Memory.syncIndexes();

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p34_user_a', email: 'p34a@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p34_user_b', email: 'p34b@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userBId = resB.data.user.id;
  });

  beforeEach(async () => {
    resetAllRateLimiters();
    memoryService.clearPendingMemories();
    await memoryService.clearUserMemories(userAId);
    await memoryService.clearUserMemories(userBId);
  });

  afterEach(() => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
  });

  after(async () => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
    memoryService.clearPendingMemories();
    try {
      const User = (await import('../server/models/User.js')).default;
      const Conversation = (await import('../server/models/Conversation.js')).default;
      const Message = (await import('../server/models/Message.js')).default;
      const { AnalyticsEventRepo } = await import('../server/repositories/AnalyticsEventRepo.js');
      await AnalyticsEventRepo.deleteAll();
      await memoryService.clearUserMemories(userAId);
      await memoryService.clearUserMemories(userBId);
      const oids = [userAId, userBId].filter(Boolean).map((id) => new mongoose.Types.ObjectId(id));
      if (oids.length > 0) {
        await Message.deleteMany({ userId: mongoose.trusted({ $in: oids }) });
        await Conversation.deleteMany({ userId: mongoose.trusted({ $in: oids }) });
      }
      await User.deleteMany({ email: mongoose.trusted({ $in: ['p34a@example.com', 'p34b@example.com'] }) });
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

  describe('1. Embedding service (OpenAI & Gemini REST, validation, errors)', () => {
    it('returns validated vector & metadata for OpenAI and Gemini, and handles malformed/dimension/429/timeout safely', async () => {
      const fakeOpenAiKey = 'sk-secret-embed-openai-test';
      const fakeGeminiKey = 'AIza-secret-embed-gemini-test';

      // OpenAI success
      const oaSvc = embeddingMod.createEmbeddingService({
        provider: 'openai',
        model: 'text-embedding-3-small',
        apiKey: fakeOpenAiKey,
        expectedDimensions: 4,
        fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.5, 0.5, 0.5] }] }), { status: 200 })
      });
      const oaRes = await oaSvc.embedQuery('hello');
      assert.equal(oaRes.provider, 'openai');
      assert.equal(oaRes.model, 'text-embedding-3-small');
      assert.equal(oaRes.dimensions, 4);

      // Gemini success
      const gmSvc = embeddingMod.createEmbeddingService({
        provider: 'gemini',
        model: 'text-embedding-004',
        apiKey: fakeGeminiKey,
        expectedDimensions: 4,
        fetchImpl: async () => new Response(JSON.stringify({ embedding: { values: [1, 0, 0, 0] } }), { status: 200 })
      });
      const gmRes = await gmSvc.embedMemory({ key: 'name', value: 'Alex', category: 'identity' });
      assert.equal(gmRes.provider, 'gemini');
      assert.equal(gmRes.model, 'text-embedding-004');
      assert.equal(gmRes.dimensions, 4);

      // Wrong dimension rejected
      const badDimSvc = embeddingMod.createEmbeddingService({
        provider: 'openai',
        apiKey: fakeOpenAiKey,
        expectedDimensions: 4,
        fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 })
      });
      await assert.rejects(() => badDimSvc.embedQuery('hi'), { code: 'INVALID_EMBEDDING_VECTOR' });

      // 429 rate limit mapped cleanly without exposing API key
      const rlSvc = embeddingMod.createEmbeddingService({
        provider: 'openai',
        apiKey: fakeOpenAiKey,
        expectedDimensions: 4,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: `Rate limited for ${fakeOpenAiKey}` } }), { status: 429 })
      });
      await assert.rejects(
        () => rlSvc.embedQuery('hi'),
        (err) => err.code === 'RATE_LIMIT' && !err.message.includes(fakeOpenAiKey)
      );

      // Timeout mapped cleanly
      const timeoutSvc = embeddingMod.createEmbeddingService({
        provider: 'openai',
        apiKey: fakeOpenAiKey,
        expectedDimensions: 4,
        fetchImpl: async () => {
          const e = new Error('Timed out');
          e.name = 'AbortError';
          throw e;
        }
      });
      await assert.rejects(() => timeoutSvc.embedQuery('hi'), { code: 'TIMEOUT' });

      // Cosine similarity edge cases (zero vector, dimension mismatch)
      assert.equal(embeddingMod.cosineSimilarity([0, 0, 0], [1, 0, 0]), null);
      assert.equal(embeddingMod.cosineSimilarity([1, 0], [1, 0, 0]), null);
      assert.ok(Math.abs(embeddingMod.cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9);
    });
  });

  describe('2. Memory lifecycle embedding integration', () => {
    it('embeds saved memories, skips unconfirmed candidates, skips unchanged edits, regenerates on change, and survives provider failure', async () => {
      const embedCalls = [];
      const mockSvc = makeMockEmbedSvc({
        vectorMap: (txt) => (txt.includes('Python') ? [1, 0, 0, 0] : [0, 1, 0, 0]),
        onCall: (kind, txt) => embedCalls.push({ kind, txt })
      });

      // Unconfirmed pending candidate MUST NOT trigger embedding
      memoryService.stagePendingMemories(userAId, [
        { key: 'hobby', value: 'Chess', category: 'fact', confidence: 0.7, reason: 'Inferred' }
      ]);
      assert.equal(embedCalls.length, 0);

      // Saving memory generates & stores embedding, while API response hides raw vector
      const saved = await memoryService.saveMemory(userAId, 'language', 'Python', '', 'preference', {
        source: 'manual',
        embedSvc: mockSvc
      });
      assert.equal(saved.embedding, undefined, 'Raw embedding vector must NEVER be exposed in API response');
      assert.equal(embedCalls.length, 1);

      const dbDoc1 = await Memory.findById(saved.id).select('+embedding').lean();
      assert.deepEqual(dbDoc1.embedding, [1, 0, 0, 0]);
      assert.equal(dbDoc1.embeddingProvider, 'openai');
      assert.equal(dbDoc1.embeddingModel, 'text-embedding-3-small');

      // Editing with UNCHANGED value & category does NOT trigger redundant embedding call
      await memoryService.updateMemory(userAId, saved.id, { value: 'Python', category: 'preference' }, { embedSvc: mockSvc });
      assert.equal(embedCalls.length, 1, 'Unchanged edit must not regenerate embedding');

      // Editing with CHANGED value regenerates embedding without altering provenance
      await memoryService.updateMemory(userAId, saved.id, { value: 'Rust', category: 'preference' }, { embedSvc: mockSvc });
      assert.equal(embedCalls.length, 2);
      const dbDoc2 = await Memory.findById(saved.id).select('+embedding').lean();
      assert.deepEqual(dbDoc2.embedding, [0, 1, 0, 0]);
      assert.equal(dbDoc2.source, 'manual', 'Provenance source must remain intact after embedding update');

      // Embedding provider failure on edit invalidates stale vector but does NOT lose the updated memory
      const failingSvc = makeMockEmbedSvc({ shouldFailWith: new Error('Provider down') });
      const editedOffline = await memoryService.updateMemory(userAId, saved.id, { value: 'Go' }, { embedSvc: failingSvc });
      assert.equal(editedOffline.value, 'Go');
      const dbDoc3 = await Memory.findById(saved.id).select('+embedding').lean();
      assert.equal(dbDoc3.value, 'Go');
      assert.equal(dbDoc3.embedding, undefined, 'Stale embedding must be invalidated when regeneration fails');
    });
  });

  describe('3. Relevance-ranked retrieval, top-k, compatibility, isolation & lastUsedAt', () => {
    it('ranks relevant memories above unrelated ones, respects topK/minSimilarity, excludes incompatible models, and enforces user isolation', async () => {
      const vecFor = (txt) => {
        const l = txt.toLowerCase();
        if (l.includes('python') || l.includes('coding')) return [1, 0, 0, 0];
        if (l.includes('pune') || l.includes('city')) return [0, 1, 0, 0];
        if (l.includes('chess') || l.includes('hobby')) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      };
      const mockSvc = makeMockEmbedSvc({ vectorMap: vecFor });

      const m1 = await memoryService.saveMemory(userAId, 'lang', 'Python', '', 'preference', { embedSvc: mockSvc });
      const m2 = await memoryService.saveMemory(userAId, 'city', 'Pune', '', 'location', { embedSvc: mockSvc });
      await memoryService.saveMemory(userAId, 'hobby', 'Chess', '', 'fact', { embedSvc: mockSvc });
      // Save a memory for User B with identical coding vector — must NEVER be retrieved for User A
      await memoryService.saveMemory(userBId, 'secret_lang', 'Python secret', '', 'preference', { embedSvc: mockSvc });

      // Insert a memory for User A with an incompatible embedding model — must be excluded
      const mBadModel = await memoryService.saveMemory(userAId, 'old_lang', 'Python old', '', 'preference', { skipEmbedding: true });
      await MemoryRepo.setEmbeddingForUser(userAId, mBadModel.id, {
        embedding: [1, 0, 0, 0],
        embeddingProvider: 'gemini',
        embeddingModel: 'text-embedding-004',
        embeddingTextHash: 'oldhash'
      });

      const res = await memoryService.retrieveRelevantMemories(userAId, 'Tell me about coding in Python', {
        topK: 1,
        minSimilarity: 0.5,
        embedSvc: mockSvc
      });

      assert.equal(res.fallbackUsed, false);
      assert.equal(res.memories.length, 1, 'Must return strictly top-k relevant memories');
      assert.equal(res.memories[0].id, m1.id);
      assert.equal(res.memories[0].userId, userAId);
      assert.equal(res.memories[0].embedding, undefined);

      // Update lastUsedAt only for selected memory m1; m2 must remain null
      await memoryService.markMemoriesUsed(userAId, res.memories);
      const doc1After = await Memory.findById(m1.id).lean();
      const doc2After = await Memory.findById(m2.id).lean();
      assert.ok(doc1After.lastUsedAt instanceof Date);
      assert.equal(doc2After.lastUsedAt, null, 'Unselected memories must NOT have lastUsedAt updated');
    });

    it('uses tightly bounded fallback (not all memories) when embedding retrieval fails and never breaks chat generation', async () => {
      for (let i = 1; i <= 6; i++) {
        await memoryService.saveMemory(userAId, `fact_${i}`, `Value ${i}`, '', 'fact', { skipEmbedding: true });
      }

      const failingSvc = makeMockEmbedSvc({ shouldFailWith: new Error('Down') });
      const fallbackRes = await memoryService.retrieveRelevantMemories(userAId, 'hello', {
        topK: 5,
        fallbackLimit: 2,
        embedSvc: failingSvc
      });
      assert.equal(fallbackRes.fallbackUsed, true);
      assert.equal(fallbackRes.memories.length, 2, 'Fallback must be strictly bounded, never all 6 memories');

      // Chat generation succeeds cleanly even when embedding provider is unavailable
      let capturedMessages = null;
      modelRouter.routeAndGenerate = async ({ messages }) => {
        capturedMessages = messages;
        return { text: 'Chat still works!', provider: 'openai', model: 'gpt-4o-mini', usage: null, streamed: false };
      };

      const genRes = await srv.request('POST', '/api/chat/generate', {
        token: userAToken,
        body: { prompt: 'Hello chat', model: 'openai' }
      });
      assert.equal(genRes.status, 200);
      assert.equal(genRes.data.response, 'Chat still works!');
      assert.ok(Array.isArray(capturedMessages) && capturedMessages.length > 0);
    });
  });

  describe('4. Backfill script & deterministic synthetic retrieval evaluation', () => {
    it('backfills missing embeddings in bounded batches, skips already-embedded records, and preserves content', async () => {
      const m1 = await memoryService.saveMemory(userAId, 'k1', 'v1', '', 'fact', { skipEmbedding: true });
      const m2 = await memoryService.saveMemory(userAId, 'k2', 'v2', '', 'fact', { skipEmbedding: true });

      const mockSvc = makeMockEmbedSvc({ vectorMap: () => [0.5, 0.5, 0.5, 0.5] });

      // Dry-run does not modify DB
      const dryStats = await backfillMod.runMemoryEmbeddingBackfill({
        dryRun: true,
        batchSize: 1,
        concurrency: 1,
        embedSvc: mockSvc
      });
      assert.equal(dryStats.dryRun, true);
      assert.ok(dryStats.updated >= 2);
      assert.equal((await Memory.findById(m1.id).select('+embedding').lean()).embedding, undefined);

      // Real run embeds both in bounded batches
      const runStats = await backfillMod.runMemoryEmbeddingBackfill({
        dryRun: false,
        batchSize: 1,
        concurrency: 2,
        embedSvc: mockSvc
      });
      assert.equal(runStats.failed, 0);
      assert.ok(runStats.updated >= 2);

      const d1 = await Memory.findById(m1.id).select('+embedding').lean();
      const d2 = await Memory.findById(m2.id).select('+embedding').lean();
      assert.deepEqual(d1.embedding, [0.5, 0.5, 0.5, 0.5]);
      assert.deepEqual(d2.embedding, [0.5, 0.5, 0.5, 0.5]);
      assert.equal(d1.value, 'v1', 'Backfill must never alter memory content');

      // Second run skips already-embedded records
      const secondStats = await backfillMod.runMemoryEmbeddingBackfill({
        dryRun: false,
        batchSize: 10,
        embedSvc: mockSvc
      });
      assert.equal(secondStats.updated, 0);
    });

    it('runs deterministic synthetic-vector retrieval evaluation on the unchanged Phase 3.1 fixture', () => {
      const evalRes = retrievalEvalMod.runSyntheticRetrievalEvaluation();
      assert.equal(evalRes.mode, 'synthetic-mock-vectors');
      assert.equal(evalRes.corpusSize, 21);
      assert.ok(evalRes.metricsByK['k=3'].recallAtK > 0.7);
      assert.equal(evalRes.metricsByK['k=3'].unrelatedLeaks, 0);
    });
  });
});
