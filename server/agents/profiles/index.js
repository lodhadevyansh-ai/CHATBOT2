import { toolRegistry as defaultToolRegistry } from '../../tools/registry.js';
import { codingProfile } from './codingProfile.js';
import { documentProfile } from './documentProfile.js';
import { researchProfile } from './researchProfile.js';

/**
 * Phase 4.5: Validated Agent Profile Registry
 *
 * Specialized agents are strictly declarative prompt + tool-set presets layered on
 * top of the single existing orchestrator (`runToolCallingLoop`) and Phase 4.4
 * execution controls.
 */

export const GENERAL_PROFILE_ID = 'general';

const PROFILE_ID_REGEX = /^[a-z][a-z0-9_-]{1,31}$/;

export const GENERAL_PROFILE_SUMMARY = Object.freeze({
  id: GENERAL_PROFILE_ID,
  name: 'General Chat',
  shortLabel: 'General',
  description: 'Balanced general-purpose assistant with all permitted tools.'
});

export const DEFAULT_SPECIALIZED_PROFILES = Object.freeze([
  codingProfile,
  documentProfile,
  researchProfile
]);

/**
 * Validates a single profile definition against the authoritative Phase 4.1 tool registry.
 */
export function validateAgentProfile(profile, { registry = defaultToolRegistry } = {}) {
  if (!profile || typeof profile !== 'object') {
    throw new Error('Agent profile must be an object.');
  }

  const id = typeof profile.id === 'string' ? profile.id.trim().toLowerCase() : '';
  if (!id || id === GENERAL_PROFILE_ID || !PROFILE_ID_REGEX.test(id)) {
    throw new Error(`Invalid agent profile ID "${profile.id}".`);
  }

  const name = typeof profile.name === 'string' ? profile.name.trim() : '';
  if (!name) {
    throw new Error(`Agent profile "${id}" must define a non-empty name.`);
  }

  const description = typeof profile.description === 'string' ? profile.description.trim() : '';
  if (!description) {
    throw new Error(`Agent profile "${id}" must define a non-empty description.`);
  }

  const systemInstructions = typeof profile.systemInstructions === 'string' ? profile.systemInstructions.trim() : '';
  if (!systemInstructions) {
    throw new Error(`Agent profile "${id}" must define non-empty systemInstructions.`);
  }

  if (!Array.isArray(profile.allowedTools)) {
    throw new Error(`Agent profile "${id}" must define an allowedTools array.`);
  }

  const seenTools = new Set();
  const normalizedTools = [];
  for (const rawTool of profile.allowedTools) {
    const toolName = typeof rawTool === 'string' ? rawTool.trim() : '';
    if (!toolName) {
      throw new Error(`Agent profile "${id}" contains an invalid empty tool reference.`);
    }
    if (!registry || typeof registry.has !== 'function' || !registry.has(toolName)) {
      throw new Error(`Agent profile "${id}" references unavailable/unregistered tool "${toolName}".`);
    }
    if (!seenTools.has(toolName)) {
      seenTools.add(toolName);
      normalizedTools.push(toolName);
    }
  }

  return Object.freeze({
    id,
    name,
    shortLabel: typeof profile.shortLabel === 'string' && profile.shortLabel.trim() ? profile.shortLabel.trim() : name,
    description,
    systemInstructions,
    allowedTools: Object.freeze(normalizedTools),
    capabilities: Object.freeze({ ...(profile.capabilities || {}) }),
    responsePreferences: Object.freeze({ ...(profile.responsePreferences || {}) })
  });
}

/**
 * Creates a validated, immutable agent profile registry bound to a tool registry.
 */
export function createAgentProfileRegistry(
  profiles = DEFAULT_SPECIALIZED_PROFILES,
  { registry = defaultToolRegistry } = {}
) {
  const byId = new Map();

  for (const rawProfile of profiles) {
    const validated = validateAgentProfile(rawProfile, { registry });
    if (byId.has(validated.id)) {
      throw new Error(`Duplicate agent profile ID "${validated.id}".`);
    }
    byId.set(validated.id, validated);
  }

  return Object.freeze({
    has(id) {
      if (typeof id !== 'string') return false;
      const key = id.trim().toLowerCase();
      return key === GENERAL_PROFILE_ID || byId.has(key);
    },

    get(id) {
      if (typeof id !== 'string') return null;
      const key = id.trim().toLowerCase();
      return byId.get(key) || null;
    },

    /**
     * Resolves a user-requested profile ID safely.
     * - Empty/omitted or `'general'` resolves to `{ ok: true, profileId: 'general', profile: null }`.
     * - Valid specialized ID resolves to `{ ok: true, profileId, profile }`.
     * - Unknown or invalid ID returns `{ ok: false, error }`.
     */
    resolve(rawId) {
      if (rawId === undefined || rawId === null || rawId === '') {
        return { ok: true, profileId: GENERAL_PROFILE_ID, profile: null };
      }
      if (typeof rawId !== 'string') {
        return { ok: false, error: 'agentProfile must be a string.' };
      }
      const key = rawId.trim().toLowerCase();
      if (!key || key === GENERAL_PROFILE_ID) {
        return { ok: true, profileId: GENERAL_PROFILE_ID, profile: null };
      }
      const found = byId.get(key);
      if (!found) {
        const validIds = [GENERAL_PROFILE_ID, ...Array.from(byId.keys())].join(', ');
        return {
          ok: false,
          error: `Unsupported agentProfile "${rawId}". Allowed profiles: ${validIds}.`
        };
      }
      return { ok: true, profileId: found.id, profile: found };
    },

    /**
     * Returns safe public metadata for all selectable profiles (including General Chat).
     * Never exposes raw internal system prompt text.
     */
    listPublic(permContext = null) {
      const permittedSet =
        permContext && registry && typeof registry.listForContext === 'function'
          ? new Set(registry.listForContext(permContext).map((t) => t.name))
          : null;

      const list = [
        {
          ...GENERAL_PROFILE_SUMMARY,
          toolCount: permittedSet ? permittedSet.size : (registry ? registry.list().length : 0)
        }
      ];

      for (const p of byId.values()) {
        const effectiveTools = permittedSet
          ? p.allowedTools.filter((t) => permittedSet.has(t))
          : [...p.allowedTools];
        list.push({
          id: p.id,
          name: p.name,
          shortLabel: p.shortLabel,
          description: p.description,
          allowedTools: effectiveTools,
          toolCount: effectiveTools.length,
          capabilities: p.capabilities
        });
      }

      return list;
    },

    listIds() {
      return [GENERAL_PROFILE_ID, ...Array.from(byId.keys())];
    }
  });
}

export const agentProfileRegistry = createAgentProfileRegistry(DEFAULT_SPECIALIZED_PROFILES, {
  registry: defaultToolRegistry
});

export { codingProfile, documentProfile, researchProfile };
export default agentProfileRegistry;
