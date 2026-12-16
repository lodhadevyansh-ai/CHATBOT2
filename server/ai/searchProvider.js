import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';
import {
  searchWeb as legacyFallbackSearch,
  normalizeSearchUrl,
  validateSearchQuery
} from './searchService.js';

/**
 * Phase 5 (Stage 3): Official Web Search Provider Abstraction & Bounded TTL Cache
 *
 * Supports official key-based APIs when configured:
 * - Brave Search API (`BRAVE_SEARCH_API_KEY`)
 * - Tavily Search API (`TAVILY_SEARCH_API_KEY`)
 * Falls back transparently to the existing multi-source RSS/DDG/Wikipedia engine
 * clearly tagged `isOfficialApi: false` so scraped results are never misrepresented
 * as official API responses.
 */

export const SEARCH_CACHE_DEFAULTS = Object.freeze({
  ttlMs: 5 * 60 * 1000, // 5 minutes
  maxEntries: 150,
  timeoutMs: 6000
});

export function resolveConfiguredSearchProvider(env = process.env) {
  const preferred = String(env.SEARCH_PROVIDER || '').trim().toLowerCase();
  const braveKey = String(env.BRAVE_SEARCH_API_KEY || '').trim();
  const tavilyKey = String(env.TAVILY_SEARCH_API_KEY || '').trim();

  if (preferred === 'brave' && braveKey) return { provider: 'brave', apiKey: braveKey, isOfficialApi: true };
  if (preferred === 'tavily' && tavilyKey) return { provider: 'tavily', apiKey: tavilyKey, isOfficialApi: true };
  if (braveKey) return { provider: 'brave', apiKey: braveKey, isOfficialApi: true };
  if (tavilyKey) return { provider: 'tavily', apiKey: tavilyKey, isOfficialApi: true };
  return { provider: 'legacy_multi_source', apiKey: '', isOfficialApi: false };
}

function normalizeResultItem(raw, { provider, isOfficialApi, retrievedAt }) {
  const normalized = normalizeSearchUrl(raw?.url);
  if (!normalized || !normalized.url) return null;
  return {
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 220) : normalized.hostname,
    url: normalized.url,
    domain: normalized.hostname,
    snippet: typeof raw.snippet === 'string' ? raw.snippet.trim().slice(0, 500) : '',
    publishedAt: raw.publishedAt || null,
    updatedAt: raw.updatedAt || null,
    retrievedAt,
    sourceType: 'web',
    provider,
    isOfficialApi,
    dedupeKey: normalized.dedupeKey
  };
}

async function queryBraveApi(query, { apiKey, maxResults, timeoutMs, signal, fetchImpl }) {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(20, maxResults)}`;
  const reqOpts = {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey
    }
  };
  const res = fetchImpl
    ? await fetchImpl(url, { ...reqOpts, signal })
    : await fetchWithTimeout(url, reqOpts, timeoutMs, signal);
  if (res.status === 429) {
    const err = new Error('Brave Search API rate limit exceeded.');
    err.code = 'SEARCH_RATE_LIMITED';
    err.status = 429;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Brave Search API returned HTTP ${res.status}.`);
    err.code = 'SEARCH_PROVIDER_ERROR';
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const webItems = Array.isArray(data?.web?.results) ? data.web.results : [];
  return webItems.map((item) => ({
    title: item.title,
    url: item.url,
    snippet: item.description || '',
    publishedAt: item.page_age || item.age || null
  }));
}

async function queryTavilyApi(query, { apiKey, maxResults, timeoutMs, signal, fetchImpl }) {
  const reqOpts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: Math.min(10, maxResults),
      search_depth: 'basic'
    })
  };
  const res = fetchImpl
    ? await fetchImpl('https://api.tavily.com/search', { ...reqOpts, signal })
    : await fetchWithTimeout('https://api.tavily.com/search', reqOpts, timeoutMs, signal);
  if (res.status === 429) {
    const err = new Error('Tavily Search API rate limit exceeded.');
    err.code = 'SEARCH_RATE_LIMITED';
    err.status = 429;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Tavily Search API returned HTTP ${res.status}.`);
    err.code = 'SEARCH_PROVIDER_ERROR';
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const items = Array.isArray(data?.results) ? data.results : [];
  return items.map((item) => ({
    title: item.title,
    url: item.url,
    snippet: item.content || '',
    publishedAt: item.published_date || null
  }));
}

export function createSearchProviderClient({
  ttlMs = SEARCH_CACHE_DEFAULTS.ttlMs,
  maxEntries = SEARCH_CACHE_DEFAULTS.maxEntries,
  timeoutMs = SEARCH_CACHE_DEFAULTS.timeoutMs,
  env = process.env,
  fetchImpl = undefined,
  fallbackSearchFn = legacyFallbackSearch,
  nowFn = () => Date.now()
} = {}) {
  const cache = new Map();
  const inFlight = new Map();

  function pruneCache() {
    const now = nowFn();
    for (const [k, entry] of cache.entries()) {
      if (now >= entry.expiresAt) cache.delete(k);
    }
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  async function search(rawQuery, { maxResults = 8, signal = null, bypassCache = false } = {}) {
    const query = validateSearchQuery(rawQuery);
    const safeMax = Math.max(1, Math.min(20, Number(maxResults) || 8));
    const providerCfg = resolveConfiguredSearchProvider(env);
    const cacheKey = `${providerCfg.provider}:${safeMax}:${query.toLowerCase()}`;

    if (!bypassCache) {
      const hit = cache.get(cacheKey);
      if (hit && nowFn() < hit.expiresAt) {
        return { ...hit.value, cached: true };
      }
      if (inFlight.has(cacheKey)) {
        return inFlight.get(cacheKey);
      }
    }

    const work = (async () => {
      const retrievedAt = new Date(nowFn()).toISOString();
      let rawItems = [];
      let usedProvider = providerCfg.provider;
      let isOfficialApi = providerCfg.isOfficialApi;
      let fallbackUsed = false;

      if (providerCfg.provider === 'brave') {
        try {
          rawItems = await queryBraveApi(query, {
            apiKey: providerCfg.apiKey,
            maxResults: safeMax,
            timeoutMs,
            signal,
            fetchImpl
          });
        } catch (err) {
          if (signal?.aborted || err?.code === 'SEARCH_RATE_LIMITED') throw err;
          const fb = await fallbackSearchFn(query, { maxResults: safeMax, signal });
          rawItems = Array.isArray(fb?.results) ? fb.results : [];
          usedProvider = 'legacy_multi_source';
          isOfficialApi = false;
          fallbackUsed = true;
        }
      } else if (providerCfg.provider === 'tavily') {
        try {
          rawItems = await queryTavilyApi(query, {
            apiKey: providerCfg.apiKey,
            maxResults: safeMax,
            timeoutMs,
            signal,
            fetchImpl
          });
        } catch (err) {
          if (signal?.aborted || err?.code === 'SEARCH_RATE_LIMITED') throw err;
          const fb = await fallbackSearchFn(query, { maxResults: safeMax, signal });
          rawItems = Array.isArray(fb?.results) ? fb.results : [];
          usedProvider = 'legacy_multi_source';
          isOfficialApi = false;
          fallbackUsed = true;
        }
      } else {
        const fb = await fallbackSearchFn(query, { maxResults: safeMax, signal });
        rawItems = Array.isArray(fb?.results) ? fb.results : [];
      }

      const seen = new Set();
      const results = [];
      for (const item of rawItems) {
        if (results.length >= safeMax) break;
        const norm = normalizeResultItem(item, {
          provider: usedProvider,
          isOfficialApi,
          retrievedAt
        });
        if (!norm || seen.has(norm.dedupeKey)) continue;
        seen.add(norm.dedupeKey);
        results.push({
          title: norm.title,
          url: norm.url,
          domain: norm.domain,
          snippet: norm.snippet,
          publishedAt: norm.publishedAt,
          updatedAt: norm.updatedAt,
          retrievedAt: norm.retrievedAt,
          sourceType: norm.sourceType,
          source: norm.provider,
          provider: norm.provider,
          isOfficialApi: norm.isOfficialApi
        });
      }

      const output = {
        query,
        provider: usedProvider,
        isOfficialApi,
        fallbackUsed,
        retrievedAt,
        cached: false,
        results
      };

      if (results.length > 0) {
        pruneCache();
        cache.set(cacheKey, { value: output, expiresAt: nowFn() + ttlMs });
      }
      return output;
    })();

    inFlight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      inFlight.delete(cacheKey);
    }
  }

  return {
    search,
    clearCache: () => cache.clear(),
    cacheSize: () => cache.size
  };
}

export const searchProviderClient = createSearchProviderClient();
export default searchProviderClient;
