import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { loadConfig, ConfigError, MIN_PRODUCTION_JWT_SECRET_LENGTH } from '../server/config/index.js';

describe('Central Configuration (server/config/index.js)', () => {
  it('rejects missing JWT_SECRET in production with a safe ConfigError', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'production' }),
      (err) => err instanceof ConfigError && /JWT_SECRET/i.test(err.message)
    );
  });

  it('rejects known placeholder and legacy fallback JWT_SECRET values in production', () => {
    const forbidden = [
      'your_jwt_secret_key_here',
      'fallback_secret_key_change_in_production',
      'chatbot_secret_key_2026_super_secure'
    ];
    for (const secret of forbidden) {
      assert.throws(
        () => loadConfig({ NODE_ENV: 'production', JWT_SECRET: secret }),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assert.ok(!err.message.includes(secret), 'Error message must never echo the secret value');
          return true;
        }
      );
    }
  });

  it('rejects short JWT_SECRET values in production without printing the secret', () => {
    const shortSecret = 'too_short_secret_123';
    assert.ok(shortSecret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH);
    assert.throws(
      () => loadConfig({ NODE_ENV: 'production', JWT_SECRET: shortSecret }),
      (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(!err.message.includes(shortSecret));
        return true;
      }
    );
  });

  it('accepts a strong random JWT_SECRET in production with optional provider keys omitted', () => {
    const strongSecret = crypto.randomBytes(32).toString('hex');
    const cfg = loadConfig({ NODE_ENV: 'production', JWT_SECRET: strongSecret, PORT: '8080' });
    assert.equal(cfg.nodeEnv, 'production');
    assert.equal(cfg.isProduction, true);
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.jwtSecret, strongSecret);
    assert.equal(cfg.ai.geminiApiKey, '');
    assert.equal(cfg.ai.openaiApiKey, '');
    assert.equal(cfg.ai.groqApiKey, '');
    assert.equal(cfg.ai.openrouterApiKey, '');
  });

  it('rejects missing JWT_SECRET in development (no hardcoded fallback)', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'development' }),
      (err) => err instanceof ConfigError && /JWT_SECRET/i.test(err.message)
    );
  });

  it('supports separated test configuration via JWT_SECRET or TEST_JWT_SECRET', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'test' }),
      (err) => err instanceof ConfigError
    );
    const cfg = loadConfig({ NODE_ENV: 'test', TEST_JWT_SECRET: 'test-secret-value' });
    assert.equal(cfg.isTest, true);
    assert.equal(cfg.jwtSecret, 'test-secret-value');
  });

  it('filters placeholder AI keys and supports legacy env aliases', () => {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret-value',
      MONGO_URI: 'mongodb://127.0.0.1:27017/custom_db',
      GOOGLE_API_KEY: 'test-google-key',
      OPENAI_API_KEY: 'your_openai_api_key_here',
      COPILOT_API_KEY: 'test-copilot-key'
    });
    assert.equal(cfg.mongoUri, 'mongodb://127.0.0.1:27017/custom_db');
    assert.equal(cfg.ai.geminiApiKey, 'test-google-key');
    assert.equal(cfg.ai.openaiApiKey, '');
    assert.equal(cfg.ai.openrouterApiKey, 'test-copilot-key');
  });

  it('rejects invalid PORT values', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret', PORT: '99999' }),
      ConfigError
    );
    assert.throws(
      () => loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret', PORT: 'abc' }),
      ConfigError
    );
  });
});
