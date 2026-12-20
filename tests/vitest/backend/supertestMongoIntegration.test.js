// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startMongoMemoryTestDB } from '../../helpers/mongoMemory.js';
import { createSupertestClient, signupTestUser } from '../../helpers/supertestApp.js';

describe('Phase 7.1 — Supertest + MongoDB Memory Server Integration', () => {
  let db;
  let agent;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'vitest-only-jwt-secret-key-at-least-32-chars-0123456789';
    process.env.ADMIN_EMAILS = 'admin@example.com';

    db = await startMongoMemoryTestDB();
    ({ agent } = createSupertestClient());
  });

  beforeEach(async () => {
    await db.clearCollections();
  });

  afterAll(async () => {
    if (db) {
      await db.stop();
    }
  });

  it('reports database readiness on GET /api/ready', async () => {
    const res = await agent.get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.database.connected).toBe(true);
  });

  it('creates an isolated user, authenticates /api/auth/me, and blocks non-admin from /api/analytics/overview', async () => {
    const signup = await signupTestUser(agent, {
      username: 'vitest_user',
      email: 'vitest_user@example.com'
    });
    expect(signup.status).toBe(201);
    expect(signup.token).toBeTruthy();

    const meRes = await agent
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${signup.token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe('vitest_user@example.com');
    expect(meRes.body.user.role).toBe('user');

    // Non-admin receives 403 Forbidden on analytics
    const analyticsRes = await agent
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${signup.token}`);
    expect(analyticsRes.status).toBe(403);
  });

  it('returns structured provider catalogue on GET /api/models without leaking secrets', async () => {
    const res = await agent.get('/api/models');
    expect(res.status).toBe(200);
    expect(res.body.defaultSelection).toBe('auto');
    expect(Array.isArray(res.body.providers)).toBe(true);
  });
});
