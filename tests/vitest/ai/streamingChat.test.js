import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Message from '../../../server/models/Message.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from '../security/securityHelpers.js';

function parseSseFrames(rawText) {
  const frames = [];
  const blocks = String(rawText || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    const rawData = dataLines.join('\n');
    let data = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    frames.push({ event, data });
  }
  return frames;
}

describe('Phase 7.3 — Streaming Chat (SSE) Integration Tests', () => {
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
      groqKey: '',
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

  it('streams ordered chunks over SSE, matches accumulated text, and persists exactly one user + assistant pair', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    harness.enqueue(
      'openai',
      providerResponses.openaiStream(['Hello ', 'streaming ', 'world!'], { model: 'gpt-4o-mini' })
    );

    const res = await ctx.agent
      .post('/api/chat/generate/stream')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        prompt: 'Stream a greeting',
        provider: 'openai',
        model: 'gpt-4o-mini'
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');

    const frames = parseSseFrames(res.text);
    const tokenDeltas = frames
      .filter((f) => f.event === 'token' && typeof f.data?.delta === 'string')
      .map((f) => f.data.delta);
    const doneFrame = frames.find((f) => f.event === 'done');

    expect(tokenDeltas).toEqual(['Hello ', 'streaming ', 'world!']);
    expect(doneFrame).toBeTruthy();
    expect(doneFrame.data.response).toBe('Hello streaming world!');
    expect(doneFrame.data.provider).toBe('openai');
    expect(doneFrame.data.conversationId).toBeTruthy();

    // Exactly 1 user + 1 assistant message persisted (no duplicates)
    const msgs = await Message.find({ conversationId: doneFrame.data.conversationId }).sort({ createdAt: 1 }).lean();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('user');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].content).toBe('Hello streaming world!');
  });

  it('emits an SSE error frame cleanly when upstream streaming fails mid-stream', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    harness.enqueue(
      'openai',
      providerResponses.openaiStream(['Partial ', 'text'], {
        model: 'gpt-4o-mini',
        errorAfterIndex: 0
      })
    );

    const res = await ctx.agent
      .post('/api/chat/generate/stream')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({
        prompt: 'Trigger stream error',
        provider: 'openai',
        model: 'gpt-4o-mini'
      });

    expect(res.status).toBe(200);
    const frames = parseSseFrames(res.text);
    const errorOrDone = frames.find((f) => f.event === 'error' || f.event === 'done');
    expect(errorOrDone).toBeTruthy();
    expect(res.text).not.toContain('test-openai-key-0001');
  });

  it('rejects empty streaming prompt with HTTP 400 before opening an SSE stream', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const res = await ctx.agent
      .post('/api/chat/generate/stream')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({ prompt: '' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/prompt or attachment/i);
  });
});
