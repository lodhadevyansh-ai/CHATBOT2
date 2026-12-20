import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMetricsRegistry,
  normalizeMetricRoute
} from '../../../server/utils/metrics.js';
import { createMetricsRouter } from '../../../server/routes/metrics.js';
import { createErrorReporter } from '../../../server/utils/errorReporter.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from '../security/securityHelpers.js';

describe('Phase 7.7 — Monitoring, Prometheus Metrics & Scrubbed Error Reporting', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('normalizes dynamic IDs and unknown paths into low-cardinality route labels', () => {
    expect(
      normalizeMetricRoute({ originalUrl: '/api/chat/conversations/507f1f77bcf86cd799439011?token=secret' })
    ).toBe('/api/chat/conversations/:id');

    expect(
      normalizeMetricRoute({ originalUrl: '/api/documents/550e8400-e29b-41d4-a716-446655440000' })
    ).toBe('/api/documents/:uuid');

    expect(normalizeMetricRoute({ originalUrl: '/arbitrary/random/user-path-123' })).toBe('/unmatched');
  });

  it('records HTTP counters, duration histograms, error counters, AI provider metrics, and DB gauge in Prometheus format', async () => {
    const reg = createMetricsRegistry({ getDbConnected: () => true });
    const app = express();
    app.use(reg.createHttpMetricsMiddleware());
    app.get('/api/chat/conversations/:id', (_req, res) => res.json({ ok: true }));
    app.get('/api/chat/fail', (_req, res) => res.status(500).json({ error: 'boom' }));

    await request(app).get('/api/chat/conversations/507f1f77bcf86cd799439011');
    await request(app).get('/api/chat/fail');

    reg.recordAIRequest({
      provider: 'openai',
      success: true,
      stream: true,
      durationMs: 420,
      usage: { promptTokens: 25, completionTokens: 15 }
    });
    reg.recordAIRequest({ provider: 'gemini', success: false, durationMs: 1200, errorCode: 'TIMEOUT' });
    reg.recordAIRetry('gemini');
    reg.recordAIFallback('gemini', 'openai');
    reg.recordDBError();

    const text = reg.renderPrometheusText();
    expect(text).toContain('chatbot_http_requests_total{method="GET",route="/api/chat/conversations/:id",status_class="2xx"} 1');
    expect(text).toContain('chatbot_http_request_errors_total{method="GET",route="/api/chat/fail",status_class="5xx"} 1');
    expect(text).toContain('chatbot_http_request_duration_seconds_count{method="GET",route="/api/chat/conversations/:id"} 1');
    expect(text).toContain('chatbot_ai_requests_total{provider="openai",status="success",stream="true"} 1');
    expect(text).toContain('chatbot_ai_timeouts_total{provider="gemini"} 1');
    expect(text).toContain('chatbot_ai_retries_total{provider="gemini"} 1');
    expect(text).toContain('chatbot_ai_fallbacks_total{from_provider="gemini",to_provider="openai"} 1');
    expect(text).toContain('chatbot_ai_tokens_total{provider="openai",type="prompt"} 25');
    expect(text).toContain('chatbot_db_connected 1');
    expect(text).toContain('chatbot_db_errors_total 1');
    expect(text).toContain('chatbot_process_memory_rss_bytes');
    // Must NEVER leak raw ObjectId into metric labels
    expect(text).not.toContain('507f1f77bcf86cd799439011');
  });

  it('protects /metrics and /api/metrics with admin RBAC and optional METRICS_AUTH_TOKEN', async () => {
    const { userA, admin } = await createTestIdentities(ctx.agent);

    // Unauthenticated -> 401
    expect((await ctx.agent.get('/metrics')).status).toBe(401);
    expect((await ctx.agent.get('/api/metrics')).status).toBe(401);

    // Standard non-admin user -> 403
    expect(
      (await ctx.agent.get('/metrics').set('Authorization', `Bearer ${userA.token}`)).status
    ).toBe(403);

    // Authenticated admin -> 200 Prometheus text
    const adminRes = await ctx.agent
      .get('/metrics')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers['content-type']).toContain('text/plain');
    expect(adminRes.text).toContain('chatbot_process_uptime_seconds');

    // Optional METRICS_AUTH_TOKEN scraper access
    const tokenApp = express();
    tokenApp.use(createMetricsRouter({ getMetricsToken: () => 'scraper-secret-token-12345' }));
    const goodScraper = await request(tokenApp)
      .get('/metrics')
      .set('Authorization', 'Bearer scraper-secret-token-12345');
    expect(goodScraper.status).toBe(200);

    const badScraper = await request(tokenApp)
      .get('/metrics')
      .set('Authorization', 'Bearer wrong-token');
    expect(badScraper.status).toBe(403);
  });

  it('keeps optional error reporting disabled by default and scrubs secrets when enabled', async () => {
    // 1. Disabled when DSN is unset
    const disabled = createErrorReporter({ dsn: '' });
    expect(disabled.enabled).toBe(false);
    const noop = await disabled.captureException(new Error('Should not send'));
    expect(noop.sent).toBe(false);
    expect(noop.reason).toBe('disabled');

    // 2. Enabled with mock HTTP ingest — scrubs secrets and survives transport failures
    const sentPayloads = [];
    const mockFetch = vi.fn(async (_url, init) => {
      sentPayloads.push(init.body);
      return { ok: true, status: 202 };
    });

    const enabled = createErrorReporter({
      dsn: 'https://monitoring.example.com/ingest',
      fetchImpl: mockFetch
    });
    expect(enabled.enabled).toBe(true);

    const dirtyErr = new Error(
      'Crash with sk-live-secret-99999999 and mongodb+srv://admin:dbPass123@host/db and Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.sig12345678'
    );
    const result = await enabled.captureException(dirtyErr, {
      component: 'error-handler',
      requestId: 'req-mon-12345',
      path: '/api/chat/generate?api_key=leakme'
    });
    expect(result.sent).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).not.toContain('sk-live-secret-99999999');
    expect(sentPayloads[0]).not.toContain('dbPass123');
    expect(sentPayloads[0]).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sentPayloads[0]).not.toContain('leakme');
    expect(sentPayloads[0]).toContain('req-mon-12345');

    // 3. Transport failure never throws
    const failingReporter = createErrorReporter({
      dsn: 'https://monitoring.example.com/ingest',
      fetchImpl: async () => {
        throw new Error('Network unreachable');
      }
    });
    const failedRes = await failingReporter.captureException(new Error('Test'));
    expect(failedRes.sent).toBe(false);
    expect(failedRes.reason).toBe('delivery_failed');
  });
});
