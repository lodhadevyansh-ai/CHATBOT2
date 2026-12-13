import crypto from 'crypto';
import { MemoryRepo } from '../repositories/MemoryRepo.js';
import { isMongoConnected } from '../db/mongo.js';
import { config } from '../config/index.js';
import { jsonReadFallback } from '../db/jsonFallback.js';
import { extractStructuredMemories } from '../ai/memoryExtractor.js';

export const MEMORY_PAGINATION_DEFAULTS = Object.freeze({
  defaultPage: 1,
  defaultLimit: 20,
  maxLimit: 50
});

function formatMemoryDoc(d, storage = 'MongoDB') {
  if (!d) return null;
  return {
    id: d._id ? d._id.toString() : d.id,
    userId: d.userId,
    key: d.key,
    value: d.value,
    category: d.category || 'fact',
    rawText: d.rawText || '',
    source: d.source || 'extracted',
    confidence: typeof d.confidence === 'number' && Number.isFinite(d.confidence) ? d.confidence : 1,
    lastUsedAt: d.lastUsedAt ?? null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    storage
  };
}

/**
 * Fetch all memories stored for a user (MongoDB primary; optional read-only JSON fallback if configured)
 */
export async function getUserMemories(userId) {
  if (!userId) return [];

  if (isMongoConnected()) {
    const docs = await MemoryRepo.listByUser(String(userId));
    return docs.map((d) => formatMemoryDoc(d, 'MongoDB'));
  }

  if (config.jsonReadFallback) {
    const localMemories = jsonReadFallback.getMemoriesByUser(String(userId));
    return localMemories.map((m) => formatMemoryDoc(m, 'JSON Read-Only Fallback'));
  }

  return [];
}

/**
 * Fetch paginated memories for a user at the database level (Phase 3.3).
 */
export async function getUserMemoriesPaginated(
  userId,
  { page = MEMORY_PAGINATION_DEFAULTS.defaultPage, limit = MEMORY_PAGINATION_DEFAULTS.defaultLimit } = {}
) {
  const safePage = Math.max(1, Math.floor(Number(page) || MEMORY_PAGINATION_DEFAULTS.defaultPage));
  const safeLimit = Math.max(
    1,
    Math.min(MEMORY_PAGINATION_DEFAULTS.maxLimit, Math.floor(Number(limit) || MEMORY_PAGINATION_DEFAULTS.defaultLimit))
  );

  if (!userId) {
    return {
      memories: [],
      pagination: { page: safePage, limit: safeLimit, total: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false }
    };
  }

  if (isMongoConnected()) {
    const result = await MemoryRepo.listPaginatedByUser(String(userId), { page: safePage, limit: safeLimit });
    return {
      memories: result.items.map((d) => formatMemoryDoc(d, 'MongoDB')),
      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
        hasNextPage: result.hasNextPage,
        hasPrevPage: result.hasPrevPage
      }
    };
  }

  if (config.jsonReadFallback) {
    const all = jsonReadFallback.getMemoriesByUser(String(userId));
    const total = all.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    const start = (safePage - 1) * safeLimit;
    const slice = all.slice(start, start + safeLimit);
    return {
      memories: slice.map((m) => formatMemoryDoc(m, 'JSON Read-Only Fallback')),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1 && total > 0
      }
    };
  }

  return {
    memories: [],
    pagination: { page: safePage, limit: safeLimit, total: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false }
  };
}

/**
 * Update an existing memory's editable fields (value and/or category) for the authenticated owner.
 * Preserves protected fields (_id, userId, key, createdAt, source, confidence, lastUsedAt).
 */
export async function updateMemory(userId, memoryId, { value, category } = {}) {
  if (!userId || !memoryId) return null;
  if (!isMongoConnected()) {
    throw new Error('Database unavailable: cannot update memory.');
  }
  const updated = await MemoryRepo.updateByIdForUser(String(userId), memoryId, { value, category });
  return formatMemoryDoc(updated, 'MongoDB');
}

/**
 * Batch-updates lastUsedAt ONLY when memories are actually injected into chat context.
 */
export async function markMemoriesUsed(userId, memories = []) {
  if (!userId || !Array.isArray(memories) || memories.length === 0 || !isMongoConnected()) {
    return 0;
  }
  const ids = memories.map((m) => m?.id || m?._id).filter(Boolean);
  if (ids.length === 0) return 0;
  return MemoryRepo.touchLastUsed(String(userId), ids).catch(() => 0);
}

/**
 * Save or update a memory item in MongoDB (no dual-write to JSON).
 */
export async function saveMemory(
  userId,
  key,
  value,
  rawText = '',
  category = 'fact',
  { source = 'extracted', confidence = 1 } = {}
) {
  if (!userId || !key || !value) return null;

  if (!isMongoConnected()) {
    throw new Error('Database unavailable: cannot save memory.');
  }

  const cleanKey = String(key).trim().toLowerCase();
  const cleanValue = String(value).trim();

  const savedDoc = await MemoryRepo.upsertForUser(String(userId), {
    key: cleanKey,
    value: cleanValue,
    rawText: rawText || `User memory: ${cleanKey} = ${cleanValue}`,
    category: category || 'fact',
    source,
    confidence
  });

  return formatMemoryDoc(savedDoc, 'MongoDB');
}

/**
 * Delete a specific memory item by ID or key from MongoDB (no JSON writes).
 */
export async function deleteMemory(userId, memoryId) {
  if (!userId || !memoryId) return false;
  if (!isMongoConnected()) {
    throw new Error('Database unavailable: cannot delete memory.');
  }
  return MemoryRepo.deleteByIdForUser(String(userId), memoryId);
}

/**
 * Clear all memories for a user from MongoDB (no JSON writes).
 */
export async function clearUserMemories(userId) {
  if (!userId) return false;
  if (!isMongoConnected()) {
    throw new Error('Database unavailable: cannot clear memories.');
  }
  await MemoryRepo.clearForUser(String(userId));
  clearPendingMemories(String(userId));
  return true;
}

// --- Phase 3.2: Per-User Pending Memory Confirmation Store (never persisted until confirmed) ---
const PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_PER_USER = 20;
const pendingStoreByUser = new Map();

function prunePendingForUser(userId) {
  const key = String(userId);
  const list = pendingStoreByUser.get(key);
  if (!list) return [];
  const now = Date.now();
  const active = list.filter((entry) => now < entry.expiresAt);
  if (active.length === 0) {
    pendingStoreByUser.delete(key);
  } else {
    pendingStoreByUser.set(key, active);
  }
  return active;
}

function formatPendingForClient(entry) {
  return {
    id: entry.id,
    key: entry.key,
    value: entry.value,
    category: entry.category,
    confidence: entry.confidence,
    reason: entry.reason,
    requiresConfirmation: true,
    conflictWith: entry.conflictWith || null,
    createdAt: entry.createdAt
  };
}

export function stagePendingMemories(userId, candidates = [], rawText = '') {
  if (!userId || !Array.isArray(candidates) || candidates.length === 0) return [];
  const uid = String(userId);
  const current = prunePendingForUser(uid);
  const newlyStaged = [];

  for (const cand of candidates) {
    if (!cand?.key || !cand?.value) continue;
    const dup = current.find(
      (e) => e.key === cand.key && e.value.toLowerCase() === cand.value.toLowerCase()
    );
    if (dup) continue;

    const entry = {
      id: crypto.randomUUID(),
      userId: uid,
      key: cand.key,
      value: cand.value,
      category: cand.category || 'fact',
      confidence: typeof cand.confidence === 'number' ? cand.confidence : 0.7,
      reason: cand.reason || '',
      conflictWith: cand.conflictWith || null,
      rawText: rawText || '',
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + PENDING_TTL_MS
    };

    current.push(entry);
    newlyStaged.push(formatPendingForClient(entry));
  }

  while (current.length > MAX_PENDING_PER_USER) {
    current.shift();
  }
  if (current.length > 0) {
    pendingStoreByUser.set(uid, current);
  }
  return newlyStaged;
}

export function getPendingMemories(userId) {
  if (!userId) return [];
  return prunePendingForUser(String(userId)).map(formatPendingForClient);
}

export async function confirmPendingMemory(userId, candidateId) {
  if (!userId || !candidateId) return null;
  const uid = String(userId);
  const list = prunePendingForUser(uid);
  const idx = list.findIndex((e) => e.id === candidateId && e.userId === uid);
  if (idx === -1) return null;

  const [entry] = list.splice(idx, 1);
  if (list.length === 0) pendingStoreByUser.delete(uid);
  else pendingStoreByUser.set(uid, list);

  return saveMemory(uid, entry.key, entry.value, entry.rawText, entry.category, {
    source: 'user_confirmed',
    confidence: entry.confidence
  });
}

export function rejectPendingMemory(userId, candidateId) {
  if (!userId || !candidateId) return false;
  const uid = String(userId);
  const list = prunePendingForUser(uid);
  const idx = list.findIndex((e) => e.id === candidateId && e.userId === uid);
  if (idx === -1) return false;

  list.splice(idx, 1);
  if (list.length === 0) pendingStoreByUser.delete(uid);
  else pendingStoreByUser.set(uid, list);
  return true;
}

export function clearPendingMemories(userId = null) {
  if (userId) {
    pendingStoreByUser.delete(String(userId));
  } else {
    pendingStoreByUser.clear();
  }
}

/**
 * Phase 3.2: LLM-assisted structured memory extraction pipeline with pre-filter,
 * JSON schema validation, conflict protection, auto-persistence for high-confidence items,
 * and staging for low-confidence/conflicting items awaiting user confirmation.
 */
export async function extractMemoriesWithPipeline(
  prompt,
  userId,
  { history = [], existingMemories = null, requestedModel = 'auto', llmInvoke = null, signal = null } = {}
) {
  if (!prompt || typeof prompt !== 'string' || !userId) {
    return { savedMemories: [], pendingMemories: [], skipped: true, usedLLM: false };
  }

  const uid = String(userId);
  const currentMemories = Array.isArray(existingMemories)
    ? existingMemories
    : await getUserMemories(uid).catch(() => []);

  const extracted = await extractStructuredMemories({
    prompt,
    history,
    existingMemories: currentMemories,
    requestedModel,
    llmInvoke,
    signal
  });

  if (extracted.skipped) {
    return {
      savedMemories: [],
      pendingMemories: [],
      skipped: true,
      usedLLM: false
    };
  }

  const savedMemories = [];
  for (const item of extracted.autoPersist) {
    const saved = await saveMemory(uid, item.key, item.value, prompt.trim(), item.category, {
      source: 'extracted',
      confidence: item.confidence
    });
    if (saved) {
      savedMemories.push(saved);
    }
  }

  const pendingMemories = stagePendingMemories(uid, extracted.pendingConfirmation, prompt.trim());

  return {
    savedMemories,
    pendingMemories,
    skipped: false,
    usedLLM: extracted.usedLLM
  };
}

/**
 * Pure heuristic memory detector (Phase 3.1 test seam — exact same detection logic
 * as extractMemoriesFromPrompt without DB persistence side effects).
 */
export function detectMemoriesFromPrompt(prompt) {
  if (!prompt || typeof prompt !== 'string') return [];

  const text = prompt.trim();
  const detected = [];

  // 1. Name / Identity patterns: "My name is X", "I am X", "Call me X", "Name's X"
  const namePatterns = [
    /my name is\s+([A-Za-z0-9_\s'-]+?)(?=\s+and|\s+from|\s+living|\s+is|\s+a|\s+an|[.,!;\n]|$)/i,
    /call me\s+([A-Za-z0-9_\s'-]+?)(?=\s+and|\s+from|\s+living|\s+is|\s+a|\s+an|[.,!;\n]|$)/i,
    /i'm\s+([A-Za-z0-9_\s'-]+?)(?=\s+and|\s+from|\s+living|\s+a|\s+an|[.,!;\n]|$)/i,
    /i am\s+([A-Za-z0-9_\s'-]+?)(?=\s+and|\s+from|\s+living|\s+a|\s+an|[.,!;\n]|$)/i
  ];

  // Avoid matching common phrases like "i am fine", "i am happy", "i am testing"
  const stopNames = ['fine', 'good', 'happy', 'sad', 'ok', 'okay', 'ready', 'here', 'going', 'using', 'trying', 'building', 'testing', 'a', 'an', 'the'];

  for (const regex of namePatterns) {
    const match = text.match(regex);
    if (match && match[1]) {
      const val = match[1].trim();
      if (val.length >= 2 && val.length <= 40 && !stopNames.includes(val.toLowerCase())) {
        detected.push({ key: 'name', value: val, category: 'identity' });
        break;
      }
    }
  }

  // 2. Location patterns: "I live in X", "I am based in X", "I'm located in X", "I reside in X"
  const locPatterns = [
    /i live in\s+([A-Za-z0-9_\s,'-]+?)(?=[.,!;\n]|$)/i,
    /i am based in\s+([A-Za-z0-9_\s,'-]+?)(?=[.,!;\n]|$)/i,
    /i'm located in\s+([A-Za-z0-9_\s,'-]+?)(?=[.,!;\n]|$)/i,
    /my location is\s+([A-Za-z0-9_\s,'-]+?)(?=[.,!;\n]|$)/i,
    /i am from\s+([A-Za-z0-9_\s,'-]+?)(?=[.,!;\n]|$)/i
  ];

  for (const regex of locPatterns) {
    const match = text.match(regex);
    if (match && match[1]) {
      const val = match[1].trim();
      if (val.length >= 2 && val.length <= 50) {
        detected.push({ key: 'location', value: val, category: 'location' });
        break;
      }
    }
  }

  // 3. Favorites / Preferences: "My favorite X is Y"
  const favRegex = /my favorite\s+([A-Za-z0-9_\s-]+?)\s+is\s+([A-Za-z0-9_\s'-]+?)(?=[.,!;\n]|$)/gi;
  let favMatch;
  while ((favMatch = favRegex.exec(text)) !== null) {
    if (favMatch[1] && favMatch[2]) {
      const targetThing = favMatch[1].trim().toLowerCase().replace(/\s+/g, '_');
      const val = favMatch[2].trim();
      if (targetThing && val) {
        detected.push({ key: `favorite_${targetThing}`, value: val, category: 'preference' });
      }
    }
  }

  // 4. Profession / Occupation: "I work as a X", "My job is X", "I am a software engineer"
  const jobPatterns = [
    /i work as a[n]?\s+([A-Za-z0-9_\s-]+?)(?=[.,!;\n]|$)/i,
    /my job is\s+([A-Za-z0-9_\s-]+?)(?=[.,!;\n]|$)/i,
    /my profession is\s+([A-Za-z0-9_\s-]+?)(?=[.,!;\n]|$)/i
  ];

  for (const regex of jobPatterns) {
    const match = text.match(regex);
    if (match && match[1]) {
      const val = match[1].trim();
      if (val.length >= 2 && val.length <= 50) {
        detected.push({ key: 'occupation', value: val, category: 'identity' });
        break;
      }
    }
  }

  // 5. Explicit remember command: "Remember that X", "Remember: X", "Please remember X"
  const remPatterns = [
    /remember that\s+(.+?)(?=[.,!;\n]|$)/i,
    /remember:\s*(.+?)(?=[.,!;\n]|$)/i,
    /please remember\s+(.+?)(?=[.,!;\n]|$)/i,
    /remember\s+my\s+([A-Za-z0-9_\s]+?)\s+is\s+(.+?)(?=[.,!;\n]|$)/i
  ];

  for (const regex of remPatterns) {
    const match = text.match(regex);
    if (match) {
      if (match.length >= 3 && match[1] && match[2]) {
        const k = match[1].trim().toLowerCase().replace(/\s+/g, '_');
        const v = match[2].trim();
        detected.push({ key: k, value: v, category: 'custom' });
      } else if (match[1]) {
        const raw = match[1].trim();
        // Extract key from sentence or use general topic
        const keyName = raw.length > 25 ? `note_${Date.now().toString().slice(-4)}` : raw.split(/\s+/).slice(0, 3).join('_').toLowerCase();
        detected.push({ key: keyName, value: raw, category: 'custom' });
      }
    }
  }

  // 6. Generic "My <property> is <value>" patterns (e.g. "My birthday is June 5", "My dog is Max")
  const genericPropertyRegex = /my\s+([A-Za-z0-9_\s]+?)\s+is\s+([A-Za-z0-9_\s'-]+?)(?=[.,!;\n]|$)/gi;
  let propMatch;
  while ((propMatch = genericPropertyRegex.exec(text)) !== null) {
    if (propMatch[1] && propMatch[2]) {
      const rawProp = propMatch[1].trim().toLowerCase();
      const val = propMatch[2].trim();
      
      // Ignore if it's already captured or if prop is non-descriptive
      if (!['favorite', 'name', 'location', 'job'].some(sub => rawProp.includes(sub))) {
        if (rawProp.length <= 30 && val.length <= 60 && !stopNames.includes(val.toLowerCase())) {
          const cleanPropKey = rawProp.replace(/\s+/g, '_');
          detected.push({ key: cleanPropKey, value: val, category: 'fact' });
        }
      }
    }
  }

  // Deduplicate detected memories by key (first occurrence wins)
  const unique = [];
  const seenKeys = new Set();
  for (const item of detected) {
    if (!seenKeys.has(item.key)) {
      seenKeys.add(item.key);
      unique.push(item);
    }
  }
  return unique;
}

/**
 * General-Case NLP & Heuristic Memory Extractor
 * Automatically extracts facts, identity, preferences, locations, custom notes from prompt
 */
export async function extractMemoriesFromPrompt(prompt, userId) {
  if (!prompt || typeof prompt !== 'string' || !userId) return [];

  const text = prompt.trim();
  const detected = detectMemoriesFromPrompt(text);

  const savedMemories = [];
  for (const item of detected) {
    const saved = await saveMemory(userId, item.key, item.value, text, item.category);
    if (saved) {
      savedMemories.push(saved);
    }
  }

  return savedMemories;
}

/**
 * Format active memories into context block for LLM prompts
 */
export function formatMemoriesForContext(memories = []) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return '';
  }

  const lines = memories.map(m => `- ${m.key}: ${m.value} (${m.category || 'fact'})`);
  return `--- STORED USER MEMORIES (MONGODB DATABASE) ---
The AI has remembered the following facts about the user from previous turns:
${lines.join('\n')}
Use these facts naturally when responding to the user or when asked questions about the user!
--- END STORED USER MEMORIES ---`;
}
