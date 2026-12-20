import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ingestUploadedDocument } from '../../../server/services/documentIngestionService.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from './securityHelpers.js';

const deterministicEmbedService = {
  isConfigured: () => true,
  embedText: async () => ({
    embedding: [0.1, 0.2, 0.3],
    provider: 'test',
    model: 'test-embed'
  })
};

describe('Security Regression — Authorization & User Isolation Matrix', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await createSecurityTestContext({
      documentsIngestFn: (params) =>
        ingestUploadedDocument({
          ...params,
          embedSvc: deterministicEmbedService
        })
    });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('prevents User B from reading, modifying, truncating, or deleting User A conversations & messages', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    // User A creates a conversation and adds a message pair
    const createConv = await ctx.agent
      .post('/api/chat/conversations')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ title: 'User A Private Chat' });
    expect(createConv.status).toBe(201);
    const convAId = createConv.body.conversation.id;

    const addMsg = await ctx.agent
      .post(`/api/chat/conversations/${convAId}/messages`)
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ question: 'My confidential plan', answer: 'Private answer' });
    expect(addMsg.status).toBe(201);

    const getOwn = await ctx.agent
      .get(`/api/chat/conversations/${convAId}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(getOwn.status).toBe(200);
    const msgAId = getOwn.body.conversation.messages[0].userMessageId;

    // User B lists conversations — must NOT see User A's conversation
    const listB = await ctx.agent
      .get('/api/chat/conversations')
      .set('Authorization', `Bearer ${userB.token}`);
    expect(listB.status).toBe(200);
    expect(listB.body.conversations).toHaveLength(0);

    // User B tries direct ID access across all conversation verbs
    const getB = await ctx.agent
      .get(`/api/chat/conversations/${convAId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(getB.status).toBe(404);

    const patchB = await ctx.agent
      .patch(`/api/chat/conversations/${convAId}`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ title: 'Hijacked Title' });
    expect(patchB.status).toBe(404);

    const postMsgB = await ctx.agent
      .post(`/api/chat/conversations/${convAId}/messages`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ question: 'Injected message', answer: 'Injected answer' });
    expect(postMsgB.status).toBe(404);

    const truncateB = await ctx.agent
      .post(`/api/chat/conversations/${convAId}/truncate`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ fromMessageId: msgAId });
    expect(truncateB.status).toBe(404);

    const deleteB = await ctx.agent
      .delete(`/api/chat/conversations/${convAId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(deleteB.status).toBe(404);

    // Verify User A's conversation & message remain intact
    const verifyA = await ctx.agent
      .get(`/api/chat/conversations/${convAId}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(verifyA.status).toBe(200);
    expect(verifyA.body.conversation.title).toBe('User A Private Chat');
    expect(verifyA.body.conversation.messages).toHaveLength(1);
  });

  it('prevents User B from accessing, editing, or deleting User A memories', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    const createMem = await ctx.agent
      .post('/api/chat/memory')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ key: 'secret_project', value: 'Project Apollo', category: 'project' });
    expect(createMem.status).toBe(201);
    const memAId = createMem.body.memory._id || createMem.body.memory.id;

    // User B lists memories — must be empty
    const listB = await ctx.agent
      .get('/api/chat/memory')
      .set('Authorization', `Bearer ${userB.token}`);
    expect(listB.status).toBe(200);
    expect(listB.body.memories).toHaveLength(0);

    // User B tries to edit User A's memory
    const patchB = await ctx.agent
      .patch(`/api/chat/memory/${memAId}`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ value: 'Tampered Value' });
    expect(patchB.status).toBe(404);

    // User B tries to delete User A's memory
    const delB = await ctx.agent
      .delete(`/api/chat/memory/${memAId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(delB.status).toBe(404);

    // User A's memory is untouched
    const listA = await ctx.agent
      .get('/api/chat/memory')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(listA.status).toBe(200);
    expect(listA.body.memories).toHaveLength(1);
    expect(listA.body.memories[0].value).toBe('Project Apollo');
  });

  it('prevents User B from accessing, attaching, summarizing, or deleting User A documents', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    const uploadA = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        filename: 'private-notes.txt',
        mimeType: 'text/plain',
        data: Buffer.from('Top secret quarterly numbers for User A.').toString('base64')
      });
    expect(uploadA.status).toBe(201);
    const docAId = uploadA.body.document.id;

    // User B creates their own conversation and attempts to attach User A's document
    const convB = await ctx.agent
      .post('/api/chat/conversations')
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ title: 'User B Chat' });
    const convBId = convB.body.conversation.id;

    const attachForeign = await ctx.agent
      .put(`/api/chat/conversations/${convBId}/documents`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ documentIds: [docAId] });
    expect(attachForeign.status).toBe(404);

    const getDocB = await ctx.agent
      .get(`/api/documents/${docAId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(getDocB.status).toBe(404);

    const summaryB = await ctx.agent
      .post(`/api/documents/${docAId}/summary`)
      .set('Authorization', `Bearer ${userB.token}`)
      .send({});
    expect(summaryB.status).toBe(404);

    const deleteDocB = await ctx.agent
      .delete(`/api/documents/${docAId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(deleteDocB.status).toBe(404);

    const listDocsB = await ctx.agent
      .get('/api/documents')
      .set('Authorization', `Bearer ${userB.token}`);
    expect(listDocsB.status).toBe(200);
    expect(listDocsB.body.documents).toHaveLength(0);
  });

  it('ignores spoofed userId fields in request payloads and handles guessed ObjectIds safely', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    // User B tries to create a conversation with userId set to User A
    const spoofedConv = await ctx.agent
      .post('/api/chat/conversations')
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ title: 'Spoofed Owner Chat', userId: userA.user.id });
    expect(spoofedConv.status).toBe(201);
    expect(spoofedConv.body.conversation.userId).toBe(userB.user.id);

    // User B tries to create a memory with userId set to User A
    const spoofedMem = await ctx.agent
      .post('/api/chat/memory')
      .set('Authorization', `Bearer ${userB.token}`)
      .send({ key: 'role_attempt', value: 'spoof', userId: userA.user.id });
    expect(spoofedMem.status).toBe(201);

    const memsA = await ctx.agent
      .get('/api/chat/memory')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(memsA.body.memories).toHaveLength(0);

    // Guessed valid MongoDB ObjectId returns 404 across endpoints
    const guessedId = new mongoose.Types.ObjectId().toString();
    expect(
      (await ctx.agent.get(`/api/chat/conversations/${guessedId}`).set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(404);
    expect(
      (await ctx.agent.get(`/api/documents/${guessedId}`).set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(404);
    expect(
      (await ctx.agent.delete(`/api/chat/memory/${guessedId}`).set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(404);
  });

  it('enforces strict admin-only authorization on admin endpoints', async () => {
    const { userA, admin } = await createTestIdentities(ctx.agent);
    expect(userA.user.role).toBe('user');
    expect(admin.user.role).toBe('admin');

    const adminRoutes = [
      ['get', '/api/analytics/overview'],
      ['get', '/api/analytics/export?format=json'],
      ['post', '/api/analytics/reset'],
      ['get', '/api/models/diagnostics'],
      ['post', '/api/models/refresh']
    ];

    for (const [method, path] of adminRoutes) {
      const unauth = await ctx.agent[method](path);
      expect(unauth.status, `Unauth ${method.toUpperCase()} ${path}`).toBe(401);

      const nonAdmin = await ctx.agent[method](path).set('Authorization', `Bearer ${userA.token}`);
      expect(nonAdmin.status, `Non-admin ${method.toUpperCase()} ${path}`).toBe(403);
    }

    // Admin succeeds on read/export/diagnostics endpoints
    const adminOverview = await ctx.agent
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminOverview.status).toBe(200);
    expect(adminOverview.body.success).toBe(true);

    const adminExport = await ctx.agent
      .get('/api/analytics/export?format=csv')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminExport.status).toBe(200);

    const adminDiag = await ctx.agent
      .get('/api/models/diagnostics')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminDiag.status).toBe(200);
  });
});
