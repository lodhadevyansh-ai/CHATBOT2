import mongoose from 'mongoose';
import Document from '../models/Document.js';
import { translateMongoError } from './errors.js';

export const DocumentRepo = {
  async create({ userId, attachmentId, filename, mimeType, size, status = 'uploaded' }) {
    try {
      const doc = await Document.create({
        userId,
        attachmentId,
        filename,
        mimeType,
        size,
        status
      });
      return doc.toObject();
    } catch (err) {
      throw translateMongoError(err);
    }
  },

  async findByIdForUser(documentId, userId) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return null;
    return Document.findOne({ _id: documentId, userId }).lean();
  },

  async listPaginatedByUser(userId, { page = 1, limit = 20, status } = {}) {
    if (!userId) {
      return {
        items: [],
        total: 0,
        page: 1,
        limit,
        totalPages: 0,
        hasMore: false,
        hasNextPage: false,
        hasPrevPage: false
      };
    }
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const skip = (safePage - 1) * safeLimit;
    const filter = status ? { userId, status } : { userId };

    const [items, total] = await Promise.all([
      Document.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      Document.countDocuments(filter)
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    return {
      items,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasMore: safePage < totalPages,
      hasNextPage: safePage < totalPages,
      hasPrevPage: safePage > 1 && total > 0
    };
  },

  async updateStatusForUser(documentId, userId, updates = {}) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return null;
    return Document.findOneAndUpdate(
      { _id: documentId, userId },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async deleteForUser(documentId, userId) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return false;
    const res = await Document.deleteOne({ _id: documentId, userId });
    return res.deletedCount > 0;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await Document.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default DocumentRepo;
