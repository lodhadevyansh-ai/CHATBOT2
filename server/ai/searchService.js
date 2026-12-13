import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';
import { createAIError, AI_ERROR_TYPES } from './errors.js';

/**
 * Phase 2.7 — Dedicated Multi-Source Web Search Service
 *
 * Extracted from server/services/aiService.js.
 * Supports Google News RSS, DuckDuckGo HTML, and Wikipedia API with:
 * - Parallel execution via Promise.allSettled()
 * - Per-source bounded timeouts via shared fetchWithTimeout (AbortSignal.timeout + external signal)
 * - Strict HTTP/HTTPS URL validation & normalized URL deduplication
 * - Consistent normalized output: { title, url, snippet, source, publishedAt }
 * - Zero user-controlled URL fetching (SSRF-safe fixed endpoints)
 */

export const SEARCH_SOURCES = Object.freeze(['rss', 'ddg', 'wikipedia']);
export const MAX_QUERY_LENGTH = 500;
export const DEFAULT_MAX_RESULTS = 10;
export const DEFAULT_SOURCE_TIMEOUTS = Object.freeze({
  rss: 5000,
  ddg: 5000,
  wikipedia: 4000
});

const HIGH_CREDIBILITY_DOMAINS = [
  'reuters.com', 'apnews.com', 'bbc.com', 'bbc.co.uk', 'aljazeera.com', 'npr.org',
  'theguardian.com', 'nytimes.com', 'washingtonpost.com', 'bloomberg.com', 'wsj.com',
  'cnn.com', 'cbsnews.com', 'nbcnews.com', 'afp.com', 'news.google.com', 'gov', 'gov.np'
];

const META_MEDIA_JUNK_PATTERNS = [
  /American\s+TV\s+program/i,
  /British\s+TV\s+channel/i,
  /Indian\s+TV\s+channel/i,
  /television\s+series/i,
  /journalism\s+award/i,
  /Emmy\s+Nominees/i,
  /Best\s+Female\s+Playback\s+Singer/i,
  /List\s+of\s+terrorist\s+incidents/i,
  /studio\s+album/i
];

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

export function validateSearchQuery(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw createAIError('search', 'Search query must be a non-empty string.', {
      status: 400,
      code: 'INVALID_SEARCH_QUERY',
      type: AI_ERROR_TYPES.BAD_REQUEST
    });
  }
  const trimmed = query.trim();
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw createAIError('search', `Search query exceeds maximum length of ${MAX_QUERY_LENGTH} characters.`, {
      status: 400,
      code: 'QUERY_TOO_LONG',
      type: AI_ERROR_TYPES.BAD_REQUEST
    });
  }
  return trimmed;
}

export function validateSearchSources(sources) {
  if (sources === undefined || sources === null) {
    return [...SEARCH_SOURCES];
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    throw createAIError('search', 'Search sources must be a non-empty array of supported source names.', {
      status: 400,
      code: 'INVALID_SEARCH_SOURCE',
      type: AI_ERROR_TYPES.BAD_REQUEST
    });
  }
  const normalized = [];
  for (const s of sources) {
    const key = typeof s === 'string' ? s.trim().toLowerCase() : '';
    if (!SEARCH_SOURCES.includes(key)) {
      throw createAIError('search', `Unsupported search source "${String(s)}".`, {
        status: 400,
        code: 'INVALID_SEARCH_SOURCE',
        type: AI_ERROR_TYPES.BAD_REQUEST
      });
    }
    if (!normalized.includes(key)) {
      normalized.push(key);
    }
  }
  return normalized;
}

/**
 * Validates and normalizes a URL for safe storage and deduplication.
 * Accepts ONLY http: and https: URLs; strips fragments and trailing slashes.
 */
export function normalizeSearchUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  let candidate = rawUrl.trim();
  if (!candidate) return null;
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (!parsed.hostname) return null;

  // Strip fragment for clean URL and dedupe key
  parsed.hash = '';

  const normalizedPathname =
    parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
  parsed.pathname = normalizedPathname;

  const cleanUrl = parsed.toString();
  const dedupeKey = `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${normalizedPathname}${parsed.search}`;

  return {
    url: cleanUrl,
    hostname: parsed.hostname.toLowerCase().replace(/^www\./, ''),
    dedupeKey
  };
}

function isJunkResult(title, snippet) {
  return META_MEDIA_JUNK_PATTERNS.some((rx) => rx.test(title) || rx.test(snippet));
}

function normalizePublishedAt(rawDate) {
  if (typeof rawDate !== 'string' || !rawDate.trim()) return null;
  const trimmed = rawDate.trim();
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return trimmed;
}

/**
 * Normalizes a raw source item into the canonical Phase 2.7 result structure.
 * Returns null if the item is malformed or has an unusable URL.
 */
export function normalizeSearchResult(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const urlInfo = normalizeSearchUrl(raw.url);
  if (!urlInfo) return null;

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const snippet = typeof raw.snippet === 'string' ? raw.snippet.trim() : '';

  if (!title && !snippet) return null;
  if (isJunkResult(title, snippet)) return null;

  const source =
    typeof raw.source === 'string' && raw.source.trim()
      ? raw.source.trim()
      : urlInfo.hostname;

  const publishedAt = normalizePublishedAt(raw.publishedAt);
  const isWiki = Boolean(raw.isWiki || urlInfo.hostname.includes('wikipedia.org'));

  return {
    title: title || urlInfo.hostname,
    url: urlInfo.url,
    snippet,
    source,
    publishedAt,
    provider: raw.provider || 'rss',
    isWiki,
    score: typeof raw.score === 'number' ? raw.score : 1,
    _dedupeKey: urlInfo.dedupeKey
  };
}

/**
 * 1. Google News RSS search source
 */
export async function searchRSS(query, { timeoutMs = DEFAULT_SOURCE_TIMEOUTS.rss, signal = null } = {}) {
  if (signal?.aborted) {
    throw createAIError('search', 'RSS search aborted.', { code: 'ABORTED', callerAborted: true });
  }

  const googleNewsUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetchWithTimeout(
    googleNewsUrl,
    {
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT }
    },
    timeoutMs,
    signal
  );

  if (!res.ok) {
    throw createAIError('search', `RSS search failed with HTTP ${res.status}.`, { status: res.status });
  }

  const xml = await res.text();
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  const results = [];
  let match;

  while ((match = itemRegex.exec(xml)) !== null && results.length < 8) {
    const itemXml = match[1];
    const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/i);
    const linkMatch = itemXml.match(/<link>([\s\S]*?)<\/link>/i);
    const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const sourceMatch = itemXml.match(/<source[^>]*>([\s\S]*?)<\/source>/i);

    let title = titleMatch
      ? titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim()
      : '';
    const url = linkMatch ? linkMatch[1].trim() : '';
    const pubDate = pubDateMatch ? pubDateMatch[1].trim() : '';
    let sourceName = sourceMatch ? sourceMatch[1].replace(/<[^>]+>/g, '').trim() : '';

    if (!sourceName && title.includes(' - ')) {
      const parts = title.split(' - ');
      sourceName = parts.pop().trim();
      title = parts.join(' - ').trim();
    }

    const urlInfo = normalizeSearchUrl(url);
    if (!urlInfo) continue;

    const domain = urlInfo.hostname;
    const normalized = normalizeSearchResult({
      title,
      url,
      snippet: title ? `${sourceName || domain}: ${title}` : '',
      source: sourceName || domain,
      publishedAt: pubDate || null,
      provider: 'rss',
      isWiki: false,
      score: HIGH_CREDIBILITY_DOMAINS.some((d) => domain.includes(d)) ? 10 : 5
    });

    if (normalized) {
      results.push(normalized);
    }
  }

  return results;
}

/**
 * 2. DuckDuckGo HTML search source
 */
export async function searchDuckDuckGo(query, { timeoutMs = DEFAULT_SOURCE_TIMEOUTS.ddg, signal = null } = {}) {
  if (signal?.aborted) {
    throw createAIError('search', 'DuckDuckGo search aborted.', { code: 'ABORTED', callerAborted: true });
  }

  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(
    ddgUrl,
    {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'en-US,en;q=0.9'
      }
    },
    timeoutMs,
    signal
  );

  if (!res.ok) {
    throw createAIError('search', `DuckDuckGo search failed with HTTP ${res.status}.`, { status: res.status });
  }

  const html = await res.text();
  const titleRegex = /<a class="result__a"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<a class="result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const urlRegex = /<a class="result__url"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

  const titles = [];
  const snippets = [];
  const urls = [];
  let match;

  while ((match = titleRegex.exec(html)) !== null) {
    titles.push(match[1].replace(/<[^>]+>/g, '').trim());
  }
  while ((match = snippetRegex.exec(html)) !== null) {
    snippets.push(match[1].replace(/<[^>]+>/g, '').trim());
  }
  while ((match = urlRegex.exec(html)) !== null) {
    urls.push(match[1].replace(/<[^>]+>/g, '').trim());
  }

  const results = [];
  const limit = Math.min(titles.length, snippets.length, urls.length, 5);

  for (let i = 0; i < limit; i++) {
    const urlInfo = normalizeSearchUrl(urls[i]);
    if (!urlInfo) continue;
    const isWiki = urlInfo.hostname.includes('wikipedia.org');

    const normalized = normalizeSearchResult({
      title: titles[i],
      url: urls[i],
      snippet: snippets[i],
      source: urlInfo.hostname,
      publishedAt: null,
      provider: 'ddg',
      isWiki,
      score: isWiki ? 1 : HIGH_CREDIBILITY_DOMAINS.some((d) => urlInfo.hostname.includes(d)) ? 8 : 4
    });

    if (normalized) {
      results.push(normalized);
    }
  }

  return results;
}

/**
 * 3. Wikipedia API search source
 */
export async function searchWikipedia(query, { timeoutMs = DEFAULT_SOURCE_TIMEOUTS.wikipedia, signal = null } = {}) {
  if (signal?.aborted) {
    throw createAIError('search', 'Wikipedia search aborted.', { code: 'ABORTED', callerAborted: true });
  }

  const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*`;
  const res = await fetchWithTimeout(wikiUrl, {}, timeoutMs, signal);

  if (!res.ok) {
    throw createAIError('search', `Wikipedia search failed with HTTP ${res.status}.`, { status: res.status });
  }

  const data = await res.json();
  const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
  const results = [];

  for (const hit of hits.slice(0, 3)) {
    if (!hit || typeof hit.title !== 'string' || !hit.title.trim()) continue;
    const cleanSnippet = typeof hit.snippet === 'string' ? hit.snippet.replace(/<[^>]+>/g, '').trim() : '';
    const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.trim().replace(/\s+/g, '_'))}`;

    const normalized = normalizeSearchResult({
      title: hit.title,
      url,
      snippet: cleanSnippet ? `[Background Reference]: ${cleanSnippet}` : '',
      source: 'wikipedia.org',
      publishedAt: hit.timestamp || null,
      provider: 'wikipedia',
      isWiki: true,
      score: 1
    });

    if (normalized) {
      results.push(normalized);
    }
  }

  return results;
}

/**
 * Deduplicates results by normalized URL, keeping the highest-scoring / richest metadata entry.
 */
function deduplicateResults(items) {
  const byKey = new Map();

  for (const item of items) {
    const key = item._dedupeKey;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }

    // Prefer higher score; if tied, prefer entry with publishedAt or longer snippet
    const betterScore = item.score > existing.score;
    const richerMetadata =
      item.score === existing.score &&
      ((Boolean(item.publishedAt) && !existing.publishedAt) ||
        (Boolean(item.publishedAt) === Boolean(existing.publishedAt) && item.snippet.length > existing.snippet.length));

    if (betterScore || richerMetadata) {
      byKey.set(key, {
        ...item,
        publishedAt: item.publishedAt || existing.publishedAt,
        snippet: item.snippet || existing.snippet
      });
    } else if (!existing.publishedAt && item.publishedAt) {
      byKey.set(key, { ...existing, publishedAt: item.publishedAt });
    }
  }

  return Array.from(byKey.values());
}

/**
 * Primary multi-source parallel search entrypoint.
 * Executes enabled sources concurrently using Promise.allSettled() with per-source timeouts.
 */
export async function searchWeb(
  query,
  {
    sources = SEARCH_SOURCES,
    maxResults = DEFAULT_MAX_RESULTS,
    timeoutMs = null,
    timeouts = {},
    signal = null
  } = {}
) {
  const cleanQuery = validateSearchQuery(query);
  const enabledSources = validateSearchSources(sources);
  const cappedMax =
    typeof maxResults === 'number' && Number.isFinite(maxResults) && maxResults > 0
      ? Math.floor(maxResults)
      : DEFAULT_MAX_RESULTS;

  if (signal?.aborted) {
    throw createAIError('search', 'Search request was aborted before execution.', {
      code: 'ABORTED',
      callerAborted: true
    });
  }

  const sourceFetchers = {
    rss: searchRSS,
    ddg: searchDuckDuckGo,
    wikipedia: searchWikipedia
  };

  const sourceSummary = {
    rss: { status: 'skipped', count: 0 },
    ddg: { status: 'skipped', count: 0 },
    wikipedia: { status: 'skipped', count: 0 }
  };

  const tasks = enabledSources.map((sourceName) => {
    const perSourceTimeout =
      typeof timeouts[sourceName] === 'number' && timeouts[sourceName] > 0
        ? timeouts[sourceName]
        : typeof timeoutMs === 'number' && timeoutMs > 0
          ? timeoutMs
          : DEFAULT_SOURCE_TIMEOUTS[sourceName];

    return sourceFetchers[sourceName](cleanQuery, { timeoutMs: perSourceTimeout, signal })
      .then((items) => ({ sourceName, items }));
  });

  const settled = await Promise.allSettled(tasks);
  const allItems = [];

  settled.forEach((outcome, idx) => {
    const sourceName = enabledSources[idx];
    if (outcome.status === 'fulfilled') {
      const items = outcome.value.items || [];
      sourceSummary[sourceName] = { status: 'ok', count: items.length };
      allItems.push(...items);
    } else {
      sourceSummary[sourceName] = { status: 'error', count: 0 };
      console.warn(`[SearchService] Source "${sourceName}" failed: ${outcome.reason?.message || 'Error'}`);
    }
  });

  const deduped = deduplicateResults(allItems);

  // Rank primary news/web results first (by credibility score desc), then background Wikipedia
  const primary = deduped.filter((r) => !r.isWiki).sort((a, b) => b.score - a.score);
  const background = deduped.filter((r) => r.isWiki);

  const finalResults = [...primary, ...background].slice(0, cappedMax).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    source: r.source,
    publishedAt: r.publishedAt,
    isWiki: r.isWiki
  }));

  return {
    query: cleanQuery,
    results: finalResults,
    sources: sourceSummary
  };
}

/**
 * Backward-compatible wrapper matching the legacy fetchWebSearchResults(query) signature.
 * Safely returns [] on invalid query or when all sources fail.
 */
export async function fetchWebSearchResults(query, options = {}) {
  try {
    const { results } = await searchWeb(query, options);
    return results.map((r) => ({
      title: r.title,
      snippet: r.snippet,
      url: r.url,
      source: r.source,
      publishedAt: r.publishedAt,
      date: r.publishedAt || (r.isWiki ? 'Background Reference' : 'Recent'),
      isWiki: r.isWiki
    }));
  } catch (err) {
    console.warn(`[SearchService] Search skipped: ${err.message}`);
    return [];
  }
}

export default {
  SEARCH_SOURCES,
  MAX_QUERY_LENGTH,
  DEFAULT_MAX_RESULTS,
  DEFAULT_SOURCE_TIMEOUTS,
  validateSearchQuery,
  validateSearchSources,
  normalizeSearchUrl,
  normalizeSearchResult,
  searchRSS,
  searchDuckDuckGo,
  searchWikipedia,
  searchWeb,
  fetchWebSearchResults
};
