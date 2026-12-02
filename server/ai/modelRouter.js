import { config } from '../config/index.js';
import { providerRegistry } from './providerRegistry.js';
import { createProviderError, extractErrorStatus, isAuthStatus } from './providers/base.js';

/**
 * Phase 2.4 — Model Router, Capability-Aware Routing & Simple Circuit Breaker
 *
 * Responsibilities:
 * - Respect explicit provider/model selections without silent cross-provider switching.
 * - Perform capability-aware routing (vision, search, longContext, maxContextTokens)
 *   derived strictly from trusted server/config/models.json metadata.
 * - Track per-provider health via a lightweight in-memory CLOSED / OPEN / HALF_OPEN
 *   circuit breaker (no external dependencies).
 */

export const CIRCUIT_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN'
});

export const DEFAULT_FALLBACK_ORDER = Object.freeze(['gemini', 'openai', 'groq', 'openrouter']);

export const PROVIDER_ALIASES = Object.freeze({
  copilot: 'openrouter'
});

const NON_TRIPPING_CODES = new Set([
  'AUTH_ERROR',
  'INVALID_MODEL',
  'INVALID_REQUEST',
  'CAPABILITY_NOT_SUPPORTED',
  'TOOLS_NOT_SUPPORTED',
  'STREAMING_NOT_SUPPORTED',
  'NOT_CONFIGURED',
  'PROVIDER_NOT_FOUND'
]);

/**
 * Determines whether a provider failure should count toward opening the circuit breaker.
 * Auth errors (401/403) and invalid client requests do NOT trip the circuit breaker.
 * Rate limits (429), timeouts, 5xx availability errors, and malformed upstream responses DO.
 */
export function isCircuitTrippingError(err) {
  if (!err || typeof err !== 'object') return true;
  const status = extractErrorStatus(err);
  if (isAuthStatus(status)) return false;
  if (status === 400 || status === 422) return false;
  if (err.code && NON_TRIPPING_CODES.has(err.code)) return false;
  return true;
}

/**
 * Lightweight in-memory per-provider circuit breaker (CLOSED -> OPEN -> HALF_OPEN -> CLOSED).
 */
export function createCircuitBreaker({
  failureThreshold = 3,
  cooldownMs = 30_000,
  now = () => Date.now()
} = {}) {
  const states = new Map();

  function getOrInit(providerId) {
    let entry = states.get(providerId);
    if (!entry) {
      entry = {
        state: CIRCUIT_STATES.CLOSED,
        consecutiveFailures: 0,
        totalFailures: 0,
        openedAt: null,
        probeInFlight: false,
        lastFailureCode: null
      };
      states.set(providerId, entry);
    }
    return entry;
  }

  return {
    canAttempt(providerId) {
      const entry = getOrInit(providerId);

      if (entry.state === CIRCUIT_STATES.CLOSED) {
        return { allowed: true, isProbe: false, state: CIRCUIT_STATES.CLOSED };
      }

      if (entry.state === CIRCUIT_STATES.OPEN) {
        const elapsed = now() - (entry.openedAt || 0);
        if (elapsed >= cooldownMs) {
          entry.state = CIRCUIT_STATES.HALF_OPEN;
          entry.probeInFlight = true;
          return { allowed: true, isProbe: true, state: CIRCUIT_STATES.HALF_OPEN };
        }
        return { allowed: false, isProbe: false, state: CIRCUIT_STATES.OPEN };
      }

      // HALF_OPEN: allow only a single probe request at a time
      if (entry.probeInFlight) {
        return { allowed: false, isProbe: false, state: CIRCUIT_STATES.HALF_OPEN };
      }
      entry.probeInFlight = true;
      return { allowed: true, isProbe: true, state: CIRCUIT_STATES.HALF_OPEN };
    },

    recordSuccess(providerId) {
      const entry = getOrInit(providerId);
      entry.state = CIRCUIT_STATES.CLOSED;
      entry.consecutiveFailures = 0;
      entry.openedAt = null;
      entry.probeInFlight = false;
      entry.lastFailureCode = null;
    },

    recordFailure(providerId, err) {
      const entry = getOrInit(providerId);

      if (!isCircuitTrippingError(err)) {
        // Non-tripping failures (e.g. 401 auth error) do not trip the breaker;
        // if a HALF_OPEN probe hit a non-tripping error, release the probe lock.
        if (entry.state === CIRCUIT_STATES.HALF_OPEN) {
          entry.probeInFlight = false;
        }
        return;
      }

      entry.consecutiveFailures += 1;
      entry.totalFailures += 1;
      entry.lastFailureCode = err?.code || String(extractErrorStatus(err) || 'PROVIDER_ERROR');

      if (entry.state === CIRCUIT_STATES.HALF_OPEN || entry.consecutiveFailures >= failureThreshold) {
        entry.state = CIRCUIT_STATES.OPEN;
        entry.openedAt = now();
        entry.probeInFlight = false;
      }
    },

    getState(providerId) {
      const entry = getOrInit(providerId);
      // Reflect cooldown readiness without mutating probe lock
      if (entry.state === CIRCUIT_STATES.OPEN && now() - (entry.openedAt || 0) >= cooldownMs) {
        return { ...entry, state: CIRCUIT_STATES.HALF_OPEN };
      }
      return { ...entry };
    },

    getSnapshot() {
      const out = {};
      for (const providerId of states.keys()) {
        out[providerId] = this.getState(providerId);
      }
      return out;
    },

    reset(providerId = null) {
      if (providerId) {
        states.delete(providerId);
      } else {
        states.clear();
      }
    }
  };
}

/**
 * Capability-aware model router backed by providerRegistry, models.json, and circuitBreaker.
 */
export function createModelRouter({
  registry = providerRegistry,
  modelConfig = config.ai.modelConfig,
  fallbackOrder = DEFAULT_FALLBACK_ORDER,
  circuitBreaker = createCircuitBreaker()
} = {}) {
  // Build reverse lookup: specific model ID -> owning provider ID
  const modelToProvider = new Map();
  for (const [providerId, cfg] of Object.entries(modelConfig || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    const list = Array.isArray(cfg.models) ? cfg.models : [];
    for (const modelId of list) {
      if (typeof modelId === 'string' && modelId.trim()) {
        modelToProvider.set(modelId.trim().toLowerCase(), providerId);
      }
    }
  }

  function resolveTarget(requestedModel) {
    if (requestedModel === null || requestedModel === undefined) {
      return { mode: 'auto', providerId: null, explicitModel: null };
    }
    const raw = String(requestedModel).trim();
    const normalized = raw.toLowerCase();
    if (!normalized || normalized === 'auto') {
      return { mode: 'auto', providerId: null, explicitModel: null };
    }

    const aliased = PROVIDER_ALIASES[normalized] || normalized;
    if (Object.prototype.hasOwnProperty.call(modelConfig || {}, aliased)) {
      return { mode: 'explicit', providerId: aliased, explicitModel: null };
    }

    if (modelToProvider.has(normalized)) {
      return {
        mode: 'explicit',
        providerId: modelToProvider.get(normalized),
        explicitModel: raw
      };
    }

    throw createProviderError('router', `Requested model or provider "${raw}" is not supported.`, {
      status: 400,
      code: 'INVALID_MODEL'
    });
  }

  function checkCapabilities(
    providerId,
    { hasImages = false, requiresSearch = false, requiresLongContext = false, estimatedTokens = 0 } = {}
  ) {
    const cfg = modelConfig?.[providerId];
    if (!cfg) {
      return { eligible: false, reason: `Provider "${providerId}" has no trusted model configuration.` };
    }
    const caps = cfg.capabilities || {};

    if (hasImages && !caps.vision) {
      return { eligible: false, reason: `Provider "${providerId}" does not support image (vision) inputs.` };
    }

    if (requiresSearch && !(caps.search || caps.searchGrounding)) {
      return { eligible: false, reason: `Provider "${providerId}" does not support native search grounding.` };
    }

    if (requiresLongContext && !caps.longContext) {
      return { eligible: false, reason: `Provider "${providerId}" does not support long-context requests.` };
    }

    if (
      typeof estimatedTokens === 'number' &&
      estimatedTokens > 0 &&
      typeof cfg.maxContextTokens === 'number' &&
      estimatedTokens > cfg.maxContextTokens
    ) {
      return {
        eligible: false,
        reason: `Estimated context (${estimatedTokens} tokens) exceeds "${providerId}" limit (${cfg.maxContextTokens} tokens).`
      };
    }

    return { eligible: true, reason: null };
  }

  function isProviderConfigured(providerId) {
    const provider = registry.get(providerId);
    if (!provider) return false;
    return typeof provider.isConfigured === 'function' ? provider.isConfigured() : true;
  }

  function selectCandidates({
    requestedModel = 'auto',
    hasImages = false,
    requiresSearch = false,
    requiresLongContext = false,
    estimatedTokens = 0
  } = {}) {
    const target = resolveTarget(requestedModel);
    const reqCaps = { hasImages, requiresSearch, requiresLongContext, estimatedTokens };

    if (target.mode === 'explicit') {
      const providerId = target.providerId;
      if (!isProviderConfigured(providerId)) {
        throw createProviderError(providerId, `Requested provider "${providerId}" is not configured or unavailable.`, {
          status: 503,
          code: 'PROVIDER_UNAVAILABLE'
        });
      }

      const capCheck = checkCapabilities(providerId, reqCaps);
      if (!capCheck.eligible) {
        throw createProviderError(providerId, capCheck.reason, {
          status: 400,
          code: 'CAPABILITY_NOT_SUPPORTED'
        });
      }

      const breakerCheck = circuitBreaker.canAttempt(providerId);
      if (!breakerCheck.allowed) {
        throw createProviderError(
          providerId,
          `Requested provider "${providerId}" is temporarily unavailable due to recent failures.`,
          { status: 503, code: 'CIRCUIT_OPEN' }
        );
      }

      return {
        mode: 'explicit',
        candidates: [{ providerId, explicitModel: target.explicitModel, isProbe: breakerCheck.isProbe }],
        skipped: []
      };
    }

    // Automatic routing across trusted fallbackOrder
    const candidates = [];
    const skipped = [];

    for (const providerId of fallbackOrder) {
      if (!isProviderConfigured(providerId)) {
        skipped.push({ providerId, reason: 'not_configured' });
        continue;
      }

      const capCheck = checkCapabilities(providerId, reqCaps);
      if (!capCheck.eligible) {
        skipped.push({ providerId, reason: capCheck.reason });
        continue;
      }

      const breakerCheck = circuitBreaker.canAttempt(providerId);
      if (!breakerCheck.allowed) {
        skipped.push({ providerId, reason: `circuit_${breakerCheck.state.toLowerCase()}` });
        continue;
      }

      candidates.push({ providerId, explicitModel: null, isProbe: breakerCheck.isProbe });
    }

    if (candidates.length === 0) {
      const capabilityHint = hasImages
        ? 'vision/image'
        : requiresSearch
          ? 'search grounding'
          : requiresLongContext
            ? 'long-context'
            : 'generation';
      throw createProviderError('router', `No configured healthy provider is available for ${capabilityHint} requests.`, {
        status: 503,
        code: 'NO_ELIGIBLE_PROVIDER'
      });
    }

    return { mode: 'auto', candidates, skipped };
  }

  return {
    circuitBreaker,
    resolveTarget,
    checkCapabilities,
    selectCandidates,

    async routeAndGenerate({
      requestedModel = 'auto',
      system = '',
      messages = [],
      images = [],
      tools = null,
      stream = false,
      signal = null,
      requiresSearch = false,
      requiresLongContext = false,
      estimatedTokens = 0
    } = {}) {
      const hasImages = Array.isArray(images) && images.length > 0;
      const plan = selectCandidates({
        requestedModel,
        hasImages,
        requiresSearch,
        requiresLongContext,
        estimatedTokens
      });

      let lastError = null;
      let firstFailedProvider = null;

      for (const candidate of plan.candidates) {
        const { providerId } = candidate;
        try {
          const result = await registry.generate(providerId, {
            system,
            messages,
            images,
            tools,
            stream,
            signal
          });
          circuitBreaker.recordSuccess(providerId);
          return {
            ...result,
            fallbackFrom: firstFailedProvider
          };
        } catch (err) {
          circuitBreaker.recordFailure(providerId, err);
          if (!firstFailedProvider) {
            firstFailedProvider = providerId;
          }
          lastError = err;
        }
      }

      throw lastError || createProviderError('router', 'All eligible AI providers failed to generate a response.');
    }
  };
}

export const modelRouter = createModelRouter();
export default modelRouter;
