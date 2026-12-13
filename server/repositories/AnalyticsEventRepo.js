import mongoose from 'mongoose';
import AnalyticsEvent from '../models/AnalyticsEvent.js';

function toNullableNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Normalizes usage metadata without fabricating unavailable token counts.
 * Derives totalTokens ONLY when both promptTokens and completionTokens are valid numbers.
 */
export function normalizeAnalyticsUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const promptTokens = toNullableNonNegativeNumber(rawUsage.promptTokens ?? rawUsage.prompt);
  const completionTokens = toNullableNonNegativeNumber(rawUsage.completionTokens ?? rawUsage.completion);
  let totalTokens = toNullableNonNegativeNumber(rawUsage.totalTokens ?? rawUsage.total);

  if (totalTokens === null && promptTokens !== null && completionTokens !== null) {
    totalTokens = promptTokens + completionTokens;
  }

  if (promptTokens === null && completionTokens === null && totalTokens === null) {
    return null;
  }

  return { promptTokens, completionTokens, totalTokens };
}

export const AnalyticsEventRepo = {
  async record({
    userId = null,
    guestSessionId = null,
    conversationId = null,
    messageId = null,
    generationId = undefined,
    type,
    requestType = null,
    provider = null,
    model = null,
    fallbackFrom = null,
    usage = null,
    command = null,
    feature = null,
    language = null,
    latencyMs = null,
    status = 'ok'
  }) {
    const normalizedUsage = normalizeAnalyticsUsage(usage);
    const normalizedLatency = toNullableNonNegativeNumber(latencyMs);
    const normalizedGenId = typeof generationId === 'string' && generationId.trim() ? generationId.trim() : undefined;

    const payload = {
      userId,
      guestSessionId,
      conversationId,
      messageId,
      type,
      requestType,
      provider,
      model,
      fallbackFrom,
      usage: normalizedUsage,
      command,
      feature,
      language,
      latencyMs: normalizedLatency,
      status
    };

    if (normalizedGenId !== undefined) {
      payload.generationId = normalizedGenId;
    }

    try {
      const doc = await AnalyticsEvent.create(payload);
      return doc.toObject();
    } catch (err) {
      // Idempotent retry handling: duplicate generationId returns the existing event instead of double-counting
      if (normalizedGenId && (err?.code === 11000 || err?.code === '11000')) {
        const existing = await AnalyticsEvent.findOne({ generationId: normalizedGenId }).lean();
        if (existing) {
          return { ...existing, deduplicated: true };
        }
      }
      throw err;
    }
  },

  async findByGenerationId(generationId) {
    if (!generationId) return null;
    return AnalyticsEvent.findOne({ generationId: String(generationId) }).lean();
  },

  async queryByRange({ since = null, type = null, limit = 500 } = {}) {
    const filter = {};
    if (since instanceof Date) {
      filter.createdAt = mongoose.trusted({ $gte: since });
    }
    if (typeof type === 'string' && type) {
      filter.type = type;
    }
    return AnalyticsEvent.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  },

  async queryByUser(userId, { since = null, type = null, limit = 500 } = {}) {
    if (!userId) return [];
    const filter = { userId };
    if (since instanceof Date) {
      filter.createdAt = mongoose.trusted({ $gte: since });
    }
    if (typeof type === 'string' && type) {
      filter.type = type;
    }
    return AnalyticsEvent.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await AnalyticsEvent.deleteMany({ userId });
    return res.deletedCount;
  },

  async deleteAll() {
    const res = await AnalyticsEvent.deleteMany({});
    return res.deletedCount;
  }
};

export default AnalyticsEventRepo;
