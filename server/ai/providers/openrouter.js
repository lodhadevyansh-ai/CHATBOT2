import { config } from '../../config/index.js';
import {
  accumulateStreamToolCallDeltas,
  assertSupportedRequest,
  convertToolsForOpenAI,
  createProviderError,
  fetchWithTimeout,
  finalizeAccumulatedToolCalls,
  isAuthStatus,
  normalizeToolCall,
  normalizeUsage,
  redactSecret
} from './base.js';

function buildOpenRouterMessages({ system, messages = [], images = [] }) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: system });
  }

  const list = Array.isArray(messages) ? messages : [];
  list.forEach((msg, index) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.role === 'tool' && typeof msg.toolCallId === 'string') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? {})
      });
      return;
    }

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

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

export function createOpenRouterProvider({
  apiKey = config.ai.openrouterApiKey,
  modelConfig = config.ai.modelConfig.openrouter
} = {}) {
  const defaultModel = modelConfig?.defaultModel || 'meta-llama/llama-3.3-70b-instruct:free';
  const endpoint = modelConfig?.endpoint || 'https://openrouter.ai/api/v1/chat/completions';
  const timeoutMs = Math.max(modelConfig?.timeoutMs || 20000, 15000);
  const capabilities = {
    vision: Boolean(modelConfig?.capabilities?.vision),
    searchGrounding: false,
    tools: modelConfig?.capabilities?.tools !== undefined ? Boolean(modelConfig.capabilities.tools) : true,
    streaming: modelConfig?.capabilities?.streaming !== undefined ? Boolean(modelConfig.capabilities.streaming) : true
  };

  return {
    id: 'openrouter',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ model = null, system = '', messages = [], images = [], tools = null, maxTokens = null, stream = false, signal = null, onToken = null } = {}) {
      assertSupportedRequest('openrouter', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('openrouter', 'OPENROUTER_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('openrouter', 'Request was aborted before execution.', { code: 'ABORTED', callerAborted: true });
      }

      const targetModel = typeof model === 'string' && model.trim() ? model.trim() : defaultModel;
      const formattedMessages = buildOpenRouterMessages({ system, messages, images });
      const openRouterTools = convertToolsForOpenAI(tools);
      const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': config.frontendUrl || 'http://localhost:5173',
        'X-Title': 'CHATBOT2'
      };
      const safeMaxTokens = Number.isInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, 4096) : 2048;
      const bodyPayload = {
        model: targetModel,
        messages: formattedMessages,
        max_tokens: safeMaxTokens,
        ...(stream ? { stream: true } : {}),
        ...(openRouterTools ? { tools: openRouterTools, tool_choice: 'auto' } : {})
      };

      let emittedAnyChunk = false;

      try {
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload)
          },
          timeoutMs,
          signal
        );

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          const msg = data?.error?.message || `OpenRouter HTTP ${res.status}`;
          const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers) : null;
          const err = createProviderError('openrouter', msg, {
            status: res.status,
            code: isAuthStatus(res.status) ? 'AUTH_ERROR' : res.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR',
            secret: apiKey
          });
          if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
          throw err;
        }

        if (stream && res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let fullText = '';
          let resolvedModel = targetModel;
          let finalUsage = null;
          const toolCallAccumulator = new Map();

          while (true) {
            if (signal?.aborted) {
              try { await reader.cancel(); } catch { /* ignore */ }
              const abortErr = createProviderError('openrouter', 'Request aborted during streaming.', {
                code: 'ABORTED',
                callerAborted: true
              });
              abortErr.partialOutput = emittedAnyChunk;
              throw abortErr;
            }
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line || !line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (payload === '[DONE]') continue;
              let chunk;
              try {
                chunk = JSON.parse(payload);
              } catch {
                continue;
              }
              if (chunk?.model) resolvedModel = chunk.model;
              if (chunk?.usage) finalUsage = chunk.usage;
              const deltaToolCalls = chunk?.choices?.[0]?.delta?.tool_calls;
              if (Array.isArray(deltaToolCalls) && deltaToolCalls.length > 0) {
                accumulateStreamToolCallDeltas(toolCallAccumulator, deltaToolCalls);
              }
              const delta = chunk?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string' && delta.length > 0) {
                fullText += delta;
                emittedAnyChunk = true;
                if (typeof onToken === 'function') {
                  onToken(delta);
                }
              }
            }
          }

          const toolCalls = finalizeAccumulatedToolCalls(toolCallAccumulator);
          if (fullText.length > 0 || toolCalls.length > 0) {
            return {
              text: fullText,
              usage: parseOpenRouterUsage(finalUsage),
              provider: 'openrouter',
              model: resolvedModel,
              ...(toolCalls.length > 0 ? { toolCalls } : {})
            };
          }

          throw createProviderError('openrouter', 'OpenRouter stream completed with empty content.', {
            status: res.status || null,
            code: 'MALFORMED_RESPONSE'
          });
        }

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

        const msgObj = data?.choices?.[0]?.message;
        const content = typeof msgObj?.content === 'string' ? msgObj.content : '';
        const rawToolCalls = Array.isArray(msgObj?.tool_calls) ? msgObj.tool_calls : [];
        const toolCalls = rawToolCalls.map((tc, idx) => normalizeToolCall(tc, idx)).filter((tc) => Boolean(tc.name));

        if (content.length > 0 || toolCalls.length > 0) {
          return {
            text: content,
            usage: parseOpenRouterUsage(data.usage),
            provider: 'openrouter',
            model: data.model || targetModel,
            ...(toolCalls.length > 0 ? { toolCalls } : {})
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
