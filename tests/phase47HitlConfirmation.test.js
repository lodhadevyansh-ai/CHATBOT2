import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';

import {
  toolRegistry,
  createToolRegistry,
  SIDE_EFFECT_LEVELS
} from '../server/tools/registry.js';
import { TOOL_SCOPES } from '../server/tools/permissions.js';
import {
  CONFIRMATION_STATES,
  computeCanonicalArgsHash,
  evaluateConfirmationPolicy,
  createConfirmationManager,
  confirmationManager
} from '../server/agents/confirmationPolicy.js';
import { runToolCallingLoop } from '../server/ai/toolCallLoop.js';
import { createActiveExecutionRegistry } from '../server/agents/activeExecutions.js';
import { config } from '../server/config/index.js';
import chatRoutes from '../server/routes/chat.js';
import {
  isConfirmationExpired,
  upsertConfirmation,
  submitConfirmationDecision,
  fetchExecutionConfirmations
} from '../src/utils/confirmationState.js';

function makeTestRegistryWithMockSideEffectTool() {
  const reg = createToolRegistry();
  let executedCount = 0;

  reg.register({
    name: 'mock_side_effect_action',
    description: 'Test-only mock side-effecting tool (never registered in production)',
    permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
    requiresAuth: true,
    sideEffectLevel: SIDE_EFFECT_LEVELS.SIDE_EFFECTING,
    confirmationDescription: 'Creates a simulated external change in tests only.',
    timeout: 5000,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        amount: { type: 'number' }
      },
      required: ['target'],
      additionalProperties: false
    },
    async execute(args) {
      executedCount += 1;
      return { simulated: true, target: args.target, count: executedCount };
    }
  });

  return { reg, getExecutedCount: () => executedCount };
}

describe('Phase 4.7 — A. Existing Production Tool Compatibility & Zero Real Side-Effecting Tools', () => {
  it('confirms zero production tools are side-effecting and existing read-only/local tools run without confirmation', async () => {
    const prodTools = toolRegistry.list();
    assert.ok(prodTools.length >= 13);

    for (const tool of prodTools) {
      assert.notEqual(
        tool.sideEffectLevel,
        SIDE_EFFECT_LEVELS.SIDE_EFFECTING,
        `Production tool "${tool.name}" must NOT be side-effecting in Phase 4.7`
      );
      assert.equal(tool.requiresConfirmation, false);
      assert.equal(evaluateConfirmationPolicy(tool).required, false);
    }

    // Existing local tool executes without confirmation
    const calcRes = await toolRegistry.execute('calculate', { expression: '6 * 7' }, { isGuest: true });
    assert.equal(calcRes.success, true);
    assert.equal(calcRes.data.result, 42);
  });
});

describe('Phase 4.7 — B. Confirmation Policy & Lifecycle States', () => {
  it('blocks side-effecting tool without approval, blocks unclassified tools, and handles approve/deny/expire/cancel', async () => {
    // Unknown/unclassified tool cannot bypass policy
    assert.equal(evaluateConfirmationPolicy(null).required, true);
    assert.equal(evaluateConfirmationPolicy({ name: 'unclassified' }).required, true);
    assert.equal(evaluateConfirmationPolicy({ name: 'x', sideEffectLevel: 'unknown' }).required, true);

    let now = 1_000_000;
    const auditLogs = [];
    const emitted = [];
    const manager = createConfirmationManager({
      ttlMs: 1000,
      nowFn: () => now,
      auditRepo: { recordMany: async (e) => auditLogs.push(...e) },
      onEvent: (name, payload) => emitted.push({ name, payload })
    });

    const { reg, getExecutedCount } = makeTestRegistryWithMockSideEffectTool();
    const userId = new mongoose.Types.ObjectId().toString();
    const tool = reg.get('mock_side_effect_action');

    // 1. Blocked without approval
    const blocked = await reg.execute(
      'mock_side_effect_action',
      { target: 'demo' },
      { userId, isGuest: false, executionId: 'ex-1', confirmationManager: manager }
    );
    assert.equal(blocked.success, false);
    assert.equal(blocked.error.code, 'CONFIRMATION_REQUIRED');
    assert.equal(getExecutedCount(), 0);

    // 2. Pending approval cannot execute until approved
    const req1 = manager.requestConfirmation({
      userId,
      conversationId: 'conv-1',
      executionId: 'ex-1',
      tool,
      args: { target: 'demo', amount: 5 }
    });
    assert.equal(req1.ok, true);
    assert.equal(req1.request.status, CONFIRMATION_STATES.PENDING);

    const stillBlocked = await reg.execute(
      'mock_side_effect_action',
      { target: 'demo', amount: 5 },
      {
        userId,
        isGuest: false,
        conversationId: 'conv-1',
        executionId: 'ex-1',
        confirmationManager: manager,
        approval: { approvalId: req1.request.approvalId, nonce: req1.nonce }
      }
    );
    assert.equal(stillBlocked.success, false);
    assert.equal(stillBlocked.error.code, 'CONFIRMATION_NOT_APPROVED');
    assert.equal(getExecutedCount(), 0);

    // 3. Denial prevents authorization
    const reqDeny = manager.requestConfirmation({ userId, executionId: 'ex-2', tool, args: { target: 'deny' } });
    const denied = manager.deny({ approvalId: reqDeny.request.approvalId, userId });
    assert.equal(denied.ok, true);
    assert.equal(denied.request.status, CONFIRMATION_STATES.DENIED);

    // 4. Expiration rejects approval and cannot be revived
    const reqExp = manager.requestConfirmation({ userId, executionId: 'ex-3', tool, args: { target: 'exp' } });
    now += 2000;
    const expApprove = manager.approve({ approvalId: reqExp.request.approvalId, userId });
    assert.equal(expApprove.ok, false);
    assert.equal(expApprove.code, 'CONFIRMATION_EXPIRED');

    // 5. Execution cancellation invalidates pending approval
    const reqCancel = manager.requestConfirmation({ userId, executionId: 'ex-4', tool, args: { target: 'cancel' } });
    const cancelledCount = manager.cancelForExecution('ex-4');
    assert.equal(cancelledCount, 1);
    assert.equal(manager.getStatusForUser({ approvalId: reqCancel.request.approvalId, userId }).request.status, CONFIRMATION_STATES.CANCELLED);
    assert.ok(emitted.some((e) => e.name === 'confirmation:cancelled'));
    assert.ok(auditLogs.length >= 4);
  });
});

describe('Phase 4.7 — C & D. Cryptographic Approval Binding, Replay & Concurrency', () => {
  it('verifies exact binding (args, tool, execution, conversation, user, scope, nonce) and rejects replay', async () => {
    const manager = createConfirmationManager({ auditRepo: { recordMany: async () => [] } });
    const { reg, getExecutedCount } = makeTestRegistryWithMockSideEffectTool();
    const userA = new mongoose.Types.ObjectId().toString();
    const userB = new mongoose.Types.ObjectId().toString();
    const tool = reg.get('mock_side_effect_action');

    // Canonical hash is independent of object key ordering
    assert.equal(
      computeCanonicalArgsHash({ target: 'x', amount: 10 }),
      computeCanonicalArgsHash({ amount: 10, target: 'x' })
    );

    const created = manager.requestConfirmation({
      userId: userA,
      conversationId: 'conv-A',
      executionId: 'exec-A',
      tool,
      args: { target: 'invoice-1', amount: 10 }
    });
    const approved = manager.approve({ approvalId: created.request.approvalId, userId: userA });
    assert.equal(approved.ok, true);

    // Concurrent/duplicate approve or deny after APPROVED is rejected cleanly
    assert.equal(manager.approve({ approvalId: created.request.approvalId, userId: userA }).ok, false);
    assert.equal(manager.deny({ approvalId: created.request.approvalId, userId: userA }).ok, false);

    const baseCtx = {
      approvalId: created.request.approvalId,
      nonce: created.nonce,
      userId: userA,
      conversationId: 'conv-A',
      executionId: 'exec-A',
      toolName: 'mock_side_effect_action',
      permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
      args: { target: 'invoice-1', amount: 10 }
    };

    // Any single field mutation invalidates approval without consuming it
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, args: { target: 'invoice-1', amount: 99 } }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, toolName: 'other_tool' }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, executionId: 'exec-OTHER' }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, conversationId: 'conv-OTHER' }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, userId: userB }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, permissionScope: 'other:scope' }).valid, false);
    assert.equal(manager.verifyAndConsumeApproval({ ...baseCtx, nonce: 'wrong-nonce' }).valid, false);

    // Exact match succeeds ONCE through executeTool
    const okExec = await reg.execute(
      'mock_side_effect_action',
      { amount: 10, target: 'invoice-1' },
      {
        userId: userA,
        isGuest: false,
        conversationId: 'conv-A',
        executionId: 'exec-A',
        confirmationManager: manager,
        approval: { approvalId: created.request.approvalId, nonce: created.nonce }
      }
    );
    assert.equal(okExec.success, true);
    assert.equal(getExecutedCount(), 1);

    // Replaying the same approval is strictly rejected!
    const replayExec = await reg.execute(
      'mock_side_effect_action',
      { target: 'invoice-1', amount: 10 },
      {
        userId: userA,
        isGuest: false,
        conversationId: 'conv-A',
        executionId: 'exec-A',
        confirmationManager: manager,
        approval: { approvalId: created.request.approvalId, nonce: created.nonce }
      }
    );
    assert.equal(replayExec.success, false);
    assert.equal(replayExec.error.code, 'APPROVAL_REPLAY_REJECTED');
    assert.equal(getExecutedCount(), 1);
  });

  it('prevents provider retries in runToolCallingLoop from bypassing confirmation and never counts pending as success', async () => {
    const manager = createConfirmationManager({ auditRepo: { recordMany: async () => [] } });
    const { reg, getExecutedCount } = makeTestRegistryWithMockSideEffectTool();
    const userId = new mongoose.Types.ObjectId().toString();
    const confEvents = [];

    let round = 0;
    const router = {
      async routeAndGenerate() {
        round += 1;
        if (round <= 2) {
          // Model retries the side-effecting tool call twice
          return {
            text: '',
            provider: 'openai',
            model: 'gpt-4o-mini',
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            toolCalls: [{ id: `tc-${round}`, name: 'mock_side_effect_action', arguments: { target: 't1' } }]
          };
        }
        return {
          text: 'Waiting for your explicit approval before taking action.',
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 30, completionTokens: 15, totalTokens: 45 },
          toolCalls: []
        };
      }
    };

    const res = await runToolCallingLoop({
      router,
      registry: reg,
      confirmations: manager,
      auditRepo: { recordMany: async () => [] },
      executionRegistry: createActiveExecutionRegistry(),
      toolContext: { userId, isGuest: false, conversationId: 'conv-1' },
      messages: [{ role: 'user', content: 'Do side effect' }],
      onConfirmationEvent: (name, payload) => confEvents.push({ name, payload })
    });

    assert.equal(getExecutedCount(), 0);
    assert.equal(confEvents.length, 2);
    assert.equal(res.toolCallsExecuted.every((t) => t.success === false && t.errorCode === 'CONFIRMATION_REQUIRED'), true);
  });
});

describe('Phase 4.7 — E & F. Backend API Authorization & Frontend State Helpers', () => {
  it('registers authenticated confirmation routes and enforces strict user ownership (401/403/200)', async () => {
    const routePaths = chatRoutes.stack.filter((l) => l.route).map((l) => l.route.path);
    assert.ok(routePaths.includes('/executions/:executionId/confirmations'));
    assert.ok(routePaths.includes('/confirmations/:approvalId'));
    assert.ok(routePaths.includes('/confirmations/:approvalId/approve'));
    assert.ok(routePaths.includes('/confirmations/:approvalId/deny'));

    const userA = new mongoose.Types.ObjectId().toString();
    const userB = new mongoose.Types.ObjectId().toString();
    const { reg } = makeTestRegistryWithMockSideEffectTool();
    const created = confirmationManager.requestConfirmation({
      userId: userA,
      conversationId: 'conv-http',
      executionId: 'exec-http-1',
      tool: reg.get('mock_side_effect_action'),
      args: { target: 'demo' }
    });

    // Isolated Express test using the real confirmationManager logic + JWT auth check
    const app = express();
    app.use(express.json());
    const authMw = (req, res, next) => {
      const h = req.headers.authorization || '';
      if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'Auth required' });
      const dec = jwt.verify(h.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
      req.user = { id: dec.sub };
      next();
    };
    app.get('/api/chat/confirmations/:approvalId', authMw, (req, res) => {
      const r = confirmationManager.getStatusForUser({ approvalId: req.params.approvalId, userId: req.user.id });
      return res.status(r.statusCode).json(r.ok ? { confirmation: r.request } : { error: r.message });
    });
    app.post('/api/chat/confirmations/:approvalId/approve', authMw, (req, res) => {
      const r = confirmationManager.approve({ approvalId: req.params.approvalId, userId: req.user.id });
      return res.status(r.statusCode).json(r.ok ? { ok: true, confirmation: r.request } : { error: r.message });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const tokenA = jwt.sign({ sub: userA }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });
    const tokenB = jwt.sign({ sub: userB }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`http://127.0.0.1:${port}/api/chat/confirmations/${created.request.approvalId}/approve`, { method: 'POST' });
      assert.equal(unauth.status, 401);

      // User B inspecting or approving User A's request -> 403
      const inspectB = await fetch(`http://127.0.0.1:${port}/api/chat/confirmations/${created.request.approvalId}`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(inspectB.status, 403);

      const approveB = await fetch(`http://127.0.0.1:${port}/api/chat/confirmations/${created.request.approvalId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(approveB.status, 403);

      // User A approves -> 200
      const approveA = await fetch(`http://127.0.0.1:${port}/api/chat/confirmations/${created.request.approvalId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      assert.equal(approveA.status, 200);
      const body = await approveA.json();
      assert.equal(body.confirmation.status, 'APPROVED');
    } finally {
      confirmationManager.clear();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('frontend helpers prevent terminal regression, detect expiration, submit decisions, and recover on reconnect', async () => {
    let list = upsertConfirmation([], {
      approvalId: 'ap-1',
      toolName: 'mock_tool',
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal(isConfirmationExpired(list[0]), false);

    list = upsertConfirmation(list, { approvalId: 'ap-1', status: 'APPROVED' });
    // Stale out-of-order PENDING event must NOT overwrite APPROVED
    list = upsertConfirmation(list, { approvalId: 'ap-1', status: 'PENDING' });
    assert.equal(list[0].status, 'APPROVED');

    assert.equal(
      isConfirmationExpired({ status: 'PENDING', expiresAt: new Date(Date.now() - 1000).toISOString() }),
      true
    );

    const decisionRes = await submitConfirmationDecision({
      approvalId: 'ap-1',
      decision: 'deny',
      token: 'jwt-1',
      fetchImpl: async (url, init) => {
        assert.equal(url, '/api/chat/confirmations/ap-1/deny');
        assert.equal(init.method, 'POST');
        return { ok: true, status: 200, json: async () => ({ confirmation: { approvalId: 'ap-1', status: 'DENIED' } }) };
      }
    });
    assert.equal(decisionRes.ok, true);
    assert.equal(decisionRes.confirmation.status, 'DENIED');

    const recovered = await fetchExecutionConfirmations({
      executionId: 'ex-1',
      token: 'jwt-1',
      fetchImpl: async () => ({ ok: true, json: async () => ({ confirmations: [{ approvalId: 'ap-2', status: 'PENDING' }] }) })
    });
    assert.equal(recovered.length, 1);
  });
});
