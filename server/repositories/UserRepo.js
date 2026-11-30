import User from '../models/User.js';
import { translateMongoError } from './errors.js';

export const UserRepo = {
  async create({ username, email, passwordHash, role = 'user', legacyId }) {
    try {
      const doc = await User.create({
        username: String(username).trim().toLowerCase(),
        email: String(email).trim().toLowerCase(),
        passwordHash,
        role,
        tokenVersion: 0,
        ...(legacyId ? { legacyId } : {})
      });
      return doc.toObject();
    } catch (err) {
      throw translateMongoError(err);
    }
  },

  async findById(id) {
    if (!id) return null;
    if (typeof id === 'string' && !/^[a-fA-F0-9]{24}$/.test(id)) {
      return User.findOne({ legacyId: id }).lean();
    }
    return User.findById(id).lean();
  },

  async findByLegacyId(legacyId) {
    if (typeof legacyId !== 'string' || !legacyId.trim()) return null;
    return User.findOne({ legacyId: legacyId.trim() }).lean();
  },

  async findByEmail(email) {
    if (typeof email !== 'string' || !email.trim()) return null;
    return User.findOne({ email: email.trim().toLowerCase() }).lean();
  },

  async findByUsername(username) {
    if (typeof username !== 'string' || !username.trim()) return null;
    return User.findOne({ username: username.trim().toLowerCase() }).lean();
  },

  async findByLoginIdentifier(identifier) {
    if (typeof identifier !== 'string' || !identifier.trim()) return null;
    const normalized = identifier.trim().toLowerCase();
    return User.findOne({
      $or: [{ email: normalized }, { username: normalized }]
    }).lean();
  },

  async updateLastLogin(userId) {
    if (!userId) return null;
    return User.findByIdAndUpdate(
      userId,
      { $set: { lastLoginAt: new Date() } },
      { returnDocument: 'after' }
    ).lean();
  },

  async updatePassword(userId, newPasswordHash) {
    if (!userId || !newPasswordHash) return null;
    return User.findByIdAndUpdate(
      userId,
      { $set: { passwordHash: newPasswordHash }, $inc: { tokenVersion: 1 } },
      { returnDocument: 'after' }
    ).lean();
  },

  async incrementTokenVersion(userId) {
    if (!userId) return null;
    return User.findByIdAndUpdate(
      userId,
      { $inc: { tokenVersion: 1 } },
      { returnDocument: 'after' }
    ).lean();
  },

  async deleteById(userId) {
    if (!userId) return false;
    const res = await User.deleteOne({ _id: userId });
    return res.deletedCount > 0;
  },

  async countAll() {
    return User.countDocuments();
  },

  async listSummary() {
    return User.find({}, { username: 1, email: 1, role: 1, createdAt: 1, lastLoginAt: 1 })
      .sort({ createdAt: -1 })
      .lean();
  }
};

export default UserRepo;
