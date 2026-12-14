import mongoose from 'mongoose';

/**
 * Document metadata model (Phase 3.5).
 * References an existing GridFS-backed Attachment instead of duplicating binary bytes.
 */
const documentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    attachmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Attachment',
      required: true
    },
    filename: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255
    },
    mimeType: {
      type: String,
      required: true,
      trim: true
    },
    size: {
      type: Number,
      required: true,
      min: 0
    },
    status: {
      type: String,
      enum: ['uploaded', 'processing', 'completed', 'failed'],
      default: 'uploaded',
      required: true
    },
    pageCount: {
      type: Number,
      default: null,
      min: 0
    },
    extractedTextLength: {
      type: Number,
      default: 0,
      min: 0
    },
    chunkCount: {
      type: Number,
      default: 0,
      min: 0
    },
    embeddingProvider: {
      type: String,
      default: null
    },
    embeddingModel: {
      type: String,
      default: null
    },
    error: {
      type: String,
      default: null,
      maxlength: 500
    },
    processedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
);

documentSchema.index({ userId: 1, createdAt: -1, _id: -1 });
documentSchema.index({ attachmentId: 1 }, { unique: true });

const Document = mongoose.models.Document || mongoose.model('Document', documentSchema);

export default Document;
