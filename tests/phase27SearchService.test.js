import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_QUERY_LENGTH,
  normalizeSearchUrl,
  searchRSS,
  searchDuckDuckGo,
  searchWikipedia,
  searchWeb,
  fetchWebSearchResults
} from '../server/ai/searchService.js';

/**
 * Phase 2.7 — Dedicated Multi-Source Search Service Tests
 *
 * Strictly offline with mocked globalThis.fetch.
 * Zero real network requests, zero API credits.
 */

const SAMPLE_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>Global Climate Agreement Reached - Reuters</title>
    <link>https://www.reuters.com/world/climate-deal/#top</link>
    <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
    <source>Reuters</source>
  </item>
  <item>
    <title>Bad Script Link</title>
    <link>javascript:alert(1)</link>
  </item>
</channel></rss>`;

const SAMPLE_DDG_HTML = `
<div class="result">
  <a class="result__a" href="https://www.reuters.com/world/climate-deal/">Global Climate Agreement Reached</a>
  <a class="result__snippet">Leaders signed the new accord today in Geneva.</a>
  <a class="result__url" href="https://www.reuters.com/world/climate-deal/">reuters.com/world/climate-deal</a>
</div>
<div class="result">
  <a class="result__a" href="//bbc.com/news/science-update">Science Breakthrough Announced</a>
  <a class="result__snippet">Researchers announced a major battery milestone.</a>
  <a class="result__url" href="//bbc.com/news/science-update">bbc.com/news/science-update</a>
</div>`;

const SAMPLE_WIKI_JSON = {
  query: {
    search: [
      {
        title: 'Climate policy',
        snippet: 'Climate policy addresses <span>mitigation</span> and adaptation.',
        timestamp: '2026-11-15T08:30:00Z'
      }
    ]
  }
};

function makeResponse(status, body, contentType = 'text/plain') {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: new Headers({ 'content-type': contentType })
  });
}

describe('Phase 2.7: Dedicated Search Service (server/ai/searchService.js)', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('A. Individual sources (RSS, DDG, Wikipedia)', () => {
    it('parses RSS, DuckDuckGo, and Wikipedia responses into normalized results', async () => {
      globalThis.fetch = async (url) => {
        if (url.includes('news.google.com/rss')) return makeResponse(200, SAMPLE_RSS_XML, 'application/xml');
        if (url.includes('html.duckduckgo.com')) return makeResponse(200, SAMPLE_DDG_HTML, 'text/html');
        if (url.includes('en.wikipedia.org/w/api.php')) return makeResponse(200, SAMPLE_WIKI_JSON, 'application/json');
        return makeResponse(404, 'not found');
      };

      const rss = await searchRSS('climate');
      assert.equal(rss.length, 1); // javascript: link rejected!
      assert.equal(rss[0].title, 'Global Climate Agreement Reached - Reuters');
      assert.equal(rss[0].url, 'https://www.reuters.com/world/climate-deal');
      assert.equal(rss[0].source, 'Reuters');
      assert.equal(rss[0].publishedAt, '2026-12-01T10:00:00.000Z');

      const ddg = await searchDuckDuckGo('climate');
      assert.equal(ddg.length, 2);
      assert.equal(ddg[1].url, 'https://bbc.com/news/science-update');
      assert.equal(ddg[1].publishedAt, null); // missing publishedAt is null, never fabricated

      const wiki = await searchWikipedia('climate');
      assert.equal(wiki.length, 1);
      assert.equal(wiki[0].title, 'Climate policy');
      assert.equal(wiki[0].url, 'https://en.wikipedia.org/wiki/Climate_policy');
      assert.equal(wiki[0].source, 'wikipedia.org');
      assert.equal(wiki[0].publishedAt, '2026-11-15T08:30:00.000Z');
    });
  });

  describe('B. Parallel execution & result combination', () => {
    it('executes enabled sources concurrently and combines normalized results', async () => {
      const started = [];
      let releaseAll;
      const gate = new Promise((resolve) => {
        releaseAll = resolve;
      });

      globalThis.fetch = async (url) => {
        if (url.includes('news.google.com')) started.push('rss');
        if (url.includes('duckduckgo.com')) started.push('ddg');
        if (url.includes('wikipedia.org')) started.push('wikipedia');

        // Release only once all 3 requests have started concurrently!
        if (started.length === 3) {
          releaseAll();
        }
        await gate;

        if (url.includes('news.google.com')) return makeResponse(200, SAMPLE_RSS_XML, 'application/xml');
        if (url.includes('duckduckgo.com')) return makeResponse(200, SAMPLE_DDG_HTML, 'text/html');
        return makeResponse(200, SAMPLE_WIKI_JSON, 'application/json');
      };

      const res = await searchWeb('climate summit', { timeoutMs: 2000 });
      assert.equal(started.length, 3, 'All 3 independent sources must launch in parallel');
      assert.equal(res.sources.rss.status, 'ok');
      assert.equal(res.sources.ddg.status, 'ok');
      assert.equal(res.sources.wikipedia.status, 'ok');
      // 1 RSS + 2 DDG (1 duplicate of Reuters) + 1 Wiki = 3 distinct results
      assert.equal(res.results.length, 3);
      // Primary news results ranked before background Wikipedia
      assert.equal(res.results[res.results.length - 1].source, 'wikipedia.org');
    });
  });

  describe('C. Fault tolerance (partial failures, timeouts, malformed, total failure)', () => {
    it('succeeds with DDG + Wikipedia when RSS fails', async () => {
      globalThis.fetch = async (url) => {
        if (url.includes('news.google.com')) return makeResponse(503, 'Service Unavailable');
        if (url.includes('duckduckgo.com')) return makeResponse(200, SAMPLE_DDG_HTML, 'text/html');
        return makeResponse(200, SAMPLE_WIKI_JSON, 'application/json');
      };

      const res = await searchWeb('climate');
      assert.equal(res.sources.rss.status, 'error');
      assert.equal(res.sources.ddg.status, 'ok');
      assert.equal(res.sources.wikipedia.status, 'ok');
      assert.equal(res.results.length, 3);
    });

    it('succeeds with RSS + Wikipedia when DDG times out', async () => {
      globalThis.fetch = (url, init) => {
        if (url.includes('duckduckgo.com')) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(init.signal.reason || Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
            });
          });
        }
        if (url.includes('news.google.com')) return Promise.resolve(makeResponse(200, SAMPLE_RSS_XML, 'application/xml'));
        return Promise.resolve(makeResponse(200, SAMPLE_WIKI_JSON, 'application/json'));
      };

      const res = await searchWeb('climate', { timeouts: { ddg: 30, rss: 2000, wikipedia: 2000 } });
      assert.equal(res.sources.ddg.status, 'error');
      assert.equal(res.sources.rss.status, 'ok');
      assert.equal(res.sources.wikipedia.status, 'ok');
      assert.equal(res.results.length, 2);
    });

    it('handles malformed Wikipedia JSON, all sources failing, and all sources timing out safely', async () => {
      // Malformed Wikipedia response
      globalThis.fetch = async (url) => {
        if (url.includes('wikipedia.org')) return makeResponse(200, '{invalid-json', 'application/json');
        if (url.includes('news.google.com')) return makeResponse(200, SAMPLE_RSS_XML, 'application/xml');
        return makeResponse(500, 'err');
      };
      const partial = await searchWeb('climate');
      assert.equal(partial.sources.wikipedia.status, 'error');
      assert.equal(partial.sources.rss.status, 'ok');
      assert.equal(partial.results.length, 1);

      // All sources failing -> returns empty results without crashing
      globalThis.fetch = async () => makeResponse(503, 'Down');
      const allFail = await searchWeb('climate');
      assert.deepEqual(allFail.results, []);
      assert.equal(allFail.sources.rss.status, 'error');
      assert.equal(allFail.sources.ddg.status, 'error');
      assert.equal(allFail.sources.wikipedia.status, 'error');

      // All sources timing out -> returns empty results without hanging
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
          });
        });
      const allTimeout = await searchWeb('climate', { timeoutMs: 25 });
      assert.deepEqual(allTimeout.results, []);
    });
  });

  describe('D. Result normalization, deduplication & limits', () => {
    it('normalizes URLs, rejects non-HTTP(S) schemes, deduplicates trailing slashes/fragments, and enforces maxResults', async () => {
      assert.equal(normalizeSearchUrl('javascript:alert(1)'), null);
      assert.equal(normalizeSearchUrl('file:///etc/passwd'), null);
      assert.equal(normalizeSearchUrl('not a url'), null);

      const u1 = normalizeSearchUrl('https://WWW.Reuters.com/world/climate-deal/#section');
      const u2 = normalizeSearchUrl('https://www.reuters.com/world/climate-deal/');
      assert.equal(u1.dedupeKey, u2.dedupeKey);

      globalThis.fetch = async (url) => {
        if (url.includes('news.google.com')) return makeResponse(200, SAMPLE_RSS_XML, 'application/xml');
        if (url.includes('duckduckgo.com')) return makeResponse(200, SAMPLE_DDG_HTML, 'text/html');
        return makeResponse(200, SAMPLE_WIKI_JSON, 'application/json');
      };

      const capped = await searchWeb('climate', { maxResults: 2 });
      assert.equal(capped.results.length, 2);
      // Reuters appeared in both RSS (#top) and DDG (trailing slash) -> deduplicated into 1 entry keeping publishedAt!
      const reutersEntries = capped.results.filter((r) => r.url.includes('reuters.com/world/climate-deal'));
      assert.equal(reutersEntries.length, 1);
      assert.equal(reutersEntries[0].publishedAt, '2026-12-01T10:00:00.000Z');
    });
  });

  describe('E. Cancellation and input validation', () => {
    it('rejects empty queries, overly long queries, invalid sources, and honors incoming AbortSignal', async () => {
      await assert.rejects(() => searchWeb(''), { code: 'INVALID_SEARCH_QUERY' });
      await assert.rejects(() => searchWeb('   '), { code: 'INVALID_SEARCH_QUERY' });
      await assert.rejects(() => searchWeb('a'.repeat(MAX_QUERY_LENGTH + 1)), { code: 'QUERY_TOO_LONG' });
      await assert.rejects(() => searchWeb('valid', { sources: ['arbitrary-host'] }), { code: 'INVALID_SEARCH_SOURCE' });

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => searchWeb('valid', { signal: ac.signal }), { code: 'ABORTED' });

      // Legacy wrapper returns [] safely on invalid query without throwing
      assert.deepEqual(await fetchWebSearchResults(''), []);
    });
  });

  describe('F. Regression: Gemini native grounding preserved & fallback context injection intact', () => {
    it('uses Gemini native googleSearch grounding first without invoking searchService, and falls back to searchService when grounding fails', async () => {
      const savedGemini = process.env.GEMINI_API_KEY;
      const savedOpenAI = process.env.OPENAI_API_KEY;
      process.env.NODE_ENV = 'test';
      process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-key-at-least-32-chars-0123456789';
      process.env.GEMINI_API_KEY = 'test-p27-gemini-key-not-real-0001';
      process.env.OPENAI_API_KEY = 'sk-test-p27-openai-key-not-real-0002';

      try {
        const { generateAIResponse } = await import('../server/services/aiService.js');
        const { modelRouter } = await import('../server/ai/modelRouter.js');
        modelRouter.circuitBreaker.reset();

        // 1. Native Gemini grounding succeeds -> searchService URLs are NEVER called!
        const calledUrls1 = [];
        globalThis.fetch = async (input) => {
          const url = typeof input === 'string' ? input : input.url;
          calledUrls1.push(url);
          if (url.includes('generativelanguage.googleapis.com')) {
            return makeResponse(
              200,
              {
                candidates: [{ content: { role: 'model', parts: [{ text: 'Grounded live news answer.' }] } }],
                usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 10, totalTokenCount: 25 }
              },
              'application/json'
            );
          }
          throw new Error(`Unexpected call: ${url}`);
        };

        const r1 = await generateAIResponse("What's the latest world news today?", [], [], 'gemini', null, 'en');
        assert.equal(r1.response, 'Grounded live news answer.');
        assert.equal(r1.provider, 'gemini');
        assert.equal(r1.model, 'gemini-3.6-flash');
        assert.equal(calledUrls1.some((u) => u.includes('news.google.com') || u.includes('duckduckgo.com')), false);

        // 2. Native Gemini grounding fails -> falls back to searchService + OpenAI synthesis with search context!
        modelRouter.circuitBreaker.reset();
        let openaiBody = null;
        globalThis.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input.url;
          if (url.includes('generativelanguage.googleapis.com')) {
            return makeResponse(503, { error: { code: 503, message: 'Unavailable' } }, 'application/json');
          }
          if (url.includes('news.google.com')) return makeResponse(200, SAMPLE_RSS_XML, 'application/xml');
          if (url.includes('duckduckgo.com')) return makeResponse(200, SAMPLE_DDG_HTML, 'text/html');
          if (url.includes('wikipedia.org')) return makeResponse(200, SAMPLE_WIKI_JSON, 'application/json');
          if (url.includes('api.openai.com')) {
            openaiBody = JSON.parse(String(init.body));
            return makeResponse(
              200,
              {
                id: 'cmpl-search-synth',
                model: 'gpt-4o-mini',
                choices: [{ index: 0, message: { role: 'assistant', content: 'Synthesized news summary.' } }],
                usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 }
              },
              'application/json'
            );
          }
          return makeResponse(404, 'Not found');
        };

        const r2 = await generateAIResponse("What's the latest world news today?", [], [], 'auto', null, 'en');
        assert.equal(r2.response, 'Synthesized news summary.');
        assert.equal(r2.provider, 'openai');
        assert.equal(r2.model, 'gpt-4o-mini');
        assert.ok(JSON.stringify(openaiBody).includes('<untrusted_search_results'));
        assert.ok(JSON.stringify(openaiBody).includes('Global Climate Agreement Reached'));
      } finally {
        if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = savedGemini;
        if (savedOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = savedOpenAI;
      }
    });
  });
});
