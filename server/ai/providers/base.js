/**
 * Shared utilities for AI provider adapters (Phases 2.2 & 2.5).
 * Re-exports unified error taxonomy from server/ai/errors.js and
 * AbortSignal.timeout fetch helper from server/utils/fetchWithTimeout.js.
 */

import {
  AI_ERROR_TYPES,
  classifyAIError,
  createAIError,
  extractErrorStatus,
  isAuthStatus,
  normalizeAIError,
  redactSecret
} from '../errors.js';
import { createAttemptSignal, fetchWithTimeout } from '../../utils/fetchWithTimeout.js';

export {
  AI_ERROR_TYPES,
  classifyAIError,
  createAIError,
  createAttemptSignal,
  extractErrorStatus,
  fetchWithTimeout,
  isAuthStatus,
  normalizeAIError,
  redactSecret
};

export function normalizeUsage({ promptTokens = null, completionTokens = null, totalTokens = null } = {}) {
  const toNullableNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    promptTokens: toNullableNumber(promptTokens),
    completionTokens: toNullableNumber(completionTokens),
    totalTokens: toNullableNumber(totalTokens)
  };
}

export function createProviderError(provider, message, options = {}) {
  return createAIError(provider, message, options);
}

export function assertSupportedRequest(provider, capabilities, { stream = false, tools = null } = {}) {
  if (stream && !capabilities?.streaming) {
    throw createProviderError(
      provider,
      `Streaming is not supported by provider "${provider}" in this release.`,
      { code: 'STREAMING_NOT_SUPPORTED', type: AI_ERROR_TYPES.BAD_REQUEST, status: 400 }
    );
  }

  if (Array.isArray(tools) && tools.length > 0 && !capabilities?.tools) {
    // Allow Gemini's native googleSearch grounding tool when searchGrounding is supported
    const isOnlySearchGrounding =
      Boolean(capabilities?.searchGrounding) &&
      tools.every((t) => t && typeof t === 'object' && Object.prototype.hasOwnProperty.call(t, 'googleSearch'));

    if (!isOnlySearchGrounding) {
      throw createProviderError(
        provider,
        `Structured tool calling is not supported by provider "${provider}".`,
        { code: 'TOOLS_NOT_SUPPORTED', type: AI_ERROR_TYPES.BAD_REQUEST, status: 400 }
      );
    }
  }
}

/**
 * Normalizes a single tool call from OpenAI/Groq or Gemini into a provider-neutral shape.
 * Preserves toolCallId, name, rawArguments, parsed arguments, and any JSON parseError.
 */
export function normalizeToolCall({ id, name, rawArguments, parsedArguments = undefined }, index = 0) {
  const safeName = typeof name === 'string' ? name.trim() : '';
  const safeId =
    typeof id === 'string' && id.trim() ? id.trim() : `tc_${index + 1}_${safeName || 'unknown'}`;

  if (parsedArguments !== undefined) {
    const isObj =
      parsedArguments !== null && typeof parsedArguments === 'object' && !Array.isArray(parsedArguments);
    return {
      id: safeId,
      name: safeName,
      rawArguments: typeof rawArguments === 'string' ? rawArguments : JSON.stringify(parsedArguments ?? {}),
      arguments: isObj ? parsedArguments : null,
      ...(isObj ? {} : { parseError: 'Tool arguments must be a JSON object.' })
    };
  }

  const raw = typeof rawArguments === 'string' ? rawArguments : '{}';
  try {
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        id: safeId,
        name: safeName,
        rawArguments: raw,
        arguments: null,
        parseError: 'Tool arguments must be a JSON object.'
      };
    }
    return {
      id: safeId,
      name: safeName,
      rawArguments: raw,
      arguments: parsed
    };
  } catch (err) {
    return {
      id: safeId,
      name: safeName,
      rawArguments: raw,
      arguments: null,
      parseError: `Invalid JSON arguments: ${err.message}`
    };
  }
}

/**
 * Converts provider-neutral tool definitions (or already-formatted OpenAI tools)
 * into OpenAI / Groq Chat Completions `tools` format.
 */
export function convertToolsForOpenAI(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.function && typeof t.function.name === 'string') {
      out.push(t);
    } else if (typeof t.name === 'string' && t.inputSchema) {
      out.push({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.inputSchema
        }
      });
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Recursively strips JSON Schema keywords not accepted by Gemini's function parameter schema
 * (e.g. `additionalProperties`, `default`, `exclusiveMinimum`).
 */
function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);

  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === 'default' || k === 'exclusiveMinimum') continue;
    out[k] = typeof v === 'object' && v !== null ? sanitizeSchemaForGemini(v) : v;
  }
  return out;
}

/**
 * Converts provider-neutral tool definitions (or Gemini native tools)
 * into Gemini SDK `config.tools` format.
 */
export function convertToolsForGemini(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const nativeTools = [];
  const declarations = [];

  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(t, 'googleSearch')) {
      nativeTools.push({ googleSearch: {} });
    } else if (Array.isArray(t.functionDeclarations)) {
      for (const decl of t.functionDeclarations) {
        if (decl && typeof decl.name === 'string') {
          declarations.push({
            name: decl.name,
            description: decl.description || '',
            ...(decl.parameters ? { parameters: sanitizeSchemaForGemini(decl.parameters) } : {})
          });
        }
      }
    } else if (typeof t.name === 'string' && t.inputSchema) {
      declarations.push({
        name: t.name,
        description: t.description || '',
        parameters: sanitizeSchemaForGemini(t.inputSchema)
      });
    }
  }

  const out = [...nativeTools];
  if (declarations.length > 0) {
    out.push({ functionDeclarations: declarations });
  }
  return out.length > 0 ? out : null;
}

/**
 * Accumulates streamed OpenAI/Groq `delta.tool_calls` chunks by index.
 */
export function accumulateStreamToolCallDeltas(accumulatorMap, deltaToolCalls) {
  if (!Array.isArray(deltaToolCalls)) return;
  for (const tc of deltaToolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const idx = Number.isInteger(tc.index) ? tc.index : accumulatorMap.size;
    let entry = accumulatorMap.get(idx);
    if (!entry) {
      entry = { id: '', name: '', rawArguments: '' };
      accumulatorMap.set(idx, entry);
    }
    if (typeof tc.id === 'string' && tc.id) entry.id += tc.id;
    if (typeof tc.function?.name === 'string' && tc.function.name) entry.name += tc.function.name;
    if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
      entry.rawArguments += tc.function.arguments;
    }
  }
}

export function finalizeAccumulatedToolCalls(accumulatorMap) {
  if (!accumulatorMap || accumulatorMap.size === 0) return [];
  const sorted = Array.from(accumulatorMap.entries()).sort((a, b) => a[0] - b[0]);
  return sorted
    .map(([, entry], idx) =>
      normalizeToolCall({ id: entry.id, name: entry.name, rawArguments: entry.rawArguments }, idx)
    )
    .filter((tc) => Boolean(tc.name));
}
