import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  buildApiUrl,
  createApiClient,
  isPublicAuthPath,
  resolveApiBaseUrl
} from '../src/api/client.js';
import { streamChatResponse } from '../src/utils/streamChat.js';

test('Phase 6.1 — Base URL resolution, trailing slash normalization, and duplicate /api prevention', () => {
  assert.equal(resolveApiBaseUrl(''), '');
  assert.equal(resolveApiBaseUrl('http://localhost:5000/'), 'http://localhost:5000');
  assert.equal(resolveApiBaseUrl('https://api.example.com///'), 'https://api.example.com');

  // Default empty base URL preserves Vite /api proxy
  assert.equal(buildApiUrl('/api/chat/conversations', ''), '/api/chat/conversations');
  assert.equal(buildApiUrl('api/models', ''), '/api/models');

  // Explicit base URL with trailing slash
  assert.equal(buildApiUrl('/api/models', 'http://localhost:5000/'), 'http://localhost:5000/api/models');

  // Prevents duplicated /api/api/... when baseUrl ends with /api
  assert.equal(buildApiUrl('/api/models', 'https://api.example.com/api'), 'https://api.example.com/api/models');
  assert.equal(buildApiUrl('/api/models', 'https://api.example.com/api/'), 'https://api.example.com/api/models');

  // Absolute URLs pass through unchanged
  assert.equal(buildApiUrl('https://other.example.com/data', 'http://localhost:5000'), 'https://other.example.com/data');
});

test('Phase 6.1 — JWT authentication attachment, token lifecycle (login/logout), and public endpoints', async () => {
  let currentToken = 'token-initial';
  const captured = [];

  const client = createApiClient({
    baseUrl: 'http://localhost:5000',
    getToken: () => currentToken,
    clearToken: () => {
      currentToken = null;
    },
    fetchImpl: async (url, init) => {
      captured.push({ url, auth: init.headers?.Authorization ?? init.headers?.get?.('Authorization') ?? null });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });

  // 1. Authenticated request attaches Bearer token
  await client.get('/api/chat/conversations');
  assert.equal(captured[0].auth, 'Bearer token-initial');

  // 2. Public request with auth: false omits Authorization header
  await client.post('/api/auth/login', { loginIdentifier: 'a', password: 'b' }, { auth: false });
  assert.equal(captured[1].auth, null);

  // 3. Token updates after login
  currentToken = 'token-after-login';
  await client.get('/api/chat/memory');
  assert.equal(captured[2].auth, 'Bearer token-after-login');

  // 4. Token cleared after logout -> no stale Authorization header sent
  currentToken = null;
  await client.get('/api/models');
  assert.equal(captured[3].auth, null);
});

test('Phase 6.1 — HTTP status handling (200, 201, 204, 400, 401, 403, 404, 429, 500)', async () => {
  const client = createApiClient({
    getToken: () => 'valid-jwt',
    clearToken: () => {},
    fetchImpl: async (url) => {
      if (url.endsWith('/200')) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/201')) return new Response(JSON.stringify({ id: 'new-1' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/204')) return new Response(null, { status: 204 });
      if (url.endsWith('/400')) return new Response(JSON.stringify({ error: 'Invalid input', code: 'VALIDATION_ERROR' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/403')) return new Response(JSON.stringify({ error: 'Admin only', code: 'FORBIDDEN' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/404')) return new Response(JSON.stringify({ error: 'Missing item' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/429')) return new Response(JSON.stringify({ error: 'Slow down', code: 'RATE_LIMITED' }), { status: 429, headers: { 'Content-Type': 'application/json' } });
      return new Response('<html><body>Internal Server Error</body></html>', { status: 500, headers: { 'Content-Type': 'text/html' } });
    }
  });

  assert.deepEqual(await client.get('/200'), { ok: true });
  assert.deepEqual(await client.post('/201', { x: 1 }), { id: 'new-1' });
  assert.equal(await client.delete('/204'), null);

  await assert.rejects(() => client.get('/400'), (e) => e instanceof ApiError && e.status === 400 && e.code === 'VALIDATION_ERROR' && e.message === 'Invalid input');
  await assert.rejects(() => client.get('/403'), (e) => e instanceof ApiError && e.status === 403 && e.code === 'FORBIDDEN');
  await assert.rejects(() => client.get('/404'), (e) => e instanceof ApiError && e.status === 404 && e.code === 'NOT_FOUND');
  await assert.rejects(() => client.get('/429'), (e) => e instanceof ApiError && e.status === 429 && e.code === 'RATE_LIMITED');
  // Non-JSON HTML 500 must NOT leak raw HTML
  await assert.rejects(() => client.get('/500'), (e) => e instanceof ApiError && e.status === 500 && e.code === 'SERVER_ERROR' && !e.message.includes('<html>'));
});

test('Phase 6.1 — Centralized 401 handling distinguishes expired sessions from public auth failures and deduplicates concurrent 401s', async () => {
  assert.equal(isPublicAuthPath('/api/auth/login'), true);
  assert.equal(isPublicAuthPath('/api/auth/signup'), true);
  assert.equal(isPublicAuthPath('/api/auth/forgot-password'), true);
  assert.equal(isPublicAuthPath('/api/auth/reset-password'), true);
  assert.equal(isPublicAuthPath('/api/chat/conversations'), false);

  let storedToken = 'expired-jwt-123';
  let logoutCalls = 0;

  const client = createApiClient({
    getToken: () => storedToken,
    clearToken: () => {
      storedToken = null;
    },
    onUnauthorized: () => {
      logoutCalls += 1;
    },
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      })
  });

  // 1. Public login 401 (bad password) must NOT trigger global logout
  await assert.rejects(
    () => client.post('/api/auth/login', { loginIdentifier: 'u', password: 'wrong' }, { auth: false }),
    (e) => e.status === 401
  );
  assert.equal(logoutCalls, 0);
  assert.equal(storedToken, 'expired-jwt-123');

  // 2. Multiple concurrent 401s on protected endpoints trigger global logout ONLY ONCE
  const [r1, r2] = await Promise.allSettled([
    client.get('/api/chat/conversations'),
    client.get('/api/chat/memory')
  ]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(logoutCalls, 1);
  assert.equal(storedToken, null);
});

test('Phase 6.1 — Network failure, malformed JSON, timeout, and AbortController cancellation', async () => {
  const netClient = createApiClient({
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    }
  });
  await assert.rejects(() => netClient.get('/api/test'), (e) => e instanceof ApiError && e.isNetworkError && e.code === 'NETWORK_ERROR');

  const malformedClient = createApiClient({
    fetchImpl: async () =>
      new Response('{not-valid-json', { status: 200, headers: { 'Content-Type': 'application/json' } })
  });
  await assert.rejects(() => malformedClient.get('/api/test'), (e) => e instanceof ApiError && e.code === 'MALFORMED_RESPONSE');

  const slowClient = createApiClient({
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      })
  });
  await assert.rejects(() => slowClient.get('/api/slow', { timeoutMs: 30 }), (e) => e instanceof ApiError && e.isTimeout && e.code === 'TIMEOUT');

  const ac = new AbortController();
  const pending = slowClient.get('/api/abort', { signal: ac.signal });
  ac.abort();
  await assert.rejects(() => pending, (e) => e instanceof ApiError && e.isAborted && e.code === 'ABORTED');
});

test('Phase 6.1 — FormData uploads omit manual Content-Type, Blob downloads preserve filename, and SSE streaming + cancellation work', async () => {
  let seenFormContentType = 'UNSET';
  const client = createApiClient({
    getToken: () => 'jwt-abc',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/documents')) {
        seenFormContentType = init.headers?.['Content-Type'] ?? init.headers?.get?.('Content-Type') ?? null;
        return new Response(JSON.stringify({ document: { id: 'd1' } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/api/analytics/export')) {
        return new Response('col1,col2\n1,2\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename="analytics-export.csv"'
          }
        });
      }
      return new Response('Not Found', { status: 404 });
    }
  });

  // FormData upload
  const fd = new FormData();
  fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
  const uploaded = await client.post('/api/documents', fd);
  assert.equal(uploaded.document.id, 'd1');
  assert.equal(seenFormContentType, null, 'FormData must NOT have manual Content-Type header');

  // Blob download
  const { blob, filename } = await client.blob('/api/analytics/export?format=csv');
  assert.equal(filename, 'analytics-export.csv');
  assert.match(await blob.text(), /col1,col2/);

  // SSE Streaming via streamChatResponse -> api.stream
  const tokens = [];
  const sseFetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: token\ndata: {"delta":"Hello "}\n\n'));
        controller.enqueue(encoder.encode('event: token\ndata: {"delta":"world"}\n\n'));
        controller.enqueue(encoder.encode('event: done\ndata: {"response":"Hello world","provider":"groq"}\n\n'));
        controller.close();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    });
  };

  const streamed = await streamChatResponse({
    body: { prompt: 'hi' },
    fetchImpl: sseFetch,
    onToken: (d) => tokens.push(d)
  });
  assert.deepEqual(tokens, ['Hello ', 'world']);
  assert.equal(streamed.response, 'Hello world');
  assert.equal(Boolean(streamed.usedFallback), false);

  // Streaming error response (HTTP 500) propagates ApiError cleanly
  await assert.rejects(
    () =>
      streamChatResponse({
        body: { prompt: 'hi' },
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'Upstream failure', code: 'PROVIDER_ERROR' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
          })
      }),
    (e) => e instanceof ApiError && e.status === 500 && e.code === 'PROVIDER_ERROR'
  );

  // Streaming cancellation via AbortController
  const streamAc = new AbortController();
  streamAc.abort();
  await assert.rejects(
    () =>
      streamChatResponse({
        body: { prompt: 'hi' },
        signal: streamAc.signal,
        fetchImpl: sseFetch
      }),
    (e) => e.name === 'AbortError' || e.aborted === true
  );
});
