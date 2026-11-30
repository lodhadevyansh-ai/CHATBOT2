import mongoose from 'mongoose';
import PasswordResetToken from '../models/PasswordResetToken.js';

export const PasswordResetTokenRepo = {
  async create({ userId, tokenHash, expiresAt }) {
    const doc = await PasswordResetToken.create({
      userId,
      tokenHash,
      expiresAt,
      attempts: 0,
      usedAt: null
    });
    return doc.toObject();
  },

  async findActiveByUserId(userId) {
    if (!userId) return null;
    return PasswordResetToken.findOne({
      userId,
      usedAt: null,
      expiresAt: mongoose.trusted({ $gt: new Date() })
    })
      .sort({ createdAt: -1 })
      .lean();
  },

  async incrementAttempts(tokenId) {
    if (!tokenId) return null;
    return PasswordResetToken.findByIdAndUpdate(
      tokenId,
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' }
    ).lean();
  },

  async markUsed(tokenId) {
    if (!tokenId) return null;
    return PasswordResetToken.findByIdAndUpdate(
      tokenId,
      { $set: { usedAt: new Date() } },
      { returnDocument: 'after' }
    ).lean();
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await PasswordResetToken.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default PasswordResetTokenRepo;
