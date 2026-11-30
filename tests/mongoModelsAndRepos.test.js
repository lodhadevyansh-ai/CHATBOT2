import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';
import { createTestAppServer } from './helpers/testServer.js';
import {
  connectDB,
  disconnectDB,
  isMongoConnected,
  getMongoStatus,
  getReadinessStatus,
  MongoConnectionError
} from '../server/db/mongo.js';
import User from '../server/models/User.js';
import Conversation from '../server/models/Conversation.js';
import Message from '../server/models/Message.js';
import Attachment from '../server/models/Attachment.js';
import Memory from '../server/models/Memory.js';
import AnalyticsEvent from '../server/models/AnalyticsEvent.js';
import PasswordResetToken from '../server/models/PasswordResetToken.js';
import RefreshToken from '../server/models/RefreshToken.js';
import {
  UserRepo,
  ConversationRepo,
  MessageRepo,
  AttachmentRepo,
  MemoryRepo,
  AnalyticsEventRepo,
  PasswordResetTokenRepo,
  RefreshTokenRepo,
  DuplicateKeyError
} from '../server/repositories/index.js';

describe('Phase 1D MongoDB Models, Repositories & Startup Readiness (Real Ephemeral MongoDB)', () => {
  let mongo;
  let srv;

  before(async () => {
    mongo = await startEphemeralMongo();
    srv = await createTestAppServer({ connectMongo: false });
  });

  after(async () => {
    await disconnectDB();
    await srv.close();
    if (mongo) {
      await mongo.stop();
    }
  });

  // --- 1D.3 Startup & Readiness Policy Tests ---

  it('1D.3: fails fast when MongoDB is unreachable under fail-fast policy without leaking credentials', async () => {
    const fakeCredUri = 'mongodb://secretuser:supersecretpass@127.0.0.1:1/chatbot_fail';
    await assert.rejects(
      () => connectDB({ uri: fakeCredUri, startupPolicy: 'fail-fast', serverSelectionTimeoutMS: 500 }),
      (err) => {
        assert.ok(err instanceof MongoConnectionError);
        assert.ok(!err.message.includes('secretuser'));
        assert.ok(!err.message.includes('supersecretpass'));
        assert.ok(!err.message.includes('mongodb://'));
        return true;
      }
    );
    const status = getMongoStatus();
    assert.equal(status.connected, false);
    assert.equal(status.uri, undefined, 'getMongoStatus() must never expose uri');
  });

  it('1D.3: enters explicit degraded mode and reports 503 not_ready on /api/ready when unreachable under degraded policy', async () => {
    const res = await connectDB({
      uri: 'mongodb://127.0.0.1:1/chatbot_degraded',
      startupPolicy: 'degraded',
      serverSelectionTimeoutMS: 500
    });
    assert.equal(res.connected, false);
    assert.equal(res.mode, 'degraded');

    const readyHttp = await srv.request('GET', '/api/ready');
    assert.equal(readyHttp.status, 503);
    assert.equal(readyHttp.data.status, 'not_ready');
    assert.equal(readyHttp.data.database.connected, false);
    assert.equal(readyHttp.data.database.mode, 'degraded');
    assert.equal(readyHttp.data.database.uri, undefined);
  });

  it('1D.3: connects cleanly, enables sanitizeFilter, reports 200 ready, and never exposes URI', async () => {
    const res = await connectDB({
      uri: mongo.uri,
      startupPolicy: 'fail-fast',
      serverSelectionTimeoutMS: 3000
    });
    assert.equal(res.connected, true);
    assert.equal(isMongoConnected(), true);
    assert.equal(mongoose.get('sanitizeFilter'), true);

    const status = getMongoStatus();
    assert.equal(status.connected, true);
    assert.equal(status.mode, 'connected');
    assert.equal(status.uri, undefined);
    assert.ok(!status.statusMessage.includes('mongodb://'));

    const readyHttp = await srv.request('GET', '/api/ready');
    assert.equal(readyHttp.status, 200);
    assert.equal(readyHttp.data.status, 'ready');
    assert.equal(readyHttp.data.database.connected, true);
    assert.equal(readyHttp.data.database.uri, undefined);

    // Ensure all unique & TTL indexes are built before model/repo tests
    await Promise.all([
      User.syncIndexes(),
      Conversation.syncIndexes(),
      Message.syncIndexes(),
      Attachment.syncIndexes(),
      Memory.syncIndexes(),
      AnalyticsEvent.syncIndexes(),
      PasswordResetToken.syncIndexes(),
      RefreshToken.syncIndexes()
    ]);
  });

  // --- 1D.1 & 1D.2 Model Validation, Unique Indexes & Concurrent Race Tests ---

  it('1D.1 & 1D.2: enforces schema validation, unique email/username indexes, and concurrent signup E11000 handling', async () => {
    // Invalid user (missing passwordHash & bad email)
    await assert.rejects(() => User.create({ username: 'ab', email: 'not-an-email' }));

    // Concurrent signup race with identical email (different casing)
    const results = await Promise.allSettled([
      UserRepo.create({ username: 'RaceUser1', email: 'RACE@Example.com', passwordHash: 'hash1' }),
      UserRepo.create({ username: 'RaceUser2', email: 'race@example.com', passwordHash: 'hash2' })
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof DuplicateKeyError);
    assert.equal(rejected[0].reason.field, 'email');

    // Duplicate username (case-insensitive)
    await assert.rejects(
      () => UserRepo.create({
        username: fulfilled[0].value.username.toUpperCase(),
        email: 'unique_other@example.com',
        passwordHash: 'hash3'
      }),
      (err) => err instanceof DuplicateKeyError && err.field === 'username'
    );

    // Verify TTL indexes exist on PasswordResetToken and RefreshToken
    const prtIndexes = await PasswordResetToken.collection.indexes();
    assert.ok(prtIndexes.some((idx) => idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0));
    const rtIndexes = await RefreshToken.collection.indexes();
    assert.ok(rtIndexes.some((idx) => idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0));
  });

  // --- 1D.2 User-Scoped Repository CRUD, GridFS Attachments, Memory Compat & Filter Sanitization ---

  it('1D.2: enforces strict user-scoped CRUD across Conversation, Message, Attachment (GridFS), Memory, Analytics, and Token repos', async () => {
    const userA = await UserRepo.create({
      username: 'repo_user_a',
      email: 'repoa@example.com',
      passwordHash: 'hashA'
    });
    const userB = await UserRepo.create({
      username: 'repo_user_b',
      email: 'repob@example.com',
      passwordHash: 'hashB'
    });

    // Conversation & Message ownership
    const convA = await ConversationRepo.create(userA._id, { title: 'User A Private Chat' });
    assert.equal(await ConversationRepo.findByIdForUser(convA._id, userB._id), null);
    assert.equal(await ConversationRepo.renameForUser(convA._id, userB._id, 'Hijack'), null);
    assert.equal(await ConversationRepo.deleteForUser(convA._id, userB._id), false);

    // GridFS Attachment upload, read, ownership check, and delete
    const sampleBytes = Buffer.from('Hello GridFS Phase 1D binary content!', 'utf-8');
    const attA = await AttachmentRepo.uploadAndCreate({
      userId: userA._id,
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: sampleBytes,
      extractedText: 'Hello GridFS Phase 1D binary content!'
    });
    assert.equal(attA.storageBackend, 'gridfs');
    assert.ok(typeof attA.storageRef === 'string' && attA.storageRef.length > 0);
    assert.equal(attA.data, undefined, 'Attachment document must not store raw base64 data');

    // User B cannot read or delete User A's attachment
    assert.equal(await AttachmentRepo.readBytesForUser(attA._id, userB._id), null);
    assert.equal(await AttachmentRepo.deleteForUser(attA._id, userB._id), false);

    // User A can read exact bytes back from GridFS
    const downloaded = await AttachmentRepo.readBytesForUser(attA._id, userA._id);
    assert.equal(downloaded.buffer.toString('utf-8'), sampleBytes.toString('utf-8'));

    // Message linked to conversation & attachment
    const msgA = await MessageRepo.create({
      conversationId: convA._id,
      userId: userA._id,
      role: 'user',
      content: 'Summarize notes.txt',
      attachmentIds: [attA._id],
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      latencyMs: 120,
      usage: { prompt: 15, completion: 30 }
    });
    await ConversationRepo.touchOnNewMessage(convA._id, userA._id, 1);

    const msgsA = await MessageRepo.listByConversationForUser(convA._id, userA._id);
    assert.equal(msgsA.length, 1);
    assert.equal(msgsA[0]._id.toString(), msgA._id.toString());
    const msgsB = await MessageRepo.listByConversationForUser(convA._id, userB._id);
    assert.equal(msgsB.length, 0);

    // Memory backward compatibility (string userId + extended source/confidence/lastUsedAt)
    const mem = await MemoryRepo.upsertForUser('legacy-uuid-user-a', {
      key: 'Name',
      value: 'Alex',
      category: 'identity',
      source: 'manual',
      confidence: 0.95
    });
    assert.equal(mem.key, 'name');
    assert.equal(mem.source, 'manual');
    assert.equal(mem.confidence, 0.95);
    assert.equal(await MemoryRepo.deleteByIdForUser('legacy-uuid-user-b', mem._id.toString()), false);

    // Filter sanitization verification: sanitizeFilter wraps {$ne:null} as {$eq:{$ne:null}}, causing a CastError instead of matching all users
    await assert.rejects(
      () => User.find({ email: { $ne: null } }).lean(),
      /Cast to string failed/i
    );

    // PasswordResetToken & RefreshToken repos
    const prt = await PasswordResetTokenRepo.create({
      userId: userA._id,
      tokenHash: 'hash_reset_123',
      expiresAt: new Date(Date.now() + 60_000)
    });
    const activePrt = await PasswordResetTokenRepo.findActiveByUserId(userA._id);
    assert.equal(activePrt._id.toString(), prt._id.toString());
    await PasswordResetTokenRepo.markUsed(prt._id);
    assert.equal(await PasswordResetTokenRepo.findActiveByUserId(userA._id), null);

    const rt = await RefreshTokenRepo.create({
      userId: userA._id,
      tokenHash: 'hash_refresh_123',
      expiresAt: new Date(Date.now() + 3600_000),
      userAgent: 'TestAgent/1.0'
    });
    assert.ok(await RefreshTokenRepo.findActiveByHash(rt.tokenHash));
    await RefreshTokenRepo.revokeByHash(rt.tokenHash);
    assert.equal(await RefreshTokenRepo.findActiveByHash(rt.tokenHash), null);

    // AnalyticsEvent repo
    await AnalyticsEventRepo.record({
      userId: userA._id,
      type: 'message',
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      latencyMs: 120
    });
    const events = await AnalyticsEventRepo.queryByRange({ type: 'message' });
    assert.equal(events.length, 1);

    // Cleanup attachment from GridFS
    assert.equal(await AttachmentRepo.deleteForUser(attA._id, userA._id), true);
  });

  // --- 1D.3 Disconnection Readiness Transition ---

  it('1D.3: updates readiness state to 503 not_ready after disconnecting from MongoDB', async () => {
    assert.equal(getReadinessStatus().ready, true);
    await disconnectDB();
    assert.equal(isMongoConnected(), false);

    const readyAfter = await srv.request('GET', '/api/ready');
    assert.equal(readyAfter.status, 503);
    assert.equal(readyAfter.data.status, 'not_ready');
    assert.equal(readyAfter.data.database.connected, false);
    assert.equal(readyAfter.data.database.uri, undefined);
  });
});
