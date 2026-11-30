import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { executeToolIfMatched } from '../server/services/toolsService.js';

describe('Tool-Router Regression Tests (toolsService.js)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    // Mock global fetch so no external network calls are made during tests
    globalThis.fetch = async (url) => {
      if (String(url).includes('wttr.in')) {
        return {
          ok: true,
          async json() {
            return {
              current_condition: [
                {
                  weatherDesc: [{ value: 'Clear' }],
                  temp_C: '22',
                  temp_F: '72',
                  FeelsLikeC: '21',
                  humidity: '40',
                  windspeedKmph: '10'
                }
              ],
              nearest_area: [
                {
                  areaName: [{ value: 'London' }],
                  country: [{ value: 'United Kingdom' }]
                }
              ]
            };
          }
        };
      }
      throw new Error(`Unexpected network call in test: ${url}`);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('documents known false positive (F-01): "Tell me something interesting." triggers Crypto tool due to "eth" in "something"', async () => {
    const result = await executeToolIfMatched('Tell me something interesting.');
    assert.ok(typeof result === 'string');
    assert.match(result, /Crypto Market Overview/i);
  });

  it('routes "What is the weather today?" to the weather tool (using mocked fetch)', async () => {
    const result = await executeToolIfMatched('What is the weather today?');
    assert.ok(typeof result === 'string');
    assert.match(result, /Weather Report/i);
    assert.match(result, /22°C/);
  });

  it('documents current calculator routing for "Calculate 25 multiplied by 4." vs "multiply 25 by 4"', async () => {
    // Current behavior: startsWith("calculate") strips non-math chars leaving "25   4.", triggering an invalid-expression error
    const calcResult = await executeToolIfMatched('Calculate 25 multiplied by 4.');
    assert.ok(typeof calcResult === 'string');
    assert.match(calcResult, /Invalid math expression/i);

    // Verbal multiply pattern computes 25 * 4 = 100
    const verbalResult = await executeToolIfMatched('multiply 25 by 4');
    assert.ok(typeof verbalResult === 'string');
    assert.match(verbalResult, /\*\*100\*\*/);
  });

  it('returns null (falls through to LLM) for "Explain how Python dictionaries work."', async () => {
    const result = await executeToolIfMatched('Explain how Python dictionaries work.');
    assert.equal(result, null);
  });

  it('documents static mock output (F-02) for "What is the current Bitcoin price?"', async () => {
    const result = await executeToolIfMatched('What is the current Bitcoin price?');
    assert.ok(typeof result === 'string');
    assert.match(result, /Crypto Market Overview/i);
    assert.match(result, /Bitcoin \(BTC\)/);
  });
});
