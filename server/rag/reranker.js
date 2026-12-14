import { config } from '../config/index.js';
import { tokenizeQueryTerms } from './keywordRetriever.js';

/**
 * Phase 3.9: Lightweight Deterministic Reranker
 *
 * Reranks a bounded set of hybrid candidate chunks using zero external model calls:
 * - Preserves normalized base retrieval score (vector / RRF).
 * - Adds deterministic lexical signals:
 *     1. Query term coverage ratio (unique query terms present in chunk).
 *     2. Exact query phrase bonus (normalized substring match).
 *     3. Early-position term bonus (matches near start of chunk).
 * - Preserves all citation metadata (chunkId, documentId, filename, page, chunkIndex).
 * - Deterministic tie-breaking on (documentId, chunkIndex, chunkId).
 */

export const DEFAULT_RERANKER_CONFIG = Object.freeze({
  enabled: true,
  maxCandidates: 25,
  baseScoreWeight: 0.55,
  coverageWeight: 0.25,
  phraseWeight: 0.12,
  positionWeight: 0.08
});

export function rerankChunks(
  query = '',
  candidates = [],
  {
    enabled = config.rag?.rerankEnabled ?? DEFAULT_RERANKER_CONFIG.enabled,
    topK = config.rag?.topK ?? 5,
    maxCandidates = config.rag?.rerankMaxCandidates ?? DEFAULT_RERANKER_CONFIG.maxCandidates
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const safeTopK = Math.max(1, Math.min(20, Math.floor(Number(topK) || 5)));
  const safeMaxCandidates = Math.max(
    1,
    Math.min(100, Math.floor(Number(maxCandidates) || DEFAULT_RERANKER_CONFIG.maxCandidates))
  );

  // When disabled, preserve exact incoming order and slice to topK.
  if (!enabled) {
    return candidates.slice(0, safeTopK);
  }

  const bounded = candidates.slice(0, safeMaxCandidates);
  const terms = tokenizeQueryTerms(query);
  const normalizedQuery = String(query || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // Normalize incoming base scores to [0, 1] relative to the candidate pool.
  let maxBase = 0;
  for (const c of bounded) {
    const s = typeof c?.score === 'number' && Number.isFinite(c.score) ? c.score : 0;
    if (s > maxBase) maxBase = s;
  }

  const rescored = bounded.map((chunk) => {
    const rawBase = typeof chunk?.score === 'number' && Number.isFinite(chunk.score) ? chunk.score : 0;
    const normBase = maxBase > 0 ? rawBase / maxBase : 0;

    const lowerText = String(chunk?.text || '').toLowerCase().replace(/\s+/g, ' ');
    let coverage = 0;
    let positionScore = 0;

    if (terms.length > 0 && lowerText) {
      let hits = 0;
      let earliestIdx = lowerText.length;
      for (const term of terms) {
        const idx = lowerText.indexOf(term);
        if (idx !== -1) {
          hits += 1;
          if (idx < earliestIdx) earliestIdx = idx;
        }
      }
      coverage = hits / terms.length;
      if (hits > 0) {
        positionScore = Math.max(0, 1 - earliestIdx / Math.max(lowerText.length, 1));
      }
    }

    const phraseMatch =
      normalizedQuery.length >= 4 && lowerText.includes(normalizedQuery) ? 1 : 0;

    const rerankScore =
      normBase * DEFAULT_RERANKER_CONFIG.baseScoreWeight +
      coverage * DEFAULT_RERANKER_CONFIG.coverageWeight +
      phraseMatch * DEFAULT_RERANKER_CONFIG.phraseWeight +
      positionScore * DEFAULT_RERANKER_CONFIG.positionWeight;

    return {
      ...chunk,
      score: Number(rerankScore.toFixed(6))
    };
  });

  rescored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const docCmp = String(a.documentId || '').localeCompare(String(b.documentId || ''));
    if (docCmp !== 0) return docCmp;
    if ((a.chunkIndex ?? 0) !== (b.chunkIndex ?? 0)) {
      return (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0);
    }
    return String(a.chunkId || '').localeCompare(String(b.chunkId || ''));
  });

  return rescored.slice(0, safeTopK);
}
