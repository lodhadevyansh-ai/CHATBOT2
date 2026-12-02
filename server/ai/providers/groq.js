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

function buildGroqMessages({ system, messages = [] }) {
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

function parseGroqUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return normalizeUsage();
  }
  return normalizeUsage({
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens
  });
}

export function createGroqProvider({
  apiKey = config.ai.groqApiKey,
  modelConfig = config.ai.modelConfig.groq,
  createClient = (key, baseURL) => new OpenAI({ apiKey: key, baseURL })
} = {}) {
  const models = Array.isArray(modelConfig?.models) ? modelConfig.models : [modelConfig.defaultModel];
  const baseURL = modelConfig?.baseURL || 'https://api.groq.com/openai/v1';
  const capabilities = modelConfig?.capabilities || {
    vision: false,
    searchGrounding: false,
    tools: false,
    streaming: false
  };

  return {
    id: 'groq',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ system = '', messages = [], tools = null, stream = false, signal = null } = {}) {
      assertSupportedRequest('groq', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('groq', 'GROQ_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('groq', 'Request was aborted before execution.', { code: 'ABORTED' });
      }

      const formattedMessages = buildGroqMessages({ system, messages });
      const groqClient = createClient(apiKey, baseURL);

      let lastError = null;

      for (const modelName of models) {
        if (signal?.aborted) {
          throw createProviderError('groq', 'Request aborted.', { code: 'ABORTED' });
        }

        try {
          console.log(`[AI GROQ] Requesting response from Groq (model: ${modelName})...`);
          const requestOptions = signal ? { signal } : undefined;
          const response = await groqClient.chat.completions.create(
            {
              model: modelName,
              messages: formattedMessages,
              temperature: 0.7
            },
            requestOptions
          );

          const content = response?.choices?.[0]?.message?.content;
          if (typeof content === 'string' && content.length > 0) {
            console.log(`[AI GROQ RESULT] success: true, model: ${modelName}`);
            return {
              text: content,
              usage: parseGroqUsage(response.usage),
              provider: 'groq',
              model: response.model || modelName
            };
          }

          lastError = createProviderError('groq', `Groq model ${modelName} returned an empty or malformed response.`, {
            code: 'MALFORMED_RESPONSE'
          });
        } catch (modelErr) {
          const status = extractErrorStatus(modelErr);
          const errType =
            status === 429
              ? 'RATE_LIMIT_429'
              : isAuthStatus(status)
                ? 'AUTH_ERROR'
                : status === 404
                  ? 'MODEL_UNAVAILABLE'
                  : 'PROVIDER_ERROR';

          const safeMsg = redactSecret(modelErr?.message || 'Error', apiKey).substring(0, 150);
          console.warn(
            `[AI GROQ RESULT] model: ${modelName}, success: false, type: ${errType}, HTTP status: ${status || 'ERR'}, message: "${safeMsg}"`
          );

          lastError = createProviderError('groq', safeMsg, {
            status,
            code: modelErr?.name === 'AbortError' ? 'TIMEOUT' : errType,
            secret: apiKey,
            cause: modelErr
          });

          // If authentication error, do not retry remaining models with invalid key
          if (isAuthStatus(status)) {
            break;
          }
        }
      }

      throw lastError || createProviderError('groq', 'Groq generation failed.');
    }
  };
}

export const groqProvider = createGroqProvider();
export default groqProvider;
