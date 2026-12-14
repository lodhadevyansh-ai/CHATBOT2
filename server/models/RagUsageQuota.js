import mongoose from 'mongoose';

/**
 * Phase 3.9: Per-User Fixed-UTC-Day RAG Usage Quota Counters
 *
 * Tracks daily embedding operations and document retrieval operations per user
 * using atomic conditional MongoDB updates so concurrent requests cannot race
 * past configured limits.
 */
const ragUsageQuotaSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    windowKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 16 // e.g. '2026-12-15' (fixed UTC day)
    },
    embeddingOps: {
      type: Number,
      default: 0,
      min: 0
    },
    retrievalOps: {
      type: Number,
      default: 0,
      min: 0
    }
  },
  {
    timestamps: true
  }
);

ragUsageQuotaSchema.index({ userId: 1, windowKey: 1 }, { unique: true });

const RagUsageQuota =
  mongoose.models.RagUsageQuota || mongoose.model('RagUsageQuota', ragUsageQuotaSchema);

export default RagUsageQuota;
