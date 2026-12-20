import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Document from '../../../server/models/Document.js';
import DocumentChunk from '../../../server/models/DocumentChunk.js';
import Attachment from '../../../server/models/Attachment.js';
import { createEmbeddingService } from '../../../server/services/embeddingService.js';
import { ingestUploadedDocument } from '../../../server/services/documentIngestionService.js';
import { retrieveChatDocumentContext } from '../../../server/rag/chatRetrievalService.js';
import { createDocumentRetriever } from '../../../server/rag/retriever.js';
import { buildCitationRegistry, validateCitations } from '../../../server/rag/citations.js';
import { buildContext } from '../../../server/ai/contextBuilder.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from '../security/securityHelpers.js';

describe('Phase 7.3 — RAG & Document-Based Chat Workflow Tests', () => {
  let ctx;
  let harness;
  let embedSvc;
  let providers;

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
  });

  beforeEach(async () => {
    await ctx.reset();
    harness = createMockHttpProviderHarness();
    harness.install();
    providers = harness.createProviders();
    embedSvc = createEmbeddingService({
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKey: 'test-openai-embed-key',
      expectedDimensions: 4,
      fetchImpl: harness.fetch
    });
  });

  afterEach(() => {
    harness.restore();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('ingests a document via mocked embedding HTTP, retrieves chunks, builds RAG context, and validates citations', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    // Mock deterministic embedding vectors at the OpenAI HTTP /v1/embeddings boundary
    harness.setDefault('openai-embedding', providerResponses.openaiEmbedding([0.8, 0.6, 0.0, 0.0]));

    const ingested = await ingestUploadedDocument({
      userId: userA.user.id,
      filename: 'architecture-spec.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        'Project Solaris uses a MongoDB persistence layer with GridFS attachment storage and JWT HS256 authentication.',
        'utf8'
      ),
      embedSvc
    });

    expect(ingested.document?.error).toBeNull();
    expect(ingested.failed).toBe(false);
    expect(ingested.document.status).toBe('completed');
    expect(ingested.document.chunkCount).toBeGreaterThanOrEqual(1);

    // Retrieve chunks for User A using real local cosine retrieval wired to our HTTP-mocked embedSvc
    const retriever = createDocumentRetriever({
      strategy: 'local',
      hybridEnabled: false,
      embedSvc
    });
    const retrievalA = await retrieveChatDocumentContext({
      userId: userA.user.id,
      query: 'What persistence layer does Project Solaris use?',
      documentScope: 'global',
      retriever
    });

    expect(retrievalA.chunks.length).toBeGreaterThanOrEqual(1);
    expect(retrievalA.chunks[0].filename).toBe('architecture-spec.txt');

    // User B MUST get zero chunks from User A's document
    const retrievalB = await retrieveChatDocumentContext({
      userId: userB.user.id,
      query: 'What persistence layer does Project Solaris use?',
      documentScope: 'global',
      retriever
    });
    expect(retrievalB.chunks).toHaveLength(0);

    // Build RAG context & citation registry and invoke HTTP-mocked LLM
    const registry = buildCitationRegistry(retrievalA.chunks);
    const built = buildContext({
      prompt: 'What persistence layer does Project Solaris use?',
      retrievedChunks: retrievalA.chunks,
      citationRegistry: registry
    });

    expect(built.system).toContain('DOCUMENT CITATION RULES');
    expect(JSON.stringify(built.messages)).toContain('architecture-spec.txt');

    harness.enqueue(
      'openai',
      providerResponses.openaiText('Project Solaris uses MongoDB with GridFS attachment storage [1].')
    );

    const llmRes = await providers.openai.generate({
      system: built.system,
      messages: built.messages
    });

    const validated = validateCitations(llmRes.text, registry);
    expect(validated.citations).toHaveLength(1);
    expect(validated.citations[0].filename).toBe('architecture-spec.txt');
    expect(validated.citations[0].reference).toBe(1);

    // Empty registry never fabricates citations even if model outputs [1]
    const emptyRegistry = buildCitationRegistry([]);
    expect(validateCitations('Claim with bogus citation [1].', emptyRegistry).citations).toEqual([]);
  });

  it('marks document failed with zero orphaned chunks when embedding HTTP fails, preserving original attachment', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    harness.setDefault('openai-embedding', providerResponses.httpError(500, 'Embedding backend error'));

    const result = await ingestUploadedDocument({
      userId: userA.user.id,
      filename: 'embed-fail.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Some document text that will fail embedding.', 'utf8'),
      embedSvc
    });

    expect(result.failed).toBe(true);
    expect(result.document.status).toBe('failed');
    expect(await DocumentChunk.countDocuments({})).toBe(0);
    // Original Attachment in GridFS is preserved for safe reprocessing
    expect(await Attachment.countDocuments({})).toBe(1);
    const docRecord = await Document.findById(result.document.id).lean();
    expect(docRecord.status).toBe('failed');
  });
});
