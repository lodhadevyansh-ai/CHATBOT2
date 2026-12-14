import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFixture } from './evaluateMemoryExtraction.js';
import { rankMemoriesBySimilarity } from '../server/services/memoryService.js';

const __filename = fileURLToPath(import.meta.url);

/**
 * Phase 3.4: Deterministic Synthetic-Vector Memory Retrieval Evaluation
 *
 * Uses the UNCHANGED Phase 3.1 labelled dataset (tests/fixtures/memory-evaluation.json)
 * to construct a per-user memory corpus from positive gold memories and evaluates
 * top-k cosine similarity retrieval (Recall@k, Precision@k) using deterministic
 * bag-of-concept synthetic vectors.
 *
 * NOTE: This is explicitly a SYNTHETIC/MOCK-VECTOR offline evaluation — NOT a
 * measurement of live external OpenAI/Gemini embedding quality.
 */

const SYNTHETIC_VOCAB = [
  'name', 'alex', 'priya', 'identity',
  'student', 'computer', 'science', 'backend', 'engineer', 'occupation', 'role', 'machine', 'learning',
  'pune', 'bengaluru', 'india', 'seattle', 'location', 'city', 'live', 'based',
  'python', 'cpp', 'c++', 'typescript', 'node', 'nodejs', 'react', 'programming', 'language', 'preference', 'stack',
  'chatbot', 'ai', 'project', 'building', 'developing', 'fullstack',
  'interview', 'interviews', 'goal', 'career', 'preparing',
  'birthday', 'june', 'allergic', 'peanuts', 'allergy',
  'concise', 'answers', 'style', 'weather', 'capital', 'france', 'movie'
];

export function buildSyntheticVector(text) {
  const lower = String(text || '').toLowerCase();
  const vec = new Array(SYNTHETIC_VOCAB.length).fill(0);
  for (let i = 0; i < SYNTHETIC_VOCAB.length; i++) {
    const token = SYNTHETIC_VOCAB[i];
    if (lower.includes(token)) {
      vec[i] += 1;
    }
  }
  // Ensure non-zero fallback dimension if no vocab token matched
  const normSq = vec.reduce((s, v) => s + v * v, 0);
  if (normSq === 0) {
    vec[vec.length - 1] = 0.001;
  }
  return vec;
}

export function runSyntheticRetrievalEvaluation({
  fixture = loadFixture(),
  ks = [1, 3, 5],
  minSimilarity = 0.25
} = {}) {
  const positiveExamples = fixture.examples.filter((e) => e.shouldRemember && e.expectedMemory);

  // Build stored memory corpus from the exact Phase 3.1 positive gold facts
  const corpus = positiveExamples.map((ex, idx) => {
    const canonical = `${ex.expectedCategory || 'fact'}: ${ex.expectedMemory.key} = ${ex.expectedMemory.value}`;
    return {
      _id: `mem-${String(idx + 1).padStart(2, '0')}`,
      userId: 'eval-user',
      key: `${ex.expectedMemory.key}_${idx}`,
      value: ex.expectedMemory.value,
      category: ex.expectedCategory || 'fact',
      embedding: buildSyntheticVector(`${canonical} ${ex.input || ''}`),
      embeddingProvider: 'synthetic-mock',
      embeddingModel: 'synthetic-vocab-v1',
      updatedAt: new Date(1700000000000 + idx * 1000)
    };
  });

  // Natural retrieval queries paired with expected relevant memory IDs from the Phase 3.1 corpus
  const queries = [
    { id: 'q-01', query: 'What is my name?', expectedKeyPrefix: 'name_' },
    { id: 'q-02', query: 'Where do I live? Which city am I based in?', expectedKeyPrefix: 'location_' },
    { id: 'q-03', query: 'What programming language do I prefer for competitive programming (c++)?', expectedKeyPrefix: 'preferred_language_' },
    { id: 'q-04', query: 'What AI chatbot project am I building?', expectedKeyPrefix: 'project_' },
    { id: 'q-05', query: 'What am I preparing for in my career interviews?', expectedKeyPrefix: 'goal_' },
    { id: 'q-06', query: 'When is my birthday?', expectedKeyPrefix: 'birthday_' },
    { id: 'q-07', query: 'Do I have any food allergy like peanuts?', expectedKeyPrefix: 'allergy_' },
    { id: 'q-08', query: 'What response style do I prefer with concise typescript answers?', expectedKeyPrefix: 'response_style_' },
    { id: 'q-09', query: 'What is the capital of France? (unrelated general query)', expectedKeyPrefix: null }
  ];

  const metricsByK = {};
  for (const k of ks) {
    let recallSum = 0;
    let precisionSum = 0;
    let positiveQueryCount = 0;
    let unrelatedLeaks = 0;

    for (const q of queries) {
      const qEmb = {
        vector: buildSyntheticVector(q.query),
        provider: 'synthetic-mock',
        model: 'synthetic-vocab-v1'
      };
      const ranked = rankMemoriesBySimilarity(corpus, qEmb, { topK: k, minSimilarity });

      if (q.expectedKeyPrefix === null) {
        unrelatedLeaks += ranked.length;
        continue;
      }

      positiveQueryCount += 1;
      const relevantIds = new Set(
        corpus.filter((m) => m.key.startsWith(q.expectedKeyPrefix)).map((m) => m._id)
      );
      const hits = ranked.filter((r) => relevantIds.has(r.memory.id)).length;
      recallSum += relevantIds.size > 0 ? Math.min(1, hits / Math.min(k, relevantIds.size)) : 0;
      precisionSum += ranked.length > 0 ? hits / ranked.length : 0;
    }

    metricsByK[`k=${k}`] = {
      k,
      recallAtK: positiveQueryCount > 0 ? recallSum / positiveQueryCount : 0,
      precisionAtK: positiveQueryCount > 0 ? precisionSum / positiveQueryCount : 0,
      unrelatedLeaks
    };
  }

  return {
    mode: 'synthetic-mock-vectors',
    corpusSize: corpus.length,
    queryCount: queries.length,
    minSimilarity,
    metricsByK
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const result = runSyntheticRetrievalEvaluation();
  console.log('=== Phase 3.4 Synthetic-Vector Memory Retrieval Evaluation ===');
  console.log(`Mode: ${result.mode} | Corpus: ${result.corpusSize} memories | Queries: ${result.queryCount} | minSimilarity: ${result.minSimilarity}`);
  for (const [label, m] of Object.entries(result.metricsByK)) {
    console.log(
      `  ${label}: Recall@${m.k}=${(m.recallAtK * 100).toFixed(2)}% | Precision@${m.k}=${(m.precisionAtK * 100).toFixed(2)}% | Unrelated Leaks=${m.unrelatedLeaks}`
    );
  }
}
