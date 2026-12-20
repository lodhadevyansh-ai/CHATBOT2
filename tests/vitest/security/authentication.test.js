import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PasswordResetTokenRepo } from '../../../server/repositories/index.js';
import {
  createAlgNoneToken,
  createSecurityTestContext,
  createTestIdentities,
  signEscalatedRoleToken,
  signExpiredToken,
  signMissingClaimsToken,
  signWrongSecretToken
} from './securityHelpers.js';

describe('Security Regression — Authentication Matrix', () => {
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

  it('rejects unauthenticated access to all protected routes with 401', async () => {
    const protectedEndpoints = [
      ['get', '/api/auth/me'],
      ['post', '/api/auth/logout'],
      ['get', '/api/chat/conversations'],
      ['post', '/api/chat/conversations'],
      ['get', '/api/chat/memory'],
      ['post', '/api/chat/memory'],
      ['get', '/api/chat/search?q=test'],
      ['get', '/api/documents'],
      ['get', '/api/documents/quota'],
      ['get', '/api/analytics/overview'],
      ['get', '/api/analytics/export'],
      ['get', '/api/models/diagnostics']
    ];

    for (const [method, path] of protectedEndpoints) {
      const res = await ctx.agent[method](path);
      expect(res.status, `${method.toUpperCase()} ${path} should return 401`).toBe(401);
      expect(res.body.error).toBeTruthy();
    }
  });

  it('rejects malformed, wrong-secret, expired, alg:none, and claim-deficient JWTs', async () => {
    const { userA } = await createTestIdentities(ctx.agent);
    expect(userA.status).toBe(201);

    const invalidCases = [
      { label: 'Basic scheme', header: 'Basic dXNlcjpwYXNz', expectedStatus: 401 },
      { label: 'Empty Bearer', header: 'Bearer ', expectedStatus: 401 },
      { label: 'Garbage token', header: 'Bearer not-a-valid-jwt', expectedStatus: 403 },
      { label: 'Wrong signing secret', header: `Bearer ${signWrongSecretToken(userA.user)}`, expectedStatus: 403 },
      { label: 'Expired token', header: `Bearer ${signExpiredToken(userA.user)}`, expectedStatus: 403 },
      { label: 'Unsigned alg:none token', header: `Bearer ${createAlgNoneToken(userA.user)}`, expectedStatus: 403 },
      { label: 'Missing id claim', header: `Bearer ${signMissingClaimsToken()}`, expectedStatus: 403 }
    ];

    for (const testCase of invalidCases) {
      const res = await ctx.agent
        .get('/api/auth/me')
        .set('Authorization', testCase.header);
      expect(res.status, `${testCase.label} should be rejected`).toBe(testCase.expectedStatus);
      expect(res.body.user).toBeUndefined();
    }
  });

  it('ignores forged role claims inside JWT and resolves role from persisted user record', async () => {
    const { userA } = await createTestIdentities(ctx.agent);
    const forgedAdminToken = signEscalatedRoleToken(userA.user);

    const meRes = await ctx.agent
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${forgedAdminToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.role).toBe('user');

    const adminRes = await ctx.agent
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${forgedAdminToken}`);
    expect(adminRes.status).toBe(403);
  });

  it('rejects invalid login credentials with uniform 401 and never exposes password hashes', async () => {
    await createTestIdentities(ctx.agent);

    const wrongPass = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'usera@example.com',
      password: 'WrongPassword999!'
    });
    expect(wrongPass.status).toBe(401);
    expect(wrongPass.body.error).toBe('Invalid credentials.');
    expect(wrongPass.body.token).toBeUndefined();

    const unknownUser = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'nonexistent_user@example.com',
      password: 'WrongPassword999!'
    });
    expect(unknownUser.status).toBe(401);
    expect(unknownUser.body.error).toBe('Invalid credentials.');

    const validLogin = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'usera@example.com',
      password: 'StrongPasswordA1!'
    });
    expect(validLogin.status).toBe(200);
    expect(validLogin.body.token).toBeTruthy();
    expect(validLogin.body.user.passwordHash).toBeUndefined();
    expect(validLogin.body.user.password).toBeUndefined();
  });

  it('revokes previously issued JWTs upon logout via tokenVersion increment', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const beforeLogout = await ctx.agent
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(beforeLogout.status).toBe(200);

    const logoutRes = await ctx.agent
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(logoutRes.status).toBe(200);

    // Same token must now be rejected everywhere
    const afterLogout = await ctx.agent
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.body.error).toMatch(/revoked/i);

    const convAfterLogout = await ctx.agent
      .get('/api/chat/conversations')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(convAfterLogout.status).toBe(401);

    // Re-logging in issues a fresh token with the incremented tokenVersion
    const relogin = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'usera@example.com',
      password: 'StrongPasswordA1!'
    });
    expect(relogin.status).toBe(200);
    const afterRelogin = await ctx.agent
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${relogin.body.token}`);
    expect(afterRelogin.status).toBe(200);
  });

  it('enforces password reset non-enumeration, expiration, single-use, and code validation', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    // Non-enumerating forgot-password response for both known & unknown users
    const forgotExisting = await ctx.agent.post('/api/auth/forgot-password').send({
      emailOrUsername: 'usera@example.com'
    });
    const forgotUnknown = await ctx.agent.post('/api/auth/forgot-password').send({
      emailOrUsername: 'nobody@example.com'
    });
    expect(forgotExisting.status).toBe(200);
    expect(forgotUnknown.status).toBe(200);
    expect(forgotExisting.body.message).toBe(forgotUnknown.body.message);

    // 1. Expired reset code must be rejected
    const expiredCode = '112233';
    await PasswordResetTokenRepo.deleteAllForUser(userA.user.id);
    await PasswordResetTokenRepo.create({
      userId: userA.user.id,
      tokenHash: crypto.createHash('sha256').update(expiredCode).digest('hex'),
      expiresAt: new Date(Date.now() - 60_000)
    });

    const expiredReset = await ctx.agent.post('/api/auth/reset-password').send({
      emailOrUsername: 'usera@example.com',
      resetToken: expiredCode,
      newPassword: 'BrandNewPassword1!'
    });
    expect(expiredReset.status).toBe(400);

    // 2. Valid reset code works once, then cannot be reused
    const validCode = '654321';
    await PasswordResetTokenRepo.deleteAllForUser(userA.user.id);
    await PasswordResetTokenRepo.create({
      userId: userA.user.id,
      tokenHash: crypto.createHash('sha256').update(validCode).digest('hex'),
      expiresAt: new Date(Date.now() + 15 * 60_000)
    });

    const firstReset = await ctx.agent.post('/api/auth/reset-password').send({
      emailOrUsername: 'usera@example.com',
      resetToken: validCode,
      newPassword: 'BrandNewPassword1!'
    });
    expect(firstReset.status).toBe(200);

    const replayReset = await ctx.agent.post('/api/auth/reset-password').send({
      emailOrUsername: 'usera@example.com',
      resetToken: validCode,
      newPassword: 'AnotherPassword2!'
    });
    expect(replayReset.status).toBe(400);

    // Old password no longer works; new password succeeds
    const oldLogin = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'usera@example.com',
      password: 'StrongPasswordA1!'
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await ctx.agent.post('/api/auth/login').send({
      loginIdentifier: 'usera@example.com',
      password: 'BrandNewPassword1!'
    });
    expect(newLogin.status).toBe(200);
  });
});
