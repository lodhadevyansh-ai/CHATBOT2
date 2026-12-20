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
    sourceType: { type: String, enum: ['document', 'web'], default: 'document' },
    chunkId: { type: String, default: '', trim: true },
    documentId: { type: String, default: '', trim: true },
    filename: { type: String, required: true, trim: true, maxlength: 255 },
    title: { type: String, default: null, trim: true, maxlength: 255 },
    url: { type: String, default: null, trim: true, maxlength: 2048 },
    domain: { type: String, default: null, trim: true, maxlength: 255 },
    publishedAt: { type: String, default: null, maxlength: 64 },
    retrievedAt: { type: String, default: null, maxlength: 64 },
    excerpt: { type: String, default: null, maxlength: 400 },
    page: { type: Number, default: null, min: 1 },
    chunkIndex: { type: Number, default: null, min: 0 }
  },
  { _id: false }
);

const messageToolTraceSchema = new mongoose.Schema(
  {
    toolCallId: { type: String, required: true, trim: true, maxlength: 128 },
    toolName: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, default: '', maxlength: 200 },
    status: {
      type: String,
      enum: ['requested', 'running', 'succeeded', 'failed', 'rejected', 'timed_out', 'cancelled'],
      required: true
    },
    durationMs: { type: Number, default: null, min: 0 },
    argsSummary: { type: String, default: '', maxlength: 300 },
    resultSummary: { type: String, default: '', maxlength: 300 },
    errorCategory: { type: String, default: null, maxlength: 100 },
    errorMessage: { type: String, default: null, maxlength: 240 }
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
    toolTrace: {
      type: [messageToolTraceSchema],
      default: undefined
    },
    executionStatus: {
      type: String,
      default: null,
      maxlength: 40
    },
    terminationReason: {
      type: String,
      default: null,
      maxlength: 100
    },
    agentProfile: {
      type: String,
      default: null,
      maxlength: 40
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

messageSchema.index({ conversationId: 1, userId: 1, createdAt: 1, _id: 1 });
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
