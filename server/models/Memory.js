import mongoose from 'mongoose';

const memorySchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true
    },
    key: {
      type: String,
      required: true,
      trim: true
    },
    value: {
      type: String,
      required: true,
      trim: true
    },
    category: {
      type: String,
      default: 'fact',
      enum: ['identity', 'preference', 'location', 'fact', 'custom', 'project']
    },
    rawText: {
      type: String,
      default: ''
    },
    source: {
      type: String,
      enum: ['manual', 'extracted', 'user_confirmed', 'migrated'],
      default: 'extracted'
    },
    confidence: {
      type: Number,
      min: 0,
      max: 1,
      default: 1
    },
    lastUsedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
);

// Compound index to ensure uniqueness of user keys for easy upserts
memorySchema.index({ userId: 1, key: 1 }, { unique: true });
// Stable pagination index scoped per user (Phase 3.3)
memorySchema.index({ userId: 1, updatedAt: -1, _id: -1 });

const Memory = mongoose.models.Memory || mongoose.model('Memory', memorySchema);

export default Memory;
