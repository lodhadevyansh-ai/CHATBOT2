import mongoose from 'mongoose';

const TRANSLATION_HISTORY_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

const translationHistorySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Conversation',
      default: null
    },
    messageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Message',
      default: null
    },
    sourceLanguage: {
      type: String,
      default: 'auto',
      maxlength: 32
    },
    targetLanguage: {
      type: String,
      required: true,
      maxlength: 32
    },
    sourceText: {
      type: String,
      required: true,
      maxlength: 2000
    },
    translatedText: {
      type: String,
      required: true,
      maxlength: 4000
    },
    provider: {
      type: String,
      default: 'gtx',
      maxlength: 64
    },
    isOfficialApi: {
      type: Boolean,
      default: false
    }
  },
  { timestamps: true }
);

translationHistorySchema.index({ userId: 1, createdAt: -1 });
translationHistorySchema.index({ createdAt: 1 }, { expireAfterSeconds: TRANSLATION_HISTORY_TTL_SECONDS });

const TranslationHistory =
  mongoose.models.TranslationHistory || mongoose.model('TranslationHistory', translationHistorySchema);

export default TranslationHistory;
