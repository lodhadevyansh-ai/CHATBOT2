import crypto from 'crypto';
import { summarizeToolArgs } from './executionContext.js';
import { ToolExecutionLogRepo as defaultAuditRepo } from '../repositories/ToolExecutionLogRepo.js';

export const SIDE_EFFECT_LEVELS = Object.freeze({
  READ_ONLY: 'read_only',
  LOCAL: 'local',
  SIDE_EFFECTING: 'side_effecting'
});

/**
 * Phase 4.7: Human-in-the-Loop (HITL) Confirmation Policy & Approval Manager
 *
 * Design hook for future side-effecting tools (no real side-effecting tools exist in Phase 4.7).
 * Guarantees:
 * - Explicit server-side classification (`read_only`, `local`, `side_effecting`).
 * - Safe default: unknown/unclassified tools can NEVER bypass confirmation policy.
 * - Cryptographic SHA-256 binding of canonical validated arguments + userId + conversationId +
 *   executionId + toolName + permissionScope + one-time nonce + expiration.
 * - Atomic state transitions preventing duplicate/concurrent approve+deny races and replay.
 */

export const CONFIRMATION_STATES = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  DENIED: 'DENIED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  REJECTED: 'REJECTED'
});

const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SAFE_NON_CONFIRM_LEVELS = new Set([SIDE_EFFECT_LEVELS.READ_ONLY, SIDE_EFFECT_LEVELS.LOCAL]);

/**
 * Deterministic canonical JSON stringification (recursively sorted object keys).
 */
export function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(value[k])}`).join(',')}}`;
}

/**
 * Computes a server-side SHA-256 hash of canonicalized tool arguments.
 * Never trusts client-supplied hashes.
 */
export function computeCanonicalArgsHash(args = {}) {
  const canonical = canonicalizeValue(args && typeof args === 'object' ? args : {});
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Evaluates whether a tool requires human confirmation.
 * Safe default: unknown or unclassified tools cannot bypass confirmation.
 */
export function evaluateConfirmationPolicy(tool) {
  if (!tool || typeof tool !== 'object') {
    return {
      required: true,
      state: CONFIRMATION_STATES.REJECTED,
      reason: 'unknown_or_unclassified_tool'
    };
  }

  const level = typeof tool.sideEffectLevel === 'string' ? tool.sideEffectLevel.trim().toLowerCase() : '';
  if (!level || !Object.values(SIDE_EFFECT_LEVELS).includes(level)) {
    return {
      required: true,
      state: CONFIRMATION_STATES.REJECTED,
      reason: 'unclassified_side_effect_level'
    };
  }

  if (level === SIDE_EFFECT_LEVELS.SIDE_EFFECTING || tool.requiresConfirmation === true) {
    return {
      required: true,
      state: CONFIRMATION_STATES.PENDING,
      reason: 'side_effecting_tool_requires_approval'
    };
  }

  if (SAFE_NON_CONFIRM_LEVELS.has(level)) {
    return {
      required: false,
      state: CONFIRMATION_STATES.NOT_REQUIRED,
      reason: null
    };
  }

  return {
    required: true,
    state: CONFIRMATION_STATES.REJECTED,
    reason: 'default_deny_confirmation_policy'
  };
}

function toPublicRecord(rec) {
  if (!rec) return null;
  return {
    approvalId: rec.approvalId,
    executionId: rec.executionId,
    conversationId: rec.conversationId,
    toolName: rec.toolName,
    description: rec.description,
    confirmationDescription: rec.confirmationDescription,
    sideEffectLevel: rec.sideEffectLevel,
    argsPreview: rec.argsPreview,
    status: rec.status,
    createdAt: new Date(rec.createdAtMs).toISOString(),
    expiresAt: new Date(rec.expiresAtMs).toISOString(),
    decidedAt: rec.decidedAtMs ? new Date(rec.decidedAtMs).toISOString() : null
  };
}

/**
 * Creates a concurrency-safe confirmation manager for pending approvals.
 */
export function createConfirmationManager({
  ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
  auditRepo = defaultAuditRepo,
  nowFn = () => Date.now(),
  onEvent = null
} = {}) {
  const records = new Map();

  const emitSocketOrHook = (eventName, rec, extra = {}) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(eventName, {
        ...toPublicRecord(rec),
        userId: rec.userId,
        ...extra
      });
    } catch {
      // Never let listener failure break policy enforcement
    }
  };

  const logAudit = (rec, auditStatus, reason) => {
    if (!auditRepo || typeof auditRepo.recordMany !== 'function') return;
    auditRepo
      .recordMany([
        {
          executionId: rec.executionId,
          userId: rec.userId,
          isGuest: false,
          conversationId: rec.conversationId,
          toolName: rec.toolName,
          toolCallId: rec.approvalId,
          status: auditStatus,
          startedAt: new Date(rec.createdAtMs),
          completedAt: new Date(nowFn()),
          durationMs: Math.max(0, nowFn() - rec.createdAtMs),
          argsSummary: rec.argsPreview,
          resultSummary: `HITL confirmation ${rec.status}: ${reason}`,
          errorCategory: reason,
          terminationReason: reason
        }
      ])
      .catch(() => {});
  };

  const checkExpiration = (rec) => {
    if (rec && rec.status === CONFIRMATION_STATES.PENDING && nowFn() >= rec.expiresAtMs) {
      rec.status = CONFIRMATION_STATES.EXPIRED;
      rec.decidedAtMs = nowFn();
      emitSocketOrHook('confirmation:expired', rec);
      logAudit(rec, 'timed_out', 'confirmation_expired');
      return true;
    }
    return false;
  };

  /**
   * Creates a new PENDING confirmation request bound to exact server-verified metadata and args hash.
   */
  function requestConfirmation({
    userId,
    conversationId = null,
    executionId,
    tool,
    args = {},
    customTtlMs = null
  } = {}) {
    if (!userId || typeof userId !== 'string') {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: 'Authenticated user is required for side-effecting tool confirmation.'
      };
    }
    if (!executionId || typeof executionId !== 'string') {
      return { ok: false, code: 'INVALID_EXECUTION', message: 'Valid executionId is required.' };
    }
    if (!tool || !tool.name) {
      return { ok: false, code: 'INVALID_TOOL', message: 'Valid tool definition is required.' };
    }

    const now = nowFn();
    const effectiveTtl =
      typeof customTtlMs === 'number' && Number.isFinite(customTtlMs) && customTtlMs > 0
        ? Math.min(customTtlMs, ttlMs)
        : ttlMs;

    const approvalId = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString('hex');
    const argsHash = computeCanonicalArgsHash(args);
    const argsPreview = summarizeToolArgs(args, 240);

    const rec = {
      approvalId,
      nonce,
      userId: userId.trim(),
      conversationId: conversationId ? String(conversationId) : null,
      executionId: executionId.trim(),
      toolName: tool.name,
      permissionScope: tool.permissionScope || '',
      sideEffectLevel: tool.sideEffectLevel || SIDE_EFFECT_LEVELS.SIDE_EFFECTING,
      description: tool.description || '',
      confirmationDescription:
        tool.confirmationDescription || `Explicit confirmation required to run "${tool.name}".`,
      argsHash,
      argsPreview,
      status: CONFIRMATION_STATES.PENDING,
      consumed: false,
      createdAtMs: now,
      expiresAtMs: now + effectiveTtl,
      decidedAtMs: null
    };

    records.set(approvalId, rec);
    emitSocketOrHook('confirmation:requested', rec);
    logAudit(rec, 'requested', 'confirmation_requested');

    return {
      ok: true,
      request: toPublicRecord(rec),
      nonce // Returned only to trusted server caller; never leaked to other users
    };
  }

  /**
   * Atomically transitions PENDING -> APPROVED for the verified owner.
   */
  function approve({ approvalId, userId } = {}) {
    const rec = typeof approvalId === 'string' ? records.get(approvalId.trim()) : null;
    if (!rec) {
      return { ok: false, statusCode: 404, code: 'CONFIRMATION_NOT_FOUND', message: 'Confirmation request not found.' };
    }
    if (!userId || rec.userId !== userId) {
      logAudit(rec, 'rejected', 'approval_ownership_validation_failed');
      return { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'You are not authorized to approve this request.' };
    }

    if (checkExpiration(rec)) {
      return { ok: false, statusCode: 409, code: 'CONFIRMATION_EXPIRED', message: 'Confirmation request has expired.', request: toPublicRecord(rec) };
    }

    if (rec.status !== CONFIRMATION_STATES.PENDING) {
      return {
        ok: false,
        statusCode: 409,
        code: 'INVALID_CONFIRMATION_STATE',
        message: `Confirmation request is already ${rec.status}.`,
        request: toPublicRecord(rec)
      };
    }

    rec.status = CONFIRMATION_STATES.APPROVED;
    rec.decidedAtMs = nowFn();
    emitSocketOrHook('confirmation:approved', rec);
    logAudit(rec, 'requested', 'confirmation_approved');

    return {
      ok: true,
      statusCode: 200,
      request: toPublicRecord(rec)
    };
  }

  /**
   * Atomically transitions PENDING -> DENIED for the verified owner.
   */
  function deny({ approvalId, userId } = {}) {
    const rec = typeof approvalId === 'string' ? records.get(approvalId.trim()) : null;
    if (!rec) {
      return { ok: false, statusCode: 404, code: 'CONFIRMATION_NOT_FOUND', message: 'Confirmation request not found.' };
    }
    if (!userId || rec.userId !== userId) {
      logAudit(rec, 'rejected', 'approval_ownership_validation_failed');
      return { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'You are not authorized to deny this request.' };
    }

    if (checkExpiration(rec)) {
      return { ok: false, statusCode: 409, code: 'CONFIRMATION_EXPIRED', message: 'Confirmation request has expired.', request: toPublicRecord(rec) };
    }

    if (rec.status !== CONFIRMATION_STATES.PENDING) {
      return {
        ok: false,
        statusCode: 409,
        code: 'INVALID_CONFIRMATION_STATE',
        message: `Confirmation request is already ${rec.status}.`,
        request: toPublicRecord(rec)
      };
    }

    rec.status = CONFIRMATION_STATES.DENIED;
    rec.decidedAtMs = nowFn();
    emitSocketOrHook('confirmation:denied', rec);
    logAudit(rec, 'rejected', 'confirmation_denied');

    return {
      ok: true,
      statusCode: 200,
      request: toPublicRecord(rec)
    };
  }

  /**
   * Cancels all pending confirmation requests associated with a cancelled execution.
   */
  function cancelForExecution(executionId) {
    if (!executionId || typeof executionId !== 'string') return 0;
    let count = 0;
    for (const rec of records.values()) {
      if (rec.executionId === executionId && rec.status === CONFIRMATION_STATES.PENDING) {
        rec.status = CONFIRMATION_STATES.CANCELLED;
        rec.decidedAtMs = nowFn();
        count += 1;
        emitSocketOrHook('confirmation:cancelled', rec);
        logAudit(rec, 'cancelled', 'confirmation_cancelled');
      }
    }
    return count;
  }

  /**
   * Verifies every cryptographic & contextual binding and atomically consumes the one-time approval.
   * Replaying a consumed approval or altering ANY bound field is strictly rejected.
   */
  function verifyAndConsumeApproval({
    approvalId,
    nonce,
    userId,
    conversationId = null,
    executionId,
    toolName,
    permissionScope,
    args = {}
  } = {}) {
    const rec = typeof approvalId === 'string' ? records.get(approvalId.trim()) : null;
    if (!rec) {
      return { valid: false, code: 'CONFIRMATION_NOT_FOUND', message: 'Approval record not found.' };
    }

    checkExpiration(rec);

    if (rec.consumed) {
      logAudit(rec, 'rejected', 'approval_replay_rejected');
      return { valid: false, code: 'APPROVAL_REPLAY_REJECTED', message: 'This approval has already been used.' };
    }

    if (rec.status !== CONFIRMATION_STATES.APPROVED) {
      return {
        valid: false,
        code: rec.status === CONFIRMATION_STATES.EXPIRED ? 'CONFIRMATION_EXPIRED' : 'CONFIRMATION_NOT_APPROVED',
        message: `Approval status is ${rec.status}; explicit APPROVED status is required.`
      };
    }

    if (nowFn() >= rec.expiresAtMs) {
      rec.status = CONFIRMATION_STATES.EXPIRED;
      emitSocketOrHook('confirmation:expired', rec);
      logAudit(rec, 'timed_out', 'confirmation_expired');
      return { valid: false, code: 'CONFIRMATION_EXPIRED', message: 'Approval has expired.' };
    }

    // Strict binding checks (timing-safe nonce comparison + exact context & SHA-256 args hash)
    const nonceMatch =
      typeof nonce === 'string' &&
      nonce.length === rec.nonce.length &&
      crypto.timingSafeEqual(Buffer.from(nonce, 'utf8'), Buffer.from(rec.nonce, 'utf8'));

    const recomputedArgsHash = computeCanonicalArgsHash(args);
    const normConvId = conversationId ? String(conversationId) : null;

    if (
      !nonceMatch ||
      rec.userId !== userId ||
      rec.conversationId !== normConvId ||
      rec.executionId !== executionId ||
      rec.toolName !== toolName ||
      rec.permissionScope !== permissionScope ||
      rec.argsHash !== recomputedArgsHash
    ) {
      logAudit(rec, 'rejected', 'approval_binding_mismatch');
      return {
        valid: false,
        code: 'APPROVAL_BINDING_MISMATCH',
        message: 'Approval does not match the exact tool, arguments, user, conversation, execution, or scope.'
      };
    }

    // Consume atomically (one-time use)
    rec.consumed = true;
    return { valid: true, approvalId: rec.approvalId };
  }

  function getStatusForUser({ approvalId, userId } = {}) {
    const rec = typeof approvalId === 'string' ? records.get(approvalId.trim()) : null;
    if (!rec) {
      return { ok: false, statusCode: 404, code: 'CONFIRMATION_NOT_FOUND', message: 'Confirmation request not found.' };
    }
    if (!userId || rec.userId !== userId) {
      return { ok: false, statusCode: 403, code: 'FORBIDDEN', message: 'You are not authorized to view this confirmation.' };
    }
    checkExpiration(rec);
    return { ok: true, statusCode: 200, request: toPublicRecord(rec) };
  }

  function listForExecution({ executionId, userId } = {}) {
    if (!executionId || !userId) return [];
    const out = [];
    for (const rec of records.values()) {
      if (rec.executionId === executionId && rec.userId === userId) {
        checkExpiration(rec);
        out.push(toPublicRecord(rec));
      }
    }
    return out;
  }

  function clear() {
    records.clear();
  }

  return {
    requestConfirmation,
    approve,
    deny,
    cancelForExecution,
    verifyAndConsumeApproval,
    getStatusForUser,
    listForExecution,
    clear
  };
}

export const confirmationManager = createConfirmationManager();
export default confirmationManager;
