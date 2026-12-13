import mongoose from 'mongoose';
import Memory from '../models/Memory.js';
import { translateMongoError } from './errors.js';

export const MemoryRepo = {
  async listByUser(userId) {
    if (typeof userId !== 'string' || !userId) return [];
    return Memory.find({ userId }).sort({ updatedAt: -1, _id: -1 }).lean();
  },

  async listPaginatedByUser(userId, { page = 1, limit = 20 } = {}) {
    if (typeof userId !== 'string' || !userId) {
      return { items: [], total: 0, page: 1, limit, totalPages: 0, hasNextPage: false, hasPrevPage: false };
    }
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const skip = (safePage - 1) * safeLimit;

    const [items, total] = await Promise.all([
      Memory.find({ userId })
        .sort({ updatedAt: -1, _id: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      Memory.countDocuments({ userId })
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    return {
      items,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      hasNextPage: safePage < totalPages,
      hasPrevPage: safePage > 1 && total > 0
    };
  },

  async updateByIdForUser(userId, memoryId, { value, category } = {}) {
    if (typeof userId !== 'string' || !userId || !mongoose.Types.ObjectId.isValid(memoryId)) {
      return null;
    }

    const $set = {};
    if (typeof value === 'string') {
      $set.value = value.trim();
    }
    if (typeof category === 'string') {
      $set.category = category.trim();
    }
    if (Object.keys($set).length === 0) {
      return null;
    }

    try {
      return await Memory.findOneAndUpdate(
        { _id: memoryId, userId },
        { $set },
        { returnDocument: 'after', runValidators: true }
      ).lean();
    } catch (err) {
      throw translateMongoError(err);
    }
  },

  async upsertForUser(userId, { key, value, rawText = '', category = 'fact', source = 'extracted', confidence = 1 }) {
    if (typeof userId !== 'string' || !userId || !key || !value) return null;
    const cleanKey = String(key).trim().toLowerCase();
    const cleanValue = String(value).trim();

    try {
      return await Memory.findOneAndUpdate(
        { userId, key: cleanKey },
        {
          $set: {
            key: cleanKey,
            value: cleanValue,
            rawText: rawText || `User memory: ${cleanKey} = ${cleanValue}`,
            category: category || 'fact',
            source,
            confidence
          }
        },
        { upsert: true, returnDocument: 'after', runValidators: true }
      ).lean();
    } catch (err) {
      throw translateMongoError(err);
    }
  },

  async touchLastUsed(userId, memoryIds = []) {
    if (typeof userId !== 'string' || !userId || !Array.isArray(memoryIds) || memoryIds.length === 0) {
      return 0;
    }
    const res = await Memory.updateMany(
      { userId, _id: mongoose.trusted({ $in: memoryIds }) },
      { $set: { lastUsedAt: new Date() } }
    );
    return res.modifiedCount;
  },

  async deleteByIdForUser(userId, memoryIdOrKey) {
    if (typeof userId !== 'string' || !userId || !memoryIdOrKey) return false;
    const conditions = [{ key: String(memoryIdOrKey) }];
    if (mongoose.Types.ObjectId.isValid(memoryIdOrKey)) {
      conditions.push({ _id: memoryIdOrKey });
    }
    const res = await Memory.deleteOne({ userId, $or: conditions });
    return res.deletedCount > 0;
  },

  async clearForUser(userId) {
    if (typeof userId !== 'string' || !userId) return 0;
    const res = await Memory.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default MemoryRepo;
