import { config } from '../config/index.js';
import { providerRegistry } from './providerRegistry.js';
import { modelDiscoveryRegistry } from './modelDiscovery.js';
import {
  classifyAIError,
  createAIError,
  extractErrorStatus,
  normalizeAIError
} from './errors.js';
import { createAttemptSignal } from '../utils/fetchWithTimeout.js';
import { createComponentLogger } from '../utils/logger.js';
import { metrics as defaultMetrics } from '../utils/metrics.js';

const defaultRouterLog = createComponentLogger('ai-router');

/**
 * Phase 2.4 & 2.5 — Model Router, Capability-Aware Routing, Simple Circuit Breaker,
 * Per-Attempt AbortSignal.timeout & Bounded Retries with Backoff.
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

export const DEFAULT_RETRY_POLICY = Object.freeze({
  maxRetries: 1,
  baseBackoffMs: 100,
  maxBackoffMs: 1000,
  attemptTimeoutMs: 15_000
});

/**
 * Determines whether a provider failure should count toward opening the circuit breaker
 * using the canonical Phase 2.5 error taxonomy.
 */
export function isCircuitTrippingError(err) {
  return classifyAIError(err).tripsCircuit;
}

function defaultSleep(ms, signal = null) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(createAIError('router', 'Request aborted during retry backoff.', { code: 'ABORTED', callerAborted: true }));
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAIError('router', 'Request aborted during retry backoff.', { code: 'ABORTED', callerAborted: true }));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function computeBackoffMs(
  attempt,
  { baseBackoffMs = 100, maxBackoffMs = 1000, retryAfterMs = null, jitterRatio = 0, randomFn = Math.random } = {}
) {
  let base;
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    base = Math.min(maxBackoffMs, retryAfterMs);
  } else {
    const exp = baseBackoffMs * (2 ** Math.max(0, attempt));
    base = Math.min(maxBackoffMs, exp);
  }
  if (jitterRatio > 0 && base > 0) {
    const jitter = Math.floor(base * Math.min(0.5, jitterRatio) * randomFn());
    return Math.min(maxBackoffMs, base + jitter);
  }
  return base;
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
  discoveryRegistry = modelDiscoveryRegistry,
  fallbackOrder = DEFAULT_FALLBACK_ORDER,
  circuitBreaker = createCircuitBreaker(),
  maxRetries = DEFAULT_RETRY_POLICY.maxRetries,
  baseBackoffMs = DEFAULT_RETRY_POLICY.baseBackoffMs,
  maxBackoffMs = DEFAULT_RETRY_POLICY.maxBackoffMs,
  attemptTimeoutMs = DEFAULT_RETRY_POLICY.attemptTimeoutMs,
  sleep = defaultSleep,
  log = defaultRouterLog,
  metricsRegistry = defaultMetrics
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

  function resolveTarget(requestedModel, requestedProvider = null) {
    const normalizedProvider =
      typeof requestedProvider === 'string' && requestedProvider.trim()
        ? (PROVIDER_ALIASES[requestedProvider.trim().toLowerCase()] || requestedProvider.trim().toLowerCase())
        : null;

    if (normalizedProvider && normalizedProvider !== 'auto' && !Object.prototype.hasOwnProperty.call(modelConfig || {}, normalizedProvider)) {
      throw createAIError('router', `Requested provider "${requestedProvider}" is not supported.`, {
        status: 400,
        code: 'INVALID_MODEL'
      });
    }

    if (requestedModel === null || requestedModel === undefined) {
      if (normalizedProvider && normalizedProvider !== 'auto') {
        return { mode: 'explicit', providerId: normalizedProvider, explicitModel: null };
      }
      return { mode: 'auto', providerId: null, explicitModel: null };
    }
    const raw = String(requestedModel).trim();
    const normalized = raw.toLowerCase();
    if (!normalized || normalized === 'auto') {
      if (normalizedProvider && normalizedProvider !== 'auto') {
        return { mode: 'explicit', providerId: normalizedProvider, explicitModel: null };
      }
      return { mode: 'auto', providerId: null, explicitModel: null };
    }

    const aliased = PROVIDER_ALIASES[normalized] || normalized;
    if (Object.prototype.hasOwnProperty.call(modelConfig || {}, aliased)) {
      if (normalizedProvider && normalizedProvider !== 'auto' && normalizedProvider !== aliased) {
        throw createAIError('router', `Requested model "${raw}" does not belong to provider "${requestedProvider}".`, {
          status: 400,
          code: 'PROVIDER_MODEL_MISMATCH'
        });
      }
      return { mode: 'explicit', providerId: aliased, explicitModel: null };
    }

    if (modelToProvider.has(normalized)) {
      const owningProvider = modelToProvider.get(normalized);
      if (normalizedProvider && normalizedProvider !== 'auto' && normalizedProvider !== owningProvider) {
        throw createAIError('router', `Requested model "${raw}" does not belong to provider "${requestedProvider}".`, {
          status: 400,
          code: 'PROVIDER_MODEL_MISMATCH'
        });
      }
      return {
        mode: 'explicit',
        providerId: owningProvider,
        explicitModel: raw
      };
    }

    // Check dynamically discovered & validated models from central modelDiscoveryRegistry
    const discoveredProviders = discoveryRegistry?.getSnapshot?.()?.providers || [];
    for (const p of discoveredProviders) {
      const match = (p.models || []).find((m) => String(m.id || '').toLowerCase() === normalized);
      if (match) {
        if (normalizedProvider && normalizedProvider !== 'auto' && normalizedProvider !== p.id) {
          throw createAIError('router', `Requested model "${raw}" does not belong to provider "${requestedProvider}".`, {
            status: 400,
            code: 'PROVIDER_MODEL_MISMATCH'
          });
        }
        return {
          mode: 'explicit',
          providerId: p.id,
          explicitModel: match.id
        };
      }
    }

    throw createAIError('router', `Requested model or provider "${raw}" is not supported.`, {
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
    requestedProvider = null,
    hasImages = false,
    requiresSearch = false,
    requiresLongContext = false,
    estimatedTokens = 0
  } = {}) {
    const target = resolveTarget(requestedModel, requestedProvider);
    const reqCaps = { hasImages, requiresSearch, requiresLongContext, estimatedTokens };

    if (target.mode === 'explicit') {
      const providerId = target.providerId;
      if (!isProviderConfigured(providerId)) {
        throw createAIError(providerId, `Requested provider "${providerId}" is not configured or unavailable.`, {
          status: 503,
          code: 'PROVIDER_UNAVAILABLE'
        });
      }

      const capCheck = checkCapabilities(providerId, reqCaps);
      if (!capCheck.eligible) {
        throw createAIError(providerId, capCheck.reason, {
          status: 400,
          code: 'CAPABILITY_NOT_SUPPORTED'
        });
      }

      const breakerCheck = circuitBreaker.canAttempt(providerId);
      if (!breakerCheck.allowed) {
        throw createAIError(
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

      const validatedIds = discoveryRegistry?.hasRefreshed?.()
        ? discoveryRegistry.getValidatedModelIds(providerId)
        : null;
      if (validatedIds && validatedIds.length === 0) {
        skipped.push({ providerId, reason: 'no_validated_models' });
        continue;
      }

      candidates.push({
        providerId,
        explicitModel: validatedIds && validatedIds.length > 0 ? validatedIds[0] : null,
        isProbe: breakerCheck.isProbe
      });
    }

    if (candidates.length === 0) {
      const capabilityHint = hasImages
        ? 'vision/image'
        : requiresSearch
          ? 'search grounding'
          : requiresLongContext
            ? 'long-context'
            : 'generation';
      throw createAIError('router', `No configured healthy provider is available for ${capabilityHint} requests.`, {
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
      requestedProvider = null,
      system = '',
      messages = [],
      images = [],
      tools = null,
      stream = false,
      onToken = null,
      signal = null,
      requiresSearch = false,
      requiresLongContext = false,
      estimatedTokens = 0
    } = {}) {
      if (signal?.aborted) {
        throw createAIError('router', 'Request was aborted before routing.', {
          code: 'ABORTED',
          callerAborted: true
        });
      }

      const hasImages = Array.isArray(images) && images.length > 0;
      const plan = selectCandidates({
        requestedModel,
        requestedProvider,
        hasImages,
        requiresSearch,
        requiresLongContext,
        estimatedTokens
      });

      const boundedMaxRetries = Math.max(0, Math.min(3, Number(maxRetries) || 0));
      let lastError = null;
      let firstFailedProvider = null;
      let emittedAnyToken = false;

      const wrappedOnToken = typeof onToken === 'function'
        ? (delta) => {
            if (typeof delta === 'string' && delta.length > 0) {
              emittedAnyToken = true;
              onToken(delta);
            }
          }
        : null;

      for (const candidate of plan.candidates) {
        const { providerId } = candidate;
        const providerCaps = modelConfig?.[providerId]?.capabilities || {};
        const providerSupportsStream = Boolean(providerCaps.streaming);
        const providerSupportsTools = Boolean(providerCaps.tools);
        const useNativeStream = Boolean(stream && providerSupportsStream);

        // Only send tool definitions to providers that genuinely support them
        // (or Gemini googleSearch grounding when searchGrounding is supported).
        const isOnlySearchGrounding =
          Array.isArray(tools) &&
          tools.length > 0 &&
          Boolean(providerCaps.searchGrounding) &&
          tools.every((t) => t && typeof t === 'object' && Object.prototype.hasOwnProperty.call(t, 'googleSearch'));
        const effectiveTools =
          Array.isArray(tools) && tools.length > 0 && (providerSupportsTools || isOnlySearchGrounding)
            ? tools
            : null;
        let candidateError = null;

        for (let attempt = 0; attempt <= boundedMaxRetries; attempt++) {
          if (signal?.aborted) {
            throw createAIError(providerId, 'Request was aborted by caller.', {
              code: 'ABORTED',
              callerAborted: true
            });
          }

          const effectiveTimeoutMs = useNativeStream
            ? Math.max(attemptTimeoutMs, 60_000)
            : attemptTimeoutMs;
          const attemptSignal = createAttemptSignal(effectiveTimeoutMs, signal);

          const attemptStart = Date.now();
          try {
            const result = await registry.generate(providerId, {
              model: candidate.explicitModel || null,
              system,
              messages,
              images,
              tools: effectiveTools,
              stream: useNativeStream,
              onToken: useNativeStream ? wrappedOnToken : null,
              signal: attemptSignal
            });
            const hasToolCalls = Array.isArray(result?.toolCalls) && result.toolCalls.length > 0;
            // Non-streaming fallback when caller requested stream but this provider does not support streaming
            if (stream && !useNativeStream && !hasToolCalls && result?.text && wrappedOnToken) {
              wrappedOnToken(result.text);
            }
            circuitBreaker.recordSuccess(providerId);
            const durationMs = Date.now() - attemptStart;
            metricsRegistry?.recordAIRequest?.({
              provider: providerId,
              success: true,
              stream: useNativeStream,
              durationMs,
              usage: result?.usage || null
            });
            if (firstFailedProvider) {
              metricsRegistry?.recordAIFallback?.(firstFailedProvider, providerId);
            }
            log.info(
              {
                event: firstFailedProvider ? 'ai_provider_fallback_succeeded' : 'ai_provider_completed',
                provider: providerId,
                model: result?.model || candidate.explicitModel || null,
                stream: useNativeStream,
                durationMs,
                retryAttempt: attempt,
                ...(firstFailedProvider ? { fallbackFrom: firstFailedProvider } : {})
              },
              'AI provider generation completed'
            );
            return {
              ...result,
              streamed: useNativeStream,
              fallbackFrom: firstFailedProvider
            };
          } catch (err) {
            const normalized = normalizeAIError(err, {
              provider: providerId,
              callerAborted: Boolean(signal?.aborted || err?.callerAborted)
            });
            if (emittedAnyToken || err?.partialOutput) {
              normalized.partialOutput = true;
            }
            candidateError = normalized;

            const failDurationMs = Date.now() - attemptStart;
            metricsRegistry?.recordAIRequest?.({
              provider: providerId,
              success: false,
              stream: useNativeStream,
              durationMs: failDurationMs,
              errorCode: normalized.code
            });
            log.warn(
              {
                event: 'ai_provider_failed',
                provider: providerId,
                model: candidate.explicitModel || null,
                stream: useNativeStream,
                durationMs: failDurationMs,
                retryAttempt: attempt,
                errorCode: normalized.code,
                status: normalized.status || undefined,
                retryable: Boolean(normalized.retryable)
              },
              'AI provider attempt failed'
            );

            // Stop immediately if caller aborted, partial tokens were already emitted, error is non-retryable, or retries exhausted
            if (signal?.aborted || normalized.callerAborted || normalized.partialOutput || !normalized.retryable || attempt >= boundedMaxRetries) {
              break;
            }

            metricsRegistry?.recordAIRetry?.(providerId);

            const delayMs = computeBackoffMs(attempt, {
              baseBackoffMs,
              maxBackoffMs,
              retryAfterMs: normalized.retryAfterMs,
              jitterRatio: normalized.retryAfterMs != null ? 0 : 0.2
            });
            log.info(
              {
                event: 'ai_provider_retry_scheduled',
                provider: providerId,
                retryAttempt: attempt + 1,
                delayMs,
                errorCode: normalized.code
              },
              'Scheduling AI provider retry'
            );
            await sleep(delayMs, signal);
          }
        }

        if (candidateError) {
          circuitBreaker.recordFailure(providerId, candidateError);
          discoveryRegistry?.recordRuntimeFailure?.(providerId, candidateError);
          if (!firstFailedProvider) {
            firstFailedProvider = providerId;
          }
          lastError = candidateError;

          // Never fall back to another provider if caller aborted or partial chunks were already sent
          if (signal?.aborted || candidateError.callerAborted || candidateError.partialOutput) {
            throw candidateError;
          }
        }
      }

      throw lastError || createAIError('router', 'All eligible AI providers failed to generate a response.');
    }
  };
}

export const modelRouter = createModelRouter();
export default modelRouter;
