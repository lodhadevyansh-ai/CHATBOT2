import Conversation from '../models/Conversation.js';

export const ConversationRepo = {
  async create(userId, { title = 'New Chat', legacyId } = {}) {
    const doc = await Conversation.create({
      userId,
      title: String(title || 'New Chat').trim() || 'New Chat',
      ...(legacyId ? { legacyId } : {})
    });
    return doc.toObject();
  },

  async findByIdForUser(conversationId, userId) {
    if (!conversationId || !userId) return null;
    return Conversation.findOne({ _id: conversationId, userId }).lean();
  },

  async listByUser(userId, { search = '', limit = 50, skip = 0 } = {}) {
    if (!userId) return [];
    const filter = { userId };
    if (typeof search === 'string' && search.trim()) {
      filter.$text = { $search: search.trim() };
    }
    return Conversation.find(filter)
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
  },

  async renameForUser(conversationId, userId, newTitle) {
    if (!conversationId || !userId) return null;
    const cleanTitle = String(newTitle || '').trim() || 'Untitled Chat';
    return Conversation.findOneAndUpdate(
      { _id: conversationId, userId },
      { $set: { title: cleanTitle } },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async touchOnNewMessage(conversationId, userId, incrementBy = 1) {
    if (!conversationId || !userId) return null;
    return Conversation.findOneAndUpdate(
      { _id: conversationId, userId },
      {
        $inc: { messageCount: incrementBy },
        $set: { lastMessageAt: new Date() }
      },
      { returnDocument: 'after' }
    ).lean();
  },

  async deleteForUser(conversationId, userId) {
    if (!conversationId || !userId) return false;
    const res = await Conversation.deleteOne({ _id: conversationId, userId });
    return res.deletedCount > 0;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await Conversation.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default ConversationRepo;
