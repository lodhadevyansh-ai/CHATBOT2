import mongoose from 'mongoose';
import Document from '../models/Document.js';
import RagUsageQuota from '../models/RagUsageQuota.js';
import { config } from '../config/index.js';

/**
 * Phase 3.9: Centralized Per-User Document & RAG Quota Service
 *
 * Quota Window Policy:
 * - Stored documents & total storage bytes: live per-user inventory limits.
 * - Chunks per document: per-document ingestion ceiling enforced before embedding.
 * - Embedding operations & retrieval operations: fixed UTC daily windows (`YYYY-MM-DD`),
 *   resetting at 00:00:00 UTC each day and enforced via atomic conditional MongoDB updates.
 */

// In-process per-user upload reservations to prevent concurrent upload race conditions.
const pendingUploadsByUser = new Map(); // userId -> { count: number, bytes: number }

export function getCurrentUtcDayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return d.toISOString().slice(0, 10);
}

export function getNextUtcDayResetIso(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0));
  return next.toISOString();
}

export function createQuotaError({
  dimension,
  message,
  limit,
  used,
  requested = 1,
  windowType = 'inventory',
  resetsAt = null
}) {
  const err = new Error(message);
  err.code = 'QUOTA_EXCEEDED';
  err.status = 429;
  err.quota = {
    dimension,
    limit,
    used,
    requested,
    windowType,
    ...(resetsAt ? { resetsAt } : {})
  };
  return err;
}

function getEffectiveQuotas(override = null) {
  return {
    ...config.rag.quotas,
    ...(override || {})
  };
}

/**
 * Reserves an upload slot for `userId` after checking document count and total byte quotas.
 * Returns a `release()` function that MUST be called in a `finally` block.
 */
export async function reserveUploadQuota(userId, incomingBytes, { quotaConfig = null } = {}) {
  const quotas = getEffectiveQuotas(quotaConfig);
  const userKey = String(userId);
  const userObjectId = new mongoose.Types.ObjectId(userKey);
  const bytes = Math.max(0, Number(incomingBytes) || 0);

  const pending = pendingUploadsByUser.get(userKey) || { count: 0, bytes: 0 };

  const [agg] = await Document.aggregate([
    { $match: { userId: userObjectId } },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        totalBytes: { $sum: '$size' }
      }
    }
  ]);

  const currentCount = (agg?.count || 0) + pending.count;
  const currentBytes = (agg?.totalBytes || 0) + pending.bytes;

  if (currentCount + 1 > quotas.maxDocumentsPerUser) {
    throw createQuotaError({
      dimension: 'maxDocumentsPerUser',
      message: `Document quota exceeded: maximum ${quotas.maxDocumentsPerUser} stored documents allowed.`,
      limit: quotas.maxDocumentsPerUser,
      used: currentCount,
      requested: 1
    });
  }

  if (currentBytes + bytes > quotas.maxTotalBytesPerUser) {
    const maxMb = Math.round((quotas.maxTotalBytesPerUser / (1024 * 1024)) * 10) / 10;
    throw createQuotaError({
      dimension: 'maxTotalBytesPerUser',
      message: `Storage quota exceeded: maximum ${maxMb} MB total uploaded document size allowed.`,
      limit: quotas.maxTotalBytesPerUser,
      used: currentBytes,
      requested: bytes
    });
  }

  const nextPending = { count: pending.count + 1, bytes: pending.bytes + bytes };
  pendingUploadsByUser.set(userKey, nextPending);

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    const curr = pendingUploadsByUser.get(userKey);
    if (!curr) return;
    const updatedCount = Math.max(0, curr.count - 1);
    const updatedBytes = Math.max(0, curr.bytes - bytes);
    if (updatedCount === 0) {
      pendingUploadsByUser.delete(userKey);
    } else {
      pendingUploadsByUser.set(userKey, { count: updatedCount, bytes: updatedBytes });
    }
  };
}

/**
 * Validates that a document's chunk count stays within `maxChunksPerDocument`.
 */
export function assertChunkCountQuotaAllowed(chunkCount, { quotaConfig = null } = {}) {
  const quotas = getEffectiveQuotas(quotaConfig);
  if (chunkCount > quotas.maxChunksPerDocument) {
    throw createQuotaError({
      dimension: 'maxChunksPerDocument',
      message: `Document produces ${chunkCount} chunks, exceeding the maximum of ${quotas.maxChunksPerDocument} chunks per document.`,
      limit: quotas.maxChunksPerDocument,
      used: chunkCount,
      requested: chunkCount
    });
  }
}

/**
 * Atomically consumes `count` units from a fixed-UTC-day counter field (`embeddingOps` or `retrievalOps`).
 * Uses conditional MongoDB `$inc` so concurrent requests cannot race past the daily limit.
 */
async function consumeDailyCounter({
  userId,
  field,
  dimension,
  label,
  count = 1,
  limit,
  now = new Date()
}) {
  const increment = Math.max(1, Math.floor(Number(count) || 1));
  const userObjectId = new mongoose.Types.ObjectId(String(userId));
  const windowKey = getCurrentUtcDayKey(now);
  const resetsAt = getNextUtcDayResetIso(now);

  // Ensure the daily document exists without violating unique index under concurrency.
  try {
    await RagUsageQuota.updateOne(
      { userId: userObjectId, windowKey },
      { $setOnInsert: { userId: userObjectId, windowKey, embeddingOps: 0, retrievalOps: 0 } },
      { upsert: true }
    );
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }

  const maxAllowedBefore = limit - increment;
  if (maxAllowedBefore < 0) {
    const existing = await RagUsageQuota.findOne({ userId: userObjectId, windowKey }).lean();
    throw createQuotaError({
      dimension,
      message: `Daily ${label} quota exceeded (${limit} per UTC day).`,
      limit,
      used: existing?.[field] || 0,
      requested: increment,
      windowType: 'fixed_utc_day',
      resetsAt
    });
  }

  const updated = await RagUsageQuota.findOneAndUpdate(
    {
      userId: userObjectId,
      windowKey,
      [field]: mongoose.trusted({ $lte: maxAllowedBefore })
    },
    { $inc: { [field]: increment } },
    { returnDocument: 'after' }
  ).lean();

  if (!updated) {
    const current = await RagUsageQuota.findOne({ userId: userObjectId, windowKey }).lean();
    throw createQuotaError({
      dimension,
      message: `Daily ${label} quota exceeded (${limit} per UTC day).`,
      limit,
      used: current?.[field] || 0,
      requested: increment,
      windowType: 'fixed_utc_day',
      resetsAt
    });
  }

  return {
    used: updated[field],
    limit,
    remaining: Math.max(0, limit - updated[field]),
    windowKey,
    resetsAt
  };
}

export async function consumeEmbeddingQuota(userId, count = 1, { quotaConfig = null, now = new Date() } = {}) {
  const quotas = getEffectiveQuotas(quotaConfig);
  return consumeDailyCounter({
    userId,
    field: 'embeddingOps',
    dimension: 'maxEmbeddingOpsPerDay',
    label: 'embedding operations',
    count,
    limit: quotas.maxEmbeddingOpsPerDay,
    now
  });
}

export async function consumeRetrievalQuota(userId, count = 1, { quotaConfig = null, now = new Date() } = {}) {
  const quotas = getEffectiveQuotas(quotaConfig);
  return consumeDailyCounter({
    userId,
    field: 'retrievalOps',
    dimension: 'maxRetrievalOpsPerDay',
    label: 'document retrieval',
    count,
    limit: quotas.maxRetrievalOpsPerDay,
    now
  });
}

/**
 * Returns safe, user-scoped quota usage and limits for the frontend Document Library.
 */
export async function getUserQuotaSummary(userId, { quotaConfig = null, now = new Date() } = {}) {
  const quotas = getEffectiveQuotas(quotaConfig);
  const userObjectId = new mongoose.Types.ObjectId(String(userId));
  const windowKey = getCurrentUtcDayKey(now);
  const resetsAt = getNextUtcDayResetIso(now);

  const [docAgg, dailyDoc] = await Promise.all([
    Document.aggregate([
      { $match: { userId: userObjectId } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalBytes: { $sum: '$size' }
        }
      }
    ]),
    RagUsageQuota.findOne({ userId: userObjectId, windowKey }).lean()
  ]);

  const docsUsed = docAgg[0]?.count || 0;
  const bytesUsed = docAgg[0]?.totalBytes || 0;
  const embeddingOpsUsed = dailyDoc?.embeddingOps || 0;
  const retrievalOpsUsed = dailyDoc?.retrievalOps || 0;

  return {
    windowType: quotas.windowType,
    windowKey,
    resetsAt,
    documents: {
      used: docsUsed,
      limit: quotas.maxDocumentsPerUser,
      remaining: Math.max(0, quotas.maxDocumentsPerUser - docsUsed)
    },
    storageBytes: {
      used: bytesUsed,
      limit: quotas.maxTotalBytesPerUser,
      remaining: Math.max(0, quotas.maxTotalBytesPerUser - bytesUsed)
    },
    embeddingOpsToday: {
      used: embeddingOpsUsed,
      limit: quotas.maxEmbeddingOpsPerDay,
      remaining: Math.max(0, quotas.maxEmbeddingOpsPerDay - embeddingOpsUsed)
    },
    retrievalOpsToday: {
      used: retrievalOpsUsed,
      limit: quotas.maxRetrievalOpsPerDay,
      remaining: Math.max(0, quotas.maxRetrievalOpsPerDay - retrievalOpsUsed)
    },
    maxChunksPerDocument: quotas.maxChunksPerDocument
  };
}
