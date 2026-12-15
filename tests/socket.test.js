import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { io as createClient } from 'socket.io-client';
import { createTestAppServer } from './helpers/testServer.js';
import { config } from '../server/config/index.js';
import { disconnectDB } from '../server/db/mongo.js';
import { getUserRoom } from '../server/socket/index.js';
import { resetAllRateLimiters } from '../server/middleware/rateLimit.js';

function connectSocket(baseUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const client = createClient(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      ...options
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error('Socket connect timeout'));
    }, 4000);

    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      client.disconnect();
      reject(err);
    });
  });
}

function waitForEvent(socket, eventName, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(eventName, handler);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Phase 1C Socket.IO Hardening & Isolation Tests', () => {
  let srv;
  let userA;
  let userB;

  before(async () => {
    resetAllRateLimiters();
    srv = await createTestAppServer({ withSocket: true });

    const resA = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'sock_user_a', email: 'socka@example.com', password: 'Password123!' }
    });
    assert.equal(resA.status, 201);
    userA = { id: resA.data.user.id, username: resA.data.user.username, token: resA.data.token };

    const resB = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'sock_user_b', email: 'sockb@example.com', password: 'Password123!' }
    });
    assert.equal(resB.status, 201);
    userB = { id: resB.data.user.id, username: resB.data.user.username, token: resB.data.token };
  });

  after(async () => {
    await srv.close();
    await disconnectDB();
  });

  // --- Authentication Tests ---

  it('allows guest connection without a token, with no userId and no user room', async () => {
    const guest = await connectSocket(srv.baseUrl);
    try {
      const serverSock = srv.io.sockets.sockets.get(guest.id);
      assert.equal(serverSock.data.auth.isGuest, true);
      assert.equal(serverSock.data.auth.userId, null);
      assert.equal(serverSock.data.auth.room, null);
      const userRooms = Array.from(serverSock.rooms).filter((r) => r.startsWith('user:'));
      assert.equal(userRooms.length, 0);
    } finally {
      guest.disconnect();
    }
  });

  it('rejects malformed, forged, and expired JWT tokens during handshake', async () => {
    await assert.rejects(
      () => connectSocket(srv.baseUrl, { auth: { token: 'not.a.valid.jwt' } }),
      /Authentication failed/i
    );

    const forgedToken = jwt.sign(
      { id: userA.id, username: userA.username, tokenVersion: 0 },
      'wrong-secret-key-not-server-secret',
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    await assert.rejects(
      () => connectSocket(srv.baseUrl, { auth: { token: forgedToken } }),
      /Authentication failed/i
    );

    const expiredToken = jwt.sign(
      { id: userA.id, username: userA.username, tokenVersion: 0 },
      config.jwtSecret,
      { algorithm: 'HS256', expiresIn: -10 }
    );
    await assert.rejects(
      () => connectSocket(srv.baseUrl, { auth: { token: expiredToken } }),
      /Authentication failed/i
    );
  });

  it('authenticates valid token and joins exclusively user:<verified-id>', async () => {
    const sockA = await connectSocket(srv.baseUrl, { auth: { token: userA.token } });
    const sockB = await connectSocket(srv.baseUrl, { auth: { token: userB.token } });
    try {
      const srvA = srv.io.sockets.sockets.get(sockA.id);
      const srvB = srv.io.sockets.sockets.get(sockB.id);

      assert.equal(srvA.data.auth.userId, userA.id);
      assert.equal(srvA.rooms.has(getUserRoom(userA.id)), true);
      assert.equal(srvA.rooms.has(getUserRoom(userB.id)), false);

      assert.equal(srvB.data.auth.userId, userB.id);
      assert.equal(srvB.rooms.has(getUserRoom(userB.id)), true);
      assert.equal(srvB.rooms.has(getUserRoom(userA.id)), false);
    } finally {
      sockA.disconnect();
      sockB.disconnect();
    }
  });

  it('rejects client-supplied userId/user spoofing in user:authenticate', async () => {
    const guest = await connectSocket(srv.baseUrl);
    try {
      const ackPromise = new Promise((resolve) => {
        guest.emit(
          'user:authenticate',
          { user: { id: userA.id, username: userA.username }, userId: userA.id },
          resolve
        );
      });
      const ack = await ackPromise;
      assert.equal(ack.ok, false);

      const serverSock = srv.io.sockets.sockets.get(guest.id);
      assert.equal(serverSock.data.auth.isGuest, true);
      assert.equal(serverSock.data.auth.userId, null);
      assert.equal(serverSock.rooms.has(getUserRoom(userA.id)), false);
    } finally {
      guest.disconnect();
    }
  });

  // --- Cross-User Isolation Tests ---

  it('isolates AI responses and bot_typing events strictly to the requesting user room', async () => {
    const sockA = await connectSocket(srv.baseUrl, { auth: { token: userA.token } });
    const sockB = await connectSocket(srv.baseUrl, { auth: { token: userB.token } });
    const guest = await connectSocket(srv.baseUrl);

    const receivedA = [];
    const receivedB = [];
    const receivedGuest = [];

    sockA.on('instant_message_received', (p) => receivedA.push({ ev: 'msg', p }));
    sockA.on('bot_typing_start', (p) => receivedA.push({ ev: 'typing_start', p }));
    sockA.on('bot_typing_stop', () => receivedA.push({ ev: 'typing_stop' }));

    sockB.on('instant_message_received', (p) => receivedB.push({ ev: 'msg', p }));
    sockB.on('bot_typing_start', (p) => receivedB.push({ ev: 'typing_start', p }));
    sockB.on('bot_typing_stop', () => receivedB.push({ ev: 'typing_stop' }));

    guest.on('instant_message_received', (p) => receivedGuest.push({ ev: 'msg', p }));
    guest.on('bot_typing_start', (p) => receivedGuest.push({ ev: 'typing_start', p }));
    guest.on('bot_typing_stop', () => receivedGuest.push({ ev: 'typing_stop' }));

    const { providerRegistry } = await import('../server/ai/providerRegistry.js');
    const openaiAdapter = providerRegistry.get('openai');
    const origGen = openaiAdapter.generate;
    const origCfg = openaiAdapter.isConfigured;
    openaiAdapter.isConfigured = () => true;
    openaiAdapter.generate = async ({ messages }) => {
      const prompt = messages[messages.length - 1]?.content || '';
      const reply = prompt.includes('5 + 5') ? 'The answer is 10.' : 'The answer is 4.';
      return {
        text: reply,
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 }
      };
    };

    try {
      // Uses mocked OpenAI adapter so zero external/paid AI calls occur
      const genA = await srv.request('POST', '/api/chat/generate', {
        token: userA.token,
        body: { prompt: 'calculate 2 + 2', model: 'gpt-4o-mini', provider: 'openai' }
      });
      assert.equal(genA.status, 200);
      await delay(100);

      assert.ok(receivedA.some((e) => e.ev === 'typing_start'));
      assert.ok(receivedA.some((e) => e.ev === 'typing_stop'));
      assert.ok(receivedA.some((e) => e.ev === 'msg' && /4/.test(e.p.response)));
      assert.equal(receivedB.length, 0, 'User B must NOT receive User A events');
      assert.equal(receivedGuest.length, 0, 'Guest must NOT receive User A events');

      // Now User B generates: only User B receives events
      receivedA.length = 0;
      const genB = await srv.request('POST', '/api/chat/generate', {
        token: userB.token,
        body: { prompt: 'calculate 5 + 5', model: 'gpt-4o-mini', provider: 'openai' }
      });
      assert.equal(genB.status, 200);
      await delay(100);

      assert.ok(receivedB.some((e) => e.ev === 'msg' && /10/.test(e.p.response)));
      assert.equal(receivedA.length, 0, 'User A must NOT receive User B events');
      assert.equal(receivedGuest.length, 0, 'Guest must NOT receive User B events');
    } finally {
      openaiAdapter.generate = origGen;
      openaiAdapter.isConfigured = origCfg;
      sockA.disconnect();
      sockB.disconnect();
      guest.disconnect();
    }
  });

  it('isolates user typing indicators to the user own room and sanitizes presence payloads', async () => {
    const sockA1 = await connectSocket(srv.baseUrl, { auth: { token: userA.token } });
    const sockA2 = await connectSocket(srv.baseUrl, { auth: { token: userA.token } });
    const sockB = await connectSocket(srv.baseUrl, { auth: { token: userB.token } });
    const guest = await connectSocket(srv.baseUrl);

    const typingA2 = [];
    const typingB = [];
    const typingGuest = [];

    sockA2.on('user_typing_start', (p) => typingA2.push(p));
    sockB.on('user_typing_start', (p) => typingB.push(p));
    guest.on('user_typing_start', (p) => typingGuest.push(p));

    try {
      sockA1.emit('typing:start', { conversationId: 'conv-123' });
      await delay(100);

      assert.equal(typingA2.length, 1);
      assert.equal(typingA2[0].username, userA.username);
      assert.equal(typingA2[0].userId, undefined, 'Typing payload must not expose userId');
      assert.equal(typingB.length, 0, 'User B must NOT see User A typing');
      assert.equal(typingGuest.length, 0, 'Guest must NOT see User A typing');

      // Presence check: guest receives count only (empty users array), member receives no userId/email
      const guestPresencePromise = waitForEvent(guest, 'online_users_update');
      guest.emit('users:get_online');
      const guestPresence = await guestPresencePromise;
      assert.ok(guestPresence.count >= 4);
      assert.deepEqual(guestPresence.users, []);

      const memberPresencePromise = waitForEvent(sockA1, 'online_users_update');
      sockA1.emit('users:get_online');
      const memberPresence = await memberPresencePromise;
      assert.ok(memberPresence.users.length >= 4);
      for (const u of memberPresence.users) {
        assert.equal(u.userId, undefined, 'Presence must not expose userId');
        assert.equal(u.email, undefined, 'Presence must not expose email');
        if (u.isGuest) {
          assert.equal(u.username, 'Guest', 'Guest presence must not expose internal IDs');
        }
      }
    } finally {
      sockA1.disconnect();
      sockA2.disconnect();
      sockB.disconnect();
      guest.disconnect();
    }
  });

  // --- Optional Hardening 1C.3 Tests ---

  it('1C.3: rejects invalid event payloads, removes unused message:send_instant, enforces origin allow-list, and throttles spam', async () => {
    // 1. Disallowed Origin rejected by Socket.IO CORS allow-list
    await assert.rejects(
      () =>
        connectSocket(srv.baseUrl, {
          extraHeaders: { origin: 'https://evil.example.com' }
        }),
      /xhr poll error|websocket error|Origin not allowed/i
    );

    // 2. Allowed Origin accepted
    const allowedSock = await connectSocket(srv.baseUrl, {
      auth: { token: userA.token },
      extraHeaders: { origin: 'http://localhost:5173' }
    });
    const otherSock = await connectSocket(srv.baseUrl, { auth: { token: userB.token } });

    try {
      // 3. Invalid payload rejected with socket:error
      const errPromise = waitForEvent(allowedSock, 'socket:error');
      allowedSock.emit('typing:start', { conversationId: 'x'.repeat(200) });
      const errPayload = await errPromise;
      assert.equal(errPayload.event, 'typing:start');

      // 4. Unused message:send_instant does NOT broadcast to other clients
      let leaked = false;
      otherSock.on('instant_message_received', () => {
        leaked = true;
      });
      allowedSock.emit('message:send_instant', { text: 'spoofed broadcast' });
      await delay(100);
      assert.equal(leaked, false, 'Removed message:send_instant must not broadcast');
    } finally {
      allowedSock.disconnect();
      otherSock.disconnect();
    }

    // 5. Event throttling (dedicated server with tight limit: 3 events per 10s)
    const throttledSrv = await createTestAppServer({
      withSocket: true,
      socketOptions: { eventLimit: 3, eventWindowMs: 10_000 }
    });
    const spamSock = await connectSocket(throttledSrv.baseUrl, { auth: { token: userA.token } });
    try {
      const rateErrPromise = waitForEvent(spamSock, 'socket:error');
      for (let i = 0; i < 5; i++) {
        spamSock.emit('typing:start', { conversationId: 'c1' });
      }
      const rateErr = await rateErrPromise;
      assert.match(rateErr.error, /rate limit/i);
    } finally {
      spamSock.disconnect();
      await throttledSrv.close();
    }
  });
});
