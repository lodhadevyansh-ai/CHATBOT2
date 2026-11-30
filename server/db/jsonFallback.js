import fs from 'fs';
import path from 'path';
import { config } from '../config/index.js';

/**
 * Strictly READ-ONLY JSON fallback reader for controlled transition periods.
 * Never creates or writes to any JSON file. Only active when JSON_READ_FALLBACK=true.
 */
function readJsonReadOnly(filePath, fallbackValue) {
  try {
    if (!fs.existsSync(filePath)) return fallbackValue;
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return fallbackValue;
  }
}

export function readLegacyDb() {
  return readJsonReadOnly(path.join(config.dataDir, 'db.json'), {
    users: [],
    conversations: [],
    memories: [],
    chatHistory: {}
  });
}

export function readLegacyAnalytics() {
  return readJsonReadOnly(path.join(config.dataDir, 'analytics.json'), null);
}

export const jsonReadFallback = {
  findUserById(id) {
    if (!id) return null;
    const data = readLegacyDb();
    return (data.users || []).find((u) => u && u.id === id) || null;
  },

  getConversationsByUser(userId, searchQuery = '') {
    const data = readLegacyDb();
    let list = (data.conversations || []).filter((c) => c && c.userId === userId);
    if (searchQuery && searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      list = list.filter(
        (c) =>
          (c.title && c.title.toLowerCase().includes(q)) ||
          (Array.isArray(c.messages) &&
            c.messages.some(
              (m) =>
                (m.question && m.question.toLowerCase().includes(q)) ||
                (m.answer && m.answer.toLowerCase().includes(q))
            ))
      );
    }
    return list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  },

  getConversationById(convId, userId) {
    const data = readLegacyDb();
    return (data.conversations || []).find((c) => c && c.id === convId && c.userId === userId) || null;
  },

  getMemoriesByUser(userId) {
    const data = readLegacyDb();
    return (data.memories || []).filter((m) => m && m.userId === userId);
  }
};
