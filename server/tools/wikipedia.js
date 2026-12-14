import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Official Wikipedia Search & Summary Tool
 *
 * Uses Wikipedia's official MediaWiki Search API + REST v1 Page Summary API.
 * Never fabricates summaries or URLs.
 */

const MAX_EXTRACT_CHARS = 1500;
const USER_AGENT = 'CHATBOT2-Assistant/1.0 (https://github.com/lodhadevyansh-ai/CHATBOT2)';

export const wikipediaTool = {
  name: 'search_wikipedia',
  category: 'knowledge',
  description: 'Search Wikipedia articles and retrieve concise factual summaries with official source URLs.',
  requiresAuth: false,
  timeout: 8000,
  permissionScope: TOOL_SCOPES.WIKIPEDIA_READ,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Topic or article title to look up on Wikipedia.'
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        default: 3,
        description: 'Maximum number of search candidates to return if ambiguous.'
      }
    },
    required: ['query'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    const query = args.query.trim();
    if (!query) {
      throw createToolError('INVALID_INPUT', 'Wikipedia query must be non-empty.');
    }

    const limit = args.limit || 3;
    const fetchFn = context.fetchImpl || globalThis.fetch;
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };

    // 1. Search official MediaWiki API to resolve best matching title & detect ambiguity
    const searchUrl =
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}` +
      `&srlimit=${limit}&format=json&utf8=1`;
    const searchRes = await fetchFn(searchUrl, { headers, signal: context.signal });
    if (searchRes.status === 429) {
      throw createToolError('RATE_LIMITED', 'Wikipedia API rate limit exceeded.', { status: 429 });
    }
    if (!searchRes.ok) {
      throw createToolError('EXTERNAL_API_ERROR', `Wikipedia search API returned HTTP ${searchRes.status}.`, { status: 502 });
    }

    const searchData = await searchRes.json();
    const hits = Array.isArray(searchData?.query?.search) ? searchData.query.search : [];
    if (hits.length === 0) {
      return {
        found: false,
        query,
        article: null,
        candidates: [],
        source: 'Wikipedia'
      };
    }

    const topTitle = hits[0].title;
    const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle.replace(/ /g, '_'))}`;
    const summaryRes = await fetchFn(summaryUrl, { headers, signal: context.signal });

    if (summaryRes.status === 429) {
      throw createToolError('RATE_LIMITED', 'Wikipedia summary API rate limit exceeded.', { status: 429 });
    }
    if (!summaryRes.ok) {
      throw createToolError('EXTERNAL_API_ERROR', `Wikipedia summary API returned HTTP ${summaryRes.status}.`, { status: 502 });
    }

    const summaryData = await summaryRes.json();
    if (!summaryData || typeof summaryData.title !== 'string') {
      throw createToolError('MALFORMED_RESPONSE', 'Wikipedia summary API returned an unexpected payload.', { status: 502 });
    }

    const rawExtract = typeof summaryData.extract === 'string' ? summaryData.extract.trim() : '';
    const extract =
      rawExtract.length > MAX_EXTRACT_CHARS
        ? `${rawExtract.slice(0, MAX_EXTRACT_CHARS).trim()}...`
        : rawExtract;

    const url =
      summaryData.content_urls?.desktop?.page ||
      `https://en.wikipedia.org/wiki/${encodeURIComponent(summaryData.title.replace(/ /g, '_'))}`;

    return {
      found: true,
      query,
      ambiguous: summaryData.type === 'disambiguation',
      article: {
        title: summaryData.title,
        description: summaryData.description || null,
        extract,
        url
      },
      candidates: hits.map((h) => ({
        title: h.title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(h.title).replace(/ /g, '_'))}`
      })),
      source: 'Wikipedia'
    };
  }
};

export default wikipediaTool;
