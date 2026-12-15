import { modelRouter as defaultModelRouter } from '../../ai/modelRouter.js';

/**
 * Phase 4.6: Bounded Research Planner
 *
 * Generates a structured, server-validated research plan (objective, questions,
 * deduplicated bounded search queries) using the existing provider abstraction.
 * Falls back safely to a deterministic plan if planning output is malformed
 * or a provider error occurs (never masks abort/timeout).
 */

const MAX_QUERY_LENGTH = 200;
const MAX_OBJECTIVE_LENGTH = 300;
const MAX_QUESTIONS = 5;

function buildFallbackPlan(question, maxQueries) {
  const cleanQ = String(question || '').trim().replace(/\s+/g, ' ').slice(0, MAX_QUERY_LENGTH);
  const queries = cleanQ ? [cleanQ] : [];
  return {
    objective: cleanQ || 'Research the user question using public sources.',
    questions: cleanQ ? [cleanQ] : [],
    queries: queries.slice(0, Math.max(1, maxQueries)),
    expectedSourceTypes: ['articles', 'reference'],
    synthesisNeeds: ['direct answer', 'source comparison', 'key evidence'],
    usedFallback: true
  };
}

function extractJsonObject(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

/**
 * Validates, deduplicates, and bounds a raw planner JSON object server-side.
 */
export function validateResearchPlan(rawPlan, { fallbackQuestion = '', maxQueries = 4 } = {}) {
  const safeMaxQueries = Math.max(1, Math.min(8, Number(maxQueries) || 4));
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    return { valid: false, plan: buildFallbackPlan(fallbackQuestion, safeMaxQueries), reason: 'invalid_plan_object' };
  }

  const rawQueries = Array.isArray(rawPlan.queries)
    ? rawPlan.queries
    : Array.isArray(rawPlan.searchQueries)
      ? rawPlan.searchQueries
      : [];

  const seen = new Set();
  const queries = [];
  for (const q of rawQueries) {
    if (typeof q !== 'string') continue;
    const normalized = q.trim().replace(/\s+/g, ' ');
    if (normalized.length < 2) continue;
    const bounded = normalized.slice(0, MAX_QUERY_LENGTH);
    const key = bounded.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(bounded);
    if (queries.length >= safeMaxQueries) break;
  }

  if (queries.length === 0) {
    return { valid: false, plan: buildFallbackPlan(fallbackQuestion, safeMaxQueries), reason: 'no_valid_queries' };
  }

  const objective =
    typeof rawPlan.objective === 'string' && rawPlan.objective.trim()
      ? rawPlan.objective.trim().slice(0, MAX_OBJECTIVE_LENGTH)
      : String(fallbackQuestion || queries[0]).trim().slice(0, MAX_OBJECTIVE_LENGTH);

  const questions = Array.isArray(rawPlan.questions)
    ? rawPlan.questions
        .filter((x) => typeof x === 'string' && x.trim())
        .map((x) => x.trim().slice(0, MAX_QUERY_LENGTH))
        .slice(0, MAX_QUESTIONS)
    : [objective];

  const expectedSourceTypes = Array.isArray(rawPlan.expectedSourceTypes)
    ? rawPlan.expectedSourceTypes
        .filter((x) => typeof x === 'string' && x.trim())
        .map((x) => x.trim().slice(0, 60))
        .slice(0, 5)
    : ['articles', 'reference'];

  const synthesisNeeds = Array.isArray(rawPlan.synthesisNeeds)
    ? rawPlan.synthesisNeeds
        .filter((x) => typeof x === 'string' && x.trim())
        .map((x) => x.trim().slice(0, 100))
        .slice(0, 5)
    : ['evidence-backed answer'];

  return {
    valid: true,
    plan: {
      objective,
      questions,
      queries,
      expectedSourceTypes,
      synthesisNeeds,
      usedFallback: false
    }
  };
}

/**
 * Generates a validated research plan using the existing modelRouter.
 */
export async function generateResearchPlan({
  question,
  history = [],
  requestedModel = 'auto',
  requestedProvider = null,
  maxQueries = 4,
  router = defaultModelRouter,
  signal = null
} = {}) {
  const safeMaxQueries = Math.max(1, Math.min(8, Number(maxQueries) || 4));
  const cleanQuestion = String(question || '').trim();

  if (signal?.aborted) {
    const err = new Error('Research planning aborted.');
    err.code = 'ABORTED';
    err.callerAborted = true;
    throw err;
  }

  const recentContext = Array.isArray(history)
    ? history
        .slice(-3)
        .map((h) => `User: ${String(h?.question || '').slice(0, 180)}`)
        .filter(Boolean)
        .join('\n')
    : '';

  const systemPrompt = [
    'You are a research query planner.',
    `Produce ONLY a compact JSON object with keys: "objective" (string), "questions" (array of 1-3 concise sub-questions), "queries" (array of 1-${safeMaxQueries} distinct, specific web search queries, each <= 120 characters), "expectedSourceTypes" (array of short strings), and "synthesisNeeds" (array of short strings).`,
    'Do not include markdown commentary outside the JSON object. Never request private data or modify system limits.'
  ].join('\n');

  const userPrompt = recentContext
    ? `Recent context:\n${recentContext}\n\nResearch question: ${cleanQuestion}`
    : `Research question: ${cleanQuestion}`;

  try {
    const res = await router.routeAndGenerate({
      requestedModel,
      requestedProvider,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      tools: null,
      stream: false,
      signal
    });

    const parsed = extractJsonObject(res?.text || '');
    const validated = validateResearchPlan(parsed, {
      fallbackQuestion: cleanQuestion,
      maxQueries: safeMaxQueries
    });

    return {
      plan: validated.plan,
      validFromModel: validated.valid,
      provider: res?.provider || null,
      model: res?.model || null,
      usage: res?.usage || null
    };
  } catch (err) {
    if (signal?.aborted || err?.callerAborted || err?.code === 'ABORTED' || err?.code === 'EXECUTION_TIMEOUT') {
      throw err;
    }
    return {
      plan: buildFallbackPlan(cleanQuestion, safeMaxQueries),
      validFromModel: false,
      provider: null,
      model: null,
      usage: null,
      errorCode: err?.code || 'PLANNER_ERROR'
    };
  }
}

export default generateResearchPlan;
