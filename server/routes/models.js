import express from 'express';
import { config } from '../config/index.js';
import { providerRegistry } from '../ai/providerRegistry.js';
import { modelDiscoveryRegistry } from '../ai/modelDiscovery.js';
import { modelRouter } from '../ai/modelRouter.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';

const router = express.Router();

const PROVIDER_DISPLAY_FALLBACKS = Object.freeze({
  gemini: { label: 'Google Gemini', subtitle: 'Fast multimodal & live search' },
  openai: { label: 'OpenAI', subtitle: 'Reliable reasoning & vision' },
  groq: { label: 'Groq', subtitle: 'Ultra-fast LPU inference' },
  openrouter: { label: 'OpenRouter', subtitle: 'Multi-provider model gateway' }
});

/**
 * Builds the static fallback catalog from models.json + registered provider adapters
 * (used in unit tests / explicit static mode without external API calls).
 */
export function buildModelsCatalog({
  modelConfig = config.ai.modelConfig,
  registry = providerRegistry,
  circuitSnapshot = null
} = {}) {
  const providers = [];
  const entries = Object.entries(modelConfig || {});

  for (const [providerId, cfg] of entries) {
    if (!cfg || typeof cfg !== 'object') continue;
    const registeredProvider = registry?.get?.(providerId);
    if (!registeredProvider) continue;

    const configured =
      typeof registeredProvider.isConfigured === 'function'
        ? Boolean(registeredProvider.isConfigured())
        : true;

    const circuitState = circuitSnapshot?.[providerId]?.state || 'closed';
    const isCircuitOpen = circuitState === 'open';
    const available = configured && !isCircuitOpen;
    const status = !configured
      ? 'provider_not_configured'
      : isCircuitOpen
        ? 'temporarily_unavailable'
        : 'available';
    const availabilityReason = !configured
      ? 'API key not configured'
      : isCircuitOpen
        ? 'Provider temporarily unavailable due to recent errors'
        : null;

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
      tools: Boolean(caps.tools),
      streaming: Boolean(caps.streaming)
    };

    const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
    const modelLabels = cfg.modelLabels && typeof cfg.modelLabels === 'object' ? cfg.modelLabels : {};
    const defaultModel = typeof cfg.defaultModel === 'string' ? cfg.defaultModel : rawModels[0] || null;
    const maxContextTokens = typeof cfg.maxContextTokens === 'number' ? cfg.maxContextTokens : null;

    const seenModelIds = new Set();
    const models = [];
    for (const rawId of rawModels) {
      if (typeof rawId !== 'string') continue;
      const modelId = rawId.trim();
      if (!modelId) continue;
      const normKey = modelId.toLowerCase();
      if (seenModelIds.has(normKey)) continue;
      seenModelIds.add(normKey);

      models.push({
        id: modelId,
        label: modelLabels[modelId] || modelId,
        provider: providerId,
        providerId,
        description: cfg.subtitle || fallbackDisplay.subtitle || '',
        isDefault: modelId === defaultModel,
        available,
        status,
        availabilityReason,
        maxContextTokens,
        capabilities: { ...verifiedCapabilities }
      });
    }

    providers.push({
      id: providerId,
      label: cfg.label || fallbackDisplay.label,
      subtitle: cfg.subtitle || fallbackDisplay.subtitle,
      available,
      configured,
      status,
      statusMessage: availabilityReason,
      availabilityReason,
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

export function createModelsRouter({
  discovery = modelDiscoveryRegistry,
  routerInstance = modelRouter
} = {}) {
  const r = express.Router();

  // GET /api/models — Returns ONLY live-validated models in dev/prod (static in NODE_ENV=test)
  r.get('/', async (req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=30');
    const useStatic =
      process.env.NODE_ENV === 'test' ||
      String(process.env.MODEL_DISCOVERY_MODE || '').toLowerCase() === 'static';

    if (useStatic) {
      const circuitSnapshot = routerInstance?.circuitBreaker?.getSnapshot?.() || null;
      return res.json(buildModelsCatalog({ circuitSnapshot }));
    }

    try {
      const snapshot = await discovery.refreshAll({ force: false });
      return res.json(snapshot);
    } catch {
      return res.json(discovery.getSnapshot());
    }
  });

  // GET /api/models/diagnostics — Admin-only sanitized provider diagnostics (Part 11)
  r.get('/diagnostics', requireAuth, requireAdmin, (req, res) => {
    const diag = discovery.getAdminDiagnostics();
    const circuitStates = routerInstance?.circuitBreaker?.getSnapshot?.() || {};
    return res.json({
      ...diag,
      circuitBreakers: circuitStates
    });
  });

  // POST /api/models/refresh — Admin-only forced model discovery & validation refresh
  r.post('/refresh', requireAuth, requireAdmin, async (req, res) => {
    try {
      const catalog = await discovery.refreshAll({ force: true });
      const diagnostics = discovery.getAdminDiagnostics();
      return res.json({ catalog, diagnostics });
    } catch {
      return res.status(500).json({ error: 'Failed to refresh provider model catalogue.' });
    }
  });

  return r;
}

const defaultRouter = createModelsRouter();
router.use('/', defaultRouter);

export default router;
