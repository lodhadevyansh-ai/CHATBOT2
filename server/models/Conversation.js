import mongoose from 'mongoose';

const conversationSchema = new mongoose.Schema(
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
      default: 'New Chat',
      maxlength: 200
    },
    messageCount: {
      type: Number,
      default: 0,
      min: 0
    },
    lastMessageAt: {
      type: Date,
      default: null
    },
    documentIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Document'
        }
      ],
      default: []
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

conversationSchema.index({ userId: 1, updatedAt: -1, _id: -1 });
conversationSchema.index({ title: 'text' });
conversationSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

const Conversation =
  mongoose.models.Conversation || mongoose.model('Conversation', conversationSchema);

export default Conversation;
