import { Writable } from 'stream';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLogger,
  getRequestContext,
  redactSensitiveText,
  resolveLogLevel,
  serializeError
} from '../../../server/utils/logger.js';
import { isValidRequestId, requestIdMiddleware } from '../../../server/middleware/requestId.js';
import { createHttpLogger } from '../../../server/middleware/httpLogger.js';
import { errorHandler } from '../../../server/middleware/errorHandler.js';
import { createProviderRegistry } from '../../../server/ai/providerRegistry.js';
import { createCircuitBreaker, createModelRouter } from '../../../server/ai/modelRouter.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';

function createMemoryLogCapture({ level = 'debug', nodeEnv = 'production' } = {}) {
  const rawLines = [];
  const entries = [];
  const stream = new Writable({
    write(chunk, _enc, callback) {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        rawLines.push(line);
        try {
          entries.push(JSON.parse(line));
        } catch {
          // ignore non-json
        }
      }
      callback();
    }
  });

  const log = createLogger({ level, nodeEnv, destination: stream });
  return { log, entries, rawLines };
}

describe('Phase 7.4 — Structured Logging, Request Tracing & Redaction', () => {
  describe('Logger configuration & log levels', () => {
    it('resolves valid levels, environment defaults, and handles invalid LOG_LEVEL safely', () => {
      expect(resolveLogLevel({ rawLevel: 'warn', nodeEnv: 'production' })).toBe('warn');
      expect(resolveLogLevel({ rawLevel: 'DEBUG', nodeEnv: 'production' })).toBe('debug');
      expect(resolveLogLevel({ rawLevel: 'invalid_level', nodeEnv: 'production' })).toBe('info');
      expect(resolveLogLevel({ rawLevel: '', nodeEnv: 'development' })).toBe('debug');
      expect(resolveLogLevel({ rawLevel: undefined, nodeEnv: 'test' })).toBe('silent');
    });

    it('emits machine-readable JSON logs with standard fields', () => {
      const { log, entries } = createMemoryLogCapture({ level: 'info', nodeEnv: 'production' });
      log.info({ event: 'startup_complete', port: 5000 }, 'Server started');
      log.debug({ event: 'debug_suppressed' }, 'Should not appear at info level');

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        level: 'info',
        service: 'chatbot-api',
        environment: 'production',
        event: 'startup_complete',
        port: 5000,
        msg: 'Server started'
      });
      expect(typeof entries[0].time).toBe('string');
    });
  });

  describe('Sensitive-data redaction & safe error serialization', () => {
    it('redacts passwords, JWTs, API keys, auth headers, DB URIs, prompts, and nested secrets', () => {
      const { log, rawLines } = createMemoryLogCapture({ level: 'info', nodeEnv: 'production' });

      log.info(
        {
          event: 'sensitive_test',
          password: 'SuperSecretPassword123!',
          token: 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.signature123',
          apiKey: 'sk-live-secret-key-99999999',
          prompt: 'My private medical history prompt',
          systemPrompt: 'Secret system instructions',
          documentContent: 'Confidential tax return content',
          nested: {
            passwordHash: '$2a$10$hashvalue',
            authorization: 'Bearer secret-bearer-token',
            mongoUri: 'mongodb+srv://admin:dbSecretPass@cluster.example.net/prod',
            chunkText: 'Private RAG chunk text'
          },
          headers: {
            authorization: 'Bearer header-secret-token',
            cookie: 'session=secret-cookie-val'
          }
        },
        'Testing redaction'
      );

      const serialized = rawLines.join('\n');
      expect(serialized).not.toContain('SuperSecretPassword123!');
      expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(serialized).not.toContain('sk-live-secret-key-99999999');
      expect(serialized).not.toContain('My private medical history prompt');
      expect(serialized).not.toContain('Secret system instructions');
      expect(serialized).not.toContain('Confidential tax return content');
      expect(serialized).not.toContain('$2a$10$hashvalue');
      expect(serialized).not.toContain('secret-bearer-token');
      expect(serialized).not.toContain('dbSecretPass');
      expect(serialized).not.toContain('Private RAG chunk text');
      expect(serialized).not.toContain('header-secret-token');
      expect(serialized).not.toContain('secret-cookie-val');
      expect(serialized).toContain('[REDACTED]');
    });

    it('scrubs inline credentials from arbitrary strings and error objects safely', () => {
      const dirty =
        'Failed connecting mongodb+srv://dbuser:MyDbPass99@cluster0.mongodb.net/app with Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.abc12345678 and sk-proj-1234567890abcdef and AIzaSyD1234567890abcdef1234';
      const cleaned = redactSensitiveText(dirty);

      expect(cleaned).not.toContain('MyDbPass99');
      expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(cleaned).not.toContain('sk-proj-1234567890abcdef');
      expect(cleaned).not.toContain('AIzaSyD1234567890abcdef1234');

      const err = new Error(dirty);
      err.code = 'PROVIDER_ERROR';
      err.status = 502;
      const prodSerialized = serializeError(err, { includeStack: false });
      expect(prodSerialized.stack).toBeUndefined();
      expect(prodSerialized.code).toBe('PROVIDER_ERROR');
      expect(prodSerialized.status).toBe(502);
      expect(prodSerialized.message).not.toContain('MyDbPass99');
    });
  });

  describe('Request ID middleware, AsyncLocalStorage propagation & HTTP logging', () => {
    it('validates incoming X-Request-ID, rejects malformed/forged IDs, and logs safe HTTP metadata', async () => {
      const { log, entries, rawLines } = createMemoryLogCapture({ level: 'info', nodeEnv: 'production' });
      const app = express();
      app.use(requestIdMiddleware);
      app.use(createHttpLogger(log));

      app.get('/api/ok', (_req, res) => {
        res.json({ ctxRequestId: getRequestContext()?.requestId });
      });
      app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok' });
      });
      app.get('/api/boom', (_req, _res, next) => {
        next(new Error('Boom with sk-secret-1234567890'));
      });
      app.use(errorHandler);

      // 1. Missing header -> generates valid UUID
      const res1 = await request(app).get('/api/ok?token=query-secret-value');
      expect(res1.status).toBe(200);
      expect(isValidRequestId(res1.headers['x-request-id'])).toBe(true);
      expect(res1.body.ctxRequestId).toBe(res1.headers['x-request-id']);

      // 2. Valid incoming header -> preserved
      const validId = 'req-trace-abc_123.45';
      const res2 = await request(app).get('/api/ok').set('X-Request-ID', validId);
      expect(res2.headers['x-request-id']).toBe(validId);
      expect(res2.body.ctxRequestId).toBe(validId);

      // 3. Malformed / too short / oversized / control-char headers -> rejected & replaced
      const badShort = await request(app).get('/api/ok').set('X-Request-ID', 'abc');
      expect(badShort.headers['x-request-id']).not.toBe('abc');
      expect(isValidRequestId(badShort.headers['x-request-id'])).toBe(true);

      const badLong = await request(app).get('/api/ok').set('X-Request-ID', 'a'.repeat(200));
      expect(badLong.headers['x-request-id'].length).toBeLessThanOrEqual(128);

      // 4. Health check 200 is not logged at info level (noise reduction)
      const healthRes = await request(app).get('/api/health');
      expect(healthRes.status).toBe(200);
      expect(entries.some((e) => e.path === '/api/health')).toBe(false);

      // 5. Server error preserves requestId in header and does NOT leak secret in response
      const errRes = await request(app).get('/api/boom').set('X-Request-ID', 'req-err-trace-99');
      expect(errRes.status).toBe(500);
      expect(errRes.headers['x-request-id']).toBe('req-err-trace-99');
      expect(errRes.body.error).toBe('Internal server error.');

      // Query string secret must NEVER appear in captured HTTP logs
      const allLogs = rawLines.join('\n');
      expect(allLogs).not.toContain('query-secret-value');
      expect(allLogs).not.toContain('sk-secret-1234567890');
      expect(entries.some((e) => e.event === 'http_request_completed' && e.requestId === validId && typeof e.durationMs === 'number')).toBe(true);
    });

    it('isolates AsyncLocalStorage requestId across concurrent async requests with zero leakage', async () => {
      const { log, entries } = createMemoryLogCapture({ level: 'info', nodeEnv: 'production' });
      const app = express();
      app.use(requestIdMiddleware);

      app.get('/api/async/:tag', async (req, res) => {
        const delayMs = req.params.tag === 'slow' ? 40 : 10;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        log.info({ event: 'async_work_done', tag: req.params.tag }, 'Async step finished');
        res.json({ tag: req.params.tag, requestId: getRequestContext()?.requestId });
      });

      const [slowRes, fastRes] = await Promise.all([
        request(app).get('/api/async/slow').set('X-Request-ID', 'req-concurrent-slow-1'),
        request(app).get('/api/async/fast').set('X-Request-ID', 'req-concurrent-fast-2')
      ]);

      expect(slowRes.body.requestId).toBe('req-concurrent-slow-1');
      expect(fastRes.body.requestId).toBe('req-concurrent-fast-2');

      const slowLog = entries.find((e) => e.event === 'async_work_done' && e.tag === 'slow');
      const fastLog = entries.find((e) => e.event === 'async_work_done' && e.tag === 'fast');
      expect(slowLog.requestId).toBe('req-concurrent-slow-1');
      expect(fastLog.requestId).toBe('req-concurrent-fast-2');
    });
  });

  describe('AI router structured logging (no prompt or API key leakage)', () => {
    let harness;

    beforeEach(() => {
      harness = createMockHttpProviderHarness();
      harness.install();
    });

    afterEach(() => {
      harness.restore();
    });

    it('logs provider failure, retry, and fallback metadata without logging prompts or credentials', async () => {
      const { log, entries, rawLines } = createMemoryLogCapture({ level: 'info', nodeEnv: 'production' });
      const providers = harness.createProviders({
        geminiKey: 'AIzaSyTestSecretKeyForLoggingCheck12345',
        openaiKey: 'sk-test-openai-secret-key-for-logging-9999',
        groqKey: '',
        openrouterKey: ''
      });
      const reg = createProviderRegistry();
      reg.register(providers.gemini);
      reg.register(providers.openai);

      const router = createModelRouter({
        registry: reg,
        circuitBreaker: createCircuitBreaker(),
        maxRetries: 1,
        baseBackoffMs: 1,
        maxBackoffMs: 5,
        sleep: async () => {},
        log
      });

      harness.setDefault('gemini', providerResponses.httpError(429, 'Quota exceeded'));
      harness.enqueue('openai', providerResponses.openaiText('Fallback response OK'));

      const secretPrompt = 'CONFIDENTIAL_USER_PROMPT_DO_NOT_LOG_98765';
      const result = await router.routeAndGenerate({
        requestedModel: 'auto',
        messages: [{ role: 'user', content: secretPrompt }]
      });

      expect(result.provider).toBe('openai');
      expect(result.fallbackFrom).toBe('gemini');

      expect(entries.some((e) => e.event === 'ai_provider_failed' && e.provider === 'gemini')).toBe(true);
      expect(entries.some((e) => e.event === 'ai_provider_retry_scheduled' && e.provider === 'gemini')).toBe(true);
      expect(
        entries.some(
          (e) =>
            e.event === 'ai_provider_fallback_succeeded' &&
            e.provider === 'openai' &&
            e.fallbackFrom === 'gemini'
        )
      ).toBe(true);

      const raw = rawLines.join('\n');
      expect(raw).not.toContain(secretPrompt);
      expect(raw).not.toContain('AIzaSyTestSecretKeyForLoggingCheck12345');
      expect(raw).not.toContain('sk-test-openai-secret-key-for-logging-9999');
    });
  });
});
