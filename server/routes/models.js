import express from 'express';
import { config } from '../config/index.js';
import { providerRegistry } from '../ai/providerRegistry.js';

const router = express.Router();

const PROVIDER_DISPLAY_FALLBACKS = Object.freeze({
  gemini: { label: 'Google Gemini', subtitle: 'Fast multimodal & live search' },
  openai: { label: 'OpenAI', subtitle: 'Reliable reasoning & vision' },
  groq: { label: 'Groq', subtitle: 'Ultra-fast LPU inference' },
  openrouter: { label: 'OpenRouter', subtitle: 'Open-weights model gateway' }
});

/**
 * Builds the dynamic provider/model catalog from the central models.json config
 * and registered provider adapters without making external API calls or exposing secrets.
 */
export function buildModelsCatalog({
  modelConfig = config.ai.modelConfig,
  registry = providerRegistry
} = {}) {
  const providers = [];
  const entries = Object.entries(modelConfig || {});

  for (const [providerId, cfg] of entries) {
    if (!cfg || typeof cfg !== 'object') continue;
    const registeredProvider = registry?.get?.(providerId);
    // Only expose providers that have a registered backend adapter
    if (!registeredProvider) continue;

    const available =
      typeof registeredProvider.isConfigured === 'function'
        ? Boolean(registeredProvider.isConfigured())
        : true;

    const fallbackDisplay = PROVIDER_DISPLAY_FALLBACKS[providerId] || {
      label: providerId,
      subtitle: ''
    };

    const caps = cfg.capabilities || {};
    const verifiedCapabilities = {
      text: true,
      vision: Boolean(caps.vision),
      search: Boolean(caps.search || caps.searchGrounding),
      longContext: Boolean(caps.longContext),
      streaming: Boolean(caps.streaming)
    };

    const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
    const modelLabels = cfg.modelLabels && typeof cfg.modelLabels === 'object' ? cfg.modelLabels : {};
    const defaultModel = typeof cfg.defaultModel === 'string' ? cfg.defaultModel : rawModels[0] || null;
    const maxContextTokens = typeof cfg.maxContextTokens === 'number' ? cfg.maxContextTokens : null;

    const models = rawModels
      .filter((id) => typeof id === 'string' && id.trim().length > 0)
      .map((modelId) => ({
        id: modelId,
        label: modelLabels[modelId] || modelId,
        providerId,
        isDefault: modelId === defaultModel,
        maxContextTokens,
        capabilities: { ...verifiedCapabilities }
      }));

    providers.push({
      id: providerId,
      label: cfg.label || fallbackDisplay.label,
      subtitle: cfg.subtitle || fallbackDisplay.subtitle,
      available,
      defaultModel,
      maxContextTokens,
      capabilities: verifiedCapabilities,
      models
    });
  }

  return {
    defaultSelection: 'auto',
    auto: {
      id: 'auto',
      label: 'Smart Auto AI',
      subtitle: 'Automatic capability-aware routing'
    },
    providers
  };
}

// GET /api/models - Returns supported AI providers, models, availability, and verified capabilities
router.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'private, max-age=30');
  res.json(buildModelsCatalog());
});

export default router;
