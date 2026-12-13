import { createProviderError } from './providers/base.js';
import { geminiProvider } from './providers/gemini.js';
import { openaiProvider } from './providers/openai.js';
import { groqProvider } from './providers/groq.js';
import { openrouterProvider } from './providers/openrouter.js';

/**
 * Provider Registry (Phase 2.2)
 *
 * Central registry for AI provider adapters exposing the unified
 * generate({ system, messages, images, tools, stream, signal }) contract.
 * Keeps provider registration and lookup separate from provider implementations.
 */
export function createProviderRegistry() {
  const providers = new Map();

  return {
    register(provider) {
      if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) {
        throw new Error('Provider adapter must define a non-empty string "id".');
      }
      if (typeof provider.generate !== 'function') {
        throw new Error(`Provider "${provider.id}" must implement a generate() method.`);
      }
      const id = provider.id.trim().toLowerCase();
      if (providers.has(id)) {
        throw new Error(`Provider "${id}" is already registered.`);
      }
      providers.set(id, provider);
      return provider;
    },

    get(id) {
      if (typeof id !== 'string') return null;
      return providers.get(id.trim().toLowerCase()) || null;
    },

    has(id) {
      if (typeof id !== 'string') return false;
      return providers.has(id.trim().toLowerCase());
    },

    list() {
      return Array.from(providers.keys());
    },

    listConfigured() {
      return Array.from(providers.values()).filter((p) =>
        typeof p.isConfigured === 'function' ? p.isConfigured() : true
      );
    },

    supportsStreaming(providerId) {
      const normalizedId = typeof providerId === 'string' ? providerId.trim().toLowerCase() : '';
      const provider = providers.get(normalizedId);
      return Boolean(provider?.capabilities?.streaming);
    },

    async generate(providerId, request = {}) {
      const normalizedId = typeof providerId === 'string' ? providerId.trim().toLowerCase() : '';
      const provider = providers.get(normalizedId);
      if (!provider) {
        throw createProviderError(normalizedId || 'unknown', `Provider "${providerId}" is not registered.`, {
          code: 'PROVIDER_NOT_FOUND'
        });
      }
      if (typeof provider.isConfigured === 'function' && !provider.isConfigured()) {
        throw createProviderError(normalizedId, `Provider "${normalizedId}" is not configured.`, {
          code: 'NOT_CONFIGURED'
        });
      }
      return provider.generate(request);
    }
  };
}

export const providerRegistry = createProviderRegistry();
providerRegistry.register(geminiProvider);
providerRegistry.register(openaiProvider);
providerRegistry.register(groqProvider);
providerRegistry.register(openrouterProvider);

export default providerRegistry;
