import { toolRegistry as defaultToolRegistry } from '../tools/registry.js';
import { validateToolArgs } from '../tools/validateToolArgs.js';
import { modelRouter as defaultModelRouter } from './modelRouter.js';
import { ToolExecutionLogRepo as defaultAuditRepo } from '../repositories/ToolExecutionLogRepo.js';
import { activeExecutions as defaultActiveExecutions } from '../agents/activeExecutions.js';
import {
  evaluateConfirmationPolicy,
  confirmationManager as defaultConfirmationManager
} from '../agents/confirmationPolicy.js';
import { loadExecutionLimits } from '../agents/limits.js';
import {
  EXECUTION_STATUS,
  TOOL_TRACE_STATUS,
  createExecutionContext,
  resolveAllowedTools,
  summarizeToolArgs,
  summarizeToolResult
} from '../agents/executionContext.js';

/**
 * Phase 4.3 + 4.4: Model-Driven Structured Function-Calling Loop with Execution Controls
 *
 * Enforces server-side:
 * - Maximum reasoning steps (`maxSteps`)
 * - Maximum total tool calls (`maxToolCalls`) & per-tool call limits (`maxCallsPerTool`)
 * - Per-request tool allow-list derived from Phase 4.1 registry + user/guest scopes
 * - Hard total wall-clock execution budget (`maxWallClockMs`) with AbortSignal propagation
 * - Cost budget (`maxCostUsd`) & honest unknown-pricing/missing-usage handling
 * - Ownership-verified explicit cancellation (`activeExecutions`)
 * - Structured, secret-redacted audit logging (`ToolExecutionLogRepo`)
 * - Real-time per-user progress events (`onEvent`)
 */

export const DEFAULT_MAX_TOOL_ROUNDS = 5;

function sumNullableUsage(acc, next) {
  if (!next || typeof next !== 'object') return acc;
  const add = (a, b) => {
    const aNum = typeof a === 'number' && Number.isFinite(a) ? a : null;
    const bNum = typeof b === 'number' && Number.isFinite(b) ? b : null;
    if (aNum === null && bNum === null) return null;
    return (aNum || 0) + (bNum || 0);
  };
  return {
    promptTokens: add(acc?.promptTokens, next.promptTokens),
    completionTokens: add(acc?.completionTokens, next.completionTokens),
    totalTokens: add(acc?.totalTokens, next.totalTokens)
  };
}

function buildLimitNotice(reason, customMessage = null) {
  if (customMessage) return customMessage;
  switch (reason) {
    case 'max_steps_reached':
      return 'Execution stopped because the maximum number of reasoning steps was reached.';
    case 'max_tool_calls_reached':
      return 'Execution stopped because the maximum number of tool calls was reached.';
    case 'max_per_tool_calls_reached':
      return 'Execution stopped because the per-tool call limit was reached.';
    case 'cost_budget_exceeded':
      return 'Execution stopped because the configured cost budget was reached.';
    case 'unknown_cost_strict_limit':
      return 'Execution stopped because strict cost enforcement requires known model pricing and usage.';
    case 'unknown_pricing_token_ceiling':
      return 'Execution stopped because the token ceiling for models without configured pricing was reached.';
    case 'wall_clock_budget_exceeded':
      return 'Execution timed out after reaching the maximum allowed duration.';
    default:
      return 'Execution stopped due to a server-enforced safety limit.';
  }
}

function mapExecErrorToTraceStatus(execResult, ctx) {
  if (execResult?.success) return TOOL_TRACE_STATUS.SUCCEEDED;
  const code = execResult?.error?.code || '';
  if (code === 'TOOL_TIMEOUT') return TOOL_TRACE_STATUS.TIMED_OUT;
  if (code === 'TOOL_ABORTED') {
    return ctx.isTimedOut() ? TOOL_TRACE_STATUS.TIMED_OUT : TOOL_TRACE_STATUS.CANCELLED;
  }
  if (code === 'PERMISSION_DENIED' || code === 'UNKNOWN_TOOL' || code === 'TOOL_NOT_ALLOWED') {
    return TOOL_TRACE_STATUS.REJECTED;
  }
  return TOOL_TRACE_STATUS.FAILED;
}

/**
 * Executes the structured function-calling loop with full Phase 4.4 execution controls.
 */
export async function runToolCallingLoop({
  router = defaultModelRouter,
  registry = defaultToolRegistry,
  auditRepo = defaultAuditRepo,
  executionRegistry = defaultActiveExecutions,
  confirmations = defaultConfirmationManager,
  requestedModel = 'auto',
  requestedProvider = null,
  system = '',
  messages = [],
  images = [],
  toolContext = {},
  enableTools = true,
  stream = false,
  onToken = null,
  signal = null,
  estimatedTokens = 0,
  maxRounds = null,
  executionId = undefined,
  executionLimits = null,
  serverLimits = loadExecutionLimits(),
  profileAllowList = null,
  requestedAllowList = null,
  onEvent = null,
  onConfirmationEvent = null,
  modelConfig = null,
  nowFn = () => Date.now()
} = {}) {
  // Backward compatibility: if caller passed `maxRounds`, treat it as a narrowing override on `maxSteps`
  const mergedLimitOverrides = {
    ...(executionLimits && typeof executionLimits === 'object' ? executionLimits : {}),
    ...(Number.isInteger(maxRounds) ? { maxSteps: maxRounds } : {})
  };

  // Combine server-side global allow-list and server-side agent profile allow-list via intersection
  let effectiveServerAllowList = serverLimits?.serverToolAllowList || null;
  if (Array.isArray(profileAllowList)) {
    const profileSet = new Set(profileAllowList.map((n) => String(n).trim()).filter(Boolean));
    effectiveServerAllowList = effectiveServerAllowList
      ? effectiveServerAllowList.filter((n) => profileSet.has(n))
      : Array.from(profileSet);
  }

  const { allowedToolNames, toolDefinitions } = enableTools && registry
    ? resolveAllowedTools({
        registry,
        userId: toolContext?.userId || null,
        isGuest: Boolean(toolContext?.isGuest || !toolContext?.userId),
        grantedScopes: toolContext?.grantedScopes || null,
        serverAllowList: effectiveServerAllowList,
        requestedAllowList
      })
    : { allowedToolNames: new Set(), toolDefinitions: [] };

  const ctx = createExecutionContext({
    ...(executionId ? { executionId } : {}),
    userId: toolContext?.userId || null,
    guestId: toolContext?.guestId || null,
    isGuest: Boolean(toolContext?.isGuest || !toolContext?.userId),
    conversationId: toolContext?.conversationId || null,
    requestedProvider,
    requestedModel,
    limits: mergedLimitOverrides,
    serverLimits,
    allowedToolNames,
    externalSignal: signal,
    modelConfig,
    onEvent,
    nowFn
  });

  if (executionRegistry && typeof executionRegistry.register === 'function') {
    executionRegistry.register(ctx);
  }

  ctx.emitEvent('execution_started', {
    status: EXECUTION_STATUS.RUNNING,
    requestedProvider: requestedProvider || null,
    requestedModel: requestedModel || 'auto',
    allowedToolsCount: toolDefinitions.length
  });

  const workingMessages = Array.isArray(messages) ? [...messages] : [];
  let pinnedProvider = requestedProvider || null;
  let pinnedModel = requestedModel || 'auto';
  let cumulativeUsage = { promptTokens: null, completionTokens: null, totalTokens: null };
  let firstFallbackFrom = null;
  const executedTools = [];
  let lastModelRes = null;
  let limitReachedReason = null;
  let limitReachedMessage = null;

  const persistAuditLogs = async () => {
    const snap = ctx.getSnapshot();
    if (auditRepo && typeof auditRepo.recordMany === 'function' && snap.auditEntries.length > 0) {
      await auditRepo.recordMany(snap.auditEntries);
    }
  };

  const buildFinalReturn = (baseRes, finalStatus, finalReason = null) => {
    const snap = ctx.finalize(finalStatus, finalReason);
    ctx.emitEvent('execution_completed', {
      status: snap.status,
      terminationReason: snap.terminationReason,
      elapsedMs: snap.elapsedMs,
      stepCount: snap.stepCount,
      toolCallCount: snap.toolCallCount,
      cost: snap.cost
    });
    return {
      ...(baseRes || {}),
      provider: baseRes?.provider || snap.provider || pinnedProvider || null,
      model: baseRes?.model || snap.model || pinnedModel || null,
      usage: cumulativeUsage,
      fallbackFrom: firstFallbackFrom || baseRes?.fallbackFrom || null,
      toolCallsExecuted: executedTools,
      executionId: snap.executionId,
      executionStatus: snap.status,
      terminationReason: snap.terminationReason,
      costEstimate: snap.cost,
      toolTrace: snap.toolTrace,
      executionStats: {
        elapsedMs: snap.elapsedMs,
        stepCount: snap.stepCount,
        toolCallCount: snap.toolCallCount
      },
      ...(snap.status === EXECUTION_STATUS.LIMIT_REACHED ? { limitReached: true } : {}),
      ...(snap.terminationReason === 'max_steps_reached' ? { maxToolRoundsReached: true } : {})
    };
  };

  try {
    while (true) {
      const stepGate = ctx.canStartStep();
      if (!stepGate.ok) {
        if (stepGate.status === EXECUTION_STATUS.CANCELLED) {
          const abortErr = new Error('Execution cancelled by user.');
          abortErr.code = 'ABORTED';
          abortErr.callerAborted = true;
          abortErr.executionId = ctx.executionId;
          abortErr.executionStatus = EXECUTION_STATUS.CANCELLED;
          abortErr.terminationReason = stepGate.reason;
          abortErr.toolTrace = ctx.getSnapshot().toolTrace;
          throw abortErr;
        }
        if (stepGate.status === EXECUTION_STATUS.TIMED_OUT) {
          limitReachedReason = stepGate.reason;
          limitReachedMessage = buildLimitNotice(stepGate.reason);
          break;
        }
        // Step or cost limit reached
        limitReachedReason = stepGate.reason;
        limitReachedMessage = stepGate.message || buildLimitNotice(stepGate.reason);
        ctx.markLimitReached(stepGate.reason);
        break;
      }

      const currentStep = ctx.incrementStep();
      ctx.emitEvent('model_processing', {
        step: currentStep,
        provider: pinnedProvider,
        model: pinnedModel
      });

      const res = await router.routeAndGenerate({
        requestedModel: pinnedModel,
        requestedProvider: pinnedProvider,
        system,
        messages: workingMessages,
        images: currentStep === 1 ? images : [],
        tools: toolDefinitions.length > 0 ? toolDefinitions : null,
        stream,
        onToken,
        signal: ctx.signal,
        estimatedTokens
      });

      lastModelRes = res;
      cumulativeUsage = sumNullableUsage(cumulativeUsage, res?.usage);
      if (!firstFallbackFrom && res?.fallbackFrom) {
        firstFallbackFrom = res.fallbackFrom;
      }

      ctx.recordModelUsage({
        provider: res?.provider || pinnedProvider,
        model: res?.model || pinnedModel,
        usage: res?.usage || null
      });

      // Check cancellation / timeout right after provider call returns
      if (ctx.isCancelled()) {
        const abortErr = new Error('Execution cancelled by user.');
        abortErr.code = 'ABORTED';
        abortErr.callerAborted = true;
        abortErr.executionId = ctx.executionId;
        abortErr.executionStatus = EXECUTION_STATUS.CANCELLED;
        abortErr.terminationReason = ctx.getTerminationReason();
        abortErr.toolTrace = ctx.getSnapshot().toolTrace;
        throw abortErr;
      }
      if (ctx.isTimedOut()) {
        limitReachedReason = 'wall_clock_budget_exceeded';
        limitReachedMessage = buildLimitNotice('wall_clock_budget_exceeded');
        break;
      }

      const toolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
      if (toolCalls.length === 0) {
        const output = buildFinalReturn(res, EXECUTION_STATUS.COMPLETED, null);
        await persistAuditLogs();
        return output;
      }

      // Pin subsequent rounds to the exact provider & model that initiated the tool calls
      pinnedProvider = res.provider || pinnedProvider;
      pinnedModel = res.model || pinnedModel;

      workingMessages.push({
        role: 'assistant',
        content: typeof res.text === 'string' ? res.text : '',
        toolCalls
      });

      let stopAfterToolBatch = false;

      for (const tc of toolCalls) {
        const toolName = typeof tc.name === 'string' ? tc.name.trim() : '';
        const registeredTool = registry && typeof registry.get === 'function' ? registry.get(toolName) : null;
        const toolDesc = registeredTool?.description || '';
        const argsSummary = tc.parseError ? '' : summarizeToolArgs(tc.arguments);
        const toolCallId = tc.id || `${toolName || 'tool'}_${Date.now()}_${executedTools.length + 1}`;
        const toolStartDate = new Date(nowFn());

        ctx.emitEvent('tool_requested', {
          toolCallId,
          toolName,
          description: toolDesc,
          argsSummary,
          status: TOOL_TRACE_STATUS.REQUESTED
        });

        // 1. Check cancellation / wall-clock / allow-list / maxToolCalls / maxCallsPerTool BEFORE execution
        const toolGate = ctx.canStartToolCall(toolName);
        if (!toolGate.ok) {
          const entryStatus =
            toolGate.status === EXECUTION_STATUS.CANCELLED
              ? TOOL_TRACE_STATUS.CANCELLED
              : toolGate.status === EXECUTION_STATUS.TIMED_OUT
                ? TOOL_TRACE_STATUS.TIMED_OUT
                : TOOL_TRACE_STATUS.REJECTED;
          const errorCode =
            toolGate.code === 'TOOL_NOT_ALLOWED' && !registeredTool
              ? 'UNKNOWN_TOOL'
              : (toolGate.code || (toolGate.status === EXECUTION_STATUS.TIMED_OUT ? 'EXECUTION_TIMEOUT' : 'TOOL_REJECTED'));
          const errMsg =
            errorCode === 'UNKNOWN_TOOL'
              ? `Unknown tool "${toolName}".`
              : (toolGate.message || buildLimitNotice(toolGate.reason));

          ctx.addToolTraceEntry({
            toolCallId,
            toolName,
            description: toolDesc,
            status: entryStatus,
            argsSummary,
            resultSummary: errMsg,
            durationMs: 0,
            errorCategory: errorCode,
            errorMessage: errMsg,
            terminationReason: toolGate.reason,
            startedAt: toolStartDate,
            completedAt: new Date(nowFn())
          });

          ctx.emitEvent('tool_failed', {
            toolCallId,
            toolName,
            description: toolDesc,
            status: entryStatus,
            durationMs: 0,
            argsSummary,
            errorCategory: errorCode,
            errorMessage: errMsg
          });

          executedTools.push({
            id: toolCallId,
            name: toolName,
            success: false,
            status: entryStatus,
            errorCode
          });

          workingMessages.push({
            role: 'tool',
            toolCallId,
            name: toolName,
            content: JSON.stringify({
              success: false,
              toolName,
              error: { code: errorCode, message: errMsg }
            })
          });

          if (toolGate.status === EXECUTION_STATUS.CANCELLED) {
            const abortErr = new Error('Execution cancelled by user.');
            abortErr.code = 'ABORTED';
            abortErr.callerAborted = true;
            abortErr.executionId = ctx.executionId;
            abortErr.executionStatus = EXECUTION_STATUS.CANCELLED;
            abortErr.terminationReason = toolGate.reason;
            abortErr.toolTrace = ctx.getSnapshot().toolTrace;
            throw abortErr;
          }

          if (toolGate.status === EXECUTION_STATUS.TIMED_OUT) {
            limitReachedReason = 'wall_clock_budget_exceeded';
            limitReachedMessage = buildLimitNotice('wall_clock_budget_exceeded');
            stopAfterToolBatch = true;
            break;
          }

          if (
            toolGate.reason === 'max_tool_calls_reached' ||
            toolGate.reason === 'max_per_tool_calls_reached'
          ) {
            limitReachedReason = toolGate.reason;
            limitReachedMessage = errMsg;
            ctx.markLimitReached(toolGate.reason);
            stopAfterToolBatch = true;
            break;
          }

          // For allow-list / unregistered tool rejection: do NOT execute, return structured error to model
          continue;
        }

        // 2. Reject malformed JSON arguments without executing
        if (tc.parseError) {
          const errMsg = tc.parseError;
          ctx.addToolTraceEntry({
            toolCallId,
            toolName,
            description: toolDesc,
            status: TOOL_TRACE_STATUS.FAILED,
            argsSummary: '',
            resultSummary: errMsg,
            durationMs: 0,
            errorCategory: 'INVALID_TOOL_ARGS',
            errorMessage: errMsg,
            startedAt: toolStartDate,
            completedAt: new Date(nowFn())
          });

          ctx.emitEvent('tool_failed', {
            toolCallId,
            toolName,
            description: toolDesc,
            status: TOOL_TRACE_STATUS.FAILED,
            durationMs: 0,
            errorCategory: 'INVALID_TOOL_ARGS',
            errorMessage: errMsg
          });

          executedTools.push({
            id: toolCallId,
            name: toolName,
            success: false,
            status: TOOL_TRACE_STATUS.FAILED,
            errorCode: 'INVALID_TOOL_ARGS'
          });

          workingMessages.push({
            role: 'tool',
            toolCallId,
            name: toolName,
            content: JSON.stringify({
              success: false,
              toolName,
              error: { code: 'INVALID_TOOL_ARGS', message: errMsg }
            })
          });
          continue;
        }

        // 2b. Phase 4.7: HITL confirmation gate for future side-effecting tools (after schema validation, before execution)
        const confirmPolicy = evaluateConfirmationPolicy(registeredTool);
        if (confirmPolicy.required && !toolContext?.approval) {
          const argValidation = validateToolArgs({ tool: registeredTool, args: tc.arguments || {} });
          if (!argValidation.valid) {
            const errMsg = argValidation.error?.message || 'Invalid tool arguments.';
            ctx.addToolTraceEntry({
              toolCallId,
              toolName,
              description: toolDesc,
              status: TOOL_TRACE_STATUS.FAILED,
              argsSummary,
              resultSummary: errMsg,
              durationMs: 0,
              errorCategory: argValidation.error?.code || 'INVALID_TOOL_ARGS',
              errorMessage: errMsg,
              startedAt: toolStartDate,
              completedAt: new Date(nowFn())
            });
            workingMessages.push({
              role: 'tool',
              toolCallId,
              name: toolName,
              content: JSON.stringify({ success: false, toolName, error: argValidation.error })
            });
            continue;
          }

          const created = confirmations.requestConfirmation({
            userId: toolContext?.isGuest ? null : (toolContext?.userId || null),
            conversationId: toolContext?.conversationId || null,
            executionId: ctx.executionId,
            tool: registeredTool,
            args: argValidation.args
          });

          const errCode = created.ok ? 'CONFIRMATION_REQUIRED' : (created.code || 'CONFIRMATION_REJECTED');
          const errMsg = created.ok
            ? `Explicit user approval (${created.request.approvalId}) is required before "${toolName}" can execute.`
            : created.message;

          if (created.ok && typeof onConfirmationEvent === 'function') {
            try {
              onConfirmationEvent('confirmation:requested', created.request);
            } catch {
              // ignore listener errors
            }
          }

          ctx.addToolTraceEntry({
            toolCallId,
            toolName,
            description: toolDesc,
            status: TOOL_TRACE_STATUS.REJECTED,
            argsSummary,
            resultSummary: errMsg,
            durationMs: 0,
            errorCategory: errCode,
            errorMessage: errMsg,
            terminationReason: 'confirmation_required',
            startedAt: toolStartDate,
            completedAt: new Date(nowFn())
          });

          ctx.emitEvent('tool_failed', {
            toolCallId,
            toolName,
            description: toolDesc,
            status: TOOL_TRACE_STATUS.REJECTED,
            durationMs: 0,
            argsSummary,
            errorCategory: errCode,
            errorMessage: errMsg
          });

          executedTools.push({
            id: toolCallId,
            name: toolName,
            success: false,
            status: TOOL_TRACE_STATUS.REJECTED,
            errorCode: errCode,
            ...(created.ok ? { approvalId: created.request.approvalId } : {})
          });

          workingMessages.push({
            role: 'tool',
            toolCallId,
            name: toolName,
            content: JSON.stringify({
              success: false,
              toolName,
              error: { code: errCode, message: errMsg },
              ...(created.ok ? { approvalRequest: created.request } : {})
            })
          });
          continue;
        }

        // 3. Reserve slot in counters BEFORE execution (counts multiple calls individually)
        ctx.recordToolCallCount(toolName);

        ctx.addToolTraceEntry({
          toolCallId,
          toolName,
          description: toolDesc,
          status: TOOL_TRACE_STATUS.RUNNING,
          argsSummary,
          startedAt: toolStartDate
        });

        ctx.emitEvent('tool_started', {
          toolCallId,
          toolName,
          description: toolDesc,
          status: TOOL_TRACE_STATUS.RUNNING,
          argsSummary
        });

        const remainingMs = ctx.getRemainingTimeMs();
        const cappedTimeoutMs = Math.min(ctx.limits.maxToolTimeoutMs, Math.max(50, remainingMs));

        const execResult = await registry.execute(toolName, tc.arguments || {}, {
          ...toolContext,
          executionId: ctx.executionId,
          confirmationManager: confirmations,
          signal: ctx.signal,
          timeoutOverrideMs: cappedTimeoutMs
        });

        const durationMs = typeof execResult?.durationMs === 'number'
          ? execResult.durationMs
          : Math.max(0, nowFn() - toolStartDate.getTime());
        const traceStatus = mapExecErrorToTraceStatus(execResult, ctx);
        const resultSummary = summarizeToolResult(execResult);
        const errorCategory = execResult?.success ? null : (execResult?.error?.code || 'TOOL_ERROR');
        const errorMessage = execResult?.success ? null : (execResult?.error?.message || 'Tool execution failed.');

        ctx.updateToolTraceEntry(toolCallId, {
          status: traceStatus,
          completedAt: new Date(nowFn()),
          durationMs,
          resultSummary,
          errorCategory,
          errorMessage,
          terminationReason: ctx.getTerminationReason()
        });

        ctx.emitEvent(execResult?.success ? 'tool_completed' : 'tool_failed', {
          toolCallId,
          toolName,
          description: toolDesc,
          status: traceStatus,
          durationMs,
          argsSummary,
          resultSummary,
          errorCategory,
          errorMessage
        });

        executedTools.push({
          id: toolCallId,
          name: toolName,
          success: Boolean(execResult?.success),
          status: traceStatus,
          durationMs,
          errorCode: errorCategory
        });

        workingMessages.push({
          role: 'tool',
          toolCallId,
          name: toolName,
          content: JSON.stringify(execResult)
        });

        if (ctx.isCancelled()) {
          const abortErr = new Error('Execution cancelled by user.');
          abortErr.code = 'ABORTED';
          abortErr.callerAborted = true;
          abortErr.executionId = ctx.executionId;
          abortErr.executionStatus = EXECUTION_STATUS.CANCELLED;
          abortErr.terminationReason = ctx.getTerminationReason();
          abortErr.toolTrace = ctx.getSnapshot().toolTrace;
          throw abortErr;
        }
        const postToolClock = ctx.checkWallClock();
        if (!postToolClock.ok && postToolClock.status === EXECUTION_STATUS.TIMED_OUT) {
          limitReachedReason = 'wall_clock_budget_exceeded';
          limitReachedMessage = buildLimitNotice('wall_clock_budget_exceeded');
          stopAfterToolBatch = true;
          break;
        }
      }

      if (stopAfterToolBatch) {
        break;
      }

      // Check cost budget before scheduling the next provider round
      const postToolCost = ctx.checkCostBudget();
      if (!postToolCost.ok) {
        limitReachedReason = postToolCost.reason;
        limitReachedMessage = postToolCost.message;
        ctx.markLimitReached(postToolCost.reason);
        break;
      }
    }

    // Limit or wall-clock reached:
    // - If timed out or cost-exceeded, do NOT schedule another model call; preserve completed work & return safe status message.
    // - If step/tool limit reached and wall-clock + cost budget allow, request one final text-only synthesis with tools disabled.
    const canSynthesize =
      !ctx.isCancelled() &&
      !ctx.isTimedOut() &&
      limitReachedReason !== 'wall_clock_budget_exceeded' &&
      limitReachedReason !== 'cost_budget_exceeded' &&
      limitReachedReason !== 'unknown_cost_strict_limit' &&
      limitReachedReason !== 'unknown_pricing_token_ceiling' &&
      ctx.getRemainingTimeMs() > 200 &&
      ctx.checkCostBudget().ok;

    if (canSynthesize) {
      try {
        const finalRes = await router.routeAndGenerate({
          requestedModel: pinnedModel,
          requestedProvider: pinnedProvider,
          system,
          messages: workingMessages,
          images: [],
          tools: null,
          stream,
          onToken,
          signal: ctx.signal,
          estimatedTokens
        });
        cumulativeUsage = sumNullableUsage(cumulativeUsage, finalRes?.usage);
        ctx.recordModelUsage({
          provider: finalRes?.provider || pinnedProvider,
          model: finalRes?.model || pinnedModel,
          usage: finalRes?.usage || null
        });
        const output = buildFinalReturn(
          finalRes,
          EXECUTION_STATUS.LIMIT_REACHED,
          limitReachedReason
        );
        await persistAuditLogs();
        return output;
      } catch (synthErr) {
        if (ctx.isCancelled() || synthErr?.callerAborted) {
          throw synthErr;
        }
        // Fall through to safe user message below
      }
    }

    const finalStatus = ctx.isTimedOut()
      ? EXECUTION_STATUS.TIMED_OUT
      : EXECUTION_STATUS.LIMIT_REACHED;
    const noticeText =
      (lastModelRes?.text && lastModelRes.text.trim()
        ? `${lastModelRes.text.trim()}\n\n⚠️ ${limitReachedMessage || buildLimitNotice(limitReachedReason)}`
        : `⚠️ ${limitReachedMessage || buildLimitNotice(limitReachedReason)}`);

    if (stream && typeof onToken === 'function' && !ctx.isCancelled()) {
      onToken(noticeText);
    }

    const output = buildFinalReturn(
      {
        text: noticeText,
        provider: pinnedProvider || lastModelRes?.provider || null,
        model: pinnedModel || lastModelRes?.model || null,
        streamed: Boolean(stream)
      },
      finalStatus,
      limitReachedReason
    );
    await persistAuditLogs();
    return output;
  } catch (err) {
    if (ctx.isCancelled() || err?.callerAborted || err?.code === 'ABORTED') {
      if (confirmations && typeof confirmations.cancelForExecution === 'function') {
        confirmations.cancelForExecution(ctx.executionId);
      }
      const snap = ctx.finalize(EXECUTION_STATUS.CANCELLED, ctx.getTerminationReason() || 'user_cancelled');
      await persistAuditLogs();
      err.executionId = snap.executionId;
      err.executionStatus = EXECUTION_STATUS.CANCELLED;
      err.terminationReason = snap.terminationReason;
      err.toolTrace = snap.toolTrace;
      throw err;
    }
    if (ctx.isTimedOut() || err?.code === 'EXECUTION_TIMEOUT') {
      const noticeText = `⚠️ ${buildLimitNotice('wall_clock_budget_exceeded')}`;
      if (stream && typeof onToken === 'function') {
        onToken(noticeText);
      }
      const output = buildFinalReturn(
        {
          text: noticeText,
          provider: pinnedProvider || lastModelRes?.provider || null,
          model: pinnedModel || lastModelRes?.model || null,
          streamed: Boolean(stream)
        },
        EXECUTION_STATUS.TIMED_OUT,
        'wall_clock_budget_exceeded'
      );
      await persistAuditLogs();
      return output;
    }
    ctx.finalize(EXECUTION_STATUS.FAILED, err?.code || 'EXECUTION_ERROR');
    await persistAuditLogs();
    throw err;
  } finally {
    ctx.cleanup();
    if (executionRegistry && typeof executionRegistry.unregister === 'function') {
      executionRegistry.unregister(ctx.executionId);
    }
  }
}

export default runToolCallingLoop;
