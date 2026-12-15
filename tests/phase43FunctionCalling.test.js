import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

let createOpenAIProvider;
let createGroqProvider;
let createGeminiProvider;
let createOpenRouterProvider;
let createProviderRegistry;
let createModelRouter;
let runToolCallingLoop;
let toolRegistry;
let config;

describe('Phase 4.3: Structured Function Calling & Keyword Router Removal', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase43-at-least-32-chars-long';

    const cfgMod = await import('../server/config/index.js');
    config = cfgMod.config;

    const openaiMod = await import('../server/ai/providers/openai.js');
    createOpenAIProvider = openaiMod.createOpenAIProvider;

    const groqMod = await import('../server/ai/providers/groq.js');
    createGroqProvider = groqMod.createGroqProvider;

    const geminiMod = await import('../server/ai/providers/gemini.js');
    createGeminiProvider = geminiMod.createGeminiProvider;

    const orMod = await import('../server/ai/providers/openrouter.js');
    createOpenRouterProvider = orMod.createOpenRouterProvider;

    const regMod = await import('../server/ai/providerRegistry.js');
    createProviderRegistry = regMod.createProviderRegistry;

    const routerMod = await import('../server/ai/modelRouter.js');
    createModelRouter = routerMod.createModelRouter;

    const loopMod = await import('../server/ai/toolCallLoop.js');
    runToolCallingLoop = loopMod.runToolCallingLoop;

    const toolRegMod = await import('../server/tools/registry.js');
    toolRegistry = toolRegMod.toolRegistry;
  });

  // =========================================================================
  // 1. OpenAI Adapter Structured Tool Calling (Non-Streaming & Streaming)
  // =========================================================================
  describe('OpenAI Provider Structured Tool Calling', () => {
    it('executes single and multi-tool calls, preserves tool_call_id, and returns final response', async () => {
      const sentPayloads = [];
      let callCount = 0;

      const openai = createOpenAIProvider({
        apiKey: 'sk-test-openai-43',
        modelConfig: config.ai.modelConfig.openai,
        createClient: () => ({
          chat: {
            completions: {
              async create(payload) {
                sentPayloads.push(payload);
                callCount += 1;
                if (callCount === 1) {
                  return {
                    model: 'gpt-4o-mini',
                    usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
                    choices: [
                      {
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [
                            {
                              id: 'call_calc_1',
                              type: 'function',
                              function: { name: 'calculate', arguments: '{"expression":"125 * 48"}' }
                            },
                            {
                              id: 'call_uuid_2',
                              type: 'function',
                              function: { name: 'generate_uuid', arguments: '{"count":1}' }
                            }
                          ]
                        }
                      }
                    ]
                  };
                }
                return {
                  model: 'gpt-4o-mini',
                  usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
                  choices: [{ message: { role: 'assistant', content: '125 * 48 is 6000.' } }]
                };
              }
            }
          }
        })
      });

      const reg = createProviderRegistry();
      reg.register(openai);
      const router = createModelRouter({ registry: reg, modelConfig: config.ai.modelConfig });

      const res = await runToolCallingLoop({
        router,
        registry: toolRegistry,
        requestedProvider: 'openai',
        requestedModel: 'gpt-4o-mini',
        system: 'You are a helpful assistant.',
        messages: [{ role: 'user', content: 'Calculate 125 multiplied by 48 and generate a UUID.' }],
        toolContext: { isGuest: true }
      });

      assert.equal(res.text, '125 * 48 is 6000.');
      assert.equal(res.provider, 'openai');
      assert.equal(res.toolCallsExecuted.length, 2);
      assert.equal(res.toolCallsExecuted[0].name, 'calculate');
      assert.equal(res.toolCallsExecuted[0].success, true);
      assert.equal(res.usage.totalTokens, 125); // 45 + 80 accumulated across rounds

      // Verify round 1 received OpenAI-formatted tool definitions
      assert.ok(Array.isArray(sentPayloads[0].tools) && sentPayloads[0].tools.length > 0);
      assert.equal(sentPayloads[0].tools[0].type, 'function');

      // Verify round 2 received assistant tool_calls + role:"tool" results with exact tool_call_id
      const r2Msgs = sentPayloads[1].messages;
      const toolMsgs = r2Msgs.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 2);
      assert.equal(toolMsgs[0].tool_call_id, 'call_calc_1');
      assert.equal(JSON.parse(toolMsgs[0].content).data.result, 6000);
      assert.equal(toolMsgs[1].tool_call_id, 'call_uuid_2');
    });

    it('streams final answer cleanly after intermediate streamed tool-call chunks', async () => {
      let round = 0;
      const openai = createOpenAIProvider({
        apiKey: 'sk-test-openai-stream',
        modelConfig: config.ai.modelConfig.openai,
        createClient: () => ({
          chat: {
            completions: {
              async create() {
                round += 1;
                if (round === 1) {
                  return (async function* () {
                    yield {
                      model: 'gpt-4o-mini',
                      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s1', function: { name: 'calculate', arguments: '{"expression":' } }] } }]
                    };
                    yield {
                      model: 'gpt-4o-mini',
                      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"21 * 2"}' } }] } }]
                    };
                  })();
                }
                return (async function* () {
                  yield { model: 'gpt-4o-mini', choices: [{ delta: { content: 'Answer: ' } }] };
                  yield { model: 'gpt-4o-mini', choices: [{ delta: { content: '42.' } }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } };
                })();
              }
            }
          }
        })
      });

      const reg = createProviderRegistry();
      reg.register(openai);
      const router = createModelRouter({ registry: reg, modelConfig: config.ai.modelConfig });
      const deltas = [];

      const res = await runToolCallingLoop({
        router,
        registry: toolRegistry,
        requestedProvider: 'openai',
        requestedModel: 'gpt-4o-mini',
        messages: [{ role: 'user', content: '21 * 2?' }],
        stream: true,
        onToken: (d) => deltas.push(d),
        toolContext: { isGuest: true }
      });

      assert.equal(res.text, 'Answer: 42.');
      assert.deepEqual(deltas, ['Answer: ', '42.']);
      assert.equal(res.toolCallsExecuted.length, 1);
      assert.equal(res.toolCallsExecuted[0].name, 'calculate');
    });
  });

  // =========================================================================
  // 2. Groq Adapter Structured Tool Calling
  // =========================================================================
  describe('Groq Provider Structured Tool Calling', () => {
    it('supports OpenAI-compatible tool calls and multi-step tool chaining on Groq', async () => {
      let round = 0;
      const groq = createGroqProvider({
        apiKey: 'gsk-test-groq-43',
        modelConfig: config.ai.modelConfig.groq,
        createClient: () => ({
          chat: {
            completions: {
              async create() {
                round += 1;
                if (round === 1) {
                  return {
                    model: 'llama-3.3-70b-versatile',
                    choices: [
                      {
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [
                            { id: 'groq_tc_1', type: 'function', function: { name: 'calculate', arguments: '{"expression":"10 + 5"}' } }
                          ]
                        }
                      }
                    ]
                  };
                }
                if (round === 2) {
                  return {
                    model: 'llama-3.3-70b-versatile',
                    choices: [
                      {
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [
                            { id: 'groq_tc_2', type: 'function', function: { name: 'calculate', arguments: '{"expression":"15 * 4"}' } }
                          ]
                        }
                      }
                    ]
                  };
                }
                return {
                  model: 'llama-3.3-70b-versatile',
                  choices: [{ message: { role: 'assistant', content: 'Final chained result is 60.' } }]
                };
              }
            }
          }
        })
      });

      const reg = createProviderRegistry();
      reg.register(groq);
      const router = createModelRouter({ registry: reg, modelConfig: config.ai.modelConfig });

      const res = await runToolCallingLoop({
        router,
        registry: toolRegistry,
        requestedProvider: 'groq',
        requestedModel: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: 'Add 10 and 5, then multiply by 4.' }],
        toolContext: { isGuest: true }
      });

      assert.equal(res.text, 'Final chained result is 60.');
      assert.equal(res.provider, 'groq');
      assert.equal(res.toolCallsExecuted.length, 2);
    });
  });

  // =========================================================================
  // 3. Gemini Adapter Structured Tool Calling
  // =========================================================================
  describe('Gemini Provider Structured Tool Calling', () => {
    it('converts tool schemas to functionDeclarations, parses functionCall, and returns functionResponse', async () => {
      const capturedRequests = [];
      let round = 0;

      const gemini = createGeminiProvider({
        apiKey: 'AIzaTestGeminiKey43',
        modelConfig: config.ai.modelConfig.gemini,
        createClient: () => ({
          models: {
            async generateContent(req) {
              capturedRequests.push(req);
              round += 1;
              if (round === 1) {
                return {
                  functionCalls: [{ name: 'calculate', args: { expression: '9 * 9' } }],
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 }
                };
              }
              return {
                text: '9 * 9 equals 81.',
                usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 }
              };
            }
          }
        })
      });

      const reg = createProviderRegistry();
      reg.register(gemini);
      const router = createModelRouter({ registry: reg, modelConfig: config.ai.modelConfig });

      const res = await runToolCallingLoop({
        router,
        registry: toolRegistry,
        requestedProvider: 'gemini',
        requestedModel: 'gemini-3.6-flash',
        system: 'System rules.',
        messages: [{ role: 'user', content: 'What is 9 * 9?' }],
        toolContext: { isGuest: true }
      });

      assert.equal(res.text, '9 * 9 equals 81.');
      assert.equal(res.provider, 'gemini');
      assert.equal(res.toolCallsExecuted.length, 1);
      assert.equal(res.toolCallsExecuted[0].name, 'calculate');

      // Verify Gemini functionDeclarations stripped additionalProperties
      const decls = capturedRequests[0].config.tools[0].functionDeclarations;
      assert.ok(Array.isArray(decls) && decls.length > 0);
      assert.equal(decls[0].parameters.additionalProperties, undefined);

      // Verify round 2 sent functionResponse part with computed result 81
      const r2Contents = capturedRequests[1].contents;
      const fnRespTurn = r2Contents[r2Contents.length - 1];
      assert.equal(fnRespTurn.role, 'user');
      assert.equal(fnRespTurn.parts[0].functionResponse.name, 'calculate');
      assert.equal(fnRespTurn.parts[0].functionResponse.response.data.result, 81);
    });
  });

  // =========================================================================
  // 4. Unsupported Provider (OpenRouter), Error Handling & Max-Rounds Safety Guard
  // =========================================================================
  describe('Unsupported Providers, Validation Errors & Max-Rounds Guard', () => {
    it('omits tools for OpenRouter (capabilities.tools=false) and returns normal text without switching providers', async () => {
      let capturedBody = null;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              model: 'meta-llama/llama-3.3-70b-instruct:free',
              choices: [{ message: { content: 'Normal OpenRouter answer without tools.' } }]
            };
          }
        };
      };

      try {
        const openrouter = createOpenRouterProvider({
          apiKey: 'sk-or-test-43',
          modelConfig: config.ai.modelConfig.openrouter
        });

        const reg = createProviderRegistry();
        reg.register(openrouter);
        const router = createModelRouter({ registry: reg, modelConfig: config.ai.modelConfig });

        const res = await runToolCallingLoop({
          router,
          registry: toolRegistry,
          requestedProvider: 'openrouter',
          requestedModel: 'meta-llama/llama-3.3-70b-instruct:free',
          messages: [{ role: 'user', content: 'Tell me something interesting.' }],
          toolContext: { isGuest: true }
        });

        assert.equal(res.text, 'Normal OpenRouter answer without tools.');
        assert.equal(res.provider, 'openrouter');
        assert.equal(capturedBody.tools, undefined);
        assert.deepEqual(res.toolCallsExecuted, []);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('safely handles nonexistent tool, malformed JSON args, schema violations, tool errors, and maxRounds limit', async () => {
      const observedToolResults = [];
      let round = 0;

      const mockRouter = {
        async routeAndGenerate({ messages, tools }) {
          round += 1;
          const toolMsgs = messages.filter((m) => m.role === 'tool');
          if (toolMsgs.length > 0) {
            observedToolResults.push(...toolMsgs.map((m) => JSON.parse(m.content)));
          }
          if (round === 1) {
            return {
              text: '',
              provider: 'openai',
              model: 'gpt-4o-mini',
              toolCalls: [
                { id: 't1', name: 'nonexistent_tool', rawArguments: '{}', arguments: {} },
                { id: 't2', name: 'calculate', rawArguments: '{bad json', arguments: null, parseError: 'Invalid JSON arguments' },
                { id: 't3', name: 'calculate', rawArguments: '{"expression":"1/0"}', arguments: { expression: '1/0' } },
                { id: 't4', name: 'calculate', rawArguments: '{"expression":"1+1","extra":true}', arguments: { expression: '1+1', extra: true } }
              ]
            };
          }
          if (round === 2 && tools !== null) {
            // Keep requesting tools to test maxRounds guard
            return {
              text: '',
              provider: 'openai',
              model: 'gpt-4o-mini',
              toolCalls: [{ id: 't5', name: 'calculate', rawArguments: '{"expression":"2+2"}', arguments: { expression: '2+2' } }]
            };
          }
          // Final synthesis round with tools === null
          assert.equal(tools, null);
          return {
            text: 'Completed safely after max rounds.',
            provider: 'openai',
            model: 'gpt-4o-mini'
          };
        }
      };

      const res = await runToolCallingLoop({
        router: mockRouter,
        registry: toolRegistry,
        messages: [{ role: 'user', content: 'Test error handling' }],
        maxRounds: 2,
        toolContext: { isGuest: true }
      });

      assert.equal(res.text, 'Completed safely after max rounds.');
      assert.equal(res.maxToolRoundsReached, true);

      const codes = observedToolResults.slice(0, 4).map((r) => r.error?.code);
      assert.deepEqual(codes, ['UNKNOWN_TOOL', 'INVALID_TOOL_ARGS', 'DIVISION_BY_ZERO', 'INVALID_TOOL_ARGS']);
    });
  });
});
