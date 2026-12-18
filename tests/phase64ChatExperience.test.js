import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import {
  streamChatResponse,
  appendTokenToMessage,
  reconcilePersistedMessages,
  markMessageStopped
} from '../src/utils/streamChat.js';
import {
  isValidObjectId,
  resolvePersistedMessageId,
  buildHistoryPairs,
  isNearBottom,
  buildUsageBadgeData,
  copyPlainTextToClipboard
} from '../src/utils/chatMessageHelpers.js';
import { normalizeCitationList, isSafeHttpUrl } from '../src/utils/citationsView.js';
import { createTestAppServer } from './helpers/testServer.js';
import { disconnectDB } from '../server/db/mongo.js';
import { ConversationRepo, MessageRepo } from '../server/repositories/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function makeSseReadableStream(chunks, { delayMs = 0 } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    }
  });
}

describe('Phase 6.4 — Streaming, Scroll & Real AbortController Stop', () => {
  it('streams incremental chunks without duplication and reconciles full metadata', async () => {
    const sseChunks = [
      'event: start\ndata: {"executionId":"exec-1"}\n\n',
      'event: token\ndata: {"delta":"Hello "}\n\n',
      'event: token\ndata: {"delta":"**world**"}\n\n',
      'event: metadata\ndata: {"provider":"openai","model":"gpt-4o-mini","usage":{"prompt":42,"completion":18,"total":60},"latencyMs":310}\n\n',
      'event: done\ndata: {"response":"Hello **world**","userMessage":{"id":"67a1b2c3d4e5f6a7b8c9d001"},"assistantMessage":{"id":"67a1b2c3d4e5f6a7b8c9d002","provider":"openai","model":"gpt-4o-mini","usage":{"prompt":42,"completion":18,"total":60},"latencyMs":310}}\n\n'
    ];

    let messages = [
      { id: 'tmp-u', sender: 'user', message: 'Hi' },
      { id: 'tmp-a', sender: 'robot', message: '__loading__', isStreaming: true, stopped: false }
    ];

    const fetchImpl = async () =>
      new Response(makeSseReadableStream(sseChunks), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });

    const result = await streamChatResponse({
      fetchImpl,
      body: { prompt: 'Hi' },
      onToken: (delta) => {
        messages = appendTokenToMessage(messages, 'tmp-a', delta);
      }
    });

    assert.equal(messages[1].message, 'Hello **world**');
    assert.equal(result.response, 'Hello **world**');

    messages = reconcilePersistedMessages(messages, {
      tempUserMsgId: 'tmp-u',
      tempAssistantMsgId: 'tmp-a',
      userMessage: result.userMessage,
      assistantMessage: result.assistantMessage,
      finalResponse: result.response,
      metadata: result
    });

    assert.equal(messages.length, 2);
    assert.equal(messages[0].id, '67a1b2c3d4e5f6a7b8c9d001');
    assert.equal(messages[0].persistedMessageId, '67a1b2c3d4e5f6a7b8c9d001');
    assert.equal(messages[1].id, '67a1b2c3d4e5f6a7b8c9d002');
    assert.equal(messages[1].provider, 'openai');
    assert.equal(messages[1].model, 'gpt-4o-mini');
    assert.deepEqual(messages[1].usage, { prompt: 42, completion: 18, total: 60 });
    assert.equal(messages[1].latencyMs, 310);
    assert.equal(messages[1].isStreaming, false);
  });

  it('aborts an active stream via AbortController, stops consuming tokens, and preserves partial output', async () => {
    const controller = new AbortController();
    const sseChunks = [
      'event: token\ndata: {"delta":"Part 1 "}\n\n',
      'event: token\ndata: {"delta":"Part 2 "}\n\n',
      'event: token\ndata: {"delta":"Part 3 should not arrive"}\n\n'
    ];

    let messages = [
      { id: 'u1', sender: 'user', message: 'Stream test' },
      { id: 'a1', sender: 'robot', message: '__loading__', isStreaming: true, stopped: false }
    ];

    const fetchImpl = async () =>
      new Response(makeSseReadableStream(sseChunks, { delayMs: 20 }), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });

    let caughtErr = null;
    try {
      await streamChatResponse({
        fetchImpl,
        body: { prompt: 'Stream test' },
        signal: controller.signal,
        onToken: (delta) => {
          messages = appendTokenToMessage(messages, 'a1', delta);
          if (messages[1].message.includes('Part 1')) {
            controller.abort();
          }
        }
      });
    } catch (err) {
      caughtErr = err;
    }

    assert.ok(caughtErr, 'Expected AbortError');
    assert.equal(caughtErr.aborted, true);
    assert.ok(caughtErr.partialText.includes('Part 1'));

    // Mark stopped twice to ensure repeated Stop clicks are idempotent
    messages = markMessageStopped(messages, 'a1');
    messages = markMessageStopped(messages, 'a1');
    assert.equal(messages[1].isStreaming, false);
    assert.equal(messages[1].stopped, true);
    assert.ok(messages[1].message.includes('Part 1'));
    assert.ok(!messages[1].message.includes('Part 3'));
  });

  it('auto-scroll helper respects upward scrolling and auto-scrolls near bottom', () => {
    assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 550, clientHeight: 400 }, 100), true);
    assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 400 }, 100), true);
    assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 200, clientHeight: 400 }, 100), false);
    assert.equal(isNearBottom({ scrollHeight: 300, scrollTop: 0, clientHeight: 400 }, 100), true);
  });
});

describe('Phase 6.4 — Copy, Provider/Usage Badges & Citations', () => {
  it('copies raw Markdown text and handles clipboard permission errors gracefully', async () => {
    let written = '';
    const okRes = await copyPlainTextToClipboard('## Heading\n\n```js\nconsole.log(1);\n```', {
      writeText: async (text) => {
        written = text;
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(written, '## Heading\n\n```js\nconsole.log(1);\n```');

    const deniedRes = await copyPlainTextToClipboard('Hello', {
      writeText: async () => {
        throw new Error('Permission denied');
      }
    });
    assert.equal(deniedRes.ok, false);
    assert.ok(deniedRes.error.includes('Permission denied'));

    const unavailableRes = await copyPlainTextToClipboard('Hello', null);
    assert.equal(unavailableRes.ok, false);
  });

  it('builds honest per-message provider/usage badge data and omits missing fields', () => {
    assert.equal(buildUsageBadgeData({}), null);

    const partial = buildUsageBadgeData({ provider: 'groq', model: 'llama-3.3-70b-versatile' });
    assert.equal(partial.providerLabel, 'Groq');
    assert.equal(partial.modelLabel, 'llama-3.3-70b-versatile');
    assert.equal(partial.inputTokens, null);
    assert.equal(partial.outputTokens, null);
    assert.equal(partial.compactTokensLabel, null);
    assert.equal(partial.costLabel, null);

    const full = buildUsageBadgeData({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usage: { prompt: 150, completion: 75 },
      fallbackFrom: 'openai',
      latencyMs: 842,
      costEstimate: { estimatedUsd: 0.0012 }
    });
    assert.equal(full.providerLabel, 'Gemini');
    assert.equal(full.totalTokens, 225);
    assert.equal(full.compactTokensLabel, '↑150 ↓75');
    assert.equal(full.fallbackLabel, 'OpenAI');
    assert.equal(full.latencyMs, 842);
    assert.equal(full.costLabel, '$0.0012');
    assert.equal(full.hasDetails, true);
  });

  it('deduplicates citations, distinguishes web vs document, and blocks unsafe URLs', () => {
    assert.equal(isSafeHttpUrl('https://docs.example.com/guide'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('java\tscript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('//evil.com/phish'), false);

    const normalized = normalizeCitationList([
      { reference: 1, sourceType: 'document', filename: 'report.pdf', page: 4, chunkId: 'c1' },
      { reference: 2, sourceType: 'document', filename: 'report.pdf', page: 4, chunkId: 'c1' }, // duplicate chunk
      { reference: 3, sourceType: 'web', title: 'MDN Docs', url: 'https://developer.mozilla.org/en-US/' },
      { reference: 4, sourceType: 'web', title: 'Bad Link', url: 'javascript:alert(1)' },
      { reference: 0, filename: 'invalid-ref' }
    ]);

    assert.equal(normalized.length, 3);
    assert.equal(normalized[0].sourceType, 'document');
    assert.equal(normalized[0].page, 4);
    assert.equal(normalized[1].sourceType, 'web');
    assert.equal(normalized[1].domain, 'developer.mozilla.org');
    assert.equal(normalized[1].url, 'https://developer.mozilla.org/en-US/');
    assert.equal(normalized[2].sourceType, 'document');
    assert.equal(normalized[2].url, undefined, 'Unsafe URL must never be clickable');
  });

  it('resolves persisted message IDs and builds history pairs cleanly', () => {
    const oid = '67a1b2c3d4e5f6a7b8c9d0e1';
    assert.equal(isValidObjectId(oid), true);
    assert.equal(isValidObjectId('tmp-123'), false);
    assert.equal(resolvePersistedMessageId({ id: `${oid}-q` }), oid);
    assert.equal(resolvePersistedMessageId({ id: 'local', persistedMessageId: oid }), oid);
    assert.equal(resolvePersistedMessageId({ id: 'local' }), null);

    const pairs = buildHistoryPairs([
      { sender: 'user', message: 'Q1' },
      { sender: 'robot', message: 'A1' },
      { sender: 'user', message: 'Q2' },
      { sender: 'robot', message: '__loading__' }
    ]);
    assert.deepEqual(pairs, [{ question: 'Q1', answer: 'A1' }]);
  });
});

describe('Phase 6.4 — Backend Conversation Truncation & Metadata Persistence', () => {
  let srv;
  let userAToken;
  let userBToken;
  let userAId;

  before(async () => {
    srv = await createTestAppServer();

    const suffix = Date.now();
    const signA = await srv.request('POST', '/api/auth/signup', {
      body: { username: `p64a_${suffix}`, email: `p64a_${suffix}@example.com`, password: 'Password123!' }
    });
    userAToken = signA.data.token;
    userAId = signA.data.user.id;

    const signB = await srv.request('POST', '/api/auth/signup', {
      body: { username: `p64b_${suffix}`, email: `p64b_${suffix}@example.com`, password: 'Password123!' }
    });
    userBToken = signB.data.token;
  });

  after(async () => {
    if (srv) await srv.close();
    await disconnectDB();
  });

  it('truncates messages from an edited/regenerated turn with strict owner isolation and returns persisted metadata', async () => {
    const conv = await ConversationRepo.create(new mongoose.Types.ObjectId(userAId), { title: 'Phase 6.4 Thread' });
    const convId = conv._id.toString();

    const u1 = await MessageRepo.create({ conversationId: conv._id, userId: conv.userId, role: 'user', content: 'First Q' });
    await MessageRepo.create({
      conversationId: conv._id,
      userId: conv.userId,
      role: 'assistant',
      content: 'First A',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      latencyMs: 250,
      usage: { prompt: 10, completion: 20, total: 30 }
    });
    const u2 = await MessageRepo.create({ conversationId: conv._id, userId: conv.userId, role: 'user', content: 'Second Q' });
    await MessageRepo.create({
      conversationId: conv._id,
      userId: conv.userId,
      role: 'assistant',
      content: 'Second A',
      provider: 'openai',
      model: 'gpt-4o-mini'
    });

    // Unauthenticated truncate rejected
    const unauth = await srv.request('POST', `/api/chat/conversations/${convId}/truncate`, {
      body: { fromMessageId: u2._id.toString() }
    });
    assert.equal(unauth.status, 401);

    // Cross-user truncate rejected (User B cannot modify User A's conversation)
    const crossUser = await srv.request('POST', `/api/chat/conversations/${convId}/truncate`, {
      token: userBToken,
      body: { fromMessageId: u2._id.toString() }
    });
    assert.equal(crossUser.status, 404);

    // Owner truncates from u2 onward (edit-and-resend on turn 2)
    const trunc = await srv.request('POST', `/api/chat/conversations/${convId}/truncate`, {
      token: userAToken,
      body: { fromMessageId: u2._id.toString() }
    });
    assert.equal(trunc.status, 200);
    assert.equal(trunc.data.ok, true);
    assert.equal(trunc.data.deletedCount, 2);
    assert.equal(trunc.data.remainingCount, 2);

    // Reloading conversation returns only turn 1 with full provider/model/usage/IDs
    const loaded = await srv.request('GET', `/api/chat/conversations/${convId}`, { token: userAToken });
    assert.equal(loaded.status, 200);
    assert.equal(loaded.data.conversation.messages.length, 1);
    const turn1 = loaded.data.conversation.messages[0];
    assert.equal(turn1.userMessageId, u1._id.toString());
    assert.equal(turn1.question, 'First Q');
    assert.equal(turn1.answer, 'First A');
    assert.equal(turn1.provider, 'gemini');
    assert.equal(turn1.model, 'gemini-2.5-flash');
    assert.deepEqual(turn1.usage, { prompt: 10, completion: 20, total: 30 });
    assert.equal(turn1.latencyMs, 250);
  });

  it('verifies Phase 6.4 frontend components exist and wire actions cleanly', () => {
    const chatMsgSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'chat', 'ChatMessage.jsx'), 'utf8');
    const chatMsgsSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'chat', 'ChatMessages.jsx'), 'utf8');
    const hookSrc = fs.readFileSync(path.join(projectRoot, 'src', 'hooks', 'useChatStream.js'), 'utf8');

    assert.ok(chatMsgSrc.includes('MessageMetadata'), 'ChatMessage must render MessageMetadata');
    assert.ok(chatMsgSrc.includes('MessageActions'), 'ChatMessage must render MessageActions');
    assert.ok(chatMsgSrc.includes('onEditAndResend'), 'ChatMessage must support inline Edit & Resend');
    assert.ok(chatMsgsSrc.includes('isNearBottom'), 'ChatMessages must respect user scroll position');
    assert.ok(hookSrc.includes('handleEditAndResend'), 'useChatStream must export handleEditAndResend');
    assert.ok(hookSrc.includes('/truncate'), 'useChatStream must truncate persisted history on edit/regenerate');
  });
});
