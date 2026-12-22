import { io } from 'socket.io-client';

// Determine Socket server URL:
// - Explicit VITE_SOCKET_URL if configured
// - Vite dev server (:5173) proxies to local Express (:5000)
// - Production (single-container Docker / AWS ECS HTTPS) uses same-origin window.location.origin
const envSocketUrl =
  typeof import.meta !== 'undefined' && import.meta.env?.VITE_SOCKET_URL
    ? String(import.meta.env.VITE_SOCKET_URL).trim().replace(/\/+$/, '')
    : '';
const SOCKET_URL =
  envSocketUrl ||
  (window.location.port === '5173' ? 'http://localhost:5000' : window.location.origin);

class SocketManager {
  constructor() {
    this.socket = null;
    this.isConnected = false;
    this.onlineUsers = [];
    this.onlineCount = 0;
    this.pingLatency = 0;
    this.lastAuthError = null;
  }

  connect(authToken = null) {
    const token = authToken ?? localStorage.getItem('chatbot_token') ?? null;

    if (this.socket) {
      this.socket.auth = token ? { token } : {};
      this.socket.disconnect().connect();
      return this.socket;
    }

    this.socket = io(SOCKET_URL, {
      auth: token ? { token } : {},
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
      transports: ['websocket', 'polling']
    });

    this.socket.on('connect', () => {
      this.isConnected = true;
      this.lastAuthError = null;
      this.measurePing();
    });

    this.socket.on('disconnect', () => {
      this.isConnected = false;
    });

    this.socket.on('connect_error', (err) => {
      this.isConnected = false;
      this.lastAuthError = err?.message || 'Socket connection failed.';
      console.warn('[Socket] Connection/auth error:', this.lastAuthError);
    });

    this.socket.on('auth:error', (payload) => {
      this.lastAuthError = payload?.error || 'Socket authentication rejected.';
      console.warn('[Socket] Auth rejected:', this.lastAuthError);
    });

    this.socket.on('online_users_update', (data) => {
      this.onlineCount = data.count || 0;
      this.onlineUsers = data.users || [];
    });

    return this.socket;
  }

  updateAuthToken(token) {
    if (this.socket) {
      this.socket.auth = token ? { token } : {};
      this.socket.disconnect().connect();
    } else {
      this.connect(token);
    }
  }

  disconnect() {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
      this.isConnected = false;
    }
  }

  emitTypingStart(conversationId = null) {
    if (this.socket && this.socket.connected) {
      this.socket.emit('typing:start', { conversationId });
    }
  }

  emitTypingStop(conversationId = null) {
    if (this.socket && this.socket.connected) {
      this.socket.emit('typing:stop', { conversationId });
    }
  }

  cancelExecution(executionId, callback) {
    if (!this.socket || !this.socket.connected || !executionId) return false;
    this.socket.emit('execution:cancel', { executionId }, (ack) => {
      if (typeof callback === 'function') callback(ack);
    });
    return true;
  }

  measurePing(callback) {
    if (!this.socket || !this.socket.connected) return;
    const startTime = Date.now();
    this.socket.emit('ping_check', startTime, () => {
      const latency = Math.max(1, Date.now() - startTime);
      this.pingLatency = latency;
      if (typeof callback === 'function') callback(latency);
    });
  }

  subscribe(event, callback) {
    if (this.socket) {
      this.socket.on(event, callback);
    }
    return () => {
      if (this.socket) {
        this.socket.off(event, callback);
      }
    };
  }
}

export const socketManager = new SocketManager();
