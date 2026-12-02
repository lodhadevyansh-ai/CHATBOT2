import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import mongoose from 'mongoose';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';
import { connectDB, disconnectDB } from '../server/db/mongo.js';
import { runMigration } from '../server/scripts/migrate-json-to-mongo.js';
import { AccountDeletionService } from '../server/services/accountDeletionService.js';
import { jsonReadFallback } from '../server/db/jsonFallback.js';
import User from '../server/models/User.js';
import Conversation from '../server/models/Conversation.js';
import Message from '../server/models/Message.js';
import Attachment from '../server/models/Attachment.js';
import Memory from '../server/models/Memory.js';
import AnalyticsEvent from '../server/models/AnalyticsEvent.js';
import {
  AttachmentRepo,
  PasswordResetTokenRepo,
  RefreshTokenRepo,
  AnalyticsEventRepo
} from '../server/repositories/index.js';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('Phase 1E Migration, Cut-Over, Fallback & Cascading Account Deletion Tests', () => {
  let mongo;
  let fixtureDir;
  let backupDir;

  before(async () => {
    mongo = await startEphemeralMongo();
    await connectDB({ uri: mongo.uri, startupPolicy: 'fail-fast' });

    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-mig-src-'));
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-mig-bak-'));

    const sampleAttachmentBytes = Buffer.from('GridFS migrated attachment payload', 'utf-8');
    const sampleDbJson = {
      users: [
        {
          id: 'legacy-u1',
          username: 'MigUser1',
          email: 'mig1@example.com',
          passwordHash: '$2b$10$dummyhashvalueforuser1000000000000000000000000000000',
          createdAt: '2026-01-10T10:00:00.000Z'
        },
        {
          id: 'legacy-u2',
          username: 'MigUser2',
          email: 'mig2@example.com',
          passwordHash: '$2b$10$dummyhashvalueforuser2000000000000000000000000000000',
          createdAt: '2026-01-11T10:00:00.000Z'
        },
        // Invalid user (missing passwordHash & bad email)
        {
          id: 'legacy-bad',
          username: 'x',
          email: 'not-an-email'
        }
      ],
      conversations: [
        {
          id: 'legacy-c1',
          userId: 'legacy-u1',
          title: 'First Migrated Chat',
          createdAt: '2026-01-12T10:00:00.000Z',
          updatedAt: '2026-01-12T10:05:00.000Z',
          messages: [
            {
              id: 'm1',
              question: 'First question',
              answer: 'First answer',
              attachments: [
                {
                  name: 'doc.txt',
                  mimeType: 'text/plain',
                  data: `data:text/plain;base64,${sampleAttachmentBytes.toString('base64')}`,
                  text: 'GridFS migrated attachment payload'
                }
              ],
              timestamp: '2026-01-12T10:01:00.000Z'
            },
            {
              id: 'm2',
              question: 'Second question',
              answer: 'Second answer',
              attachments: [],
              timestamp: '2026-01-12T10:04:00.000Z'
            }
          ]
        },
        // Conversation with missing user reference
        {
          id: 'legacy-orphan-conv',
          userId: 'nonexistent-user',
          title: 'Orphaned Chat',
          messages: []
        }
      ],
      memories: [
        {
          id: 'mem1',
          userId: 'legacy-u1',
          key: 'name',
          value: 'Old Name',
          category: 'identity',
          createdAt: '2026-01-10T10:00:00.000Z',
          updatedAt: '2026-01-10T10:00:00.000Z'
        },
        // Duplicate memory with newer updatedAt -> must win!
        {
          id: 'mem2',
          userId: 'legacy-u1',
          key: 'name',
          value: 'Newest Name',
          category: 'identity',
          createdAt: '2026-01-10T10:00:00.000Z',
          updatedAt: '2026-02-01T10:00:00.000Z'
        },
        // Invalid memory (empty value)
        {
          id: 'mem-bad',
          userId: 'legacy-u1',
          key: 'broken',
          value: ''
        }
      ]
    };

    const sampleAnalyticsJson = {
      totalMessages: 3,
      dailyStats: {
        '2026-01-12': {
          messages: 3,
          activeUsers: ['legacy-u1'],
          newSignups: 1,
          models: { auto: 2, gemini: 1 }
        }
      }
    };

    fs.writeFileSync(path.join(fixtureDir, 'db.json'), JSON.stringify(sampleDbJson, null, 2));
    fs.writeFileSync(path.join(fixtureDir, 'analytics.json'), JSON.stringify(sampleAnalyticsJson, null, 2));
    fs.copyFileSync(path.join(fixtureDir, 'db.json'), path.join(backupDir, 'db.json'));
    fs.copyFileSync(path.join(fixtureDir, 'analytics.json'), path.join(backupDir, 'analytics.json'));
  });

  after(async () => {
    await disconnectDB();
    await mongo.stop();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  it('1E.1: dry-run reports counts, duplicates, invalid records & missing refs without modifying MongoDB or source JSON files', async () => {
    const dbFile = path.join(fixtureDir, 'db.json');
    const analyticsFile = path.join(fixtureDir, 'analytics.json');
    const dbHashBefore = sha256(dbFile);
    const analyticsHashBefore = sha256(analyticsFile);

    const dryReport = await runMigration({ mode: 'dry-run', dataDir: fixtureDir });
    assert.equal(dryReport.mode, 'dry-run');
    assert.equal(dryReport.modifiedDatabase, false);
    assert.equal(dryReport.sourceCounts.users, 3);
    assert.equal(dryReport.invalid.users.length, 1);
    assert.equal(dryReport.invalid.memories.length, 1);
    assert.equal(dryReport.missingReferences.conversations.length, 1);
    assert.equal(dryReport.duplicates.memories.length, 1);
    assert.equal(dryReport.targetCounts.users, 0);
    assert.equal(await User.countDocuments(), 0);
    assert.equal(sha256(dbFile), dbHashBefore);
    assert.equal(sha256(analyticsFile), analyticsHashBefore);
  });

  it('1E.1: execute rejects missing or SHA-256 mismatched backup without writing to MongoDB', async () => {
    // Missing backup must fail
    await assert.rejects(() => runMigration({ mode: 'execute', dataDir: fixtureDir }));
    assert.equal(await User.countDocuments(), 0);

    // Mismatched backup (tampered db.json) must fail
    const badBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-bad-bak-'));
    try {
      fs.writeFileSync(path.join(badBackupDir, 'db.json'), '{"users":[]}');
      fs.copyFileSync(path.join(fixtureDir, 'analytics.json'), path.join(badBackupDir, 'analytics.json'));

      await assert.rejects(
        () => runMigration({ mode: 'execute', dataDir: fixtureDir, backupDir: badBackupDir }),
        /checksum mismatch/i
      );
      assert.equal(await User.countDocuments(), 0);
    } finally {
      fs.rmSync(badBackupDir, { recursive: true, force: true });
    }
  });

  it('1E.1: execute preserves existing MongoDB-only records while migrating all types idempotently, preserving timestamps/order & GridFS bytes, and passing --verify', async () => {
    // Seed pre-existing MongoDB-only records (must be preserved untouched by migration)
    const mongoOnlyUser = await User.create({
      username: 'MongoOnlyUser',
      email: 'mongo-only@example.com',
      passwordHash: '$2b$10$dummyhashvalueformongoonlyuser0000000000000000000000000'
    });
    const mongoOnlyMem = await Memory.create({
      userId: mongoOnlyUser._id.toString(),
      key: 'editor',
      value: 'neovim',
      category: 'preference'
    });
    const mongoOnlyEvent = await AnalyticsEvent.create({
      userId: mongoOnlyUser._id,
      type: 'message',
      model: 'gemini',
      status: 'ok'
    });

    // Execute with verified backup
    const exec1 = await runMigration({ mode: 'execute', dataDir: fixtureDir, backupDir });
    assert.equal(exec1.backupVerified, true);
    assert.equal(exec1.targetCounts.users, 3); // 2 migrated + 1 pre-existing MongoDB-only
    assert.equal(exec1.targetCounts.conversations, 1);
    assert.equal(exec1.targetCounts.messages, 4); // 2 Q&A pairs = 4 messages
    assert.equal(exec1.targetCounts.attachments, 1);
    assert.equal(exec1.targetCounts.memories, 2); // 1 migrated + 1 pre-existing MongoDB-only
    assert.equal(exec1.targetCounts.analyticsEvents, 5); // 4 migrated + 1 pre-existing MongoDB-only

    // Re-running execute must be 100% idempotent (zero duplicates!)
    const exec2 = await runMigration({ mode: 'execute', dataDir: fixtureDir, backupDir });
    assert.deepEqual(exec2.targetCounts, exec1.targetCounts);
    assert.equal(exec2.migrated.users, 0);
    assert.equal(exec2.migrated.conversations, 0);
    assert.equal(exec2.migrated.messages, 0);
    assert.equal(exec2.migrated.attachments, 0);
    assert.equal(exec2.migrated.analyticsEvents, 0);

    // Pre-existing MongoDB-only records remain completely intact
    assert.ok(await User.findById(mongoOnlyUser._id).lean());
    const preservedMem = await Memory.findById(mongoOnlyMem._id).lean();
    assert.equal(preservedMem?.value, 'neovim');
    assert.ok(await AnalyticsEvent.findById(mongoOnlyEvent._id).lean());

    // Check legacyId, timestamps, message ordering, GridFS content, and memory deduplication
    const u1 = await User.findOne({ legacyId: 'legacy-u1' }).lean();
    assert.equal(new Date(u1.createdAt).toISOString(), '2026-01-10T10:00:00.000Z');

    const conv = await Conversation.findOne({ legacyId: 'legacy-c1' }).lean();
    assert.equal(conv.userId.toString(), u1._id.toString());

    const orderedMsgs = await Message.find({ conversationId: conv._id }).sort({ createdAt: 1 }).lean();
    assert.deepEqual(
      orderedMsgs.map((m) => m.content),
      ['First question', 'First answer', 'Second question', 'Second answer']
    );

    // GridFS attachment readable
    const attDoc = await Attachment.findOne({ userId: u1._id }).lean();
    const downloaded = await AttachmentRepo.readBytesForUser(attDoc._id, u1._id);
    assert.equal(downloaded.buffer.toString('utf-8'), 'GridFS migrated attachment payload');

    // Memory deduplication kept newest updatedAt
    const memDoc = await Memory.findOne({ userId: u1._id.toString(), key: 'name' }).lean();
    assert.equal(memDoc.value, 'Newest Name');

    // Verify mode passes with zero diffs and accounts for MongoDB-only extras separately
    const verifyRes = await runMigration({ mode: 'verify', dataDir: fixtureDir });
    assert.equal(verifyRes.verified, true);
    assert.equal(verifyRes.diffs.length, 0);
    assert.equal(verifyRes.extraTargetRecords.memories, 1);
    assert.equal(verifyRes.extraTargetRecords.analyticsEvents, 1);

    // Clean up MongoDB-only seed records so subsequent tests have a predictable baseline
    await User.deleteOne({ _id: mongoOnlyUser._id });
    await Memory.deleteOne({ _id: mongoOnlyMem._id });
    await AnalyticsEvent.deleteOne({ _id: mongoOnlyEvent._id });
  });

  it('1E.1 (Hardened --verify): catches missing memory/analytics despite extra target records, catches owner mismatch, and stays read-only', async () => {
    const u1 = await User.findOne({ legacyId: 'legacy-u1' }).lean();
    const u2 = await User.findOne({ legacyId: 'legacy-u2' }).lean();

    // 1. Delete migrated memory and add 2 extra unrelated memories (targetCount = 2 > sourceCount = 1)
    const origMem = await Memory.findOne({ userId: u1._id.toString(), key: 'name' }).lean();
    await Memory.deleteOne({ _id: origMem._id });
    const extraMems = await Memory.insertMany([
      { userId: u2._id.toString(), key: 'extra_1', value: 'v1', category: 'fact' },
      { userId: u2._id.toString(), key: 'extra_2', value: 'v2', category: 'fact' }
    ]);

    const verifyMissingMem = await runMigration({ mode: 'verify', dataDir: fixtureDir });
    assert.equal(verifyMissingMem.verified, false);
    assert.ok(verifyMissingMem.diffs.some((d) => d.type === 'missing_memory' && d.key === 'name'));
    // Confirm --verify is read-only (did not recreate the missing memory)
    assert.equal(await Memory.findOne({ userId: u1._id.toString(), key: 'name' }).lean(), null);

    // Restore memory and clean up extra memories
    await Memory.collection.insertOne(origMem);
    await Memory.deleteMany({ _id: mongoose.trusted({ $in: extraMems.map((m) => m._id) }) });

    // 2. Delete one migrated analytics event and add 2 extra unrelated events (targetCount > sourceCount)
    const origEv = await AnalyticsEvent.findOne({ legacyId: 'legacy-daily-2026-01-12-signup-0' }).lean();
    await AnalyticsEvent.deleteOne({ _id: origEv._id });
    const extraEvs = await AnalyticsEvent.insertMany([
      { type: 'message', model: 'gemini', status: 'ok' },
      { type: 'message', model: 'openai', status: 'ok' }
    ]);

    const verifyMissingEv = await runMigration({ mode: 'verify', dataDir: fixtureDir });
    assert.equal(verifyMissingEv.verified, false);
    assert.ok(
      verifyMissingEv.diffs.some(
        (d) => d.type === 'missing_analytics_event' && d.legacyId === 'legacy-daily-2026-01-12-signup-0'
      )
    );

    // Restore analytics event and clean up extras
    await AnalyticsEvent.collection.insertOne(origEv);
    await AnalyticsEvent.deleteMany({ _id: mongoose.trusted({ $in: extraEvs.map((e) => e._id) }) });

    // 3. Conversation ownership mismatch detected
    const conv = await Conversation.findOne({ legacyId: 'legacy-c1' }).lean();
    await Conversation.updateOne({ _id: conv._id }, { $set: { userId: u2._id } });

    const verifyOwnerMismatch = await runMigration({ mode: 'verify', dataDir: fixtureDir });
    assert.equal(verifyOwnerMismatch.verified, false);
    assert.ok(verifyOwnerMismatch.diffs.some((d) => d.type === 'conversation_owner_mismatch'));

    // Restore ownership and confirm clean verification
    await Conversation.updateOne({ _id: conv._id }, { $set: { userId: u1._id } });
    const verifyClean = await runMigration({ mode: 'verify', dataDir: fixtureDir });
    assert.equal(verifyClean.verified, true);
    assert.equal(verifyClean.diffs.length, 0);
  });

  it('1E.2: read-only JSON fallback never modifies JSON files and is strictly gated at the HTTP layer', async () => {
    const dbFile = path.join(fixtureDir, 'db.json');
    const hashBefore = sha256(dbFile);
    // Calling read-only fallback reader directly must not modify the source file
    const convs = jsonReadFallback.getConversationsByUser('legacy-u1');
    assert.ok(Array.isArray(convs));
    assert.equal(sha256(dbFile), hashBefore);

    // Spawn an isolated HTTP test probe with MongoDB disconnected to verify:
    // (a) JSON_READ_FALLBACK=false (default) returns 503 on reads
    // (b) JSON_READ_FALLBACK=true serves read-only GET /api/chat/conversations (200) and rejects POST writes (503)
    const probeScript = `
      import jwt from 'jsonwebtoken';
      import { createTestAppServer } from './tests/helpers/testServer.js';
      import { config } from './server/config/index.js';

      const srv = await createTestAppServer({ connectMongo: false });
      try {
        const token = jwt.sign({ id: 'legacy-u1', tokenVersion: 0 }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
        const getRes = await srv.request('GET', '/api/chat/conversations', { token });
        const postRes = await srv.request('POST', '/api/chat/conversations', { token, body: { title: 'Blocked Write' } });
        console.log(JSON.stringify({ getStatus: getRes.status, getConvs: getRes.data?.conversations || [], postStatus: postRes.status }));
      } finally {
        await srv.close();
      }
    `;

    const runProbe = (fallbackFlag) => {
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          JWT_SECRET: 'fallback-http-test-secret-at-least-32-chars!!',
          DATA_DIR: fixtureDir,
          JSON_READ_FALLBACK: fallbackFlag
        },
        encoding: 'utf-8',
        timeout: 15000
      });
      assert.equal(res.status, 0, `Fallback probe (${fallbackFlag}) failed: ${res.stderr}`);
      const lastLine = res.stdout.trim().split(/\r?\n/).pop();
      return JSON.parse(lastLine);
    };

    const disabledRes = runProbe('false');
    assert.equal(disabledRes.getStatus, 503);
    assert.equal(disabledRes.postStatus, 503);

    const enabledRes = runProbe('true');
    assert.equal(enabledRes.getStatus, 200);
    assert.equal(enabledRes.getConvs.length, 1);
    assert.equal(enabledRes.getConvs[0].title, 'First Migrated Chat');
    assert.equal(enabledRes.postStatus, 503);
    assert.equal(sha256(dbFile), hashBefore);
  });

  it('1E.3: AccountDeletionService cascades deletion of all user records + GridFS blobs without affecting other users', async () => {
    const u1 = await User.findOne({ legacyId: 'legacy-u1' }).lean();
    const u2 = await User.findOne({ legacyId: 'legacy-u2' }).lean();

    // Add extra tokens and analytics linked to u1 and u2
    await PasswordResetTokenRepo.create({
      userId: u1._id,
      tokenHash: 'u1-reset-hash',
      expiresAt: new Date(Date.now() + 60_000)
    });
    await RefreshTokenRepo.create({
      userId: u1._id,
      tokenHash: 'u1-refresh-hash',
      expiresAt: new Date(Date.now() + 3600_000)
    });
    await AnalyticsEventRepo.record({ userId: u1._id, type: 'message', model: 'gemini' });
    await AnalyticsEventRepo.record({ userId: u2._id, type: 'message', model: 'gemini' });

    const attBefore = await Attachment.findOne({ userId: u1._id }).lean();
    const gridFsId = new mongoose.Types.ObjectId(attBefore.storageRef);

    // Delete User 1
    const delResult = await AccountDeletionService.deleteAccount(u1._id);
    assert.equal(delResult.deleted, true);
    assert.equal(delResult.counts.user, 1);
    assert.equal(delResult.counts.conversations, 1);
    assert.equal(delResult.counts.messages, 4);
    assert.equal(delResult.counts.attachments, 1);
    assert.equal(delResult.counts.gridFsBlobs, 1);
    assert.equal(delResult.counts.memories, 1);
    assert.equal(delResult.counts.passwordResetTokens, 1);
    assert.equal(delResult.counts.refreshTokens, 1);
    assert.equal(delResult.counts.analyticsEvents, 1);

    // Verify GridFS blob is actually gone (zero orphaned files)
    const blobAfter = await mongoose.connection.db.collection('attachments.files').findOne({ _id: gridFsId });
    assert.equal(blobAfter, null);

    // Verify User 2 and User 2's analytics are completely intact
    assert.ok(await User.findById(u2._id).lean());
    assert.equal(await AnalyticsEvent.countDocuments({ userId: u2._id }), 1);

    // Safe to retry deletion (idempotent)
    const retryRes = await AccountDeletionService.deleteAccount(u1._id);
    assert.equal(retryRes.alreadyDeleted, true);
  });
});
