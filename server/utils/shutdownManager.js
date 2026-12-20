import { createComponentLogger } from './logger.js';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS } from './startupChecks.js';

const defaultShutdownLog = createComponentLogger('shutdown');

/**
 * Centralized, idempotent graceful shutdown & process-error manager.
 *
 * Ordered cleanup sequence:
 *   1. Mark shuttingDown = true (readiness returns 503; new non-health requests receive 503).
 *   2. Start bounded grace-period timer.
 *   3. Stop accepting new HTTP connections and allow in-flight requests to finish.
 *   4. Cancel active in-flight AI executions.
 *   5. Close Socket.IO server and active client connections.
 *   6. Run registered background cleanup hooks (each isolated in try/catch).
 *   7. Close MongoDB connection.
 *   8. Clear deadline timer, log completion, and invoke exitFn(exitCode).
 */
export function createShutdownManager({
  httpServer = null,
  io = null,
  disconnectDB = null,
  activeExecutions = null,
  cleanupTasks = [],
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  log = defaultShutdownLog,
  exitFn = (code) => process.exit(code)
} = {}) {
  let shuttingDown = false;
  let shutdownPromise = null;
  let handlersRegistered = false;
  const extraTasks = [...cleanupTasks];

  function isShuttingDown() {
    return shuttingDown;
  }

  function registerCleanup(name, fn) {
    if (typeof fn === 'function') {
      extraTasks.push({ name: name || 'cleanup_task', fn });
    }
  }

  function rejectDuringShutdownMiddleware(req, res, next) {
    if (!shuttingDown) return next();
    const path = req.path || '';
    if (path === '/health' || path === '/api/health' || path === '/ready' || path === '/api/ready') {
      return next();
    }
    res.setHeader('Connection', 'close');
    return res.status(503).json({
      error: 'Server is shutting down. Please retry shortly.'
    });
  }

  async function closeHttpServer() {
    if (!httpServer || !httpServer.listening) return;
    await new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };
      httpServer.close(() => done());
      if (typeof httpServer.closeIdleConnections === 'function') {
        httpServer.closeIdleConnections();
      }
    });
    log.info({ event: 'http_server_closed' }, 'HTTP server stopped accepting new connections');
  }

  async function closeSocketServer() {
    if (!io) return;
    await new Promise((resolve) => {
      try {
        io.close(() => resolve());
      } catch {
        resolve();
      }
    });
    log.info({ event: 'socket_server_closed' }, 'Socket.IO server closed');
  }

  function shutdown({ signal = 'MANUAL', exitCode = 0, reason = null } = {}) {
    if (shutdownPromise) {
      log.debug({ event: 'shutdown_already_in_progress', signal }, 'Ignoring duplicate shutdown trigger');
      return shutdownPromise;
    }

    shuttingDown = true;
    const startMs = Date.now();

    log.info(
      {
        event: 'shutdown_started',
        signal,
        ...(reason ? { reason } : {}),
        timeoutMs
      },
      'Graceful shutdown initiated'
    );

    let timedOut = false;
    const forceTimer = setTimeout(() => {
      timedOut = true;
      log.fatal(
        { event: 'shutdown_timeout_exceeded', signal, timeoutMs, durationMs: Date.now() - startMs },
        'Graceful shutdown exceeded grace period; forcing termination'
      );
      if (httpServer && typeof httpServer.closeAllConnections === 'function') {
        try {
          httpServer.closeAllConnections();
        } catch {
          // ignore
        }
      }
      exitFn(1);
    }, timeoutMs);

    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    shutdownPromise = (async () => {
      let hadError = false;

      // 1. Cancel active in-flight AI executions so background/streaming work stops promptly
      if (activeExecutions && typeof activeExecutions.clear === 'function') {
        try {
          activeExecutions.clear();
          log.info({ event: 'background_jobs_stopped' }, 'Active AI executions cancelled');
        } catch (err) {
          hadError = true;
          log.error({ event: 'background_jobs_stop_failed', err }, 'Error cancelling active executions');
        }
      }

      // 2. Close Socket.IO connections BEFORE waiting on httpServer.close()
      // (active WebSockets otherwise keep the underlying HTTP server open indefinitely)
      try {
        await closeSocketServer();
      } catch (err) {
        hadError = true;
        log.error({ event: 'socket_server_close_failed', err }, 'Error closing Socket.IO server');
      }

      // 3. Stop accepting new HTTP connections & drain any remaining in-flight HTTP requests
      try {
        await closeHttpServer();
      } catch (err) {
        hadError = true;
        log.error({ event: 'http_server_close_failed', err }, 'Error closing HTTP server');
      }

      // 4. Run any additional registered cleanup tasks
      for (const task of extraTasks) {
        try {
          const fn = typeof task === 'function' ? task : task.fn;
          const name = typeof task === 'function' ? 'cleanup_task' : task.name;
          await fn();
          log.debug({ event: 'cleanup_task_completed', task: name }, 'Cleanup task completed');
        } catch (err) {
          hadError = true;
          log.error({ event: 'cleanup_task_failed', err }, 'Cleanup task failed');
        }
      }

      // 5. Close MongoDB connection AFTER dependent work has drained
      if (typeof disconnectDB === 'function') {
        try {
          await disconnectDB();
          log.info({ event: 'database_connection_closed' }, 'MongoDB connection closed');
        } catch (err) {
          hadError = true;
          log.error({ event: 'database_close_failed', err }, 'Error closing MongoDB connection');
        }
      }

      clearTimeout(forceTimer);
      if (timedOut) return;

      const finalCode = hadError && exitCode === 0 ? 1 : exitCode;
      log.info(
        {
          event: hadError ? 'shutdown_completed_with_errors' : 'shutdown_completed',
          signal,
          exitCode: finalCode,
          durationMs: Date.now() - startMs
        },
        'Graceful shutdown finished'
      );

      exitFn(finalCode);
    })();

    return shutdownPromise;
  }

  function registerProcessHandlers(proc = process) {
    if (handlersRegistered) return () => {};
    handlersRegistered = true;

    const onSigTerm = () => {
      log.info({ event: 'shutdown_signal_received', signal: 'SIGTERM' }, 'Received SIGTERM');
      shutdown({ signal: 'SIGTERM', exitCode: 0 });
    };

    const onSigInt = () => {
      log.info({ event: 'shutdown_signal_received', signal: 'SIGINT' }, 'Received SIGINT');
      shutdown({ signal: 'SIGINT', exitCode: 0 });
    };

    const onUnhandledRejection = (reason) => {
      const err = reason instanceof Error ? reason : new Error(String(reason || 'Unhandled rejection'));
      log.fatal({ event: 'unhandled_rejection', err }, 'Unhandled promise rejection; initiating shutdown');
      shutdown({ signal: 'unhandledRejection', exitCode: 1, reason: 'unhandled_rejection' });
    };

    const onUncaughtException = (err) => {
      log.fatal({ event: 'uncaught_exception', err }, 'Uncaught exception; initiating emergency shutdown');
      shutdown({ signal: 'uncaughtException', exitCode: 1, reason: 'uncaught_exception' });
    };

    proc.on('SIGTERM', onSigTerm);
    proc.on('SIGINT', onSigInt);
    proc.on('unhandledRejection', onUnhandledRejection);
    proc.on('uncaughtException', onUncaughtException);

    return () => {
      proc.off('SIGTERM', onSigTerm);
      proc.off('SIGINT', onSigInt);
      proc.off('unhandledRejection', onUnhandledRejection);
      proc.off('uncaughtException', onUncaughtException);
      handlersRegistered = false;
    };
  }

  return {
    isShuttingDown,
    registerCleanup,
    rejectDuringShutdownMiddleware,
    shutdown,
    registerProcessHandlers
  };
}
