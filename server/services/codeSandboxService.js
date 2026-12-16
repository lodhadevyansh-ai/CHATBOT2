import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

/**
 * Phase 5 — Upgrade A: Sandboxed Code Execution Service (Docker-Isolated Only)
 *
 * Security guarantees:
 * - Executes user code ONLY inside short-lived, disposable Docker containers.
 * - NEVER executes user code directly on the Node.js host or falls back to host subprocesses.
 * - Runs non-root (`--user 65534:65534`), `--network=none`, `--read-only`,
 *   `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--pids-limit`,
 *   `--memory`, `--cpus`, and bounded `--tmpfs /tmp`.
 * - Never mounts host source code, home directory, Docker socket, or secrets.
 * - Never passes host environment variables into containers.
 * - Strictly enforces server-side language allow-list, source/stdin/stdout/stderr size caps,
 *   wall-clock timeouts, per-user concurrency, per-user daily quotas, ownership-verified
 *   cancellation, and deterministic container + temp-directory cleanup.
 */

export const SANDBOX_LIMITS = Object.freeze({
  maxDurationMs: 5_000,
  cleanupTimeoutMs: 3_000,
  cpuLimit: '0.5',
  memoryLimit: '128m',
  pidsLimit: 64,
  tmpfsSizeMb: 16,
  maxSourceBytes: 32 * 1024, // 32 KB
  maxStdinBytes: 16 * 1024, // 16 KB
  maxStdoutBytes: 32 * 1024, // 32 KB
  maxStderrBytes: 32 * 1024, // 32 KB
  maxConcurrentPerUser: 2,
  dailyQuotaPerUser: 30
});

export const SANDBOX_LANGUAGES = Object.freeze({
  python: Object.freeze({
    id: 'python',
    name: 'Python 3',
    image: 'python:3.12-alpine',
    extension: '.py',
    filename: 'main.py',
    compiled: false,
    runCmd: ['python3', '-I', '-B', '/workspace/main.py']
  }),
  javascript: Object.freeze({
    id: 'javascript',
    name: 'JavaScript (Node.js)',
    image: 'node:22-alpine',
    extension: '.mjs',
    filename: 'main.mjs',
    compiled: false,
    runCmd: ['node', '--disallow-code-generation-from-strings', '/workspace/main.mjs']
  }),
  cpp: Object.freeze({
    id: 'cpp',
    name: 'C++ (g++)',
    image: 'gcc:13-bookworm',
    extension: '.cpp',
    filename: 'main.cpp',
    compiled: true,
    runCmd: ['sh', '-c', 'g++ -O1 -std=c++17 /workspace/main.cpp -o /tmp/a.out && /tmp/a.out']
  })
});

function sanitizeOutputText(buf, maxBytes) {
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  let text = slice.toString('utf8');
  // Strip any accidental host temp paths
  text = text.replace(/[A-Za-z]:\\[^\s'"]+/g, '[path]');
  return {
    text: truncated ? `${text}\n[output truncated at ${maxBytes} bytes]` : text,
    truncated
  };
}

export function loadSandboxConfig(env = process.env) {
  const enabled = String(env.CODE_SANDBOX_ENABLED || '').trim().toLowerCase() === 'true';
  const dockerBin = String(env.CODE_SANDBOX_DOCKER_BIN || 'docker').trim() || 'docker';
  const parsePosInt = (v, fb, min, max) => {
    const n = Number.parseInt(String(v || ''), 10);
    return Number.isFinite(n) && n >= min && n <= max ? n : fb;
  };
  return Object.freeze({
    enabled,
    dockerBin,
    maxDurationMs: parsePosInt(env.CODE_SANDBOX_TIMEOUT_MS, SANDBOX_LIMITS.maxDurationMs, 500, 15_000),
    memoryLimit: /^\d+[mg]$/i.test(String(env.CODE_SANDBOX_MEMORY || '').trim())
      ? String(env.CODE_SANDBOX_MEMORY).trim()
      : SANDBOX_LIMITS.memoryLimit,
    cpuLimit: /^\d+(?:\.\d+)?$/.test(String(env.CODE_SANDBOX_CPUS || '').trim())
      ? String(env.CODE_SANDBOX_CPUS).trim()
      : SANDBOX_LIMITS.cpuLimit,
    pidsLimit: parsePosInt(env.CODE_SANDBOX_PIDS_LIMIT, SANDBOX_LIMITS.pidsLimit, 16, 256),
    maxConcurrentPerUser: parsePosInt(
      env.CODE_SANDBOX_MAX_CONCURRENT,
      SANDBOX_LIMITS.maxConcurrentPerUser,
      1,
      5
    ),
    dailyQuotaPerUser: parsePosInt(
      env.CODE_SANDBOX_DAILY_QUOTA,
      SANDBOX_LIMITS.dailyQuotaPerUser,
      1,
      500
    ),
    images: Object.freeze({
      python: String(env.CODE_SANDBOX_PYTHON_IMAGE || SANDBOX_LANGUAGES.python.image).trim(),
      javascript: String(env.CODE_SANDBOX_NODE_IMAGE || SANDBOX_LANGUAGES.javascript.image).trim(),
      cpp: String(env.CODE_SANDBOX_CPP_IMAGE || SANDBOX_LANGUAGES.cpp.image).trim()
    })
  });
}

/**
 * Builds hardened Docker CLI arguments for a single isolated execution.
 * Exported for security verification tests.
 */
export function buildDockerRunArgs({
  containerName,
  workDir,
  langSpec,
  image,
  limits
}) {
  return [
    'run',
    '--rm',
    '--name', containerName,
    '--network=none',
    '--read-only',
    '--user', '65534:65534',
    '--cap-drop=ALL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', String(limits.pidsLimit),
    '--memory', String(limits.memoryLimit),
    '--memory-swap', String(limits.memoryLimit),
    '--cpus', String(limits.cpuLimit),
    '--tmpfs', `/tmp:rw,noexec,nosuid,size=${SANDBOX_LIMITS.tmpfsSizeMb}m`,
    '--workdir', '/workspace',
    '-v', `${workDir}:/workspace:ro`,
    '-i',
    image,
    ...langSpec.runCmd
  ];
}

export function createCodeSandboxService({
  env = process.env,
  spawnImpl = spawn,
  nowFn = () => Date.now()
} = {}) {
  const cfg = loadSandboxConfig(env);
  const activeByUser = new Map(); // userId -> Set<executionId>
  const executions = new Map(); // executionId -> record
  const dailyCounts = new Map(); // `${userId}:${YYYY-MM-DD}` -> count

  let cachedHealth = null;

  function todayUtcKey() {
    return new Date(nowFn()).toISOString().split('T')[0];
  }

  function getQuotaUsage(userId) {
    const key = `${userId}:${todayUtcKey()}`;
    return dailyCounts.get(key) || 0;
  }

  function incrementQuota(userId) {
    const key = `${userId}:${todayUtcKey()}`;
    dailyCounts.set(key, (dailyCounts.get(key) || 0) + 1);
  }

  /**
   * Probes whether Docker daemon is reachable and responsive (never assumes it is running).
   */
  async function checkRuntimeHealth({ force = false } = {}) {
    if (!cfg.enabled) {
      return {
        enabled: false,
        available: false,
        runtime: 'docker',
        reason: 'Sandboxed code execution is disabled (set CODE_SANDBOX_ENABLED=true with Docker running).'
      };
    }

    if (!force && cachedHealth && nowFn() - cachedHealth.checkedAt < 30_000) {
      return cachedHealth.result;
    }

    const result = await new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      let proc;
      try {
        proc = spawnImpl(cfg.dockerBin, ['info', '--format', '{{.ServerVersion}}'], {
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch {
        done({
          enabled: true,
          available: false,
          runtime: 'docker',
          reason: 'Docker CLI is not installed or not executable on this host.'
        });
        return;
      }

      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        done({
          enabled: true,
          available: false,
          runtime: 'docker',
          reason: 'Docker daemon health check timed out.'
        });
      }, 3000);
      if (typeof timer.unref === 'function') timer.unref();

      let out = '';
      proc.stdout?.on('data', (d) => { out += d.toString('utf8'); });
      proc.on('error', () => {
        clearTimeout(timer);
        done({
          enabled: true,
          available: false,
          runtime: 'docker',
          reason: 'Docker daemon is unavailable.'
        });
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && out.trim()) {
          done({
            enabled: true,
            available: true,
            runtime: 'docker',
            reason: null
          });
        } else {
          done({
            enabled: true,
            available: false,
            runtime: 'docker',
            reason: 'Docker daemon is not running or not accessible.'
          });
        }
      });
    });

    cachedHealth = { checkedAt: nowFn(), result };
    return result;
  }

  async function listLanguages() {
    const health = await checkRuntimeHealth();
    const languages = Object.values(SANDBOX_LANGUAGES).map((spec) => ({
      id: spec.id,
      name: spec.name,
      extension: spec.extension,
      compiled: spec.compiled,
      available: Boolean(health.enabled && health.available),
      limits: {
        maxDurationMs: cfg.maxDurationMs,
        memoryLimit: cfg.memoryLimit,
        maxSourceBytes: SANDBOX_LIMITS.maxSourceBytes,
        maxStdinBytes: SANDBOX_LIMITS.maxStdinBytes
      }
    }));
    return {
      enabled: health.enabled,
      available: health.available,
      runtime: health.runtime,
      reason: health.reason,
      languages
    };
  }

  function forceRemoveContainer(containerName) {
    try {
      const rm = spawnImpl(cfg.dockerBin, ['rm', '-f', containerName], { stdio: 'ignore' });
      const t = setTimeout(() => {
        try { rm.kill('SIGKILL'); } catch { /* ignore */ }
      }, SANDBOX_LIMITS.cleanupTimeoutMs);
      if (typeof t.unref === 'function') t.unref();
      rm.on('error', () => {});
    } catch {
      // Best-effort cleanup
    }
  }

  async function executeCode({
    userId,
    language,
    code,
    stdin = '',
    signal = null
  } = {}) {
    if (!userId || typeof userId !== 'string') {
      const err = new Error('Authentication is required to execute code.');
      err.status = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const langKey = typeof language === 'string' ? language.trim().toLowerCase() : '';
    const langSpec = SANDBOX_LANGUAGES[langKey];
    if (!langSpec) {
      const err = new Error(`Unsupported sandbox language "${language}". Allowed: ${Object.keys(SANDBOX_LANGUAGES).join(', ')}.`);
      err.status = 400;
      err.code = 'UNSUPPORTED_LANGUAGE';
      throw err;
    }

    if (typeof code !== 'string' || !code.trim()) {
      const err = new Error('Source code is required.');
      err.status = 400;
      err.code = 'EMPTY_CODE';
      throw err;
    }

    if (Buffer.byteLength(code, 'utf8') > SANDBOX_LIMITS.maxSourceBytes) {
      const err = new Error(`Source code exceeds maximum size of ${SANDBOX_LIMITS.maxSourceBytes} bytes.`);
      err.status = 413;
      err.code = 'SOURCE_TOO_LARGE';
      throw err;
    }

    const safeStdin = typeof stdin === 'string' ? stdin : '';
    if (Buffer.byteLength(safeStdin, 'utf8') > SANDBOX_LIMITS.maxStdinBytes) {
      const err = new Error(`Standard input exceeds maximum size of ${SANDBOX_LIMITS.maxStdinBytes} bytes.`);
      err.status = 413;
      err.code = 'STDIN_TOO_LARGE';
      throw err;
    }

    const health = await checkRuntimeHealth();
    if (!health.enabled || !health.available) {
      const err = new Error(health.reason || 'Sandboxed code execution is unavailable.');
      err.status = 503;
      err.code = 'SANDBOX_UNAVAILABLE';
      throw err;
    }

    // Per-user concurrency check
    const userSet = activeByUser.get(userId) || new Set();
    if (userSet.size >= cfg.maxConcurrentPerUser) {
      const err = new Error(`Maximum concurrent executions (${cfg.maxConcurrentPerUser}) reached.`);
      err.status = 429;
      err.code = 'CONCURRENCY_LIMIT_REACHED';
      throw err;
    }

    // Per-user daily quota check
    if (getQuotaUsage(userId) >= cfg.dailyQuotaPerUser) {
      const err = new Error(`Daily code execution quota (${cfg.dailyQuotaPerUser}) exceeded.`);
      err.status = 429;
      err.code = 'QUOTA_EXCEEDED';
      throw err;
    }

    const executionId = crypto.randomUUID();
    const containerName = `chatbot-sbx-${executionId.replace(/-/g, '').slice(0, 16)}`;
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatbot-sbx-'));
    const sourcePath = path.join(workDir, langSpec.filename);
    await fs.writeFile(sourcePath, code, { encoding: 'utf8', mode: 0o444 });

    userSet.add(executionId);
    activeByUser.set(userId, userSet);
    incrementQuota(userId);

    const startedAt = nowFn();
    let cancelled = false;
    let timedOut = false;
    let proc = null;

    const record = {
      executionId,
      userId,
      language: langSpec.id,
      status: 'running',
      stdout: '',
      stderr: '',
      exitCode: null,
      compiled: langSpec.compiled ? 'pending' : 'not_applicable',
      durationMs: 0,
      truncatedStdout: false,
      truncatedStderr: false,
      error: null,
      createdAt: new Date(startedAt).toISOString(),
      cancel: () => {
        if (record.status !== 'running') return false;
        cancelled = true;
        record.status = 'cancelled';
        try { proc?.kill('SIGKILL'); } catch { /* ignore */ }
        forceRemoveContainer(containerName);
        return true;
      }
    };
    executions.set(executionId, record);

    const image = cfg.images[langSpec.id] || langSpec.image;
    const dockerArgs = buildDockerRunArgs({
      containerName,
      workDir,
      langSpec,
      image,
      limits: cfg
    });

    // For C++ we need executable bit on /tmp for compiled binary; keep /tmp noexec off only for cpp
    if (langSpec.id === 'cpp') {
      const tmpfsIdx = dockerArgs.indexOf('--tmpfs');
      if (tmpfsIdx !== -1) {
        dockerArgs[tmpfsIdx + 1] = `/tmp:rw,nosuid,size=${SANDBOX_LIMITS.tmpfsSizeMb}m`;
      }
    }

    try {
      const runResult = await new Promise((resolve) => {
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const finish = (exitCode, spawnErr = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            exitCode,
            spawnErr,
            stdoutBuf: Buffer.concat(stdoutChunks),
            stderrBuf: Buffer.concat(stderrChunks)
          });
        };

        try {
          // Pass minimal empty env so host secrets are NEVER exposed to container CLI
          proc = spawnImpl(cfg.dockerBin, dockerArgs, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { PATH: process.env.PATH || '' }
          });
        } catch (spawnErr) {
          finish(null, spawnErr);
          return;
        }

        const onAbort = () => {
          record.cancel();
          finish(null);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const timer = setTimeout(() => {
          timedOut = true;
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          forceRemoveContainer(containerName);
          finish(null);
        }, cfg.maxDurationMs);
        if (typeof timer.unref === 'function') timer.unref();

        proc.stdout?.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (stdoutBytes <= SANDBOX_LIMITS.maxStdoutBytes) {
            stdoutChunks.push(buf);
            stdoutBytes += buf.length;
          }
        });

        proc.stderr?.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (stderrBytes <= SANDBOX_LIMITS.maxStderrBytes) {
            stderrChunks.push(buf);
            stderrBytes += buf.length;
          }
        });

        proc.on('error', (err) => finish(null, err));
        proc.on('close', (code) => finish(code));

        if (proc.stdin) {
          try {
            if (safeStdin) proc.stdin.write(safeStdin, 'utf8');
            proc.stdin.end();
          } catch {
            // ignore broken pipe
          }
        }
      });

      const out = sanitizeOutputText(runResult.stdoutBuf, SANDBOX_LIMITS.maxStdoutBytes);
      const errOut = sanitizeOutputText(runResult.stderrBuf, SANDBOX_LIMITS.maxStderrBytes);

      record.stdout = out.text;
      record.stderr = errOut.text;
      record.truncatedStdout = out.truncated;
      record.truncatedStderr = errOut.truncated;
      record.exitCode = runResult.exitCode;
      record.durationMs = Math.max(0, nowFn() - startedAt);

      if (cancelled) {
        record.status = 'cancelled';
        record.error = 'Execution was cancelled by user.';
      } else if (timedOut) {
        record.status = 'timed_out';
        record.error = `Execution exceeded maximum duration of ${cfg.maxDurationMs}ms.`;
      } else if (runResult.spawnErr) {
        record.status = 'error';
        record.error = 'Sandbox runtime failed to start.';
      } else if (runResult.exitCode === 137) {
        record.status = 'oom_or_killed';
        record.error = 'Execution was terminated (memory or resource limit exceeded).';
      } else if (runResult.exitCode === 0) {
        record.status = 'completed';
        if (langSpec.compiled) record.compiled = 'succeeded';
      } else {
        record.status = 'runtime_error';
        if (langSpec.compiled && /error:/i.test(errOut.text)) {
          record.compiled = 'failed';
        }
      }

      return toPublicExecution(record);
    } finally {
      userSet.delete(executionId);
      if (userSet.size === 0) activeByUser.delete(userId);
      forceRemoveContainer(containerName);
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function toPublicExecution(rec) {
    if (!rec) return null;
    return {
      executionId: rec.executionId,
      language: rec.language,
      status: rec.status,
      stdout: rec.stdout,
      stderr: rec.stderr,
      exitCode: rec.exitCode,
      compiled: rec.compiled,
      durationMs: rec.durationMs,
      truncatedStdout: rec.truncatedStdout,
      truncatedStderr: rec.truncatedStderr,
      error: rec.error,
      createdAt: rec.createdAt
    };
  }

  function getExecutionForUser({ executionId, userId }) {
    const rec = typeof executionId === 'string' ? executions.get(executionId.trim()) : null;
    if (!rec) return { ok: false, statusCode: 404, error: 'Execution not found.' };
    if (!userId || rec.userId !== userId) return { ok: false, statusCode: 403, error: 'Forbidden.' };
    return { ok: true, statusCode: 200, execution: toPublicExecution(rec) };
  }

  function cancelExecutionForUser({ executionId, userId }) {
    const rec = typeof executionId === 'string' ? executions.get(executionId.trim()) : null;
    if (!rec) return { ok: false, statusCode: 404, error: 'Execution not found.' };
    if (!userId || rec.userId !== userId) return { ok: false, statusCode: 403, error: 'Forbidden.' };
    const cancelledNow = rec.cancel();
    return {
      ok: true,
      statusCode: 200,
      cancelled: cancelledNow,
      execution: toPublicExecution(rec)
    };
  }

  return {
    checkRuntimeHealth,
    listLanguages,
    executeCode,
    getExecutionForUser,
    cancelExecutionForUser
  };
}

export const codeSandboxService = createCodeSandboxService();
export default codeSandboxService;
