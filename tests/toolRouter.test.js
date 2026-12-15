import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { runToolCallingLoop } from '../server/ai/toolCallLoop.js';
import { toolRegistry } from '../server/tools/registry.js';

describe('Tool-Router Regression Tests (Phase 4.3: Keyword Router Removed)', () => {
  it('confirms legacy keyword router server/services/toolsService.js has been deleted', () => {
    const legacyPath = path.resolve(process.cwd(), 'server/services/toolsService.js');
    assert.equal(fs.existsSync(legacyPath), false);
  });

  it('never executes any tool for ordinary conversational probe prompts unless the model explicitly emits a tool call', async () => {
    const probePrompts = [
      'Tell me something interesting.',
      'Explain how photosynthesis works.',
      'What is the difference between supervised and unsupervised learning?',
      'Write a short motivational paragraph.',
      'Explain recursion with an example.',
      'What is the capital of Japan?',
      'What is the current Bitcoin price?'
    ];

    let toolExecutions = 0;
    const spyRegistry = {
      getToolDefinitions: (ctx) => toolRegistry.getToolDefinitions(ctx),
      async execute(...args) {
        toolExecutions += 1;
        return toolRegistry.execute(...args);
      }
    };

    const mockRouter = {
      async routeAndGenerate({ messages }) {
        const lastUser = messages[messages.length - 1]?.content || '';
        return {
          text: `Normal LLM answer for: ${lastUser}`,
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
        };
      }
    };

    for (const prompt of probePrompts) {
      const res = await runToolCallingLoop({
        router: mockRouter,
        registry: spyRegistry,
        messages: [{ role: 'user', content: prompt }],
        toolContext: { isGuest: true }
      });
      assert.match(res.text, /Normal LLM answer/);
      assert.deepEqual(res.toolCallsExecuted, []);
    }

    assert.equal(toolExecutions, 0);
  });
});
