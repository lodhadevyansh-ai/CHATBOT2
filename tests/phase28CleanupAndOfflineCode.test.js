import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

/**
 * Phase 2.8 — Dead Offline Engine Removal & Clearly Labelled Offline Code Analysis Tests
 */

describe('Phase 2.8: Dead Offline Engine Removal & Offline Code Analysis Labelling', () => {
  let srv;
  let mongo;
  let userToken;
  let fileParserService;
  let OFFLINE_CODE_ANALYSIS_BANNER;
  let detectLanguage;
  let getOfflineCodeAnalysis;
  let disconnectDB;
  let AnalyticsEvent;
  let User;
  let savedEnv;

  before(async () => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY
    };

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-key-at-least-32-chars-0123456789';
    // Leave provider keys empty so /code-assistant exercises the offline heuristic fallback
    process.env.GEMINI_API_KEY = '';
    process.env.OPENAI_API_KEY = '';
    process.env.GROQ_API_KEY = '';
    process.env.OPENROUTER_API_KEY = '';

    if (!process.env.MONGODB_URI) {
      const { startEphemeralMongo } = await import('./helpers/ephemeralMongo.js');
      mongo = await startEphemeralMongo();
      process.env.MONGODB_URI = mongo.uri;
    }

    const [fpMod, offMod, srvMod, mongoMod, rlMod, aeMod, uMod] = await Promise.all([
      import('../server/services/fileParserService.js'),
      import('../server/services/offlineCodeAnalysis.js'),
      import('./helpers/testServer.js'),
      import('../server/db/mongo.js'),
      import('../server/middleware/rateLimit.js'),
      import('../server/models/AnalyticsEvent.js'),
      import('../server/models/User.js')
    ]);

    fileParserService = fpMod;
    OFFLINE_CODE_ANALYSIS_BANNER = offMod.OFFLINE_CODE_ANALYSIS_BANNER;
    detectLanguage = offMod.detectLanguage;
    getOfflineCodeAnalysis = offMod.getOfflineCodeAnalysis;
    disconnectDB = mongoMod.disconnectDB;
    AnalyticsEvent = aeMod.default;
    User = uMod.default;

    rlMod.resetAllRateLimiters();
    srv = await srvMod.createTestAppServer();

    const signup = await srv.request('POST', '/api/auth/signup', {
      body: { username: 'p28_user', email: 'p28@example.com', password: 'Password123!' }
    });
    assert.equal(signup.status, 201);
    userToken = signup.data.token;
  });

  after(async () => {
    try {
      await AnalyticsEvent.deleteMany({});
      await User.deleteMany({ email: 'p28@example.com' });
    } catch {
      // ignore
    }
    await srv.close();
    await disconnectDB();
    if (mongo) await mongo.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('removes dead offline document engine and ensures no server module references deleted offline chat engines', () => {
    assert.equal(fileParserService.getSmartOfflineDocumentResponse, undefined);
    assert.equal(typeof fileParserService.parseAttachment, 'function');

    const aiServiceSrc = fs.readFileSync(path.resolve('server/services/aiService.js'), 'utf-8');
    assert.equal(aiServiceSrc.includes('getSmartOfflineResponse'), false);
    assert.equal(aiServiceSrc.includes('getSmartOfflineDocumentResponse'), false);
  });

  it('preserves parseAttachment text parsing cleanly after dead code removal', async () => {
    const parsed = await fileParserService.parseAttachment({
      name: 'notes.txt',
      mimeType: 'text/plain',
      data: `data:text/plain;base64,${Buffer.from('Hello Phase 2.8').toString('base64')}`
    });
    assert.equal(parsed.isImage, false);
    assert.equal(parsed.text, 'Hello Phase 2.8');
  });

  it('clearly labels offline code analysis across all modes and never fabricates AI provider attribution', () => {
    const sample =
      'def find_max(nums):\n  max_val = 0\n  for x in nums:\n    if x > max_val:\n      max_val = x\n  return max_val';
    assert.equal(detectLanguage(sample, 'auto'), 'python');

    for (const mode of ['full', 'explain', 'bugs', 'optimize', 'complexity']) {
      const output = getOfflineCodeAnalysis(sample, 'auto', mode);
      assert.ok(output.startsWith(OFFLINE_CODE_ANALYSIS_BANNER), `Mode "${mode}" must start with offline banner`);
      assert.match(output, /Offline Code Analysis \(Local Heuristic — Not AI-Generated\)/);
    }
  });

  it('POST /api/chat/code-assistant labels offline fallback honestly and does not record it as an external AI generation', async () => {
    await AnalyticsEvent.deleteMany({});

    const res = await srv.request('POST', '/api/chat/code-assistant', {
      token: userToken,
      body: {
        code: 'function sum(a, b) { return a + b; }',
        language: 'javascript',
        mode: 'explain',
        model: 'auto'
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.isOffline, true);
    assert.equal(res.data.analysisSource, 'offline-heuristic');
    assert.equal(res.data.provider, null);
    assert.equal(res.data.model, null);
    assert.equal(res.data.usage, null);
    assert.match(res.data.analysis, /Offline Code Analysis \(Local Heuristic — Not AI-Generated\)/);

    // Must NOT have created a message/AI generation analytics event
    const msgEvents = await AnalyticsEvent.countDocuments({ type: 'message' });
    assert.equal(msgEvents, 0, 'Offline code analysis must not be recorded as an external AI generation');

    // Feature event records offline_code_analysis with null provider/model
    const featEvent = await AnalyticsEvent.findOne({ type: 'feature', feature: 'offline_code_analysis' }).lean();
    assert.ok(featEvent);
    assert.equal(featEvent.provider, null);
    assert.equal(featEvent.model, null);
    assert.ok(featEvent.userId instanceof mongoose.Types.ObjectId);
  });
});
