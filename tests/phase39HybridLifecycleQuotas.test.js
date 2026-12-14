import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

let createTestAppServer;
let disconnectDB;
let User;
let AttachmentRepo;
let DocumentRepo;
let DocumentChunkRepo;
let ConversationRepo;
let RagUsageQuota;
let fuseHybridResults;
let createDocumentRetriever;
let keywordRetrieveChunks;
let rerankChunks;
let ingestUploadedDocument;
let reprocessDocumentById;
let deleteDocumentById;
let consumeEmbeddingQuota;
let consumeRetrievalQuota;
let getUserQuotaSummary;
let retrieveChatDocumentContext;

const createdUserIds = [];

function createMockEmbedService({ dimensions = 4, delayMs = 0, fail = false } = {}) {
  return {
    async embedText(text) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (fail) {
        const err = new Error('Simulated embedding provider failure');
        err.code = 'PROVIDER_ERROR';
        throw err;
      }
      const vec = [0.9, 0.3, 0.1, Number(((text.length % 10) / 10).toFixed(2))];
      return {
        embedding: vec.slice(0, dimensions),
        provider: 'openai',
        model: 'text-embedding-3-small'
      };
    },
    async embedQuery() {
      return {
        embedding: [1, 0, 0, 0],
        provider: 'openai',
        model: 'text-embedding-3-small'
      };
    }
  };
}

describe('Phase 3.9: Hybrid Search, Reranking, Document Lifecycle & Quotas', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase39-at-least-32-chars-long';

    const testServerMod = await import('./helpers/testServer.js');
    createTestAppServer = testServerMod.createTestAppServer;

    const mongoMod = await import('../server/db/mongo.js');
    disconnectDB = mongoMod.disconnectDB;

    const userMod = await import('../server/models/User.js');
    User = userMod.default || userMod.User;

    const quotaModelMod = await import('../server/models/RagUsageQuota.js');
    RagUsageQuota = quotaModelMod.default;

    const repoMod = await import('../server/repositories/index.js');
    AttachmentRepo = repoMod.AttachmentRepo;
    DocumentRepo = repoMod.DocumentRepo;
    DocumentChunkRepo = repoMod.DocumentChunkRepo;
    ConversationRepo = repoMod.ConversationRepo;

    const retrieverMod = await import('../server/rag/retriever.js');
    fuseHybridResults = retrieverMod.fuseHybridResults;
    createDocumentRetriever = retrieverMod.createDocumentRetriever;

    const kwMod = await import('../server/rag/keywordRetriever.js');
    keywordRetrieveChunks = kwMod.keywordRetrieveChunks;

    const rerankMod = await import('../server/rag/reranker.js');
    rerankChunks = rerankMod.rerankChunks;

    const ingestMod = await import('../server/services/documentIngestionService.js');
    ingestUploadedDocument = ingestMod.ingestUploadedDocument;
    reprocessDocumentById = ingestMod.reprocessDocumentById;
    deleteDocumentById = ingestMod.deleteDocumentById;

    const quotaMod = await import('../server/services/documentQuotaService.js');
    consumeEmbeddingQuota = quotaMod.consumeEmbeddingQuota;
    consumeRetrievalQuota = quotaMod.consumeRetrievalQuota;
    getUserQuotaSummary = quotaMod.getUserQuotaSummary;

    const chatRagMod = await import('../server/rag/chatRetrievalService.js');
    retrieveChatDocumentContext = chatRagMod.retrieveChatDocumentContext;
  });

  // =========================================================================
  // 1. Hybrid Fusion (RRF) & Reranker Unit Tests
  // =========================================================================
  describe('Hybrid RRF Fusion & Deterministic Reranker', () => {
    it('fuses vector and keyword candidates via RRF, deduplicates chunkIds, and boosts overlap matches', () => {
      const vecChunks = [
        { chunkId: 'c1', documentId: 'd1', filename: 'a.pdf', page: 1, chunkIndex: 0, text: 'Vector top hit', score: 0.92 },
        { chunkId: 'c2', documentId: 'd1', filename: 'a.pdf', page: 2, chunkIndex: 1, text: 'Both vector and keyword hit', score: 0.85 }
      ];
      const kwChunks = [
        { chunkId: 'c2', documentId: 'd1', filename: 'a.pdf', page: 2, chunkIndex: 1, text: 'Both vector and keyword hit', score: 4.5 },
        { chunkId: 'c3', documentId: 'd2', filename: 'b.md', page: null, chunkIndex: 0, text: 'Keyword only exact error code E_QUOTA_429', score: 3.8 }
      ];

      const fused = fuseHybridResults(vecChunks, kwChunks, {
        vectorWeight: 0.65,
        keywordWeight: 0.35,
        rrfK: 60
      });

      assert.equal(fused.length, 3); // deduplicated c2
      assert.equal(fused[0].chunkId, 'c2'); // overlap chunk ranks first!
      assert.ok(fused.some((c) => c.chunkId === 'c3')); // keyword-only hit preserved
    });

    it('reranks deterministically by query coverage & phrase match, respects maxCandidates, and honors enabled=false', () => {
      const candidates = [
        { chunkId: 'c1', documentId: 'd1', filename: 'a.pdf', page: 1, chunkIndex: 0, text: 'General architecture overview.', score: 0.9 },
        { chunkId: 'c2', documentId: 'd2', filename: 'b.pdf', page: 3, chunkIndex: 0, text: 'GridFS attachment cleanup happens on document deletion.', score: 0.85 },
        { chunkId: 'c3', documentId: 'd3', filename: 'c.pdf', page: 2, chunkIndex: 0, text: 'GridFS attachment cleanup only runs when unreferenced.', score: 0.8 }
      ];

      const run1 = rerankChunks('GridFS attachment cleanup', candidates, { enabled: true, topK: 3 });
      const run2 = rerankChunks('GridFS attachment cleanup', candidates, { enabled: true, topK: 3 });
      assert.deepEqual(run1, run2); // deterministic
      // c2 has exact phrase + early position -> promoted ahead of c1
      assert.equal(run1[0].chunkId, 'c2');

      // Disabled reranking preserves original order
      const disabled = rerankChunks('GridFS attachment cleanup', candidates, { enabled: false, topK: 2 });
      assert.deepEqual(
        disabled.map((c) => c.chunkId),
        ['c1', 'c2']
      );

      // maxCandidates cap limits evaluated pool
      const capped = rerankChunks('GridFS attachment cleanup', candidates, {
        enabled: true,
        maxCandidates: 1,
        topK: 3
      });
      assert.equal(capped.length, 1);
      assert.equal(capped[0].chunkId, 'c1');
    });
  });

  // =========================================================================
  // 2. End-to-End Hybrid Retrieval, Reprocessing, Deletion & Quota Tests
  // =========================================================================
  describe('Lifecycle, Hybrid Retrieval & Quota Integration (MongoDB + API)', () => {
    let server;
    let userA;
    let userB;
    let mockEmbed;

    before(async () => {
      mockEmbed = createMockEmbedService({ dimensions: 4 });
      server = await createTestAppServer({
        connectMongo: true,
        documentsIngestFn: (params) => ingestUploadedDocument({ ...params, embedSvc: mockEmbed }),
        documentsReprocessFn: (params) => reprocessDocumentById({ ...params, embedSvc: mockEmbed })
      });

      const ts = Date.now();
      const regA = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `p39UserA_${ts}`,
          email: `p39UserA_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      assert.equal(regA.status, 201);
      userA = { id: regA.data.user.id, token: regA.data.token };
      createdUserIds.push(userA.id);

      const regB = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `p39UserB_${ts}`,
          email: `p39UserB_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      assert.equal(regB.status, 201);
      userB = { id: regB.data.user.id, token: regB.data.token };
      createdUserIds.push(userB.id);
    });

    after(async () => {
      if (server) await server.close();
      for (const uid of createdUserIds) {
        try {
          await DocumentChunkRepo.deleteAllForUser(uid);
          await DocumentRepo.deleteAllForUser(uid);
          await AttachmentRepo.deleteAllForUser(uid);
          await ConversationRepo.deleteAllForUser(uid);
          await RagUsageQuota.deleteMany({ userId: uid });
          await User.deleteOne({ _id: uid });
        } catch {
          // Ignore cleanup errors
        }
      }
      await disconnectDB();
    });

    it('runs owner-scoped hybrid keyword + vector retrieval and blocks cross-user keyword leaks', async () => {
      const upA = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'runbook-a.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Error code ERR_ALPHA_9912 means database connection pool exhausted.', 'utf8'),
        embedSvc: mockEmbed
      });
      assert.equal(upA.failed, false);

      const upB = await ingestUploadedDocument({
        userId: userB.id,
        filename: 'secret-b.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Error code ERR_ALPHA_9912 belongs to User B secret.', 'utf8'),
        embedSvc: mockEmbed
      });
      assert.equal(upB.failed, false);

      // Keyword retriever scoped strictly to User A
      const kwA = await keywordRetrieveChunks({
        userId: userA.id,
        query: 'ERR_ALPHA_9912',
        topK: 5
      });
      assert.equal(kwA.chunks.length, 1);
      assert.equal(kwA.chunks[0].documentId, upA.document.id);
      assert.equal(kwA.chunks.some((c) => c.text.includes('User B secret')), false);

      // Hybrid unified retriever (local fallback + keyword + reranker)
      const hybridRetriever = createDocumentRetriever({
        strategy: 'local',
        hybridEnabled: true,
        rerankEnabled: true,
        embedSvc: mockEmbed,
        logger: { info() {}, warn() {} }
      });

      const hybridRes = await hybridRetriever.retrieveRelevantChunks({
        userId: userA.id,
        query: 'ERR_ALPHA_9912 connection pool',
        topK: 5,
        minSimilarity: 0.1
      });
      assert.equal(hybridRes.meta.hybrid, true);
      assert.equal(hybridRes.meta.reranked, true);
      assert.equal(hybridRes.chunks.length, 1);
      assert.equal(hybridRes.chunks[0].documentId, upA.document.id);
    });

    it('reprocesses an existing document safely, preserves old chunks on failure, and blocks concurrent/cross-user reprocessing', async () => {
      const uploaded = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'reprocess-target.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Original content for safe reprocessing verification.', 'utf8'),
        embedSvc: mockEmbed
      });
      assert.equal(uploaded.failed, false);
      const docId = uploaded.document.id;
      const beforeChunks = await DocumentChunkRepo.listByDocumentForUser(docId, userA.id);
      assert.equal(beforeChunks.length, 1);

      // 1. Failed reprocessing (embedding error) MUST preserve existing usable chunks!
      const failedReprocess = await reprocessDocumentById({
        userId: userA.id,
        documentId: docId,
        embedSvc: createMockEmbedService({ fail: true })
      });
      assert.equal(failedReprocess.failed, true);
      assert.equal(failedReprocess.preservedExistingChunks, true);
      assert.equal(failedReprocess.document.status, 'completed');
      assert.equal(failedReprocess.document.chunkCount, 1);
      const afterFailChunks = await DocumentChunkRepo.listByDocumentForUser(docId, userA.id);
      assert.equal(afterFailChunks.length, 1);
      assert.equal(afterFailChunks[0].text, beforeChunks[0].text);

      // 2. Concurrent reprocessing rejected with 409 DOCUMENT_ALREADY_PROCESSING
      const slowEmbed = createMockEmbedService({ delayMs: 80 });
      const firstRun = reprocessDocumentById({ userId: userA.id, documentId: docId, embedSvc: slowEmbed });
      await new Promise((r) => setTimeout(r, 15));
      await assert.rejects(
        () => reprocessDocumentById({ userId: userA.id, documentId: docId, embedSvc: slowEmbed }),
        (err) => err.code === 'DOCUMENT_ALREADY_PROCESSING' && err.status === 409
      );
      const firstDone = await firstRun;
      assert.equal(firstDone.failed, false);
      assert.equal(await DocumentChunkRepo.countByDocumentForUser(docId, userA.id), 1);

      // 3. HTTP POST /api/documents/:id/reprocess succeeds for owner and returns 404 for User B
      const okHttp = await server.request('POST', `/api/documents/${docId}/reprocess`, {
        token: userA.token
      });
      assert.equal(okHttp.status, 200);
      assert.equal(okHttp.data.document.status, 'completed');

      const foreignHttp = await server.request('POST', `/api/documents/${docId}/reprocess`, {
        token: userB.token
      });
      assert.equal(foreignHttp.status, 404);
    });

    it('deletes an owned document, cleans chunks/conversation refs/GridFS attachment, excludes from retrieval, and blocks unauthorized/foreign deletion', async () => {
      const uploaded = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'delete-me.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Unique token DELETE_VERIFY_7788 for deletion test.', 'utf8'),
        embedSvc: mockEmbed
      });
      const docId = uploaded.document.id;
      const dbDocBefore = await DocumentRepo.findByIdForUser(docId, userA.id);
      const attachmentId = dbDocBefore.attachmentId;

      // Attach to a conversation
      const conv = await ConversationRepo.create(userA.id, {
        title: 'Delete Test Conv',
        documentIds: [docId]
      });

      // Unauthenticated delete -> 401
      const unauthDel = await server.request('DELETE', `/api/documents/${docId}`);
      assert.equal(unauthDel.status, 401);

      // Cross-user delete -> 404
      const foreignDel = await server.request('DELETE', `/api/documents/${docId}`, {
        token: userB.token
      });
      assert.equal(foreignDel.status, 404);

      // Owner delete -> 200
      const okDel = await server.request('DELETE', `/api/documents/${docId}`, {
        token: userA.token
      });
      assert.equal(okDel.status, 200);
      assert.equal(okDel.data.deleted, true);
      assert.equal(okDel.data.deletedChunks, 1);
      assert.equal(okDel.data.attachmentDeleted, true);

      // Verify Document, Chunks, Attachment, and Conversation.documentIds are all cleaned
      assert.equal(await DocumentRepo.findByIdForUser(docId, userA.id), null);
      assert.equal(await DocumentChunkRepo.countByDocumentForUser(docId, userA.id), 0);
      assert.equal(await AttachmentRepo.findByIdForUser(attachmentId, userA.id), null);
      const convAfter = await ConversationRepo.findByIdForUser(conv._id, userA.id);
      assert.deepEqual(convAfter.documentIds, []);

      // Deleted chunk must never appear in retrieval
      const kwAfter = await keywordRetrieveChunks({
        userId: userA.id,
        query: 'DELETE_VERIFY_7788',
        topK: 5
      });
      assert.deepEqual(kwAfter.chunks, []);
    });

    it('enforces per-user upload, chunk, embedding & retrieval quotas atomically, isolates users, and resets on new UTC day', async () => {
      // 1. GET /api/documents/quota returns safe user-scoped summary
      const quotaRes = await server.request('GET', '/api/documents/quota', { token: userA.token });
      assert.equal(quotaRes.status, 200);
      assert.equal(quotaRes.data.quota.windowType, 'fixed_utc_day');
      assert.ok(quotaRes.data.quota.documents.limit > 0);
      assert.ok(quotaRes.data.quota.storageBytes.limit > 0);

      // 2. Document count quota enforced before storing bytes
      await assert.rejects(
        () =>
          ingestUploadedDocument({
            userId: userA.id,
            filename: 'over-doc-limit.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('Should be rejected by maxDocumentsPerUser', 'utf8'),
            embedSvc: mockEmbed,
            quotaConfig: { maxDocumentsPerUser: 1 }
          }),
        (err) => err.code === 'QUOTA_EXCEEDED' && err.status === 429 && err.quota.dimension === 'maxDocumentsPerUser'
      );

      // 3. Atomic daily embedding quota under concurrency: limit=3, 5 concurrent requests -> exactly 3 succeed, 2 fail with 429!
      const testDay = new Date('2026-12-20T12:00:00.000Z');
      const nextDay = new Date('2026-12-21T00:01:00.000Z');
      const results = await Promise.allSettled([
        consumeEmbeddingQuota(userA.id, 1, { quotaConfig: { maxEmbeddingOpsPerDay: 3 }, now: testDay }),
        consumeEmbeddingQuota(userA.id, 1, { quotaConfig: { maxEmbeddingOpsPerDay: 3 }, now: testDay }),
        consumeEmbeddingQuota(userA.id, 1, { quotaConfig: { maxEmbeddingOpsPerDay: 3 }, now: testDay }),
        consumeEmbeddingQuota(userA.id, 1, { quotaConfig: { maxEmbeddingOpsPerDay: 3 }, now: testDay }),
        consumeEmbeddingQuota(userA.id, 1, { quotaConfig: { maxEmbeddingOpsPerDay: 3 }, now: testDay })
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 3);
      assert.equal(rejected.length, 2);
      assert.ok(rejected.every((r) => r.reason.code === 'QUOTA_EXCEEDED' && r.reason.status === 429));

      // 4. Per-user isolation: User B is unaffected by User A hitting the daily cap
      const userBQuota = await consumeEmbeddingQuota(userB.id, 1, {
        quotaConfig: { maxEmbeddingOpsPerDay: 3 },
        now: testDay
      });
      assert.equal(userBQuota.used, 1);

      // 5. Window reset on next UTC day
      const nextDayQuota = await consumeEmbeddingQuota(userA.id, 1, {
        quotaConfig: { maxEmbeddingOpsPerDay: 3 },
        now: nextDay
      });
      assert.equal(nextDayQuota.used, 1);
      assert.equal(nextDayQuota.windowKey, '2026-12-21');

      // 6. Retrieval quota enforced cleanly in chatRetrievalService
      await consumeRetrievalQuota(userA.id, 1, {
        quotaConfig: { maxRetrievalOpsPerDay: 1 },
        now: testDay
      });
      await assert.rejects(
        () =>
          consumeRetrievalQuota(userA.id, 1, {
            quotaConfig: { maxRetrievalOpsPerDay: 1 },
            now: testDay
          }),
        (err) => err.code === 'QUOTA_EXCEEDED' && err.status === 429
      );

      // Verify summary reflects exact usage for testDay
      const summary = await getUserQuotaSummary(userA.id, {
        quotaConfig: { maxEmbeddingOpsPerDay: 3, maxRetrievalOpsPerDay: 1 },
        now: testDay
      });
      assert.equal(summary.embeddingOpsToday.used, 3);
      assert.equal(summary.embeddingOpsToday.remaining, 0);
      assert.equal(summary.retrievalOpsToday.used, 1);
      assert.equal(summary.retrievalOpsToday.remaining, 0);

      // Verify deleteDocumentById rejects missing doc cleanly
      await assert.rejects(
        () => deleteDocumentById({ userId: userA.id, documentId: '507f1f77bcf86cd799439011' }),
        (err) => err.code === 'DOCUMENT_NOT_FOUND' && err.status === 404
      );

      // Verify retrieveChatDocumentContext returns unavailable/quota reason gracefully when exceeded
      const chatRes = await retrieveChatDocumentContext({
        userId: userA.id,
        query: 'pool exhausted',
        documentScope: 'global',
        quotaConfig: { maxRetrievalOpsPerDay: 0 },
        retriever: createDocumentRetriever({
          strategy: 'local',
          embedSvc: mockEmbed,
          logger: { info() {}, warn() {} }
        })
      });
      assert.equal(chatRes.unavailable, true);
      assert.equal(chatRes.reason, 'QUOTA_EXCEEDED');
    });
  });
});
