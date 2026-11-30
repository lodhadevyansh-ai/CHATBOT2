import mongoose from 'mongoose';
import AnalyticsEvent from '../models/AnalyticsEvent.js';

export const AnalyticsEventRepo = {
  async record({
    userId = null,
    guestSessionId = null,
    type,
    provider = null,
    model = null,
    command = null,
    feature = null,
    language = null,
    latencyMs = null,
    status = 'ok'
  }) {
    const doc = await AnalyticsEvent.create({
      userId,
      guestSessionId,
      type,
      provider,
      model,
      command,
      feature,
      language,
      latencyMs,
      status
    });
    return doc.toObject();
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
