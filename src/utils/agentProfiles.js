/**
 * Phase 4.5: Frontend Agent Profile Catalog & State Helpers
 */

export const DEFAULT_AGENT_PROFILE_ID = 'general';

export const DEFAULT_AGENT_PROFILES = Object.freeze([
  {
    id: 'general',
    name: 'General Chat',
    shortLabel: 'General',
    description: 'Balanced general-purpose assistant with all permitted tools.'
  },
  {
    id: 'coding',
    name: 'Coding Assistant',
    shortLabel: 'Coding',
    description: 'Programming, debugging, code review, and technical problem-solving.'
  },
  {
    id: 'document',
    name: 'Document Assistant',
    shortLabel: 'Document',
    description: 'Document analysis, summarization, extraction, and grounded question answering.'
  },
  {
    id: 'research',
    name: 'Research Assistant',
    shortLabel: 'Research',
    description: 'Evidence-based research, source comparison, and structured information synthesis.'
  }
]);

export function normalizeAgentProfileId(rawId, profiles = DEFAULT_AGENT_PROFILES) {
  if (typeof rawId !== 'string' || !rawId.trim()) return DEFAULT_AGENT_PROFILE_ID;
  const key = rawId.trim().toLowerCase();
  const validIds = new Set(
    (Array.isArray(profiles) && profiles.length > 0 ? profiles : DEFAULT_AGENT_PROFILES).map((p) => p.id)
  );
  return validIds.has(key) ? key : DEFAULT_AGENT_PROFILE_ID;
}

export function getAgentProfileBadge(profileId, profiles = DEFAULT_AGENT_PROFILES) {
  if (!profileId || profileId === DEFAULT_AGENT_PROFILE_ID) return null;
  const list = Array.isArray(profiles) && profiles.length > 0 ? profiles : DEFAULT_AGENT_PROFILES;
  const found = list.find((p) => p.id === profileId);
  if (!found) return null;
  return {
    id: found.id,
    label: found.name || found.shortLabel || found.id,
    shortLabel: found.shortLabel || found.name || found.id
  };
}

export async function fetchAgentProfiles({ token = null, signal = null, fetchImpl = globalThis.fetch } = {}) {
  const headers = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  try {
    const res = await fetchImpl('/api/chat/profiles', { headers, signal });
    if (!res.ok) return DEFAULT_AGENT_PROFILES;
    const data = await res.json();
    if (Array.isArray(data?.profiles) && data.profiles.length > 0) {
      return data.profiles;
    }
    return DEFAULT_AGENT_PROFILES;
  } catch {
    return DEFAULT_AGENT_PROFILES;
  }
}
