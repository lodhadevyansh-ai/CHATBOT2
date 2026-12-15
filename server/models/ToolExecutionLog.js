import mongoose from 'mongoose';

/**
 * Phase 4.4: Tool Execution Audit Log Schema
 *
 * Records every tool call attempt (succeeded, failed, rejected, timed_out, cancelled)
 * with server-verified user ownership, safe redacted summaries, and bounded retention.
 */

const TOOL_LOG_RETENTION_SECONDS = 90 * 24 * 60 * 60; // 90 days

const toolExecutionLogSchema = new mongoose.Schema(
  {
    executionId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    isGuest: {
      type: Boolean,
      default: false
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Conversation',
      default: null
    },
    toolName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100
    },
    toolCallId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128
    },
    provider: {
      type: String,
      default: null,
      maxlength: 64
    },
    model: {
      type: String,
      default: null,
      maxlength: 128
    },
    status: {
      type: String,
      enum: ['requested', 'running', 'succeeded', 'failed', 'rejected', 'timed_out', 'cancelled'],
      required: true
    },
    startedAt: {
      type: Date,
      required: true,
      default: Date.now
    },
    completedAt: {
      type: Date,
      default: null
    },
    durationMs: {
      type: Number,
      default: null,
      min: 0
    },
    argsSummary: {
      type: String,
      default: '',
      maxlength: 500
    },
    resultSummary: {
      type: String,
      default: '',
      maxlength: 500
    },
    errorCategory: {
      type: String,
      default: null,
      maxlength: 100
    },
    terminationReason: {
      type: String,
      default: null,
      maxlength: 100
    }
  },
  {
    timestamps: true
  }
);

toolExecutionLogSchema.index({ userId: 1, createdAt: -1 });
toolExecutionLogSchema.index({ executionId: 1, startedAt: 1 });
toolExecutionLogSchema.index({ conversationId: 1, startedAt: 1 });
toolExecutionLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: TOOL_LOG_RETENTION_SECONDS });

const ToolExecutionLog =
  mongoose.models.ToolExecutionLog || mongoose.model('ToolExecutionLog', toolExecutionLogSchema);

export default ToolExecutionLog;
