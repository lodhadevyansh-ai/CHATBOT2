import mongoose from 'mongoose';
import Message from '../models/Message.js';

function toNullableNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Normalizes message token usage into { prompt, completion, total } or null
 * without fabricating token counts when providers omit usage.
 */
export function normalizeMessageUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const prompt = toNullableNonNegativeNumber(rawUsage.prompt ?? rawUsage.promptTokens);
  const completion = toNullableNonNegativeNumber(rawUsage.completion ?? rawUsage.completionTokens);
  let total = toNullableNonNegativeNumber(rawUsage.total ?? rawUsage.totalTokens);

  if (total === null && prompt !== null && completion !== null) {
    total = prompt + completion;
  }

  if (prompt === null && completion === null && total === null) {
    return null;
  }

  return { prompt, completion, total };
}

export const MessageRepo = {
  async create(
    {
      conversationId,
      userId,
      role,
      content = '',
      attachmentIds = [],
      provider = null,
      model = null,
      fallbackFrom = null,
      generationId = undefined,
      latencyMs = null,
      usage = null,
      citations = undefined
    },
    options = {}
  ) {
    const payload = {
      conversationId,
      userId,
      role,
      content,
      attachmentIds,
      provider,
      model,
      fallbackFrom,
      latencyMs: toNullableNonNegativeNumber(latencyMs),
      usage: normalizeMessageUsage(usage)
    };

    if (typeof generationId === 'string' && generationId.trim()) {
      payload.generationId = generationId.trim();
    }

    if (Array.isArray(citations) && citations.length > 0) {
      payload.citations = citations;
    }

    if (options?.session) {
      const [doc] = await Message.create([payload], { session: options.session });
      return doc.toObject();
    }

    const doc = await Message.create(payload);
    return doc.toObject();
  },

  async findPairByGenerationIdForUser(generationId, userId, options = {}) {
    if (!generationId || !userId) return { userMessage: null, assistantMessage: null };
    const query = Message.find({ generationId, userId }).sort({ createdAt: 1 });
    if (options?.session) query.session(options.session);
    const docs = await query.lean();
    const userMessage = docs.find((d) => d.role === 'user') || null;
    const assistantMessage = docs.find((d) => d.role === 'assistant') || null;
    return { userMessage, assistantMessage };
  },

  async deleteByIdsForUser(ids, userId) {
    if (!Array.isArray(ids) || ids.length === 0 || !userId) return 0;
    const res = await Message.deleteMany({ _id: mongoose.trusted({ $in: ids }), userId });
    return res.deletedCount;
  },

  async listByConversationForUser(conversationId, userId, { limit = 200, skip = 0 } = {}) {
    if (!conversationId || !userId) return [];
    return Message.find({ conversationId, userId })
      .sort({ createdAt: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .lean();
  },

  /**
   * Owner-scoped deterministic truncation for edit-and-resend and regenerate:
   * deletes `fromMessageId` and all subsequent messages in the same conversation.
   */
  async deleteFromMessageForUser(conversationId, userId, fromMessageId) {
    if (!conversationId || !userId || !fromMessageId) {
      return { found: false, deletedCount: 0, remainingCount: 0 };
    }
    const ordered = await Message.find({ conversationId, userId })
      .sort({ createdAt: 1, _id: 1 })
      .select('_id')
      .lean();

    const targetIdStr = String(fromMessageId);
    const targetIdx = ordered.findIndex((doc) => doc._id.toString() === targetIdStr);
    if (targetIdx === -1) {
      return { found: false, deletedCount: 0, remainingCount: ordered.length };
    }

    const idsToDelete = ordered.slice(targetIdx).map((doc) => doc._id);
    const deletedCount = await this.deleteByIdsForUser(idsToDelete, userId);
    return {
      found: true,
      deletedCount,
      remainingCount: Math.max(0, ordered.length - deletedCount)
    };
  },

  async deleteByConversationForUser(conversationId, userId) {
    if (!conversationId || !userId) return 0;
    const res = await Message.deleteMany({ conversationId, userId });
    return res.deletedCount;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await Message.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default MessageRepo;
