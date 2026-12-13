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
    streaming: true
  };

  return {
    id: 'groq',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ model = null, system = '', messages = [], tools = null, stream = false, signal = null, onToken = null } = {}) {
      assertSupportedRequest('groq', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('groq', 'GROQ_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('groq', 'Request was aborted before execution.', { code: 'ABORTED', callerAborted: true });
      }

      const formattedMessages = buildGroqMessages({ system, messages });
      const groqClient = createClient(apiKey, baseURL);
      const targetModels =
        typeof model === 'string' && models.includes(model)
          ? [model]
          : models;

      let lastError = null;

      for (const modelName of targetModels) {
        if (signal?.aborted) {
          throw createProviderError('groq', 'Request aborted.', { code: 'ABORTED', callerAborted: true });
        }

        let emittedAnyChunk = false;

        try {
          const requestOptions = signal ? { signal } : undefined;

          if (stream) {
            console.log(`[AI GROQ] Requesting streaming response from Groq (model: ${modelName})...`);
            const streamResponse = await groqClient.chat.completions.create(
              {
                model: modelName,
                messages: formattedMessages,
                temperature: 0.7,
                stream: true
              },
              requestOptions
            );

            let fullText = '';
            let resolvedModel = modelName;
            let finalUsage = null;

            for await (const chunk of streamResponse) {
              if (signal?.aborted) {
                try { streamResponse?.controller?.abort?.(); } catch { /* ignore */ }
                const abortErr = createProviderError('groq', 'Request aborted during streaming.', {
                  code: 'ABORTED',
                  callerAborted: true
                });
                abortErr.partialOutput = emittedAnyChunk;
                throw abortErr;
              }

              if (chunk?.model) {
                resolvedModel = chunk.model;
              }
              const chunkUsage = chunk?.x_groq?.usage || chunk?.usage;
              if (chunkUsage && typeof chunkUsage === 'object') {
                finalUsage = chunkUsage;
              }

              const delta = chunk?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string' && delta.length > 0) {
                emittedAnyChunk = true;
                fullText += delta;
                if (typeof onToken === 'function') {
                  onToken(delta);
                }
              }
            }

            if (fullText.length > 0) {
              console.log(`[AI GROQ RESULT] (stream) success: true, model: ${resolvedModel}`);
              return {
                text: fullText,
                usage: parseGroqUsage(finalUsage),
                provider: 'groq',
                model: resolvedModel
              };
            }

            lastError = createProviderError('groq', `Groq model ${modelName} stream returned an empty or malformed response.`, {
              code: 'MALFORMED_RESPONSE'
            });
            continue;
          }

          console.log(`[AI GROQ] Requesting response from Groq (model: ${modelName})...`);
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
          if (modelErr?.name === 'ProviderError') {
            if (emittedAnyChunk) modelErr.partialOutput = true;
            if (emittedAnyChunk || signal?.aborted || modelErr.code === 'ABORTED') {
              throw modelErr;
            }
            lastError = modelErr;
            continue;
          }

          const status = extractErrorStatus(modelErr);
          const errType =
            signal?.aborted
              ? 'ABORTED'
              : status === 429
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
            code: signal?.aborted ? 'ABORTED' : modelErr?.name === 'AbortError' ? 'TIMEOUT' : errType,
            callerAborted: Boolean(signal?.aborted),
            secret: apiKey,
            cause: modelErr
          });

          if (emittedAnyChunk) {
            lastError.partialOutput = true;
            throw lastError;
          }

          // Never retry remaining models on auth failure or caller abort
          if (isAuthStatus(status) || signal?.aborted) {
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
