import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectMemoriesFromPrompt } from '../server/services/memoryService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_FIXTURE_PATH = path.resolve(__dirname, './fixtures/memory-evaluation.json');

/**
 * Validates the labelled memory evaluation fixture schema.
 * Throws an explicit Error on malformed dataset or example entries.
 */
export function validateFixture(dataset) {
  if (!dataset || typeof dataset !== 'object' || !Array.isArray(dataset.examples)) {
    throw new Error('Malformed fixture: expected an object with an "examples" array.');
  }
  if (dataset.examples.length === 0) {
    throw new Error('Malformed fixture: "examples" array must not be empty.');
  }

  const seenIds = new Set();
  for (let i = 0; i < dataset.examples.length; i++) {
    const ex = dataset.examples[i];
    if (!ex || typeof ex !== 'object') {
      throw new Error(`Malformed fixture entry at index ${i}: expected an object.`);
    }
    if (typeof ex.id !== 'string' || !ex.id.trim()) {
      throw new Error(`Malformed fixture entry at index ${i}: missing non-empty string "id".`);
    }
    if (seenIds.has(ex.id)) {
      throw new Error(`Malformed fixture: duplicate example id "${ex.id}".`);
    }
    seenIds.add(ex.id);

    const hasInput = typeof ex.input === 'string' && ex.input.trim().length > 0;
    const hasConversation =
      Array.isArray(ex.conversation) &&
      ex.conversation.length > 0 &&
      ex.conversation.every((m) => m && typeof m.role === 'string' && typeof m.content === 'string');

    if (!hasInput && !hasConversation) {
      throw new Error(`Malformed fixture entry "${ex.id}": must define non-empty "input" or "conversation".`);
    }
    if (typeof ex.shouldRemember !== 'boolean') {
      throw new Error(`Malformed fixture entry "${ex.id}": "shouldRemember" must be a boolean.`);
    }
    if (ex.shouldRemember) {
      if (!ex.expectedMemory || typeof ex.expectedMemory.value !== 'string' || !ex.expectedMemory.value.trim()) {
        throw new Error(`Malformed fixture entry "${ex.id}": positive examples must define expectedMemory.value.`);
      }
    }
    if (typeof ex.explanation !== 'string' || !ex.explanation.trim()) {
      throw new Error(`Malformed fixture entry "${ex.id}": missing "explanation".`);
    }
  }

  return dataset;
}

/**
 * Deduplicates extracted memory records by normalized (key, value) pair so duplicates
 * never artificially inflate evaluation scores.
 */
export function deduplicateExtracted(items = []) {
  if (!Array.isArray(items)) return [];
  const unique = [];
  const seen = new Set();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key || '').trim().toLowerCase();
    const value = String(item.value || '').trim();
    if (!key || !value) continue;
    const sig = `${key}::${value.toLowerCase()}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      unique.push({
        key,
        value,
        category: item.category || 'fact'
      });
    }
  }

  return unique;
}

/**
 * Computes Precision, Recall, F1-score, and Accuracy with safe zero-denominator handling.
 */
export function computeMetrics({ tp = 0, fp = 0, fn = 0, tn = 0 } = {}) {
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const total = tp + tn + fp + fn;
  const accuracy = total > 0 ? (tp + tn) / total : 0;

  return {
    tp,
    fp,
    fn,
    tn,
    precision,
    recall,
    f1,
    accuracy
  };
}

function normalizeText(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Checks whether a single extracted memory validly captures the expected gold memory.
 * Rejects obvious misclassifications (e.g., storing a non-name fact under key "name").
 */
export function matchesExpectedMemory(extractedItem, expectedMemory, expectedCategory = null) {
  if (!extractedItem || !expectedMemory) return false;

  const actualKey = normalizeText(extractedItem.key);
  const actualVal = normalizeText(extractedItem.value);
  const expectedKey = normalizeText(expectedMemory.key);
  const expectedVal = normalizeText(expectedMemory.value);

  // Never credit a bogus "name" extraction when the expected fact is not the user's name
  if (actualKey === 'name' && expectedKey !== 'name') {
    return false;
  }

  // If expected is explicitly user's name, require key === 'name'
  if (expectedKey === 'name' && actualKey !== 'name') {
    return false;
  }

  // If expected is location, require location key or location category
  if (expectedCategory === 'location' && actualKey !== 'location' && extractedItem.category !== 'location') {
    return false;
  }

  // Value match: normalized equality or clear substring containment
  return actualVal === expectedVal || actualVal.includes(expectedVal) || expectedVal.includes(actualVal);
}

/**
 * Extracts user-turn prompt strings to feed into the existing single-turn extractor.
 * For multi-turn conversations, evaluates each user turn (matching how production
 * chat calls extractMemoriesFromPrompt(prompt, userId) on every user turn).
 */
function getUserPromptsForExample(example) {
  if (typeof example.input === 'string' && example.input.trim()) {
    return [example.input.trim()];
  }
  if (Array.isArray(example.conversation)) {
    return example.conversation
      .filter((turn) => turn.role === 'user' && typeof turn.content === 'string' && turn.content.trim())
      .map((turn) => turn.content.trim());
  }
  return [];
}

/**
 * Evaluates a single labelled example using the supplied extractor function.
 */
export function evaluateExample(example, extractorFn = detectMemoriesFromPrompt) {
  const prompts = getUserPromptsForExample(example);
  const rawExtracted = [];

  for (const prompt of prompts) {
    const found = extractorFn(prompt);
    if (Array.isArray(found)) {
      rawExtracted.push(...found);
    }
  }

  const extracted = deduplicateExtracted(rawExtracted);

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const falsePositiveItems = [];

  if (example.shouldRemember) {
    let matchedGold = false;
    for (const item of extracted) {
      if (!matchedGold && matchesExpectedMemory(item, example.expectedMemory, example.expectedCategory)) {
        tp += 1;
        matchedGold = true;
      } else {
        fp += 1;
        falsePositiveItems.push(item);
      }
    }
    if (!matchedGold) {
      fn += 1;
    }
  } else {
    if (extracted.length === 0) {
      tn += 1;
    } else {
      fp += extracted.length;
      falsePositiveItems.push(...extracted);
    }
  }

  return {
    id: example.id,
    group: example.group || 'unspecified',
    input: example.input || example.conversation.map((m) => `${m.role}: ${m.content}`).join(' | '),
    shouldRemember: example.shouldRemember,
    expectedCategory: example.expectedCategory ?? null,
    expectedMemory: example.expectedMemory ?? null,
    extracted,
    tp,
    fp,
    fn,
    tn,
    falsePositiveItems,
    isFalseNegative: fn > 0,
    isFalsePositive: fp > 0
  };
}

/**
 * Runs the full evaluation across a validated dataset and aggregates overall & per-group metrics.
 */
export function runEvaluation(dataset, extractorFn = detectMemoriesFromPrompt) {
  validateFixture(dataset);

  const results = dataset.examples.map((ex) => evaluateExample(ex, extractorFn));

  const totals = results.reduce(
    (acc, r) => {
      acc.tp += r.tp;
      acc.fp += r.fp;
      acc.fn += r.fn;
      acc.tn += r.tn;
      return acc;
    },
    { tp: 0, fp: 0, fn: 0, tn: 0 }
  );

  const byGroup = {};
  for (const r of results) {
    if (!byGroup[r.group]) {
      byGroup[r.group] = { count: 0, tp: 0, fp: 0, fn: 0, tn: 0 };
    }
    byGroup[r.group].count += 1;
    byGroup[r.group].tp += r.tp;
    byGroup[r.group].fp += r.fp;
    byGroup[r.group].fn += r.fn;
    byGroup[r.group].tn += r.tn;
  }

  for (const group of Object.keys(byGroup)) {
    byGroup[group] = {
      count: byGroup[group].count,
      ...computeMetrics(byGroup[group])
    };
  }

  return {
    totalExamples: dataset.examples.length,
    positiveExamples: dataset.examples.filter((e) => e.shouldRemember).length,
    negativeExamples: dataset.examples.filter((e) => !e.shouldRemember).length,
    metrics: computeMetrics(totals),
    byGroup,
    falsePositives: results.filter((r) => r.isFalsePositive),
    falseNegatives: results.filter((r) => r.isFalseNegative),
    results
  };
}

/**
 * Async evaluation runner for multi-turn / LLM-assisted extractors (Phase 3.2 comparison).
 * Uses the exact same dataset, labels, deduplication, and scoring rules as runEvaluation().
 * `asyncExtractorFn({ prompt, history, example })` returns Promise<Array<{ key, value, category }>>.
 */
export async function runEvaluationAsync(dataset, asyncExtractorFn) {
  validateFixture(dataset);

  const results = [];
  for (const example of dataset.examples) {
    let prompt = '';
    let history = [];
    if (typeof example.input === 'string' && example.input.trim()) {
      prompt = example.input.trim();
    } else if (Array.isArray(example.conversation) && example.conversation.length > 0) {
      const last = example.conversation[example.conversation.length - 1];
      prompt = last?.content || '';
      history = example.conversation.slice(0, -1);
    }

    const rawExtracted = await asyncExtractorFn({ prompt, history, example });
    const extracted = deduplicateExtracted(rawExtracted);

    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    const falsePositiveItems = [];

    if (example.shouldRemember) {
      let matchedGold = false;
      for (const item of extracted) {
        if (!matchedGold && matchesExpectedMemory(item, example.expectedMemory, example.expectedCategory)) {
          tp += 1;
          matchedGold = true;
        } else {
          fp += 1;
          falsePositiveItems.push(item);
        }
      }
      if (!matchedGold) fn += 1;
    } else if (extracted.length === 0) {
      tn += 1;
    } else {
      fp += extracted.length;
      falsePositiveItems.push(...extracted);
    }

    results.push({
      id: example.id,
      group: example.group || 'unspecified',
      input: example.input || example.conversation.map((m) => `${m.role}: ${m.content}`).join(' | '),
      shouldRemember: example.shouldRemember,
      expectedCategory: example.expectedCategory ?? null,
      expectedMemory: example.expectedMemory ?? null,
      extracted,
      tp,
      fp,
      fn,
      tn,
      falsePositiveItems,
      isFalseNegative: fn > 0,
      isFalsePositive: fp > 0
    });
  }

  const totals = results.reduce(
    (acc, r) => {
      acc.tp += r.tp;
      acc.fp += r.fp;
      acc.fn += r.fn;
      acc.tn += r.tn;
      return acc;
    },
    { tp: 0, fp: 0, fn: 0, tn: 0 }
  );

  const byGroup = {};
  for (const r of results) {
    if (!byGroup[r.group]) byGroup[r.group] = { count: 0, tp: 0, fp: 0, fn: 0, tn: 0 };
    byGroup[r.group].count += 1;
    byGroup[r.group].tp += r.tp;
    byGroup[r.group].fp += r.fp;
    byGroup[r.group].fn += r.fn;
    byGroup[r.group].tn += r.tn;
  }
  for (const group of Object.keys(byGroup)) {
    byGroup[group] = { count: byGroup[group].count, ...computeMetrics(byGroup[group]) };
  }

  return {
    totalExamples: dataset.examples.length,
    positiveExamples: dataset.examples.filter((e) => e.shouldRemember).length,
    negativeExamples: dataset.examples.filter((e) => !e.shouldRemember).length,
    metrics: computeMetrics(totals),
    byGroup,
    falsePositives: results.filter((r) => r.isFalsePositive),
    falseNegatives: results.filter((r) => r.isFalseNegative),
    results
  };
}

export function loadFixture(fixturePath = DEFAULT_FIXTURE_PATH) {
  const raw = fs.readFileSync(fixturePath, 'utf8');
  return validateFixture(JSON.parse(raw));
}

function formatPct(n) {
  return `${(n * 100).toFixed(2)}%`;
}

export function formatReportText(summary) {
  const m = summary.metrics;
  const lines = [
    '====================================================================',
    '  CHATBOT2 — Phase 3.1 Memory Extraction Baseline Evaluation',
    '====================================================================',
    `Total Examples : ${summary.totalExamples} (${summary.positiveExamples} positive, ${summary.negativeExamples} negative)`,
    `TP: ${m.tp} | FP: ${m.fp} | FN: ${m.fn} | TN: ${m.tn}`,
    `Precision      : ${formatPct(m.precision)} (${m.tp} / ${m.tp + m.fp})`,
    `Recall         : ${formatPct(m.recall)} (${m.tp} / ${m.tp + m.fn})`,
    `F1-Score       : ${formatPct(m.f1)}`,
    `Accuracy       : ${formatPct(m.accuracy)} (${m.tp + m.tn} / ${m.tp + m.tn + m.fp + m.fn})`,
    '',
    '--- Breakdown by Group ---'
  ];

  for (const [group, g] of Object.entries(summary.byGroup)) {
    lines.push(
      `  ${group.padEnd(18)} n=${String(g.count).padEnd(3)} TP=${g.tp} FP=${g.fp} FN=${g.fn} TN=${g.tn} | P=${formatPct(g.precision)} R=${formatPct(g.recall)} F1=${formatPct(g.f1)}`
    );
  }

  lines.push('', `--- False Positives (${summary.falsePositives.length} examples) ---`);
  for (const fp of summary.falsePositives) {
    const items = fp.falsePositiveItems.map((i) => `${i.key}="${i.value}" (${i.category})`).join(', ');
    lines.push(`  [${fp.id}] "${fp.input}" -> extracted: ${items}`);
  }

  lines.push('', `--- False Negatives (${summary.falseNegatives.length} examples) ---`);
  for (const fn of summary.falseNegatives) {
    lines.push(
      `  [${fn.id}] "${fn.input}" -> expected: ${fn.expectedMemory.key}="${fn.expectedMemory.value}" (${fn.expectedCategory})`
    );
  }

  return lines.join('\n');
}

// CLI execution entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    const dataset = loadFixture();
    const summary = runEvaluation(dataset);
    console.log(formatReportText(summary));
    process.exit(0);
  } catch (err) {
    console.error('Memory evaluation failed:', err.message);
    process.exit(1);
  }
}
