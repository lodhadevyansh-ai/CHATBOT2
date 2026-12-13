import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

describe('Phase 3.1 — Labelled Memory Evaluation Test Set & Metrics', () => {
  const savedEnv = {};
  let evalMod;

  before(async () => {
    for (const k of ['NODE_ENV', 'TEST_JWT_SECRET', 'JWT_SECRET']) {
      savedEnv[k] = process.env[k];
    }
    process.env.NODE_ENV = 'test';
    if (!process.env.JWT_SECRET && !process.env.TEST_JWT_SECRET) {
      process.env.TEST_JWT_SECRET = 'phase31-memory-eval-test-secret-key-32-chars';
    }
    evalMod = await import('./evaluateMemoryExtraction.js');
  });

  after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('1. Labelled evaluation fixture integrity & coverage', () => {
    it('loads and validates the default fixture with positive, negative, ambiguous, and context-dependent examples', () => {
      const dataset = evalMod.loadFixture();
      assert.ok(dataset.examples.length >= 30, 'Fixture should contain a meaningful set of labelled examples');
      assert.ok(Array.isArray(dataset.evaluationRules) && dataset.evaluationRules.length >= 5);

      const groups = new Set(dataset.examples.map((e) => e.group));
      assert.ok(groups.has('positive'));
      assert.ok(groups.has('negative'));
      assert.ok(groups.has('ambiguous'));
      assert.ok(groups.has('context_dependent'));

      // Verify required roadmap examples are present
      const inputs = dataset.examples.map((e) => e.input || '').join('\n');
      assert.ok(inputs.includes('I am tired.'));
      assert.ok(inputs.includes('My code is'));
      assert.ok(inputs.includes('My name is Alex.'));
    });

    it('rejects malformed fixture entries cleanly', () => {
      assert.throws(() => evalMod.validateFixture(null), /Malformed fixture/);
      assert.throws(() => evalMod.validateFixture({ examples: [] }), /must not be empty/);
      assert.throws(
        () => evalMod.validateFixture({ examples: [{ id: 'x', shouldRemember: false, explanation: 'e' }] }),
        /must define non-empty "input" or "conversation"/
      );
      assert.throws(
        () =>
          evalMod.validateFixture({
            examples: [
              { id: 'dup', input: 'Hi', shouldRemember: false, explanation: 'a' },
              { id: 'dup', input: 'Bye', shouldRemember: false, explanation: 'b' }
            ]
          }),
        /duplicate example id/
      );
      assert.throws(
        () =>
          evalMod.validateFixture({
            examples: [{ id: 'p1', input: 'My name is Alex.', shouldRemember: true, explanation: 'missing expectedMemory' }]
          }),
        /must define expectedMemory\.value/
      );
    });
  });

  describe('2. Metric calculation & edge cases', () => {
    it('computes precision, recall, F1-score, and accuracy accurately and handles zero denominators safely', () => {
      const normal = evalMod.computeMetrics({ tp: 8, fp: 2, fn: 4, tn: 6 });
      assert.equal(normal.precision, 0.8);
      assert.equal(normal.recall, 8 / 12);
      assert.ok(Math.abs(normal.f1 - (2 * 0.8 * (8 / 12)) / (0.8 + 8 / 12)) < 1e-12);
      assert.equal(normal.accuracy, 14 / 20);

      // All-zero denominators never produce NaN or Infinity
      const zeros = evalMod.computeMetrics({ tp: 0, fp: 0, fn: 0, tn: 0 });
      assert.equal(zeros.precision, 0);
      assert.equal(zeros.recall, 0);
      assert.equal(zeros.f1, 0);
      assert.equal(zeros.accuracy, 0);

      // Perfect extraction
      const perfect = evalMod.computeMetrics({ tp: 5, fp: 0, fn: 0, tn: 5 });
      assert.equal(perfect.precision, 1);
      assert.equal(perfect.recall, 1);
      assert.equal(perfect.f1, 1);
      assert.equal(perfect.accuracy, 1);
    });

    it('handles empty extraction results cleanly (0% recall, 100% negative accuracy)', () => {
      const miniDataset = {
        examples: [
          {
            id: 'e1',
            group: 'positive',
            input: 'My name is Alex.',
            shouldRemember: true,
            expectedCategory: 'identity',
            expectedMemory: { key: 'name', value: 'Alex' },
            explanation: 'Name'
          },
          {
            id: 'e2',
            group: 'negative',
            input: 'What is the capital of France?',
            shouldRemember: false,
            expectedCategory: null,
            expectedMemory: null,
            explanation: 'General question'
          }
        ]
      };

      const summary = evalMod.runEvaluation(miniDataset, () => []);
      assert.equal(summary.metrics.tp, 0);
      assert.equal(summary.metrics.fp, 0);
      assert.equal(summary.metrics.fn, 1);
      assert.equal(summary.metrics.tn, 1);
      assert.equal(summary.metrics.precision, 0);
      assert.equal(summary.metrics.recall, 0);
      assert.equal(summary.metrics.f1, 0);
      assert.equal(summary.metrics.accuracy, 0.5);
    });

    it('deduplicates duplicate extracted memories so duplicates cannot inflate TP or precision', () => {
      const example = {
        id: 'dup-test',
        group: 'positive',
        input: 'My name is Alex.',
        shouldRemember: true,
        expectedCategory: 'identity',
        expectedMemory: { key: 'name', value: 'Alex' },
        explanation: 'Name'
      };

      const duplicateExtractor = () => [
        { key: 'name', value: 'Alex', category: 'identity' },
        { key: 'NAME', value: 'Alex', category: 'identity' },
        { key: 'name', value: 'alex', category: 'identity' }
      ];

      const result = evalMod.evaluateExample(example, duplicateExtractor);
      assert.equal(result.extracted.length, 1, 'Duplicate memories must be deduplicated');
      assert.equal(result.tp, 1, 'Duplicates must not inflate TP count');
      assert.equal(result.fp, 0);
      assert.equal(result.fn, 0);
    });
  });

  describe('3. Baseline evaluation against real existing memoryService extractor', () => {
    it('evaluates positive, negative, ambiguous, and context-dependent examples deterministically', () => {
      const dataset = evalMod.loadFixture();
      const summary = evalMod.runEvaluation(dataset);

      assert.equal(summary.totalExamples, dataset.examples.length);
      assert.ok(summary.metrics.tp > 0, 'Existing extractor should match at least basic explicit positive facts');
      assert.ok(summary.metrics.fp > 0, 'Existing extractor has known false positives (e.g. "I am tired.", "My code is ...")');
      assert.ok(summary.metrics.fn > 0, 'Existing extractor has known false negatives (e.g. preferences, context-dependent)');

      // Verify specific baseline behaviors on the real extractor
      const byId = new Map(summary.results.map((r) => [r.id, r]));
      assert.equal(byId.get('pos-01').tp, 1, '"My name is Alex." should be TP');
      assert.equal(byId.get('neg-01').isFalsePositive, true, '"I am tired." is a known baseline FP');
      assert.equal(byId.get('neg-05').isFalsePositive, true, '"My code is throwing..." is a known baseline FP');
      assert.equal(byId.get('neg-08').tn, 1, '"What is the capital of France?" should be TN');
      assert.equal(byId.get('amb-03').tn, 1, '"Python is useful for data science." should be TN');
      assert.equal(byId.get('ctx-01').isFalseNegative, true, 'Multi-turn project clarification is a known baseline FN');
    });
  });
});
