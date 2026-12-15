import { config } from '../config/index.js';

/**
 * Phase 4.4: Centralized Agent Execution Limits & Cost Estimation
 *
 * All execution limits are validated server-side with conservative defaults.
 * Client requests may NEVER increase server-enforced maximums.
 * Cost estimation uses configured model pricing and honestly reports unknown
 * pricing or missing token usage as `known: false, estimatedCostUsd: null`
 * rather than fabricating zero cost.
 */

export const EXECUTION_LIMIT_DEFAULTS = Object.freeze({
  maxSteps: 5,
  maxToolCalls: 8,
  maxCallsPerTool: 3,
  maxWallClockMs: 45_000,
  maxToolTimeoutMs: 15_000,
  maxCostUsd: 0.1,
  unknownPricingMaxTokens: 32_000,
  strictCostEnforcement: false
});

export const EXECUTION_LIMIT_BOUNDS = Object.freeze({
  maxSteps: { min: 1, max: 20 },
  maxToolCalls: { min: 1, max: 50 },
  maxCallsPerTool: { min: 1, max: 20 },
  maxWallClockMs: { min: 500, max: 300_000 },
  maxToolTimeoutMs: { min: 50, max: 60_000 },
  maxCostUsd: { min: 0, max: 10 },
  unknownPricingMaxTokens: { min: 100, max: 500_000 }
});

function parseBoundedInt(rawValue, fallback, { min, max }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    return fallback;
  }
  return num;
}

function parseBoundedFloat(rawValue, fallback, { min, max }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < min || num > max) {
    return fallback;
  }
  return num;
}

function parseBooleanFlag(rawValue, fallback = false) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return fallback;
}

/**
 * Loads and validates server-side execution limits from an env map (default `process.env`).
 * Invalid, negative, NaN, or out-of-range values fall back safely to conservative defaults.
 */
export function loadExecutionLimits(env = process.env) {
  const maxSteps = parseBoundedInt(
    env.AGENT_MAX_STEPS,
    EXECUTION_LIMIT_DEFAULTS.maxSteps,
    EXECUTION_LIMIT_BOUNDS.maxSteps
  );
  const maxToolCalls = parseBoundedInt(
    env.AGENT_MAX_TOOL_CALLS,
    EXECUTION_LIMIT_DEFAULTS.maxToolCalls,
    EXECUTION_LIMIT_BOUNDS.maxToolCalls
  );
  const maxCallsPerTool = Math.min(
    maxToolCalls,
    parseBoundedInt(
      env.AGENT_MAX_CALLS_PER_TOOL,
      EXECUTION_LIMIT_DEFAULTS.maxCallsPerTool,
      EXECUTION_LIMIT_BOUNDS.maxCallsPerTool
    )
  );
  const maxWallClockMs = parseBoundedInt(
    env.AGENT_MAX_WALL_CLOCK_MS,
    EXECUTION_LIMIT_DEFAULTS.maxWallClockMs,
    EXECUTION_LIMIT_BOUNDS.maxWallClockMs
  );
  const maxToolTimeoutMs = Math.min(
    maxWallClockMs,
    parseBoundedInt(
      env.AGENT_MAX_TOOL_TIMEOUT_MS,
      EXECUTION_LIMIT_DEFAULTS.maxToolTimeoutMs,
      EXECUTION_LIMIT_BOUNDS.maxToolTimeoutMs
    )
  );
  const maxCostUsd = parseBoundedFloat(
    env.AGENT_MAX_COST_USD,
    EXECUTION_LIMIT_DEFAULTS.maxCostUsd,
    EXECUTION_LIMIT_BOUNDS.maxCostUsd
  );
  const unknownPricingMaxTokens = parseBoundedInt(
    env.AGENT_UNKNOWN_PRICING_MAX_TOKENS,
    EXECUTION_LIMIT_DEFAULTS.unknownPricingMaxTokens,
    EXECUTION_LIMIT_BOUNDS.unknownPricingMaxTokens
  );
  const strictCostEnforcement = parseBooleanFlag(
    env.AGENT_STRICT_COST_ENFORCEMENT,
    EXECUTION_LIMIT_DEFAULTS.strictCostEnforcement
  );

  const rawAllowList = typeof env.AGENT_TOOL_ALLOWLIST === 'string'
    ? env.AGENT_TOOL_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  return Object.freeze({
    maxSteps,
    maxToolCalls,
    maxCallsPerTool,
    maxWallClockMs,
    maxToolTimeoutMs,
    maxCostUsd,
    unknownPricingMaxTokens,
    strictCostEnforcement,
    serverToolAllowList: rawAllowList && rawAllowList.length > 0 ? Object.freeze(rawAllowList) : null
  });
}

/**
 * Clamps optional caller-supplied limit overrides against authoritative server limits.
 * A caller/client may only tighten limits (<= serverMax), NEVER exceed them.
 * Invalid/negative overrides are ignored.
 */
export function clampExecutionLimits(overrides = null, serverLimits = loadExecutionLimits()) {
  if (!overrides || typeof overrides !== 'object') {
    return serverLimits;
  }

  const tightenInt = (val, serverMax, min) => {
    if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val)) return serverMax;
    if (val < min) return serverMax;
    return Math.min(val, serverMax);
  };

  const tightenFloat = (val, serverMax, min) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return serverMax;
    if (val < min) return serverMax;
    return Math.min(val, serverMax);
  };

  const maxSteps = tightenInt(overrides.maxSteps, serverLimits.maxSteps, EXECUTION_LIMIT_BOUNDS.maxSteps.min);
  const maxToolCalls = tightenInt(overrides.maxToolCalls, serverLimits.maxToolCalls, EXECUTION_LIMIT_BOUNDS.maxToolCalls.min);
  const maxCallsPerTool = Math.min(
    maxToolCalls,
    tightenInt(overrides.maxCallsPerTool, serverLimits.maxCallsPerTool, EXECUTION_LIMIT_BOUNDS.maxCallsPerTool.min)
  );
  const maxWallClockMs = tightenInt(
    overrides.maxWallClockMs,
    serverLimits.maxWallClockMs,
    EXECUTION_LIMIT_BOUNDS.maxWallClockMs.min
  );
  const maxToolTimeoutMs = Math.min(
    maxWallClockMs,
    tightenInt(overrides.maxToolTimeoutMs, serverLimits.maxToolTimeoutMs, EXECUTION_LIMIT_BOUNDS.maxToolTimeoutMs.min)
  );
  const maxCostUsd = tightenFloat(overrides.maxCostUsd, serverLimits.maxCostUsd, EXECUTION_LIMIT_BOUNDS.maxCostUsd.min);
  const unknownPricingMaxTokens = tightenInt(
    overrides.unknownPricingMaxTokens,
    serverLimits.unknownPricingMaxTokens,
    EXECUTION_LIMIT_BOUNDS.unknownPricingMaxTokens.min
  );
  // Strict enforcement can only be tightened (false -> true), never weakened (true -> false)
  const strictCostEnforcement = Boolean(serverLimits.strictCostEnforcement || overrides.strictCostEnforcement === true);

  return Object.freeze({
    maxSteps,
    maxToolCalls,
    maxCallsPerTool,
    maxWallClockMs,
    maxToolTimeoutMs,
    maxCostUsd,
    unknownPricingMaxTokens,
    strictCostEnforcement,
    serverToolAllowList: serverLimits.serverToolAllowList || null
  });
}

/**
 * Looks up configured pricing ({ inputPer1M, outputPer1M }) for a provider+model.
 * Returns null if pricing is not configured (never invents prices).
 */
export function getModelPricing(provider, model, modelConfig = config.ai.modelConfig) {
  if (!provider || !model || !modelConfig || typeof modelConfig !== 'object') {
    return null;
  }
  const providerCfg = modelConfig[provider];
  if (!providerCfg || !providerCfg.pricing || typeof providerCfg.pricing !== 'object') {
    return null;
  }
  const entry = providerCfg.pricing[model];
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const inputPer1M = Number(entry.inputPer1M);
  const outputPer1M = Number(entry.outputPer1M);
  if (!Number.isFinite(inputPer1M) || inputPer1M < 0 || !Number.isFinite(outputPer1M) || outputPer1M < 0) {
    return null;
  }
  return { inputPer1M, outputPer1M };
}

/**
 * Estimates USD cost for a single provider call using actual reported token usage
 * and configured model pricing.
 *
 * Rules:
 * - Never fabricates usage or pricing.
 * - If pricing is unknown OR usage tokens are missing, returns `known: false, estimatedCostUsd: null`.
 */
export function estimateUsageCost({
  provider,
  model,
  usage = null,
  modelConfig = config.ai.modelConfig
} = {}) {
  const pricing = getModelPricing(provider, model, modelConfig);
  const promptTokens =
    typeof usage?.promptTokens === 'number' && Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0
      ? usage.promptTokens
      : typeof usage?.prompt === 'number' && Number.isFinite(usage.prompt) && usage.prompt >= 0
        ? usage.prompt
        : null;
  const completionTokens =
    typeof usage?.completionTokens === 'number' && Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0
      ? usage.completionTokens
      : typeof usage?.completion === 'number' && Number.isFinite(usage.completion) && usage.completion >= 0
        ? usage.completion
        : null;

  const usageKnown = promptTokens !== null && completionTokens !== null;
  const pricingKnown = pricing !== null;

  if (!pricingKnown || !usageKnown) {
    return {
      known: false,
      pricingKnown,
      usageKnown,
      estimatedCostUsd: null,
      inputCostUsd: null,
      outputCostUsd: null
    };
  }

  const inputCostUsd = (promptTokens / 1_000_000) * pricing.inputPer1M;
  const outputCostUsd = (completionTokens / 1_000_000) * pricing.outputPer1M;
  const estimatedCostUsd = Number((inputCostUsd + outputCostUsd).toFixed(8));

  return {
    known: true,
    pricingKnown: true,
    usageKnown: true,
    estimatedCostUsd,
    inputCostUsd: Number(inputCostUsd.toFixed(8)),
    outputCostUsd: Number(outputCostUsd.toFixed(8))
  };
}

export const defaultExecutionLimits = loadExecutionLimits();

/**
 * Phase 4.6: Deep Research Server-Controlled Limits
 *
 * Always bounded by the lower of the global Phase 4.4 execution limits and
 * deep-research-specific caps. Never allows client requests to raise limits.
 */
export const DEEP_RESEARCH_LIMIT_DEFAULTS = Object.freeze({
  maxPlanningCalls: 1,
  maxSearchQueries: 4,
  maxSearchResults: 12,
  maxFetchedSources: 5,
  maxConcurrentSearches: 2,
  maxConcurrentFetches: 2,
  maxRedirects: 3,
  fetchTimeoutMs: 8_000,
  maxPageBytes: 512 * 1024, // 512 KB
  maxExtractedCharsPerSource: 6_000,
  maxTotalExtractedChars: 24_000,
  maxSourceSummaries: 5,
  maxSynthesisCalls: 1,
  maxWallClockMs: 45_000,
  maxCostUsd: 0.1
});

export const DEEP_RESEARCH_LIMIT_BOUNDS = Object.freeze({
  maxPlanningCalls: { min: 1, max: 2 },
  maxSearchQueries: { min: 1, max: 8 },
  maxSearchResults: { min: 1, max: 30 },
  maxFetchedSources: { min: 1, max: 10 },
  maxConcurrentSearches: { min: 1, max: 4 },
  maxConcurrentFetches: { min: 1, max: 4 },
  maxRedirects: { min: 0, max: 5 },
  fetchTimeoutMs: { min: 500, max: 20_000 },
  maxPageBytes: { min: 4096, max: 2 * 1024 * 1024 },
  maxExtractedCharsPerSource: { min: 500, max: 20_000 },
  maxTotalExtractedChars: { min: 1000, max: 60_000 },
  maxSourceSummaries: { min: 1, max: 10 },
  maxSynthesisCalls: { min: 1, max: 2 },
  maxWallClockMs: { min: 1000, max: 300_000 },
  maxCostUsd: { min: 0, max: 10 }
});

function parseDomainListEnv(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
}

export function loadDeepResearchLimits(env = process.env, globalLimits = loadExecutionLimits(env)) {
  const maxWallClockMs = Math.min(
    globalLimits.maxWallClockMs,
    parseBoundedInt(
      env.DEEP_RESEARCH_MAX_WALL_CLOCK_MS,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxWallClockMs,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxWallClockMs
    )
  );
  const maxCostUsd = Math.min(
    globalLimits.maxCostUsd,
    parseBoundedFloat(
      env.DEEP_RESEARCH_MAX_COST_USD,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxCostUsd,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxCostUsd
    )
  );
  const maxSearchQueries = parseBoundedInt(
    env.DEEP_RESEARCH_MAX_QUERIES,
    DEEP_RESEARCH_LIMIT_DEFAULTS.maxSearchQueries,
    DEEP_RESEARCH_LIMIT_BOUNDS.maxSearchQueries
  );
  const maxFetchedSources = parseBoundedInt(
    env.DEEP_RESEARCH_MAX_SOURCES,
    DEEP_RESEARCH_LIMIT_DEFAULTS.maxFetchedSources,
    DEEP_RESEARCH_LIMIT_BOUNDS.maxFetchedSources
  );

  return Object.freeze({
    maxPlanningCalls: DEEP_RESEARCH_LIMIT_DEFAULTS.maxPlanningCalls,
    maxSearchQueries,
    maxSearchResults: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_RESULTS,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxSearchResults,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxSearchResults
    ),
    maxFetchedSources,
    maxConcurrentSearches: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_CONCURRENT_SEARCHES,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxConcurrentSearches,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxConcurrentSearches
    ),
    maxConcurrentFetches: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_CONCURRENT_FETCHES,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxConcurrentFetches,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxConcurrentFetches
    ),
    maxRedirects: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_REDIRECTS,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxRedirects,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxRedirects
    ),
    fetchTimeoutMs: Math.min(
      maxWallClockMs,
      parseBoundedInt(
        env.DEEP_RESEARCH_FETCH_TIMEOUT_MS,
        DEEP_RESEARCH_LIMIT_DEFAULTS.fetchTimeoutMs,
        DEEP_RESEARCH_LIMIT_BOUNDS.fetchTimeoutMs
      )
    ),
    maxPageBytes: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_PAGE_BYTES,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxPageBytes,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxPageBytes
    ),
    maxExtractedCharsPerSource: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_CHARS_PER_SOURCE,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxExtractedCharsPerSource,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxExtractedCharsPerSource
    ),
    maxTotalExtractedChars: parseBoundedInt(
      env.DEEP_RESEARCH_MAX_TOTAL_CHARS,
      DEEP_RESEARCH_LIMIT_DEFAULTS.maxTotalExtractedChars,
      DEEP_RESEARCH_LIMIT_BOUNDS.maxTotalExtractedChars
    ),
    maxSourceSummaries: Math.min(
      maxFetchedSources,
      parseBoundedInt(
        env.DEEP_RESEARCH_MAX_SUMMARIES,
        DEEP_RESEARCH_LIMIT_DEFAULTS.maxSourceSummaries,
        DEEP_RESEARCH_LIMIT_BOUNDS.maxSourceSummaries
      )
    ),
    maxSynthesisCalls: DEEP_RESEARCH_LIMIT_DEFAULTS.maxSynthesisCalls,
    maxWallClockMs,
    maxCostUsd,
    maxSteps: globalLimits.maxSteps,
    maxToolCalls: globalLimits.maxToolCalls,
    unknownPricingMaxTokens: globalLimits.unknownPricingMaxTokens,
    strictCostEnforcement: globalLimits.strictCostEnforcement,
    allowedDomains: Object.freeze(parseDomainListEnv(env.DEEP_RESEARCH_ALLOWED_DOMAINS)),
    blockedDomains: Object.freeze(parseDomainListEnv(env.DEEP_RESEARCH_BLOCKED_DOMAINS))
  });
}

export const defaultDeepResearchLimits = loadDeepResearchLimits();
