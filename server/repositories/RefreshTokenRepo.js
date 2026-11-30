import mongoose from 'mongoose';
import RefreshToken from '../models/RefreshToken.js';
import { translateMongoError } from './errors.js';

export const RefreshTokenRepo = {
  async create({ userId, tokenHash, expiresAt, userAgent = '' }) {
    try {
      const doc = await RefreshToken.create({
        userId,
        tokenHash,
        expiresAt,
        revokedAt: null,
        userAgent
      });
      return doc.toObject();
    } catch (err) {
      throw translateMongoError(err);
    }
  },

  async findActiveByHash(tokenHash) {
    if (typeof tokenHash !== 'string' || !tokenHash) return null;
    return RefreshToken.findOne({
      tokenHash,
      revokedAt: null,
      expiresAt: mongoose.trusted({ $gt: new Date() })
    }).lean();
  },

  async revokeByHash(tokenHash) {
    if (typeof tokenHash !== 'string' || !tokenHash) return false;
    const res = await RefreshToken.updateOne(
      { tokenHash, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    return res.modifiedCount > 0;
  },

  async revokeAllForUser(userId) {
    if (!userId) return 0;
    const res = await RefreshToken.updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    return res.modifiedCount;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await RefreshToken.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default RefreshTokenRepo;
