import mongoose from 'mongoose';

/**
 * Attachment metadata model.
 * Binary bytes are stored in MongoDB GridFS (bucket: "attachments"), referenced by `storageRef`,
 * keeping large base64 blobs out of standard MongoDB documents.
 */
const attachmentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255
    },
    mimeType: {
      type: String,
      required: true,
      trim: true,
      default: 'application/octet-stream'
    },
    size: {
      type: Number,
      required: true,
      min: 0
    },
    storageRef: {
      type: String,
      required: true
    },
    storageBackend: {
      type: String,
      enum: ['gridfs'],
      default: 'gridfs'
    },
    extractedText: {
      type: String,
      default: ''
    },
    kind: {
      type: String,
      enum: ['upload', 'generated_image'],
      default: 'upload'
    },
    generationMeta: {
      provider: { type: String, default: null, maxlength: 64 },
      model: { type: String, default: null, maxlength: 100 },
      fallbackFrom: { type: String, default: null, maxlength: 64 },
      promptSummary: { type: String, default: null, maxlength: 300 },
      revisedPrompt: { type: String, default: null, maxlength: 500 },
      width: { type: Number, default: null, min: 1 },
      height: { type: Number, default: null, min: 1 },
      status: { type: String, enum: ['completed', 'failed', null], default: null },
      conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', default: null }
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

attachmentSchema.index({ userId: 1, createdAt: -1 });
attachmentSchema.index({ userId: 1, kind: 1, createdAt: -1 });
attachmentSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

const Attachment =
  mongoose.models.Attachment || mongoose.model('Attachment', attachmentSchema);

export default Attachment;
