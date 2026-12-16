/**
 * Central Model Discovery, Live Validation & Registry Service
 *
 * Discovers available models from each provider's official API (Gemini, OpenAI,
 * Groq, OpenRouter), filters to chat/text-compatible models, runs a minimal real
 * generation probe for candidate models, and caches ONLY validated models.
 *
 * Never hardcodes unvalidated models as available when live discovery is active.
 * Never exposes API keys, Authorization headers, or raw provider error payloads.
 */

import { config } from '../config/index.js';
import { providerRegistry } from './providerRegistry.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';
import { redactSecret } from './providers/base.js';

export const MODEL_AVAILABILITY = Object.freeze({
  AVAILABLE: 'available',
  UNAVAILABLE: 'unavailable',
  VALIDATION_FAILED: 'validation_failed',
  PROVIDER_NOT_CONFIGURED: 'provider_not_configured',
  TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable'
});

export const PROVIDER_ORDER = Object.freeze(['gemini', 'openai', 'groq', 'openrouter']);

export const PROVIDER_DISPLAY = Object.freeze({
  gemini: { label: 'Google Gemini', subtitle: 'Fast multimodal & live search' },
  openai: { label: 'OpenAI', subtitle: 'Reliable reasoning & vision' },
  groq: { label: 'Groq', subtitle: 'Ultra-fast LPU inference' },
  openrouter: { label: 'OpenRouter', subtitle: 'Multi-provider model gateway' }
});

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_LIST_TIMEOUT_MS = 8000;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const DEFAULT_MAX_CANDIDATES_PER_PROVIDER = 6;

const GEMINI_EXCLUDED_PATTERNS = [
  /embedding/i,
  /^aqa$/i,
  /imagen/i,
  /image/i,
  /veo/i,
  /tts/i,
  /audio/i,
  /robotics/i,
  /bisect/i,
  /computer-use/i,
  /deep-research/i,
  /gemini-1\.0/i,
  /gemini-pro-vision/i
];

const OPENAI_EXCLUDED_PATTERNS = [
  /embedding/i,
  /whisper/i,
  /tts/i,
  /dall-e/i,
  /moderation/i,
  /realtime/i,
  /transcribe/i,
  /audio/i,
  /image/i,
  /search-preview/i,
  /instruct/i,
  /babbage/i,
  /davinci/i,
  /curie/i,
  /ada/i,
  /sora/i,
  /codex/i
];

const GROQ_EXCLUDED_PATTERNS = [
  /whisper/i,
  /tts/i,
  /playai/i,
  /guard/i,
  /safeguard/i,
  /embed/i,
  /orpheus/i,
  /distil-whisper/i
];

function sanitizeErrorMessage(err, secret = '') {
  const raw = typeof err?.message === 'string' && err.message.trim()
    ? err.message.trim()
    : 'Provider request failed.';
  const redacted = redactSecret(raw, secret)
    .replace(/\b(?:sk|gsk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bAQ\.[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer [REDACTED]');
  return redacted.split('\n')[0].slice(0, 220);
}

function classifyErrorCategory(err) {
  const status = err?.status || err?.statusCode || null;
  const code = String(err?.code || '').toUpperCase();
  if (status === 401 || status === 403 || code === 'AUTH_ERROR') return 'auth_error';
  if (status === 429 || code === 'RATE_LIMIT') return 'rate_limit';
  if (code === 'TIMEOUT' || code === 'ABORTED' || err?.name === 'AbortError') return 'timeout';
  if (status === 404 || code === 'INVALID_MODEL') return 'invalid_model';
  if (status && status >= 500) return 'provider_outage';
  return 'provider_error';
}

function formatModelDisplayName(providerId, modelId, rawName = '') {
  if (typeof rawName === 'string' && rawName.trim() && rawName.trim() !== modelId) {
    return rawName.trim();
  }
  const clean = String(modelId || '').replace(/^models\//, '');
  if (providerId === 'openrouter') {
    const parts = clean.split('/');
    const tail = parts[parts.length - 1] || clean;
    return tail
      .replace(/:free$/i, ' (Free)')
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return clean
    .replace(/[-_]+/g, ' ')
    .replace(/\bgpt\b/gi, 'GPT')
    .replace(/\bllm\b/gi, 'LLM')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function scoreGeminiCandidate(id) {
  let score = 0;
  if (/^gemini-3\./i.test(id)) score += 120;
  else if (/^gemini-2\.5-flash$/i.test(id)) score += 90;
  else if (/^gemini-2\.5-pro$/i.test(id)) score += 85;
  else if (/^gemini-2\.5-flash-lite$/i.test(id)) score += 80;
  else if (/^gemini-2\.0-flash$/i.test(id)) score += 75;
  else if (/flash/i.test(id)) score += 50;
  else if (/pro/i.test(id)) score += 45;
  if (/flash-lite/i.test(id)) score += 15;
  else if (/flash/i.test(id)) score += 10;
  if (/preview|exp|experimental/i.test(id)) score -= 25;
  if (/latest/i.test(id)) score -= 20;
  return score;
}

function scoreOpenAICandidate(id) {
  let score = 0;
  if (/^gpt-4o-mini$/i.test(id)) score += 100;
  else if (/^gpt-4\.1-mini$/i.test(id)) score += 98;
  else if (/^gpt-4\.1-nano$/i.test(id)) score += 94;
  else if (/^gpt-4o$/i.test(id)) score += 92;
  else if (/^gpt-4\.1$/i.test(id)) score += 90;
  else if (/^gpt-5-mini$/i.test(id)) score += 88;
  else if (/^gpt-5-nano$/i.test(id)) score += 86;
  else if (/^o4-mini$/i.test(id)) score += 82;
  else if (/^o3-mini$/i.test(id)) score += 78;
  else if (/^gpt-3\.5-turbo$/i.test(id)) score += 50;
  else if (/^gpt-/i.test(id)) score += 40;
  // Deprioritize dated snapshots when canonical alias exists
  if (/-\d{4}-\d{2}-\d{2}$/.test(id)) score -= 30;
  return score;
}

function scoreGroqCandidate(id) {
  let score = 0;
  if (/^llama-3\.3-70b-versatile$/i.test(id)) score += 100;
  else if (/^llama-3\.1-8b-instant$/i.test(id)) score += 95;
  else if (/^openai\/gpt-oss-120b$/i.test(id)) score += 90;
  else if (/^openai\/gpt-oss-20b$/i.test(id)) score += 85;
  else if (/^qwen\//i.test(id)) score += 75;
  else if (/^meta-llama\//i.test(id)) score += 70;
  else if (/llama/i.test(id)) score += 60;
  else if (/mixtral|gemma/i.test(id)) score += 55;
  if (/preview/i.test(id)) score -= 15;
  return score;
}

function scoreOpenRouterCandidate(m) {
  let score = 0;
  const id = String(m.id || '');
  const promptPrice = Number.parseFloat(m.pricing?.prompt ?? 'NaN');
  const completionPrice = Number.parseFloat(m.pricing?.completion ?? 'NaN');
  const isFree = id.endsWith(':free') || (promptPrice === 0 && completionPrice === 0);

  if (isFree) score += 80;
  else if (Number.isFinite(promptPrice) && promptPrice <= 0.000001) score += 60;

  if (/llama-3\.3-70b|llama-3\.1-8b|gemini-2|gpt-4o-mini|qwen|mistral|deepseek|gemma/i.test(id)) {
    score += 30;
  }
  if (/openrouter\/free|openrouter\/auto/i.test(id)) {
    score += 50;
  }
  return score;
}

async function doHttpGetJson(url, headers, timeoutMs, fetchImpl) {
  if (fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('LIST_TIMEOUT')), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      const data = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }
  const res = await fetchWithTimeout(url, { method: 'GET', headers }, timeoutMs);
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

/**
 * Provider-specific official model-listing adapters.
 */
export async function listProviderModelsRaw(providerId, apiKey, { timeoutMs = DEFAULT_LIST_TIMEOUT_MS, fetchImpl = null } = {}) {
  if (!apiKey) {
    const err = new Error(`${providerId} API key is not configured.`);
    err.code = 'NOT_CONFIGURED';
    throw err;
  }

  if (providerId === 'gemini') {
    const res = await doHttpGetJson(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
      { 'x-goog-api-key': apiKey, Accept: 'application/json' },
      timeoutMs,
      fetchImpl
    );
    if (!res.ok) {
      const err = new Error(res.data?.error?.message || `Gemini models API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const rawList = Array.isArray(res.data?.models) ? res.data.models : [];
    return rawList
      .filter((m) => {
        const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        if (!methods.includes('generateContent')) return false;
        const id = String(m.name || '').replace(/^models\//, '');
        if (!id || !/gemini/i.test(id)) return false;
        if (GEMINI_EXCLUDED_PATTERNS.some((re) => re.test(id))) return false;
        return true;
      })
      .map((m) => {
        const id = String(m.name || '').replace(/^models\//, '');
        return {
          provider: 'gemini',
          id,
          displayName: formatModelDisplayName('gemini', id, m.displayName),
          contextLength: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : 128000,
          supportsText: true,
          supportsStreaming: true,
          supportsTools: true,
          supportsVision: /gemini-(1\.5|2\.|3\.)/i.test(id),
          supportsSearch: true,
          pricing: null,
          _score: scoreGeminiCandidate(id)
        };
      })
      .sort((a, b) => b._score - a._score);
  }

  if (providerId === 'openai') {
    const res = await doHttpGetJson(
      'https://api.openai.com/v1/models',
      { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      timeoutMs,
      fetchImpl
    );
    if (!res.ok) {
      const err = new Error(res.data?.error?.message || `OpenAI models API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const rawList = Array.isArray(res.data?.data) ? res.data.data : [];
    return rawList
      .filter((m) => {
        const id = String(m?.id || '');
        if (!id) return false;
        if (!/^(gpt-|o1|o3|o4|chatgpt-)/i.test(id)) return false;
        if (OPENAI_EXCLUDED_PATTERNS.some((re) => re.test(id))) return false;
        return true;
      })
      .map((m) => {
        const id = String(m.id);
        return {
          provider: 'openai',
          id,
          displayName: formatModelDisplayName('openai', id),
          contextLength: /gpt-4o|gpt-4\.1|gpt-5|o3|o4/i.test(id) ? 128000 : 16385,
          supportsText: true,
          supportsStreaming: true,
          supportsTools: true,
          supportsVision: /gpt-4o|gpt-4\.1|gpt-5|o4/i.test(id),
          supportsSearch: false,
          pricing: null,
          _score: scoreOpenAICandidate(id)
        };
      })
      .sort((a, b) => b._score - a._score);
  }

  if (providerId === 'groq') {
    const res = await doHttpGetJson(
      'https://api.groq.com/openai/v1/models',
      { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      timeoutMs,
      fetchImpl
    );
    if (!res.ok) {
      const err = new Error(res.data?.error?.message || `Groq models API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const rawList = Array.isArray(res.data?.data) ? res.data.data : [];
    return rawList
      .filter((m) => {
        if (m?.active === false) return false;
        const id = String(m?.id || '');
        if (!id) return false;
        if (GROQ_EXCLUDED_PATTERNS.some((re) => re.test(id))) return false;
        return true;
      })
      .map((m) => {
        const id = String(m.id);
        return {
          provider: 'groq',
          id,
          displayName: formatModelDisplayName('groq', id),
          contextLength: typeof m.context_window === 'number' ? m.context_window : 32768,
          supportsText: true,
          supportsStreaming: true,
          supportsTools: true,
          supportsVision: /vision|scout|maverick/i.test(id),
          supportsSearch: false,
          pricing: null,
          _score: scoreGroqCandidate(id)
        };
      })
      .sort((a, b) => b._score - a._score);
  }

  if (providerId === 'openrouter') {
    const res = await doHttpGetJson(
      'https://openrouter.ai/api/v1/models',
      {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'HTTP-Referer': config.frontendUrl || 'http://localhost:5173',
        'X-Title': 'CHATBOT2'
      },
      timeoutMs,
      fetchImpl
    );
    if (!res.ok) {
      const err = new Error(res.data?.error?.message || `OpenRouter models API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const rawList = Array.isArray(res.data?.data) ? res.data.data : [];
    return rawList
      .filter((m) => {
        const id = String(m?.id || '');
        if (!id) return false;
        const modality = String(m?.architecture?.modality || '').toLowerCase();
        const inputMods = Array.isArray(m?.architecture?.input_modalities) ? m.architecture.input_modalities : [];
        const outputMods = Array.isArray(m?.architecture?.output_modalities) ? m.architecture.output_modalities : [];
        if (outputMods.length > 0 && !outputMods.includes('text')) return false;
        if (inputMods.length > 0 && !inputMods.includes('text')) return false;
        if (modality && !modality.includes('text')) return false;
        return true;
      })
      .map((m) => {
        const id = String(m.id);
        const inputMods = Array.isArray(m?.architecture?.input_modalities) ? m.architecture.input_modalities : [];
        const supportedParams = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
        return {
          provider: 'openrouter',
          id,
          displayName: formatModelDisplayName('openrouter', id, m.name),
          contextLength: typeof m.context_length === 'number' ? m.context_length : 32768,
          supportsText: true,
          supportsStreaming: true,
          supportsTools: supportedParams.includes('tools'),
          supportsVision: inputMods.includes('image'),
          supportsSearch: false,
          pricing: m.pricing
            ? {
                prompt: m.pricing.prompt ?? null,
                completion: m.pricing.completion ?? null
              }
            : null,
          _score: scoreOpenRouterCandidate(m)
        };
      })
      .sort((a, b) => b._score - a._score);
  }

  return [];
}

/**
 * Central Model Discovery & Validation Registry factory.
 */
export function createModelDiscoveryRegistry({
  registry = providerRegistry,
  getApiKeys = () => ({
    gemini: config.ai.geminiApiKey,
    openai: config.ai.openaiApiKey,
    groq: config.ai.groqApiKey,
    openrouter: config.ai.openrouterApiKey
  }),
  fetchImpl = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  maxCandidatesPerProvider = DEFAULT_MAX_CANDIDATES_PER_PROVIDER,
  nowFn = () => Date.now()
} = {}) {
  const providerStates = new Map();
  let lastRefreshAt = 0;
  let inFlightRefresh = null;

  function initUnconfiguredState(providerId) {
    return {
      provider: providerId,
      configured: false,
      reachable: false,
      discoverySucceeded: false,
      status: MODEL_AVAILABILITY.PROVIDER_NOT_CONFIGURED,
      validatedModels: [],
      failedModels: [],
      totalDiscoveredCount: 0,
      lastValidatedAt: null,
      lastErrorCategory: null,
      lastError: 'API key is not configured.',
      latencyMs: null,
      rateLimitIncidents: 0
    };
  }

  for (const pid of PROVIDER_ORDER) {
    providerStates.set(pid, initUnconfiguredState(pid));
  }

  async function probeCandidateModel(providerId, candidate, apiKey) {
    const adapter = registry?.get?.(providerId);
    if (!adapter) {
      return {
        ...candidate,
        status: MODEL_AVAILABILITY.UNAVAILABLE,
        lastValidatedAt: null,
        lastError: 'Provider adapter not registered.',
        latencyMs: null
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('VALIDATION_TIMEOUT')), probeTimeoutMs);
    const start = nowFn();
    try {
      const response = await adapter.generate({
        model: candidate.id,
        system: '',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 32,
        stream: false,
        signal: controller.signal
      });

      const latencyMs = Math.max(0, nowFn() - start);
      const text = typeof response?.text === 'string' ? response.text.trim() : '';
      if (!text) {
        return {
          provider: providerId,
          id: candidate.id,
          displayName: candidate.displayName,
          status: MODEL_AVAILABILITY.VALIDATION_FAILED,
          supportsText: true,
          supportsStreaming: Boolean(candidate.supportsStreaming),
          supportsTools: Boolean(candidate.supportsTools),
          supportsVision: Boolean(candidate.supportsVision),
          supportsSearch: Boolean(candidate.supportsSearch),
          contextLength: candidate.contextLength,
          pricing: candidate.pricing,
          lastValidatedAt: null,
          lastError: 'Validation probe returned empty text.',
          errorCategory: 'empty_response',
          latencyMs
        };
      }

      return {
        provider: providerId,
        id: candidate.id,
        displayName: candidate.displayName,
        status: MODEL_AVAILABILITY.AVAILABLE,
        supportsText: true,
        supportsStreaming: Boolean(candidate.supportsStreaming && adapter.capabilities?.streaming),
        supportsTools: Boolean(candidate.supportsTools && adapter.capabilities?.tools),
        supportsVision: Boolean(candidate.supportsVision && adapter.capabilities?.vision),
        supportsSearch: Boolean(candidate.supportsSearch && (adapter.capabilities?.search || adapter.capabilities?.searchGrounding)),
        contextLength: candidate.contextLength,
        pricing: candidate.pricing,
        lastValidatedAt: new Date(nowFn()).toISOString(),
        lastError: null,
        errorCategory: null,
        latencyMs
      };
    } catch (err) {
      const latencyMs = Math.max(0, nowFn() - start);
      const category = classifyErrorCategory(err);
      return {
        provider: providerId,
        id: candidate.id,
        displayName: candidate.displayName,
        status:
          category === 'rate_limit' || category === 'provider_outage'
            ? MODEL_AVAILABILITY.TEMPORARILY_UNAVAILABLE
            : MODEL_AVAILABILITY.VALIDATION_FAILED,
        supportsText: true,
        supportsStreaming: Boolean(candidate.supportsStreaming),
        supportsTools: Boolean(candidate.supportsTools),
        supportsVision: Boolean(candidate.supportsVision),
        supportsSearch: Boolean(candidate.supportsSearch),
        contextLength: candidate.contextLength,
        pricing: candidate.pricing,
        lastValidatedAt: null,
        lastError: sanitizeErrorMessage(err, apiKey),
        errorCategory: category,
        latencyMs
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshProvider(providerId) {
    const keys = getApiKeys() || {};
    const apiKey = typeof keys[providerId] === 'string' ? keys[providerId].trim() : '';

    if (!apiKey) {
      const unconf = initUnconfiguredState(providerId);
      providerStates.set(providerId, unconf);
      return unconf;
    }

    const startList = nowFn();
    let candidates = [];
    try {
      candidates = await listProviderModelsRaw(providerId, apiKey, {
        timeoutMs: listTimeoutMs,
        fetchImpl
      });
    } catch (err) {
      const prev = providerStates.get(providerId) || initUnconfiguredState(providerId);
      const category = classifyErrorCategory(err);
      const failedState = {
        provider: providerId,
        configured: true,
        reachable: false,
        discoverySucceeded: false,
        status:
          category === 'rate_limit' || category === 'provider_outage' || category === 'timeout'
            ? MODEL_AVAILABILITY.TEMPORARILY_UNAVAILABLE
            : MODEL_AVAILABILITY.VALIDATION_FAILED,
        validatedModels: [],
        failedModels: [],
        totalDiscoveredCount: 0,
        lastValidatedAt: prev.lastValidatedAt,
        lastErrorCategory: category,
        lastError: sanitizeErrorMessage(err, apiKey),
        latencyMs: Math.max(0, nowFn() - startList),
        rateLimitIncidents: prev.rateLimitIncidents + (category === 'rate_limit' ? 1 : 0)
      };
      providerStates.set(providerId, failedState);
      return failedState;
    }

    const listLatency = Math.max(0, nowFn() - startList);
    const shortlist = candidates.slice(0, maxCandidatesPerProvider);
    const validatedModels = [];
    const failedModels = [];
    let rateLimitsHit = 0;
    let firstFailureError = null;
    let firstFailureCategory = null;

    // Validate candidates sequentially per provider to avoid triggering burst 429s
    for (const candidate of shortlist) {
      const probed = await probeCandidateModel(providerId, candidate, apiKey);
      if (probed.status === MODEL_AVAILABILITY.AVAILABLE) {
        validatedModels.push(probed);
      } else {
        failedModels.push(probed);
        if (probed.errorCategory === 'rate_limit') rateLimitsHit += 1;
        if (!firstFailureError) {
          firstFailureError = probed.lastError;
          firstFailureCategory = probed.errorCategory;
        }
        // If auth failed on first model, no need to probe remaining models for this provider
        if (probed.errorCategory === 'auth_error') {
          break;
        }
      }
    }

    const prev = providerStates.get(providerId) || initUnconfiguredState(providerId);
    const hasValid = validatedModels.length > 0;
    const state = {
      provider: providerId,
      configured: true,
      reachable: true,
      discoverySucceeded: true,
      status: hasValid
        ? MODEL_AVAILABILITY.AVAILABLE
        : rateLimitsHit > 0
          ? MODEL_AVAILABILITY.TEMPORARILY_UNAVAILABLE
          : MODEL_AVAILABILITY.VALIDATION_FAILED,
      validatedModels,
      failedModels,
      totalDiscoveredCount: candidates.length,
      lastValidatedAt: hasValid ? new Date(nowFn()).toISOString() : prev.lastValidatedAt,
      lastErrorCategory: hasValid ? null : firstFailureCategory || (candidates.length === 0 ? 'empty_catalogue' : 'validation_failed'),
      lastError: hasValid
        ? null
        : firstFailureError || (candidates.length === 0 ? 'Provider returned no compatible text models.' : 'No candidate models passed generation validation.'),
      latencyMs: hasValid ? validatedModels[0].latencyMs : listLatency,
      rateLimitIncidents: prev.rateLimitIncidents + rateLimitsHit
    };

    providerStates.set(providerId, state);
    return state;
  }

  async function refreshAll({ force = false } = {}) {
    const now = nowFn();
    if (!force && lastRefreshAt > 0 && now - lastRefreshAt < cacheTtlMs) {
      return getSnapshot();
    }
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    inFlightRefresh = (async () => {
      try {
        await Promise.allSettled(PROVIDER_ORDER.map((pid) => refreshProvider(pid)));
        lastRefreshAt = nowFn();
        return getSnapshot();
      } finally {
        inFlightRefresh = null;
      }
    })();

    return inFlightRefresh;
  }

  function recordRuntimeFailure(providerId, err) {
    const state = providerStates.get(providerId);
    if (!state) return;
    const category = classifyErrorCategory(err);
    if (category === 'rate_limit') {
      state.rateLimitIncidents = (state.rateLimitIncidents || 0) + 1;
    }
    state.lastErrorCategory = category;
    state.lastError = sanitizeErrorMessage(err);
  }

  function isModelValidated(providerId, modelId) {
    const state = providerStates.get(providerId);
    if (!state || !Array.isArray(state.validatedModels)) return false;
    return state.validatedModels.some((m) => m.id === modelId && m.status === MODEL_AVAILABILITY.AVAILABLE);
  }

  function getValidatedModelIds(providerId) {
    const state = providerStates.get(providerId);
    if (!state || !Array.isArray(state.validatedModels)) return [];
    return state.validatedModels
      .filter((m) => m.status === MODEL_AVAILABILITY.AVAILABLE)
      .map((m) => m.id);
  }

  function getSnapshot() {
    const providers = PROVIDER_ORDER.map((pid) => {
      const state = providerStates.get(pid) || initUnconfiguredState(pid);
      const display = PROVIDER_DISPLAY[pid] || { label: pid, subtitle: '' };
      const models = state.validatedModels.map((m, idx) => ({
        id: m.id,
        label: m.displayName,
        providerId: pid,
        isDefault: idx === 0,
        status: m.status,
        maxContextTokens: m.contextLength || null,
        lastValidatedAt: m.lastValidatedAt,
        capabilities: {
          text: Boolean(m.supportsText),
          vision: Boolean(m.supportsVision),
          search: Boolean(m.supportsSearch),
          longContext: Boolean((m.contextLength || 0) >= 64000),
          streaming: Boolean(m.supportsStreaming),
          tools: Boolean(m.supportsTools)
        }
      }));

      return {
        id: pid,
        label: display.label,
        subtitle: display.subtitle,
        available: state.status === MODEL_AVAILABILITY.AVAILABLE && models.length > 0,
        configured: state.configured,
        status: state.status,
        statusMessage:
          state.status === MODEL_AVAILABILITY.PROVIDER_NOT_CONFIGURED
            ? 'API key not configured'
            : state.status === MODEL_AVAILABILITY.AVAILABLE
              ? null
              : state.lastError || 'No validated models available',
        defaultModel: models[0]?.id || null,
        maxContextTokens: models[0]?.maxContextTokens || null,
        capabilities: models[0]?.capabilities || {
          text: true,
          vision: false,
          search: false,
          longContext: false,
          streaming: false,
          tools: false
        },
        models
      };
    });

    return {
      defaultSelection: 'auto',
      discoveredAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,
      auto: {
        id: 'auto',
        label: 'Smart Auto AI',
        subtitle: 'Automatic capability-aware routing'
      },
      providers
    };
  }

  function getAdminDiagnostics() {
    return {
      refreshedAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,
      cacheTtlMs,
      providers: PROVIDER_ORDER.map((pid) => {
        const s = providerStates.get(pid) || initUnconfiguredState(pid);
        return {
          provider: pid,
          configured: s.configured,
          reachable: s.reachable,
          discoverySucceeded: s.discoverySucceeded,
          status: s.status,
          validatedModelCount: s.validatedModels.length,
          totalDiscoveredCount: s.totalDiscoveredCount,
          validatedModels: s.validatedModels.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            latencyMs: m.latencyMs,
            lastValidatedAt: m.lastValidatedAt,
            supportsStreaming: m.supportsStreaming,
            supportsTools: m.supportsTools,
            supportsVision: m.supportsVision
          })),
          failedModelCount: s.failedModels.length,
          lastValidatedAt: s.lastValidatedAt,
          lastErrorCategory: s.lastErrorCategory,
          lastError: s.lastError,
          latencyMs: s.latencyMs,
          rateLimitIncidents: s.rateLimitIncidents
        };
      })
    };
  }

  function hasRefreshed() {
    return lastRefreshAt > 0;
  }

  return {
    refreshAll,
    refreshProvider,
    getSnapshot,
    getAdminDiagnostics,
    isModelValidated,
    getValidatedModelIds,
    recordRuntimeFailure,
    hasRefreshed
  };
}

export const modelDiscoveryRegistry = createModelDiscoveryRegistry();

export default modelDiscoveryRegistry;
