import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Phase 2.10 — Server-Side Atomic Chat Message Persistence', () => {
  const savedEnv = {};
  let mongo;
  let srv;
  let disconnectDB;
  let resetAllRateLimiters;
  let Conversation;
  let Message;
  let AnalyticsEvent;
  let AnalyticsEventRepo;
  let MessageRepo;
  let ConversationRepo;
  let modelRouter;
  let persistMessagePairAtomic;
  let streamChatModule;

  let userAToken;
  let userAId;
  let userBToken;
  let userBId;

  let origRouteAndGenerate;

  before(async () => {
    for (const k of ['NODE_ENV', 'MONGODB_URI', 'TEST_JWT_SECRET', 'JWT_SECRET', 'OPENAI_API_KEY']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase210-atomic-persistence-test-secret-32-chars';
    }
    process.env.OPENAI_API_KEY = 'sk-test-phase210-openai-key';

    if (!process.env.MONGODB_URI) {
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [
      testServerMod,
      mongoMod,
      rateLimitMod,
      convModelMod,
      msgModelMod,
      aeModelMod,
      aeRepoMod,
      msgRepoMod,
      convRepoMod,
      routerMod,
      persistMod,
      streamMod
    ] = await Promise.all([
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/models/Conversation.js'),
      import('../server/models/Message.js'),
      import('../server/models/AnalyticsEvent.js'),
      import('../server/repositories/AnalyticsEventRepo.js'),
      import('../server/repositories/MessageRepo.js'),
      import('../server/repositories/ConversationRepo.js'),
      import('../server/ai/modelRouter.js'),
      import('../server/services/chatPersistenceService.js'),
      import('../src/utils/streamChat.js')
    ]);

    disconnectDB = mongoMod.disconnectDB;
    resetAllRateLimiters = rateLimitMod.resetAllRateLimiters;
    Conversation = convModelMod.default;
    Message = msgModelMod.default;
    AnalyticsEvent = aeModelMod.default;
    AnalyticsEventRepo = aeRepoMod.AnalyticsEventRepo;
    MessageRepo = msgRepoMod.MessageRepo;
    ConversationRepo = convRepoMod.ConversationRepo;
    modelRouter = routerMod.modelRouter;
    persistMessagePairAtomic = persistMod.persistMessagePairAtomic;
    streamChatModule = streamMod;

    origRouteAndGenerate = modelRouter.routeAndGenerate;
    resetAllRateLimiters();
    srv = await testServerMod.createTestAppServer();
    await Promise.all([
      Conversation.syncIndexes(),
      Message.syncIndexes(),
      AnalyticsEvent.syncIndexes()
    ]);

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p210_user_a', email: 'p210a@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p210_user_b', email: 'p210b@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userBToken = resB.data.token;
    userBId = resB.data.user.id;
  });

  beforeEach(async () => {
    resetAllRateLimiters();
    modelRouter.circuitBreaker.reset();
    await AnalyticsEventRepo.deleteAll();
  });

  afterEach(() => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
  });

  after(async () => {
    modelRouter.routeAndGenerate = origRouteAndGenerate;
    try {
      const User = (await import('../server/models/User.js')).default;
      const testUserIds = [userAId, userBId].filter(Boolean).map((id) => new mongoose.Types.ObjectId(id));
      await AnalyticsEventRepo.deleteAll();
      if (testUserIds.length > 0) {
        await Message.deleteMany({ userId: mongoose.trusted({ $in: testUserIds }) });
        await Conversation.deleteMany({ userId: mongoose.trusted({ $in: testUserIds }) });
      }
      await User.deleteMany({ email: mongoose.trusted({ $in: ['p210a@example.com', 'p210b@example.com'] }) });
    } catch {
      // Ignore cleanup errors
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

  it('A. Non-streaming /generate saves user + assistant messages atomically with usage metadata and updates conversation', async () => {
    modelRouter.routeAndGenerate = async () => ({
      text: 'Atomic non-streaming answer',
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
      fallbackFrom: 'gemini',
      streamed: false
    });

    // 1. Auto-creates conversation when conversationId is omitted
    const genRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Explain atomic persistence', model: 'openai' }
    });

    assert.equal(genRes.status, 200);
    assert.ok(genRes.data.conversationId);
    assert.ok(genRes.data.userMessage?.id);
    assert.ok(genRes.data.assistantMessage?.id);
    assert.equal(genRes.data.assistantMessage.provider, 'openai');
    assert.equal(genRes.data.assistantMessage.model, 'gpt-4o-mini');
    assert.equal(genRes.data.assistantMessage.fallbackFrom, 'gemini');
    assert.deepEqual(genRes.data.assistantMessage.usage, { prompt: 14, completion: 6, total: 20 });

    // Verify MongoDB state directly
    const conv = await ConversationRepo.findByIdForUser(genRes.data.conversationId, userAId);
    assert.ok(conv);
    assert.equal(conv.messageCount, 2);

    const msgs = await MessageRepo.listByConversationForUser(conv._id, userAId);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].content, 'Explain atomic persistence');
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(msgs[1].content, 'Atomic non-streaming answer');
    assert.equal(msgs[1].provider, 'openai');
    assert.deepEqual(msgs[1].usage, { prompt: 14, completion: 6, total: 20 });

    // Verify conversation GET endpoint returns the saved pair without any second upload
    const histRes = await srv.request('GET', `/api/chat/conversations/${genRes.data.conversationId}`, {
      token: userAToken
    });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.conversation.messages.length, 1);
    assert.equal(histRes.data.conversation.messages[0].question, 'Explain atomic persistence');
    assert.equal(histRes.data.conversation.messages[0].answer, 'Atomic non-streaming answer');
    assert.equal(histRes.data.conversation.messages[0].provider, 'openai');
  });

  it('A2. Streaming /generate/stream persists user + assistant messages on completion and includes IDs in done event', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Streaming Persistence Chat' }
    });
    const convId = convRes.data.conversation.id;

    modelRouter.routeAndGenerate = async ({ onToken }) => {
      onToken?.('Streamed ');
      onToken?.('atomic ');
      onToken?.('reply.');
      return {
        text: 'Streamed atomic reply.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        fallbackFrom: null,
        streamed: true
      };
    };

    const res = await fetch(`${srv.baseUrl}/api/chat/generate/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({
        prompt: 'Stream and save this',
        conversationId: convId,
        model: 'openai'
      })
    });

    assert.equal(res.status, 200);
    const raw = await res.text();
    const events = [];
    streamChatModule.parseSSEBuffer(raw, (event, data) => events.push({ event, data }));

    const doneEvent = events.find((e) => e.event === 'done');
    assert.ok(doneEvent);
    assert.equal(doneEvent.data.conversationId, convId);
    assert.ok(doneEvent.data.userMessage?.id);
    assert.ok(doneEvent.data.assistantMessage?.id);
    assert.equal(doneEvent.data.assistantMessage.provider, 'openai');
    assert.deepEqual(doneEvent.data.assistantMessage.usage, { prompt: 10, completion: 4, total: 14 });

    const msgs = await MessageRepo.listByConversationForUser(convId, userAId);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(msgs[1].content, 'Streamed atomic reply.');
  });

  it('B. Atomicity: rolls back user message and keeps conversation consistent if assistant message write fails', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Rollback Verification Chat' }
    });
    const convId = convRes.data.conversation.id;

    let createCalls = 0;
    const failingMsgRepo = {
      ...MessageRepo,
      async create(payload, opts) {
        createCalls += 1;
        if (payload.role === 'assistant') {
          throw new Error('Simulated assistant write failure');
        }
        return MessageRepo.create(payload, opts);
      }
    };

    await assert.rejects(
      () =>
        persistMessagePairAtomic(
          {
            userId: userAId,
            conversationId: convId,
            userContent: 'Must be rolled back',
            assistantContent: 'Fails to save',
            generationId: 'gen-rollback-test-1',
            provider: 'openai',
            model: 'gpt-4o-mini'
          },
          { MessageRepo: failingMsgRepo }
        ),
      (err) => err.code === 'PERSISTENCE_ERROR'
    );

    assert.ok(createCalls >= 2, 'Expected user and assistant create attempts');
    const msgsAfter = await MessageRepo.listByConversationForUser(convId, userAId);
    assert.equal(msgsAfter.length, 0, 'User message must NOT be left orphaned when assistant persistence fails');

    const convAfter = await ConversationRepo.findByIdForUser(convId, userAId);
    assert.equal(convAfter.messageCount, 0, 'Conversation messageCount must remain consistent on rollback');
  });

  it('B2. Transaction path: uses mongoose session.withTransaction when supported and aborts cleanly on failure', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Transaction Path Chat' }
    });
    const convId = convRes.data.conversation.id;

    let txStarted = false;
    let sessionEnded = false;
    const fakeSession = {
      async withTransaction(fn) {
        txStarted = true;
        return fn();
      },
      async endSession() {
        sessionEnded = true;
      }
    };

    const capturedSessions = [];
    const txAwareMsgRepo = {
      ...MessageRepo,
      async create(payload, opts) {
        capturedSessions.push(opts?.session);
        // Persist without real replica-set session in standalone test mongod while asserting session propagation
        return MessageRepo.create(payload);
      }
    };
    const txAwareConvRepo = {
      ...ConversationRepo,
      async touchOnNewMessage(id, uid, inc, opts) {
        capturedSessions.push(opts?.session);
        return ConversationRepo.touchOnNewMessage(id, uid, inc);
      }
    };

    const saved = await persistMessagePairAtomic(
      {
        userId: userAId,
        conversationId: convId,
        userContent: 'Tx user prompt',
        assistantContent: 'Tx assistant reply',
        generationId: 'gen-tx-path-test-1',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
      },
      {
        startSession: async () => fakeSession,
        MessageRepo: txAwareMsgRepo,
        ConversationRepo: txAwareConvRepo
      }
    );

    assert.equal(txStarted, true);
    assert.equal(sessionEnded, true);
    assert.equal(saved.usedTransaction, true);
    assert.equal(capturedSessions.length, 3);
    assert.ok(capturedSessions.every((s) => s === fakeSession), 'Every write inside transaction must receive the active session');
  });

  it('C. Authorization: rejects foreign conversationId (404), invalid conversationId (400), and keeps guest non-persistent', async () => {
    const convARes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'User A Private Chat' }
    });
    const convAId = convARes.data.conversation.id;

    let providerCalled = false;
    modelRouter.routeAndGenerate = async () => {
      providerCalled = true;
      return { text: 'Should not run', provider: 'openai', model: 'gpt-4o-mini', usage: null, streamed: false };
    };

    // User B tries to write to User A's conversation via /generate
    const foreignRes = await srv.request('POST', '/api/chat/generate', {
      token: userBToken,
      body: { prompt: 'Cross-user write attempt', conversationId: convAId }
    });
    assert.equal(foreignRes.status, 404);
    assert.equal(providerCalled, false, 'Must reject unauthorized conversation BEFORE calling AI');

    // User B tries via /generate/stream
    const foreignStreamRes = await fetch(`${srv.baseUrl}/api/chat/generate/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userBToken}`
      },
      body: JSON.stringify({ prompt: 'Cross-user stream attempt', conversationId: convAId })
    });
    assert.equal(foreignStreamRes.status, 404);
    assert.equal(providerCalled, false);

    // Invalid conversationId returns 400
    const invalidRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Bad ID', conversationId: 'not-a-valid-object-id' }
    });
    assert.equal(invalidRes.status, 400);

    // Guest generation persists zero messages
    const msgCountBefore = await Message.countDocuments({});
    modelRouter.routeAndGenerate = async () => ({
      text: 'Guest reply',
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: null,
      streamed: false
    });
    const guestRes = await srv.request('POST', '/api/chat/generate', {
      body: { prompt: 'Guest hello' }
    });
    assert.equal(guestRes.status, 200);
    assert.equal(guestRes.data.conversationId, undefined);
    assert.equal(await Message.countDocuments({}), msgCountBefore, 'Guest must not persist messages');
  });

  it('D. Duplicate prevention: repeated requests with same idempotencyKey do not duplicate messages or analytics', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Idempotency Test Chat' }
    });
    const convId = convRes.data.conversation.id;

    let providerCalls = 0;
    modelRouter.routeAndGenerate = async () => {
      providerCalls += 1;
      return {
        text: 'Idempotent answer',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        streamed: false
      };
    };

    const key = 'idem-phase210-key-001';
    const first = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Retry me safely', conversationId: convId, idempotencyKey: key }
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.deduplicated, undefined);

    const second = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Retry me safely', conversationId: convId, idempotencyKey: key }
    });
    assert.equal(second.status, 200);
    assert.equal(second.data.deduplicated, true);
    assert.equal(second.data.userMessage.id, first.data.userMessage.id);
    assert.equal(second.data.assistantMessage.id, first.data.assistantMessage.id);
    assert.equal(providerCalls, 1, 'Idempotent retry must not re-invoke AI provider');

    const msgs = await MessageRepo.listByConversationForUser(convId, userAId);
    assert.equal(msgs.length, 2, 'Must contain exactly 1 user + 1 assistant message');

    const eventsCount = await AnalyticsEvent.countDocuments({ generationId: key });
    assert.equal(eventsCount, 1, 'AnalyticsEvent must not be double-counted');
  });

  it('E. Frontend integration: reconciles optimistic IDs cleanly and removes second /messages upload from App.jsx', () => {
    const optimistic = [
      { id: 'temp-u-1', sender: 'user', message: 'Hello' },
      { id: 'temp-a-1', sender: 'robot', message: 'Hi there', isStreaming: true, stopped: false }
    ];

    const reconciled = streamChatModule.reconcilePersistedMessages(optimistic, {
      tempUserMsgId: 'temp-u-1',
      tempAssistantMsgId: 'temp-a-1',
      userMessage: { id: '65f000000000000000000001' },
      assistantMessage: { id: '65f000000000000000000002' },
      finalResponse: 'Hi there!',
      metadata: { provider: 'openai', model: 'gpt-4o-mini', generationId: 'gen-1' }
    });

    assert.equal(reconciled.length, 2, 'No duplicate messages created during reconciliation');
    assert.equal(reconciled[0].id, '65f000000000000000000001');
    assert.equal(reconciled[1].id, '65f000000000000000000002');
    assert.equal(reconciled[1].isStreaming, false);
    assert.equal(reconciled[1].provider, 'openai');

    // Verify src/App.jsx no longer performs the redundant POST /api/chat/conversations/:id/messages upload
    const appSource = fs.readFileSync(path.resolve(__dirname, '../src/App.jsx'), 'utf8');
    assert.equal(
      appSource.includes('/conversations/${currentConvId}/messages'),
      false,
      'Frontend must no longer perform a second message upload after generation'
    );
  });

  it('F. Failure & cancellation: AI failure and stream cancellation do not persist completed assistant messages', async () => {
    const convRes = await srv.request('POST', '/api/chat/conversations', {
      token: userAToken,
      body: { title: 'Failure & Cancel Chat' }
    });
    const convId = convRes.data.conversation.id;

    // 1. AI provider failure -> no message persisted
    modelRouter.routeAndGenerate = async () => {
      const err = new Error('All providers unavailable');
      err.status = 503;
      throw err;
    };

    const failRes = await srv.request('POST', '/api/chat/generate', {
      token: userAToken,
      body: { prompt: 'Trigger AI outage', conversationId: convId }
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.data.provider, null);
    assert.equal((await MessageRepo.listByConversationForUser(convId, userAId)).length, 0);

    // 2. Client disconnects mid-stream -> no partial message persisted
    modelRouter.routeAndGenerate = async ({ signal, onToken }) => {
      onToken?.('Partial ');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 4000);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          const e = new Error('Aborted');
          e.code = 'ABORTED';
          e.callerAborted = true;
          reject(e);
        }, { once: true });
      });
      return { text: 'Partial', provider: 'openai', model: 'gpt-4o-mini', usage: null, streamed: true };
    };

    const ac = new AbortController();
    const streamRes = await fetch(`${srv.baseUrl}/api/chat/generate/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ prompt: 'Cancel mid-stream', conversationId: convId }),
      signal: ac.signal
    });
    const reader = streamRes.body.getReader();
    await reader.read();
    ac.abort();
    try { await reader.cancel(); } catch { /* expected */ }
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(
      (await MessageRepo.listByConversationForUser(convId, userAId)).length,
      0,
      'Cancelled partial stream must NOT persist a completed message pair'
    );
  });
});
