import { searchWeb as defaultSearchWeb, normalizeSearchUrl } from '../../ai/searchService.js';
import { validatePublicUrl } from './safeFetcher.js';

/**
 * Phase 4.6: Bounded Multi-Query Search Runner
 *
 * Reuses `server/ai/searchService.js` with:
 * - Bounded query count and bounded concurrency
 * - Canonical URL deduplication and domain diversity
 * - Pre-fetch public URL validation (rejects private/blocked URLs early)
 * - Isolated per-query failure handling (never fabricates results)
 */

function extractDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

async function runWithConcurrency(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runNext() {
    while (nextIndex < items.length) {
      if (signal?.aborted) break;
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  return results;
}

/**
 * Executes multiple validated search queries with bounded concurrency,
 * URL deduplication, and source diversity.
 */
export async function runMultiQuerySearch({
  queries = [],
  maxQueries = 4,
  maxResults = 12,
  maxConcurrency = 2,
  maxPerDomain = 2,
  allowedDomains = [],
  blockedDomains = [],
  signal = null,
  searchFn = defaultSearchWeb,
  onQueryComplete = null
} = {}) {
  const safeQueries = (Array.isArray(queries) ? queries : [])
    .filter((q) => typeof q === 'string' && q.trim().length >= 2)
    .map((q) => q.trim().slice(0, 200))
    .slice(0, Math.max(1, Math.min(8, Number(maxQueries) || 4)));

  if (safeQueries.length === 0) {
    return {
      status: 'empty',
      sources: [],
      queryReports: [],
      completedQueries: 0,
      failedQueries: 0
    };
  }

  let completedQueries = 0;
  let failedQueries = 0;

  const rawReports = await runWithConcurrency(
    safeQueries,
    Math.max(1, Math.min(4, Number(maxConcurrency) || 2)),
    async (query) => {
      if (signal?.aborted) {
        return { query, status: 'cancelled', results: [], error: 'Cancelled' };
      }
      const startedAt = Date.now();
      try {
        const res = await searchFn(query, {
          maxResults: Math.min(8, maxResults),
          signal
        });
        const items = Array.isArray(res?.results) ? res.results : [];
        completedQueries += 1;
        const report = {
          query,
          status: items.length > 0 ? 'ok' : 'empty',
          resultCount: items.length,
          durationMs: Date.now() - startedAt,
          results: items
        };
        if (typeof onQueryComplete === 'function') onQueryComplete(report);
        return report;
      } catch (err) {
        failedQueries += 1;
        const report = {
          query,
          status: 'failed',
          resultCount: 0,
          durationMs: Date.now() - startedAt,
          error: err?.code || 'SEARCH_FAILED',
          results: []
        };
        if (typeof onQueryComplete === 'function') onQueryComplete(report);
        return report;
      }
    },
    signal
  );

  const validReports = rawReports.filter(Boolean);
  const seenUrls = new Set();
  const domainCounts = new Map();
  const sources = [];
  const retrievedAt = new Date().toISOString();

  for (const rep of validReports) {
    if (!Array.isArray(rep.results)) continue;
    for (const item of rep.results) {
      if (sources.length >= maxResults) break;
      const normalized = normalizeSearchUrl(item?.url);
      if (!normalized || !normalized.url || seenUrls.has(normalized.dedupeKey)) continue;

      const canonical = normalized.url;
      // Pre-validate against public URL & server domain policy
      const urlCheck = validatePublicUrl(canonical, { allowedDomains, blockedDomains });
      if (!urlCheck.ok) continue;

      const domain = normalized.hostname || extractDomain(canonical);
      const countForDomain = domainCounts.get(domain) || 0;
      if (domain && countForDomain >= maxPerDomain) continue;

      seenUrls.add(normalized.dedupeKey);
      if (domain) domainCounts.set(domain, countForDomain + 1);

      sources.push({
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 200) : domain || canonical,
        url: canonical,
        domain,
        query: rep.query,
        searchProvider: item.source || null,
        snippet: typeof item.snippet === 'string' ? item.snippet.trim().slice(0, 400) : '',
        publishedAt: item.publishedAt || null,
        retrievedAt
      });
    }
  }

  let status = 'completed';
  if (failedQueries === validReports.length && sources.length === 0) {
    status = 'failed';
  } else if (failedQueries > 0 && sources.length > 0) {
    status = 'partial';
  } else if (sources.length === 0) {
    status = 'empty';
  }

  return {
    status,
    sources,
    queryReports: validReports.map((rep) => ({
      query: rep.query,
      status: rep.status,
      resultCount: rep.resultCount || 0,
      durationMs: rep.durationMs || 0,
      ...(rep.error ? { error: rep.error } : {})
    })),
    completedQueries,
    failedQueries
  };
}

export default runMultiQuerySearch;
