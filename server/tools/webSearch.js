import { fetchWebSearchResults } from '../ai/searchService.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Web Search Tool
 *
 * Wraps the existing Phase 2.7 `server/ai/searchService.js` behind the
 * centralized tool registry with bounded result count, snippet length caps,
 * and normalized source metadata. Never fabricates search results.
 */

const MAX_SNIPPET_CHARS = 500;

export const webSearchTool = {
  name: 'web_search',
  category: 'search',
  description:
    'Search public web, news RSS feeds, DuckDuckGo, and Wikipedia for current information and return structured results with source URLs.',
  requiresAuth: false,
  timeout: 10_000,
  permissionScope: TOOL_SCOPES.WEB_SEARCH_READ,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 250,
        description: 'Search query string.'
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 8,
        default: 5,
        description: 'Maximum number of search results to return (1-8).'
      }
    },
    required: ['query'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    const query = args.query.trim();
    if (!query) {
      throw createToolError('INVALID_INPUT', 'Search query must be non-empty.');
    }

    const limit = args.limit || 5;
    const searchFn = context.deps?.searchFn || fetchWebSearchResults;

    let rawResults;
    try {
      rawResults = await searchFn(query, {
        signal: context.signal,
        ...(typeof context.fetchImpl === 'function' ? { fetchImpl: context.fetchImpl } : {}),
        maxResults: limit
      });
    } catch (err) {
      if (context.signal?.aborted || err?.name === 'AbortError') throw err;
      throw createToolError('SEARCH_UNAVAILABLE', 'Web search service is temporarily unavailable.', { status: 503 });
    }

    const list = Array.isArray(rawResults) ? rawResults.slice(0, limit) : [];
    const results = list
      .filter((r) => r && typeof r.title === 'string' && typeof r.url === 'string')
      .map((r) => {
        const snippetRaw = typeof r.snippet === 'string' ? r.snippet.trim() : '';
        return {
          title: r.title.trim(),
          url: r.url.trim(),
          snippet:
            snippetRaw.length > MAX_SNIPPET_CHARS
              ? `${snippetRaw.slice(0, MAX_SNIPPET_CHARS).trim()}...`
              : snippetRaw,
          publishedAt: r.date || null,
          source: r.source || 'Web'
        };
      });

    return {
      query,
      resultCount: results.length,
      results
    };
  }
};

export default webSearchTool;
