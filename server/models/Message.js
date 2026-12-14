import mongoose from 'mongoose';

const messageUsageSchema = new mongoose.Schema(
  {
    prompt: { type: Number, default: null, min: 0 },
    completion: { type: Number, default: null, min: 0 },
    total: { type: Number, default: null, min: 0 }
  },
  { _id: false }
);

const messageCitationSchema = new mongoose.Schema(
  {
    reference: { type: Number, required: true, min: 1 },
    chunkId: { type: String, required: true, trim: true },
    documentId: { type: String, required: true, trim: true },
    filename: { type: String, required: true, trim: true, maxlength: 255 },
    page: { type: Number, default: null, min: 1 },
    chunkIndex: { type: Number, default: null, min: 0 }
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
    fallbackFrom: {
      type: String,
      default: null
    },
    generationId: {
      type: String,
      default: undefined
    },
    latencyMs: {
      type: Number,
      default: null,
      min: 0
    },
    usage: {
      type: messageUsageSchema,
      default: null
    },
    citations: {
      type: [messageCitationSchema],
      default: undefined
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
messageSchema.index(
  { generationId: 1, role: 1 },
  { unique: true, partialFilterExpression: { generationId: { $type: 'string' } } }
);

const Message = mongoose.models.Message || mongoose.model('Message', messageSchema);

export default Message;
