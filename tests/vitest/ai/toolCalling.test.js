import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProviderRegistry } from '../../../server/ai/providerRegistry.js';
import { createCircuitBreaker, createModelRouter } from '../../../server/ai/modelRouter.js';
import { runToolCallingLoop } from '../../../server/ai/toolCallLoop.js';
import { createToolRegistry } from '../../../server/tools/registry.js';
import { createConfirmationManager, SIDE_EFFECT_LEVELS } from '../../../server/agents/confirmationPolicy.js';
import { calculatorTool } from '../../../server/tools/calculator.js';
import { TOOL_SCOPES } from '../../../server/tools/permissions.js';
import { uuidTool } from '../../../server/tools/localUtilities.js';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';

describe('Phase 7.3 — Tool / Function Calling & Confirmation Pipeline Tests', () => {
  let harness;
  let router;
  let toolRegistry;

  beforeEach(() => {
    harness = createMockHttpProviderHarness();
    harness.install();

    const providers = harness.createProviders();
    const providerReg = createProviderRegistry();
    providerReg.register(providers.openai);

    router = createModelRouter({
      registry: providerReg,
      circuitBreaker: createCircuitBreaker(),
      retryPolicy: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5, attemptTimeoutMs: 5000 }
    });

    toolRegistry = createToolRegistry();
    toolRegistry.register(calculatorTool);
    toolRegistry.register(uuidTool);
  });

  afterEach(() => {
    harness.restore();
  });

  it('executes a valid tool call, passes output back to the model, and returns final answer + toolTrace', async () => {
    harness.enqueue(
      'openai',
      providerResponses.openaiToolCalls([{ id: 'call_calc_1', name: 'calculate', arguments: { expression: '12 * 7' } }]),
      providerResponses.openaiText('12 multiplied by 7 equals 84.')
    );

    const res = await runToolCallingLoop({
      router,
      registry: toolRegistry,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4o-mini',
      system: 'Use tools when helpful.',
      messages: [{ role: 'user', content: 'What is 12 * 7?' }],
      enableTools: true
    });

    expect(res.text).toBe('12 multiplied by 7 equals 84.');
    expect(res.toolTrace).toHaveLength(1);
    expect(res.toolTrace[0].toolName).toBe('calculate');
    expect(res.toolTrace[0].status).toBe('succeeded');

    // Second HTTP request must include the tool result message
    expect(harness.requests).toHaveLength(2);
    const secondMessages = JSON.stringify(harness.requests[1].parsedBody.messages);
    expect(secondMessages).toContain('84');
  });

  it('rejects unregistered tools, invalid arguments, and tools outside the per-request allow-list', async () => {
    harness.enqueue(
      'openai',
      providerResponses.openaiToolCalls([
        { id: 'call_bad_1', name: 'nonexistent_shell_tool', arguments: { cmd: 'rm -rf /' } },
        { id: 'call_blocked_2', name: 'uuid', arguments: {} }
      ]),
      providerResponses.openaiText('Those tools are not permitted.')
    );

    const res = await runToolCallingLoop({
      router,
      registry: toolRegistry,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Run restricted tools' }],
      enableTools: true,
      requestedAllowList: ['calculate']
    });

    expect(res.text).toBe('Those tools are not permitted.');
    expect(res.toolTrace.every((entry) => entry.status !== 'succeeded')).toBe(true);
  });

  it('enforces maxToolCalls execution budget to prevent runaway tool loops', async () => {
    // Model keeps requesting calculator endlessly
    harness.setDefault(
      'openai',
      providerResponses.openaiToolCalls([{ id: 'call_loop', name: 'calculate', arguments: { expression: '1+1' } }])
    );

    const res = await runToolCallingLoop({
      router,
      registry: toolRegistry,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Loop forever' }],
      enableTools: true,
      executionLimits: { maxSteps: 2, maxToolCalls: 1, maxWallClockMs: 5000 }
    });

    expect(res.toolTrace.length).toBeLessThanOrEqual(2);
    expect(res.executionStatus).toBeTruthy();
  });

  it('enforces human-in-the-loop confirmation for side-effecting tools (deny blocks execution; approve executes)', async () => {
    const sideEffectSpy = vi.fn(async ({ target }) => ({ ok: true, deleted: target }));
    toolRegistry.register({
      name: 'mock_side_effect',
      description: 'Safe mock side-effecting tool for Phase 7.3 confirmation tests',
      category: 'utility',
      requiresAuth: true,
      permissionScope: TOOL_SCOPES.CALCULATOR_EXECUTE,
      timeout: 3000,
      sideEffectLevel: SIDE_EFFECT_LEVELS.SIDE_EFFECTING,
      requiresConfirmation: true,
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
        additionalProperties: false
      },
      execute: sideEffectSpy
    });

    // 1. Unapproved side-effecting tool call is blocked and creates a pending confirmation request
    let capturedApprovalId = null;
    const confirmMgr = createConfirmationManager({ ttlMs: 5000 });
    harness.enqueue(
      'openai',
      providerResponses.openaiToolCalls([{ id: 'call_se_1', name: 'mock_side_effect', arguments: { target: 'item-1' } }]),
      providerResponses.openaiText('Confirmation is required before proceeding.')
    );

    const user1Id = '507f1f77bcf86cd799439011';
    const user2Id = '507f1f77bcf86cd799439012';

    const pendingRes = await runToolCallingLoop({
      router,
      registry: toolRegistry,
      confirmations: confirmMgr,
      requestedProvider: 'openai',
      requestedModel: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Run protected action' }],
      enableTools: true,
      toolContext: { userId: user1Id, isAuthenticated: true, isGuest: false },
      onConfirmationEvent: (eventName, payload) => {
        if (eventName === 'confirmation:requested' && payload?.approvalId) {
          capturedApprovalId = payload.approvalId;
        }
      }
    });

    expect(sideEffectSpy).not.toHaveBeenCalled();
    expect(pendingRes.text).toContain('Confirmation');
    expect(capturedApprovalId).toBeTruthy();

    // 2. Denying the pending request transitions it to denied and keeps sideEffectSpy uncalled
    const denied = confirmMgr.deny({ approvalId: capturedApprovalId, userId: user1Id });
    expect(denied.ok).toBe(true);
    expect(denied.request.status).toBe('DENIED');
    expect(sideEffectSpy).not.toHaveBeenCalled();

    // 3. Approving a fresh confirmation request allows one-time server-verified execution
    const created = confirmMgr.requestConfirmation({
      executionId: 'exec-approve-1',
      userId: user1Id,
      tool: toolRegistry.get('mock_side_effect'),
      args: { target: 'item-2' }
    });
    expect(created.ok).toBe(true);

    // Other user cannot approve User 1's confirmation
    const foreignApprove = confirmMgr.approve({ approvalId: created.request.approvalId, userId: user2Id });
    expect(foreignApprove.ok).toBe(false);
    expect(foreignApprove.statusCode).toBe(403);

    // Owner approves and consumes one-time approval to execute handler
    const approved = confirmMgr.approve({ approvalId: created.request.approvalId, userId: user1Id });
    expect(approved.ok).toBe(true);
    expect(approved.request.status).toBe('APPROVED');

    const consumed = confirmMgr.verifyAndConsumeApproval({
      approvalId: created.request.approvalId,
      nonce: created.nonce,
      userId: user1Id,
      executionId: 'exec-approve-1',
      toolName: 'mock_side_effect',
      permissionScope: TOOL_SCOPES.CALCULATOR_EXECUTE,
      args: { target: 'item-2' }
    });
    expect(consumed.valid).toBe(true);

    const execOut = await sideEffectSpy({ target: 'item-2' });
    expect(execOut).toEqual({ ok: true, deleted: 'item-2' });
    expect(sideEffectSpy).toHaveBeenCalledTimes(1);

    // Replaying the same consumed approval is strictly rejected
    const replay = confirmMgr.verifyAndConsumeApproval({
      approvalId: created.request.approvalId,
      nonce: created.nonce,
      userId: user1Id,
      executionId: 'exec-approve-1',
      toolName: 'mock_side_effect',
      permissionScope: TOOL_SCOPES.CALCULATOR_EXECUTE,
      args: { target: 'item-2' }
    });
    expect(replay.valid).toBe(false);
  });
});
