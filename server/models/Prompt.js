import mongoose from 'mongoose';

/**
 * Phase 5 (Stage 7): User-Scoped Custom Prompt Library Model
 */

const promptSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 120
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 10000
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 400
    },
    category: {
      type: String,
      default: 'general',
      trim: true,
      lowercase: true,
      maxlength: 50
    },
    tags: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length <= 15,
        message: 'A prompt may have at most 15 tags.'
      }
    },
    isFavorite: {
      type: Boolean,
      default: false
    },
    clientFingerprint: {
      type: String,
      default: undefined,
      maxlength: 128
    }
  },
  { timestamps: true }
);

promptSchema.index({ userId: 1, updatedAt: -1 });
promptSchema.index({ userId: 1, category: 1 });
promptSchema.index({ userId: 1, isFavorite: 1, updatedAt: -1 });
promptSchema.index({ userId: 1, tags: 1 });
promptSchema.index(
  { userId: 1, clientFingerprint: 1 },
  { unique: true, sparse: true }
);
promptSchema.index({ title: 'text', content: 'text', description: 'text' });

const Prompt = mongoose.models.Prompt || mongoose.model('Prompt', promptSchema);

export default Prompt;
