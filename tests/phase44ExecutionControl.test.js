import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';

import {
  EXECUTION_LIMIT_DEFAULTS,
  loadExecutionLimits,
  clampExecutionLimits,
  estimateUsageCost
} from '../server/agents/limits.js';
import {
  EXECUTION_STATUS,
  TOOL_TRACE_STATUS,
  resolveAllowedTools,
  createExecutionContext,
  summarizeToolArgs,
  summarizeToolResult,
  buildExecutionOwnerKey
} from '../server/agents/executionContext.js';
import { createActiveExecutionRegistry, activeExecutions } from '../server/agents/activeExecutions.js';
import { runToolCallingLoop } from '../server/ai/toolCallLoop.js';
import { createToolRegistry } from '../server/tools/registry.js';
import { TOOL_SCOPES } from '../server/tools/permissions.js';
import {
  applyProgressEventToTrace,
  applyExecutionProgressToMessages,
  normalizeToolTraceList,
  formatToolDuration,
  getStatusDisplay,
  cancelActiveExecutionRequest
} from '../src/utils/toolTraceState.js';
import {
  reconcilePersistedMessages,
  markMessageStopped
} from '../src/utils/streamChat.js';
import { config } from '../server/config/index.js';
import chatRoutes from '../server/routes/chat.js';

function makeFakeRouter(responses) {
  let idx = 0;
  const calls = [];
  return {
    calls,
    async routeAndGenerate(opts) {
      calls.push(opts);
      const next = responses[Math.min(idx++, responses.length - 1)];
      if (typeof next === 'function') {
        return next(opts, idx);
      }
      return next;
    }
  };
}

function makeTestRegistry() {
  const reg = createToolRegistry();
  let echoCount = 0;
  let slowAborted = false;

  reg.register({
    name: 'echo_tool',
    description: 'Echoes text back safely',
    permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
    requiresAuth: false,
    timeout: 5000,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        apiKey: { type: 'string' }
      },
      required: ['text'],
      additionalProperties: false
    },
    async execute(args) {
      echoCount += 1;
      return { result: `echo:${args.text}`, count: echoCount };
    }
  });

  reg.register({
    name: 'private_docs_tool',
    description: 'Reads user-owned private documents',
    permissionScope: TOOL_SCOPES.DOCUMENTS_READ,
    requiresAuth: true,
    timeout: 5000,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      return { owner: ctx.userId, summary: `Docs for ${ctx.userId}: ${args.query}` };
    }
  });

  reg.register({
    name: 'slow_tool',
    description: 'Simulates a slow operation that respects AbortSignal',
    permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
    requiresAuth: false,
    timeout: 10000,
    inputSchema: {
      type: 'object',
      properties: { delayMs: { type: 'number' } },
      required: ['delayMs'],
      additionalProperties: false
    },
    execute(args, ctx) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ result: 'finished' }), args.delayMs);
        ctx.signal.addEventListener(
          'abort',
          () => {
            slowAborted = true;
            clearTimeout(timer);
            const err = new Error('Aborted');
            err.code = 'TOOL_ABORTED';
            reject(err);
          },
          { once: true }
        );
      });
    }
  });

  return {
    reg,
    getEchoCount: () => echoCount,
    wasSlowAborted: () => slowAborted
  };
}

describe('Phase 4.4 — A. Centralized Execution Limits & Step/Tool Enforcement', () => {
  it('validates env configuration and falls back safely on invalid/negative/nonsensical values', () => {
    const limits = loadExecutionLimits({
      AGENT_MAX_STEPS: '-5',
      AGENT_MAX_TOOL_CALLS: 'not-a-number',
      AGENT_MAX_CALLS_PER_TOOL: '999',
      AGENT_MAX_WALL_CLOCK_MS: '0',
      AGENT_MAX_COST_USD: '-1.5',
      AGENT_UNKNOWN_PRICING_MAX_TOKENS: 'NaN'
    });

    assert.equal(limits.maxSteps, EXECUTION_LIMIT_DEFAULTS.maxSteps);
    assert.equal(limits.maxToolCalls, EXECUTION_LIMIT_DEFAULTS.maxToolCalls);
    assert.equal(limits.maxCallsPerTool, EXECUTION_LIMIT_DEFAULTS.maxCallsPerTool);
    assert.equal(limits.maxWallClockMs, EXECUTION_LIMIT_DEFAULTS.maxWallClockMs);
    assert.equal(limits.maxCostUsd, EXECUTION_LIMIT_DEFAULTS.maxCostUsd);
    assert.equal(limits.unknownPricingMaxTokens, EXECUTION_LIMIT_DEFAULTS.unknownPricingMaxTokens);
  });

  it('prevents caller overrides from increasing server-enforced limits while allowing tightening', () => {
    const serverLimits = loadExecutionLimits({
      AGENT_MAX_STEPS: '4',
      AGENT_MAX_TOOL_CALLS: '6',
      AGENT_MAX_WALL_CLOCK_MS: '15000',
      AGENT_MAX_COST_USD: '0.05'
    });

    const attemptedEscalation = clampExecutionLimits(
      { maxSteps: 99, maxToolCalls: 99, maxWallClockMs: 999999, maxCostUsd: 50 },
      serverLimits
    );
    assert.equal(attemptedEscalation.maxSteps, 4);
    assert.equal(attemptedEscalation.maxToolCalls, 6);
    assert.equal(attemptedEscalation.maxWallClockMs, 15000);
    assert.equal(attemptedEscalation.maxCostUsd, 0.05);

    const tightened = clampExecutionLimits(
      { maxSteps: 2, maxToolCalls: 3, maxWallClockMs: 5000, maxCostUsd: 0.01 },
      serverLimits
    );
    assert.equal(tightened.maxSteps, 2);
    assert.equal(tightened.maxToolCalls, 3);
    assert.equal(tightened.maxWallClockMs, 5000);
    assert.equal(tightened.maxCostUsd, 0.01);
  });

  it('enforces maxSteps and prevents runaway loops', async () => {
    const { reg } = makeTestRegistry();
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
        toolCalls: [{ id: 'tc1', name: 'echo_tool', arguments: { text: 'a' } }]
      },
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 },
        toolCalls: [{ id: 'tc2', name: 'echo_tool', arguments: { text: 'b' } }]
      },
      {
        text: 'Synthesized final answer after step limit.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 70, completionTokens: 25, totalTokens: 95 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      serverLimits: loadExecutionLimits({ AGENT_MAX_STEPS: '2', AGENT_MAX_TOOL_CALLS: '10' }),
      messages: [{ role: 'user', content: 'Loop test' }]
    });

    assert.equal(res.executionStatus, EXECUTION_STATUS.LIMIT_REACHED);
    assert.equal(res.terminationReason, 'max_steps_reached');
    assert.equal(res.executionStats.stepCount, 2);
    assert.equal(res.toolCallsExecuted.length, 2);
    assert.equal(res.text, 'Synthesized final answer after step limit.');
  });

  it('counts multiple tool calls in a single response individually and enforces maxToolCalls', async () => {
    const { reg, getEchoCount } = makeTestRegistry();
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
        toolCalls: [
          { id: 'tc1', name: 'echo_tool', arguments: { text: '1' } },
          { id: 'tc2', name: 'echo_tool', arguments: { text: '2' } },
          { id: 'tc3', name: 'echo_tool', arguments: { text: '3' } }
        ]
      },
      {
        text: 'Partial synthesis after tool cap.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      serverLimits: loadExecutionLimits({ AGENT_MAX_TOOL_CALLS: '2', AGENT_MAX_CALLS_PER_TOOL: '2' }),
      messages: [{ role: 'user', content: 'Run three calls' }]
    });

    // Only 2 executed; the 3rd was rejected and never executed!
    assert.equal(getEchoCount(), 2);
    assert.equal(res.executionStatus, EXECUTION_STATUS.LIMIT_REACHED);
    assert.equal(res.terminationReason, 'max_tool_calls_reached');
    assert.equal(res.toolTrace.length, 3);
    assert.equal(res.toolTrace[0].status, TOOL_TRACE_STATUS.SUCCEEDED);
    assert.equal(res.toolTrace[1].status, TOOL_TRACE_STATUS.SUCCEEDED);
    assert.equal(res.toolTrace[2].status, TOOL_TRACE_STATUS.REJECTED);
  });
});

describe('Phase 4.4 — B. Per-Request Allow-List & Permission Isolation', () => {
  it('excludes private tools for guests and rejects disallowed/unregistered tool calls', async () => {
    const { reg } = makeTestRegistry();
    const guestResolved = resolveAllowedTools({ registry: reg, userId: null, isGuest: true });
    assert.equal(guestResolved.allowedToolNames.has('echo_tool'), true);
    assert.equal(guestResolved.allowedToolNames.has('private_docs_tool'), false);

    // Caller trying to escalate guest via requestedAllowList cannot bypass permissions
    const escalated = resolveAllowedTools({
      registry: reg,
      userId: null,
      isGuest: true,
      requestedAllowList: ['private_docs_tool', 'nonexistent_tool']
    });
    assert.equal(escalated.allowedToolNames.size, 0);

    // Even if model hallucinates a call to private_docs_tool or unknown_tool, loop rejects without executing
    const auditRecorded = [];
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 30, completionTokens: 15, totalTokens: 45 },
        toolCalls: [
          { id: 'tc-priv', name: 'private_docs_tool', arguments: { query: 'secret' } },
          { id: 'tc-unk', name: 'unregistered_tool', arguments: {} }
        ]
      },
      {
        text: 'Handled safely.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 40, completionTokens: 15, totalTokens: 55 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async (entries) => { auditRecorded.push(...entries); } },
      executionRegistry: createActiveExecutionRegistry(),
      toolContext: { userId: null, isGuest: true },
      messages: [{ role: 'user', content: 'Read private docs' }]
    });

    assert.equal(res.toolTrace.length, 2);
    assert.equal(res.toolTrace[0].status, TOOL_TRACE_STATUS.REJECTED);
    assert.equal(res.toolTrace[0].errorCategory, 'TOOL_NOT_ALLOWED');
    assert.equal(res.toolTrace[1].status, TOOL_TRACE_STATUS.REJECTED);
    assert.equal(auditRecorded.length, 2);
    assert.equal(auditRecorded[0].status, TOOL_TRACE_STATUS.REJECTED);
  });

  it('allows authenticated users to run private_docs_tool strictly with their own server-side userId', async () => {
    const { reg } = makeTestRegistry();
    const userA = new mongoose.Types.ObjectId().toString();
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
        toolCalls: [{ id: 'tc-doc', name: 'private_docs_tool', arguments: { query: 'budget' } }]
      },
      {
        text: 'Here is your budget summary.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      toolContext: { userId: userA, isGuest: false },
      messages: [{ role: 'user', content: 'Check my docs' }]
    });

    assert.equal(res.executionStatus, EXECUTION_STATUS.COMPLETED);
    assert.equal(res.toolTrace[0].status, TOOL_TRACE_STATUS.SUCCEEDED);
    assert.ok(res.toolTrace[0].resultSummary.includes(userA));
  });
});

describe('Phase 4.4 — C. Wall-Clock Execution Budget', () => {
  it('aborts in-flight slow tool and stops scheduling new work when wall-clock deadline expires', async () => {
    const { reg, wasSlowAborted } = makeTestRegistry();
    const auditRecorded = [];
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        toolCalls: [
          { id: 'tc-slow', name: 'slow_tool', arguments: { delayMs: 5000 } },
          { id: 'tc-after', name: 'echo_tool', arguments: { text: 'should not run' } }
        ]
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async (entries) => { auditRecorded.push(...entries); } },
      executionRegistry: createActiveExecutionRegistry(),
      serverLimits: loadExecutionLimits({ AGENT_MAX_WALL_CLOCK_MS: '500', AGENT_MAX_TOOL_TIMEOUT_MS: '500' }),
      messages: [{ role: 'user', content: 'Run slow tool' }]
    });

    assert.equal(wasSlowAborted(), true);
    assert.equal(res.executionStatus, EXECUTION_STATUS.TIMED_OUT);
    assert.equal(res.terminationReason, 'wall_clock_budget_exceeded');
    assert.equal(res.toolTrace.length, 1); // Second tool never started!
    assert.equal(res.toolTrace[0].status, TOOL_TRACE_STATUS.TIMED_OUT);
    assert.equal(auditRecorded.length, 1);
    assert.equal(auditRecorded[0].status, TOOL_TRACE_STATUS.TIMED_OUT);
  });
});

describe('Phase 4.4 — D. Cost Budget & Honest Unknown Pricing', () => {
  it('calculates cost accurately for configured models and represents unknown pricing honestly as null', () => {
    const known = estimateUsageCost({
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 1_000_000, completionTokens: 500_000 }
    });
    assert.equal(known.known, true);
    assert.equal(known.estimatedCostUsd, 0.45); // 0.15 + 0.30

    const unknownModel = estimateUsageCost({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      usage: { promptTokens: 1000, completionTokens: 500 }
    });
    assert.equal(unknownModel.known, false);
    assert.equal(unknownModel.pricingKnown, false);
    assert.equal(unknownModel.estimatedCostUsd, null);

    const missingUsage = estimateUsageCost({
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: null
    });
    assert.equal(missingUsage.known, false);
    assert.equal(missingUsage.usageKnown, false);
    assert.equal(missingUsage.estimatedCostUsd, null);
  });

  it('stops additional provider calls when accumulated cost exceeds maxCostUsd', async () => {
    const { reg } = makeTestRegistry();
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        // 200k prompt ($0.03) + 100k completion ($0.06) = $0.09 > $0.05 budget
        usage: { promptTokens: 200_000, completionTokens: 100_000, totalTokens: 300_000 },
        toolCalls: [{ id: 'tc1', name: 'echo_tool', arguments: { text: 'hello' } }]
      },
      {
        text: 'Should NOT be called after cost exceeded',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      serverLimits: loadExecutionLimits({ AGENT_MAX_COST_USD: '0.05' }),
      messages: [{ role: 'user', content: 'Expensive call' }]
    });

    assert.equal(router.calls.length, 1); // Did NOT schedule a 2nd provider call
    assert.equal(res.executionStatus, EXECUTION_STATUS.LIMIT_REACHED);
    assert.equal(res.terminationReason, 'cost_budget_exceeded');
    assert.equal(res.costEstimate.known, true);
    assert.ok(res.costEstimate.estimatedCostUsd > 0.05);
  });

  it('enforces strictCostEnforcement when model pricing is unknown', async () => {
    const { reg } = makeTestRegistry();
    const router = makeFakeRouter([
      {
        text: '',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        toolCalls: [{ id: 'tc1', name: 'echo_tool', arguments: { text: 'hi' } }]
      },
      {
        text: 'Should not run under strict unknown pricing policy',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        toolCalls: []
      }
    ]);

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      serverLimits: loadExecutionLimits({ AGENT_STRICT_COST_ENFORCEMENT: 'true' }),
      messages: [{ role: 'user', content: 'Strict pricing test' }]
    });

    assert.equal(router.calls.length, 1);
    assert.equal(res.executionStatus, EXECUTION_STATUS.LIMIT_REACHED);
    assert.equal(res.terminationReason, 'unknown_cost_strict_limit');
    assert.equal(res.costEstimate.known, false);
    assert.equal(res.costEstimate.estimatedCostUsd, null);
  });
});

describe('Phase 4.4 — E. Ownership-Verified Cancellation & HTTP Endpoint', () => {
  it('enforces user ownership on cancellation, supports idempotent repeat cancels, and aborts in-flight tool', async () => {
    const execReg = createActiveExecutionRegistry();
    const userA = new mongoose.Types.ObjectId().toString();
    const userB = new mongoose.Types.ObjectId().toString();
    const ownerA = buildExecutionOwnerKey({ userId: userA, isGuest: false });
    const ownerB = buildExecutionOwnerKey({ userId: userB, isGuest: false });

    const { reg, wasSlowAborted } = makeTestRegistry();
    const auditRecorded = [];
    const execId = 'exec-cancel-test-1';

    const router = makeFakeRouter([
      {
        text: '',
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        toolCalls: [
          { id: 'tc-slow', name: 'slow_tool', arguments: { delayMs: 5000 } },
          { id: 'tc-never', name: 'echo_tool', arguments: { text: 'never' } }
        ]
      }
    ]);

    const loopPromise = runToolCallingLoop({
      router,
      registry: reg,
      auditRepo: { recordMany: async (entries) => { auditRecorded.push(...entries); } },
      executionRegistry: execReg,
      executionId: execId,
      toolContext: { userId: userA, isGuest: false },
      messages: [{ role: 'user', content: 'Slow work' }]
    });

    // Wait briefly so slow_tool is running
    await new Promise((r) => setTimeout(r, 40));

    // User B cannot cancel User A's execution
    const forbiddenRes = execReg.cancel({ executionId: execId, ownerKey: ownerB });
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.status, 'forbidden');

    // User A cancels their own execution
    const cancelRes = execReg.cancel({ executionId: execId, ownerKey: ownerA });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'cancelled');

    // Repeated cancellation is safe
    const repeatRes = execReg.cancel({ executionId: execId, ownerKey: ownerA });
    assert.equal(repeatRes.ok, true);
    assert.equal(repeatRes.status, 'already_cancelled');

    await assert.rejects(loopPromise, (err) => {
      assert.equal(err.executionStatus, EXECUTION_STATUS.CANCELLED);
      return true;
    });

    assert.equal(wasSlowAborted(), true);
    assert.equal(auditRecorded.length, 1);
    assert.equal(auditRecorded[0].status, TOOL_TRACE_STATUS.CANCELLED);
    // Cleaned up from active registry
    assert.equal(execReg.get(execId), null);
  });

  it('HTTP POST /api/chat/executions/:executionId/cancel rejects wrong user (403) and allows owner (200)', async () => {
    const userA = new mongoose.Types.ObjectId().toString();
    const userB = new mongoose.Types.ObjectId().toString();
    const ctx = createExecutionContext({
      executionId: 'http-cancel-exec-1',
      userId: userA,
      isGuest: false
    });
    activeExecutions.register(ctx);

    const app = express();
    app.use(express.json());
    // Minimal auth shim for isolated route test (matches requireAuth/optionalAuth req shape)
    app.use((req, _res, next) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader.startsWith('Bearer ')) {
        const decoded = jwt.verify(authHeader.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
        req.user = { id: decoded.sub, username: 'test', role: 'user' };
        req.isGuest = false;
      } else {
        req.isGuest = true;
        req.guestId = 'guest-test';
      }
      next();
    });
    // Mount only the cancel route handler behavior via a thin router wrapper using activeExecutions
    app.post('/api/chat/executions/:executionId/cancel', (req, res) => {
      const ownerKey = buildExecutionOwnerKey({
        userId: req.isGuest ? null : req.user?.id,
        guestId: req.isGuest ? req.guestId : null,
        isGuest: Boolean(req.isGuest)
      });
      const result = activeExecutions.cancel({
        executionId: req.params.executionId,
        ownerKey
      });
      if (result.status === 'forbidden') return res.status(403).json(result);
      if (result.status === 'not_found') return res.status(404).json(result);
      return res.json(result);
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const tokenA = jwt.sign({ sub: userA }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });
    const tokenB = jwt.sign({ sub: userB }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });

    try {
      const wrongUserRes = await fetch(`http://127.0.0.1:${port}/api/chat/executions/http-cancel-exec-1/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(wrongUserRes.status, 403);
      assert.equal(ctx.isCancelled(), false);

      const ownerRes = await fetch(`http://127.0.0.1:${port}/api/chat/executions/http-cancel-exec-1/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      assert.equal(ownerRes.status, 200);
      assert.equal(ctx.isCancelled(), true);
    } finally {
      ctx.cleanup();
      activeExecutions.unregister('http-cancel-exec-1');
      await new Promise((resolve) => server.close(resolve));
    }

    // Confirm chatRoutes exports a valid Express router with cancel & audit routes registered
    const routePaths = chatRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(routePaths.includes('/executions/:executionId/cancel'));
    assert.ok(routePaths.includes('/executions/:executionId/audit'));
  });
});

describe('Phase 4.4 — F. Audit Log Redaction & Summarization', () => {
  it('redacts API keys, tokens, passwords, and bearer secrets from argsSummary and resultSummary', () => {
    const argsSum = summarizeToolArgs({
      text: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.token',
      apiKey: 'sk-1234567890abcdef',
      password: 'superSecretPassword123'
    });
    assert.ok(!argsSum.includes('sk-1234567890abcdef'));
    assert.ok(!argsSum.includes('superSecretPassword123'));
    assert.ok(!argsSum.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(argsSum.includes('[REDACTED]'));

    const resSum = summarizeToolResult({
      success: true,
      data: {
        result: 'ok',
        token: 'ghp_1234567890abcdef123456'
      }
    });
    assert.ok(!resSum.includes('ghp_1234567890abcdef123456'));
  });
});

describe('Phase 4.4 — G. Frontend ToolCallTrace State, Cancellation & History Helpers', () => {
  it('updates tool trace in real time across multiple and repeated tool calls', () => {
    let trace = [];
    trace = applyProgressEventToTrace(trace, {
      type: 'tool_requested',
      toolCallId: 'call-1',
      toolName: 'calculate',
      description: 'Safe math evaluator',
      argsSummary: 'expression: "2+2"'
    });
    assert.equal(trace.length, 1);
    assert.equal(getStatusDisplay(trace[0].status).label, 'Pending');

    trace = applyProgressEventToTrace(trace, {
      type: 'tool_started',
      toolCallId: 'call-1',
      toolName: 'calculate'
    });
    assert.equal(getStatusDisplay(trace[0].status).label, 'Running');

    trace = applyProgressEventToTrace(trace, {
      type: 'tool_completed',
      toolCallId: 'call-1',
      toolName: 'calculate',
      durationMs: 14,
      resultSummary: 'Result: 4'
    });
    assert.equal(getStatusDisplay(trace[0].status).label, 'Completed');
    assert.equal(formatToolDuration(trace[0].durationMs), '14ms');

    // Repeated call to the same tool keeps its own entry via unique toolCallId
    trace = applyProgressEventToTrace(trace, {
      type: 'tool_completed',
      toolCallId: 'call-2',
      toolName: 'calculate',
      durationMs: 1250,
      resultSummary: 'Result: 8'
    });
    assert.equal(trace.length, 2);
    assert.equal(formatToolDuration(trace[1].durationMs), '1.25s');
  });

  it('marks running tools cancelled on execution_cancelled and preserves traces on message stop/reconcile', () => {
    let messages = [
      { id: 'u1', sender: 'user', message: 'Hi' },
      { id: 'a1', sender: 'robot', message: '__loading__', isStreaming: true }
    ];

    messages = applyExecutionProgressToMessages(messages, 'a1', {
      type: 'tool_started',
      toolCallId: 'c1',
      toolName: 'get_weather',
      argsSummary: 'location: "Pune"'
    });
    assert.equal(messages[1].toolTrace.length, 1);
    assert.equal(messages[1].toolTrace[0].status, 'running');

    const stopped = markMessageStopped(messages, 'a1');
    assert.equal(stopped.length, 2);
    assert.equal(stopped[1].stopped, true);
    assert.equal(stopped[1].executionStatus, 'cancelled');
    assert.equal(stopped[1].toolTrace[0].status, 'cancelled');

    // Historical trace normalization & reconciliation
    const normalized = normalizeToolTraceList([
      { toolCallId: 'h1', toolName: 'web_search', status: 'succeeded', durationMs: 320, resultSummary: 'Found 3 results' }
    ]);
    assert.equal(normalized.length, 1);
    const reconciled = reconcilePersistedMessages(
      [{ id: 'a-temp', sender: 'robot', message: '__loading__' }],
      {
        tempAssistantMsgId: 'a-temp',
        assistantMessage: { id: 'db-1', toolTrace: normalized, executionStatus: 'completed' },
        finalResponse: 'Done.'
      }
    );
    assert.equal(reconciled[0].id, 'db-1');
    assert.equal(reconciled[0].toolTrace.length, 1);
    assert.equal(reconciled[0].executionStatus, 'completed');
  });

  it('cancelActiveExecutionRequest sends POST with exact executionId and Bearer token', async () => {
    let captured = null;
    const res = await cancelActiveExecutionRequest({
      executionId: 'exec-xyz-99',
      token: 'jwt-abc',
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, executionId: 'exec-xyz-99', status: 'cancelled' })
        };
      }
    });

    assert.equal(captured.url, '/api/chat/executions/exec-xyz-99/cancel');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.headers.Authorization, 'Bearer jwt-abc');
    assert.equal(res.ok, true);
    assert.equal(res.status, 'cancelled');
  });
});
