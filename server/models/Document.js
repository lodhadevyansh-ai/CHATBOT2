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
    tablesCount: {
      type: Number,
      default: 0,
      min: 0
    },
    summary: {
      text: { type: String, default: null, maxlength: 2500 },
      status: {
        type: String,
        enum: ['pending', 'processing', 'completed', 'failed', 'unavailable'],
        default: 'pending'
      },
      provider: { type: String, default: null },
      model: { type: String, default: null },
      generatedAt: { type: Date, default: null },
      error: { type: String, default: null, maxlength: 300 }
    },
    ocr: {
      attempted: { type: Boolean, default: false },
      completed: { type: Boolean, default: false },
      required: { type: Boolean, default: false },
      status: {
        type: String,
        enum: ['not_needed', 'completed', 'failed', 'unavailable'],
        default: 'not_needed'
      },
      pageCount: { type: Number, default: 0, min: 0 },
      engine: { type: String, default: null, maxlength: 64 },
      engineVersion: { type: String, default: null, maxlength: 100 },
      processedAt: { type: Date, default: null },
      error: { type: String, default: null, maxlength: 300 }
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
documentSchema.index({ userId: 1, status: 1, createdAt: -1, _id: -1 });
documentSchema.index({ attachmentId: 1 }, { unique: true });
documentSchema.index({ filename: 'text' });

const Document = mongoose.models.Document || mongoose.model('Document', documentSchema);

export default Document;
