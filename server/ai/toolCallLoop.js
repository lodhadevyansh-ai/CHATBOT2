import { toolRegistry as defaultToolRegistry } from '../tools/registry.js';
import { modelRouter as defaultModelRouter } from './modelRouter.js';

/**
 * Phase 4.3: Model-Driven Structured Function-Calling Loop
 *
 * Replaces keyword-based tool routing (`executeToolIfMatched`):
 * - Passes provider-neutral tool definitions from the Phase 4.1 registry to capable models.
 * - Executes model-requested tool calls exclusively through the Phase 4.1 registry
 *   (enforcing existence, permissions, Ajv schema validation, timeouts, and secret redaction).
 * - Sends real structured tool results back to the SAME provider & model until a final
 *   assistant response is produced.
 * - Enforces a minimal conservative round guard (`DEFAULT_MAX_TOOL_ROUNDS = 5`);
 *   full execution budgets, cancellation controls, and audit-trace UI are Phase 4.4.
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

/**
 * Executes the structured function-calling loop with a conservative max-round safety guard.
 */
export async function runToolCallingLoop({
  router = defaultModelRouter,
  registry = defaultToolRegistry,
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
  maxRounds = DEFAULT_MAX_TOOL_ROUNDS
} = {}) {
  const safeMaxRounds = Math.max(1, Math.min(10, Number.isInteger(maxRounds) ? maxRounds : DEFAULT_MAX_TOOL_ROUNDS));
  const toolDefinitions = enableTools && registry ? registry.getToolDefinitions(toolContext) : null;

  const workingMessages = Array.isArray(messages) ? [...messages] : [];
  let pinnedProvider = requestedProvider || null;
  let pinnedModel = requestedModel || 'auto';
  let cumulativeUsage = { promptTokens: null, completionTokens: null, totalTokens: null };
  let firstFallbackFrom = null;
  const executedTools = [];

  for (let round = 0; round < safeMaxRounds; round++) {
    const res = await router.routeAndGenerate({
      requestedModel: pinnedModel,
      requestedProvider: pinnedProvider,
      system,
      messages: workingMessages,
      images: round === 0 ? images : [],
      tools: toolDefinitions && toolDefinitions.length > 0 ? toolDefinitions : null,
      stream,
      onToken,
      signal,
      estimatedTokens
    });

    cumulativeUsage = sumNullableUsage(cumulativeUsage, res?.usage);
    if (!firstFallbackFrom && res?.fallbackFrom) {
      firstFallbackFrom = res.fallbackFrom;
    }

    const toolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
    if (toolCalls.length === 0) {
      return {
        ...res,
        usage: cumulativeUsage,
        fallbackFrom: firstFallbackFrom,
        toolCallsExecuted: executedTools
      };
    }

    // Pin subsequent rounds to the exact provider & model that initiated the tool calls.
    pinnedProvider = res.provider || pinnedProvider;
    pinnedModel = res.model || pinnedModel;

    workingMessages.push({
      role: 'assistant',
      content: typeof res.text === 'string' ? res.text : '',
      toolCalls
    });

    for (const tc of toolCalls) {
      let execResult;
      if (tc.parseError) {
        execResult = {
          success: false,
          toolName: tc.name || '',
          error: {
            code: 'INVALID_TOOL_ARGS',
            message: tc.parseError
          }
        };
      } else {
        execResult = await registry.execute(tc.name, tc.arguments || {}, {
          ...toolContext,
          signal
        });
      }

      executedTools.push({
        id: tc.id,
        name: tc.name,
        success: Boolean(execResult?.success),
        errorCode: execResult?.success ? null : (execResult?.error?.code || 'TOOL_ERROR')
      });

      workingMessages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: JSON.stringify(execResult)
      });
    }
  }

  // Max consecutive tool rounds reached: request one final text-only synthesis with tools disabled.
  const finalRes = await router.routeAndGenerate({
    requestedModel: pinnedModel,
    requestedProvider: pinnedProvider,
    system,
    messages: workingMessages,
    images: [],
    tools: null,
    stream,
    onToken,
    signal,
    estimatedTokens
  });

  cumulativeUsage = sumNullableUsage(cumulativeUsage, finalRes?.usage);
  return {
    ...finalRes,
    usage: cumulativeUsage,
    fallbackFrom: firstFallbackFrom || finalRes?.fallbackFrom || null,
    toolCallsExecuted: executedTools,
    maxToolRoundsReached: true
  };
}

export default runToolCallingLoop;
