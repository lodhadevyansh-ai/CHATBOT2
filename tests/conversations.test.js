import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestAppServer } from './helpers/testServer.js';
import { disconnectDB } from '../server/db/mongo.js';

describe('Conversation Characterization Tests (/api/chat/conversations)', () => {
  let srv;
  let tokenA;
  let tokenB;
  let convId;

  before(async () => {
    srv = await createTestAppServer();

    const userA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'conv_user_a', email: 'conva@example.com', password: 'password123' }
    });
    tokenA = userA.data.token;

    const userB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'conv_user_b', email: 'convb@example.com', password: 'password123' }
    });
    tokenB = userB.data.token;
  });

  after(async () => {
    await srv.close();
    await disconnectDB();
  });

  it('requires authentication for conversation endpoints', async () => {
    const res = await srv.request('GET', '/api/chat/conversations');
    assert.equal(res.status, 401);
  });

  it('creates a conversation for User A', async () => {
    const res = await srv.request('POST', '/api/chat/conversations', {
      token: tokenA,
      body: { title: 'Phase 1A Test Chat' }
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.conversation.title, 'Phase 1A Test Chat');
    assert.ok(typeof res.data.conversation.id === 'string');
    convId = res.data.conversation.id;
  });

  it('retrieves conversations scoped to the authenticated user', async () => {
    const listA = await srv.request('GET', '/api/chat/conversations', { token: tokenA });
    assert.equal(listA.status, 200);
    assert.ok(listA.data.conversations.some((c) => c.id === convId));

    const listB = await srv.request('GET', '/api/chat/conversations', { token: tokenB });
    assert.equal(listB.status, 200);
    assert.equal(listB.data.conversations.length, 0);
  });

  it('retrieves an individual conversation for owner and returns 404 for another user', async () => {
    const ownerRes = await srv.request('GET', `/api/chat/conversations/${convId}`, { token: tokenA });
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.data.conversation.id, convId);

    const otherRes = await srv.request('GET', `/api/chat/conversations/${convId}`, { token: tokenB });
    assert.equal(otherRes.status, 404);
  });

  it('adds a message and renames the conversation while enforcing ownership', async () => {
    const msgRes = await srv.request('POST', `/api/chat/conversations/${convId}/messages`, {
      token: tokenA,
      body: { question: 'Hello?', answer: 'Hi there!' }
    });
    assert.equal(msgRes.status, 201);
    assert.equal(msgRes.data.conversation.messages.length, 1);

    const otherPatch = await srv.request('PATCH', `/api/chat/conversations/${convId}`, {
      token: tokenB,
      body: { title: 'Hijacked Title' }
    });
    assert.equal(otherPatch.status, 404);

    const ownerPatch = await srv.request('PATCH', `/api/chat/conversations/${convId}`, {
      token: tokenA,
      body: { title: 'Renamed Chat' }
    });
    assert.equal(ownerPatch.status, 200);
    assert.equal(ownerPatch.data.conversation.title, 'Renamed Chat');
  });

  it('prevents another user from deleting and allows owner to delete', async () => {
    const otherDel = await srv.request('DELETE', `/api/chat/conversations/${convId}`, { token: tokenB });
    assert.equal(otherDel.status, 404);

    const ownerDel = await srv.request('DELETE', `/api/chat/conversations/${convId}`, { token: tokenA });
    assert.equal(ownerDel.status, 200);

    const afterDel = await srv.request('GET', `/api/chat/conversations/${convId}`, { token: tokenA });
    assert.equal(afterDel.status, 404);
  });
});
