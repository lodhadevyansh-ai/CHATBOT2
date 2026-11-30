import mongoose from 'mongoose';

const analyticsEventSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    guestSessionId: {
      type: String,
      default: null
    },
    type: {
      type: String,
      required: true,
      enum: ['message', 'signup', 'feature', 'error']
    },
    provider: {
      type: String,
      default: null
    },
    model: {
      type: String,
      default: null
    },
    command: {
      type: String,
      default: null
    },
    feature: {
      type: String,
      default: null
    },
    language: {
      type: String,
      default: null
    },
    latencyMs: {
      type: Number,
      default: null,
      min: 0
    },
    status: {
      type: String,
      enum: ['ok', 'error'],
      default: 'ok'
    },
    legacyId: {
      type: String,
      default: undefined
    }
  },
  {
    timestamps: true
  }
);

analyticsEventSchema.index({ createdAt: -1 });
analyticsEventSchema.index({ type: 1, createdAt: -1 });
analyticsEventSchema.index({ userId: 1, createdAt: -1 });
analyticsEventSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

const AnalyticsEvent =
  mongoose.models.AnalyticsEvent || mongoose.model('AnalyticsEvent', analyticsEventSchema);

export default AnalyticsEvent;
