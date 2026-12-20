import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activeExecutions } from '../../../server/agents/activeExecutions.js';
import { buildExecutionOwnerKey } from '../../../server/agents/executionContext.js';
import {
  connectSocketClient,
  createAlgNoneToken,
  createSecurityTestContext,
  createTestIdentities,
  expectNoSocketEvent,
  signExpiredToken,
  signWrongSecretToken,
  startSocketTestServer,
  waitForSocketEvent
} from './securityHelpers.js';

describe('Security Regression — Socket.IO Authentication & Isolation', () => {
  let ctx;
  let socketServer;
  const openSockets = [];

  function trackSocket(sock) {
    openSockets.push(sock);
    return sock;
  }

  beforeAll(async () => {
    ctx = await createSecurityTestContext();
    socketServer = await startSocketTestServer({ eventWindowMs: 10_000, eventLimit: 8 });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterEach(() => {
    while (openSockets.length > 0) {
      const sock = openSockets.pop();
      try {
        sock.disconnect();
      } catch {
        // ignore already closed socket
      }
    }
  });

  afterAll(async () => {
    if (socketServer) await socketServer.close();
    if (ctx) await ctx.teardown();
  });

  it('rejects invalid, wrong-secret, expired, alg:none, and revoked JWTs during handshake', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const invalidTokens = [
      'not-a-jwt',
      signWrongSecretToken(userA.user),
      signExpiredToken(userA.user),
      createAlgNoneToken(userA.user)
    ];

    for (const token of invalidTokens) {
      await expect(connectSocketClient(socketServer.url, { token })).rejects.toThrow(
        /Authentication failed/i
      );
    }

    // Revoke User A's token via logout and verify handshake rejects it
    const logoutRes = await ctx.agent
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${userA.token}`);
    expect(logoutRes.status).toBe(200);

    await expect(connectSocketClient(socketServer.url, { token: userA.token })).rejects.toThrow(
      /Authentication failed/i
    );
  });

  it('restricts guest sockets from seeing authenticated user identities or spoofing user:authenticate', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const clientA = trackSocket(await connectSocketClient(socketServer.url, { token: userA.token }));
    const guest = trackSocket(await connectSocketClient(socketServer.url));

    // Guest requests online users — must receive count only, empty users array (no identity leak)
    const guestUpdatePromise = waitForSocketEvent(guest, 'online_users_update');
    guest.emit('users:get_online');
    const guestUpdate = await guestUpdatePromise;
    expect(guestUpdate.count).toBeGreaterThanOrEqual(2);
    expect(guestUpdate.users).toEqual([]);

    // Guest tries to spoof user:authenticate using raw userId/username instead of a valid JWT
    const spoofAck = await new Promise((resolve) => {
      guest.emit('user:authenticate', { userId: userA.user.id, username: 'sec_user_a' }, resolve);
    });
    expect(spoofAck.ok).toBe(false);

    // Guest tries to cancel an execution over Socket.IO — must be rejected
    const cancelAck = await new Promise((resolve) => {
      guest.emit('execution:cancel', { executionId: 'exec-123' }, resolve);
    });
    expect(cancelAck.ok).toBe(false);
    expect(cancelAck.error).toMatch(/authentication is required/i);

    expect(clientA.connected).toBe(true);
  });

  it('isolates private per-user rooms so Client B never receives Client A events or cancels Client A work', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    const clientA1 = trackSocket(await connectSocketClient(socketServer.url, { token: userA.token }));
    const clientA2 = trackSocket(await connectSocketClient(socketServer.url, { token: userA.token }));
    const clientB = trackSocket(await connectSocketClient(socketServer.url, { token: userB.token }));

    // 1. Typing event from A1 reaches A2 (same user) but NEVER reaches B
    const a2TypingPromise = waitForSocketEvent(clientA2, 'user_typing_start');
    const bNoTypingPromise = expectNoSocketEvent(clientB, 'user_typing_start', 250);
    clientA1.emit('typing:start', { conversationId: 'conv-private-1' });

    const typingPayload = await a2TypingPromise;
    expect(typingPayload.username).toBe('sec_user_a');
    expect(typingPayload.conversationId).toBe('conv-private-1');
    await expect(bNoTypingPromise).resolves.toBe(true);

    // 2. Private server emission to userA room reaches A1/A2 but NEVER reaches B
    const a1MsgPromise = waitForSocketEvent(clientA1, 'instant_message_received');
    const bNoMsgPromise = expectNoSocketEvent(clientB, 'instant_message_received', 250);

    socketServer.io.to(socketServer.getUserRoom(userA.user.id)).emit('instant_message_received', {
      type: 'ai_response',
      response: 'Confidential reply for User A'
    });

    const msgPayload = await a1MsgPromise;
    expect(msgPayload.response).toBe('Confidential reply for User A');
    await expect(bNoMsgPromise).resolves.toBe(true);

    // 3. Client B cannot cancel User A's active execution
    let aborted = false;
    const execId = 'sec-exec-user-a-only';
    const ownerKeyA = buildExecutionOwnerKey({ userId: userA.user.id, isGuest: false });
    activeExecutions.register({
      executionId: execId,
      ownerKey: ownerKeyA,
      userId: userA.user.id,
      isGuest: false,
      isCancelled: () => aborted,
      cancel: () => {
        aborted = true;
      },
      cleanup: () => {}
    });

    try {
      const cancelByB = await new Promise((resolve) => {
        clientB.emit('execution:cancel', { executionId: execId }, resolve);
      });
      expect(cancelByB.ok).toBe(false);
      expect(cancelByB.status).toBe('forbidden');
      expect(aborted).toBe(false);

      // Owner (Client A) CAN cancel their own execution
      const cancelByA = await new Promise((resolve) => {
        clientA1.emit('execution:cancel', { executionId: execId }, resolve);
      });
      expect(cancelByA.ok).toBe(true);
      expect(cancelByA.status).toBe('cancelled');
      expect(aborted).toBe(true);
    } finally {
      activeExecutions.unregister(execId);
    }
  });

  it('cleans up disconnected sockets and enforces per-socket event throttling', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const clientA = trackSocket(await connectSocketClient(socketServer.url, { token: userA.token }));
    expect(socketServer.connectedUsers.has(clientA.id)).toBe(true);

    // Exceed eventLimit (8) on clientA and verify socket:error rate limit notification
    const rateLimitErrPromise = waitForSocketEvent(clientA, 'socket:error');
    for (let i = 0; i < 10; i++) {
      clientA.emit('users:get_online');
    }
    const errPayload = await rateLimitErrPromise;
    expect(errPayload.error).toMatch(/rate limit exceeded/i);

    // Disconnect removes socket from connectedUsers map cleanly
    const sid = clientA.id;
    clientA.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(socketServer.connectedUsers.has(sid)).toBe(false);
  });
});
