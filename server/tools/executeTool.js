import { validateToolArgs } from './validateToolArgs.js';
import { checkToolPermission } from './permissions.js';
import {
  evaluateConfirmationPolicy,
  confirmationManager as defaultConfirmationManager
} from '../agents/confirmationPolicy.js';

/**
 * Phase 4.1: Centralized Tool Execution Wrapper
 *
 * Guarantees for every tool invocation:
 * 1. Unknown tools rejected cleanly.
 * 2. Permission scopes checked BEFORE argument validation/execution.
 * 3. Arguments validated against JSON Schema BEFORE execution.
 * 4. Per-tool timeout enforced via AbortController (cancels in-flight fetches).
 * 5. Errors normalized and secrets redacted; never crashes the caller.
 */

const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
const MAX_TOOL_TIMEOUT_MS = 30_000;

export function sanitizeToolErrorMessage(rawMessage, secrets = []) {
  let msg = typeof rawMessage === 'string' && rawMessage.trim()
    ? rawMessage.trim()
    : 'Tool execution failed.';

  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }

  msg = msg
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]')
    .replace(/\b(?:sk|gsk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:api_?key|appid|key|token)=)[^&\s]+/gi, '$1[REDACTED]');

  return msg.split('\n')[0].trim().slice(0, 300) || 'Tool execution failed.';
}

export function createToolError(code, message, { status = 400 } = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  err.isToolError = true;
  return err;
}

/**
 * Executes a registered tool safely with permission check, schema validation,
 * AbortController timeout, and normalized error/success envelopes.
 *
 * @param {{
 *   registry: Object,
 *   toolName: string,
 *   args: Object,
 *   context?: {
 *     userId?: string | null,
 *     isGuest?: boolean,
 *     conversationId?: string | null,
 *     grantedScopes?: string[],
 *     signal?: AbortSignal,
 *     fetchImpl?: Function
 *   }
 * }} params
 */
export async function executeTool({ registry, toolName, args = {}, context = {} } = {}) {
  const startMs = Date.now();
  const safeToolName = typeof toolName === 'string' ? toolName.trim() : '';

  if (!registry || typeof registry.get !== 'function') {
    return {
      success: false,
      toolName: safeToolName,
      durationMs: 0,
      error: {
        code: 'REGISTRY_UNAVAILABLE',
        message: 'Tool registry is not available.'
      }
    };
  }

  const tool = registry.get(safeToolName);
  if (!tool) {
    return {
      success: false,
      toolName: safeToolName,
      durationMs: Date.now() - startMs,
      error: {
        code: 'UNKNOWN_TOOL',
        message: `Unknown tool "${safeToolName}".`
      }
    };
  }

  // 1. Permission check BEFORE execution
  const perm = checkToolPermission(tool, context);
  if (!perm.allowed) {
    return {
      success: false,
      toolName: tool.name,
      durationMs: Date.now() - startMs,
      error: {
        code: 'PERMISSION_DENIED',
        message: perm.reason || 'Permission denied.'
      }
    };
  }

  // 2. JSON Schema argument validation BEFORE execution
  const validation = validateToolArgs({ tool, args });
  if (!validation.valid) {
    return {
      success: false,
      toolName: tool.name,
      durationMs: Date.now() - startMs,
      error: validation.error
    };
  }

  // 2b. Phase 4.7: Human-in-the-Loop confirmation policy gate for side-effecting/unclassified tools
  const confirmationPolicy = evaluateConfirmationPolicy(tool);
  if (confirmationPolicy.required) {
    const manager = context?.confirmationManager || defaultConfirmationManager;
    const approval = context?.approval || null;
    if (!approval || typeof approval !== 'object') {
      return {
        success: false,
        toolName: tool.name,
        durationMs: Date.now() - startMs,
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: `Explicit user confirmation is required before running "${tool.name}".`
        }
      };
    }

    const verified = manager.verifyAndConsumeApproval({
      approvalId: approval.approvalId,
      nonce: approval.nonce,
      userId: context?.isGuest ? null : (context?.userId || null),
      conversationId: context?.conversationId || null,
      executionId: context?.executionId || '',
      toolName: tool.name,
      permissionScope: tool.permissionScope,
      args: validation.args
    });

    if (!verified.valid) {
      return {
        success: false,
        toolName: tool.name,
        durationMs: Date.now() - startMs,
        error: {
          code: verified.code || 'CONFIRMATION_REJECTED',
          message: verified.message || 'Tool execution confirmation was rejected.'
        }
      };
    }
  }

  // 3. Per-tool AbortController timeout (linked to optional caller signal and capped by remaining execution budget)
  const baseToolTimeoutMs = Math.max(
    50,
    Math.min(MAX_TOOL_TIMEOUT_MS, Number(tool.timeout) || DEFAULT_TOOL_TIMEOUT_MS)
  );
  const overrideMs =
    typeof context?.timeoutOverrideMs === 'number' && Number.isFinite(context.timeoutOverrideMs) && context.timeoutOverrideMs > 0
      ? Math.max(50, Math.floor(context.timeoutOverrideMs))
      : null;
  const timeoutMs = overrideMs !== null ? Math.min(baseToolTimeoutMs, overrideMs) : baseToolTimeoutMs;
  const controller = new AbortController();
  let timedOut = false;

  const callerSignal = context?.signal || null;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason || new Error('Cancelled by caller.'));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      return {
        success: false,
        toolName: tool.name,
        durationMs: Date.now() - startMs,
        error: {
          code: 'TOOL_ABORTED',
          message: 'Tool execution was cancelled.'
        }
      };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Tool "${tool.name}" timed out after ${timeoutMs}ms.`));
  }, timeoutMs);

  // Race against abort in case a tool ignores signal.
  const timeoutPromise = new Promise((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(
          createToolError(
            timedOut ? 'TOOL_TIMEOUT' : 'TOOL_ABORTED',
            timedOut
              ? `Tool "${tool.name}" timed out after ${timeoutMs}ms.`
              : 'Tool execution was cancelled.',
            { status: timedOut ? 504 : 499 }
          )
        );
      },
      { once: true }
    );
  });

  try {
    const execContext = {
      userId: context?.isGuest ? null : (context?.userId || null),
      isGuest: Boolean(context?.isGuest || !context?.userId),
      conversationId: context?.conversationId || null,
      signal: controller.signal,
      ...(typeof context?.fetchImpl === 'function' ? { fetchImpl: context.fetchImpl } : {}),
      ...(context?.deps ? { deps: context.deps } : {})
    };

    const data = await Promise.race([
      Promise.resolve().then(() => tool.execute(validation.args, execContext)),
      timeoutPromise
    ]);

    return {
      success: true,
      toolName: tool.name,
      durationMs: Date.now() - startMs,
      data
    };
  } catch (err) {
    const code = timedOut
      ? 'TOOL_TIMEOUT'
      : callerSignal?.aborted
        ? 'TOOL_ABORTED'
        : err?.code && typeof err.code === 'string'
          ? err.code
          : 'TOOL_EXECUTION_ERROR';

    const safeMessage =
      err?.isToolError || code === 'TOOL_TIMEOUT' || code === 'TOOL_ABORTED'
        ? sanitizeToolErrorMessage(err?.message, context?.secrets || [])
        : `Tool "${tool.name}" failed to complete the request.`;

    return {
      success: false,
      toolName: tool.name,
      durationMs: Date.now() - startMs,
      error: {
        code,
        message: safeMessage
      }
    };
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}
