import crypto from 'crypto';
import { checkToolPermission } from '../tools/permissions.js';
import { sanitizeToolErrorMessage } from '../tools/executeTool.js';
import {
  loadExecutionLimits,
  clampExecutionLimits,
  estimateUsageCost
} from './limits.js';

/**
 * Phase 4.4: Per-Request Execution Context, Allow-List Policy & Safe Summarization
 *
 * Completely isolated per request (no global mutable state).
 * Tracks steps, tool calls, per-tool call counts, wall-clock deadline,
 * token usage, honest cost estimation, cancellation, and sanitized tool trace.
 */

const SENSITIVE_KEY_PATTERN = /(?:pass(?:word)?|secret|token|api[-_]?key|auth(?:orization)?|cookie|jwt|credential|private[-_]?key|access[-_]?key|refresh)/i;

export const EXECUTION_STATUS = Object.freeze({
  RUNNING: 'running',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'timed_out',
  LIMIT_REACHED: 'limit_reached',
  FAILED: 'failed'
});

export const TOOL_TRACE_STATUS = Object.freeze({
  REQUESTED: 'requested',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  REJECTED: 'rejected',
  TIMED_OUT: 'timed_out',
  CANCELLED: 'cancelled'
});

/**
 * Recursively redacts sensitive keys and secret patterns from an arbitrary value.
 */
export function redactSensitiveValue(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return sanitizeToolErrorMessage(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 15);
    for (const k of keys) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveValue(value[k], depth + 1);
      }
    }
    return out;
  }
  return String(value).slice(0, 120);
}

/**
 * Produces a concise, secret-redacted string summary for tool arguments.
 */
export function summarizeToolArgs(args, maxLen = 240) {
  if (!args || typeof args !== 'object') return '';
  const sanitized = redactSensitiveValue(args);
  const entries = Object.entries(sanitized);
  if (entries.length === 0) return '';
  const parts = entries.map(([k, v]) => {
    const rendered = typeof v === 'string' ? `"${v.slice(0, 80)}"` : JSON.stringify(v);
    return `${k}: ${rendered}`;
  });
  const joined = parts.join(', ');
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
}

/**
 * Produces a concise, secret-redacted string summary for tool execution results.
 */
export function summarizeToolResult(execResult, maxLen = 280) {
  if (!execResult || typeof execResult !== 'object') return '';
  if (!execResult.success) {
    const msg = sanitizeToolErrorMessage(execResult.error?.message || 'Tool execution failed.');
    return msg.slice(0, maxLen);
  }
  const data = execResult.data;
  if (data === null || data === undefined) return 'Completed';
  if (typeof data === 'string') {
    const clean = sanitizeToolErrorMessage(data);
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  if (typeof data === 'object') {
    const sanitized = redactSensitiveValue(data);
    // Prefer human-friendly summary fields if present
    if (typeof sanitized.summary === 'string' && sanitized.summary.trim()) {
      const s = sanitized.summary.trim();
      return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
    }
    if (typeof sanitized.formatted === 'string' && sanitized.formatted.trim()) {
      const s = sanitized.formatted.trim();
      return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
    }
    if (typeof sanitized.result !== 'undefined') {
      const rendered = typeof sanitized.result === 'string'
        ? sanitized.result
        : JSON.stringify(sanitized.result);
      const s = `Result: ${rendered}`;
      return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
    }
    if (Array.isArray(sanitized.results)) {
      return `Found ${sanitized.results.length} result${sanitized.results.length === 1 ? '' : 's'}`;
    }
    if (Array.isArray(sanitized.chunks)) {
      return `Retrieved ${sanitized.chunks.length} document chunk${sanitized.chunks.length === 1 ? '' : 's'}`;
    }
    const compact = JSON.stringify(sanitized);
    return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
  }
  return String(data).slice(0, maxLen);
}

/**
 * Computes the server-side owner key used for execution isolation and cancellation authorization.
 */
export function buildExecutionOwnerKey({ userId = null, guestId = null, isGuest = false } = {}) {
  if (!isGuest && typeof userId === 'string' && userId.trim()) {
    return `user:${userId.trim()}`;
  }
  if (typeof guestId === 'string' && guestId.trim()) {
    return `guest:${guestId.trim()}`;
  }
  return null;
}

/**
 * Resolves the authoritative per-request allowed tool set from:
 * 1. Central Phase 4.1 tool registry (single source of truth)
 * 2. User/guest permission scopes (`checkToolPermission`)
 * 3. Server-side policy allow-list (if configured)
 * 4. Optional caller narrowing allow-list (can ONLY restrict, never grant)
 */
export function resolveAllowedTools({
  registry,
  userId = null,
  isGuest = true,
  grantedScopes = null,
  serverAllowList = null,
  requestedAllowList = null
} = {}) {
  if (!registry || typeof registry.list !== 'function') {
    return {
      allowedTools: [],
      allowedToolNames: new Set(),
      toolDefinitions: []
    };
  }

  const permContext = {
    userId: isGuest ? null : userId,
    isGuest: Boolean(isGuest || !userId),
    ...(Array.isArray(grantedScopes) ? { grantedScopes } : {})
  };

  const serverSet = Array.isArray(serverAllowList) && serverAllowList.length > 0
    ? new Set(serverAllowList.map((n) => String(n).trim()).filter(Boolean))
    : null;

  const requestedSet = Array.isArray(requestedAllowList)
    ? new Set(requestedAllowList.map((n) => String(n).trim()).filter(Boolean))
    : null;

  const allowedTools = [];
  const allowedToolNames = new Set();

  for (const tool of registry.list()) {
    const perm = checkToolPermission(tool, permContext);
    if (!perm.allowed) continue;
    if (serverSet && !serverSet.has(tool.name)) continue;
    if (requestedSet && !requestedSet.has(tool.name)) continue;

    allowedTools.push(tool);
    allowedToolNames.add(tool.name);
  }

  const toolDefinitions = allowedTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema
  }));

  return {
    allowedTools,
    allowedToolNames,
    toolDefinitions
  };
}

/**
 * Creates a completely isolated per-request execution context.
 */
export function createExecutionContext({
  executionId = crypto.randomUUID(),
  userId = null,
  guestId = null,
  isGuest = !userId,
  conversationId = null,
  requestedProvider = null,
  requestedModel = 'auto',
  limits = null,
  serverLimits = loadExecutionLimits(),
  allowedToolNames = null,
  externalSignal = null,
  modelConfig = null,
  onEvent = null,
  nowFn = () => Date.now()
} = {}) {
  const effectiveLimits = clampExecutionLimits(limits, serverLimits);
  const startTimeMs = nowFn();
  const deadlineMs = startTimeMs + effectiveLimits.maxWallClockMs;
  const ownerKey = buildExecutionOwnerKey({ userId, guestId, isGuest });

  const controller = new AbortController();
  let status = EXECUTION_STATUS.RUNNING;
  let terminationReason = null;
  let cancelled = false;
  let timedOut = false;
  let stepCount = 0;
  let toolCallCount = 0;
  const perToolCounts = new Map();
  let currentProvider = requestedProvider || null;
  let currentModel = requestedModel || 'auto';

  let promptTokens = null;
  let completionTokens = null;
  let totalTokens = null;
  let knownCostUsd = 0;
  let hasKnownCost = false;
  let hasUnknownPricing = false;
  let hasMissingUsage = false;
  let modelCallCount = 0;

  const toolTrace = [];
  const auditEntries = [];
  let cleanedUp = false;

  const emitEvent = (type, payload = {}) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent({
        type,
        executionId,
        conversationId: conversationId || null,
        timestamp: new Date(nowFn()).toISOString(),
        ...payload
      });
    } catch {
      // Never let progress listener errors break execution
    }
  };

  const abortExecution = (nextStatus, reason, message) => {
    if (status !== EXECUTION_STATUS.RUNNING) return false;
    status = nextStatus;
    terminationReason = reason;
    if (nextStatus === EXECUTION_STATUS.CANCELLED) {
      cancelled = true;
    } else if (nextStatus === EXECUTION_STATUS.TIMED_OUT) {
      timedOut = true;
    }
    if (!controller.signal.aborted) {
      const err = new Error(message || reason);
      err.code = nextStatus === EXECUTION_STATUS.TIMED_OUT ? 'EXECUTION_TIMEOUT' : 'EXECUTION_CANCELLED';
      err.executionStatus = nextStatus;
      err.terminationReason = reason;
      controller.abort(err);
    }
    return true;
  };

  // Wire external AbortSignal (e.g. client HTTP disconnect)
  const onExternalAbort = () => {
    const changed = abortExecution(
      EXECUTION_STATUS.CANCELLED,
      'client_disconnected',
      'Execution cancelled by client.'
    );
    if (changed) {
      emitEvent('execution_cancelled', {
        status: EXECUTION_STATUS.CANCELLED,
        terminationReason: 'client_disconnected'
      });
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  // Hard wall-clock timer
  let wallClockTimer = null;
  if (!controller.signal.aborted) {
    wallClockTimer = setTimeout(() => {
      const changed = abortExecution(
        EXECUTION_STATUS.TIMED_OUT,
        'wall_clock_budget_exceeded',
        `Execution exceeded the maximum time budget of ${effectiveLimits.maxWallClockMs}ms.`
      );
      if (changed) {
        emitEvent('execution_limit_reached', {
          status: EXECUTION_STATUS.TIMED_OUT,
          terminationReason: 'wall_clock_budget_exceeded',
          limitType: 'wall_clock',
          elapsedMs: Math.max(0, nowFn() - startTimeMs)
        });
      }
    }, effectiveLimits.maxWallClockMs);
    if (typeof wallClockTimer.unref === 'function') {
      wallClockTimer.unref();
    }
  }

  const getElapsedMs = () => Math.max(0, nowFn() - startTimeMs);
  const getRemainingTimeMs = () => Math.max(0, deadlineMs - nowFn());

  const checkWallClock = () => {
    if (cancelled) {
      return { ok: false, status: EXECUTION_STATUS.CANCELLED, reason: terminationReason || 'user_cancelled' };
    }
    if (timedOut || getRemainingTimeMs() <= 0) {
      if (!timedOut) {
        abortExecution(
          EXECUTION_STATUS.TIMED_OUT,
          'wall_clock_budget_exceeded',
          `Execution exceeded the maximum time budget of ${effectiveLimits.maxWallClockMs}ms.`
        );
        emitEvent('execution_limit_reached', {
          status: EXECUTION_STATUS.TIMED_OUT,
          terminationReason: 'wall_clock_budget_exceeded',
          limitType: 'wall_clock',
          elapsedMs: getElapsedMs()
        });
      }
      return { ok: false, status: EXECUTION_STATUS.TIMED_OUT, reason: 'wall_clock_budget_exceeded' };
    }
    return { ok: true };
  };

  const getCostSummary = () => {
    const fullyKnown = hasKnownCost && !hasUnknownPricing && !hasMissingUsage;
    return {
      known: fullyKnown,
      estimatedCostUsd: fullyKnown ? Number(knownCostUsd.toFixed(8)) : null,
      partialKnownCostUsd: hasKnownCost ? Number(knownCostUsd.toFixed(8)) : null,
      unknownPricing: hasUnknownPricing,
      missingUsage: hasMissingUsage,
      maxCostUsd: effectiveLimits.maxCostUsd
    };
  };

  const checkCostBudget = () => {
    if (hasKnownCost && knownCostUsd > effectiveLimits.maxCostUsd) {
      return {
        ok: false,
        reason: 'cost_budget_exceeded',
        message: `Execution reached the configured cost budget ($${effectiveLimits.maxCostUsd.toFixed(4)}).`
      };
    }

    // Conservative policy when pricing or usage is unknown:
    // 1. If strictCostEnforcement is true and we already ran >= 1 model call with unknown cost, stop further calls.
    if (effectiveLimits.strictCostEnforcement && modelCallCount >= 1 && (hasUnknownPricing || hasMissingUsage)) {
      return {
        ok: false,
        reason: 'unknown_cost_strict_limit',
        message: 'Additional model calls were stopped because exact pricing/usage is unavailable under strict cost enforcement.'
      };
    }

    // 2. If pricing is unknown (but tokens are reported), enforce unknownPricingMaxTokens ceiling.
    const observedTokens =
      totalTokens !== null
        ? totalTokens
        : (promptTokens || 0) + (completionTokens || 0);
    if (hasUnknownPricing && observedTokens >= effectiveLimits.unknownPricingMaxTokens) {
      return {
        ok: false,
        reason: 'unknown_pricing_token_ceiling',
        message: `Execution reached the conservative token ceiling (${effectiveLimits.unknownPricingMaxTokens} tokens) for models without configured pricing.`
      };
    }

    return { ok: true };
  };

  const canStartStep = () => {
    const wc = checkWallClock();
    if (!wc.ok) return wc;

    if (stepCount >= effectiveLimits.maxSteps) {
      return {
        ok: false,
        status: EXECUTION_STATUS.LIMIT_REACHED,
        reason: 'max_steps_reached',
        message: `Execution reached the maximum limit of ${effectiveLimits.maxSteps} reasoning steps.`
      };
    }

    const costCheck = checkCostBudget();
    if (!costCheck.ok) {
      return {
        ok: false,
        status: EXECUTION_STATUS.LIMIT_REACHED,
        reason: costCheck.reason,
        message: costCheck.message
      };
    }

    return { ok: true };
  };

  const canStartToolCall = (toolName) => {
    const wc = checkWallClock();
    if (!wc.ok) return wc;

    if (allowedToolNames instanceof Set && !allowedToolNames.has(toolName)) {
      return {
        ok: false,
        status: TOOL_TRACE_STATUS.REJECTED,
        code: 'TOOL_NOT_ALLOWED',
        reason: 'tool_not_in_allowlist',
        message: `Tool "${toolName}" is not permitted for this request.`
      };
    }

    if (toolCallCount >= effectiveLimits.maxToolCalls) {
      return {
        ok: false,
        status: EXECUTION_STATUS.LIMIT_REACHED,
        code: 'MAX_TOOL_CALLS_REACHED',
        reason: 'max_tool_calls_reached',
        message: `Execution reached the maximum limit of ${effectiveLimits.maxToolCalls} tool calls.`
      };
    }

    const currentForTool = perToolCounts.get(toolName) || 0;
    if (currentForTool >= effectiveLimits.maxCallsPerTool) {
      return {
        ok: false,
        status: EXECUTION_STATUS.LIMIT_REACHED,
        code: 'MAX_PER_TOOL_CALLS_REACHED',
        reason: 'max_per_tool_calls_reached',
        message: `Tool "${toolName}" reached the per-tool limit of ${effectiveLimits.maxCallsPerTool} calls in one execution.`
      };
    }

    return { ok: true };
  };

  const incrementStep = () => {
    stepCount += 1;
    return stepCount;
  };

  const recordToolCallCount = (toolName) => {
    toolCallCount += 1;
    perToolCounts.set(toolName, (perToolCounts.get(toolName) || 0) + 1);
  };

  const recordModelUsage = ({ provider, model, usage }) => {
    modelCallCount += 1;
    if (provider) currentProvider = provider;
    if (model) currentModel = model;

    const addNullable = (acc, val) => {
      const n = typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
      if (acc === null && n === null) return null;
      return (acc || 0) + (n || 0);
    };

    const p = usage?.promptTokens ?? usage?.prompt ?? null;
    const c = usage?.completionTokens ?? usage?.completion ?? null;
    const t = usage?.totalTokens ?? usage?.total ?? (p !== null && c !== null ? p + c : null);

    promptTokens = addNullable(promptTokens, p);
    completionTokens = addNullable(completionTokens, c);
    totalTokens = addNullable(totalTokens, t);

    const est = estimateUsageCost({
      provider: provider || currentProvider,
      model: model || currentModel,
      usage,
      ...(modelConfig ? { modelConfig } : {})
    });

    if (est.known && typeof est.estimatedCostUsd === 'number') {
      knownCostUsd += est.estimatedCostUsd;
      hasKnownCost = true;
    } else {
      if (!est.pricingKnown) hasUnknownPricing = true;
      if (!est.usageKnown) hasMissingUsage = true;
    }

    return est;
  };

  const addToolTraceEntry = ({
    toolCallId,
    toolName,
    description = '',
    status: entryStatus = TOOL_TRACE_STATUS.REQUESTED,
    argsSummary = '',
    resultSummary = '',
    durationMs = null,
    errorCategory = null,
    errorMessage = null,
    terminationReason: entryTermReason = null,
    startedAt = new Date(nowFn()),
    completedAt = null
  }) => {
    const traceItem = {
      toolCallId: String(toolCallId || crypto.randomUUID()),
      toolName: String(toolName || 'unknown'),
      description: String(description || '').slice(0, 200),
      status: entryStatus,
      durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
      argsSummary: String(argsSummary || '').slice(0, 300),
      resultSummary: String(resultSummary || '').slice(0, 300),
      errorCategory: errorCategory ? String(errorCategory).slice(0, 100) : null,
      errorMessage: errorMessage ? sanitizeToolErrorMessage(errorMessage).slice(0, 240) : null
    };
    toolTrace.push(traceItem);

    const auditItem = {
      executionId,
      userId: isGuest ? null : (userId || null),
      isGuest: Boolean(isGuest || !userId),
      conversationId: conversationId || null,
      toolName: traceItem.toolName,
      toolCallId: traceItem.toolCallId,
      provider: currentProvider,
      model: currentModel,
      status: entryStatus,
      startedAt,
      completedAt,
      durationMs: traceItem.durationMs,
      argsSummary: traceItem.argsSummary,
      resultSummary: traceItem.resultSummary,
      errorCategory: traceItem.errorCategory,
      terminationReason: entryTermReason || terminationReason || null
    };
    auditEntries.push(auditItem);
    return { traceItem, auditItem };
  };

  const updateToolTraceEntry = (toolCallId, updates = {}) => {
    const traceItem = toolTrace.find((t) => t.toolCallId === toolCallId);
    const auditItem = auditEntries.find((a) => a.toolCallId === toolCallId);
    if (traceItem) {
      if (updates.status !== undefined) traceItem.status = updates.status;
      if (updates.durationMs !== undefined) {
        traceItem.durationMs = typeof updates.durationMs === 'number' ? Math.max(0, Math.round(updates.durationMs)) : null;
      }
      if (updates.resultSummary !== undefined) traceItem.resultSummary = String(updates.resultSummary || '').slice(0, 300);
      if (updates.errorCategory !== undefined) traceItem.errorCategory = updates.errorCategory ? String(updates.errorCategory).slice(0, 100) : null;
      if (updates.errorMessage !== undefined) {
        traceItem.errorMessage = updates.errorMessage ? sanitizeToolErrorMessage(updates.errorMessage).slice(0, 240) : null;
      }
    }
    if (auditItem) {
      if (updates.status !== undefined) auditItem.status = updates.status;
      if (updates.completedAt !== undefined) auditItem.completedAt = updates.completedAt;
      if (updates.durationMs !== undefined) {
        auditItem.durationMs = typeof updates.durationMs === 'number' ? Math.max(0, Math.round(updates.durationMs)) : null;
      }
      if (updates.resultSummary !== undefined) auditItem.resultSummary = String(updates.resultSummary || '').slice(0, 300);
      if (updates.errorCategory !== undefined) auditItem.errorCategory = updates.errorCategory ? String(updates.errorCategory).slice(0, 100) : null;
      if (updates.terminationReason !== undefined) auditItem.terminationReason = updates.terminationReason;
      if (currentProvider) auditItem.provider = currentProvider;
      if (currentModel) auditItem.model = currentModel;
    }
    return { traceItem, auditItem };
  };

  const cancel = (reason = 'user_cancelled') => {
    const changed = abortExecution(
      EXECUTION_STATUS.CANCELLED,
      reason,
      'Execution cancelled by user.'
    );
    if (changed) {
      emitEvent('execution_cancelled', {
        status: EXECUTION_STATUS.CANCELLED,
        terminationReason: reason,
        elapsedMs: getElapsedMs()
      });
    }
    return changed;
  };

  const markLimitReached = (reason) => {
    if (status === EXECUTION_STATUS.RUNNING) {
      status = EXECUTION_STATUS.LIMIT_REACHED;
      terminationReason = reason;
    }
    emitEvent('execution_limit_reached', {
      status,
      terminationReason: reason,
      elapsedMs: getElapsedMs()
    });
  };

  const finalize = (finalStatus = EXECUTION_STATUS.COMPLETED, reason = null) => {
    if (status === EXECUTION_STATUS.RUNNING) {
      status = finalStatus;
      terminationReason = reason;
    }
    cleanup();
    return getSnapshot();
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (wallClockTimer) {
      clearTimeout(wallClockTimer);
      wallClockTimer = null;
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  const getSnapshot = () => ({
    executionId,
    ownerKey,
    userId: isGuest ? null : (userId || null),
    isGuest: Boolean(isGuest || !userId),
    conversationId: conversationId || null,
    provider: currentProvider,
    model: currentModel,
    startTimeMs,
    elapsedMs: getElapsedMs(),
    remainingTimeMs: getRemainingTimeMs(),
    stepCount,
    toolCallCount,
    perToolCounts: Object.fromEntries(perToolCounts.entries()),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens
    },
    cost: getCostSummary(),
    cancelled,
    timedOut,
    status,
    terminationReason,
    limits: effectiveLimits,
    toolTrace: toolTrace.map((item) => ({ ...item })),
    auditEntries: auditEntries.map((item) => ({ ...item }))
  });

  return {
    executionId,
    ownerKey,
    userId: isGuest ? null : (userId || null),
    isGuest: Boolean(isGuest || !userId),
    conversationId: conversationId || null,
    limits: effectiveLimits,
    allowedToolNames,
    signal: controller.signal,
    getElapsedMs,
    getRemainingTimeMs,
    checkWallClock,
    checkCostBudget,
    canStartStep,
    canStartToolCall,
    incrementStep,
    recordToolCallCount,
    recordModelUsage,
    getCostSummary,
    addToolTraceEntry,
    updateToolTraceEntry,
    emitEvent,
    cancel,
    markLimitReached,
    finalize,
    cleanup,
    getSnapshot,
    getStatus: () => status,
    getTerminationReason: () => terminationReason,
    isCancelled: () => cancelled,
    isTimedOut: () => timedOut
  };
}
