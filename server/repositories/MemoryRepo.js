import mongoose from 'mongoose';
import Memory from '../models/Memory.js';
import { translateMongoError } from './errors.js';

export const MemoryRepo = {
  async listByUser(userId) {
    if (typeof userId !== 'string' || !userId) return [];
    return Memory.find({ userId }).sort({ updatedAt: -1 }).lean();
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
