import Conversation from '../models/Conversation.js';

export const ConversationRepo = {
  async create(userId, { title = 'New Chat', legacyId } = {}, options = {}) {
    const payload = {
      userId,
      title: String(title || 'New Chat').trim() || 'New Chat',
      ...(legacyId ? { legacyId } : {})
    };
    if (options?.session) {
      const [doc] = await Conversation.create([payload], { session: options.session });
      return doc.toObject();
    }
    const doc = await Conversation.create(payload);
    return doc.toObject();
  },

  async findByIdForUser(conversationId, userId, options = {}) {
    if (!conversationId || !userId) return null;
    const query = Conversation.findOne({ _id: conversationId, userId });
    if (options?.session) query.session(options.session);
    return query.lean();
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

  async renameForUser(conversationId, userId, newTitle, options = {}) {
    if (!conversationId || !userId) return null;
    const cleanTitle = String(newTitle || '').trim() || 'Untitled Chat';
    return Conversation.findOneAndUpdate(
      { _id: conversationId, userId },
      { $set: { title: cleanTitle } },
      { returnDocument: 'after', runValidators: true, ...(options?.session ? { session: options.session } : {}) }
    ).lean();
  },

  async touchOnNewMessage(conversationId, userId, incrementBy = 1, options = {}) {
    if (!conversationId || !userId) return null;
    return Conversation.findOneAndUpdate(
      { _id: conversationId, userId },
      {
        $inc: { messageCount: incrementBy },
        $set: { lastMessageAt: new Date() }
      },
      { returnDocument: 'after', ...(options?.session ? { session: options.session } : {}) }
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
