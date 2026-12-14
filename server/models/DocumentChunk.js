import mongoose from 'mongoose';

/**
 * DocumentChunk model (Phase 3.5).
 * Stores ordered, page-aware text chunks and validated embeddings scoped to (userId, documentId).
 */
const documentChunkSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Document',
      required: true
    },
    chunkIndex: {
      type: Number,
      required: true,
      min: 0
    },
    page: {
      type: Number,
      default: null,
      min: 1
    },
    text: {
      type: String,
      required: true
    },
    charCount: {
      type: Number,
      required: true,
      min: 1
    },
    embedding: {
      type: [Number],
      required: true,
      select: false,
      validate: {
        validator(vec) {
          return (
            Array.isArray(vec) &&
            vec.length > 0 &&
            vec.every((n) => typeof n === 'number' && Number.isFinite(n))
          );
        },
        message: 'DocumentChunk embedding must be a non-empty array of finite numbers.'
      }
    },
    embeddingProvider: {
      type: String,
      required: true,
      trim: true
    },
    embeddingModel: {
      type: String,
      required: true,
      trim: true
    }
  },
  {
    timestamps: { createdAt: true, updatedAt: false }
  }
);

documentChunkSchema.index({ userId: 1, documentId: 1, chunkIndex: 1 }, { unique: true });
documentChunkSchema.index({ userId: 1, createdAt: -1 });
documentChunkSchema.index({ text: 'text' });

const DocumentChunk =
  mongoose.models.DocumentChunk || mongoose.model('DocumentChunk', documentChunkSchema);

export default DocumentChunk;
