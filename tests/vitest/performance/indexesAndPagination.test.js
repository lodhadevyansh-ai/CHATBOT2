import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from '../../../server/models/Conversation.js';
import Message from '../../../server/models/Message.js';
import Document from '../../../server/models/Document.js';
import Attachment from '../../../server/models/Attachment.js';
import { AttachmentRepo } from '../../../server/repositories/AttachmentRepo.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from '../security/securityHelpers.js';

function findStage(node, stageName) {
  if (!node || typeof node !== 'object') return null;
  if (node.stage === stageName) return node;
  if (node.inputStage) {
    const found = findStage(node.inputStage, stageName);
    if (found) return found;
  }
  if (Array.isArray(node.inputStages)) {
    for (const child of node.inputStages) {
      const found = findStage(child, stageName);
      if (found) return found;
    }
  }
  return null;
}

describe('Phase 7.6 — MongoDB Indexes, Cursor Pagination & Query Performance Regression Tests', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
    await Promise.all([
      Conversation.syncIndexes(),
      Message.syncIndexes(),
      Document.syncIndexes(),
      Attachment.syncIndexes()
    ]);
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('uses compound IXSCAN with zero in-memory SORT and 1:1 docsExamined on Conversation, Message, and Document queries', async () => {
    const { userA } = await createTestIdentities(ctx.agent);
    const userAId = new mongoose.Types.ObjectId(userA.user.id);
    const baseTime = Date.now() - 100_000;

    const convs = await Conversation.insertMany(
      Array.from({ length: 15 }, (_, i) => ({
        userId: userAId,
        title: `Conv ${i}`,
        updatedAt: new Date(baseTime + i * 1000)
      }))
    );
    const targetConvId = convs[0]._id;

    await Message.insertMany(
      Array.from({ length: 30 }, (_, i) => ({
        conversationId: targetConvId,
        userId: userAId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Msg ${i}`,
        createdAt: new Date(baseTime + i * 100)
      }))
    );

    const atts = await Attachment.insertMany(
      Array.from({ length: 10 }, (_, i) => ({
        userId: userAId,
        name: `doc-${i}.txt`,
        mimeType: 'text/plain',
        size: 100,
        storageRef: new mongoose.Types.ObjectId().toString()
      }))
    );

    await Document.insertMany(
      atts.map((a, i) => ({
        userId: userAId,
        attachmentId: a._id,
        filename: a.name,
        mimeType: 'text/plain',
        size: 100,
        status: i % 2 === 0 ? 'completed' : 'failed'
      }))
    );

    // 1. Conversation listing explain
    const convExplain = await Conversation.find({ userId: userAId })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(5)
      .explain('executionStats');
    expect(findStage(convExplain.queryPlanner.winningPlan, 'SORT')).toBeNull();
    expect(findStage(convExplain.queryPlanner.winningPlan, 'IXSCAN')?.indexName).toBe('userId_1_updatedAt_-1__id_-1');
    expect(convExplain.executionStats.totalDocsExamined).toBe(5);

    // 2. Conversation messages explain
    const msgExplain = await Message.find({ conversationId: targetConvId, userId: userAId })
      .sort({ createdAt: 1, _id: 1 })
      .limit(10)
      .explain('executionStats');
    expect(findStage(msgExplain.queryPlanner.winningPlan, 'SORT')).toBeNull();
    expect(findStage(msgExplain.queryPlanner.winningPlan, 'IXSCAN')?.indexName).toBe(
      'conversationId_1_userId_1_createdAt_1__id_1'
    );
    expect(msgExplain.executionStats.totalDocsExamined).toBe(10);

    // 3. Status-filtered documents explain
    const docExplain = await Document.find({ userId: userAId, status: 'completed' })
      .sort({ createdAt: -1, _id: -1 })
      .limit(3)
      .explain('executionStats');
    expect(findStage(docExplain.queryPlanner.winningPlan, 'SORT')).toBeNull();
    expect(findStage(docExplain.queryPlanner.winningPlan, 'IXSCAN')?.indexName).toBe(
      'userId_1_status_1_createdAt_-1__id_-1'
    );
    expect(docExplain.executionStats.totalDocsExamined).toBe(3);
  });

  it('supports deterministic cursor pagination with duplicate timestamps, bounds validation, and user isolation', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);
    const userAId = new mongoose.Types.ObjectId(userA.user.id);
    const userBId = new mongoose.Types.ObjectId(userB.user.id);
    const sameTimestamp = new Date('2026-01-01T00:00:00.000Z');

    // Insert 5 conversations for User A with IDENTICAL timestamps (tests _id tie-breaking)
    await Conversation.insertMany(
      Array.from({ length: 5 }, (_, i) => ({
        userId: userAId,
        title: `Tied Conv ${i + 1}`,
        updatedAt: sameTimestamp,
        createdAt: sameTimestamp
      }))
    );
    // Insert 3 conversations for User B
    await Conversation.insertMany(
      Array.from({ length: 3 }, (_, i) => ({
        userId: userBId,
        title: `User B Conv ${i + 1}`,
        updatedAt: sameTimestamp,
        createdAt: sameTimestamp
      }))
    );

    // Page 1 (limit=2)
    const p1 = await ctx.agent
      .get('/api/chat/conversations?limit=2')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(p1.status).toBe(200);
    expect(p1.body.conversations).toHaveLength(2);
    expect(p1.body.pagination.hasMore).toBe(true);
    expect(p1.body.pagination.nextCursor).toBeTruthy();

    // Page 2 via cursor
    const p2 = await ctx.agent
      .get(`/api/chat/conversations?limit=2&cursor=${encodeURIComponent(p1.body.pagination.nextCursor)}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(p2.status).toBe(200);
    expect(p2.body.conversations).toHaveLength(2);
    expect(p2.body.pagination.hasMore).toBe(true);

    // Page 3 via cursor (final 1 item)
    const p3 = await ctx.agent
      .get(`/api/chat/conversations?limit=2&cursor=${encodeURIComponent(p2.body.pagination.nextCursor)}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(p3.status).toBe(200);
    expect(p3.body.conversations).toHaveLength(1);
    expect(p3.body.pagination.hasMore).toBe(false);
    expect(p3.body.pagination.nextCursor).toBeNull();

    // Verify zero duplicates, zero missing items, and zero User B leakage
    const allIds = [
      ...p1.body.conversations,
      ...p2.body.conversations,
      ...p3.body.conversations
    ].map((c) => c.id);
    expect(new Set(allIds).size).toBe(5);

    // Invalid cursor and out-of-bounds limit rejected with 400
    expect(
      (await ctx.agent.get('/api/chat/conversations?cursor=not-valid').set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(400);
    expect(
      (await ctx.agent.get('/api/chat/conversations?limit=500').set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(400);
  });

  it('avoids unnecessary attachment DB queries on text-only conversation retrieval', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const createConv = await ctx.agent
      .post('/api/chat/conversations')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ title: 'Text Only Chat' });
    const convId = createConv.body.conversation.id;

    await ctx.agent
      .post(`/api/chat/conversations/${convId}/messages`)
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ question: 'Hello', answer: 'World' });

    const listSpy = vi.spyOn(AttachmentRepo, 'listByUser');
    const findByIdsSpy = vi.spyOn(AttachmentRepo, 'findByIdsForUser');

    const res = await ctx.agent
      .get(`/api/chat/conversations/${convId}`)
      .set('Authorization', `Bearer ${userA.token}`);

    expect(res.status).toBe(200);
    expect(res.body.conversation.messages).toHaveLength(1);
    expect(listSpy).not.toHaveBeenCalled();
    expect(findByIdsSpy).not.toHaveBeenCalled();

    // Out-of-bounds message limit rejected with 400
    const badLimit = await ctx.agent
      .get(`/api/chat/conversations/${convId}?limit=999`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(badLimit.status).toBe(400);
  });
});
