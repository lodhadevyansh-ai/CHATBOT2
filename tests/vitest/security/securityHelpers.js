import http from 'http';
import jwt from 'jsonwebtoken';
import { io as createSocketClient } from 'socket.io-client';
import { config } from '../../../server/config/index.js';
import { setupSocketIO } from '../../../server/socket/index.js';
import { resetAllRateLimiters } from '../../../server/middleware/rateLimit.js';
import { startMongoMemoryTestDB } from '../../helpers/mongoMemory.js';
import { createSupertestClient, signupTestUser } from '../../helpers/supertestApp.js';

/**
 * Starts an isolated in-memory MongoDB + Supertest Express app for security regression tests.
 */
export async function createSecurityTestContext(appOptions = {}) {
  const mongo = await startMongoMemoryTestDB();
  const { app, agent } = createSupertestClient(appOptions);

  return {
    mongo,
    app,
    agent,
    async reset() {
      resetAllRateLimiters();
      await mongo.clearCollections();
    },
    async teardown() {
      resetAllRateLimiters();
      await mongo.stop();
    }
  };
}

/**
 * Creates two independent standard users (User A, User B) and one admin user
 * (matching ADMIN_EMAILS=admin@example.com from vitest.config.js).
 */
export async function createTestIdentities(agent) {
  const userA = await signupTestUser(agent, {
    username: 'sec_user_a',
    email: 'usera@example.com',
    password: 'StrongPasswordA1!'
  });
  const userB = await signupTestUser(agent, {
    username: 'sec_user_b',
    email: 'userb@example.com',
    password: 'StrongPasswordB1!'
  });
  const admin = await signupTestUser(agent, {
    username: 'sec_admin',
    email: 'admin@example.com',
    password: 'StrongAdminPass1!'
  });

  return { userA, userB, admin };
}

/**
 * Token factories for JWT authentication security tests.
 */
export function signExpiredToken(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role || 'user',
      tokenVersion: 0
    },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: -30 }
  );
}

export function signWrongSecretToken(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role || 'user',
      tokenVersion: 0
    },
    'completely-wrong-signing-secret-at-least-32-chars-99999',
    { algorithm: 'HS256', expiresIn: '1h' }
  );
}

export function signMissingClaimsToken() {
  return jwt.sign(
    { role: 'admin', username: 'ghost' },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: '1h' }
  );
}

export function createAlgNoneToken(user) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      id: user.id,
      username: user.username,
      email: user.email,
      role: 'admin',
      tokenVersion: 0,
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  ).toString('base64url');
  return `${header}.${payload}.`;
}

export function signEscalatedRoleToken(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      email: user.email,
      role: 'admin',
      tokenVersion: 0
    },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: '1h' }
  );
}

/**
 * Builds a raw RFC 7578 multipart/form-data payload for Supertest upload tests.
 */
export function buildMultipartFile({ filename, mimeType = 'application/octet-stream', content }) {
  const boundary = '----SecurityTestBoundary7MA4YWxkTrZu0gW';
  const fileBuffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([preamble, fileBuffer, epilogue])
  };
}

/**
 * Starts an ephemeral local HTTP + Socket.IO server using the real setupSocketIO().
 */
export async function startSocketTestServer(options = {}) {
  const httpServer = http.createServer();
  const { io, connectedUsers, getUserRoom } = setupSocketIO(httpServer, options);

  await new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', resolve);
  });

  const { port } = httpServer.address();
  const url = `http://127.0.0.1:${port}`;

  return {
    io,
    httpServer,
    connectedUsers,
    getUserRoom,
    port,
    url,
    async close() {
      await new Promise((resolve) => {
        io.close(() => resolve());
      });
      if (httpServer.listening) {
        await new Promise((resolve) => httpServer.close(() => resolve()));
      }
    }
  };
}

/**
 * Connects a real socket.io-client instance and resolves on connect or rejects on connect_error.
 */
export function connectSocketClient(url, { token, origin, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const auth = token !== undefined ? { token } : {};
    const extraHeaders = origin ? { Origin: origin } : undefined;
    const socket = createSocketClient(url, {
      transports: ['websocket'],
      reconnection: false,
      auth,
      ...(extraHeaders ? { extraHeaders } : {})
    });

    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket connection timed out'));
    }, timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });

    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(err);
    });
  });
}

/**
 * Waits for a specific Socket.IO event or rejects after timeoutMs.
 */
export function waitForSocketEvent(socket, eventName, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event "${eventName}"`));
    }, timeoutMs);

    function handler(payload) {
      clearTimeout(timer);
      resolve(payload);
    }

    socket.once(eventName, handler);
  });
}

/**
 * Asserts that a Socket.IO event is NOT received within waitMs.
 */
export function expectNoSocketEvent(socket, eventName, waitMs = 250) {
  return new Promise((resolve, reject) => {
    const handler = (payload) => {
      clearTimeout(timer);
      reject(new Error(`Unexpected socket event "${eventName}" received: ${JSON.stringify(payload)}`));
    };
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      resolve(true);
    }, waitMs);

    socket.once(eventName, handler);
  });
}
