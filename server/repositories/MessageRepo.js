import Message from '../models/Message.js';

export const MessageRepo = {
  async create({
    conversationId,
    userId,
    role,
    content = '',
    attachmentIds = [],
    provider = null,
    model = null,
    latencyMs = null,
    usage = { prompt: 0, completion: 0 }
  }) {
    const doc = await Message.create({
      conversationId,
      userId,
      role,
      content,
      attachmentIds,
      provider,
      model,
      latencyMs,
      usage
    });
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
