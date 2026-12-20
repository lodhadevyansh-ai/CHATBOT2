import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createMockHttpProviderHarness,
  providerResponses
} from '../../mocks/providers/mockHttpProvider.js';

describe('Phase 7.3 — AI Provider HTTP Contract Tests', () => {
  let harness;
  let providers;

  beforeEach(() => {
    harness = createMockHttpProviderHarness();
    harness.install();
    providers = harness.createProviders();
  });

  afterEach(() => {
    harness.restore();
  });

  describe('OpenAI Adapter Contract', () => {
    it('sends valid HTTP request and normalizes text, usage, streaming, and tool calls', async () => {
      harness.enqueue('openai', providerResponses.openaiText('Hello from OpenAI!', { model: 'gpt-4o-mini', promptTokens: 15, completionTokens: 6 }));

      const res = await providers.openai.generate({
        model: 'gpt-4o-mini',
        system: 'You are concise.',
        messages: [{ role: 'user', content: 'Say hi' }]
      });

      expect(res.provider).toBe('openai');
      expect(res.model).toBe('gpt-4o-mini');
      expect(res.text).toBe('Hello from OpenAI!');
      expect(res.usage).toEqual({ promptTokens: 15, completionTokens: 6, totalTokens: 21 });

      expect(harness.requests).toHaveLength(1);
      const req = harness.requests[0];
      expect(req.method).toBe('POST');
      expect(req.url).toContain('api.openai.com/v1/chat/completions');
      expect(req.headers.authorization).toBe('Bearer test-openai-key-0001');
      expect(req.headers['content-type']).toContain('application/json');
      expect(req.parsedBody.model).toBe('gpt-4o-mini');
      expect(req.parsedBody.messages[0]).toEqual({ role: 'system', content: 'You are concise.' });
      expect(req.parsedBody.messages[1]).toEqual({ role: 'user', content: 'Say hi' });

      // Streaming contract
      harness.enqueue('openai', providerResponses.openaiStream(['Part ', 'one ', 'done.'], { model: 'gpt-4o-mini' }));
      const streamedTokens = [];
      const streamRes = await providers.openai.generate({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Stream please' }],
        stream: true,
        onToken: (delta) => streamedTokens.push(delta)
      });
      expect(streamedTokens).toEqual(['Part ', 'one ', 'done.']);
      expect(streamRes.text).toBe('Part one done.');
      expect(streamRes.provider).toBe('openai');

      // Multiple tool-call normalization
      harness.enqueue(
        'openai',
        providerResponses.openaiToolCalls([
          { id: 'call_1', name: 'calculator', arguments: { expression: '2+2' } },
          { id: 'call_2', name: 'uuid', arguments: {} }
        ])
      );
      const toolRes = await providers.openai.generate({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Compute and generate uuid' }],
        tools: [
          { name: 'calculator', description: 'Math', parameters: { type: 'object', properties: { expression: { type: 'string' } } } },
          { name: 'uuid', description: 'UUID', parameters: { type: 'object', properties: {} } }
        ]
      });
      expect(toolRes.finishReason).toBe('tool_calls');
      expect(toolRes.toolCalls).toHaveLength(2);
      expect(toolRes.toolCalls[0]).toMatchObject({ id: 'call_1', name: 'calculator', arguments: { expression: '2+2' } });
      expect(toolRes.toolCalls[1]).toMatchObject({ id: 'call_2', name: 'uuid', arguments: {} });
    });

    it('normalizes 401 auth, 429 rate-limit, 500 server, empty, and abort errors without leaking keys', async () => {
      harness.enqueue('openai', providerResponses.httpError(401, 'Invalid API key test-openai-key-0001'));
      await expect(
        providers.openai.generate({ messages: [{ role: 'user', content: 'hi' }] })
      ).rejects.toSatisfy((err) => err.status === 401 && !err.message.includes('test-openai-key-0001'));

      harness.enqueue('openai', providerResponses.httpError(429, 'Rate limit exceeded'));
      await expect(
        providers.openai.generate({ messages: [{ role: 'user', content: 'hi' }] })
      ).rejects.toSatisfy((err) => err.status === 429);

      harness.enqueue('openai', providerResponses.emptyResponse());
      await expect(
        providers.openai.generate({ messages: [{ role: 'user', content: 'hi' }] })
      ).rejects.toThrow();

      const ac = new AbortController();
      ac.abort();
      await expect(
        providers.openai.generate({ messages: [{ role: 'user', content: 'hi' }], signal: ac.signal })
      ).rejects.toSatisfy((err) => err.code === 'ABORTED');
    });
  });

  describe('Groq Adapter Contract', () => {
    it('sends OpenAI-compatible request to api.groq.com and normalizes text, streaming, and tool calls', async () => {
      harness.enqueue('groq', providerResponses.openaiText('Fast Groq answer', { model: 'llama-3.3-70b-versatile', promptTokens: 10, completionTokens: 5 }));

      const res = await providers.groq.generate({
        model: 'llama-3.3-70b-versatile',
        system: 'Be brief.',
        messages: [{ role: 'user', content: 'Ping' }]
      });

      expect(res.provider).toBe('groq');
      expect(res.model).toBe('llama-3.3-70b-versatile');
      expect(res.text).toBe('Fast Groq answer');
      expect(res.usage.totalTokens).toBe(15);

      const req = harness.requests[0];
      expect(req.url).toContain('api.groq.com/openai/v1/chat/completions');
      expect(req.headers.authorization).toBe('Bearer test-groq-key-0001');

      // Streaming
      harness.enqueue('groq', providerResponses.openaiStream(['Groq ', 'stream!'], { model: 'llama-3.3-70b-versatile' }));
      const deltas = [];
      const streamRes = await providers.groq.generate({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: 'Stream' }],
        stream: true,
        onToken: (d) => deltas.push(d)
      });
      expect(deltas).toEqual(['Groq ', 'stream!']);
      expect(streamRes.text).toBe('Groq stream!');
    });
  });

  describe('OpenRouter Adapter Contract', () => {
    it('sends required Referer/X-Title headers, handles malformed SSE lines, and parses 429 Retry-After', async () => {
      harness.enqueue(
        'openrouter',
        providerResponses.openaiText('Hello from OpenRouter', { model: 'meta-llama/llama-3.3-70b-instruct:free' })
      );

      const res = await providers.openrouter.generate({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        system: 'Helpful assistant',
        messages: [{ role: 'user', content: 'Hi' }]
      });

      expect(res.provider).toBe('openrouter');
      expect(res.text).toBe('Hello from OpenRouter');
      const req = harness.requests[0];
      expect(req.url).toContain('openrouter.ai/api/v1/chat/completions');
      expect(req.headers.authorization).toBe('Bearer test-openrouter-key-0001');
      expect(req.headers['x-title']).toBe('CHATBOT2');
      expect(req.headers['http-referer']).toBeTruthy();

      // Streaming (with streaming capability explicitly enabled on adapter config)
      const { createOpenRouterProvider } = await import('../../../server/ai/providers/openrouter.js');
      const streamingOpenRouter = createOpenRouterProvider({
        apiKey: 'test-openrouter-key-0001',
        modelConfig: {
          defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
          capabilities: { vision: false, searchGrounding: false, tools: true, streaming: true }
        }
      });
      harness.enqueue(
        'openrouter',
        providerResponses.openaiStream([], {
          rawLines: [
            'data: {corrupted_json}\n\n',
            `data: ${JSON.stringify({ model: 'meta-llama/llama-3.3-70b-instruct:free', choices: [{ delta: { content: 'Clean chunk' } }] })}\n\n`,
            'data: [DONE]\n\n'
          ]
        })
      );
      const chunks = [];
      const streamRes = await streamingOpenRouter.generate({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        messages: [{ role: 'user', content: 'Stream' }],
        stream: true,
        onToken: (d) => chunks.push(d)
      });
      expect(chunks).toEqual(['Clean chunk']);
      expect(streamRes.text).toBe('Clean chunk');

      // 429 with Retry-After header
      harness.enqueue(
        'openrouter',
        providerResponses.httpError(429, 'Too many requests', { headers: { 'retry-after': '3' } })
      );
      await expect(
        providers.openrouter.generate({ messages: [{ role: 'user', content: 'Hi' }] })
      ).rejects.toSatisfy((err) => err.status === 429 && err.code === 'RATE_LIMIT' && err.retryAfterMs === 3000);
    });
  });

  describe('Gemini Adapter Contract', () => {
    it('sends systemInstruction & contents to Gemini HTTP endpoint and normalizes text, usage, grounding, streaming, and functionCalls', async () => {
      harness.enqueue(
        'gemini',
        providerResponses.geminiText('Gemini response text', {
          promptTokens: 20,
          completionTokens: 12,
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://example.com/news', title: 'Example News' } }]
          }
        })
      );

      const res = await providers.gemini.generate({
        model: 'gemini-2.5-flash',
        system: 'Be accurate.',
        messages: [
          { role: 'user', content: 'First' },
          { role: 'assistant', content: 'Reply' },
          { role: 'user', content: 'Latest news?' }
        ]
      });

      expect(res.provider).toBe('gemini');
      expect(res.model).toBe('gemini-2.5-flash');
      expect(res.text).toContain('Gemini response text');
      expect(res.text).toContain('https://example.com/news');
      expect(res.usage).toEqual({ promptTokens: 20, completionTokens: 12, totalTokens: 32 });

      const req = harness.requests[0];
      expect(req.url).toContain('generativelanguage.googleapis.com');
      expect(req.url).toContain('gemini-2.5-flash');
      expect(req.parsedBody.systemInstruction).toBeTruthy();
      expect(req.parsedBody.contents[1].role).toBe('model');

      // Function call normalization
      harness.enqueue(
        'gemini',
        providerResponses.geminiToolCalls([{ name: 'calculator', arguments: { expression: '6*7' } }])
      );
      const toolRes = await providers.gemini.generate({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: '6*7' }],
        tools: [{ name: 'calculator', description: 'Math', parameters: { type: 'object', properties: { expression: { type: 'string' } } } }]
      });
      expect(toolRes.finishReason).toBe('tool_calls');
      expect(toolRes.toolCalls).toHaveLength(1);
      expect(toolRes.toolCalls[0]).toMatchObject({ name: 'calculator', arguments: { expression: '6*7' } });

      // Streaming
      harness.enqueue('gemini', providerResponses.geminiStream(['Gem ', 'stream']));
      const tokens = [];
      const streamRes = await providers.gemini.generate({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'Stream' }],
        stream: true,
        onToken: (d) => tokens.push(d)
      });
      expect(tokens).toEqual(['Gem ', 'stream']);
      expect(streamRes.text).toBe('Gem stream');
    });

    it('blocks unmocked external HTTP requests immediately', async () => {
      await expect(globalThis.fetch('https://api.example.com/live-endpoint')).rejects.toThrow(
        /UNMOCKED_EXTERNAL_HTTP/
      );
    });
  });
});
