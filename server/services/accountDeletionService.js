import mongoose from 'mongoose';
import {
  UserRepo,
  ConversationRepo,
  MessageRepo,
  MemoryRepo,
  PasswordResetTokenRepo,
  RefreshTokenRepo,
  AnalyticsEventRepo
} from '../repositories/index.js';
import User from '../models/User.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Attachment from '../models/Attachment.js';
import Memory from '../models/Memory.js';
import PasswordResetToken from '../models/PasswordResetToken.js';
import RefreshToken from '../models/RefreshToken.js';
import AnalyticsEvent from '../models/AnalyticsEvent.js';

/**
 * Delete GridFS blobs for a list of storageRefs safely (idempotent on retries).
 */
async function deleteGridFSBlobs(storageRefs) {
  if (!Array.isArray(storageRefs) || storageRefs.length === 0 || !mongoose.connection.db) {
    return 0;
  }
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'attachments' });
  let deleted = 0;
  for (const ref of storageRefs) {
    try {
      await bucket.delete(new mongoose.Types.ObjectId(ref));
      deleted += 1;
    } catch {
      // Safe to retry: ignore blobs already removed
    }
  }
  return deleted;
}

/**
 * Central cascading account deletion service (Task 1E.3).
 *
 * Removes:
 * - User record
 * - Conversations
 * - Messages
 * - Attachment metadata AND corresponding GridFS binary blobs
 * - Memories (both ObjectId string and legacyId if present)
 * - PasswordResetTokens
 * - RefreshTokens
 * - User-linked AnalyticsEvents
 *
 * Uses a MongoDB transaction when supported (replica set / mongos) and falls back
 * to ordered, retry-safe cleanup on standalone MongoDB instances.
 */
export const AccountDeletionService = {
  async deleteAccount(userId) {
    if (!userId) {
      throw new Error('Authenticated userId is required for account deletion.');
    }

    const user = await UserRepo.findById(userId);
    const resolvedId = user ? user._id : (mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : null);
    const legacyId = user?.legacyId || null;

    if (!resolvedId) {
      return { deleted: false, alreadyDeleted: true, counts: {} };
    }

    const userIdStr = resolvedId.toString();

    // Collect GridFS storageRefs BEFORE removing Attachment metadata so no orphaned blobs remain
    const userAttachments = await Attachment.find({ userId: resolvedId }, { storageRef: 1 }).lean();
    const gridFsRefs = userAttachments.map((a) => a.storageRef).filter(Boolean);

    const counts = {
      attachments: 0,
      gridFsBlobs: 0,
      messages: 0,
      conversations: 0,
      memories: 0,
      passwordResetTokens: 0,
      refreshTokens: 0,
      analyticsEvents: 0,
      user: 0
    };

    let usedTransaction = false;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        counts.attachments = (await Attachment.deleteMany({ userId: resolvedId }, { session })).deletedCount;
        counts.messages = (await Message.deleteMany({ userId: resolvedId }, { session })).deletedCount;
        counts.conversations = (await Conversation.deleteMany({ userId: resolvedId }, { session })).deletedCount;
        const memKeys = legacyId ? [userIdStr, legacyId] : [userIdStr];
        counts.memories = (
          await Memory.deleteMany({ userId: mongoose.trusted({ $in: memKeys }) }, { session })
        ).deletedCount;
        counts.passwordResetTokens = (
          await PasswordResetToken.deleteMany({ userId: resolvedId }, { session })
        ).deletedCount;
        counts.refreshTokens = (await RefreshToken.deleteMany({ userId: resolvedId }, { session })).deletedCount;
        counts.analyticsEvents = (await AnalyticsEvent.deleteMany({ userId: resolvedId }, { session })).deletedCount;
        counts.user = (await User.deleteOne({ _id: resolvedId }, { session })).deletedCount;
      });
      usedTransaction = true;
    } catch (txErr) {
      // Standalone mongod does not support transactions (code 20 / IllegalOperation);
      // fall back cleanly to ordered, idempotent repository deletion.
      const isUnsupportedTx =
        txErr &&
        (txErr.code === 20 ||
          /Transaction numbers are only allowed on a replica set|does not support retryable writes/i.test(
            txErr.message || ''
          ));

      if (!isUnsupportedTx) {
        throw txErr;
      }

      counts.attachments = (await Attachment.deleteMany({ userId: resolvedId })).deletedCount;
      counts.messages = await MessageRepo.deleteAllForUser(resolvedId);
      counts.conversations = await ConversationRepo.deleteAllForUser(resolvedId);
      counts.memories = await MemoryRepo.clearForUser(userIdStr);
      if (legacyId) {
        counts.memories += await MemoryRepo.clearForUser(legacyId);
      }
      counts.passwordResetTokens = await PasswordResetTokenRepo.deleteAllForUser(resolvedId);
      counts.refreshTokens = await RefreshTokenRepo.deleteAllForUser(resolvedId);
      counts.analyticsEvents = await AnalyticsEventRepo.deleteAllForUser(resolvedId);
      counts.user = (await UserRepo.deleteById(resolvedId)) ? 1 : 0;
    } finally {
      await session.endSession();
    }

    // GridFS streams do not participate in MongoDB multi-doc transactions; delete blobs cleanly
    counts.gridFsBlobs = await deleteGridFSBlobs(gridFsRefs);

    return {
      deleted: counts.user > 0,
      alreadyDeleted: counts.user === 0,
      usedTransaction,
      counts
    };
  }
};

export default AccountDeletionService;
