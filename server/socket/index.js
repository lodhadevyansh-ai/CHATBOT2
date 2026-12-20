import { Server } from 'socket.io';
import { config } from '../config/index.js';
import { resolveAuthenticatedUser } from '../middleware/requireAuth.js';
import { activeExecutions } from '../agents/activeExecutions.js';
import { buildExecutionOwnerKey } from '../agents/executionContext.js';
import { createComponentLogger } from '../utils/logger.js';

const socketLog = createComponentLogger('socket');

export function getUserRoom(userId) {
  if (!userId || typeof userId !== 'string') return null;
  return `user:${userId}`;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function validateTypingPayload(data) {
  if (data === undefined || data === null) return { ok: true, conversationId: null };
  if (!isPlainObject(data)) return { ok: false, error: 'Typing payload must be an object.' };
  const { conversationId } = data;
  if (conversationId !== undefined && conversationId !== null) {
    if (typeof conversationId !== 'string' || conversationId.length > 100) {
      return { ok: false, error: 'conversationId must be a string up to 100 characters.' };
    }
  }
  return { ok: true, conversationId: conversationId || null };
}

function validateAuthPayload(data) {
  if (!isPlainObject(data)) {
    return { ok: false, error: 'Authentication payload must be an object.' };
  }
  if (typeof data.token !== 'string' || !data.token.trim() || data.token.length > 4096) {
    return { ok: false, error: 'A valid JWT token is required for authentication.' };
  }
  return { ok: true, token: data.token.trim() };
}

/**
 * Configure hardened Socket.IO server with:
 * - CORS origin allow-list from central config
 * - io.use JWT authentication middleware (reusing Phase 1B resolveAuthenticatedUser, pinned HS256)
 * - Server-derived per-user rooms (`user:<verified-user-id>`)
 * - Scoped events (no global broadcasts of private data/typing)
 * - Event payload validation and per-socket event throttling
 */
export function setupSocketIO(httpServer, options = {}) {
  const eventWindowMs = options.eventWindowMs ?? 10_000;
  const eventLimit = options.eventLimit ?? 30;

  const io = new Server(httpServer, {
    cors: {
      origin(origin, callback) {
        if (!origin || config.corsOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed by CORS'));
      },
      methods: ['GET', 'POST'],
      credentials: true
    }
  });

  // Store connected sockets: socket.id => { socketId, userId, username, isGuest, room, connectedAt }
  const connectedUsers = new Map();

  const buildSanitizedUsersForMember = () =>
    Array.from(connectedUsers.values()).map((u) => ({
      socketId: u.socketId,
      username: u.isGuest ? 'Guest' : u.username,
      isGuest: u.isGuest,
      connectedAt: u.connectedAt
    }));

  const emitPresenceUpdate = () => {
    const count = connectedUsers.size;
    const memberUsers = buildSanitizedUsersForMember();

    for (const [sid, sock] of io.sockets.sockets.entries()) {
      const info = connectedUsers.get(sid);
      if (info && !info.isGuest) {
        sock.emit('online_users_update', { count, users: memberUsers });
      } else {
        // Guests receive aggregate count only (no other users' identities or internal IDs)
        sock.emit('online_users_update', { count, users: [] });
      }
    }
  };

  // Socket.IO handshake authentication middleware (1C.1A)
  io.use(async (socket, next) => {
    const rawToken = socket.handshake.auth?.token;

    if (rawToken !== undefined && rawToken !== null && rawToken !== '') {
      if (typeof rawToken !== 'string') {
        return next(new Error('Authentication failed: invalid token format.'));
      }
      try {
        const result = await resolveAuthenticatedUser(rawToken.trim());
        if (!result.ok) {
          socketLog.warn(
            { event: 'socket_auth_failed', socketId: socket.id, status: result.status },
            'Socket handshake authentication failed'
          );
          return next(new Error(`Authentication failed: ${result.error}`));
        }

        socket.data.auth = {
          isGuest: false,
          userId: result.user.id,
          username: result.user.username,
          role: result.user.role,
          room: getUserRoom(result.user.id)
        };
        return next();
      } catch {
        return next(new Error('Authentication failed: unable to verify session.'));
      }
    }

    // Guest connection: no persistent user identity, no user room
    socket.data.auth = {
      isGuest: true,
      userId: null,
      username: 'Guest',
      role: 'guest',
      room: null
    };
    return next();
  });

  io.on('connection', (socket) => {
    const auth = socket.data.auth;

    if (!auth.isGuest && auth.room) {
      socket.join(auth.room);
    }

    const userInfo = {
      socketId: socket.id,
      userId: auth.userId,
      username: auth.username,
      isGuest: auth.isGuest,
      room: auth.room,
      connectedAt: new Date().toISOString()
    };

    connectedUsers.set(socket.id, userInfo);
    socketLog.info(
      {
        event: 'socket_connected',
        socketId: socket.id,
        isGuest: auth.isGuest,
        ...(auth.userId ? { userId: auth.userId } : {})
      },
      'Socket connected'
    );

    // Per-socket event throttling (1C.3)
    let windowStart = Date.now();
    let eventCount = 0;
    const checkThrottle = (eventName, ack) => {
      const now = Date.now();
      if (now - windowStart >= eventWindowMs) {
        windowStart = now;
        eventCount = 0;
      }
      eventCount += 1;
      if (eventCount > eventLimit) {
        socketLog.warn(
          {
            event: 'socket_rate_limited',
            socketId: socket.id,
            socketEvent: eventName,
            ...(socket.data?.auth?.userId ? { userId: socket.data.auth.userId } : {})
          },
          'Socket event rate limit exceeded'
        );
        const errPayload = { event: eventName, error: 'Socket event rate limit exceeded.' };
        socket.emit('socket:error', errPayload);
        if (typeof ack === 'function') ack({ ok: false, error: errPayload.error });
        return false;
      }
      return true;
    };

    emitPresenceUpdate();

    // Send sanitized connection ack (never exposes internal guest IDs)
    socket.emit('socket:connected', {
      socketId: socket.id,
      user: {
        socketId: socket.id,
        username: userInfo.username,
        isGuest: userInfo.isGuest,
        connectedAt: userInfo.connectedAt
      },
      onlineCount: connectedUsers.size
    });

    // Client requests current online users (sanitized)
    socket.on('users:get_online', () => {
      if (!checkThrottle('users:get_online')) return;
      const current = connectedUsers.get(socket.id);
      if (current && !current.isGuest) {
        socket.emit('online_users_update', {
          count: connectedUsers.size,
          users: buildSanitizedUsersForMember()
        });
      } else {
        socket.emit('online_users_update', {
          count: connectedUsers.size,
          users: []
        });
      }
    });

    // Re-authenticate socket strictly via verified JWT (client-supplied user/userId ignored)
    socket.on('user:authenticate', async (data, ack) => {
      if (!checkThrottle('user:authenticate', ack)) return;
      const validated = validateAuthPayload(data);
      if (!validated.ok) {
        socket.emit('auth:error', { error: validated.error });
        if (typeof ack === 'function') ack({ ok: false, error: validated.error });
        return;
      }

      const result = await resolveAuthenticatedUser(validated.token);
      if (!result.ok) {
        socket.emit('auth:error', { error: result.error });
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      const prevRoom = socket.data.auth?.room;
      const nextRoom = getUserRoom(result.user.id);
      if (prevRoom && prevRoom !== nextRoom) {
        socket.leave(prevRoom);
      }
      socket.join(nextRoom);

      socket.data.auth = {
        isGuest: false,
        userId: result.user.id,
        username: result.user.username,
        role: result.user.role,
        room: nextRoom
      };

      userInfo.userId = result.user.id;
      userInfo.username = result.user.username;
      userInfo.isGuest = false;
      userInfo.room = nextRoom;
      connectedUsers.set(socket.id, userInfo);
    socketLog.info(
      {
        event: 'socket_connected',
        socketId: socket.id,
        isGuest: auth.isGuest,
        ...(auth.userId ? { userId: auth.userId } : {})
      },
      'Socket connected'
    );

      emitPresenceUpdate();
      if (typeof ack === 'function') ack({ ok: true, username: result.user.username });
    });

    // Scoped typing indicators (delivered ONLY to the authenticated user's own room)
    socket.on('typing:start', (data, ack) => {
      if (!checkThrottle('typing:start', ack)) return;
      const validated = validateTypingPayload(data);
      if (!validated.ok) {
        socket.emit('socket:error', { event: 'typing:start', error: validated.error });
        if (typeof ack === 'function') ack({ ok: false, error: validated.error });
        return;
      }

      const currentAuth = socket.data.auth;
      if (!currentAuth || currentAuth.isGuest || !currentAuth.room) return;

      socket.to(currentAuth.room).emit('user_typing_start', {
        username: currentAuth.username,
        conversationId: validated.conversationId
      });
    });

    socket.on('typing:stop', (data, ack) => {
      if (!checkThrottle('typing:stop', ack)) return;
      const validated = validateTypingPayload(data);
      if (!validated.ok) {
        socket.emit('socket:error', { event: 'typing:stop', error: validated.error });
        if (typeof ack === 'function') ack({ ok: false, error: validated.error });
        return;
      }

      const currentAuth = socket.data.auth;
      if (!currentAuth || currentAuth.isGuest || !currentAuth.room) return;

      socket.to(currentAuth.room).emit('user_typing_stop', {
        username: currentAuth.username,
        conversationId: validated.conversationId
      });
    });

    // Ownership-verified agent execution cancellation (Phase 4.4)
    socket.on('execution:cancel', (data, ack) => {
      if (!checkThrottle('execution:cancel', ack)) return;
      if (!isPlainObject(data) || typeof data.executionId !== 'string' || !data.executionId.trim() || data.executionId.length > 128) {
        const errMsg = 'A valid executionId is required to cancel an execution.';
        socket.emit('socket:error', { event: 'execution:cancel', error: errMsg });
        if (typeof ack === 'function') ack({ ok: false, error: errMsg });
        return;
      }

      const currentAuth = socket.data.auth;
      if (!currentAuth || currentAuth.isGuest || !currentAuth.userId) {
        const errMsg = 'Authentication is required to cancel executions over Socket.IO.';
        socket.emit('socket:error', { event: 'execution:cancel', error: errMsg });
        if (typeof ack === 'function') ack({ ok: false, error: errMsg });
        return;
      }

      const ownerKey = buildExecutionOwnerKey({ userId: currentAuth.userId, isGuest: false });
      const result = activeExecutions.cancel({
        executionId: data.executionId.trim(),
        ownerKey,
        reason: 'user_cancelled'
      });

      if (typeof ack === 'function') {
        ack(result);
      }
    });

    // Ping event for measuring connection latency
    socket.on('ping_check', (clientTime, callback) => {
      if (!checkThrottle('ping_check', callback)) return;
      if (typeof clientTime !== 'number' || !Number.isFinite(clientTime)) {
        socket.emit('socket:error', { event: 'ping_check', error: 'clientTime must be a finite number.' });
        return;
      }
      if (typeof callback === 'function') {
        callback(Date.now());
      }
    });

    socket.on('disconnect', (reason) => {
      const currentAuth = socket.data.auth;
      connectedUsers.delete(socket.id);
      socketLog.info(
        {
          event: 'socket_disconnected',
          socketId: socket.id,
          reason,
          isGuest: Boolean(currentAuth?.isGuest),
          ...(currentAuth?.userId ? { userId: currentAuth.userId } : {})
        },
        'Socket disconnected'
      );

      if (currentAuth && !currentAuth.isGuest && currentAuth.room) {
        socket.to(currentAuth.room).emit('user_typing_stop', {
          username: currentAuth.username
        });
      }

      emitPresenceUpdate();
    });
  });

  return { io, connectedUsers, getUserRoom };
}
