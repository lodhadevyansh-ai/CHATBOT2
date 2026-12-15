import { GoogleGenAI } from '@google/genai';
import { config } from '../../config/index.js';
import {
  assertSupportedRequest,
  convertToolsForGemini,
  createProviderError,
  extractErrorStatus,
  fetchWithTimeout,
  isAuthStatus,
  normalizeToolCall,
  normalizeUsage,
  redactSecret
} from './base.js';

function formatGroundingCitations(text, groundingMetadata) {
  if (!text || !groundingMetadata) return text;

  const chunks = groundingMetadata.groundingChunks || [];
  const sources = [];
  const seenUrls = new Set();

  chunks.forEach((chunk, index) => {
    if (chunk.web && chunk.web.uri) {
      const url = chunk.web.uri;
      const title = chunk.web.title || `Source ${index + 1}`;
      if (!seenUrls.has(url)) {
        seenUrls.add(url);
        sources.push(`- [${title}](${url})`);
      }
    }
  });

  if (sources.length > 0) {
    return `${text.trim()}\n\n---\n### 🌐 **Sources & Live References**:\n${sources.join('\n')}`;
  }

  return text;
}

function buildGeminiContents({ messages = [], images = [] }) {
  const contents = [];

  const normalizedMessages = Array.isArray(messages) ? messages : [];
  for (let index = 0; index < normalizedMessages.length; index++) {
    const msg = normalizedMessages[index];
    if (!msg || typeof msg !== 'object') continue;

    // Group consecutive tool results into one user turn with functionResponse parts
    if (msg.role === 'tool' && typeof msg.name === 'string') {
      const responseParts = [];
      let cursor = index;
      while (cursor < normalizedMessages.length && normalizedMessages[cursor]?.role === 'tool') {
        const toolMsg = normalizedMessages[cursor];
        let parsedResp;
        try {
          parsedResp = typeof toolMsg.content === 'string' ? JSON.parse(toolMsg.content) : toolMsg.content;
        } catch {
          parsedResp = { result: String(toolMsg.content || '') };
        }
        if (parsedResp === null || typeof parsedResp !== 'object' || Array.isArray(parsedResp)) {
          parsedResp = { result: parsedResp };
        }
        responseParts.push({
          functionResponse: {
            name: toolMsg.name,
            response: parsedResp
          }
        });
        cursor += 1;
      }
      contents.push({ role: 'user', parts: responseParts });
      index = cursor - 1;
      continue;
    }

    // Assistant turn with Gemini functionCall parts
    if ((msg.role === 'assistant' || msg.role === 'model') && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const parts = [];
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        parts.push({ text: msg.content });
      }
      for (const tc of msg.toolCalls) {
        parts.push({
          functionCall: {
            name: tc.name,
            args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
          }
        });
      }
      contents.push({ role: 'model', parts });
      continue;
    }

    if (typeof msg.content !== 'string') continue;
    const role = msg.role === 'assistant' || msg.role === 'model' ? 'model' : 'user';
    const parts = [{ text: msg.content }];

    const isLastUserMessage = role === 'user' && index === normalizedMessages.length - 1;
    if (isLastUserMessage && Array.isArray(images) && images.length > 0) {
      images.forEach((img) => {
        if (img?.inlineData) {
          parts.push({ inlineData: img.inlineData });
        } else if (img?.mimeType && img?.data) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
        }
      });
    }

    contents.push({ role, parts });
  }

  return contents;
}

function extractGeminiFunctionCalls(payload, startIndex = 0) {
  if (!payload || typeof payload !== 'object') return [];
  const rawCalls = [];
  if (Array.isArray(payload.functionCalls) && payload.functionCalls.length > 0) {
    rawCalls.push(...payload.functionCalls);
  } else {
    const parts = payload?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (p && p.functionCall && typeof p.functionCall.name === 'string') {
          rawCalls.push(p.functionCall);
        }
      }
    }
  }
  return rawCalls
    .map((fc, idx) =>
      normalizeToolCall(
        {
          id: fc.id || `gemini_fc_${startIndex + idx + 1}_${fc.name}`,
          name: fc.name,
          parsedArguments: fc.args ?? {}
        },
        startIndex + idx
      )
    )
    .filter((tc) => Boolean(tc.name));
}

function parseGeminiUsage(usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== 'object') {
    return normalizeUsage();
  }
  return normalizeUsage({
    promptTokens: usageMetadata.promptTokenCount,
    completionTokens: usageMetadata.candidatesTokenCount,
    totalTokens: usageMetadata.totalTokenCount
  });
}

export function createGeminiProvider({
  apiKey = config.ai.geminiApiKey,
  modelConfig = config.ai.modelConfig.gemini,
  createClient = (key) => new GoogleGenAI({ apiKey: key })
} = {}) {
  const models = Array.isArray(modelConfig?.models) ? modelConfig.models : [modelConfig.defaultModel];
  const restFallbackModel = modelConfig?.restFallbackModel || models[0];
  const timeoutMs = modelConfig?.timeoutMs || 6000;
  const capabilities = modelConfig?.capabilities || {
    vision: true,
    searchGrounding: true,
    tools: false,
    streaming: true
  };

  function extractChunkText(chunk) {
    if (!chunk || typeof chunk !== 'object') return '';
    if (typeof chunk.text === 'string') return chunk.text;
    const parts = chunk?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    }
    return '';
  }

  return {
    id: 'gemini',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ model = null, system = '', messages = [], images = [], tools = null, stream = false, signal = null, onToken = null } = {}) {
      assertSupportedRequest('gemini', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('gemini', 'GEMINI_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('gemini', 'Request was aborted before execution.', { code: 'ABORTED', callerAborted: true });
      }

      const contents = buildGeminiContents({ messages, images });
      const geminiTools = convertToolsForGemini(tools);
      const enableGrounding =
        Array.isArray(geminiTools) &&
        geminiTools.some((t) => t && typeof t === 'object' && Object.prototype.hasOwnProperty.call(t, 'googleSearch'));
      const sdkConfig = {};
      if (system && typeof system === 'string' && system.trim()) {
        sdkConfig.systemInstruction = system;
      }
      if (geminiTools) {
        sdkConfig.tools = geminiTools;
      }
      if (signal) {
        sdkConfig.abortSignal = signal;
      }

      let lastError = null;
      let authFailed = false;
      let emittedAnyChunk = false;

      const targetModels =
        typeof model === 'string' && models.includes(model)
          ? [model]
          : models;

      // 1. Primary SDK path across configured Gemini models (stops immediately on 401/403, abort, or partial emission)
      try {
        const ai = createClient(apiKey);
        for (const modelName of targetModels) {
          if (signal?.aborted) {
            throw createProviderError('gemini', 'Request aborted.', { code: 'ABORTED', callerAborted: true });
          }

          console.log(`[AI GEMINI] ${stream ? 'streaming ' : ''}request started for model: ${modelName}`);
          try {
            if (stream) {
              const streamResponse = await ai.models.generateContentStream({
                model: modelName,
                contents,
                config: sdkConfig
              });

              let fullText = '';
              let lastUsageMetadata = null;
              let lastGroundingMetadata = null;
              const streamedFunctionCalls = [];

              for await (const chunk of streamResponse) {
                if (signal?.aborted) {
                  const abortErr = createProviderError('gemini', 'Request aborted during streaming.', {
                    code: 'ABORTED',
                    callerAborted: true
                  });
                  abortErr.partialOutput = emittedAnyChunk;
                  throw abortErr;
                }

                if (chunk?.usageMetadata) {
                  lastUsageMetadata = chunk.usageMetadata;
                }
                if (chunk?.candidates?.[0]?.groundingMetadata) {
                  lastGroundingMetadata = chunk.candidates[0].groundingMetadata;
                }

                const chunkCalls = extractGeminiFunctionCalls(chunk, streamedFunctionCalls.length);
                if (chunkCalls.length > 0) {
                  streamedFunctionCalls.push(...chunkCalls);
                }

                const delta = extractChunkText(chunk);
                if (delta.length > 0) {
                  emittedAnyChunk = true;
                  fullText += delta;
                  if (typeof onToken === 'function') {
                    onToken(delta);
                  }
                }
              }

              if (streamedFunctionCalls.length > 0) {
                return {
                  text: fullText,
                  toolCalls: streamedFunctionCalls,
                  finishReason: 'tool_calls',
                  usage: parseGeminiUsage(lastUsageMetadata),
                  provider: 'gemini',
                  model: modelName
                };
              }

              if (fullText.length > 0) {
                console.log(`[AI GEMINI RESULT] (stream) success: true, model: ${modelName}, HTTP status: 200`);
                const finalText = formatGroundingCitations(fullText, lastGroundingMetadata);
                if (finalText.length > fullText.length && typeof onToken === 'function') {
                  onToken(finalText.slice(fullText.length));
                }
                return {
                  text: finalText,
                  usage: parseGeminiUsage(lastUsageMetadata),
                  provider: 'gemini',
                  model: modelName
                };
              }

              lastError = createProviderError('gemini', `Empty or malformed stream response from model ${modelName}.`, {
                code: 'MALFORMED_RESPONSE'
              });
              continue;
            }

            const response = await ai.models.generateContent({
              model: modelName,
              contents,
              config: sdkConfig
            });

            const functionCalls = extractGeminiFunctionCalls(response, 0);
            if (functionCalls.length > 0) {
              return {
                text: typeof response?.text === 'string' ? response.text : '',
                toolCalls: functionCalls,
                finishReason: 'tool_calls',
                usage: parseGeminiUsage(response?.usageMetadata),
                provider: 'gemini',
                model: modelName
              };
            }

            if (response && typeof response.text === 'string' && response.text.length > 0) {
              console.log(`[AI GEMINI RESULT] success: true, model: ${modelName}, HTTP status: 200`);
              const metadata = response.candidates?.[0]?.groundingMetadata;
              return {
                text: formatGroundingCitations(response.text, metadata),
                usage: parseGeminiUsage(response.usageMetadata),
                provider: 'gemini',
                model: modelName
              };
            }

            lastError = createProviderError('gemini', `Empty or malformed response from model ${modelName}.`, {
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
            const safeMsg = redactSecret(modelErr?.message || 'Error', apiKey).substring(0, 180);
            console.warn(
              `[AI GEMINI RESULT] model: ${modelName}, success: false, HTTP status: ${status || 'API_ERR'}, error message: "${safeMsg}"`
            );

            lastError = createProviderError('gemini', safeMsg, {
              status,
              code: signal?.aborted
                ? 'ABORTED'
                : modelErr?.name === 'AbortError'
                  ? 'TIMEOUT'
                  : isAuthStatus(status)
                    ? 'AUTH_ERROR'
                    : status === 429
                      ? 'RATE_LIMIT'
                      : 'PROVIDER_ERROR',
              callerAborted: Boolean(signal?.aborted),
              secret: apiKey,
              cause: modelErr
            });

            if (emittedAnyChunk) {
              lastError.partialOutput = true;
              throw lastError;
            }

            // Never retry remaining models or REST fallback on authentication failure or caller abort
            if (isAuthStatus(status) || signal?.aborted) {
              authFailed = isAuthStatus(status);
              break;
            }
          }
        }
      } catch (initErr) {
        if (initErr?.name === 'ProviderError') {
          throw initErr;
        }
        lastError = createProviderError('gemini', initErr?.message || 'SDK initialization failed', {
          secret: apiKey,
          cause: initErr
        });
      }

      if (authFailed || signal?.aborted || emittedAnyChunk) {
        throw lastError || createProviderError('gemini', 'Gemini generation aborted.', { code: 'ABORTED', callerAborted: Boolean(signal?.aborted) });
      }

      // 2. Single controlled REST fallback (replaces the old duplicate 4-model REST loop)
      try {
        const restAction = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${restFallbackModel}:${restAction}key=${apiKey}`;
        const payload = { contents };
        if (system && typeof system === 'string' && system.trim()) {
          payload.systemInstruction = { parts: [{ text: system }] };
        }
        if (enableGrounding) {
          payload.tools = [{ googleSearch: {} }];
        }

        const res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          },
          timeoutMs,
          signal
        );

        if (stream && res.ok && res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let fullText = '';
          let lastUsageMetadata = null;
          let lastGroundingMetadata = null;

          while (true) {
            if (signal?.aborted) {
              try { await reader.cancel(); } catch { /* ignore */ }
              const abortErr = createProviderError('gemini', 'Request aborted during REST streaming.', {
                code: 'ABORTED',
                callerAborted: true
              });
              abortErr.partialOutput = emittedAnyChunk;
              throw abortErr;
            }
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr || jsonStr === '[DONE]') continue;
              try {
                const parsed = JSON.parse(jsonStr);
                if (parsed?.usageMetadata) lastUsageMetadata = parsed.usageMetadata;
                if (parsed?.candidates?.[0]?.groundingMetadata) {
                  lastGroundingMetadata = parsed.candidates[0].groundingMetadata;
                }
                const delta = extractChunkText(parsed);
                if (delta.length > 0) {
                  emittedAnyChunk = true;
                  fullText += delta;
                  if (typeof onToken === 'function') {
                    onToken(delta);
                  }
                }
              } catch {
                // Ignore incomplete/non-JSON SSE frames
              }
            }
          }

          if (fullText.length > 0) {
            console.log(`[AI GEMINI RESULT] (REST stream) success: true, model: ${restFallbackModel}, HTTP status: ${res.status}`);
            const finalText = formatGroundingCitations(fullText, lastGroundingMetadata);
            if (finalText.length > fullText.length && typeof onToken === 'function') {
              onToken(finalText.slice(fullText.length));
            }
            return {
              text: finalText,
              usage: parseGeminiUsage(lastUsageMetadata),
              provider: 'gemini',
              model: restFallbackModel
            };
          }

          lastError = createProviderError('gemini', `Empty or malformed REST stream response (${res.status})`, {
            status: res.status || null,
            code: 'MALFORMED_RESPONSE'
          });
        } else {
          const data = await res.json();
          const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

          if (res.ok && typeof candidateText === 'string' && candidateText.length > 0) {
            console.log(`[AI GEMINI RESULT] success: true (REST API), model: ${restFallbackModel}, HTTP status: ${res.status}`);
            const metadata = data.candidates[0].groundingMetadata;
            const finalText = formatGroundingCitations(candidateText, metadata);
            if (stream && typeof onToken === 'function') {
              onToken(finalText);
            }
            return {
              text: finalText,
              usage: parseGeminiUsage(data.usageMetadata),
              provider: 'gemini',
              model: restFallbackModel
            };
          }

          const status = data?.error?.code || res.status || null;
          const safeMsg = redactSecret(data?.error?.message || `Malformed or empty REST response (${res.status})`, apiKey);
          console.warn(
            `[AI GEMINI RESULT] REST model: ${restFallbackModel}, success: false, HTTP status: ${status || 'ERR'}, error message: "${safeMsg.substring(0, 180)}"`
          );

          lastError = createProviderError('gemini', safeMsg, {
            status,
            code: isAuthStatus(status) ? 'AUTH_ERROR' : status === 429 ? 'RATE_LIMIT' : 'MALFORMED_RESPONSE',
            secret: apiKey
          });
        }
      } catch (restErr) {
        if (restErr?.name === 'ProviderError') {
          throw restErr;
        }
        const safeMsg = redactSecret(restErr?.message || 'REST fallback failed', apiKey);
        console.warn(`[AI GEMINI RESULT] REST model ${restFallbackModel} fetch skipped: ${safeMsg}`);
        lastError = createProviderError('gemini', safeMsg, {
          code: signal?.aborted ? 'ABORTED' : restErr?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER_ERROR',
          callerAborted: Boolean(signal?.aborted),
          secret: apiKey,
          cause: restErr
        });
        if (emittedAnyChunk) {
          lastError.partialOutput = true;
        }
      }

      throw lastError || createProviderError('gemini', 'Gemini generation failed.');
    }
  };
}

export const geminiProvider = createGeminiProvider();
export default geminiProvider;
