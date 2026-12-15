import mongoose from 'mongoose';
import ToolExecutionLog from '../models/ToolExecutionLog.js';
import { isMongoConnected } from '../db/mongo.js';

/**
 * Phase 4.4: ToolExecutionLog Repository
 *
 * All reads are strictly scoped to the authenticated user's `userId`.
 * Writes are sanitized and fail-safe when MongoDB is unavailable.
 */

function toObjectIdOrNull(val) {
  if (!val) return null;
  if (val instanceof mongoose.Types.ObjectId) return val;
  if (typeof val === 'string' && mongoose.Types.ObjectId.isValid(val)) {
    return new mongoose.Types.ObjectId(val);
  }
  return null;
}

function normalizeLogDoc(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    executionId: String(entry.executionId || '').slice(0, 128),
    userId: entry.isGuest ? null : toObjectIdOrNull(entry.userId),
    isGuest: Boolean(entry.isGuest || !entry.userId),
    conversationId: toObjectIdOrNull(entry.conversationId),
    toolName: String(entry.toolName || 'unknown').slice(0, 100),
    toolCallId: String(entry.toolCallId || '').slice(0, 128),
    provider: entry.provider ? String(entry.provider).slice(0, 64) : null,
    model: entry.model ? String(entry.model).slice(0, 128) : null,
    status: entry.status || 'failed',
    startedAt: entry.startedAt instanceof Date ? entry.startedAt : new Date(entry.startedAt || Date.now()),
    completedAt: entry.completedAt ? (entry.completedAt instanceof Date ? entry.completedAt : new Date(entry.completedAt)) : null,
    durationMs: typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : null,
    argsSummary: String(entry.argsSummary || '').slice(0, 500),
    resultSummary: String(entry.resultSummary || '').slice(0, 500),
    errorCategory: entry.errorCategory ? String(entry.errorCategory).slice(0, 100) : null,
    terminationReason: entry.terminationReason ? String(entry.terminationReason).slice(0, 100) : null
  };
}

export const ToolExecutionLogRepo = {
  async recordMany(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const docs = entries.map(normalizeLogDoc).filter(Boolean);
    if (docs.length === 0 || !isMongoConnected()) return [];
    try {
      return await ToolExecutionLog.insertMany(docs, { ordered: false });
    } catch (err) {
      console.warn('[ToolExecutionLogRepo] Failed to persist audit logs:', err?.code || err?.message || 'ERROR');
      return [];
    }
  },

  async findByExecutionIdForUser(executionId, userId) {
    const uid = toObjectIdOrNull(userId);
    if (!uid || !executionId || typeof executionId !== 'string' || !isMongoConnected()) {
      return [];
    }
    return ToolExecutionLog.find({
      executionId: executionId.trim(),
      userId: uid
    })
      .sort({ startedAt: 1 })
      .lean();
  },

  async findRecentForUser(userId, { limit = 50 } = {}) {
    const uid = toObjectIdOrNull(userId);
    if (!uid || !isMongoConnected()) return [];
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return ToolExecutionLog.find({ userId: uid })
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .lean();
  },

  async deleteAllForUser(userId, options = {}) {
    const uid = toObjectIdOrNull(userId);
    if (!uid || !isMongoConnected()) return { deletedCount: 0 };
    return ToolExecutionLog.deleteMany({ userId: uid }, options);
  }
};

export default ToolExecutionLogRepo;
