import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestAppServer } from './helpers/testServer.js';
import { disconnectDB } from '../server/db/mongo.js';

describe('Authentication Characterization Tests (/api/auth)', () => {
  let srv;

  before(async () => {
    srv = await createTestAppServer();
  });

  after(async () => {
    await srv.close();
    await disconnectDB();
  });

  it('rejects signup when required fields are missing', async () => {
    const res = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'alice' }
    });
    assert.equal(res.status, 400);
    assert.ok(typeof res.data.error === 'string');
  });

  it('creates a new user and returns existing response structure', async () => {
    const res = await srv.request('POST', '/api/auth/signup', {
      body: {
        username: 'alice_test',
        email: 'alice@example.com',
        password: 'password123'
      }
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.message, 'Account created successfully!');
    assert.ok(typeof res.data.token === 'string' && res.data.token.length > 20);
    assert.equal(res.data.user.username, 'alice_test');
    assert.equal(res.data.user.email, 'alice@example.com');
    assert.ok(typeof res.data.user.id === 'string');
    assert.equal(res.data.user.passwordHash, undefined);
  });

  it('rejects duplicate email and duplicate username on signup', async () => {
    const dupEmail = await srv.request('POST', '/api/auth/signup', {
      body: {
        username: 'different_user',
        email: 'ALICE@example.com',
        password: 'password123'
      }
    });
    assert.equal(dupEmail.status, 400);
    assert.match(dupEmail.data.error, /email already exists/i);

    const dupUser = await srv.request('POST', '/api/auth/signup', {
      body: {
        username: 'ALICE_TEST',
        email: 'other@example.com',
        password: 'password123'
      }
    });
    assert.equal(dupUser.status, 400);
    assert.match(dupUser.data.error, /username is already taken/i);
  });

  it('logs in successfully with email or username and validates /me', async () => {
    const byEmail = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'alice@example.com', password: 'password123' }
    });
    assert.equal(byEmail.status, 200);
    assert.equal(byEmail.data.message, 'Logged in successfully!');
    assert.ok(typeof byEmail.data.token === 'string');
    assert.equal(byEmail.data.user.username, 'alice_test');

    const byUsername = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'alice_test', password: 'password123' }
    });
    assert.equal(byUsername.status, 200);
    assert.ok(typeof byUsername.data.token === 'string');

    const me = await srv.request('GET', '/api/auth/me', { token: byEmail.data.token });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, 'alice@example.com');
  });

  it('rejects invalid login credentials and missing login fields', async () => {
    const missing = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'alice@example.com' }
    });
    assert.equal(missing.status, 400);

    const wrongPwd = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'alice@example.com', password: 'wrongpassword' }
    });
    assert.equal(wrongPwd.status, 401);
    assert.ok(typeof wrongPwd.data.error === 'string');

    const unknownUser = await srv.request('POST', '/api/auth/login', {
      body: { loginIdentifier: 'nobody@example.com', password: 'password123' }
    });
    assert.equal(unknownUser.status, 401);
  });

  it('rejects unauthenticated and invalid-token requests to /me', async () => {
    const noToken = await srv.request('GET', '/api/auth/me');
    assert.equal(noToken.status, 401);

    const badToken = await srv.request('GET', '/api/auth/me', { token: 'invalid.jwt.token' });
    assert.equal(badToken.status, 403);
  });
});
