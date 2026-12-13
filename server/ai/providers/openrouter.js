import { config } from '../../config/index.js';
import {
  assertSupportedRequest,
  createProviderError,
  fetchWithTimeout,
  isAuthStatus,
  normalizeUsage,
  redactSecret
} from './base.js';

function buildOpenRouterMessages({ system, messages = [] }) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: system });
  }

  const list = Array.isArray(messages) ? messages : [];
  list.forEach((msg) => {
    if (!msg || typeof msg.content !== 'string') return;
    out.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.content
    });
  });

  return out;
}

function parseOpenRouterUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return normalizeUsage();
  }
  return normalizeUsage({
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens
  });
}

export function createOpenRouterProvider({
  apiKey = config.ai.openrouterApiKey,
  modelConfig = config.ai.modelConfig.openrouter
} = {}) {
  const defaultModel = modelConfig?.defaultModel || 'meta-llama/llama-3.3-70b-instruct:free';
  const endpoint = modelConfig?.endpoint || 'https://openrouter.ai/api/v1/chat/completions';
  const timeoutMs = modelConfig?.timeoutMs || 6000;
  const capabilities = modelConfig?.capabilities || {
    vision: false,
    searchGrounding: false,
    tools: false,
    streaming: false
  };

  return {
    id: 'openrouter',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ model = null, system = '', messages = [], tools = null, stream = false, signal = null } = {}) {
      assertSupportedRequest('openrouter', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('openrouter', 'OPENROUTER_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('openrouter', 'Request was aborted before execution.', { code: 'ABORTED' });
      }

      const targetModel = typeof model === 'string' && model.trim() ? model.trim() : defaultModel;
      const formattedMessages = buildOpenRouterMessages({ system, messages });

      try {
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ model: targetModel, messages: formattedMessages })
          },
          timeoutMs,
          signal
        );

        let data;
        try {
          data = await res.json();
        } catch (parseErr) {
          throw createProviderError('openrouter', 'OpenRouter returned malformed JSON.', {
            status: res.status || null,
            code: 'MALFORMED_RESPONSE',
            secret: apiKey,
            cause: parseErr
          });
        }

        if (!res.ok) {
          const msg = data?.error?.message || `OpenRouter HTTP ${res.status}`;
          throw createProviderError('openrouter', msg, {
            status: res.status,
            code: isAuthStatus(res.status) ? 'AUTH_ERROR' : res.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR',
            secret: apiKey
          });
        }

        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.length > 0) {
          return {
            text: content,
            usage: parseOpenRouterUsage(data.usage),
            provider: 'openrouter',
            model: data.model || defaultModel
          };
        }

        throw createProviderError('openrouter', 'OpenRouter returned an empty or malformed response.', {
          status: res.status || null,
          code: 'MALFORMED_RESPONSE'
        });
      } catch (err) {
        if (err?.name === 'ProviderError') {
          console.warn(`[OpenRouter API] Request failed: ${err.message}`);
          throw err;
        }
        const safeMsg = redactSecret(err?.message || 'Request timed out or failed', apiKey);
        console.warn('[OpenRouter API] Request timed out or failed:', safeMsg);
        throw createProviderError('openrouter', safeMsg, {
          code: err?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER_ERROR',
          secret: apiKey,
          cause: err
        });
      }
    }
  };
}

export const openrouterProvider = createOpenRouterProvider();
export default openrouterProvider;
