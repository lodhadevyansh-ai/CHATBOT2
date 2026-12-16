/**
 * Phase 5 (Stage 7): Safe One-Time localStorage -> Server Prompt Migration Helper
 *
 * Validates local prompts, sends them to POST /api/prompts/migrate, and ONLY marks
 * migration complete after server confirmation — never deletes local prompts on failure!
 */

export const PROMPT_MIGRATION_FLAG_PREFIX = 'chatbot_prompts_migrated_v1_';

export async function migrateLocalPromptsOnce({
  userId,
  token,
  storage = globalThis.localStorage,
  storageKey = 'chatbot_custom_prompts',
  fetchImpl = globalThis.fetch
} = {}) {
  if (!userId || !token || !storage) {
    return { migrated: false, reason: 'unauthenticated_or_no_storage' };
  }

  const flagKey = `${PROMPT_MIGRATION_FLAG_PREFIX}${userId}`;
  if (storage.getItem(flagKey) === 'true') {
    return { migrated: false, reason: 'already_migrated' };
  }

  const raw = storage.getItem(storageKey);
  if (!raw) {
    storage.setItem(flagKey, 'true');
    return { migrated: false, reason: 'no_local_prompts' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { migrated: false, reason: 'invalid_local_json' };
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    storage.setItem(flagKey, 'true');
    return { migrated: false, reason: 'empty_local_prompts' };
  }

  const validPrompts = parsed
    .filter((p) => p && typeof p === 'object' && typeof p.title === 'string' && typeof (p.content || p.prompt) === 'string')
    .map((p) => ({
      title: p.title.trim().slice(0, 120),
      content: String(p.content || p.prompt).trim().slice(0, 10000),
      description: typeof p.description === 'string' ? p.description.trim().slice(0, 400) : '',
      category: typeof p.category === 'string' ? p.category.trim().toLowerCase().slice(0, 50) : 'general',
      tags: Array.isArray(p.tags) ? p.tags.filter((t) => typeof t === 'string').slice(0, 15) : [],
      isFavorite: Boolean(p.isFavorite)
    }))
    .filter((p) => p.title && p.content)
    .slice(0, 100);

  if (validPrompts.length === 0) {
    return { migrated: false, reason: 'no_valid_local_prompts' };
  }

  try {
    const res = await fetchImpl('/api/prompts/migrate', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ prompts: validPrompts })
    });

    if (!res.ok) {
      // Never delete local prompts if server migration fails!
      return { migrated: false, reason: `server_error_${res.status}` };
    }

    const data = await res.json();
    // Mark complete only after confirmed server persistence
    storage.setItem(flagKey, 'true');
    return {
      migrated: true,
      imported: data?.imported || 0,
      skippedDuplicates: data?.skippedDuplicates || 0,
      rejected: data?.rejected || 0
    };
  } catch {
    return { migrated: false, reason: 'network_error' };
  }
}
