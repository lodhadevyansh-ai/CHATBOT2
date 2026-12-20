import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRateLimiter } from '../../../server/middleware/rateLimit.js';
import {
  createSecurityTestContext,
  createTestIdentities
} from './securityHelpers.js';

describe('Security Regression — Rate Limiting & Abuse Protection', () => {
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

  it('enforces passwordResetLimiter threshold (5), returns 429 + headers, and isolates by IP', async () => {
    const ipA = '203.0.113.10';
    const ipB = '203.0.113.11';

    // Requests 1..5 within threshold are accepted with decrementing remaining count
    for (let i = 1; i <= 5; i++) {
      const res = await ctx.agent
        .post('/api/auth/forgot-password')
        .set('X-Forwarded-For', ipA)
        .send({ emailOrUsername: 'nobody@example.com' });

      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBe('5');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(5 - i));
      expect(Number(res.headers['x-ratelimit-reset'])).toBeGreaterThan(0);
    }

    // Request 6 from IP A is rejected with 429 and Retry-After
    const blocked = await ctx.agent
      .post('/api/auth/forgot-password')
      .set('X-Forwarded-For', ipA)
      .send({ emailOrUsername: 'nobody@example.com' });

    expect(blocked.status).toBe(429);
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked.body.error).toMatch(/too many password reset attempts/i);

    // Different IP (IP B) is NOT affected by IP A's exhaustion
    const ipBRes = await ctx.agent
      .post('/api/auth/forgot-password')
      .set('X-Forwarded-For', ipB)
      .send({ emailOrUsername: 'nobody@example.com' });
    expect(ipBRes.status).toBe(200);
    expect(ipBRes.headers['x-ratelimit-remaining']).toBe('4');

    // Unrelated endpoints remain unaffected for IP A
    const readyRes = await ctx.agent.get('/api/ready').set('X-Forwarded-For', ipA);
    expect(readyRes.status).toBe(200);

    const modelsRes = await ctx.agent.get('/api/models').set('X-Forwarded-For', ipA);
    expect(modelsRes.status).toBe(200);
  });

  it('enforces authLimiter threshold (20) on login attempts without blocking other IPs', async () => {
    const ipAttacker = '198.51.100.42';
    const ipLegit = '198.51.100.43';

    for (let i = 1; i <= 20; i++) {
      const res = await ctx.agent
        .post('/api/auth/login')
        .set('X-Forwarded-For', ipAttacker)
        .send({ loginIdentifier: 'unknown@example.com', password: 'WrongPassword1!' });

      expect(res.status).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBe('20');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(20 - i));
    }

    const blocked = await ctx.agent
      .post('/api/auth/login')
      .set('X-Forwarded-For', ipAttacker)
      .send({ loginIdentifier: 'unknown@example.com', password: 'WrongPassword1!' });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Legit IP can still sign up and log in
    const legitSignup = await ctx.agent
      .post('/api/auth/signup')
      .set('X-Forwarded-For', ipLegit)
      .send({
        username: 'legit_user',
        email: 'legit@example.com',
        password: 'LegitPassword123!'
      });
    expect(legitSignup.status).toBe(201);
  });

  it('enforces guestGenerateLimiter threshold (10) on unauthenticated generation requests', async () => {
    const guestIp = '192.0.2.55';

    // Send 10 empty-prompt requests (rate limiter runs before body validation -> 400 each)
    for (let i = 1; i <= 10; i++) {
      const res = await ctx.agent
        .post('/api/chat/generate')
        .set('X-Forwarded-For', guestIp)
        .send({});
      expect(res.status).toBe(400);
      expect(res.headers['x-ratelimit-limit']).toBe('10');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(10 - i));
    }

    // 11th request from same guest IP is rate-limited with 429
    const blocked = await ctx.agent
      .post('/api/chat/generate')
      .set('X-Forwarded-For', guestIp)
      .send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/guest request limit/i);

    // Authenticated user from the SAME IP uses per-user aiLimiter instead of guestGenerateLimiter
    const { userA } = await createTestIdentities(ctx.agent);
    const authRes = await ctx.agent
      .post('/api/chat/generate')
      .set('X-Forwarded-For', guestIp)
      .set('Authorization', `Bearer ${userA.token}`)
      .send({});
    expect(authRes.status).toBe(400);
    expect(authRes.headers['x-ratelimit-limit']).toBe('60');
  });

  it('isolates per-user rate limit buckets so one user cannot starve another user', async () => {
    const miniApp = express();
    const userScopedLimiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      keyGenerator: (req) => `user:${req.headers['x-test-user'] || 'anon'}`,
      message: 'Per-user limit reached.'
    });

    miniApp.get('/limited', userScopedLimiter, (_req, res) => res.json({ ok: true }));
    miniApp.get('/other', (_req, res) => res.json({ ok: true }));

    const client = request(miniApp);

    // User A consumes its 2 allowed requests
    expect((await client.get('/limited').set('x-test-user', 'user-a')).status).toBe(200);
    expect((await client.get('/limited').set('x-test-user', 'user-a')).status).toBe(200);
    // 3rd request for User A -> 429
    const blockedA = await client.get('/limited').set('x-test-user', 'user-a');
    expect(blockedA.status).toBe(429);
    expect(blockedA.headers['retry-after']).toBeTruthy();

    // User B is unaffected
    const allowedB = await client.get('/limited').set('x-test-user', 'user-b');
    expect(allowedB.status).toBe(200);
    expect(allowedB.headers['x-ratelimit-remaining']).toBe('1');

    // Unrelated endpoint is unaffected for User A
    expect((await client.get('/other').set('x-test-user', 'user-a')).status).toBe(200);

    // Reset restores User A cleanly
    userScopedLimiter.reset();
    expect((await client.get('/limited').set('x-test-user', 'user-a')).status).toBe(200);
  });
});
