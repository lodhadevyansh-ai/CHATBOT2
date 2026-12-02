import { GoogleGenAI } from '@google/genai';
import { config } from '../../config/index.js';
import {
  assertSupportedRequest,
  createProviderError,
  extractErrorStatus,
  fetchWithTimeout,
  isAuthStatus,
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

function buildGeminiContents({ system, messages = [], images = [] }) {
  const contents = [];

  if (system) {
    contents.push(
      { role: 'user', parts: [{ text: system }] },
      {
        role: 'model',
        parts: [
          {
            text: 'Understood! I will follow strict current news grounding rules, verify publication dates, rely strictly on retrieved live sources, and present accurate news updates.'
          }
        ]
      }
    );
  }

  const normalizedMessages = Array.isArray(messages) ? messages : [];
  normalizedMessages.forEach((msg, index) => {
    if (!msg || typeof msg.content !== 'string') return;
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
  });

  return contents;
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
    streaming: false
  };

  return {
    id: 'gemini',
    capabilities,
    isConfigured() {
      return Boolean(apiKey);
    },

    async generate({ system = '', messages = [], images = [], tools = null, stream = false, signal = null } = {}) {
      assertSupportedRequest('gemini', capabilities, { stream, tools });

      if (!apiKey) {
        throw createProviderError('gemini', 'GEMINI_API_KEY is not configured.', { code: 'NOT_CONFIGURED' });
      }

      if (signal?.aborted) {
        throw createProviderError('gemini', 'Request was aborted before execution.', { code: 'ABORTED' });
      }

      const contents = buildGeminiContents({ system, messages, images });
      const enableGrounding =
        Array.isArray(tools) &&
        tools.some((t) => t && typeof t === 'object' && Object.prototype.hasOwnProperty.call(t, 'googleSearch'));
      const sdkConfig = enableGrounding ? { tools: [{ googleSearch: {} }] } : {};

      let lastError = null;
      let authFailed = false;

      // 1. Primary SDK path across configured Gemini models (stops immediately on 401/403)
      try {
        const ai = createClient(apiKey);
        for (const modelName of models) {
          if (signal?.aborted) {
            throw createProviderError('gemini', 'Request aborted.', { code: 'ABORTED' });
          }

          console.log(`[AI GEMINI] request started for model: ${modelName}`);
          try {
            const response = await ai.models.generateContent({
              model: modelName,
              contents,
              config: sdkConfig
            });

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
            const status = extractErrorStatus(modelErr);
            const safeMsg = redactSecret(modelErr?.message || 'Error', apiKey).substring(0, 180);
            console.warn(
              `[AI GEMINI RESULT] model: ${modelName}, success: false, HTTP status: ${status || 'API_ERR'}, error message: "${safeMsg}"`
            );

            lastError = createProviderError('gemini', safeMsg, {
              status,
              code: isAuthStatus(status) ? 'AUTH_ERROR' : status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR',
              secret: apiKey,
              cause: modelErr
            });

            // Never retry remaining models or REST fallback on authentication failure
            if (isAuthStatus(status)) {
              authFailed = true;
              break;
            }
          }
        }
      } catch (initErr) {
        lastError = createProviderError('gemini', initErr?.message || 'SDK initialization failed', {
          secret: apiKey,
          cause: initErr
        });
      }

      if (authFailed) {
        throw lastError;
      }

      // 2. Single controlled REST fallback (replaces the old duplicate 4-model REST loop)
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${restFallbackModel}:generateContent?key=${apiKey}`;
        const payload = { contents };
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

        const data = await res.json();
        const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

        if (res.ok && typeof candidateText === 'string' && candidateText.length > 0) {
          console.log(`[AI GEMINI RESULT] success: true (REST API), model: ${restFallbackModel}, HTTP status: ${res.status}`);
          const metadata = data.candidates[0].groundingMetadata;
          return {
            text: formatGroundingCitations(candidateText, metadata),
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
      } catch (restErr) {
        const safeMsg = redactSecret(restErr?.message || 'REST fallback failed', apiKey);
        console.warn(`[AI GEMINI RESULT] REST model ${restFallbackModel} fetch skipped: ${safeMsg}`);
        lastError = createProviderError('gemini', safeMsg, {
          code: restErr?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER_ERROR',
          secret: apiKey,
          cause: restErr
        });
      }

      throw lastError || createProviderError('gemini', 'Gemini generation failed.');
    }
  };
}

export const geminiProvider = createGeminiProvider();
export default geminiProvider;
