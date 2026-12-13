import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';

describe('Phase 3.3 — Memory CRUD Completeness, Provenance, Pagination & Isolation', () => {
  const savedEnv = {};
  let mongo;
  let srv;
  let disconnectDB;
  let resetAllRateLimiters;
  let Memory;
  let memoryService;
  let modelRouter;
  let origRouteAndGenerate;

  let userAToken;
  let userAId;
  let userBToken;
  let userBId;

  before(async () => {
    for (const k of ['NODE_ENV', 'MONGODB_URI', 'TEST_JWT_SECRET', 'JWT_SECRET', 'OPENAI_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase33-memory-crud-test-secret-key-32-chars';
    }
    process.env.OPENAI_API_KEY = 'sk-test-phase33-openai-key';

    if (!process.env.MONGODB_URI) {
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [testServerMod, mongoMod, rateLimitMod, memModelMod, memSvcMod, routerMod] = await Promise.all([
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/models/Memory.js'),
      import('../server/services/memoryService.js'),
      import('../server/ai/modelRouter.js')
    ]);

    disconnectDB = mongoMod.disconnectDB;
    resetAllRateLimiters = rateLimitMod.resetAllRateLimiters;
    Memory = memModelMod.default;
    memoryService = memSvcMod;
    modelRouter = routerMod.modelRouter;
    origRouteAndGenerate = modelRouter.routeAndGenerate;

    resetAllRateLimiters();
    srv = await testServerMod.createTestAppServer();
    await Memory.syncIndexes();

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p33_user_a', email: 'p33a@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p33_user_b', email: 'p33b@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userBToken = resB.data.token;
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
      await User.deleteMany({ email: mongoose.trusted({ $in: ['p33a@example.com', 'p33b@example.com'] }) });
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

  it('1 & 2. Authenticated user can create, retrieve with provenance, and PATCH-edit their own memory', async () => {
    const createRes = await srv.request('POST', '/api/chat/memory', {
      token: userAToken,
      body: { key: 'city', value: 'Pune', category: 'location' }
    });
    assert.equal(createRes.status, 201);
    const memId = createRes.data.memory.id;
    assert.equal(createRes.data.memory.source, 'manual');
    assert.equal(createRes.data.memory.confidence, 1);
    assert.equal(createRes.data.memory.lastUsedAt, null);

    // Edit value and category via PATCH
    const patchRes = await srv.request('PATCH', `/api/chat/memory/${memId}`, {
      token: userAToken,
      body: { value: 'Bengaluru', category: 'location' }
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.memory.id, memId);
    assert.equal(patchRes.data.memory.key, 'city');
    assert.equal(patchRes.data.memory.value, 'Bengaluru');
    assert.equal(patchRes.data.memory.source, 'manual');
    assert.equal(patchRes.data.memory.confidence, 1);

    // GET /api/chat/memory returns updated value and does NOT mutate lastUsedAt
    const getRes = await srv.request('GET', '/api/chat/memory', { token: userAToken });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.data.memories.length, 1);
    assert.equal(getRes.data.memories[0].value, 'Bengaluru');
    assert.equal(getRes.data.memories[0].lastUsedAt, null, 'Management UI GET must NOT update lastUsedAt');
  });

  it('3, 5, 6, 7, 8. Blocks cross-user PATCH (404), rejects protected/invalid fields (400), and rejects bad IDs (400)', async () => {
    const saved = await memoryService.saveMemory(userAId, 'language', 'Python', 'raw', 'preference', {
      source: 'extracted',
      confidence: 0.91
    });

    // User B tries to edit User A's memory -> 404 (never reveals existence)
    const crossEdit = await srv.request('PATCH', `/api/chat/memory/${saved.id}`, {
      token: userBToken,
      body: { value: 'Hacked' }
    });
    assert.equal(crossEdit.status, 404);

    // Confirm User A's memory was not modified
    const checkA = await memoryService.getUserMemories(userAId);
    assert.equal(checkA[0].value, 'Python');

    // Attempt to overwrite protected fields (userId, confidence, source, _id, key, createdAt) -> 400
    for (const badBody of [
      { value: 'Rust', userId: userBId },
      { value: 'Rust', confidence: 0.1 },
      { value: 'Rust', source: 'manual' },
      { value: 'Rust', key: 'hacked_key' },
      { value: 'Rust', _id: new mongoose.Types.ObjectId().toString() },
      { value: 'Rust', createdAt: new Date().toISOString() },
      { value: '   ' },
      { category: 'not_a_real_category' },
      {}
    ]) {
      const res = await srv.request('PATCH', `/api/chat/memory/${saved.id}`, {
        token: userAToken,
        body: badBody
      });
      assert.equal(res.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}, got ${res.status}`);
    }

    // Invalid ObjectId -> 400
    const badIdRes = await srv.request('PATCH', '/api/chat/memory/not-an-object-id', {
      token: userAToken,
      body: { value: 'Go' }
    });
    assert.equal(badIdRes.status, 400);

    // Unauthenticated PATCH -> 401
    const unauthRes = await srv.request('PATCH', `/api/chat/memory/${saved.id}`, {
      body: { value: 'Go' }
    });
    assert.equal(unauthRes.status, 401);
  });

  it('4, 9, 10. Enforces DB-level pagination, validates & caps page/limit, and isolates totals per user', async () => {
    // Seed 5 memories for User A and 3 for User B
    for (let i = 1; i <= 5; i++) {
      await memoryService.saveMemory(userAId, `fact_a_${i}`, `Value A ${i}`, '', 'fact');
    }
    for (let i = 1; i <= 3; i++) {
      await memoryService.saveMemory(userBId, `fact_b_${i}`, `Value B ${i}`, '', 'fact');
    }

    // Page 1 of User A (limit=2)
    const p1 = await srv.request('GET', '/api/chat/memory?page=1&limit=2', { token: userAToken });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.memories.length, 2);
    assert.deepEqual(p1.data.pagination, {
      page: 1,
      limit: 2,
      total: 5,
      totalPages: 3,
      hasNextPage: true,
      hasPrevPage: false
    });
    assert.ok(p1.data.memories.every((m) => m.userId === userAId));

    // Page 3 of User A (last page: 1 item)
    const p3 = await srv.request('GET', '/api/chat/memory?page=3&limit=2', { token: userAToken });
    assert.equal(p3.status, 200);
    assert.equal(p3.data.memories.length, 1);
    assert.equal(p3.data.pagination.hasNextPage, false);
    assert.equal(p3.data.pagination.hasPrevPage, true);

    // User B sees only their own 3 memories (strict per-user count & isolation)
    const pB = await srv.request('GET', '/api/chat/memory?page=1&limit=10', { token: userBToken });
    assert.equal(pB.status, 200);
    assert.equal(pB.data.memories.length, 3);
    assert.equal(pB.data.pagination.total, 3);
    assert.ok(pB.data.memories.every((m) => m.userId === userBId));

    // Limit capped at 50 when client requests excessive limit=999
    const capped = await srv.request('GET', '/api/chat/memory?page=1&limit=999', { token: userAToken });
    assert.equal(capped.status, 200);
    assert.equal(capped.data.pagination.limit, 50);

    // Invalid pagination query parameters rejected (400)
    for (const qs of ['?page=0', '?page=-2', '?page=abc', '?limit=0', '?limit=xyz']) {
      const bad = await srv.request('GET', `/api/chat/memory${qs}`, { token: userAToken });
      assert.equal(bad.status, 400, `Expected 400 for query ${qs}`);
    }
  });

  it('11 & 12. Preserves compatibility with legacy records lacking provenance, updates lastUsedAt on chat use, and keeps Phase 3.2 confirmation working', async () => {
    // Insert a legacy document directly into MongoDB without source/confidence/lastUsedAt
    const rawInsert = await Memory.collection.insertOne({
      userId: userAId,
      key: 'legacy_hobby',
      value: 'Chess',
      category: 'fact',
      createdAt: new Date(),
      updatedAt: new Date()
    });
    const legacyId = rawInsert.insertedId.toString();

    const getRes = await srv.request('GET', '/api/chat/memory', { token: userAToken });
    assert.equal(getRes.status, 200);
    const legacyItem = getRes.data.memories.find((m) => m.id === legacyId);
    assert.ok(legacyItem);
    assert.equal(legacyItem.source, 'extracted');
    assert.equal(legacyItem.confidence, 1);
    assert.equal(legacyItem.lastUsedAt, null);

    // Using memory in chat generation updates lastUsedAt
    modelRouter.routeAndGenerate = async () => ({
      text: 'You enjoy Chess!',
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: null,
      streamed: false
    });

    const genRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'What is my hobby?', model: 'openai' }
    });
    assert.equal(genRes.status, 200);
    // Allow fire-and-forget touchLastUsed write to settle
    await new Promise((r) => setTimeout(r, 80));

    const afterUse = await Memory.findById(legacyId).lean();
    assert.ok(afterUse.lastUsedAt instanceof Date, 'lastUsedAt must be updated when memory is actually used in chat context');

    // Phase 3.2 pending confirmation sets source = 'user_confirmed' and preserves confidence
    const staged = memoryService.stagePendingMemories(userAId, [
      { key: 'editor', value: 'Neovim', category: 'preference', confidence: 0.78, reason: 'Inferred' }
    ]);
    const confirmRes = await srv.request('POST', `/api/chat/memory/pending/${staged[0].id}/confirm`, {
      token: userAToken
    });
    assert.equal(confirmRes.status, 201);
    assert.equal(confirmRes.data.memory.source, 'user_confirmed');
    assert.equal(confirmRes.data.memory.confidence, 0.78);
  });
});
