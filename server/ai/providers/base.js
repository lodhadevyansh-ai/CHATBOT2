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
