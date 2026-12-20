import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import FormattedMessage from '../../../src/components/chat/FormattedMessage.jsx';
import { isSafeExternalUrl, isTrustedImageUrl } from '../../../src/utils/markdownConfig.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from './securityHelpers.js';

function renderSanitizedMarkdown(markdown) {
  return renderToStaticMarkup(React.createElement(FormattedMessage, { text: markdown }));
}

describe('Security Regression — Injection, XSS & Input Validation', () => {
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

  describe('NoSQL & Operator Injection', () => {
    it('blocks MongoDB operator injection payloads on login and auth routes', async () => {
      await createTestIdentities(ctx.agent);

      const payloads = [
        { loginIdentifier: { $ne: '' }, password: { $ne: '' } },
        { loginIdentifier: { $gt: '' }, password: 'StrongPasswordA1!' },
        { loginIdentifier: 'usera@example.com', password: { $regex: '.*' } },
        { loginIdentifier: 'usera@example.com', password: 'StrongPasswordA1!', $where: '1==1' }
      ];

      for (const payload of payloads) {
        const res = await ctx.agent.post('/api/auth/login').send(payload);
        expect(res.status).toBe(400);
        expect(res.body.token).toBeUndefined();
      }
    });

    it('blocks prototype-pollution keys and nested operator keys in request bodies & queries', async () => {
      const { userA } = await createTestIdentities(ctx.agent);

      // Raw JSON with __proto__ / constructor / $ne
      const protoRes = await ctx.agent
        .post('/api/chat/conversations')
        .set('Authorization', `Bearer ${userA.token}`)
        .set('Content-Type', 'application/json')
        .send('{"title":"Normal","constructor":{"prototype":{"isAdmin":true}}}');
      expect(protoRes.status).toBe(400);

      const nestedOpRes = await ctx.agent
        .post('/api/chat/memory')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ key: 'pref', value: 'dark', extra: { $gt: 0 } });
      expect(nestedOpRes.status).toBe(400);

      // Query string operator key & array-in-string injection
      const queryOpRes = await ctx.agent
        .get('/api/chat/conversations?$ne=foo')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(queryOpRes.status).toBe(400);

      const queryArrayRes = await ctx.agent
        .get('/api/chat/conversations?search=first&search=second')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(queryArrayRes.status).toBe(400);

      // Unexpected array / object in string fields
      const arrayTitleRes = await ctx.agent
        .post('/api/chat/conversations')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: ['not', 'a', 'string'] });
      expect(arrayTitleRes.status).toBe(400);
    });

    it('handles regex metacharacters in search queries safely without crashing or leaking cross-user data', async () => {
      const { userA, userB } = await createTestIdentities(ctx.agent);

      await ctx.agent
        .post('/api/chat/conversations')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'Secret Finance Plan' });

      const regexPayload = encodeURIComponent('.*+?^${}()|[]\\');
      const res = await ctx.agent
        .get(`/api/chat/conversations?search=${regexPayload}`)
        .set('Authorization', `Bearer ${userB.token}`);

      expect(res.status).toBe(200);
      expect(res.body.conversations).toHaveLength(0);
    });
  });

  describe('XSS & HTML Injection Protection', () => {
    it('strips executable HTML, script tags, event handlers, and dangerous URLs in Markdown pipeline', async () => {
      const xssPayloads = [
        '<script>alert(1)</script>',
        '<img src="x" onerror="alert(1)">',
        '<svg onload="alert(1)"><circle cx="5" cy="5" r="5"/></svg>',
        '<iframe src="javascript:alert(1)"></iframe>',
        '[Click me](javascript:alert(1))'
      ];

      for (const payload of xssPayloads) {
        const html = await renderSanitizedMarkdown(payload);
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/onerror\s*=/i);
        expect(html).not.toMatch(/onload\s*=/i);
        expect(html).not.toMatch(/<iframe/i);
        expect(html).not.toMatch(/javascript:/i);
      }

      // Direct URL sanitizer checks
      expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
      expect(isSafeExternalUrl('vbscript:msgbox(1)')).toBe(false);
      expect(isSafeExternalUrl('https://example.com/docs')).toBe(true);
      expect(isTrustedImageUrl('https://evil.example/pixel.png')).toBe(false);
      expect(isTrustedImageUrl('javascript:alert(1)')).toBe(false);
    });

    it('sets defensive security headers and prevents stack traces on malformed JSON', async () => {
      const malformed = await ctx.agent
        .post('/api/auth/login')
        .set('Content-Type', 'application/json')
        .send('{ invalid json');

      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toBe('Invalid JSON request payload.');
      expect(JSON.stringify(malformed.body)).not.toMatch(/SyntaxError|node_modules|at\s+\w+/);
      expect(malformed.headers['x-content-type-options']).toBe('nosniff');
      expect(malformed.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(malformed.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('Boundary, Type, Enum & ObjectId Validation', () => {
    it('rejects oversized strings, invalid enums, negative pagination, and malformed ObjectIds', async () => {
      const { userA, admin } = await createTestIdentities(ctx.agent);

      // Oversized conversation title (> 200 chars)
      const longTitle = await ctx.agent
        .post('/api/chat/conversations')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'A'.repeat(250) });
      expect(longTitle.status).toBe(400);

      // Oversized memory value (> 500 chars)
      const longMemory = await ctx.agent
        .post('/api/chat/memory')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ key: 'bio', value: 'X'.repeat(600) });
      expect(longMemory.status).toBe(400);

      // Invalid memory category enum
      const badCategory = await ctx.agent
        .post('/api/chat/memory')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ key: 'role', value: 'dev', category: 'invalid_enum' });
      expect(badCategory.status).toBe(400);

      // Invalid ObjectId on documents & memory PATCH
      const badDocId = await ctx.agent
        .get('/api/documents/not-a-valid-objectid')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(badDocId.status).toBe(400);

      const badMemId = await ctx.agent
        .patch('/api/chat/memory/not-a-valid-objectid')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ value: 'updated' });
      expect(badMemId.status).toBe(400);

      // Negative / out-of-bounds pagination on documents
      const negPage = await ctx.agent
        .get('/api/documents?page=-1&limit=10')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(negPage.status).toBe(400);

      const hugeLimit = await ctx.agent
        .get('/api/documents?page=1&limit=500')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(hugeLimit.status).toBe(400);

      const badStatus = await ctx.agent
        .get('/api/documents?status=hacked')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(badStatus.status).toBe(400);

      // Invalid enum on admin analytics query
      const badTimeRange = await ctx.agent
        .get('/api/analytics/overview?timeRange=forever')
        .set('Authorization', `Bearer ${admin.token}`);
      expect(badTimeRange.status).toBe(400);

      const badFormat = await ctx.agent
        .get('/api/analytics/export?format=exe')
        .set('Authorization', `Bearer ${admin.token}`);
      expect(badFormat.status).toBe(400);

      // Negative latencyMs on message append
      const conv = await ctx.agent
        .post('/api/chat/conversations')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'Boundary Test' });
      const negLatency = await ctx.agent
        .post(`/api/chat/conversations/${conv.body.conversation.id}/messages`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ question: 'hi', answer: 'hello', latencyMs: -50 });
      expect(negLatency.status).toBe(400);
    });
  });
});
