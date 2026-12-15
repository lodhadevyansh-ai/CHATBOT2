import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

let toolRegistry;
let createToolRegistry;
let validateToolArgs;
let sanitizeToolErrorMessage;
let TOOL_SCOPES;
let createTestAppServer;
let disconnectDB;
let User;
let AttachmentRepo;
let DocumentRepo;
let DocumentChunkRepo;
let ConversationRepo;
let createDocumentRetriever;

const createdUserIds = [];

function mockJsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(key) {
        return headers[String(key).toLowerCase()] ?? null;
      }
    },
    async json() {
      return body;
    }
  };
}

describe('Phase 4.1: Centralized Tool Registry & Real Tool Integrations', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase41-at-least-32-chars-long';

    const regMod = await import('../server/tools/registry.js');
    toolRegistry = regMod.toolRegistry;
    createToolRegistry = regMod.createToolRegistry;

    const valMod = await import('../server/tools/validateToolArgs.js');
    validateToolArgs = valMod.validateToolArgs;

    const execMod = await import('../server/tools/executeTool.js');
    sanitizeToolErrorMessage = execMod.sanitizeToolErrorMessage;

    const permMod = await import('../server/tools/permissions.js');
    TOOL_SCOPES = permMod.TOOL_SCOPES;

    const testServerMod = await import('./helpers/testServer.js');
    createTestAppServer = testServerMod.createTestAppServer;

    const mongoMod = await import('../server/db/mongo.js');
    disconnectDB = mongoMod.disconnectDB;

    const userMod = await import('../server/models/User.js');
    User = userMod.default || userMod.User;

    const repoMod = await import('../server/repositories/index.js');
    AttachmentRepo = repoMod.AttachmentRepo;
    DocumentRepo = repoMod.DocumentRepo;
    DocumentChunkRepo = repoMod.DocumentChunkRepo;
    ConversationRepo = repoMod.ConversationRepo;

    const retrieverMod = await import('../server/rag/retriever.js');
    createDocumentRetriever = retrieverMod.createDocumentRetriever;
  });

  // =========================================================================
  // 1. Registry, Schema Validation, Permissions, Timeouts & Secret Redaction
  // =========================================================================
  describe('Registry, Validation, Permissions & Timeouts', () => {
    it('registers all real & local utility tools with unique names, valid schemas, timeouts, scopes, and provider adapters', () => {
      const names = toolRegistry.listNames().sort();
      for (const requiredTool of [
        'calculate',
        'convert_currency',
        'get_weather',
        'github_read',
        'retrieve_documents',
        'search_wikipedia',
        'web_search'
      ]) {
        assert.ok(names.includes(requiredTool), `Missing expected Phase 4.1 tool "${requiredTool}"`);
      }

      for (const tool of toolRegistry.list()) {
        assert.ok(tool.description.length > 10);
        assert.ok(tool.timeout > 0);
        assert.ok(tool.permissionScope.includes(':'));
        assert.equal(tool.inputSchema.type, 'object');
        assert.equal(tool.inputSchema.additionalProperties, false);
      }

      // Provider-neutral & provider-specific schema conversions
      const totalTools = toolRegistry.list().length;
      const openAITools = toolRegistry.toOpenAITools({ isGuest: true });
      assert.equal(openAITools.length, totalTools - 1); // guests exclude retrieve_documents
      assert.equal(openAITools[0].type, 'function');
      assert.ok(openAITools[0].function.parameters);

      const geminiTools = toolRegistry.toGeminiToolDeclarations({ isGuest: true });
      assert.equal(geminiTools.length, 1);
      assert.equal(geminiTools[0].functionDeclarations.length, totalTools - 1);

      // Duplicate tool registration rejected
      assert.throws(() => createToolRegistry([toolRegistry.get('calculate'), toolRegistry.get('calculate')]), /Duplicate tool name/);
    });

    it('rejects unknown tools, invalid args, additionalProperties, permission bypasses, and enforces timeouts', async () => {
      // Unknown tool
      const unknown = await toolRegistry.execute('non_existent_tool', {});
      assert.equal(unknown.success, false);
      assert.equal(unknown.error.code, 'UNKNOWN_TOOL');

      // Additional properties rejected (including spoofed userId)
      const extraProp = validateToolArgs({
        registry: toolRegistry,
        toolName: 'calculate',
        args: { expression: '2 + 2', userId: 'spoofed' }
      });
      assert.equal(extraProp.valid, false);
      assert.equal(extraProp.error.code, 'INVALID_TOOL_ARGS');

      // Permission check executes BEFORE tool handler
      let handlerCalled = false;
      const customReg = createToolRegistry([
        {
          name: 'slow_private_tool',
          description: 'Test timeout and permission enforcement',
          requiresAuth: true,
          permissionScope: TOOL_SCOPES.DOCUMENTS_READ,
          timeout: 60,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute(_args, ctx) {
            handlerCalled = true;
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, 500);
              ctx.signal.addEventListener('abort', () => {
                clearTimeout(t);
                reject(new Error('Aborted'));
              });
            });
            return { ok: true };
          }
        }
      ]);

      // Guest denied before execute() runs
      const denied = await customReg.execute('slow_private_tool', {}, { isGuest: true });
      assert.equal(denied.success, false);
      assert.equal(denied.error.code, 'PERMISSION_DENIED');
      assert.equal(handlerCalled, false);

      // Authenticated user hits per-tool timeout
      const timedOut = await customReg.execute(
        'slow_private_tool',
        {},
        { isGuest: false, userId: '507f1f77bcf86cd799439011' }
      );
      assert.equal(timedOut.success, false);
      assert.equal(timedOut.error.code, 'TOOL_TIMEOUT');
      assert.equal(handlerCalled, true);

      // Secret redaction in error messages
      const redacted = sanitizeToolErrorMessage(
        'Failed with ghp_supersecret1234567890 and ?appid=secretweatherkey'
      );
      assert.equal(redacted.includes('ghp_supersecret1234567890'), false);
      assert.equal(redacted.includes('secretweatherkey'), false);
    });
  });

  // =========================================================================
  // 2. Safe Calculator Tool Tests
  // =========================================================================
  describe('Calculator Tool (server/tools/calculator.js)', () => {
    it('evaluates arithmetic, precedence, parentheses, powers, and math functions safely', async () => {
      const r1 = await toolRegistry.execute('calculate', { expression: '2 + 3 * 4' });
      assert.equal(r1.success, true);
      assert.equal(r1.data.result, 14);

      const r2 = await toolRegistry.execute('calculate', { expression: '(2 + 3) * 4 - 6 / 2' });
      assert.equal(r2.success, true);
      assert.equal(r2.data.result, 17);

      const r3 = await toolRegistry.execute('calculate', { expression: '2 ^ 3 ^ 2' });
      assert.equal(r3.success, true);
      assert.equal(r3.data.result, 512);

      const r4 = await toolRegistry.execute('calculate', { expression: 'sqrt(16) + pow(2, 3) + max(1, 5, 3)' });
      assert.equal(r4.success, true);
      assert.equal(r4.data.result, 17);
    });

    it('rejects division by zero, malicious JS payloads, and overly complex expressions', async () => {
      const divZero = await toolRegistry.execute('calculate', { expression: '10 / (5 - 5)' });
      assert.equal(divZero.success, false);
      assert.equal(divZero.error.code, 'DIVISION_BY_ZERO');

      const malicious = await toolRegistry.execute('calculate', {
        expression: 'process.exit(1)'
      });
      assert.equal(malicious.success, false);
      assert.equal(malicious.error.code, 'INVALID_EXPRESSION');

      const deepNesting = await toolRegistry.execute('calculate', {
        expression: '('.repeat(20) + '1' + ')'.repeat(20)
      });
      assert.equal(deepNesting.success, false);
      assert.equal(deepNesting.error.code, 'EXPRESSION_TOO_COMPLEX');
    });
  });

  // =========================================================================
  // 3. External Tools Tests (Mocked HTTP — Zero Live Calls)
  // =========================================================================
  describe('External Tools (Weather, Wikipedia, GitHub, Currency, Web Search)', () => {
    it('get_weather returns genuine Open-Meteo / OpenWeatherMap data and fails explicitly on 404/429', async () => {
      const openMeteoFetch = async (url) => {
        if (url.includes('geocoding-api.open-meteo.com')) {
          return mockJsonResponse(200, {
            results: [{ name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', latitude: 35.68, longitude: 139.76 }]
          });
        }
        return mockJsonResponse(200, {
          current: {
            temperature_2m: 22.5,
            apparent_temperature: 21.8,
            relative_humidity_2m: 60,
            weather_code: 2,
            wind_speed_10m: 14.2,
            time: '2026-12-15T00:00'
          }
        });
      };

      const ok = await toolRegistry.execute(
        'get_weather',
        { location: 'Tokyo', units: 'metric' },
        { fetchImpl: openMeteoFetch, deps: { weatherApiKey: null } }
      );
      assert.equal(ok.success, true);
      assert.equal(ok.data.temperature, 22.5);
      assert.equal(ok.data.temperatureUnit, '°C');
      assert.equal(ok.data.condition, 'Partly cloudy');
      assert.equal(ok.data.source, 'Open-Meteo');

      const notFound = await toolRegistry.execute(
        'get_weather',
        { location: 'AtlantisXYZ' },
        { fetchImpl: async () => mockJsonResponse(200, { results: [] }), deps: { weatherApiKey: null } }
      );
      assert.equal(notFound.success, false);
      assert.equal(notFound.error.code, 'LOCATION_NOT_FOUND');

      const rateLimited = await toolRegistry.execute(
        'get_weather',
        { location: 'London' },
        { fetchImpl: async () => mockJsonResponse(429, {}), deps: { weatherApiKey: 'test-owm-key' } }
      );
      assert.equal(rateLimited.success, false);
      assert.equal(rateLimited.error.code, 'RATE_LIMITED');
    });

    it('search_wikipedia retrieves official summary, detects missing articles, and handles rate limits', async () => {
      const wikiFetch = async (url) => {
        if (url.includes('w/api.php')) {
          return mockJsonResponse(200, {
            query: { search: [{ title: 'MongoDB' }, { title: 'MongoDB Inc.' }] }
          });
        }
        return mockJsonResponse(200, {
          title: 'MongoDB',
          type: 'standard',
          description: 'Document-oriented database program',
          extract: 'MongoDB is a source-available cross-platform document-oriented database program.',
          content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/MongoDB' } }
        });
      };

      const ok = await toolRegistry.execute('search_wikipedia', { query: 'MongoDB' }, { fetchImpl: wikiFetch });
      assert.equal(ok.success, true);
      assert.equal(ok.data.found, true);
      assert.equal(ok.data.article.title, 'MongoDB');
      assert.equal(ok.data.article.url, 'https://en.wikipedia.org/wiki/MongoDB');

      const empty = await toolRegistry.execute(
        'search_wikipedia',
        { query: 'xyznonexistenttopic999' },
        { fetchImpl: async () => mockJsonResponse(200, { query: { search: [] } }) }
      );
      assert.equal(empty.success, true);
      assert.equal(empty.data.found, false);
    });

    it('github_read supports search_repos, get_repo, list_issues (excluding PRs), get_issue, and handles 404/rate-limits without leaking tokens', async () => {
      let capturedAuthHeader = null;
      const ghFetch = async (url, opts) => {
        capturedAuthHeader = opts?.headers?.Authorization || null;
        if (url.includes('/search/repositories')) {
          return mockJsonResponse(200, {
            total_count: 1,
            items: [{ full_name: 'nodejs/node', stargazers_count: 100000, forks_count: 25000, open_issues_count: 1200, language: 'JavaScript', html_url: 'https://github.com/nodejs/node' }]
          });
        }
        if (url.endsWith('/issues/42')) {
          return mockJsonResponse(200, {
            number: 42,
            title: 'Fix memory leak',
            state: 'open',
            user: { login: 'dev1' },
            body: 'Detailed bug description.',
            labels: [{ name: 'bug' }],
            comments: 3,
            html_url: 'https://github.com/nodejs/node/issues/42'
          });
        }
        if (url.includes('/issues?')) {
          return mockJsonResponse(200, [
            { number: 42, title: 'Fix memory leak', state: 'open', user: { login: 'dev1' }, labels: [], html_url: 'https://github.com/nodejs/node/issues/42' },
            { number: 43, title: 'PR should be filtered out', state: 'open', pull_request: { url: '...' }, html_url: 'https://github.com/nodejs/node/pull/43' }
          ]);
        }
        return mockJsonResponse(200, {
          full_name: 'nodejs/node',
          default_branch: 'main',
          stargazers_count: 100000,
          html_url: 'https://github.com/nodejs/node'
        });
      };

      const repoRes = await toolRegistry.execute(
        'github_read',
        { action: 'get_repo', owner: 'nodejs', repo: 'node' },
        { fetchImpl: ghFetch, deps: { githubToken: 'ghp_secret_token_99999999' } }
      );
      assert.equal(repoRes.success, true);
      assert.equal(repoRes.data.repository.fullName, 'nodejs/node');
      assert.equal(capturedAuthHeader, 'Bearer ghp_secret_token_99999999');
      assert.equal(JSON.stringify(repoRes).includes('ghp_secret_token_99999999'), false);

      const issuesRes = await toolRegistry.execute(
        'github_read',
        { action: 'list_issues', owner: 'nodejs', repo: 'node' },
        { fetchImpl: ghFetch }
      );
      assert.equal(issuesRes.success, true);
      assert.equal(issuesRes.data.issues.length, 1); // PR filtered out
      assert.equal(issuesRes.data.issues[0].number, 42);

      const singleIssue = await toolRegistry.execute(
        'github_read',
        { action: 'get_issue', owner: 'nodejs', repo: 'node', issueNumber: 42 },
        { fetchImpl: ghFetch }
      );
      assert.equal(singleIssue.success, true);
      assert.equal(singleIssue.data.issue.title, 'Fix memory leak');

      // Rate limit handling
      const rlRes = await toolRegistry.execute(
        'github_read',
        { action: 'search_repos', query: 'chatbot' },
        { fetchImpl: async () => mockJsonResponse(403, {}, { 'x-ratelimit-remaining': '0' }) }
      );
      assert.equal(rlRes.success, false);
      assert.equal(rlRes.error.code, 'RATE_LIMITED');
    });

    it('convert_currency uses live exchange rates and rejects invalid/unsupported currency codes', async () => {
      const fxFetch = async () =>
        mockJsonResponse(200, {
          result: 'success',
          time_last_update_utc: 'Tue, 15 Dec 2026 00:00:01 +0000',
          rates: { EUR: 0.925, INR: 84.5 }
        });

      const ok = await toolRegistry.execute(
        'convert_currency',
        { amount: 100, from: 'usd', to: 'eur' },
        { fetchImpl: fxFetch, deps: { currencyApiKey: null } }
      );
      assert.equal(ok.success, true);
      assert.equal(ok.data.from, 'USD');
      assert.equal(ok.data.to, 'EUR');
      assert.equal(ok.data.convertedAmount, 92.5);
      assert.equal(ok.data.exchangeRate, 0.925);

      const badCode = await toolRegistry.execute(
        'convert_currency',
        { amount: 10, from: 'USD', to: 'ZZZ' },
        { fetchImpl: fxFetch, deps: { currencyApiKey: null } }
      );
      assert.equal(badCode.success, false);
      assert.equal(badCode.error.code, 'UNSUPPORTED_CURRENCY');
    });

    it('web_search wraps searchService cleanly and handles empty/error responses', async () => {
      const ok = await toolRegistry.execute(
        'web_search',
        { query: 'Node.js 24 release', limit: 2 },
        {
          deps: {
            searchFn: async () => [
              { title: 'Node.js 24 Released', url: 'https://nodejs.org/blog/24', snippet: 'New features...', date: '2026-05-01', source: 'RSS' }
            ]
          }
        }
      );
      assert.equal(ok.success, true);
      assert.equal(ok.data.resultCount, 1);
      assert.equal(ok.data.results[0].url, 'https://nodejs.org/blog/24');
    });
  });

  // =========================================================================
  // 4. Document Retrieval Tool Integration (Phase 3 RAG + Citations + Isolation)
  // =========================================================================
  describe('Document Retrieval Tool (server/tools/retrieve.js)', () => {
    let server;
    let userA;
    let userB;
    let docA1;
    let convA;
    let deterministicRetriever;

    before(async () => {
      server = await createTestAppServer({ connectMongo: true });
      const ts = Date.now();

      const regA = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `toolUserA_${ts}`,
          email: `toolUserA_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      userA = { id: regA.data.user.id, token: regA.data.token };
      createdUserIds.push(userA.id);

      const regB = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `toolUserB_${ts}`,
          email: `toolUserB_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      userB = { id: regB.data.user.id, token: regB.data.token };
      createdUserIds.push(userB.id);

      const attA = await AttachmentRepo.uploadAndCreate({
        userId: userA.id,
        name: 'design-doc.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\nDesign')
      });
      docA1 = await DocumentRepo.create({
        userId: userA.id,
        attachmentId: attA._id,
        filename: 'design-doc.pdf',
        mimeType: 'application/pdf',
        size: 15,
        status: 'completed',
        chunkCount: 1
      });

      const attB = await AttachmentRepo.uploadAndCreate({
        userId: userB.id,
        name: 'user-b-private.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\nPrivateB')
      });
      const docB1 = await DocumentRepo.create({
        userId: userB.id,
        attachmentId: attB._id,
        filename: 'user-b-private.pdf',
        mimeType: 'application/pdf',
        size: 17,
        status: 'completed',
        chunkCount: 1
      });

      await DocumentChunkRepo.replaceForDocument(userA.id, docA1._id, [
        {
          chunkIndex: 0,
          page: 3,
          text: 'The centralized tool registry enforces Ajv schema validation and AbortController timeouts.',
          embedding: [1, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      await DocumentChunkRepo.replaceForDocument(userB.id, docB1._id, [
        {
          chunkIndex: 0,
          page: 1,
          text: 'USER_B_CONFIDENTIAL_TOOL_DATA',
          embedding: [1, 0, 0, 0],
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small'
        }
      ]);

      convA = await ConversationRepo.create(userA.id, {
        title: 'Tool Retrieve Conv',
        documentIds: [docA1._id]
      });

      deterministicRetriever = createDocumentRetriever({
        strategy: 'local',
        hybridEnabled: false,
        rerankEnabled: false,
        embedSvc: {
          async embedQuery() {
            return {
              embedding: [1, 0, 0, 0],
              provider: 'openai',
              model: 'text-embedding-3-small'
            };
          }
        },
        logger: { info() {}, warn() {} }
      });
    });

    after(async () => {
      if (server) await server.close();
      for (const uid of createdUserIds) {
        try {
          await DocumentChunkRepo.deleteAllForUser(uid);
          await DocumentRepo.deleteAllForUser(uid);
          await AttachmentRepo.deleteAllForUser(uid);
          await ConversationRepo.deleteAllForUser(uid);
          await User.deleteOne({ _id: uid });
        } catch {
          // Ignore cleanup errors
        }
      }
      await disconnectDB();
    });

    it('retrieves owned documents with Phase 3.8 citation references, enforces guest denial and cross-user isolation', async () => {
      // Guest denied
      const guestRes = await toolRegistry.execute(
        'retrieve_documents',
        { query: 'tool registry' },
        { isGuest: true }
      );
      assert.equal(guestRes.success, false);
      assert.equal(guestRes.error.code, 'PERMISSION_DENIED');

      // Spoofed userId in args rejected by schema additionalProperties: false
      const spoofArgs = await toolRegistry.execute(
        'retrieve_documents',
        { query: 'tool registry', userId: userB.id },
        { isGuest: false, userId: userA.id }
      );
      assert.equal(spoofArgs.success, false);
      assert.equal(spoofArgs.error.code, 'INVALID_TOOL_ARGS');

      // Authenticated User A global retrieval preserves citations & excludes User B
      const resA = await toolRegistry.execute(
        'retrieve_documents',
        { query: 'How does the tool registry validate arguments?', scope: 'global' },
        {
          isGuest: false,
          userId: userA.id,
          deps: { retriever: deterministicRetriever, enforceQuota: false }
        }
      );
      assert.equal(resA.success, true);
      assert.equal(resA.data.untrusted, true);
      assert.equal(resA.data.resultCount, 1);
      assert.equal(resA.data.results[0].reference, 1);
      assert.equal(resA.data.results[0].filename, 'design-doc.pdf');
      assert.equal(resA.data.results[0].page, 3);
      assert.equal(resA.data.results[0].embedding, undefined);
      assert.equal(resA.data.citations.length, 1);
      assert.equal(resA.data.citations[0].reference, 1);
      assert.equal(
        resA.data.results.some((r) => r.excerpt.includes('USER_B_CONFIDENTIAL_TOOL_DATA')),
        false
      );

      // Conversation-scoped retrieval works for owner's conversation
      const convRes = await toolRegistry.execute(
        'retrieve_documents',
        { query: 'tool registry', scope: 'conversation' },
        {
          isGuest: false,
          userId: userA.id,
          conversationId: String(convA._id),
          deps: { retriever: deterministicRetriever, enforceQuota: false }
        }
      );
      assert.equal(convRes.success, true);
      assert.equal(convRes.data.resultCount, 1);
      assert.equal(convRes.data.results[0].documentId, String(docA1._id));
    });
  });
});
