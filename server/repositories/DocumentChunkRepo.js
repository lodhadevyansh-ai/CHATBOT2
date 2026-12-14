import mongoose from 'mongoose';
import DocumentChunk from '../models/DocumentChunk.js';
import { translateMongoError } from './errors.js';

export const DocumentChunkRepo = {
  /**
   * Safely replaces all chunks for (userId, documentId) so retries and reprocessing
   * never create duplicates AND never leave a document with zero chunks if insertMany fails.
   */
  async replaceForDocument(userId, documentId, chunks = [], { preservePreviousOnFailure = false } = {}) {
    if (!userId || !documentId || !mongoose.Types.ObjectId.isValid(documentId)) {
      throw new Error('Valid userId and documentId are required to persist chunks.');
    }

    const previousChunks = preservePreviousOnFailure
      ? await DocumentChunk.find({ userId, documentId }).select('+embedding').lean()
      : [];

    await DocumentChunk.deleteMany({ userId, documentId });
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return [];
    }

    const docsToInsert = chunks.map((c) => ({
      userId,
      documentId,
      chunkIndex: c.chunkIndex,
      page: c.page ?? null,
      text: c.text,
      charCount: c.text.length,
      embedding: c.embedding,
      embeddingProvider: c.embeddingProvider,
      embeddingModel: c.embeddingModel
    }));

    try {
      const inserted = await DocumentChunk.insertMany(docsToInsert, { ordered: true });
      return inserted.map((d) => d.toObject());
    } catch (err) {
      await DocumentChunk.deleteMany({ userId, documentId }).catch(() => {});
      if (preservePreviousOnFailure && previousChunks.length > 0) {
        await DocumentChunk.insertMany(previousChunks, { ordered: true }).catch(() => {});
      }
      throw translateMongoError(err);
    }
  },

  async listByDocumentForUser(documentId, userId, { includeEmbedding = false } = {}) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return [];
    const query = DocumentChunk.find({ documentId, userId }).sort({ chunkIndex: 1 });
    if (includeEmbedding) query.select('+embedding');
    return query.lean();
  },

  async countByDocumentForUser(documentId, userId) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return 0;
    return DocumentChunk.countDocuments({ documentId, userId });
  },

  async deleteByDocumentForUser(documentId, userId) {
    if (!documentId || !userId || !mongoose.Types.ObjectId.isValid(documentId)) return 0;
    const res = await DocumentChunk.deleteMany({ documentId, userId });
    return res.deletedCount;
  },

  async deleteAllForUser(userId) {
    if (!userId) return 0;
    const res = await DocumentChunk.deleteMany({ userId });
    return res.deletedCount;
  }
};

export default DocumentChunkRepo;
