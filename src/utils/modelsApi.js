/**
 * Dynamic Model Catalog Client & Selection Helpers (Phase 2.11).
 *
 * Fetches GET /api/models from the backend (single source of truth) and provides
 * pure helpers for provider/model filtering, selection validation, and request payload building.
 */

import { api } from '../api/client.js';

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

export function getAvailableProviders(catalog) {
  if (!catalog || !Array.isArray(catalog.providers)) return [];
  return catalog.providers.filter((p) => Boolean(p?.available) && Array.isArray(p?.models) && p.models.length > 0);
}

export function getModelsForProvider(catalog, providerId) {
  if (!catalog || !Array.isArray(catalog.providers) || !providerId) return [];
  const provider = catalog.providers.find((p) => p.id === providerId);
  return Array.isArray(provider?.models) ? provider.models : [];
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
      isValid: availableProviders.length > 0
    };
  }

  if (catalog && Array.isArray(catalog.providers)) {
    for (const provider of catalog.providers) {
      if (provider.id === selection) {
        return {
          id: provider.id,
          label: provider.label || provider.id,
          subtitle: provider.subtitle || '',
          providerId: provider.id,
          modelId: provider.defaultModel || null,
          isValid: Boolean(provider.available)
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
          isValid: Boolean(provider.available)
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
