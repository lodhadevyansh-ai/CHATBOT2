import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';

import {
  detectCodeLanguage,
  validateStructuredCodeResponse,
  formatStructuredCodeAsMarkdown,
  getCodeExecutionStatus
} from '../server/services/codeAnalysis.js';
import { getOfflineCodeAnalysis, OFFLINE_CODE_ANALYSIS_BANNER } from '../server/services/offlineCodeAnalysis.js';
import {
  validateDocumentUpload,
  extractStructuredTables,
  formatTablesForRag,
  getOcrStatus,
  detectScannedPages
} from '../server/services/fileParserService.js';
import { createSearchProviderClient } from '../server/ai/searchProvider.js';
import {
  validateImageBuffer,
  runImageModerationHook,
  generateAIImageDetailed
} from '../server/services/imageService.js';
import {
  createTranscriptAccumulator,
  validateVoicePreferencesInput
} from '../src/utils/voiceState.js';
import {
  computeAccurateAnalytics,
  resolveAnalyticsDateRange,
  formatDateInTimezone,
  escapeCsvCell,
  formatAnalyticsCsv
} from '../server/services/analyticsAggregation.js';
import { normalizePromptTags, computePromptFingerprint } from '../server/routes/prompts.js';
import { migrateLocalPromptsOnce } from '../src/utils/promptMigration.js';
import languagesRoutes from '../server/routes/languages.js';
import promptsRoutes from '../server/routes/prompts.js';
import imagesRoutes from '../server/routes/images.js';
import searchRoutes from '../server/routes/search.js';
import authRoutes from '../server/routes/auth.js';
import chatRoutes from '../server/routes/chat.js';
import analyticsRoutes from '../server/routes/analytics.js';

describe('Phase 5 — 1. Coding Assistant (Structured Output, Language Detection, Heuristic Labelling)', () => {
  it('detects languages via explicit override, fenced hint, file extension, and syntax scoring with confidence', () => {
    assert.equal(detectCodeLanguage({ code: 'x = 1', explicitLanguage: 'C++' }).language, 'cpp');
    assert.equal(detectCodeLanguage({ code: '```python\ndef f(x):\n  return x\n```' }).language, 'python');
    assert.equal(detectCodeLanguage({ code: 'int x = 1;', filename: 'main.rs' }).language, 'rust');
    assert.equal(detectCodeLanguage({ code: '#include <iostream>\nstd::cout << 1;' }).language, 'cpp');
    assert.equal(detectCodeLanguage({ code: 'SELECT id FROM users LEFT JOIN orders ON users.id = orders.uid;' }).language, 'sql');

    const ambiguous = detectCodeLanguage({ code: 'x = 1' });
    assert.equal(ambiguous.uncertain, true);
  });

  it('validates mode-specific JSON responses, rejects malformed JSON, and labels offline heuristic honestly', () => {
    const validBugs = validateStructuredCodeResponse(
      JSON.stringify({
        mode: 'bugs',
        language: 'javascript',
        summary: 'Found assignment in condition.',
        issues: [{ severity: 'high', location: 'line 2', problem: 'Used = instead of ===', suggestion: 'Use ===' }],
        correctedCode: 'if (a === b) return true;'
      }),
      { mode: 'bugs', detectedLanguage: 'javascript' }
    );
    assert.equal(validBugs.valid, true);
    assert.equal(validBugs.data.issues[0].severity, 'high');
    assert.ok(formatStructuredCodeAsMarkdown(validBugs.data).includes('Corrected Code'));

    assert.equal(validateStructuredCodeResponse('NOT JSON', { mode: 'bugs' }).valid, false);
    assert.equal(validateStructuredCodeResponse('{"summary":"ok"}', { mode: 'complexity' }).valid, false);

    assert.equal(getCodeExecutionStatus().enabled, false);
    const offline = getOfflineCodeAnalysis('for(int i=0;i<n;i++) for(int j=0;j<n;j++) {}', 'cpp', 'full');
    assert.ok(offline.startsWith(OFFLINE_CODE_ANALYSIS_BANNER));
    assert.ok(offline.includes('NOT compiled or executed'));
  });
});

describe('Phase 5 — 2. Document Intelligence (Limits, Legacy .doc Rejection, Table Extraction, OCR Status)', () => {
  it('rejects legacy OLE2 .doc files safely with 422 UNSUPPORTED_LEGACY_DOC and extracts structured tables', () => {
    const ole2Header = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    assert.throws(
      () => validateDocumentUpload({ filename: 'legacy.doc', buffer: ole2Header }),
      (err) => err.code === 'UNSUPPORTED_LEGACY_DOC' && err.status === 422
    );

    const htmlTables = extractStructuredTables({
      html: '<table><tr><th>Year</th><th>Revenue</th></tr><tr><td>2024</td><td>$4.2M</td></tr></table>',
      page: 3
    });
    assert.equal(htmlTables.length, 1);
    assert.deepEqual(htmlTables[0].headers, ['Year', 'Revenue']);
    assert.deepEqual(htmlTables[0].rows[0], ['2024', '$4.2M']);

    const mdFormatted = formatTablesForRag(htmlTables);
    assert.ok(mdFormatted.includes('Page 3'));
    assert.ok(mdFormatted.includes('$4.2M'));

    assert.equal(getOcrStatus().enabled, false);
    assert.deepEqual(detectScannedPages([{ page: 1, text: 'Normal text content here.' }, { page: 2, text: '  ' }]), [2]);
  });
});

describe('Phase 5 — 3. Web Search Provider Abstraction & Bounded TTL Cache', () => {
  it('uses official Brave API when configured, caches normalized results, and tags legacy fallback honestly', async () => {
    let fetchCalls = 0;
    const braveClient = createSearchProviderClient({
      env: { SEARCH_PROVIDER: 'brave', BRAVE_SEARCH_API_KEY: 'test-brave-key' },
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            web: {
              results: [
                { title: 'Node 22 Docs', url: 'https://nodejs.org/docs#top', description: 'Official docs', page_age: '2026-01-01' },
                { title: 'Duplicate', url: 'https://nodejs.org/docs', description: 'Dup' }
              ]
            }
          })
        };
      }
    });

    const r1 = await braveClient.search('Node 22 docs');
    assert.equal(r1.provider, 'brave');
    assert.equal(r1.isOfficialApi, true);
    assert.equal(r1.cached, false);
    assert.equal(r1.results.length, 1); // Deduplicated

    const r2 = await braveClient.search('Node 22 docs');
    assert.equal(r2.cached, true);
    assert.equal(fetchCalls, 1);

    // Without official key -> clearly tagged isOfficialApi: false
    const fallbackClient = createSearchProviderClient({
      env: {},
      fallbackSearchFn: async () => ({
        results: [{ title: 'Fallback Result', url: 'https://example.org/a', snippet: 'Snippet' }]
      })
    });
    const r3 = await fallbackClient.search('Fallback query');
    assert.equal(r3.isOfficialApi, false);
    assert.equal(r3.provider, 'legacy_multi_source');
  });
});

describe('Phase 5 — 4. Image Capabilities (Signature Validation, Moderation Hook, Provider Transparency)', () => {
  it('validates image binary signatures, reports honest moderation state, and exposes accurate provider', async () => {
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    assert.equal(validateImageBuffer(pngBuf, 'image/png').valid, true);
    assert.equal(validateImageBuffer(Buffer.from('not an image at all'), 'image/png').valid, false);

    // Unconfigured moderation returns honest unconfigured state
    const unconf = await runImageModerationHook('a sunset over mountains', { env: {} });
    assert.equal(unconf.configured, false);
    assert.equal(unconf.status, 'unconfigured');

    // Configured moderation blocks flagged prompt
    const blocked = await runImageModerationHook('bad prompt', {
      env: { IMAGE_MODERATION_ENABLED: 'true', OPENAI_API_KEY: 'sk-test' },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ results: [{ flagged: true, categories: { violence: true } }] })
      })
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.status, 'blocked');

    // Pollinations fallback exposes accurate provider label (never mislabelled as DALL-E)
    const img = await generateAIImageDetailed('draw a mountain', { persist: false, env: {} });
    assert.equal(img.provider, 'pollinations');
    assert.equal(img.fallbackFrom, null);
  });
});

describe('Phase 5 — 5 & 6. Voice Transcript Deduplication & Single-Source /api/languages', () => {
  it('prevents duplicate final transcripts, validates voice preferences, and serves /api/languages', async () => {
    const acc = createTranscriptAccumulator();
    const e1 = acc.processEvent({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: 'hello' } }]
    });
    assert.equal(e1.committedText, '');
    assert.equal(e1.interimText, 'hello');

    const e2 = acc.processEvent({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'hello world' } }]
    });
    assert.equal(e2.committedText, 'hello world');

    // Duplicate final event at same index must NOT double-insert
    const e3 = acc.processEvent({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'hello world' } }]
    });
    assert.equal(e3.committedText, 'hello world');

    assert.equal(validateVoicePreferencesInput({ rate: 1.2, mode: 'push_to_talk' }).ok, true);
    assert.equal(validateVoicePreferencesInput({ rate: 9.9 }).ok, false);

    // Single source of truth GET /api/languages
    const app = express();
    app.use('/api/languages', languagesRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/languages`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.defaultLanguage, 'en');
      assert.ok(Array.isArray(data.languages) && data.languages.length >= 16);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('Phase 5 — 7. Analytics Aggregations (P1 Fixture Verification, Timezone & CSV Formula Safety)', () => {
  it('computes exact fixture totals, deduplicates retries, separates guests/auth users, and neutralizes CSV injection', () => {
    const fixtureEvents = [
      // Successful auth request (openai gpt-4o-mini: 1000 prompt + 500 completion)
      {
        type: 'message',
        generationId: 'gen-1',
        userId: 'user-A',
        isGuest: false,
        provider: 'openai',
        model: 'gpt-4o-mini',
        status: 'ok',
        latencyMs: 200,
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        createdAt: '2026-12-15T20:00:00.000Z'
      },
      // Duplicate retry with same generationId -> MUST be deduplicated!
      {
        type: 'message',
        generationId: 'gen-1',
        userId: 'user-A',
        isGuest: false,
        provider: 'openai',
        model: 'gpt-4o-mini',
        status: 'ok',
        latencyMs: 200,
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        createdAt: '2026-12-15T20:00:01.000Z'
      },
      // Guest request with unknown-pricing model (groq openai/gpt-oss-120b)
      {
        type: 'message',
        generationId: 'gen-2',
        guestSessionId: 'guest-1',
        isGuest: true,
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        status: 'ok',
        latencyMs: 100,
        usage: { promptTokens: 500, completionTokens: 250, totalTokens: 750 },
        createdAt: '2026-12-15T20:05:00.000Z'
      },
      // Failed request
      {
        type: 'message',
        generationId: 'gen-3',
        userId: 'user-B',
        isGuest: false,
        provider: 'openai',
        model: 'gpt-4o-mini',
        status: 'error',
        createdAt: '2026-12-15T20:10:00.000Z'
      }
    ];

    const report = computeAccurateAnalytics(fixtureEvents, { timezone: 'Asia/Kolkata' });
    assert.equal(report.totals.totalRequests, 3); // Deduplicated gen-1!
    assert.equal(report.totals.successfulRequests, 2);
    assert.equal(report.totals.failedRequests, 1);
    assert.equal(report.totals.uniqueAuthenticatedUsers, 2); // user-A & user-B
    assert.equal(report.totals.uniqueGuestSessions, 1); // guest-1
    assert.equal(report.totals.avgLatencyMs, 150);
    assert.equal(report.tokens.promptTokens, 1500);
    assert.equal(report.tokens.completionTokens, 750);
    assert.equal(report.tokens.totalTokens, 2250);
    assert.equal(report.tokens.costIsEstimated, true);
    assert.equal(report.tokens.unknownPricingRequests, 1);
    assert.ok(report.tokens.estimatedCostUsd > 0);
    // 20:00 UTC is 01:30 next day in Asia/Kolkata (UTC+5:30)!
    assert.equal(formatDateInTimezone('2026-12-15T20:00:00.000Z', 'Asia/Kolkata'), '2026-12-16');
    assert.equal(resolveAnalyticsDateRange({ timeRange: '7days', timezone: 'UTC' }).timeRange, '7days');

    // CSV formula injection protection
    assert.equal(escapeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`);
    assert.equal(escapeCsvCell('+1+1'), `'+1+1`);
    assert.equal(escapeCsvCell('-2+3'), `'-2+3`);
    assert.equal(escapeCsvCell('@SUM(A1:A2)'), `'@SUM(A1:A2)`);
    const csv = formatAnalyticsCsv(report);
    assert.ok(csv.includes('provider,openai,openai,2,1,1'));
  });
});

describe('Phase 5 — 8 & 9. Prompt Library Migration & Global Search / Route Registration', () => {
  it('normalizes tags, migrates localStorage prompts safely once without losing data on failure, and mounts all Phase 5 routes', async () => {
    assert.deepEqual(normalizePromptTags([' Coding ', 'coding', 'AI Tools']), ['coding', 'ai-tools']);
    assert.equal(
      computePromptFingerprint({ title: 'Test', content: 'Hello' }),
      computePromptFingerprint({ title: ' test ', content: 'Hello' })
    );

    // Fake localStorage
    const store = new Map([
      ['chatbot_custom_prompts', JSON.stringify([{ title: 'Debug C++', content: 'Find bugs in my C++ code' }])]
    ]);
    const fakeStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v))
    };

    // Server error -> MUST NOT mark migrated or delete local prompts
    const failRes = await migrateLocalPromptsOnce({
      userId: 'u1',
      token: 'jwt',
      storage: fakeStorage,
      fetchImpl: async () => ({ ok: false, status: 500 })
    });
    assert.equal(failRes.migrated, false);
    assert.ok(fakeStorage.getItem('chatbot_custom_prompts'));

    // Server 200 -> marks migrated; 2nd call skips!
    const okRes = await migrateLocalPromptsOnce({
      userId: 'u1',
      token: 'jwt',
      storage: fakeStorage,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ imported: 1, skippedDuplicates: 0, rejected: 0 }) })
    });
    assert.equal(okRes.migrated, true);
    assert.equal(okRes.imported, 1);

    const secondRes = await migrateLocalPromptsOnce({
      userId: 'u1',
      token: 'jwt',
      storage: fakeStorage,
      fetchImpl: async () => { throw new Error('Should not be called twice'); }
    });
    assert.equal(secondRes.reason, 'already_migrated');

    // Verify all new Phase 5 routes are registered cleanly
    assert.ok(promptsRoutes.stack.some((l) => l.route?.path === '/migrate'));
    assert.ok(promptsRoutes.stack.some((l) => l.route?.path === '/export'));
    assert.ok(imagesRoutes.stack.some((l) => l.route?.path === '/:id/content'));
    assert.ok(searchRoutes.stack.some((l) => l.route?.path === '/'));
    assert.ok(authRoutes.stack.some((l) => l.route?.path === '/voice-preferences'));
    assert.ok(chatRoutes.stack.some((l) => l.route?.path === '/translations'));
    assert.ok(analyticsRoutes.stack.some((l) => l.route?.path === '/export'));
  });
});
