import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

let createTestAppServer;
let disconnectDB;
let User;
let AttachmentRepo;
let DocumentRepo;
let DocumentChunkRepo;
let ConversationRepo;
let MessageRepo;
let buildCitationRegistry;
let extractCitationReferences;
let validateCitations;
let buildContext;
let persistMessagePairAtomic;
let retrieveChatDocumentContext;
let createDocumentRetriever;
let generateAIResponse;
let generateAIResponseStream;
let providerRegistry;
let normalizeCitationList;
let formatCitationSource;
let getCitationAriaLabel;
let reconcilePersistedMessages;

const createdUserIds = [];

describe('Phase 3.8: Source Citations for RAG Responses', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase38-at-least-32-chars-long';

    const testServerMod = await import('./helpers/testServer.js');
    createTestAppServer = testServerMod.createTestAppServer;

    const mongoMod = await import('../server/db/mongo.js');
    disconnectDB = mongoMod.disconnectDB;

    const userMod = await import('../server/models/User.js');
    User = userMod.default || userMod.User;

    const repoMod = await import('../server/repositories/index.js');
    AttachmentRepo = repoMod.AttachmentRepo;
    DocumentRepo = repoMod.DocumentRepo;
    DocumentChunkRepo = repoMod.DocumentChunkRepo;
    ConversationRepo = repoMod.ConversationRepo;
    MessageRepo = repoMod.MessageRepo;

    const citMod = await import('../server/rag/citations.js');
    buildCitationRegistry = citMod.buildCitationRegistry;
    extractCitationReferences = citMod.extractCitationReferences;
    validateCitations = citMod.validateCitations;

    const ctxMod = await import('../server/ai/contextBuilder.js');
    buildContext = ctxMod.buildContext;

    const persistMod = await import('../server/services/chatPersistenceService.js');
    persistMessagePairAtomic = persistMod.persistMessagePairAtomic;

    const chatRagMod = await import('../server/rag/chatRetrievalService.js');
    retrieveChatDocumentContext = chatRagMod.retrieveChatDocumentContext;

    const retrieverMod = await import('../server/rag/retriever.js');
    createDocumentRetriever = retrieverMod.createDocumentRetriever;

    const aiMod = await import('../server/services/aiService.js');
    generateAIResponse = aiMod.generateAIResponse;
    generateAIResponseStream = aiMod.generateAIResponseStream;

    const regMod = await import('../server/ai/providerRegistry.js');
    providerRegistry = regMod.providerRegistry;

    const viewMod = await import('../src/utils/citationsView.js');
    normalizeCitationList = viewMod.normalizeCitationList;
    formatCitationSource = viewMod.formatCitationSource;
    getCitationAriaLabel = viewMod.getCitationAriaLabel;

    const streamMod = await import('../src/utils/streamChat.js');
    reconcilePersistedMessages = streamMod.reconcilePersistedMessages;
  });

  // =========================================================================
  // 1. Citation Registry Unit Tests
  // =========================================================================
  describe('Citation Registry (server/rag/citations.js)', () => {
    it('assigns sequential references, supports multiple chunks on same page/doc, deduplicates identical chunkIds, and handles missing metadata', () => {
      const registry = buildCitationRegistry([
        { chunkId: 'chunk-a1', documentId: 'doc-1', filename: 'architecture.pdf', page: 4, chunkIndex: 0 },
        { chunkId: 'chunk-a2', documentId: 'doc-1', filename: 'architecture.pdf', page: 4, chunkIndex: 1 },
        { chunkId: 'chunk-a1', documentId: 'doc-1', filename: 'architecture.pdf', page: 4, chunkIndex: 0 }, // duplicate chunkId
        { chunkId: 'chunk-b1', documentId: 'doc-2', filename: '', page: null, chunkIndex: 0 }
      ]);

      assert.equal(registry.entries.length, 3);
      assert.equal(registry.entries[0].reference, 1);
      assert.equal(registry.entries[0].id, 'chunk-a1');
      assert.equal(registry.entries[1].reference, 2);
      assert.equal(registry.entries[1].id, 'chunk-a2');
      assert.equal(registry.entries[2].reference, 3);
      assert.equal(registry.entries[2].filename, 'Document'); // safe fallback
      assert.equal(registry.entries[2].page, null); // never inferred
      assert.equal(registry.byReference.get(2).chunkId, 'chunk-a2');
    });
  });

  // =========================================================================
  // 2. Backend Citation Validation Tests
  // =========================================================================
  describe('Backend Citation Validation', () => {
    it('retains valid references in first-appearance order, deduplicates repeats, rejects unknown refs, ignores code/links, and trusts only server metadata', () => {
      const registry = buildCitationRegistry([
        { chunkId: 'c1', documentId: 'd1', filename: 'architecture.pdf', page: 4, chunkIndex: 0 },
        { chunkId: 'c2', documentId: 'd2', filename: 'requirements.docx', page: null, chunkIndex: 2 }
      ]);

      const modelAnswer =
        'Requirements mandate strict isolation [2]. ' +
        'GridFS stores binary uploads [1][2] (see fake-file.pdf page 999) and invented [99]. ' +
        'Code example: `items[1]` and [1](https://example.com).';

      const extracted = extractCitationReferences(modelAnswer);
      assert.deepEqual(extracted, [2, 1, 2, 99]);

      const validated = validateCitations(modelAnswer, registry);
      assert.deepEqual(validated.validReferences, [2, 1]);
      assert.deepEqual(validated.invalidReferences, [99]);
      assert.equal(validated.citations.length, 2);

      // First appearance order: [2] then [1]
      assert.deepEqual(validated.citations[0], {
        reference: 2,
        chunkId: 'c2',
        documentId: 'd2',
        filename: 'requirements.docx',
        page: null,
        chunkIndex: 2
      });
      assert.deepEqual(validated.citations[1], {
        reference: 1,
        chunkId: 'c1',
        documentId: 'd1',
        filename: 'architecture.pdf',
        page: 4,
        chunkIndex: 0
      });

      // Unknown [99] stripped, valid [1][2] and code `items[1]` preserved
      assert.equal(validated.sanitizedText.includes('[99]'), false);
      assert.match(validated.sanitizedText, /\[1\]\[2\]/);
      assert.match(validated.sanitizedText, /`items\[1\]`/);
    });

    it('never invents citations when answer contains none or when registry is empty (cross-request isolation)', () => {
      const regA = buildCitationRegistry([
        { chunkId: 'c1', documentId: 'd1', filename: 'a.pdf', page: 1 }
      ]);
      const uncited = validateCitations('General knowledge answer with no citations.', regA);
      assert.deepEqual(uncited.citations, []);

      // Request B has no retrieved chunks -> citing [1] from an earlier turn must NOT validate
      const emptyRegB = buildCitationRegistry([]);
      const leakedRef = validateCitations('Previous turn claim [1].', emptyRegB);
      assert.deepEqual(leakedRef.citations, []);
    });

    it('includes DOCUMENT [n] labels, Chunk ID, and citation rules in contextBuilder when retrievedChunks are present', () => {
      const chunks = [
        { chunkId: 'chk-1', documentId: 'doc-1', filename: 'spec.pdf', page: 3, text: 'Spec details.' }
      ];
      const registry = buildCitationRegistry(chunks);
      const ctx = buildContext({
        prompt: 'What does spec say?',
        retrievedChunks: chunks,
        citationRegistry: registry
      });

      assert.match(ctx.system, /DOCUMENT CITATION RULES/);
      assert.match(ctx.blocks.retrievedDocuments, /DOCUMENT \[1\]/);
      assert.match(ctx.blocks.retrievedDocuments, /Filename: spec\.pdf/);
      assert.match(ctx.blocks.retrievedDocuments, /Page: 3/);
      assert.match(ctx.blocks.retrievedDocuments, /Chunk ID: chk-1/);

      // Without retrieved chunks, citation rules are omitted
      const plainCtx = buildContext({ prompt: 'Hello!' });
      assert.equal(plainCtx.system.includes('DOCUMENT CITATION RULES'), false);
    });
  });

  // =========================================================================
  // 3. Frontend Citation View & Reconciliation Helper Tests
  // =========================================================================
  describe('Frontend Citation Helpers (citationsView.js & streamChat.js)', () => {
    it('normalizes citations, formats filename/page labels, handles missing metadata, and reconciles into messages', () => {
      const list = normalizeCitationList([
        { reference: 1, chunkId: 'c1', documentId: 'd1', filename: 'architecture.pdf', page: 4 },
        { reference: 1, chunkId: 'c1', documentId: 'd1', filename: 'architecture.pdf', page: 4 }, // dup
        { reference: 2, chunkId: 'c2', documentId: 'd2', filename: '', page: null }
      ]);

      assert.equal(list.length, 2);
      assert.equal(formatCitationSource(list[0]), 'architecture.pdf, p. 4');
      assert.equal(getCitationAriaLabel(list[0]), 'Citation 1: architecture.pdf, p. 4');
      assert.equal(formatCitationSource(list[1]), 'Document');
      assert.equal(getCitationAriaLabel(list[1]), 'Citation 2: Document');

      // Reconcile into assistant message
      const reconciled = reconcilePersistedMessages(
        [
          { id: 'tmp-u', sender: 'user', message: 'Q' },
          { id: 'tmp-a', sender: 'robot', message: '__loading__', isStreaming: true }
        ],
        {
          tempUserMsgId: 'tmp-u',
          tempAssistantMsgId: 'tmp-a',
          userMessage: { id: 'real-u' },
          assistantMessage: { id: 'real-a', citations: list },
          finalResponse: 'Grounded answer [1][2].',
          metadata: { provider: 'openai', citations: list }
        }
      );

      assert.equal(reconciled[1].id, 'real-a');
      assert.equal(reconciled[1].citations.length, 2);
      assert.equal(reconciled[0].citations, undefined);
    });
  });

  // =========================================================================
  // 4. End-to-End Multi-Document Citation, Persistence & Streaming Tests
  // =========================================================================
  describe('End-to-End Multi-Document Citations, Persistence & Streaming', () => {
    let server;
    let userA;
    let docA1;
    let docA2;
    let deterministicRetriever;

    before(async () => {
      server = await createTestAppServer({ connectMongo: true });
      const ts = Date.now();
      const regA = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `citUserA_${ts}`,
          email: `citUserA_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      assert.equal(regA.status, 201);
      userA = { id: regA.data.user.id, token: regA.data.token };
      createdUserIds.push(userA.id);

      const att1 = await AttachmentRepo.uploadAndCreate({
        userId: userA.id,
        name: 'architecture.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\nArch')
      });
      docA1 = await DocumentRepo.create({
        userId: userA.id,
        attachmentId: att1._id,
        filename: 'architecture.pdf',
        mimeType: 'application/pdf',
        size: 14,
        status: 'completed',
        chunkCount: 1
      });

      const att2 = await AttachmentRepo.uploadAndCreate({
        userId: userA.id,
        name: 'security-policy.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# Security Policy')
      });
      docA2 = await DocumentRepo.create({
        userId: userA.id,
        attachmentId: att2._id,
        filename: 'security-policy.md',
        mimeType: 'text/markdown',
        size: 17,
        status: 'completed',
        chunkCount: 1
      });

      await DocumentChunkRepo.replaceForDocument(userA.id, docA1._id, [
        {
          chunkIndex: 0,
          page: 4,
          text: 'Original attachments are stored in MongoDB GridFS.',
          embedding: [1, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      await DocumentChunkRepo.replaceForDocument(userA.id, docA2._id, [
        {
          chunkIndex: 0,
          page: null,
          text: 'All document queries must enforce server-side JWT userId isolation.',
          embedding: [0.9, 0.435, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      deterministicRetriever = createDocumentRetriever({
        strategy: 'local',
        embedSvc: {
          async embedQuery() {
            return {
              embedding: [1, 0, 0, 0],
              provider: 'openai',
              model: 'text-embedding-3-small'
            };
          }
        },
        logger: { info() {}, warn() {} }
      });
    });

    after(async () => {
      if (server) await server.close();
      for (const uid of createdUserIds) {
        try {
          await MessageRepo.deleteAllForUser(uid);
          await ConversationRepo.deleteAllForUser(uid);
          await DocumentChunkRepo.deleteAllForUser(uid);
          await DocumentRepo.deleteAllForUser(uid);
          await AttachmentRepo.deleteAllForUser(uid);
          await User.deleteOne({ _id: uid });
        } catch {
          // Ignore cleanup errors
        }
      }
      await disconnectDB();
    });

    it('generates multi-document citations, strips invalid refs, persists atomically, reloads via GET /conversations/:id, and works in streaming mode', async () => {
      const openaiAdapter = providerRegistry.get('openai');
      const originalGenerate = openaiAdapter.generate;
      const originalIsConfigured = openaiAdapter.isConfigured;

      openaiAdapter.isConfigured = () => true;
      openaiAdapter.generate = async ({ stream, onToken }) => {
        const text =
          'JWT userId isolation is mandatory [2], and original bytes live in GridFS [1] (ignoring fake [99]).';
        if (stream && typeof onToken === 'function') {
          onToken('JWT userId isolation is mandatory [2], ');
          onToken('and original bytes live in GridFS [1] (ignoring fake [99]).');
        }
        return {
          text,
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
          streamed: Boolean(stream)
        };
      };

      try {
        const ragFn = (args) =>
          retrieveChatDocumentContext({ ...args, retriever: deterministicRetriever });

        // 1. Non-streaming multi-document generation
        const genRes = await generateAIResponse(
          'How are documents stored and isolated?',
          [],
          [],
          'gpt-4o-mini',
          userA.id,
          'en',
          {
            requestedProvider: 'openai',
            documentScope: 'global',
            ragRetrievalFn: ragFn
          }
        );

        assert.equal(genRes.response.includes('[99]'), false);
        assert.equal(genRes.citations.length, 2);
        // First appearance order: [2] (security-policy.md, page null) then [1] (architecture.pdf, page 4)
        assert.equal(genRes.citations[0].reference, 2);
        assert.equal(genRes.citations[0].filename, 'security-policy.md');
        assert.equal(genRes.citations[0].page, null);
        assert.equal(genRes.citations[0].documentId, String(docA2._id));
        assert.equal(genRes.citations[1].reference, 1);
        assert.equal(genRes.citations[1].filename, 'architecture.pdf');
        assert.equal(genRes.citations[1].page, 4);
        assert.equal(genRes.citations[1].documentId, String(docA1._id));

        // 2. Atomic persistence with citations
        const persisted = await persistMessagePairAtomic({
          userId: userA.id,
          userContent: 'How are documents stored and isolated?',
          assistantContent: genRes.response,
          generationId: `gen-cit-${Date.now()}`,
          provider: genRes.provider,
          model: genRes.model,
          usage: genRes.usage,
          citations: genRes.citations
        });

        assert.equal(persisted.assistantMessage.citations.length, 2);
        assert.equal(persisted.userMessage.citations, undefined);

        // 3. Reload via GET /api/chat/conversations/:id -> persisted citations returned intact
        const convRes = await server.request(
          'GET',
          `/api/chat/conversations/${persisted.conversationId}`,
          { token: userA.token }
        );
        assert.equal(convRes.status, 200);
        const reloadedMsg = convRes.data.conversation.messages[0];
        assert.equal(reloadedMsg.citations.length, 2);
        assert.equal(reloadedMsg.citations[0].reference, 2);
        assert.equal(reloadedMsg.citations[1].reference, 1);
        assert.equal(reloadedMsg.citations[1].filename, 'architecture.pdf');
        assert.equal(reloadedMsg.citations[1].page, 4);

        // 4. Backward compatibility: persisting a message WITHOUT citations works identically
        const plainPersisted = await persistMessagePairAtomic({
          userId: userA.id,
          conversationId: persisted.conversationId,
          userContent: 'Say hi',
          assistantContent: 'Hello!',
          generationId: `gen-plain-${Date.now()}`,
          provider: 'openai',
          model: 'gpt-4o-mini'
        });
        assert.equal(plainPersisted.assistantMessage.citations, undefined);

        // 5. Streaming path validates citations using the exact same backend validator
        const deltas = [];
        const streamRes = await generateAIResponseStream(
          'Summarize storage and isolation',
          [],
          [],
          'gpt-4o-mini',
          userA.id,
          'en',
          {
            requestedProvider: 'openai',
            documentScope: 'global',
            ragRetrievalFn: ragFn,
            onToken: (d) => deltas.push(d)
          }
        );

        assert.equal(deltas.length, 2);
        assert.equal(streamRes.citations.length, 2);
        assert.equal(streamRes.citations[0].reference, 2);
        assert.equal(streamRes.citations[1].reference, 1);
      } finally {
        openaiAdapter.generate = originalGenerate;
        openaiAdapter.isConfigured = originalIsConfigured;
      }
    });
  });
});
