import { Readable } from 'stream';
import mongoose from 'mongoose';
import Attachment from '../models/Attachment.js';

function getAttachmentsBucket() {
  const db = mongoose.connection.db;
  if (!db) {
    throw new Error('MongoDB connection is not ready for GridFS attachment storage.');
  }
  return new mongoose.mongo.GridFSBucket(db, { bucketName: 'attachments' });
}

export const AttachmentRepo = {
  /**
   * Store binary bytes in MongoDB GridFS and persist only metadata + storageRef in Attachment.
   */
  async uploadAndCreate({ userId, name, mimeType = 'application/octet-stream', buffer, extractedText = '' }) {
    if (!Buffer.isBuffer(buffer)) {
      throw new TypeError('Attachment buffer must be a Node.js Buffer.');
    }

    const bucket = getAttachmentsBucket();
    const uploadStream = bucket.openUploadStream(name, {
      metadata: { userId: String(userId), mimeType }
    });

    await new Promise((resolve, reject) => {
      Readable.from(buffer)
        .pipe(uploadStream)
        .on('error', reject)
        .on('finish', resolve);
    });

    const doc = await Attachment.create({
      userId,
      name,
      mimeType,
      size: buffer.length,
      storageRef: uploadStream.id.toString(),
      storageBackend: 'gridfs',
      extractedText
    });

    return doc.toObject();
  },

  async findByIdForUser(attachmentId, userId) {
    if (!attachmentId || !userId) return null;
    return Attachment.findOne({ _id: attachmentId, userId }).lean();
  },

  async findByIdsForUser(attachmentIds = [], userId) {
    if (!userId || !Array.isArray(attachmentIds) || attachmentIds.length === 0) return [];
    const uniqueObjectIds = [];
    const seen = new Set();
    for (const rawId of attachmentIds) {
      const str = String(rawId || '').trim();
      if (!str || seen.has(str) || !mongoose.Types.ObjectId.isValid(str)) continue;
      seen.add(str);
      uniqueObjectIds.push(new mongoose.Types.ObjectId(str));
    }
    if (uniqueObjectIds.length === 0) return [];
    return Attachment.find({
      _id: mongoose.trusted({ $in: uniqueObjectIds }),
      userId
    })
      .select('_id name mimeType size')
      .lean();
  },

  async readBytesForUser(attachmentId, userId) {
    const meta = await this.findByIdForUser(attachmentId, userId);
    if (!meta) return null;

    const bucket = getAttachmentsBucket();
    const fileId = new mongoose.Types.ObjectId(meta.storageRef);
    const chunks = [];

    await new Promise((resolve, reject) => {
      bucket
        .openDownloadStream(fileId)
        .on('data', (chunk) => chunks.push(chunk))
        .on('error', reject)
        .on('end', resolve);
    });

    return { metadata: meta, buffer: Buffer.concat(chunks) };
  },

  async listByUser(userId, { limit = 50, skip = 0 } = {}) {
    if (!userId) return [];
    return Attachment.find({ userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
  },

  async deleteForUser(attachmentId, userId) {
    const meta = await this.findByIdForUser(attachmentId, userId);
    if (!meta) return false;

    const bucket = getAttachmentsBucket();
    try {
      await bucket.delete(new mongoose.Types.ObjectId(meta.storageRef));
    } catch {
      // Ignore if GridFS object was already removed
    }

    const res = await Attachment.deleteOne({ _id: attachmentId, userId });
    return res.deletedCount > 0;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const docs = await Attachment.find({ userId }, { storageRef: 1 }).lean();
    if (docs.length > 0) {
      const bucket = getAttachmentsBucket();
      for (const d of docs) {
        try {
          await bucket.delete(new mongoose.Types.ObjectId(d.storageRef));
        } catch {
          // Ignore already-deleted GridFS blobs
        }
      }
    }
    const res = await Attachment.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default AttachmentRepo;
