import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestAppServer } from './helpers/testServer.js';
import { UserRepo, PasswordResetTokenRepo } from '../server/repositories/index.js';
import Memory from '../server/models/Memory.js';
import Conversation from '../server/models/Conversation.js';
import { getSentEmails, clearSentEmails } from '../server/utils/mailer.js';
import { disconnectDB } from '../server/db/mongo.js';
import { resetAllRateLimiters } from '../server/middleware/rateLimit.js';

describe('Phase 1B Security & Authorization Tests', () => {
  let srv;
  let userAToken;
  let userAId;
  let userBToken;
  let adminToken;

  before(async () => {
    resetAllRateLimiters();
    srv = await createTestAppServer();

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'sec_user_a', email: 'seca@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userAToken = resA.data.token;
    userAId = resA.data.user.id;
    assert.equal(resA.data.user.role, 'user');

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'sec_user_b', email: 'secb@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userBToken = resB.data.token;

    const resAdmin = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'sec_admin', email: 'admin@example.com', password: 'AdminPassword123!' }
    });
    assert.equal(resAdmin.status, 201);
    assert.equal(resAdmin.data.user.role, 'admin');
    adminToken = resAdmin.data.token;
  });

  beforeEach(() => {
    resetAllRateLimiters();
    clearSentEmails();
  });

  after(async () => {
    await srv.close();
    await disconnectDB();
  });

  it('1B.1: forgot-password never leaks resetToken/email/username and stores only a hash', async () => {
    const existing = await srv.request('POST', '/api/auth/forgot-password', {
      body: { emailOrUsername: 'seca@example.com' }
    });
    assert.equal(existing.status, 200);
    assert.equal(existing.data.resetToken, undefined);
    assert.equal(existing.data.email, undefined);
    assert.equal(existing.data.username, undefined);

    const unknown = await srv.request('POST', '/api/auth/forgot-password', {
      body: { emailOrUsername: 'doesnotexist@example.com' }
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.data.message, existing.data.message);

    const emails = getSentEmails();
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, 'seca@example.com');
    assert.match(emails[0].code, /^\d{6}$/);

    const storedUser = await UserRepo.findByEmail('seca@example.com');
    assert.equal(storedUser.resetToken, undefined);
    const activeToken = await PasswordResetTokenRepo.findActiveByUserId(storedUser._id);
    assert.ok(activeToken && typeof activeToken.tokenHash === 'string' && activeToken.tokenHash.length === 64);
    assert.notEqual(activeToken.tokenHash, emails[0].code);
  });

  it('1B.1: reset-password enforces single-use and revokes prior sessions', async () => {
    const loginBefore = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'secb@example.com', password: 'Password123!' }
    });
    const oldToken = loginBefore.data.token;

    await srv.request('POST', '/api/auth/forgot-password', {
      body: { emailOrUsername: 'secb@example.com' }
    });
    const code = getSentEmails()[0].code;

    const resetRes = await srv.request('POST', '/api/auth/reset-password', {
      body: { emailOrUsername: 'secb@example.com', resetToken: code, newPassword: 'NewPassword456!' }
    });
    assert.equal(resetRes.status, 200);

    // Replaying the same code must fail (single use)
    const replayRes = await srv.request('POST', '/api/auth/reset-password', {
      body: { emailOrUsername: 'secb@example.com', resetToken: code, newPassword: 'AnotherPassword789!' }
    });
    assert.equal(replayRes.status, 400);

    // Previous token must be revoked by tokenVersion bump
    const meWithOld = await srv.request('GET', '/api/auth/me', { token: oldToken });
    assert.equal(meWithOld.status, 401);

    // Re-login with new password works
    const loginAfter = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'secb@example.com', password: 'NewPassword456!' }
    });
    assert.equal(loginAfter.status, 200);
    userBToken = loginAfter.data.token;
  });

  it('1B.1: reset-password locks out after max failed attempts', async () => {
    await srv.request('POST', '/api/auth/forgot-password', {
      body: { emailOrUsername: 'seca@example.com' }
    });
    const realCode = getSentEmails()[0].code;
    const wrongCode = realCode === '000000' ? '111111' : '000000';

    // Reset rate limiter before testing attempt counter directly
    resetAllRateLimiters();
    for (let i = 0; i < 4; i++) {
      resetAllRateLimiters();
      const attempt = await srv.request('POST', '/api/auth/reset-password', {
        body: { emailOrUsername: 'seca@example.com', resetToken: wrongCode, newPassword: 'NewPassword456!' }
      });
      assert.equal(attempt.status, 400);
    }

    resetAllRateLimiters();
    const fifth = await srv.request('POST', '/api/auth/reset-password', {
      body: { emailOrUsername: 'seca@example.com', resetToken: wrongCode, newPassword: 'NewPassword456!' }
    });
    assert.equal(fifth.status, 429);

    // Even the real code is now cleared/invalidated
    resetAllRateLimiters();
    const afterLockout = await srv.request('POST', '/api/auth/reset-password', {
      body: { emailOrUsername: 'seca@example.com', resetToken: realCode, newPassword: 'NewPassword456!' }
    });
    assert.equal(afterLockout.status, 400);
  });

  it('1B.2 & 1B.3: blocks unauthenticated access to memory, search, translate, image, and code-assistant', async () => {
    const endpoints = [
      ['GET', `/api/chat/memory?userId=${userAId}`],
      ['POST', '/api/chat/memory', { key: 'k', value: 'v', userId: userAId }],
      ['DELETE', `/api/chat/memory?userId=${userAId}`],
      ['GET', `/api/chat/search?q=test&userId=${userAId}`],
      ['POST', '/api/chat/translate', { text: 'hello', targetLanguage: 'es' }],
      ['POST', '/api/chat/generate-image', { prompt: 'a cat' }],
      ['POST', '/api/chat/code-assistant', { code: 'const x = 1;' }]
    ];

    for (const [method, url, body] of endpoints) {
      const res = await srv.request(method, url, { body });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${url}, got ${res.status}`);
    }
  });

  it('1B.2: ignores client-supplied userId and enforces strict cross-user isolation on memory and search', async () => {
    const addA = await srv.request('POST', '/api/chat/memory', {
      token: userAToken,
      body: { key: 'secret_note', value: 'only_for_user_a', category: 'fact' }
    });
    assert.equal(addA.status, 201);

    // User B tries to read User A's memories by passing userId in query
    const readB = await srv.request('GET', `/api/chat/memory?userId=${userAId}`, {
      token: userBToken
    });
    assert.equal(readB.status, 200);
    assert.equal(readB.data.memories.some((m) => m.value === 'only_for_user_a'), false);

    // User B tries to search User A's data via query userId
    const searchB = await srv.request('GET', `/api/chat/search?q=only_for_user_a&userId=${userAId}`, {
      token: userBToken
    });
    assert.equal(searchB.status, 200);
    assert.equal(searchB.data.results.memories.length, 0);
  });

  it('1B.4: restricts analytics endpoints to authenticated admins only', async () => {
    const unauth = await srv.request('GET', '/api/analytics/overview');
    assert.equal(unauth.status, 401);

    const regularUser = await srv.request('GET', '/api/analytics/overview', { token: userAToken });
    assert.equal(regularUser.status, 403);

    const regularExport = await srv.request('GET', '/api/analytics/export', { token: userAToken });
    assert.equal(regularExport.status, 403);

    const regularReset = await srv.request('POST', '/api/analytics/reset', { token: userAToken });
    assert.equal(regularReset.status, 403);

    const adminOverview = await srv.request('GET', '/api/analytics/overview', { token: adminToken });
    assert.equal(adminOverview.status, 200);
    assert.equal(adminOverview.data.success, true);

    const adminExport = await srv.request('GET', '/api/analytics/export', { token: adminToken });
    assert.equal(adminExport.status, 200);
  });

  it('1B.5: sets security headers, enforces body size limit, and rate-limits password reset', async () => {
    const res = await srv.request('GET', '/api/auth/me', { token: userAToken });
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.ok(res.headers.get('content-security-policy'));
    assert.equal(res.headers.get('x-powered-by'), null);

    // Payload > 1MB on standard JSON route should be rejected with 413
    const hugeBody = JSON.stringify({ loginIdentifier: 'a'.repeat(1_200_000), password: 'Password123!' });
    const tooLarge = await srv.request('POST', '/api/auth/login', { rawBody: hugeBody });
    assert.equal(tooLarge.status, 413);

    // Rate limit on forgot-password (5 per window -> 6th returns 429)
    for (let i = 0; i < 5; i++) {
      const ok = await srv.request('POST', '/api/auth/forgot-password', {
        body: { emailOrUsername: 'nobody@example.com' }
      });
      assert.equal(ok.status, 200);
    }
    const limited = await srv.request('POST', '/api/auth/forgot-password', {
      body: { emailOrUsername: 'nobody@example.com' }
    });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
  });

  it('1B.6: rejects NoSQL operator objects, returns generic login errors, and handles malformed JSON', async () => {
    const injection = await srv.request('POST', '/api/chat/memory', {
      token: userAToken,
      body: { key: { $ne: null }, value: 'injected' }
    });
    assert.equal(injection.status, 400);

    const wrongUser = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'ghost@example.com', password: 'Password123!' }
    });
    const wrongPass = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'seca@example.com', password: 'WrongPassword!' }
    });
    assert.equal(wrongUser.status, 401);
    assert.equal(wrongPass.status, 401);
    assert.equal(wrongUser.data.error, wrongPass.data.error);

    const malformed = await srv.request('POST', '/api/auth/login', { rawBody: '{invalid-json' });
    assert.equal(malformed.status, 400);
  });

  it('1B.7 & 1B.8: enforces password length >= 8, revokes token on logout, and invalidates token on account deletion', async () => {
    const weakPwd = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'weak_user', email: 'weak@example.com', password: '123456' }
    });
    assert.equal(weakPwd.status, 400);
    assert.match(weakPwd.data.error, /at least 8 characters/i);

    const tempSignup = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'temp_revoke', email: 'temprevoke@example.com', password: 'Password123!' }
    });
    assert.equal(tempSignup.status, 201);
    const token1 = tempSignup.data.token;

    // Logout revokes token1
    const logoutRes = await srv.request('POST', '/api/auth/logout', { token: token1 });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await srv.request('GET', '/api/auth/me', { token: token1 });
    assert.equal(afterLogout.status, 401);

    // Re-login then delete account -> token immediately invalid
    const reLogin = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'temprevoke@example.com', password: 'Password123!' }
    });
    const token2 = reLogin.data.token;

    const delRes = await srv.request('DELETE', '/api/auth/delete-account', {
      token: token2,
      body: { password: 'Password123!' }
    });
    assert.equal(delRes.status, 200);

    const afterDel = await srv.request('GET', '/api/auth/me', { token: token2 });
    assert.equal(afterDel.status, 401);
  });

  it('1B.3 & 1E: guest /api/chat/generate enforces 10-request rate limit and persists zero user-specific data', async () => {
    resetAllRateLimiters();
    const memoriesBefore = await Memory.countDocuments();
    const conversationsBefore = await Conversation.countDocuments();

    // Send 10 guest requests using the deterministic local calculator tool (no live AI provider call)
    for (let i = 0; i < 10; i++) {
      const res = await srv.request('POST', '/api/chat/generate', {
        body: { prompt: `calculate ${i + 1} + 1` }
      });
      assert.equal(res.status, 200, `Guest request #${i + 1} should succeed, got ${res.status}`);
      assert.deepEqual(res.data.newMemories, []);
      assert.equal(res.data.totalMemoriesCount, 0);
    }

    // 11th guest request must be rate-limited with 429 + Retry-After
    const limited = await srv.request('POST', '/api/chat/generate', {
      body: { prompt: 'calculate 11 + 1' }
    });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
    assert.match(limited.data.error, /guest request limit/i);

    // Confirm zero memories and zero conversations were persisted for guest requests
    assert.equal(await Memory.countDocuments(), memoriesBefore);
    assert.equal(await Conversation.countDocuments(), conversationsBefore);
  });
});
