import OpenAI from 'openai';
import { config } from '../../config/index.js';
import {
  accumulateStreamToolCallDeltas,
  assertSupportedRequest,
  convertToolsForOpenAI,
  createProviderError,
  extractErrorStatus,
  finalizeAccumulatedToolCalls,
  isAuthStatus,
  normalizeToolCall,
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
    if (!msg || typeof msg !== 'object') return;

    // Tool result message
    if (msg.role === 'tool' && typeof msg.toolCallId === 'string') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? {})
      });
      return;
    }

    // Assistant message containing tool calls
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: typeof msg.content === 'string' && msg.content.length > 0 ? msg.content : null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.rawArguments === 'string' ? tc.rawArguments : JSON.stringify(tc.arguments ?? {})
          }
        }))
      });
      return;
    }

    if (typeof msg.content !== 'string') return;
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
    streaming: true
  };

  return {
    id: 'openai',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ model = null, system = '', messages = [], images = [], tools = null, stream = false, signal = null, onToken = null } = {}) {
      assertSupportedRequest('openai', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('openai', 'OPENAI_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('openai', 'Request was aborted before execution.', { code: 'ABORTED', callerAborted: true });
      }

      const targetModel = typeof model === 'string' && model.trim() ? model.trim() : defaultModel;
      const formattedMessages = buildOpenAIMessages({ system, messages, images });
      const openAITools = convertToolsForOpenAI(tools);
      let emittedAnyChunk = false;

      try {
        const client = createClient(apiKey);
        const requestOptions = signal ? { signal } : undefined;

        if (stream) {
          console.log(`[AI] Requesting streaming response from OpenAI (model: ${targetModel})...`);
          const streamResponse = await client.chat.completions.create(
            {
              model: targetModel,
              messages: formattedMessages,
              temperature: 0.7,
              stream: true,
              stream_options: { include_usage: true },
              ...(openAITools ? { tools: openAITools, tool_choice: 'auto' } : {})
            },
            requestOptions
          );

          let fullText = '';
          let resolvedModel = targetModel;
          let finalUsage = null;
          const toolCallAccumulator = new Map();

          for await (const chunk of streamResponse) {
            if (signal?.aborted) {
              try { streamResponse?.controller?.abort?.(); } catch { /* ignore */ }
              const abortErr = createProviderError('openai', 'Request aborted during streaming.', {
                code: 'ABORTED',
                callerAborted: true
              });
              abortErr.partialOutput = emittedAnyChunk;
              throw abortErr;
            }

            if (chunk?.model) {
              resolvedModel = chunk.model;
            }
            if (chunk?.usage && typeof chunk.usage === 'object') {
              finalUsage = chunk.usage;
            }

            const deltaToolCalls = chunk?.choices?.[0]?.delta?.tool_calls;
            if (Array.isArray(deltaToolCalls) && deltaToolCalls.length > 0) {
              accumulateStreamToolCallDeltas(toolCallAccumulator, deltaToolCalls);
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

          const streamToolCalls = finalizeAccumulatedToolCalls(toolCallAccumulator);
          if (streamToolCalls.length > 0) {
            return {
              text: fullText,
              toolCalls: streamToolCalls,
              finishReason: 'tool_calls',
              usage: parseOpenAIUsage(finalUsage),
              provider: 'openai',
              model: resolvedModel
            };
          }

          if (fullText.length > 0) {
            console.log('[AI] OpenAI (stream) -> SUCCESS');
            return {
              text: fullText,
              usage: parseOpenAIUsage(finalUsage),
              provider: 'openai',
              model: resolvedModel
            };
          }

          throw createProviderError('openai', 'OpenAI stream returned an empty or malformed response.', {
            code: 'MALFORMED_RESPONSE'
          });
        }

        console.log(`[AI] Requesting response from OpenAI (model: ${targetModel})...`);
        const response = await client.chat.completions.create(
          {
            model: targetModel,
            messages: formattedMessages,
            temperature: 0.7,
            ...(openAITools ? { tools: openAITools, tool_choice: 'auto' } : {})
          },
          requestOptions
        );

        const messageObj = response?.choices?.[0]?.message;
        const rawToolCalls = Array.isArray(messageObj?.tool_calls) ? messageObj.tool_calls : [];
        if (rawToolCalls.length > 0) {
          const normalizedCalls = rawToolCalls
            .map((tc, idx) =>
              normalizeToolCall(
                { id: tc?.id, name: tc?.function?.name, rawArguments: tc?.function?.arguments },
                idx
              )
            )
            .filter((tc) => Boolean(tc.name));

          if (normalizedCalls.length > 0) {
            return {
              text: typeof messageObj?.content === 'string' ? messageObj.content : '',
              toolCalls: normalizedCalls,
              finishReason: 'tool_calls',
              usage: parseOpenAIUsage(response.usage),
              provider: 'openai',
              model: response.model || targetModel
            };
          }
        }

        const content = messageObj?.content;
        if (typeof content === 'string' && content.length > 0) {
          console.log('[AI] OpenAI -> SUCCESS');
          return {
            text: content,
            usage: parseOpenAIUsage(response.usage),
            provider: 'openai',
            model: response.model || targetModel
          };
        }

        throw createProviderError('openai', 'OpenAI returned an empty or malformed response.', {
          code: 'MALFORMED_RESPONSE'
        });
      } catch (err) {
        if (err?.name === 'ProviderError') {
          if (emittedAnyChunk) err.partialOutput = true;
          throw err;
        }

        const status = extractErrorStatus(err);
        const safeMsg = redactSecret(err?.message || 'OpenAI request failed', apiKey);
        console.warn(`[AI] OpenAI -> FAILURE: ${safeMsg}`);

        const providerErr = createProviderError('openai', safeMsg, {
          status,
          code:
            signal?.aborted
              ? 'ABORTED'
              : err?.name === 'AbortError'
                ? 'TIMEOUT'
                : isAuthStatus(status)
                  ? 'AUTH_ERROR'
                  : status === 429
                    ? 'RATE_LIMIT'
                    : 'PROVIDER_ERROR',
          callerAborted: Boolean(signal?.aborted),
          secret: apiKey,
          cause: err
        });
        if (emittedAnyChunk) {
          providerErr.partialOutput = true;
        }
        throw providerErr;
      }
    }
  };
}

export const openaiProvider = createOpenAIProvider();
export default openaiProvider;
