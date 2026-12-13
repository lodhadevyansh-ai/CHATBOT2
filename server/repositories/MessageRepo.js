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
  async create({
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
    usage = null
  }) {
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

    const doc = await Message.create(payload);
    return doc.toObject();
  },

  async listByConversationForUser(conversationId, userId, { limit = 200, skip = 0 } = {}) {
    if (!conversationId || !userId) return [];
    return Message.find({ conversationId, userId })
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .lean();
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
