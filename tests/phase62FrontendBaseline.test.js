import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../src/api/client.js';
import {
  appendTokenToMessage,
  finalizeStreamedMessage,
  markMessageStopped,
  reconcilePersistedMessages,
  streamChatResponse
} from '../src/utils/streamChat.js';
import {
  buildGenerationModelPayload,
  getAvailableProviders,
  pickValidSelection,
  resolveSelectedModelMeta
} from '../src/utils/modelsApi.js';
import {
  DEFAULT_AGENT_PROFILES,
  normalizeAgentProfileId,
  getAgentProfileBadge
} from '../src/utils/agentProfiles.js';
import {
  createTranscriptAccumulator,
  resolveSpeechMode
} from '../src/utils/voiceState.js';
import {
  applyExecutionProgressToMessages
} from '../src/utils/toolTraceState.js';

test('Phase 6.2 Baseline — Auth token lifecycle & 401 session expiration contract', async () => {
  let token = null;
  let expiredCount = 0;

  const client = createApiClient({
    getToken: () => token,
    clearToken: () => {
      token = null;
    },
    onUnauthorized: () => {
      expiredCount += 1;
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ token: 'jwt-valid', user: { id: 'u1', username: 'alice' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (init.headers?.Authorization === 'Bearer jwt-valid') {
        return new Response(JSON.stringify({ conversations: [{ id: 'c1', title: 'Hello' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ error: 'Token expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });

  const login = await client.post('/api/auth/login', { loginIdentifier: 'alice', password: 'pw' }, { auth: false });
  token = login.token;
  const convs = await client.get('/api/chat/conversations');
  assert.equal(convs.conversations.length, 1);

  // Simulate expired token
  token = 'jwt-expired';
  await assert.rejects(() => client.get('/api/chat/conversations'), (e) => e.status === 401);
  assert.equal(expiredCount, 1);
  assert.equal(token, null);
});

test('Phase 6.2 Baseline — Chat streaming, stop generation, and persisted message reconciliation', async () => {
  let messages = [
    { id: 'tmp-u1', sender: 'user', message: 'Hi' },
    { id: 'tmp-a1', sender: 'robot', message: '__loading__', isStreaming: true }
  ];

  messages = appendTokenToMessage(messages, 'tmp-a1', 'Hello ');
  messages = appendTokenToMessage(messages, 'tmp-a1', 'there!');
  assert.equal(messages[1].message, 'Hello there!');
  assert.equal(messages[1].isStreaming, true);

  const stopped = markMessageStopped(messages, 'tmp-a1');
  assert.equal(stopped[1].stopped, true);
  assert.equal(stopped[1].isStreaming, false);

  const finalized = finalizeStreamedMessage(messages, 'tmp-a1', 'Hello there!', {
    provider: 'groq',
    model: 'openai/gpt-oss-120b'
  });
  assert.equal(finalized[1].provider, 'groq');
  assert.equal(finalized[1].isStreaming, false);

  const reconciled = reconcilePersistedMessages(finalized, {
    tempUserMsgId: 'tmp-u1',
    tempAssistantMsgId: 'tmp-a1',
    userMessage: { id: 'db-u1' },
    assistantMessage: { id: 'db-a1' },
    finalResponse: 'Hello there!',
    metadata: { provider: 'groq', model: 'openai/gpt-oss-120b' }
  });
  assert.equal(reconciled[0].id, 'db-u1');
  assert.equal(reconciled[1].id, 'db-a1');

  // Verify streamChatResponse handles fallback when endpoint returns 404
  const fallbackRes = await streamChatResponse({
    body: { prompt: 'test' },
    fetchImpl: async (url) => {
      if (url.includes('/stream')) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ response: 'Fallback answer', provider: 'groq' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });
  assert.equal(fallbackRes.response, 'Fallback answer');
  assert.equal(fallbackRes.usedFallback, true);
});

test('Phase 6.2 Baseline — Model picker, agent profiles, voice state, and tool trace helpers', () => {
  const catalog = {
    defaultSelection: 'auto',
    auto: { id: 'auto', label: 'Smart Auto AI', subtitle: 'Auto' },
    providers: [
      {
        id: 'groq',
        label: 'Groq',
        available: true,
        defaultModel: 'openai/gpt-oss-120b',
        models: [{ id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', isDefault: true }]
      },
      {
        id: 'openai',
        label: 'OpenAI',
        available: false,
        defaultModel: null,
        models: []
      }
    ]
  };

  assert.equal(getAvailableProviders(catalog).length, 1);
  assert.equal(pickValidSelection(catalog, 'openai/gpt-oss-120b'), 'openai/gpt-oss-120b');
  assert.equal(pickValidSelection(catalog, 'non-existent-model'), 'auto');
  assert.equal(resolveSelectedModelMeta(catalog, 'openai/gpt-oss-120b').providerId, 'groq');
  assert.deepEqual(buildGenerationModelPayload(catalog, 'openai/gpt-oss-120b'), {
    model: 'openai/gpt-oss-120b',
    provider: 'groq'
  });

  // Agent profiles
  assert.equal(normalizeAgentProfileId('coding', DEFAULT_AGENT_PROFILES), 'coding');
  assert.equal(normalizeAgentProfileId('invalid', DEFAULT_AGENT_PROFILES), 'general');
  assert.equal(getAgentProfileBadge('coding', DEFAULT_AGENT_PROFILES)?.id, 'coding');

  // Voice transcript accumulator (dedupes repeated final results)
  const acc = createTranscriptAccumulator();
  const r1 = acc.processEvent({ results: [{ isFinal: true, 0: { transcript: 'hello world' } }], resultIndex: 0 });
  const r2 = acc.processEvent({ results: [{ isFinal: true, 0: { transcript: 'hello world' } }], resultIndex: 0 });
  assert.equal(r1.committedText, 'hello world');
  assert.equal(r2.committedText, 'hello world');
  assert.equal(resolveSpeechMode({ preferredProvider: 'openai', serverStatus: { available: false } }).activeProvider, 'browser');

  // Tool trace progress & cancellation
  const msgs = [{ id: 'a1', sender: 'robot', message: '__loading__' }];
  const withTool = applyExecutionProgressToMessages(msgs, 'a1', {
    type: 'tool_started',
    callId: 'call-1',
    toolName: 'get_weather',
    status: 'running'
  });
  assert.equal(withTool[0].toolTrace.length, 1);
  const cancelled = applyExecutionProgressToMessages(withTool, 'a1', {
    type: 'execution_cancelled',
    terminationReason: 'cancelled_by_user'
  });
  assert.equal(cancelled[0].toolTrace[0].status, 'cancelled');
});

import fs from 'node:fs';
import path from 'node:path';

test('Phase 6.2 Architecture — App.jsx <= 300 lines, all hooks/context/components extracted with proper cleanup and zero circular imports', () => {
  const appSrc = fs.readFileSync(path.resolve('src/App.jsx'), 'utf8');
  const appLines = appSrc.split(/\r?\n/).length;
  assert.ok(appLines <= 300, `Expected App.jsx <= 300 lines, got ${appLines}`);
  assert.match(appSrc, /AuthProvider/);
  assert.match(appSrc, /useAuth/);
  assert.match(appSrc, /useConversations/);
  assert.match(appSrc, /useMemories/);
  assert.match(appSrc, /useSpeech/);
  assert.match(appSrc, /useSocket/);
  assert.match(appSrc, /useChatStream/);

  const requiredFiles = [
    'src/context/AuthContext.jsx',
    'src/context/authContextValue.js',
    'src/hooks/useAuth.js',
    'src/hooks/useConversations.js',
    'src/hooks/useMemories.js',
    'src/hooks/useSpeech.js',
    'src/hooks/useSocket.js',
    'src/hooks/useChatStream.js',
    'src/hooks/useAppPreferences.js',
    'src/components/chat/ChatInput.jsx',
    'src/components/chat/ChatMessage.jsx',
    'src/components/chat/ChatMessages.jsx',
    'src/components/chat/FormattedMessage.jsx',
    'src/components/chat/GeneratedImageCard.jsx',
    'src/components/chat/ImageLightbox.jsx',
    'src/components/layout/AppModals.jsx',
    'src/components/layout/MemoryBanners.jsx'
  ];

  for (const rel of requiredFiles) {
    assert.ok(fs.existsSync(path.resolve(rel)), `Missing extracted file: ${rel}`);
  }

  // Verify effect cleanup in stateful hooks/context
  for (const hookFile of [
    'src/context/AuthContext.jsx',
    'src/hooks/useSocket.js',
    'src/hooks/useSpeech.js',
    'src/hooks/useChatStream.js',
    'src/hooks/useAppPreferences.js'
  ]) {
    const content = fs.readFileSync(path.resolve(hookFile), 'utf8');
    assert.match(content, /return \(\) =>/, `Expected useEffect cleanup function in ${hookFile}`);
  }

  // Verify zero circular dependencies across extracted src/ files
  const graph = new Map();
  const resolveRel = (fromFile, spec) => {
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const candidate of [base, `${base}.js`, `${base}.jsx`]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const allExtracted = ['src/App.jsx', ...requiredFiles].map((f) => path.resolve(f));
  for (const file of allExtracted) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    const re = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) {
      const target = resolveRel(file, m[1]);
      if (target) deps.push(target);
    }
    graph.set(file, deps);
  }

  const visited = new Set();
  const stack = new Set();
  const hasCycle = (node) => {
    if (stack.has(node)) return true;
    if (visited.has(node)) return false;
    visited.add(node);
    stack.add(node);
    for (const dep of graph.get(node) || []) {
      if (hasCycle(dep)) return true;
    }
    stack.delete(node);
    return false;
  };

  for (const file of allExtracted) {
    assert.equal(hasCycle(file), false, `Circular import detected involving ${file}`);
  }
});
