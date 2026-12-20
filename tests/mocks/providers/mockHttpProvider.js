import OpenAI from 'openai';
import { createGeminiProvider } from '../../../server/ai/providers/gemini.js';
import { createOpenAIProvider } from '../../../server/ai/providers/openai.js';
import { createGroqProvider } from '../../../server/ai/providers/groq.js';
import { createOpenRouterProvider } from '../../../server/ai/providers/openrouter.js';
import { providerRegistry } from '../../../server/ai/providerRegistry.js';
import { modelRouter } from '../../../server/ai/modelRouter.js';

const encoder = new TextEncoder();

export function detectProviderFromUrl(url) {
  const u = String(url || '');
  if (u.includes('generativelanguage.googleapis.com')) {
    return u.includes(':embedContent') ? 'gemini-embedding' : 'gemini';
  }
  if (u.includes('api.groq.com')) return 'groq';
  if (u.includes('openrouter.ai')) return 'openrouter';
  if (u.includes('api.openai.com')) {
    return u.includes('/embeddings') ? 'openai-embedding' : 'openai';
  }
  return 'unknown';
}

function normalizeHeaders(headersInit) {
  const out = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[String(k).toLowerCase()] = String(v);
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

/**
 * Deterministic HTTP response builders matching each provider's wire format.
 */
export const providerResponses = {
  openaiText(text, { model = 'gpt-4o-mini', promptTokens = 12, completionTokens = 8, finishReason = 'stop' } = {}) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        id: 'chatcmpl-mock-1',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: text },
            finish_reason: finishReason
          }
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens
        }
      }
    };
  },

  openaiToolCalls(toolCalls, { model = 'gpt-4o-mini', content = null } = {}) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        id: 'chatcmpl-mock-tool',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content,
              tool_calls: toolCalls.map((tc, idx) => ({
                id: tc.id || `call_mock_${idx + 1}`,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {})
                }
              }))
            },
            finish_reason: 'tool_calls'
          }
        ],
        usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 }
      }
    };
  },

  openaiStream(chunks, { model = 'gpt-4o-mini', includeUsage = true, rawLines = null, errorAfterIndex = -1 } = {}) {
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      streamChunks: rawLines
        ? rawLines
        : [
            ...chunks.map((delta, idx) => ({
              data: `data: ${JSON.stringify({
                id: 'chatcmpl-stream-1',
                object: 'chat.completion.chunk',
                model,
                choices: [{ index: 0, delta: { content: delta }, finish_reason: null }]
              })}\n\n`,
              throwAfter: idx === errorAfterIndex
            })),
            ...(includeUsage
              ? [
                  {
                    data: `data: ${JSON.stringify({
                      id: 'chatcmpl-stream-1',
                      object: 'chat.completion.chunk',
                      model,
                      choices: [],
                      usage: { prompt_tokens: 10, completion_tokens: chunks.length * 3, total_tokens: 10 + chunks.length * 3 }
                    })}\n\n`
                  }
                ]
              : []),
            { data: 'data: [DONE]\n\n' }
          ]
    };
  },

  geminiText(text, { promptTokens = 14, completionTokens = 9, groundingMetadata = null } = {}) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        candidates: [
          {
            content: { role: 'model', parts: [{ text }] },
            finishReason: 'STOP',
            ...(groundingMetadata ? { groundingMetadata } : {})
          }
        ],
        usageMetadata: {
          promptTokenCount: promptTokens,
          candidatesTokenCount: completionTokens,
          totalTokenCount: promptTokens + completionTokens
        }
      }
    };
  },

  geminiToolCalls(toolCalls) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        candidates: [
          {
            content: {
              role: 'model',
              parts: toolCalls.map((tc) => ({
                functionCall: {
                  name: tc.name,
                  args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
                }
              }))
            },
            finishReason: 'STOP'
          }
        ],
        usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 10, totalTokenCount: 28 }
      }
    };
  },

  geminiStream(chunks) {
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      streamChunks: chunks.map((text, idx) => ({
        data: `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: idx === chunks.length - 1 ? 'STOP' : null }],
          ...(idx === chunks.length - 1
            ? { usageMetadata: { promptTokenCount: 11, candidatesTokenCount: chunks.length * 2, totalTokenCount: 11 + chunks.length * 2 } }
            : {})
        })}\n\n`
      }))
    };
  },

  openaiEmbedding(vector = [0.6, 0.8, 0.0], model = 'text-embedding-3-small') {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        object: 'list',
        model,
        data: [{ object: 'embedding', index: 0, embedding: vector }],
        usage: { prompt_tokens: 5, total_tokens: 5 }
      }
    };
  },

  geminiEmbedding(vector = [0.6, 0.8, 0.0]) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        embedding: { values: vector }
      }
    };
  },

  httpError(status, message, { headers = {}, code = null } = {}) {
    return {
      status,
      headers: { 'content-type': 'application/json', ...headers },
      body: {
        error: {
          message,
          ...(code ? { code } : {})
        }
      }
    };
  },

  malformedJson(rawText = '{not valid json') {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      rawBody: rawText
    };
  },

  emptyResponse() {
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { choices: [] }
    };
  },

  networkError(message = 'connect ECONNREFUSED') {
    return { networkError: new TypeError(message) };
  },

  timeoutError() {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    return { networkError: err };
  }
};

function buildReadableStream(streamChunks, signal) {
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        const abortErr = new Error('Stream aborted by caller');
        abortErr.name = 'AbortError';
        controller.error(abortErr);
        return;
      }
      if (index >= streamChunks.length) {
        controller.close();
        return;
      }
      const item = streamChunks[index++];
      const str = typeof item === 'string' ? item : item.data;
      if (typeof item === 'object' && typeof item.delayMs === 'number' && item.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, item.delayMs));
      }
      if (signal?.aborted) {
        const abortErr = new Error('Stream aborted by caller');
        abortErr.name = 'AbortError';
        controller.error(abortErr);
        return;
      }
      controller.enqueue(encoder.encode(str));
      if (typeof item === 'object' && item.throwAfter) {
        controller.error(new Error('Upstream stream connection reset'));
      }
    }
  });
}

/**
 * Creates a deterministic HTTP-level mock harness for all AI providers and embedding APIs.
 * Intercepts globalThis.fetch and fails fast on any unmocked external HTTP request.
 */
export function createMockHttpProviderHarness() {
  const queues = new Map();
  const defaultHandlers = new Map();
  const requests = [];
  const originalFetch = globalThis.fetch;

  function enqueue(providerKey, ...responses) {
    if (!queues.has(providerKey)) queues.set(providerKey, []);
    queues.get(providerKey).push(...responses);
  }

  function setDefault(providerKey, responseOrFn) {
    defaultHandlers.set(providerKey, responseOrFn);
  }

  async function mockFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    const method = (init.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const headers = normalizeHeaders(init.headers || (typeof input === 'object' ? input?.headers : undefined));
    const rawBody = typeof init.body === 'string' ? init.body : init.body ? String(init.body) : null;
    let parsedBody = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }
    }

    const provider = detectProviderFromUrl(url);
    const record = { url, method, headers, body: rawBody, parsedBody, provider };
    requests.push(record);

    if (init.signal?.aborted) {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    let nextSpec = null;
    const queue = queues.get(provider);
    if (queue && queue.length > 0) {
      nextSpec = queue.shift();
    } else if (defaultHandlers.has(provider)) {
      const handler = defaultHandlers.get(provider);
      nextSpec = typeof handler === 'function' ? await handler(record, init) : handler;
    } else {
      throw new Error(
        `UNMOCKED_EXTERNAL_HTTP: Refusing live network call to ${method} ${url} (provider: ${provider})`
      );
    }

    if (typeof nextSpec === 'function') {
      nextSpec = await nextSpec(record, init);
    }

    if (nextSpec.networkError) {
      throw nextSpec.networkError;
    }

    if (nextSpec.streamChunks) {
      const stream = buildReadableStream(nextSpec.streamChunks, init.signal);
      return new Response(stream, {
        status: nextSpec.status || 200,
        headers: nextSpec.headers || { 'content-type': 'text/event-stream' }
      });
    }

    const payloadText =
      typeof nextSpec.rawBody === 'string'
        ? nextSpec.rawBody
        : JSON.stringify(nextSpec.body ?? {});

    return new Response(payloadText, {
      status: nextSpec.status || 200,
      headers: nextSpec.headers || { 'content-type': 'application/json' }
    });
  }

  function install() {
    globalThis.fetch = mockFetch;
  }

  function restore() {
    globalThis.fetch = originalFetch;
    queues.clear();
    defaultHandlers.clear();
    requests.length = 0;
  }

  function reset() {
    queues.clear();
    defaultHandlers.clear();
    requests.length = 0;
  }

  function createProviders({
    geminiKey = 'test-gemini-key-0001',
    openaiKey = 'test-openai-key-0001',
    groqKey = 'test-groq-key-0001',
    openrouterKey = 'test-openrouter-key-0001'
  } = {}) {
    return {
      gemini: createGeminiProvider({ apiKey: geminiKey }),
      openai: createOpenAIProvider({
        apiKey: openaiKey,
        createClient: (key) => new OpenAI({ apiKey: key, fetch: mockFetch, maxRetries: 0 })
      }),
      groq: createGroqProvider({
        apiKey: groqKey,
        createClient: (key, baseURL) => new OpenAI({ apiKey: key, baseURL, fetch: mockFetch, maxRetries: 0 })
      }),
      openrouter: createOpenRouterProvider({ apiKey: openrouterKey })
    };
  }

  function bindToGlobalRegistry(vi, keyOptions = {}) {
    const providers = createProviders(keyOptions);
    const getSpy = vi.spyOn(providerRegistry, 'get').mockImplementation((id) => {
      const norm = typeof id === 'string' ? id.trim().toLowerCase() : '';
      return providers[norm] || null;
    });
    const listSpy = vi.spyOn(providerRegistry, 'listConfigured').mockImplementation(() =>
      Object.values(providers).filter((p) => p.isConfigured())
    );
    const streamSpy = vi.spyOn(providerRegistry, 'supportsStreaming').mockImplementation((id) => {
      const norm = typeof id === 'string' ? id.trim().toLowerCase() : '';
      return Boolean(providers[norm]?.capabilities?.streaming);
    });
    const generateSpy = vi.spyOn(providerRegistry, 'generate').mockImplementation(async (id, request = {}) => {
      const norm = typeof id === 'string' ? id.trim().toLowerCase() : '';
      const provider = providers[norm];
      if (!provider || !provider.isConfigured()) {
        const err = new Error(`Provider "${norm}" is not configured.`);
        err.code = 'NOT_CONFIGURED';
        throw err;
      }
      return provider.generate(request);
    });
    modelRouter.circuitBreaker.reset();
    return {
      providers,
      unbind() {
        getSpy.mockRestore();
        listSpy.mockRestore();
        streamSpy.mockRestore();
        generateSpy.mockRestore();
        modelRouter.circuitBreaker.reset();
      }
    };
  }

  return {
    fetch: mockFetch,
    requests,
    enqueue,
    setDefault,
    install,
    restore,
    reset,
    createProviders,
    bindToGlobalRegistry
  };
}
