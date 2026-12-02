import OpenAI from 'openai';
import { config } from '../../config/index.js';
import {
  assertSupportedRequest,
  createProviderError,
  extractErrorStatus,
  isAuthStatus,
  normalizeUsage,
  redactSecret
} from './base.js';

function buildOpenAIMessages({ system, messages = [], images = [] }) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: system });
  }

  const list = Array.isArray(messages) ? messages : [];
  list.forEach((msg, index) => {
    if (!msg || typeof msg.content !== 'string') return;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const isLastUserMessage = role === 'user' && index === list.length - 1;

    if (isLastUserMessage && Array.isArray(images) && images.length > 0) {
      const contentArray = [{ type: 'text', text: msg.content }];
      images.forEach((img) => {
        const mimeType = img?.inlineData?.mimeType || img?.mimeType;
        const data = img?.inlineData?.data || img?.data;
        if (mimeType && data) {
          contentArray.push({
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${data}` }
          });
        }
      });
      out.push({ role: 'user', content: contentArray });
    } else {
      out.push({ role, content: msg.content });
    }
  });

  return out;
}

function parseOpenAIUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return normalizeUsage();
  }
  return normalizeUsage({
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens
  });
}

export function createOpenAIProvider({
  apiKey = config.ai.openaiApiKey,
  modelConfig = config.ai.modelConfig.openai,
  createClient = (key) => new OpenAI({ apiKey: key })
} = {}) {
  const defaultModel = modelConfig?.defaultModel || 'gpt-4o-mini';
  const capabilities = modelConfig?.capabilities || {
    vision: true,
    searchGrounding: false,
    tools: false,
    streaming: false
  };

  return {
    id: 'openai',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ system = '', messages = [], images = [], tools = null, stream = false, signal = null } = {}) {
      assertSupportedRequest('openai', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('openai', 'OPENAI_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('openai', 'Request was aborted before execution.', { code: 'ABORTED' });
      }

      const formattedMessages = buildOpenAIMessages({ system, messages, images });

      try {
        const client = createClient(apiKey);
        console.log(`[AI] Requesting response from OpenAI (model: ${defaultModel})...`);
        const requestOptions = signal ? { signal } : undefined;
        const response = await client.chat.completions.create(
          {
            model: defaultModel,
            messages: formattedMessages,
            temperature: 0.7
          },
          requestOptions
        );

        const content = response?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.length > 0) {
          console.log('[AI] OpenAI -> SUCCESS');
          return {
            text: content,
            usage: parseOpenAIUsage(response.usage),
            provider: 'openai',
            model: response.model || defaultModel
          };
        }

        throw createProviderError('openai', 'OpenAI returned an empty or malformed response.', {
          code: 'MALFORMED_RESPONSE'
        });
      } catch (err) {
        if (err?.name === 'ProviderError') throw err;

        const status = extractErrorStatus(err);
        const safeMsg = redactSecret(err?.message || 'OpenAI request failed', apiKey);
        console.warn(`[AI] OpenAI -> FAILURE: ${safeMsg}`);

        throw createProviderError('openai', safeMsg, {
          status,
          code:
            err?.name === 'AbortError'
              ? 'TIMEOUT'
              : isAuthStatus(status)
                ? 'AUTH_ERROR'
                : status === 429
                  ? 'RATE_LIMIT'
                  : 'PROVIDER_ERROR',
          secret: apiKey,
          cause: err
        });
      }
    }
  };
}

export const openaiProvider = createOpenAIProvider();
export default openaiProvider;
