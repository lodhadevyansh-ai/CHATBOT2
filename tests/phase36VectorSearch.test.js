import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

let loadConfig;
let connectDB;
let disconnectDB;
let isMongoConnected;
let config;
let User;
let AttachmentRepo;
let DocumentRepo;
let DocumentChunkRepo;
let localRetrieveChunks;
let atlasRetrieveChunks;
let buildAtlasVectorSearchPipeline;
let isAtlasUnsupportedError;
let createDocumentRetriever;

const createdUserIds = [];

describe('Phase 3.6: Document Chunk Vector Search', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase36-at-least-32-chars-long';

    const cfgMod = await import('../server/config/index.js');
    loadConfig = cfgMod.loadConfig;
    config = cfgMod.config;

    const mongoMod = await import('../server/db/mongo.js');
    connectDB = mongoMod.connectDB;
    disconnectDB = mongoMod.disconnectDB;
    isMongoConnected = mongoMod.isMongoConnected;

    const userMod = await import('../server/models/User.js');
    User = userMod.default || userMod.User;

    const repoMod = await import('../server/repositories/index.js');
    AttachmentRepo = repoMod.AttachmentRepo;
    DocumentRepo = repoMod.DocumentRepo;
    DocumentChunkRepo = repoMod.DocumentChunkRepo;

    const localMod = await import('../server/rag/localRetriever.js');
    localRetrieveChunks = localMod.localRetrieveChunks;

    const atlasMod = await import('../server/rag/atlasRetriever.js');
    atlasRetrieveChunks = atlasMod.atlasRetrieveChunks;
    buildAtlasVectorSearchPipeline = atlasMod.buildAtlasVectorSearchPipeline;
    isAtlasUnsupportedError = atlasMod.isAtlasUnsupportedError;

    const retrieverMod = await import('../server/rag/retriever.js');
    createDocumentRetriever = retrieverMod.createDocumentRetriever;
  });

  // =========================================================================
  // 1. Config & Atlas Index Detection Tests
  // =========================================================================
  describe('RAG Vector Search Configuration', () => {
    it('loads safe defaults for local MongoDB and detects Atlas URIs automatically', () => {
      const localCfg = loadConfig({
        NODE_ENV: 'test',
        TEST_JWT_SECRET: 'test-secret-phase36-config-0123456789',
        MONGODB_URI: 'mongodb://127.0.0.1:27017/chatbot'
      });
      assert.equal(localCfg.rag.vectorSearchStrategy, 'auto');
      assert.equal(localCfg.rag.atlasVectorSearchEnabled, false);
      assert.equal(localCfg.rag.atlasVectorIndexName, 'document_chunks_vector_index');
      assert.equal(localCfg.rag.maxLocalCandidateChunks, 2000);
      assert.equal(localCfg.rag.topK, 5);
      assert.equal(localCfg.rag.minSimilarity, 0.3);

      const atlasCfg = loadConfig({
        NODE_ENV: 'test',
        TEST_JWT_SECRET: 'test-secret-phase36-config-0123456789',
        MONGODB_URI: 'mongodb+srv://cluster0.example.mongodb.net/chatbot',
        MAX_LOCAL_CANDIDATE_CHUNKS: '750',
        ATLAS_VECTOR_INDEX_NAME: 'custom_vec_idx'
      });
      assert.equal(atlasCfg.rag.isAtlasUri, true);
      assert.equal(atlasCfg.rag.atlasVectorSearchEnabled, true);
      assert.equal(atlasCfg.rag.maxLocalCandidateChunks, 750);
      assert.equal(atlasCfg.rag.atlasVectorIndexName, 'custom_vec_idx');
    });
  });

  // =========================================================================
  // 2. Atlas Vector Search Retriever Tests (Mocked Aggregation Pipeline)
  // =========================================================================
  describe('Atlas Retriever (server/rag/atlasRetriever.js)', () => {
    it('constructs $vectorSearch pipeline with userId filter, documentIds filter, score threshold, topK, and no embedding projection', async () => {
      const userAId = new mongoose.Types.ObjectId();
      const doc1Id = new mongoose.Types.ObjectId();
      const chunk1Id = new mongoose.Types.ObjectId();
      const queryVec = [1, 0, 0, 0];

      let capturedPipeline = null;
      const mockChunkModel = {
        async aggregate(pipeline) {
          capturedPipeline = pipeline;
          return [
            {
              _id: chunk1Id,
              documentId: doc1Id,
              chunkIndex: 0,
              page: 2,
              text: 'Atlas vector search matched content.',
              score: 0.9123456
            },
            {
              _id: new mongoose.Types.ObjectId(),
              documentId: doc1Id,
              chunkIndex: 1,
              page: 3,
              text: 'Below threshold content.',
              score: 0.12
            }
          ];
        }
      };

      const mockDocumentModel = {
        find() {
          return {
            lean: async () => [{ _id: doc1Id, filename: 'architecture.pdf' }]
          };
        }
      };

      const res = await atlasRetrieveChunks({
        userId: String(userAId),
        queryEmbedding: queryVec,
        topK: 3,
        minSimilarity: 0.4,
        documentIds: [String(doc1Id)],
        indexName: 'document_chunks_vector_index',
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
        chunkModel: mockChunkModel,
        documentModel: mockDocumentModel
      });

      assert.ok(Array.isArray(capturedPipeline));
      const vsStage = capturedPipeline[0].$vectorSearch;
      assert.equal(vsStage.index, 'document_chunks_vector_index');
      assert.equal(vsStage.path, 'embedding');
      assert.deepEqual(vsStage.queryVector, queryVec);
      assert.equal(String(vsStage.filter.userId), String(userAId));
      assert.equal(vsStage.filter.documentId.$in.length, 1);
      assert.equal(String(vsStage.filter.documentId.$in[0]), String(doc1Id));
      assert.equal(vsStage.filter.embeddingProvider, 'openai');
      assert.equal(vsStage.filter.embeddingModel, 'text-embedding-3-small');

      // Project stage must NEVER include embedding
      const projectStage = capturedPipeline[1].$project;
      assert.equal(projectStage.embedding, undefined);
      assert.deepEqual(projectStage.score, { $meta: 'vectorSearchScore' });

      // Match & limit stages
      assert.deepEqual(capturedPipeline[2].$match, { score: { $gte: 0.4 } });
      assert.equal(capturedPipeline[3].$limit, 3);

      // Normalized output excludes below-threshold item and never exposes embedding
      assert.equal(res.strategy, 'atlas');
      assert.equal(res.chunks.length, 1);
      assert.deepEqual(res.chunks[0], {
        chunkId: String(chunk1Id),
        documentId: String(doc1Id),
        filename: 'architecture.pdf',
        page: 2,
        chunkIndex: 0,
        text: 'Atlas vector search matched content.',
        score: 0.912346
      });
      assert.equal(res.chunks[0].embedding, undefined);
    });

    it('blocks cross-user documentId filters in Atlas path without running aggregation', async () => {
      const userAId = new mongoose.Types.ObjectId();
      const userBDocId = new mongoose.Types.ObjectId();

      let aggregateCalled = false;
      const mockChunkModel = {
        async aggregate() {
          aggregateCalled = true;
          return [];
        }
      };
      // Owned document lookup returns empty for User A
      const mockDocumentModel = {
        find() {
          return { lean: async () => [] };
        }
      };

      const res = await atlasRetrieveChunks({
        userId: String(userAId),
        queryEmbedding: [1, 0, 0, 0],
        documentIds: [String(userBDocId)],
        chunkModel: mockChunkModel,
        documentModel: mockDocumentModel
      });

      assert.equal(aggregateCalled, false);
      assert.deepEqual(res.chunks, []);
    });

    it('classifies missing vector index / unsupported $vectorSearch errors safely without leaking DB details', async () => {
      const userAId = new mongoose.Types.ObjectId();

      const unsupportedErr = new Error(
        "Unrecognized pipeline stage name: '$vectorSearch' on mongodb://secret:pass@host/db"
      );
      unsupportedErr.code = 40324;
      assert.equal(isAtlasUnsupportedError(unsupportedErr), true);

      const mockChunkModel = {
        async aggregate() {
          throw unsupportedErr;
        }
      };
      const mockDocumentModel = {
        find() {
          return { lean: async () => [] };
        }
      };

      await assert.rejects(
        () =>
          atlasRetrieveChunks({
            userId: String(userAId),
            queryEmbedding: [1, 0, 0, 0],
            chunkModel: mockChunkModel,
            documentModel: mockDocumentModel
          }),
        (err) => {
          assert.equal(err.code, 'ATLAS_VECTOR_SEARCH_UNAVAILABLE');
          assert.equal(err.message.includes('mongodb://'), false);
          assert.equal(err.message.includes('secret:pass'), false);
          return true;
        }
      );

      // Generic unexpected DB error wrapped as VECTOR_SEARCH_FAILED without leaking raw message
      const genericErr = new Error('Internal socket timeout to 10.0.0.5:27017');
      await assert.rejects(
        () =>
          atlasRetrieveChunks({
            userId: String(userAId),
            queryEmbedding: [1, 0, 0, 0],
            chunkModel: {
              async aggregate() {
                throw genericErr;
              }
            },
            documentModel: mockDocumentModel
          }),
        (err) => {
          assert.equal(err.code, 'VECTOR_SEARCH_FAILED');
          assert.equal(err.message.includes('10.0.0.5'), false);
          return true;
        }
      );
    });

    it('builds valid pipeline via buildAtlasVectorSearchPipeline', () => {
      const uid = new mongoose.Types.ObjectId();
      const pipeline = buildAtlasVectorSearchPipeline({
        userObjectId: uid,
        queryEmbedding: [0.5, 0.5],
        topK: 4,
        minSimilarity: 0.35
      });
      assert.equal(pipeline.length, 4);
      assert.equal(pipeline[0].$vectorSearch.numCandidates, 50);
    });
  });

  // =========================================================================
  // 3. Local Cosine-Similarity Retriever Tests (Real Ephemeral MongoDB)
  // =========================================================================
  describe('Local Cosine Retriever (server/rag/localRetriever.js)', () => {
    let userAId;
    let userBId;
    let docA1;
    let docA2;
    let docB1;

    before(async () => {
      if (!isMongoConnected()) {
        await connectDB({
          uri: config.mongoUri,
          startupPolicy: 'fail-fast',
          serverSelectionTimeoutMS: 3000
        });
      }

      const ts = Date.now();
      const userA = await User.create({
        username: `vecUserA_${ts}`,
        email: `vecUserA_${ts}@example.com`,
        passwordHash: 'hashed_password_placeholder_a'
      });
      userAId = String(userA._id);
      createdUserIds.push(userAId);

      const userB = await User.create({
        username: `vecUserB_${ts}`,
        email: `vecUserB_${ts}@example.com`,
        passwordHash: 'hashed_password_placeholder_b'
      });
      userBId = String(userB._id);
      createdUserIds.push(userBId);

      // Create attachments & documents for User A (2 docs) and User B (1 doc)
      const attA1 = await AttachmentRepo.uploadAndCreate({
        userId: userAId,
        name: 'guide-a1.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\nA1')
      });
      docA1 = await DocumentRepo.create({
        userId: userAId,
        attachmentId: attA1._id,
        filename: 'guide-a1.pdf',
        mimeType: 'application/pdf',
        size: 11,
        status: 'completed'
      });

      const attA2 = await AttachmentRepo.uploadAndCreate({
        userId: userAId,
        name: 'notes-a2.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('A2 notes')
      });
      docA2 = await DocumentRepo.create({
        userId: userAId,
        attachmentId: attA2._id,
        filename: 'notes-a2.txt',
        mimeType: 'text/plain',
        size: 8,
        status: 'completed'
      });

      const attB1 = await AttachmentRepo.uploadAndCreate({
        userId: userBId,
        name: 'secret-b1.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\nB1')
      });
      docB1 = await DocumentRepo.create({
        userId: userBId,
        attachmentId: attB1._id,
        filename: 'secret-b1.pdf',
        mimeType: 'application/pdf',
        size: 11,
        status: 'completed'
      });

      // Deterministic 4D vectors for User A's docA1:
      // Query will be [1, 0, 0, 0]
      await DocumentChunkRepo.replaceForDocument(userAId, docA1._id, [
        {
          chunkIndex: 0,
          page: 1,
          text: 'Exact match chunk about MongoDB vector search.',
          embedding: [1, 0, 0, 0], // cosine = 1.0
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        },
        {
          chunkIndex: 1,
          page: 2,
          text: 'Moderately relevant chunk about indexing.',
          embedding: [0.6, 0.8, 0, 0], // cosine = 0.6
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        },
        {
          chunkIndex: 2,
          page: 3,
          text: 'Irrelevant orthogonal chunk about cooking.',
          embedding: [0, 1, 0, 0], // cosine = 0.0
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      // User A's docA2:
      // - High-similarity chunk (0.8)
      // - Dimension mismatch chunk (6D)
      // - Different model chunk
      // - Zero-norm invalid vector (inserted directly via collection to bypass Mongoose if needed, or zero vector which passes finite validator)
      await DocumentChunkRepo.replaceForDocument(userAId, docA2._id, [
        {
          chunkIndex: 0,
          page: null,
          text: 'High similarity chunk in docA2.',
          embedding: [0.8, 0.6, 0, 0], // cosine = 0.8
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        },
        {
          chunkIndex: 1,
          page: null,
          text: 'Wrong dimension chunk (6D).',
          embedding: [1, 0, 0, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        },
        {
          chunkIndex: 2,
          page: null,
          text: 'Different embedding model chunk.',
          embedding: [1, 0, 0, 0],
          embeddingProvider: 'gemini',
          embeddingModel: 'text-embedding-004'
        },
        {
          chunkIndex: 3,
          page: null,
          text: 'Zero-norm invalid vector chunk.',
          embedding: [0, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      // User B's docB1 has an exact [1, 0, 0, 0] match — User A must NEVER retrieve it!
      await DocumentChunkRepo.replaceForDocument(userBId, docB1._id, [
        {
          chunkIndex: 0,
          page: 1,
          text: 'CONFIDENTIAL USER B DOCUMENT CHUNK',
          embedding: [1, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);
    });

    after(async () => {
      for (const uid of createdUserIds) {
        try {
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

    it('ranks exact match first, orders descending by similarity, applies minSimilarity & topK, and skips invalid/mismatched vectors', async () => {
      const res = await localRetrieveChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0],
        topK: 2,
        minSimilarity: 0.3,
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small'
      });

      assert.equal(res.strategy, 'local');
      assert.equal(res.chunks.length, 2);

      // Rank 1: exact match (score = 1.0) from guide-a1.pdf page 1
      assert.equal(res.chunks[0].score, 1);
      assert.equal(res.chunks[0].filename, 'guide-a1.pdf');
      assert.equal(res.chunks[0].page, 1);
      assert.equal(res.chunks[0].chunkIndex, 0);
      assert.match(res.chunks[0].text, /Exact match chunk/);
      assert.equal(res.chunks[0].embedding, undefined);

      // Rank 2: 0.8 similarity from notes-a2.txt
      assert.equal(res.chunks[1].score, 0.8);
      assert.equal(res.chunks[1].filename, 'notes-a2.txt');
      assert.equal(res.chunks[1].page, null);
      assert.equal(res.chunks[1].embedding, undefined);

      // Diagnostics accurately report skipped records
      assert.equal(res.meta.skippedDimensionMismatch, 1);
      assert.equal(res.meta.skippedIncompatibleModel, 1);
      assert.equal(res.meta.skippedInvalidVector, 1);
      assert.equal(res.meta.truncated, false);
    });

    it('enforces strict user isolation: User A cannot retrieve User B chunks even with exact vector match or foreign documentId', async () => {
      // Broad search as User A must never return User B's chunk
      const allForA = await localRetrieveChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0],
        topK: 10,
        minSimilarity: 0.1
      });
      assert.equal(
        allForA.chunks.some((c) => c.text.includes('CONFIDENTIAL USER B')),
        false
      );

      // Passing User B's documentId explicitly as User A must return empty []
      const foreignFilterRes = await localRetrieveChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0],
        documentIds: [String(docB1._id)],
        topK: 5,
        minSimilarity: 0.1
      });
      assert.deepEqual(foreignFilterRes.chunks, []);

      // User B searching their own documents gets their own chunk
      const forB = await localRetrieveChunks({
        userId: userBId,
        queryEmbedding: [1, 0, 0, 0],
        topK: 5,
        minSimilarity: 0.3
      });
      assert.equal(forB.chunks.length, 1);
      assert.equal(forB.chunks[0].filename, 'secret-b1.pdf');
      assert.match(forB.chunks[0].text, /CONFIDENTIAL USER B/);
    });

    it('filters results strictly to requested owned documentIds', async () => {
      const res = await localRetrieveChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0],
        documentIds: [String(docA1._id)],
        topK: 5,
        minSimilarity: 0.3,
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small'
      });

      assert.equal(res.chunks.length, 2); // 1.0 and 0.6 (0.0 excluded by minSimilarity)
      assert.ok(res.chunks.every((c) => c.documentId === String(docA1._id)));
      assert.equal(res.chunks[0].score, 1);
      assert.equal(res.chunks[1].score, 0.6);
    });

    it('enforces the hard candidate cap (MAX_LOCAL_CANDIDATE_CHUNKS) and reports truncation honestly', async () => {
      const res = await localRetrieveChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0],
        topK: 10,
        minSimilarity: 0,
        maxCandidateChunks: 2
      });

      assert.equal(res.meta.candidateCap, 2);
      assert.equal(res.meta.candidatesEvaluated, 2);
      assert.equal(res.meta.totalMatchingChunks, 7);
      assert.equal(res.meta.truncated, true);
    });

    // =========================================================================
    // 4. Unified Retriever Integration & Strategy Latching Tests
    // =========================================================================
    it('auto strategy latches cleanly from unavailable Atlas to local fallback and never flaps', async () => {
      let atlasCalls = 0;
      const warnings = [];
      const mockEmbedCalls = [];

      const retriever = createDocumentRetriever({
        strategy: 'auto',
        atlasEnabled: true,
        atlasIndexName: 'document_chunks_vector_index',
        maxLocalCandidateChunks: 500,
        hybridEnabled: false,
        rerankEnabled: false,
        embedSvc: {
          async embedQuery(q) {
            mockEmbedCalls.push(q);
            return {
              embedding: [1, 0, 0, 0],
              provider: 'openai',
              model: 'text-embedding-3-small'
            };
          }
        },
        atlasRetrieverFn: async () => {
          atlasCalls += 1;
          const err = new Error('Atlas Vector Search index not found');
          err.code = 'ATLAS_VECTOR_SEARCH_UNAVAILABLE';
          throw err;
        },
        logger: {
          info() {},
          warn(msg) {
            warnings.push(msg);
          }
        }
      });

      assert.equal(retriever.getActiveStrategy(), 'atlas');

      // First call tries Atlas -> gets ATLAS_VECTOR_SEARCH_UNAVAILABLE -> latches to local
      const first = await retriever.retrieveRelevantChunks({
        userId: userAId,
        query: 'How does vector search work?',
        topK: 2,
        minSimilarity: 0.3
      });

      assert.equal(atlasCalls, 1);
      assert.equal(mockEmbedCalls.length, 1);
      assert.equal(retriever.getActiveStrategy(), 'local');
      assert.equal(first.strategy, 'local');
      assert.equal(first.chunks.length, 2);
      assert.equal(first.chunks[0].score, 1);
      assert.equal(warnings.length, 1);

      // Second call uses latched local strategy directly without hitting Atlas again
      const second = await retriever.retrieveRelevantChunks({
        userId: userAId,
        queryEmbedding: [1, 0, 0, 0], // pre-computed vector -> must NOT call embedQuery
        topK: 1,
        minSimilarity: 0.3
      });

      assert.equal(atlasCalls, 1); // still 1!
      assert.equal(mockEmbedCalls.length, 1); // still 1!
      assert.equal(second.strategy, 'local');
      assert.equal(second.chunks.length, 1);
    });

    it('rejects missing/invalid userId, empty query, or invalid queryEmbedding with controlled errors', async () => {
      let embedCalled = false;
      const retriever = createDocumentRetriever({
        strategy: 'local',
        embedSvc: {
          async embedQuery() {
            embedCalled = true;
            return { embedding: [1, 0, 0, 0], provider: 'openai', model: 'text-embedding-3-small' };
          }
        },
        logger: { info() {}, warn() {} }
      });

      await assert.rejects(
        () => retriever.retrieveRelevantChunks({ userId: null, query: 'hello' }),
        (err) => err.code === 'INVALID_USER_ID'
      );
      assert.equal(embedCalled, false);

      await assert.rejects(
        () => retriever.retrieveRelevantChunks({ userId: userAId, query: '   ' }),
        (err) => err.code === 'INVALID_RETRIEVAL_QUERY'
      );

      await assert.rejects(
        () => retriever.retrieveRelevantChunks({ userId: userAId, queryEmbedding: [0, 0, 0] }),
        (err) => err.code === 'INVALID_QUERY_EMBEDDING'
      );

      // Explicit strategy='atlas' surfaces controlled error instead of silently falling back
      const strictAtlas = createDocumentRetriever({
        strategy: 'atlas',
        atlasRetrieverFn: async () => {
          const err = new Error('Atlas unavailable');
          err.code = 'ATLAS_VECTOR_SEARCH_UNAVAILABLE';
          throw err;
        },
        logger: { info() {}, warn() {} }
      });

      await assert.rejects(
        () =>
          strictAtlas.retrieveRelevantChunks({
            userId: userAId,
            queryEmbedding: [1, 0, 0, 0]
          }),
        (err) => err.code === 'ATLAS_VECTOR_SEARCH_UNAVAILABLE'
      );
    });

    it('measures deterministic Recall@1 and Recall@3 across fixed-vector retrieval cases', async () => {
      // Deterministic evaluation over User A's indexed chunks (docA1 + docA2)
      const evalCases = [
        { queryEmbedding: [1, 0, 0, 0], expectedChunkText: 'Exact match chunk' },
        { queryEmbedding: [0.8, 0.6, 0, 0], expectedChunkText: 'High similarity chunk in docA2' },
        { queryEmbedding: [0.6, 0.8, 0, 0], expectedChunkText: 'Moderately relevant chunk' }
      ];

      let hitsAt1 = 0;
      let hitsAt3 = 0;

      for (const tc of evalCases) {
        const res = await localRetrieveChunks({
          userId: userAId,
          queryEmbedding: tc.queryEmbedding,
          topK: 3,
          minSimilarity: 0.3,
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        });

        if (res.chunks[0] && res.chunks[0].text.includes(tc.expectedChunkText)) {
          hitsAt1 += 1;
        }
        if (res.chunks.some((c) => c.text.includes(tc.expectedChunkText))) {
          hitsAt3 += 1;
        }
      }

      const recallAt1 = hitsAt1 / evalCases.length;
      const recallAt3 = hitsAt3 / evalCases.length;
      assert.equal(recallAt1, 1);
      assert.equal(recallAt3, 1);
    });
  });
});
