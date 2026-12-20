import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Message from '../../../server/models/Message.js';
import Conversation from '../../../server/models/Conversation.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from '../security/securityHelpers.js';

describe('Phase 7.3 — Chat Generation Integration Tests', () => {
  let ctx;
  let harness;
  let binding;

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
  });

  beforeEach(async () => {
    await ctx.reset();
    harness = createMockHttpProviderHarness();
    harness.install();
    binding = harness.bindToGlobalRegistry(vi, {
      geminiKey: '',
      openaiKey: 'test-openai-key-0001',
      groqKey: 'test-groq-key-0001',
      openrouterKey: ''
    });
  });

  afterEach(() => {
    if (binding) binding.unbind();
    if (harness) harness.restore();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('creates a new conversation, persists user + assistant messages atomically, and continues existing conversations with history', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    harness.enqueue(
      'openai',
      providerResponses.openaiText('Paris is the capital of France.', {
        model: 'gpt-4o-mini',
        promptTokens: 22,
        completionTokens: 9
      })
    );

    const first = await ctx.agent
      .post('/api/chat/generate')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        prompt: 'What is the capital of France?',
        provider: 'openai',
        model: 'gpt-4o-mini',
        idempotencyKey: 'gen-chat-1'
      });

    expect(first.status).toBe(200);
    expect(first.body.response).toBe('Paris is the capital of France.');
    expect(first.body.provider).toBe('openai');
    expect(first.body.model).toBe('gpt-4o-mini');
    expect(first.body.usage).toMatchObject({ promptTokens: 22, completionTokens: 9, totalTokens: 31 });
    expect(first.body.conversationId).toBeTruthy();

    const convId = first.body.conversationId;
    expect(await Message.countDocuments({ conversationId: convId })).toBe(2);

    // Retry with same idempotencyKey must NOT create duplicate messages
    const retryRes = await ctx.agent
      .post('/api/chat/generate')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        prompt: 'What is the capital of France?',
        provider: 'openai',
        model: 'gpt-4o-mini',
        conversationId: convId,
        idempotencyKey: 'gen-chat-1'
      });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.response).toBe('Paris is the capital of France.');
    expect(await Message.countDocuments({ conversationId: convId })).toBe(2);

    // Continue existing conversation with history
    harness.enqueue(
      'openai',
      providerResponses.openaiText('Its population is roughly 2.1 million.', { model: 'gpt-4o-mini' })
    );

    const second = await ctx.agent
      .post('/api/chat/generate')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        prompt: 'What is its population?',
        conversationId: convId,
        provider: 'openai',
        model: 'gpt-4o-mini',
        history: [{ question: 'What is the capital of France?', answer: 'Paris is the capital of France.' }]
      });

    expect(second.status).toBe(200);
    expect(second.body.conversationId).toBe(convId);
    expect(await Message.countDocuments({ conversationId: convId })).toBe(4);

    // Verify conversation history was forwarded to the provider HTTP body
    const lastOpenAIReq = harness.requests.filter((r) => r.provider === 'openai').at(-1);
    const serializedMessages = JSON.stringify(lastOpenAIReq.parsedBody.messages);
    expect(serializedMessages).toContain('What is the capital of France?');
    expect(serializedMessages).toContain('Paris is the capital of France.');
  });

  it('rejects empty prompt with 400 and never creates orphaned conversations', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const res = await ctx.agent
      .post('/api/chat/generate')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ prompt: '' });

    expect(res.status).toBe(400);
    expect(await Conversation.countDocuments({})).toBe(0);
    expect(await Message.countDocuments({})).toBe(0);
  });

  it('handles provider 401, 429, 500, and malformed responses without leaking keys or corrupting conversation history', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    // Create a clean conversation first
    const conv = await ctx.agent
      .post('/api/chat/conversations')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ title: 'Stable Chat' });
    const convId = conv.body.conversation.id;

    // Make all configured providers fail with 401/500/429/malformed containing synthetic keys
    const scenarios = [
      providerResponses.httpError(401, 'Bad key test-openai-key-0001'),
      providerResponses.httpError(429, 'Rate limited'),
      providerResponses.httpError(500, 'Upstream crash'),
      providerResponses.malformedJson('{corrupt')
    ];

    for (const failure of scenarios) {
      harness.setDefault('openai', failure);
      harness.setDefault('groq', failure);

      const res = await ctx.agent
        .post('/api/chat/generate')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({
          prompt: 'Trigger provider failure',
          conversationId: convId,
          provider: 'openai',
          model: 'gpt-4o-mini'
        });

      expect([200, 429, 500, 502, 503]).toContain(res.status);
      const rawText = JSON.stringify(res.body);
      expect(rawText).not.toContain('test-openai-key-0001');
      expect(rawText).not.toContain('test-groq-key-0001');
      expect(rawText).not.toMatch(/node_modules|at\s+\w+\s+\(/);
    }

    // Verify no malformed/corrupted empty messages broke the conversation
    const storedConv = await ctx.agent
      .get(`/api/chat/conversations/${convId}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(storedConv.status).toBe(200);
  });

  it('handles missing provider configuration safely when no API keys are set', async () => {
    binding.unbind();
    binding = harness.bindToGlobalRegistry(vi, {
      geminiKey: '',
      openaiKey: '',
      groqKey: '',
      openrouterKey: ''
    });

    const { userA } = await createTestIdentities(ctx.agent);

    const res = await ctx.agent
      .post('/api/chat/generate')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ prompt: 'Hello with no providers configured' });

    expect([200, 500, 503]).toContain(res.status);
    const bodyText = JSON.stringify(res.body);
    expect(bodyText).not.toMatch(/node_modules|at\s+\w+\s+\(/);
  });
});
