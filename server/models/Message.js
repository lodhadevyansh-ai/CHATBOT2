import mongoose from 'mongoose';

const messageUsageSchema = new mongoose.Schema(
  {
    prompt: { type: Number, default: 0, min: 0 },
    completion: { type: Number, default: 0, min: 0 }
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Conversation',
      required: true
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    role: {
      type: String,
      enum: ['user', 'assistant', 'system'],
      required: true
    },
    content: {
      type: String,
      default: ''
    },
    attachmentIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Attachment'
      }
    ],
    provider: {
      type: String,
      default: null
    },
    model: {
      type: String,
      default: null
    },
    latencyMs: {
      type: Number,
      default: null,
      min: 0
    },
    usage: {
      type: messageUsageSchema,
      default: () => ({ prompt: 0, completion: 0 })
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

messageSchema.index({ conversationId: 1, createdAt: 1 });
messageSchema.index({ userId: 1, createdAt: -1 });
messageSchema.index({ content: 'text' });
messageSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

const Message = mongoose.models.Message || mongoose.model('Message', messageSchema);

export default Message;
