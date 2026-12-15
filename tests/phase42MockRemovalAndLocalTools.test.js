import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

let toolRegistry;
let executeToolIfMatched;
let CAPABILITIES_HELP_TEXT;

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('Phase 4.2: Mock Tool Removal & Genuine Local Utility Registry Integration', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'test-jwt-secret-phase42-at-least-32-chars-long';

    const regMod = await import('../server/tools/registry.js');
    toolRegistry = regMod.toolRegistry;

    const svcMod = await import('../server/services/toolsService.js');
    executeToolIfMatched = svcMod.executeToolIfMatched;
    CAPABILITIES_HELP_TEXT = svcMod.CAPABILITIES_HELP_TEXT;
  });

  // =========================================================================
  // 1. Registry Inventory & Mock Exclusion Tests
  // =========================================================================
  describe('Registry Consistency & Mock Exclusion', () => {
    it('registers all 6 genuine local utility tools with valid schemas and excludes all 7 mock tools', () => {
      const expectedLocalTools = [
        'generate_uuid',
        'generate_hash',
        'base64_transform',
        'format_json',
        'convert_units',
        'calculate_bmi'
      ];
      for (const name of expectedLocalTools) {
        const tool = toolRegistry.get(name);
        assert.ok(tool, `Expected genuine local tool "${name}" to be registered`);
        assert.equal(tool.inputSchema.type, 'object');
        assert.equal(tool.inputSchema.additionalProperties, false);
        assert.ok(tool.timeout > 0);
        assert.equal(tool.permissionScope, 'utility:execute');
      }

      const forbiddenMockNames = [
        'crypto',
        'get_crypto_price',
        'movie',
        'movie_search',
        'book',
        'book_search',
        'stopwatch',
        'regex_tester',
        'url_shortener',
        'image_search'
      ];
      for (const mockName of forbiddenMockNames) {
        assert.equal(toolRegistry.has(mockName), false, `Mock tool "${mockName}" must not be registered`);
      }
    });

    it('rejects attempts to invoke removed mock tools via the registry', async () => {
      for (const mockName of ['crypto', 'movie_search', 'book_search', 'stopwatch', 'regex_tester', 'url_shortener', 'image_search']) {
        const res = await toolRegistry.execute(mockName, {});
        assert.equal(res.success, false);
        assert.equal(res.error.code, 'UNKNOWN_TOOL');
      }
    });
  });

  // =========================================================================
  // 2. Functional Tests for Retained Local Utility Tools
  // =========================================================================
  describe('Genuine Local Utility Tools', () => {
    it('generate_uuid returns valid RFC 4122 v4 UUIDs and enforces count bounds', async () => {
      const single = await toolRegistry.execute('generate_uuid', {});
      assert.equal(single.success, true);
      assert.match(single.data.uuid, UUID_V4_REGEX);
      assert.equal(single.data.uuids.length, 1);

      const multi = await toolRegistry.execute('generate_uuid', { count: 3 });
      assert.equal(multi.success, true);
      assert.equal(multi.data.uuids.length, 3);
      assert.equal(new Set(multi.data.uuids).size, 3);
      for (const id of multi.data.uuids) {
        assert.match(id, UUID_V4_REGEX);
      }

      const badCount = await toolRegistry.execute('generate_uuid', { count: 100 });
      assert.equal(badCount.success, false);
      assert.equal(badCount.error.code, 'INVALID_TOOL_ARGS');
    });

    it('generate_hash computes accurate SHA-256 and MD5 digests and rejects unsupported algorithms', async () => {
      const sha = await toolRegistry.execute('generate_hash', { text: 'hello', algorithm: 'sha256' });
      assert.equal(sha.success, true);
      assert.equal(
        sha.data.digest,
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
      );

      const md5 = await toolRegistry.execute('generate_hash', { text: 'hello', algorithm: 'md5' });
      assert.equal(md5.success, true);
      assert.equal(md5.data.digest, '5d41402abc4b2a76b9719d911017c592');

      const unsupported = await toolRegistry.execute('generate_hash', { text: 'hello', algorithm: 'rot13' });
      assert.equal(unsupported.success, false);
      assert.equal(unsupported.error.code, 'INVALID_TOOL_ARGS');
    });

    it('base64_transform encodes, decodes, and safely rejects malformed Base64 input', async () => {
      const enc = await toolRegistry.execute('base64_transform', { action: 'encode', text: 'Phase 4.2!' });
      assert.equal(enc.success, true);
      assert.equal(enc.data.output, 'UGhhc2UgNC4yIQ==');

      const dec = await toolRegistry.execute('base64_transform', { action: 'decode', text: 'UGhhc2UgNC4yIQ==' });
      assert.equal(dec.success, true);
      assert.equal(dec.data.output, 'Phase 4.2!');

      const invalid = await toolRegistry.execute('base64_transform', { action: 'decode', text: '!!!not_base64!!!' });
      assert.equal(invalid.success, false);
      assert.equal(invalid.error.code, 'INVALID_BASE64');
    });

    it('format_json validates, pretty-prints, minifies, and reports JSON syntax errors', async () => {
      const pretty = await toolRegistry.execute('format_json', { json: '{"b":2,"a":[1,3]}', mode: 'format', indent: 2 });
      assert.equal(pretty.success, true);
      assert.equal(pretty.data.valid, true);
      assert.equal(pretty.data.topLevelType, 'object');
      assert.equal(pretty.data.formatted, '{\n  "b": 2,\n  "a": [\n    1,\n    3\n  ]\n}');

      const minified = await toolRegistry.execute('format_json', { json: '{ "x" : 1 }', mode: 'minify' });
      assert.equal(minified.success, true);
      assert.equal(minified.data.formatted, '{"x":1}');

      const bad = await toolRegistry.execute('format_json', { json: '{broken json' });
      assert.equal(bad.success, false);
      assert.equal(bad.error.code, 'INVALID_JSON');
    });

    it('convert_units accurately converts length, weight, and temperature and rejects incompatible or invalid units', async () => {
      const kmToMi = await toolRegistry.execute('convert_units', { value: 5, fromUnit: 'km', toUnit: 'miles' });
      assert.equal(kmToMi.success, true);
      assert.equal(kmToMi.data.category, 'length');
      assert.ok(Math.abs(kmToMi.data.convertedValue - 3.106855961) < 1e-5);

      const cToF = await toolRegistry.execute('convert_units', { value: 0, fromUnit: 'C', toUnit: 'F' });
      assert.equal(cToF.success, true);
      assert.equal(cToF.data.convertedValue, 32);

      const kgToLb = await toolRegistry.execute('convert_units', { value: 10, fromUnit: 'kg', toUnit: 'lb' });
      assert.equal(kgToLb.success, true);
      assert.ok(Math.abs(kgToLb.data.convertedValue - 22.04622622) < 1e-4);

      const incompatible = await toolRegistry.execute('convert_units', { value: 5, fromUnit: 'km', toUnit: 'kg' });
      assert.equal(incompatible.success, false);
      assert.equal(incompatible.error.code, 'INCOMPATIBLE_UNITS');

      const negKelvin = await toolRegistry.execute('convert_units', { value: -5, fromUnit: 'k', toUnit: 'c' });
      assert.equal(negKelvin.success, false);
      assert.equal(negKelvin.error.code, 'INVALID_INPUT');
    });

    it('calculate_bmi computes BMI with category & disclaimer and rejects invalid inputs', async () => {
      const ok = await toolRegistry.execute('calculate_bmi', { weightKg: 70, heightCm: 175 });
      assert.equal(ok.success, true);
      assert.equal(ok.data.bmi, 22.9);
      assert.equal(ok.data.category, 'Normal weight');
      assert.match(ok.data.disclaimer, /not directly measure body fat|screening metric/i);

      const missingHeight = await toolRegistry.execute('calculate_bmi', { weightKg: 70 });
      assert.equal(missingHeight.success, false);
      assert.equal(missingHeight.error.code, 'INVALID_INPUT');

      const zeroWeight = await toolRegistry.execute('calculate_bmi', { weightKg: 0, heightCm: 175 });
      assert.equal(zeroWeight.success, false);
      assert.equal(zeroWeight.error.code, 'INVALID_TOOL_ARGS');
    });
  });

  // =========================================================================
  // 3. Legacy Router Regression Tests (Removed Mock Tools Must Return null)
  // =========================================================================
  describe('Legacy Router (executeToolIfMatched) Mock Removal Regression', () => {
    it('returns null for all 7 removed mock tool prompts instead of returning fabricated output', async () => {
      const removedMockPrompts = [
        'Tell me something interesting.',
        'What is the current Bitcoin price?',
        'price of ethereum',
        'movie Inception',
        'book 1984',
        'stopwatch',
        'regex test email',
        'shorten https://github.com/nodejs/node',
        'image search mountains'
      ];

      for (const prompt of removedMockPrompts) {
        const res = await executeToolIfMatched(prompt);
        assert.equal(res, null, `Prompt "${prompt}" must return null after mock tool removal, got: ${res}`);
      }
    });

    it('does not advertise removed mock tools in CAPABILITIES_HELP_TEXT', () => {
      for (const label of ['Crypto Tracker', 'Movie Search', 'Book Search', 'Stopwatch', 'Regex Tester', 'URL Shortener', 'Image Search']) {
        assert.equal(
          CAPABILITIES_HELP_TEXT.includes(label),
          false,
          `CAPABILITIES_HELP_TEXT should not advertise removed mock tool "${label}"`
        );
      }
    });
  });
});
