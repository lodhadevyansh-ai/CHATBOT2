import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import https from 'https';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

/**
 * Phase 2.1 — Mocked AI Provider Contract Tests
 *
 * Exercises the existing AI provider integrations (Google Gemini, OpenAI, Groq,
 * OpenRouter, and OpenAI DALL-E 3 + Pollinations fallback) strictly via mocked
 * HTTP boundaries (globalThis.fetch and https.request for node-fetch).
 *
 * Zero real network calls, zero API credits, zero production code changes.
 */

const TEST_KEYS = {
  GEMINI_API_KEY: 'test-fake-gemini-key-do-not-use-0001',
  OPENAI_API_KEY: 'sk-test-fake-openai-key-do-not-use-0002',
  GROQ_API_KEY: 'gsk_test_fake_groq_key_do_not_use_0003',
  OPENROUTER_API_KEY: 'sk-or-test-fake-openrouter-key-0004'
};

const ALL_TEST_KEY_VALUES = Object.values(TEST_KEYS);

function assertNoKeyLeaked(text) {
  const str = String(text || '');
  for (const key of ALL_TEST_KEY_VALUES) {
    assert.equal(str.includes(key), false, 'Provider API key must never be exposed in returned output');
  }
}

function makeJsonResponse(status, body, headers = {}) {
  const normalizedHeaders = new Headers({ 'content-type': 'application/json', ...headers });
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: normalizedHeaders
  });
}

function makeAbortError(message = 'The operation was aborted due to timeout') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function normalizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (rawHeaders instanceof Headers) {
    for (const [k, v] of rawHeaders.entries()) {
      out[k.toLowerCase()] = v;
    }
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const [k, v] of rawHeaders) {
      out[String(k).toLowerCase()] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

describe('Phase 2.1: Mocked AI Provider Contract Tests', () => {
  let generateAIResponse;
  let generateAIImage;
  let originalFetch;
  let originalHttpsRequest;
  let savedEnv;
  let recordedFetchCalls;

  before(async () => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      COPILOT_API_KEY: process.env.COPILOT_API_KEY
    };

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-key-at-least-32-chars-0123456789';
    process.env.GEMINI_API_KEY = TEST_KEYS.GEMINI_API_KEY;
    process.env.OPENAI_API_KEY = TEST_KEYS.OPENAI_API_KEY;
    process.env.GROQ_API_KEY = TEST_KEYS.GROQ_API_KEY;
    process.env.OPENROUTER_API_KEY = TEST_KEYS.OPENROUTER_API_KEY;

    // Dynamically import AFTER setting fake test keys so server/config/index.js loads them cleanly
    const aiService = await import('../server/services/aiService.js');
    const imageService = await import('../server/services/imageService.js');
    generateAIResponse = aiService.generateAIResponse;
    generateAIImage = imageService.generateAIImage;
  });

  after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalHttpsRequest = https.request;
    recordedFetchCalls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    https.request = originalHttpsRequest;
  });

  function installFetchMock(handler) {
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input?.url || String(input);
      const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
      const headers = normalizeHeaders(init?.headers || (typeof input === 'object' ? input?.headers : null));
      const rawBody = init?.body !== undefined ? String(init.body) : null;
      let parsedBody = null;
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = null;
        }
      }
      const callRecord = {
        url,
        method,
        headers,
        rawBody,
        body: parsedBody,
        hasSignal: Boolean(init?.signal)
      };
      recordedFetchCalls.push(callRecord);
      return handler(callRecord, recordedFetchCalls.length);
    };
  }

  function installHttpsMock(handler) {
    const calls = [];
    https.request = (urlOrOpts, maybeOpts) => {
      const url = typeof urlOrOpts === 'string'
        ? urlOrOpts
        : (urlOrOpts?.href || `https://${urlOrOpts?.hostname || urlOrOpts?.host}${urlOrOpts?.path || ''}`);
      const opts = typeof urlOrOpts === 'string' ? (maybeOpts || {}) : urlOrOpts;
      const chunks = [];
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.abort = () => {};
      req.destroy = () => {};
      req.write = (chunk) => chunks.push(Buffer.from(chunk));
      req.end = (chunk) => {
        if (chunk) chunks.push(Buffer.from(chunk));
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        let parsedBody = null;
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          parsedBody = null;
        }
        const callRecord = {
          url,
          method: (opts?.method || 'GET').toUpperCase(),
          headers: normalizeHeaders(opts?.headers),
          rawBody,
          body: parsedBody
        };
        calls.push(callRecord);

        process.nextTick(() => {
          const outcome = handler(callRecord, calls.length);
          if (outcome instanceof Error) {
            req.emit('error', outcome);
            return;
          }
          const res = new PassThrough();
          res.statusCode = outcome.status ?? 200;
          res.headers = outcome.headers || { 'content-type': 'application/json' };
          res.end(typeof outcome.body === 'string' ? outcome.body : JSON.stringify(outcome.body));
          req.emit('response', res);
        });
      };
      return req;
    };
    return calls;
  }

  // =========================================================================
  // 1. GOOGLE GEMINI CONTRACTS
  // =========================================================================
  describe('Google Gemini (SDK + REST fallback)', () => {
    it('A. Success (SDK path): sends expected request/auth/body and parses candidate text', async () => {
      installFetchMock((call) => {
        assert.ok(call.url.includes('generativelanguage.googleapis.com'));
        assert.equal(call.method, 'POST');
        const hasAuth = call.headers['x-goog-api-key'] === TEST_KEYS.GEMINI_API_KEY ||
          call.url.includes(`key=${TEST_KEYS.GEMINI_API_KEY}`);
        assert.equal(hasAuth, true, 'Gemini request must carry API key');
        assert.ok(Array.isArray(call.body?.contents), 'Gemini body must contain contents array');
        assert.ok(
          JSON.stringify(call.body.contents).includes('Explain recursion briefly'),
          'Gemini contents must include the user prompt'
        );

        return makeJsonResponse(200, {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Recursion is when a function calls itself with a base case.' }]
              }
            }
          ]
        });
      });

      const result = await generateAIResponse('Explain recursion briefly', [], [], 'gemini', null, 'en');
      assert.equal(result.response, 'Recursion is when a function calls itself with a base case.');
      assert.ok(Array.isArray(result.newMemories));
      assert.ok(Array.isArray(result.userMemories));
      assert.equal(recordedFetchCalls.length, 1);
      assertNoKeyLeaked(result.response);
    });

    it('A2. Success (REST fallback path): falls back to REST endpoint with AbortSignal when SDK fails', async () => {
      let restCallCount = 0;
      installFetchMock((call) => {
        // SDK requests use x-goog-api-key header; REST fallback appends ?key=...
        if (call.url.includes(`key=${TEST_KEYS.GEMINI_API_KEY}`)) {
          restCallCount += 1;
          assert.equal(call.method, 'POST');
          assert.equal(call.headers['content-type'], 'application/json');
          assert.equal(call.hasSignal, true, 'Gemini REST fallback must pass AbortSignal via fetchWithTimeout');
          assert.ok(Array.isArray(call.body?.contents));
          return makeJsonResponse(200, {
            candidates: [{ content: { parts: [{ text: 'Gemini REST fallback answer.' }] } }]
          });
        }
        return makeJsonResponse(503, { error: { code: 503, message: 'SDK path temporarily unavailable' } });
      });

      const result = await generateAIResponse('Explain binary search', [], [], 'gemini', null, 'en');
      assert.equal(result.response, 'Gemini REST fallback answer.');
      assert.equal(restCallCount, 1);
      assertNoKeyLeaked(result.response);
    });

    it('B. HTTP 429 (Rate limit): handles safely without crashing and returns service notice when all fallbacks fail', async () => {
      installFetchMock((call) => {
        if (call.url.includes('generativelanguage.googleapis.com')) {
          return makeJsonResponse(
            429,
            { error: { code: 429, message: 'Resource has been exhausted (quota).' } },
            { 'retry-after': '0' }
          );
        }
        return makeJsonResponse(503, { error: { message: 'Fallback unavailable' } }, { 'retry-after-ms': '1' });
      });

      const result = await generateAIResponse('Explain balanced trees', [], [], 'gemini', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assert.ok(recordedFetchCalls.some((c) => c.url.includes('generativelanguage.googleapis.com')));
      assertNoKeyLeaked(result.response);
    });

    it('C. HTTP 401 (Authentication failure): fails safely and never exposes API key', async () => {
      installFetchMock((call) => {
        if (call.url.includes('generativelanguage.googleapis.com')) {
          return makeJsonResponse(401, {
            error: { code: 401, message: `Invalid API key: ${TEST_KEYS.GEMINI_API_KEY}` }
          });
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain queues', [], [], 'gemini', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('D. Timeout / Abort: handles AbortError without hanging and reports through error boundary', async () => {
      installFetchMock(() => {
        throw makeAbortError('Gemini request timed out');
      });

      const result = await generateAIResponse('Explain stacks', [], [], 'gemini', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assert.ok(recordedFetchCalls.some((c) => c.url.includes('generativelanguage.googleapis.com')));
      assertNoKeyLeaked(result.response);
    });

    it('E. Malformed response: handles invalid JSON and missing candidate text safely', async () => {
      let toggle = 0;
      installFetchMock((call) => {
        if (call.url.includes('generativelanguage.googleapis.com')) {
          toggle += 1;
          if (toggle % 2 === 1) {
            return makeJsonResponse(200, '{invalid-json-payload');
          }
          return makeJsonResponse(200, { candidates: [{ content: { parts: [{}] } }] });
        }
        return makeJsonResponse(200, { choices: [] });
      });

      const result = await generateAIResponse('Explain graphs', [], [], 'gemini', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });
  });

  // =========================================================================
  // 2. OPENAI CONTRACTS
  // =========================================================================
  describe('OpenAI (openai SDK)', () => {
    it('A. Success: sends expected Authorization, model gpt-4o-mini, and messages; parses reply', async () => {
      installFetchMock((call) => {
        assert.equal(call.url, 'https://api.openai.com/v1/chat/completions');
        assert.equal(call.method, 'POST');
        assert.equal(call.headers['authorization'], `Bearer ${TEST_KEYS.OPENAI_API_KEY}`);
        assert.equal(call.body?.model, 'gpt-4o-mini');
        assert.ok(Array.isArray(call.body?.messages));
        assert.equal(call.body.messages[0].role, 'system');
        assert.equal(call.body.messages[call.body.messages.length - 1].role, 'user');
        assert.ok(call.body.messages[call.body.messages.length - 1].content.includes('Explain closures'));

        return makeJsonResponse(200, {
          id: 'chatcmpl-test-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'A closure captures its lexical scope.' } }]
        });
      });

      const result = await generateAIResponse('Explain closures', [], [], 'openai', null, 'en');
      assert.equal(result.response, 'A closure captures its lexical scope.');
      assert.equal(recordedFetchCalls.length, 1);
      assertNoKeyLeaked(result.response);
    });

    it('B. HTTP 429 (Rate limit + retry-after-ms): SDK retries safely and handles persistent 429 cleanly', async () => {
      let openaiAttempts = 0;
      installFetchMock((call) => {
        if (call.url.includes('api.openai.com')) {
          openaiAttempts += 1;
          return makeJsonResponse(
            429,
            { error: { message: 'Rate limit reached for gpt-4o-mini', type: 'requests' } },
            { 'retry-after-ms': '1' }
          );
        }
        return makeJsonResponse(401, { error: { message: 'Fallback disabled in test' } });
      });

      const result = await generateAIResponse('Explain promises', [], [], 'openai', null, 'en');
      assert.ok(openaiAttempts >= 2, `Expected OpenAI SDK retry on 429, observed ${openaiAttempts} call(s)`);
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('C. HTTP 401 (Authentication failure): does not retry 401 and never leaks API key', async () => {
      let openaiAttempts = 0;
      installFetchMock((call) => {
        if (call.url.includes('api.openai.com')) {
          openaiAttempts += 1;
          return makeJsonResponse(401, {
            error: { message: `Incorrect API key provided: ${TEST_KEYS.OPENAI_API_KEY}`, type: 'invalid_request_error' }
          });
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain async await', [], [], 'openai', null, 'en');
      assert.equal(openaiAttempts, 1, 'OpenAI SDK must not retry HTTP 401');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('D. Timeout / Abort: handles aborted fetch without hanging', async () => {
      installFetchMock((call) => {
        if (call.url.includes('api.openai.com')) {
          throw makeAbortError('OpenAI request aborted');
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain event loop', [], [], 'openai', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('E. Malformed response: handles invalid JSON and empty choices without fabricating output', async () => {
      installFetchMock((call) => {
        if (call.url.includes('api.openai.com')) {
          return makeJsonResponse(200, { id: 'bad', choices: [{ index: 0, message: {} }] });
        }
        return makeJsonResponse(200, 'not-valid-json');
      });

      const result = await generateAIResponse('Explain streams', [], [], 'openai', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });
  });

  // =========================================================================
  // 3. GROQ CONTRACTS
  // =========================================================================
  describe('Groq (OpenAI-compatible client)', () => {
    it('A. Success: calls https://api.groq.com/openai/v1/chat/completions with preferred model and Bearer auth', async () => {
      installFetchMock((call) => {
        assert.equal(call.url, 'https://api.groq.com/openai/v1/chat/completions');
        assert.equal(call.method, 'POST');
        assert.equal(call.headers['authorization'], `Bearer ${TEST_KEYS.GROQ_API_KEY}`);
        assert.equal(call.body?.model, 'openai/gpt-oss-120b');
        assert.ok(Array.isArray(call.body?.messages));

        return makeJsonResponse(200, {
          id: 'groq-cmpl-1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Groq fast inference response.' } }]
        });
      });

      const result = await generateAIResponse('Explain TCP handshake', [], [], 'groq', null, 'en');
      assert.equal(result.response, 'Groq fast inference response.');
      assert.equal(recordedFetchCalls.length, 1);
      assertNoKeyLeaked(result.response);
    });

    it('B. HTTP 429 (Rate limit): falls through Groq model hierarchy to llama-3.3-70b-versatile', async () => {
      const groqModelsSeen = [];
      installFetchMock((call) => {
        if (call.url.includes('api.groq.com')) {
          const model = call.body?.model;
          if (!groqModelsSeen.includes(model)) groqModelsSeen.push(model);
          if (model === 'openai/gpt-oss-120b') {
            return makeJsonResponse(
              429,
              { error: { message: 'Rate limit exceeded for openai/gpt-oss-120b' } },
              { 'retry-after-ms': '1' }
            );
          }
          if (model === 'llama-3.3-70b-versatile') {
            return makeJsonResponse(200, {
              id: 'groq-cmpl-2',
              choices: [{ index: 0, message: { role: 'assistant', content: 'Served by Groq fallback model.' } }]
            });
          }
        }
        return makeJsonResponse(401, { error: { message: 'Unexpected fallback' } });
      });

      const result = await generateAIResponse('Explain DNS resolution', [], [], 'groq', null, 'en');
      assert.equal(result.response, 'Served by Groq fallback model.');
      assert.deepEqual(groqModelsSeen, ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
      assertNoKeyLeaked(result.response);
    });

    it('C. HTTP 401 (Authentication failure): short-circuits remaining Groq models and never leaks API key', async () => {
      const groqModelsSeen = [];
      installFetchMock((call) => {
        if (call.url.includes('api.groq.com')) {
          groqModelsSeen.push(call.body?.model);
          return makeJsonResponse(401, {
            error: { message: `Invalid API Key: ${TEST_KEYS.GROQ_API_KEY}` }
          });
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain HTTP caching', [], [], 'groq', null, 'en');
      assert.deepEqual(
        groqModelsSeen,
        ['openai/gpt-oss-120b'],
        'callGroq must break immediately on 401 without trying remaining models'
      );
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('D. Timeout / Abort: handles AbortError across Groq models without hanging', async () => {
      installFetchMock((call) => {
        if (call.url.includes('api.groq.com')) {
          throw makeAbortError('Groq request timed out');
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain TLS handshake', [], [], 'groq', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('E. Malformed response: handles missing content cleanly without throwing', async () => {
      installFetchMock((call) => {
        if (call.url.includes('api.groq.com')) {
          return makeJsonResponse(200, { choices: [{ message: { content: '' } }] });
        }
        return makeJsonResponse(200, '{corrupted');
      });

      const result = await generateAIResponse('Explain REST APIs', [], [], 'groq', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });
  });

  // =========================================================================
  // 4. OPENROUTER CONTRACTS
  // =========================================================================
  describe('OpenRouter (direct fetchWithTimeout)', () => {
    it('A. Success: sends POST, Bearer auth, model meta-llama/llama-3.3-70b-instruct:free, and AbortSignal', async () => {
      installFetchMock((call) => {
        assert.equal(call.url, 'https://openrouter.ai/api/v1/chat/completions');
        assert.equal(call.method, 'POST');
        assert.equal(call.headers['authorization'], `Bearer ${TEST_KEYS.OPENROUTER_API_KEY}`);
        assert.equal(call.headers['content-type'], 'application/json');
        assert.equal(call.hasSignal, true, 'OpenRouter must pass AbortSignal via fetchWithTimeout');
        assert.equal(call.body?.model, 'meta-llama/llama-3.3-70b-instruct:free');
        assert.ok(Array.isArray(call.body?.messages));

        return makeJsonResponse(200, {
          choices: [{ message: { role: 'assistant', content: 'OpenRouter mocked response.' } }]
        });
      });

      const result = await generateAIResponse('Explain Docker layers', [], [], 'copilot', null, 'en');
      assert.equal(result.response, 'OpenRouter mocked response.');
      assert.equal(recordedFetchCalls.length, 1);
      assertNoKeyLeaked(result.response);
    });

    it('B. HTTP 429 (Rate limit): handles safely without crashing', async () => {
      installFetchMock((call) => {
        if (call.url.includes('openrouter.ai')) {
          return makeJsonResponse(429, { error: { code: 429, message: 'Rate limit exceeded' } }, { 'retry-after': '1' });
        }
        return makeJsonResponse(401, { error: { message: 'Fallback blocked in test' } });
      });

      const result = await generateAIResponse('Explain Kubernetes pods', [], [], 'copilot', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assert.ok(recordedFetchCalls.some((c) => c.url.includes('openrouter.ai')));
      assertNoKeyLeaked(result.response);
    });

    it('C. HTTP 401 (Authentication failure): fails safely and never leaks API key', async () => {
      installFetchMock((call) => {
        if (call.url.includes('openrouter.ai')) {
          return makeJsonResponse(401, { error: { message: `Invalid key ${TEST_KEYS.OPENROUTER_API_KEY}` } });
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain CI/CD', [], [], 'copilot', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('D. Timeout / Abort: handles AbortError from fetchWithTimeout safely', async () => {
      installFetchMock((call) => {
        if (call.url.includes('openrouter.ai')) {
          assert.equal(call.hasSignal, true);
          throw makeAbortError('OpenRouter timed out');
        }
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } });
      });

      const result = await generateAIResponse('Explain microservices', [], [], 'copilot', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });

    it('E. Malformed response: handles non-JSON HTML and missing message content safely', async () => {
      installFetchMock((call) => {
        if (call.url.includes('openrouter.ai')) {
          return makeJsonResponse(200, '<html>502 Bad Gateway</html>', { 'content-type': 'text/html' });
        }
        return makeJsonResponse(200, { choices: [] });
      });

      const result = await generateAIResponse('Explain load balancers', [], [], 'copilot', null, 'en');
      assert.match(result.response, /AI Service Notice/i);
      assertNoKeyLeaked(result.response);
    });
  });

  // =========================================================================
  // 5. IMAGE GENERATION CONTRACTS (OPENAI DALL-E 3 + POLLINATIONS FALLBACK)
  // =========================================================================
  describe('Image Generation (OpenAI DALL-E 3 + Pollinations fallback)', () => {
    it('A. DALL-E 3 Success: sends POST, Bearer auth, dall-e-3 payload, and formats markdown image', async () => {
      const calls = installHttpsMock((call) => {
        assert.equal(call.url, 'https://api.openai.com/v1/images/generations');
        assert.equal(call.method, 'POST');
        assert.equal(call.headers['authorization'], `Bearer ${TEST_KEYS.OPENAI_API_KEY}`);
        assert.equal(call.headers['content-type'], 'application/json');
        assert.deepEqual(call.body, {
          model: 'dall-e-3',
          prompt: 'a red fox in snow',
          n: 1,
          size: '1024x1024',
          quality: 'standard'
        });

        return {
          status: 200,
          body: {
            data: [{ url: 'https://images.example.test/red-fox.png', revised_prompt: 'A vivid red fox in snow' }]
          }
        };
      });

      const markdown = await generateAIImage('generate an image of a red fox in snow');
      assert.equal(calls.length, 1);
      assert.ok(markdown.includes('OpenAI DALL-E 3'));
      assert.ok(markdown.includes('https://images.example.test/red-fox.png'));
      assert.ok(markdown.includes('A vivid red fox in snow'));
      assertNoKeyLeaked(markdown);
    });

    it('B/C/D/E. DALL-E 3 429, 401, timeout/error, and malformed responses fall back cleanly to Pollinations URL', async () => {
      const failureOutcomes = [
        { label: '429 rate limit', outcome: { status: 429, body: { error: { message: 'Rate limited' } } } },
        { label: '401 auth failure', outcome: { status: 401, body: { error: { message: `Bad key ${TEST_KEYS.OPENAI_API_KEY}` } } } },
        { label: 'network/timeout error', outcome: makeAbortError('DALL-E request timed out') },
        { label: 'malformed JSON', outcome: { status: 200, body: '{not-valid-json' } },
        { label: 'missing data[0].url', outcome: { status: 200, body: { data: [{}] } } }
      ];

      for (const scenario of failureOutcomes) {
        installHttpsMock(() => scenario.outcome);
        const markdown = await generateAIImage('generate an image of a mountain lake');
        assert.ok(markdown.includes('Pollinations AI'), `Expected Pollinations fallback on ${scenario.label}`);
        assert.ok(
          markdown.includes('https://image.pollinations.ai/prompt/a%20mountain%20lake'),
          `Expected encoded Pollinations URL on ${scenario.label}`
        );
        assertNoKeyLeaked(markdown);
      }
    });
  });
});
