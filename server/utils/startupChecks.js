import { config as defaultConfig } from '../config/index.js';
import { createComponentLogger } from './logger.js';

const startupLog = createComponentLogger('startup');

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const MIN_SHUTDOWN_TIMEOUT_MS = 1_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 120_000;

export function parseShutdownTimeoutMs(raw = process.env.SHUTDOWN_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_SHUTDOWN_TIMEOUT_MS || parsed > MAX_SHUTDOWN_TIMEOUT_MS) {
    return null;
  }
  return Math.floor(parsed);
}

/**
 * Validates mandatory startup configuration before the HTTP server binds a port.
 * Never logs or includes actual secret values in errors or return objects.
 * Optional AI provider API keys are reported as informational only and never block startup.
 */
export function runStartupSelfChecks({
  appConfig = defaultConfig,
  env = process.env,
  log = startupLog
} = {}) {
  const errors = [];
  const warnings = [];

  const port = Number(appConfig?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('PORT must be an integer between 1 and 65535.');
  }

  const jwtSecret = typeof appConfig?.jwtSecret === 'string' ? appConfig.jwtSecret.trim() : '';
  if (!jwtSecret) {
    errors.push('JWT_SECRET is required.');
  } else if (appConfig?.isProduction && jwtSecret.length < 32) {
    errors.push('JWT_SECRET must be at least 32 characters in production.');
  }

  const mongoUri = typeof appConfig?.mongoUri === 'string' ? appConfig.mongoUri.trim() : '';
  if (!mongoUri) {
    errors.push('MONGODB_URI is required.');
  } else if (!/^mongodb(?:\+srv)?:\/\//i.test(mongoUri)) {
    errors.push('MONGODB_URI must start with mongodb:// or mongodb+srv://.');
  }

  const shutdownTimeoutMs = parseShutdownTimeoutMs(env?.SHUTDOWN_TIMEOUT_MS);
  if (shutdownTimeoutMs === null) {
    errors.push(
      `SHUTDOWN_TIMEOUT_MS must be a number between ${MIN_SHUTDOWN_TIMEOUT_MS} and ${MAX_SHUTDOWN_TIMEOUT_MS}.`
    );
  }

  const optionalProviders = {
    gemini: Boolean(appConfig?.ai?.geminiApiKey),
    openai: Boolean(appConfig?.ai?.openaiApiKey),
    groq: Boolean(appConfig?.ai?.groqApiKey),
    openrouter: Boolean(appConfig?.ai?.openrouterApiKey)
  };
  const configuredProviderCount = Object.values(optionalProviders).filter(Boolean).length;
  if (configuredProviderCount === 0) {
    warnings.push('No optional AI provider API keys are configured; AI generation requests will return an error notice.');
  }

  const ok = errors.length === 0;
  if (!ok) {
    log.fatal(
      { event: 'startup_validation_failed', errors },
      'Startup self-checks failed'
    );
  } else {
    log.info(
      {
        event: 'startup_validation_passed',
        port,
        shutdownTimeoutMs,
        optionalProviders,
        warningCount: warnings.length
      },
      'Startup self-checks passed'
    );
  }

  return {
    ok,
    errors,
    warnings,
    shutdownTimeoutMs: shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
    optionalProviders
  };
}
