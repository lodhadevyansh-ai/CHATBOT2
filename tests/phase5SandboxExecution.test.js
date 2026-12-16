import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildDockerRunArgs,
  createCodeSandboxService,
  loadSandboxConfig,
  SANDBOX_LANGUAGES,
  SANDBOX_LIMITS
} from '../server/services/codeSandboxService.js';

function createMockChild({ stdout = '', stderr = '', exitCode = 0, delayMs = 5, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = false;

  let timer = null;
  if (!hang) {
    timer = setTimeout(() => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', exitCode);
    }, delayMs);
  }

  child.kill = () => {
    child.killed = true;
    if (timer) clearTimeout(timer);
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit('close', 137));
    return true;
  };

  return child;
}

test('Phase 5 Optional A — buildDockerRunArgs enforces all Docker isolation and hardening flags', () => {
  const limits = loadSandboxConfig({ CODE_SANDBOX_ENABLED: 'true' });
  const args = buildDockerRunArgs({
    containerName: 'chatbot-sbx-test123',
    workDir: '/tmp/chatbot-sbx-test123',
    langSpec: SANDBOX_LANGUAGES.python,
    image: SANDBOX_LANGUAGES.python.image,
    limits
  });

  assert.equal(args[0], 'run');
  assert.ok(args.includes('--rm'));
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('no-new-privileges:true'));
  assert.ok(args.includes('65534:65534'));
  assert.ok(args.includes('--memory'));
  assert.ok(args.includes('--memory-swap'));
  assert.ok(args.includes('--cpus'));
  assert.ok(args.includes('--pids-limit'));
  assert.ok(args.some((a) => a.startsWith('/tmp:rw,noexec,nosuid,size=')));
  // Only the isolated temp workDir is mounted read-only as /workspace:ro; no host env files
  assert.ok(args.includes('/tmp/chatbot-sbx-test123:/workspace:ro'));
  assert.ok(!args.includes('--env-file'));
});

test('Phase 5 Optional A — executes allowed languages (python, javascript, cpp) via mocked Docker and never leaks host secrets', async () => {
  const spawnCalls = [];
  const spawnImpl = (bin, args, opts) => {
    spawnCalls.push({ bin, args, opts });
    if (args[0] === 'info') {
      return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
    }
    if (args[0] === 'run') {
      return createMockChild({ stdout: 'Hello Sandbox\n', stderr: '', exitCode: 0 });
    }
    return createMockChild({ exitCode: 0 });
  };

  const svc = createCodeSandboxService({
    env: {
      CODE_SANDBOX_ENABLED: 'true',
      JWT_SECRET: 'super_secret_should_never_pass_to_container',
      OPENAI_API_KEY: 'sk-never-pass-this'
    },
    spawnImpl
  });

  const langs = await svc.listLanguages();
  assert.equal(langs.enabled, true);
  assert.equal(langs.available, true);
  assert.deepEqual(
    langs.languages.map((l) => l.id),
    Object.keys(SANDBOX_LANGUAGES)
  );

  for (const lang of ['python', 'javascript', 'cpp']) {
    const res = await svc.executeCode({
      userId: 'user-1',
      language: lang,
      code: lang === 'python' ? 'print("Hello Sandbox")' : lang === 'javascript' ? 'console.log("Hello Sandbox")' : 'int main(){return 0;}',
      stdin: 'sample input'
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    assert.equal(res.language, lang);
    assert.match(res.stdout, /Hello Sandbox/);
    assert.equal(res.stderr, '');
  }

  // Verify zero host secrets were passed in child process env
  const runCalls = spawnCalls.filter((c) => c.args[0] === 'run');
  assert.equal(runCalls.length, 3);
  for (const call of runCalls) {
    assert.equal(call.opts.env.JWT_SECRET, undefined);
    assert.equal(call.opts.env.OPENAI_API_KEY, undefined);
    assert.ok(call.args.includes('--network=none'));
  }
});

test('Phase 5 Optional A — rejects unsupported languages and oversized source/stdin inputs', async () => {
  const svc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true' },
    spawnImpl: (_bin, args) => {
      if (args[0] === 'info') return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
      return createMockChild({ stdout: 'ok', exitCode: 0 });
    }
  });

  await assert.rejects(
    () => svc.executeCode({ userId: 'u1', language: 'bash', code: 'echo hi' }),
    (err) => err.status === 400 && err.code === 'UNSUPPORTED_LANGUAGE'
  );

  await assert.rejects(
    () => svc.executeCode({ userId: 'u1', language: 'python', code: 'a'.repeat(SANDBOX_LIMITS.maxSourceBytes + 10) }),
    (err) => err.status === 413 && err.code === 'SOURCE_TOO_LARGE'
  );

  await assert.rejects(
    () => svc.executeCode({ userId: 'u1', language: 'python', code: 'print(1)', stdin: 'x'.repeat(SANDBOX_LIMITS.maxStdinBytes + 10) }),
    (err) => err.status === 413 && err.code === 'STDIN_TOO_LARGE'
  );
});

test('Phase 5 Optional A — enforces execution timeout, terminates runaway container, and cleans up', async () => {
  const rmCalls = [];
  const spawnImpl = (_bin, args) => {
    if (args[0] === 'info') return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
    if (args[0] === 'rm') {
      rmCalls.push(args);
      return createMockChild({ exitCode: 0 });
    }
    return createMockChild({ hang: true });
  };

  const svc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true', CODE_SANDBOX_TIMEOUT_MS: '500' },
    spawnImpl
  });

  const result = await svc.executeCode({
    userId: 'u-timeout',
    language: 'python',
    code: 'while True: pass',
    timeoutMs: 500
  });

  assert.equal(result.status, 'timed_out');
  assert.ok(rmCalls.length >= 1, 'Expected docker rm -f cleanup call on timeout');
});

test('Phase 5 Optional A — truncates oversized stdout/stderr safely', async () => {
  const hugeOutput = 'A'.repeat(SANDBOX_LIMITS.maxStdoutBytes + 4096);
  const hugeErr = 'B'.repeat(SANDBOX_LIMITS.maxStderrBytes + 2048);
  const svc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true' },
    spawnImpl: (_bin, args) => {
      if (args[0] === 'info') return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
      return createMockChild({ stdout: hugeOutput, stderr: hugeErr, exitCode: 0 });
    }
  });

  const res = await svc.executeCode({ userId: 'u-trunc', language: 'python', code: 'print("A"*70000)' });
  assert.equal(res.status, 'completed');
  assert.equal(res.truncatedStdout, true);
  assert.equal(res.truncatedStderr, true);
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= SANDBOX_LIMITS.maxStdoutBytes + 64);
  assert.ok(Buffer.byteLength(res.stderr, 'utf8') <= SANDBOX_LIMITS.maxStderrBytes + 64);
});

test('Phase 5 Optional A — supports user-scoped cancellation, concurrency cap, and prevents cross-user access', async () => {
  const rmCalls = [];
  const svc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true', CODE_SANDBOX_TIMEOUT_MS: '5000', CODE_SANDBOX_MAX_CONCURRENT: '1' },
    spawnImpl: (_bin, args) => {
      if (args[0] === 'info') return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
      if (args[0] === 'rm') {
        rmCalls.push(args);
        return createMockChild({ exitCode: 0 });
      }
      return createMockChild({ hang: true });
    }
  });

  const ac = new AbortController();
  const execPromise = svc.executeCode({
    userId: 'owner-1',
    language: 'python',
    code: 'import time; time.sleep(10)',
    signal: ac.signal
  });

  await new Promise((r) => setTimeout(r, 40));

  // Second concurrent execution by same user is blocked
  await assert.rejects(
    () => svc.executeCode({ userId: 'owner-1', language: 'python', code: 'print(2)' }),
    (err) => err.status === 429 && err.code === 'CONCURRENCY_LIMIT_REACHED'
  );

  ac.abort();
  const res1 = await execPromise;
  assert.equal(res1.status, 'cancelled');

  // Cross-user lookup must return 403 / ok: false
  const crossLookup = svc.getExecutionForUser({ executionId: res1.executionId, userId: 'other-user' });
  assert.equal(crossLookup.ok, false);
  assert.equal(crossLookup.statusCode, 403);
  const ownerLookup = svc.getExecutionForUser({ executionId: res1.executionId, userId: 'owner-1' });
  assert.equal(ownerLookup.ok, true);
  assert.equal(ownerLookup.statusCode, 200);
  assert.ok(rmCalls.length >= 1);
});

test('Phase 5 Optional A — enforces per-user daily quota', async () => {
  const svc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true', CODE_SANDBOX_DAILY_QUOTA: '2' },
    spawnImpl: (_bin, args) => {
      if (args[0] === 'info') return createMockChild({ stdout: '26.1.0\n', exitCode: 0 });
      return createMockChild({ stdout: 'ok', exitCode: 0 });
    }
  });

  await svc.executeCode({ userId: 'quota-user', language: 'python', code: 'print(1)' });
  await svc.executeCode({ userId: 'quota-user', language: 'python', code: 'print(2)' });

  await assert.rejects(
    () => svc.executeCode({ userId: 'quota-user', language: 'python', code: 'print(3)' }),
    (err) => err.status === 429 && err.code === 'QUOTA_EXCEEDED'
  );
});

test('Phase 5 Optional A — returns 503 when disabled or Docker unavailable and NEVER falls back to unsafe host execution', async () => {
  let spawnInvoked = false;
  const disabledSvc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'false' },
    spawnImpl: () => {
      spawnInvoked = true;
      return createMockChild({ stdout: 'SHOULD_NEVER_RUN', exitCode: 0 });
    }
  });

  await assert.rejects(
    () => disabledSvc.executeCode({ userId: 'u1', language: 'python', code: 'print(1)' }),
    (err) => err.status === 503 && err.code === 'SANDBOX_UNAVAILABLE'
  );
  assert.equal(spawnInvoked, false, 'Must never spawn any process when sandbox is disabled');

  const brokenDockerSvc = createCodeSandboxService({
    env: { CODE_SANDBOX_ENABLED: 'true' },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => true;
      setImmediate(() => child.emit('error', new Error('ENOENT: docker not found')));
      return child;
    }
  });

  await assert.rejects(
    () => brokenDockerSvc.executeCode({ userId: 'u1', language: 'python', code: 'print(1)' }),
    (err) => err.status === 503 && err.code === 'SANDBOX_UNAVAILABLE'
  );
});

test(
  'Phase 5 Optional A — opt-in real Docker integration test (gated by RUN_REAL_DOCKER_TESTS=true)',
  { skip: process.env.RUN_REAL_DOCKER_TESTS !== 'true' },
  async () => {
    const svc = createCodeSandboxService({
      env: { ...process.env, CODE_SANDBOX_ENABLED: 'true' }
    });
    const health = await svc.checkRuntimeHealth({ force: true });
    assert.equal(health.available, true, `Docker daemon must be running: ${health.reason}`);
    const res = await svc.executeCode({
      userId: 'real-docker-test',
      language: 'python',
      code: 'print("real-docker-ok")'
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /real-docker-ok/);
  }
);
