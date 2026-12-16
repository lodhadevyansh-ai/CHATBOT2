import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 3,
      maxlength: 50
    },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    },
    passwordHash: {
      type: String,
      required: true
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user'
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0
    },
    lastLoginAt: {
      type: Date,
      default: null
    },
    voicePreferences: {
      recognitionLanguage: { type: String, default: 'en-US', maxlength: 20 },
      speechLanguage: { type: String, default: 'en', maxlength: 20 },
      voiceId: { type: String, default: '', maxlength: 120 },
      rate: { type: Number, default: 1, min: 0.5, max: 2 },
      pitch: { type: Number, default: 1, min: 0.5, max: 2 },
      volume: { type: Number, default: 1, min: 0, max: 1 },
      mode: { type: String, enum: ['push_to_talk', 'toggle'], default: 'push_to_talk' },
      serverSpeechEnabled: { type: Boolean, default: false },
      provider: { type: String, enum: ['browser', 'openai'], default: 'browser' },
      serverVoice: { type: String, default: 'alloy', maxlength: 32 },
      ttsFormat: { type: String, enum: ['mp3', 'opus', 'aac', 'flac', 'wav'], default: 'mp3' }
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

userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ username: 1 }, { unique: true });
userSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

const User = mongoose.models.User || mongoose.model('User', userSchema);

export default User;
