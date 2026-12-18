/**
 * Dynamic Model Catalog Client & Selection Helpers (Phase 2.11 + Phase 6.5).
 *
 * Fetches GET /api/models from the backend (single source of truth) and provides
 * pure helpers for provider/model filtering, capability hints, availability checks,
 * localStorage preference persistence, selection validation, and request payload building.
 */

import { api } from '../api/client.js';

export const MODEL_SELECTION_STORAGE_KEY = 'chatbot_selected_model';

export function readStoredModelSelection(storage = undefined) {
  try {
    const store = storage !== undefined ? storage : globalThis?.localStorage;
    const raw = store?.getItem?.(MODEL_SELECTION_STORAGE_KEY);
    if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= 128) {
      return raw.trim();
    }
  } catch {
    // localStorage may be unavailable in restricted contexts
  }
  return 'auto';
}

export function saveModelSelection(selection, storage = undefined) {
  try {
    const store = storage !== undefined ? storage : globalThis?.localStorage;
    if (!store?.setItem) return;
    if (typeof selection === 'string' && selection.trim().length > 0 && selection.trim().length <= 128) {
      store.setItem(MODEL_SELECTION_STORAGE_KEY, selection.trim());
    }
  } catch {
    // Ignore storage quota/access errors
  }
}

export async function fetchModelsCatalog({
  url = '/api/models',
  fetchImpl = undefined,
  signal = null
} = {}) {
  let data;
  try {
    data = await api.get(url, {
      auth: false,
      headers: { Accept: 'application/json' },
      signal,
      ...(fetchImpl ? { fetchImpl } : {})
    });
  } catch (err) {
    if (err?.status > 0 && !/HTTP \d+/.test(err.message || '')) {
      const wrapped = new Error(`Failed to load models (HTTP ${err.status}).`);
      wrapped.status = err.status;
      wrapped.code = err.code;
      throw wrapped;
    }
    throw err;
  }
  if (!data || !Array.isArray(data.providers)) {
    throw new Error('Received an unexpected response from the models endpoint.');
  }

  return data;
}

/**
 * Returns true only when BOTH the provider and the specific model are available and selectable.
 */
export function isModelAvailable(provider, model) {
  if (!provider || !provider.available) return false;
  if (!model || typeof model !== 'object') return false;
  if (model.available === false) return false;
  if (model.status === 'unavailable' || model.status === 'validation_failed' || model.status === 'provider_not_configured' || model.status === 'temporarily_unavailable') {
    return false;
  }
  return true;
}

export function getAvailableProviders(catalog) {
  if (!catalog || !Array.isArray(catalog.providers)) return [];
  return catalog.providers.filter(
    (p) =>
      Boolean(p?.available) &&
      Array.isArray(p?.models) &&
      p.models.some((m) => isModelAvailable(p, m))
  );
}

export function getModelsForProvider(catalog, providerId) {
  if (!catalog || !Array.isArray(catalog.providers) || !providerId) return [];
  const provider = catalog.providers.find((p) => p.id === providerId);
  return Array.isArray(provider?.models) ? provider.models : [];
}

/**
 * Formats a known context window token count into a concise badge label (e.g. "128K ctx").
 * Returns null when unknown rather than guessing.
 */
export function formatContextWindowLabel(maxContextTokens) {
  if (typeof maxContextTokens !== 'number' || !Number.isFinite(maxContextTokens) || maxContextTokens < 1000) {
    return null;
  }
  if (maxContextTokens >= 1_000_000) {
    const m = maxContextTokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M ctx`;
  }
  return `${Math.floor(maxContextTokens / 1000)}K ctx`;
}

/**
 * Maps verified backend capability metadata into concise UI hints + an accessible tooltip.
 * Never infers capabilities from model names and hides unknown capabilities.
 */
export function formatModelCapabilities(model) {
  const caps = model?.capabilities && typeof model.capabilities === 'object' ? model.capabilities : {};
  const tags = [];
  const descriptions = [];

  if (caps.vision === true) {
    tags.push('Vision');
    descriptions.push('Image understanding');
  }
  if (caps.search === true || caps.searchGrounding === true) {
    tags.push('Search');
    descriptions.push('Web search grounding');
  }
  if (caps.tools === true) {
    tags.push('Tools');
    descriptions.push('Function calling');
  }
  if (caps.streaming === true) {
    tags.push('Stream');
    descriptions.push('Real-time streaming');
  }
  if (caps.reasoning === true) {
    tags.push('Reasoning');
    descriptions.push('Extended reasoning');
  }
  const ctxLabel = formatContextWindowLabel(model?.maxContextTokens);
  if (ctxLabel) {
    tags.push(ctxLabel);
    descriptions.push(`${model.maxContextTokens.toLocaleString()}-token context`);
  }

  const idPrefix = model?.id ? `Model ID: ${model.id}` : '';
  const capsSummary = descriptions.length > 0 ? `Capabilities: ${descriptions.join(', ')}` : 'Text generation';
  const tooltip = idPrefix ? `${idPrefix} — ${capsSummary}` : capsSummary;

  return { tags, tooltip };
}

export function getModelAvailabilityReason(provider, model = null) {
  if (model?.availabilityReason) return model.availabilityReason;
  if (provider?.availabilityReason) return provider.availabilityReason;
  if (provider?.statusMessage) return provider.statusMessage;
  if (provider?.status === 'provider_not_configured' || provider?.configured === false) {
    return 'API key not configured';
  }
  if (provider?.status === 'temporarily_unavailable') {
    return 'Temporarily unavailable';
  }
  if (model?.status === 'validation_failed') {
    return 'Model validation failed';
  }
  if (model?.status === 'unavailable' || model?.available === false) {
    return 'Model unavailable';
  }
  return null;
}

/**
 * Resolves display metadata and validity for the current selection ('auto', provider ID, or model ID).
 */
export function resolveSelectedModelMeta(catalog, selectedModel = 'auto') {
  const selection = typeof selectedModel === 'string' && selectedModel.trim() ? selectedModel.trim() : 'auto';
  const availableProviders = getAvailableProviders(catalog);

  if (selection === 'auto') {
    const autoMeta = catalog?.auto || {
      id: 'auto',
      label: 'Smart Auto AI',
      subtitle: 'Automatic capability-aware routing'
    };
    return {
      id: 'auto',
      label: autoMeta.label,
      subtitle: autoMeta.subtitle,
      providerId: 'auto',
      modelId: null,
      capabilities: null,
      isValid: availableProviders.length > 0
    };
  }

  if (catalog && Array.isArray(catalog.providers)) {
    for (const provider of catalog.providers) {
      if (provider.id === selection) {
        const defaultMod = (provider.models || []).find((m) => m.id === provider.defaultModel) || provider.models?.[0] || null;
        return {
          id: provider.id,
          label: provider.label || provider.id,
          subtitle: provider.subtitle || '',
          providerId: provider.id,
          modelId: provider.defaultModel || null,
          capabilities: defaultMod?.capabilities || provider.capabilities || null,
          isValid: Boolean(provider.available) && (!defaultMod || isModelAvailable(provider, defaultMod))
        };
      }
      const match = (provider.models || []).find((m) => m.id === selection);
      if (match) {
        return {
          id: match.id,
          label: match.label || match.id,
          subtitle: provider.label || provider.id,
          providerId: provider.id,
          modelId: match.id,
          capabilities: match.capabilities || provider.capabilities || null,
          isValid: isModelAvailable(provider, match)
        };
      }
    }
  }

  return {
    id: selection,
    label: selection,
    subtitle: 'Unavailable model',
    providerId: null,
    modelId: null,
    capabilities: null,
    isValid: false
  };
}

/**
 * Preserves current selection if still supported and available; otherwise falls back to 'auto'
 * (or returns null when zero models are available).
 */
export function pickValidSelection(catalog, currentSelection = 'auto') {
  const availableProviders = getAvailableProviders(catalog);
  if (availableProviders.length === 0) {
    return null;
  }

  const meta = resolveSelectedModelMeta(catalog, currentSelection);
  if (meta.isValid) {
    return meta.id;
  }

  return catalog?.defaultSelection || 'auto';
}

/**
 * Validates a previously stored selection against the newly loaded catalogue and
 * reports a clear fallback notice when a previously saved model is no longer available.
 */
export function reconcileStoredSelection(catalog, currentSelection = 'auto') {
  const normalizedCurrent =
    typeof currentSelection === 'string' && currentSelection.trim()
      ? currentSelection.trim()
      : 'auto';

  const validNext = pickValidSelection(catalog, normalizedCurrent);
  if (validNext === null) {
    return {
      selection: null,
      fallbackNotice: 'No AI models are currently available.'
    };
  }

  if (normalizedCurrent !== 'auto' && validNext !== normalizedCurrent) {
    return {
      selection: validNext,
      fallbackNotice: `Previously selected model "${normalizedCurrent}" is no longer available. Switched to Smart Auto AI.`
    };
  }

  return {
    selection: validNext,
    fallbackNotice: null
  };
}

/**
 * Builds the { model, provider } fields to send to /api/chat/generate or /api/chat/generate/stream.
 */
export function buildGenerationModelPayload(catalog, selectedModel = 'auto') {
  const meta = resolveSelectedModelMeta(catalog, selectedModel);
  if (!meta.providerId || meta.providerId === 'auto') {
    return { model: 'auto' };
  }
  if (meta.modelId && meta.id === meta.modelId) {
    return { model: meta.modelId, provider: meta.providerId };
  }
  return { model: meta.providerId, provider: meta.providerId };
}
