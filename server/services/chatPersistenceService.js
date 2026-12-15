import mongoose from 'mongoose';
import { ConversationRepo, MessageRepo, AttachmentRepo } from '../repositories/index.js';
import { isMongoConnected } from '../db/mongo.js';

function decodeAttachmentBuffer(rawData) {
  if (!rawData) return Buffer.alloc(0);
  if (Buffer.isBuffer(rawData)) return rawData;
  if (typeof rawData === 'string') {
    const base64 = rawData.includes(',') ? rawData.split(',')[1] : rawData;
    return Buffer.from(base64, 'base64');
  }
  return Buffer.alloc(0);
}

export function deriveConversationTitle(prompt = '', attachments = []) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (cleanPrompt) {
    return cleanPrompt.length > 30 ? `${cleanPrompt.substring(0, 30)}...` : cleanPrompt;
  }
  if (Array.isArray(attachments) && attachments[0]?.name) {
    return `File: ${attachments[0].name}`.substring(0, 120);
  }
  return 'New Chat';
}

export function formatPersistedMessage(doc) {
  if (!doc) return null;
  const base = {
    id: doc._id ? doc._id.toString() : doc.id,
    conversationId: doc.conversationId ? doc.conversationId.toString() : doc.conversationId,
    role: doc.role,
    content: doc.content || '',
    createdAt: doc.createdAt
  };
  if (doc.role === 'assistant') {
    return {
      ...base,
      provider: doc.provider ?? null,
      model: doc.model ?? null,
      fallbackFrom: doc.fallbackFrom ?? null,
      generationId: doc.generationId ?? null,
      latencyMs: typeof doc.latencyMs === 'number' ? doc.latencyMs : null,
      usage: doc.usage ?? null,
      ...(Array.isArray(doc.citations) && doc.citations.length > 0
        ? { citations: doc.citations }
        : {}),
      ...(Array.isArray(doc.toolTrace) && doc.toolTrace.length > 0
        ? { toolTrace: doc.toolTrace }
        : {}),
      ...(doc.executionStatus ? { executionStatus: doc.executionStatus } : {}),
      ...(doc.terminationReason ? { terminationReason: doc.terminationReason } : {}),
      ...(doc.agentProfile ? { agentProfile: doc.agentProfile } : {})
    };
  }
  return {
    ...base,
    attachmentIds: Array.isArray(doc.attachmentIds) ? doc.attachmentIds.map((id) => id.toString()) : []
  };
}

function createPersistenceError(message, { status = 500, code = 'PERSISTENCE_ERROR', cause = null } = {}) {
  const err = new Error(message);
  err.name = 'ChatPersistenceError';
  err.status = status;
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function isUnsupportedTransactionError(err) {
  if (!err) return false;
  return (
    err.code === 20 ||
    /Transaction numbers are only allowed on a replica set|does not support retryable writes|Standalone servers do not support transactions/i.test(
      err.message || ''
    )
  );
}

/**
 * Validates and authorizes an optional conversationId BEFORE AI generation starts.
 * - If conversationId is provided: validates ObjectId format (400) and server-side ownership (404).
 * - If omitted: returns { conversation: null, isNew: true } so a new conversation can be created atomically on save.
 */
export async function resolveOrValidateConversation({ userId, conversationId = null }) {
  if (!userId) {
    throw createPersistenceError('Authenticated user is required.', { status: 401, code: 'UNAUTHORIZED' });
  }

  if (conversationId === null || conversationId === undefined || conversationId === '') {
    return { conversation: null, isNew: true };
  }

  if (typeof conversationId !== 'string' || !mongoose.Types.ObjectId.isValid(conversationId)) {
    throw createPersistenceError('Invalid conversation ID.', {
      status: 400,
      code: 'INVALID_CONVERSATION_ID'
    });
  }

  if (!isMongoConnected()) {
    throw createPersistenceError('Database temporarily unavailable.', {
      status: 503,
      code: 'DB_UNAVAILABLE'
    });
  }

  const conversation = await ConversationRepo.findByIdForUser(conversationId, userId);
  if (!conversation) {
    throw createPersistenceError('Conversation not found.', {
      status: 404,
      code: 'CONVERSATION_NOT_FOUND'
    });
  }

  return { conversation, isNew: false };
}

/**
 * Checks if a user+assistant message pair was already persisted for this generationId & userId.
 */
export async function findExistingGenerationPair({ generationId, userId }) {
  if (!generationId || !userId || !isMongoConnected()) return null;
  const { userMessage, assistantMessage } = await MessageRepo.findPairByGenerationIdForUser(generationId, userId);
  if (userMessage && assistantMessage) {
    const conversation = await ConversationRepo.findByIdForUser(userMessage.conversationId, userId);
    return {
      conversation,
      userMessage: formatPersistedMessage(userMessage),
      assistantMessage: formatPersistedMessage(assistantMessage),
      deduplicated: true
    };
  }
  return null;
}

/**
 * Persists user + assistant messages (and creates/updates the conversation) as one atomic logical unit.
 *
 * Strategy:
 * 1. Idempotency check via (generationId, userId) so retries never duplicate messages.
 * 2. Primary path: MongoDB multi-document ACID transaction (mongoose.startSession + withTransaction).
 * 3. Standalone fallback (code 20 on non-replica-set dev/test mongod): ordered writes wrapped in
 *    explicit compensating rollback that deletes any partial message, newly created conversation,
 *    and newly uploaded GridFS attachments if any write fails.
 */
export async function persistMessagePairAtomic(
  {
    userId,
    conversationId = null,
    userContent = '',
    assistantContent = '',
    attachments = [],
    generationId,
    provider = null,
    model = null,
    fallbackFrom = null,
    latencyMs = null,
    usage = null,
    citations = [],
    toolTrace = [],
    executionStatus = null,
    terminationReason = null,
    agentProfile = null
  },
  deps = {}
) {
  if (!userId) {
    throw createPersistenceError('Authenticated user is required.', { status: 401, code: 'UNAUTHORIZED' });
  }
  if (!generationId || typeof generationId !== 'string') {
    throw createPersistenceError('generationId is required for atomic message persistence.', {
      status: 400,
      code: 'MISSING_GENERATION_ID'
    });
  }
  if (!isMongoConnected()) {
    throw createPersistenceError('Database temporarily unavailable.', {
      status: 503,
      code: 'DB_UNAVAILABLE'
    });
  }

  const convRepo = deps.ConversationRepo || ConversationRepo;
  const msgRepo = deps.MessageRepo || MessageRepo;
  const attRepo = deps.AttachmentRepo || AttachmentRepo;
  const startSessionFn = deps.startSession || (() => mongoose.startSession());

  // 1. Idempotency check — prevent duplicate messages on retried requests
  const existing = await msgRepo.findPairByGenerationIdForUser(generationId, userId);
  if (existing.userMessage && existing.assistantMessage) {
    const conv = await convRepo.findByIdForUser(existing.userMessage.conversationId, userId);
    return {
      conversation: conv,
      conversationId: existing.userMessage.conversationId.toString(),
      userMessage: formatPersistedMessage(existing.userMessage),
      assistantMessage: formatPersistedMessage(existing.assistantMessage),
      usedTransaction: false,
      deduplicated: true
    };
  }

  // Validate existing conversation ownership if conversationId provided
  let existingConv = null;
  if (conversationId) {
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      throw createPersistenceError('Invalid conversation ID.', {
        status: 400,
        code: 'INVALID_CONVERSATION_ID'
      });
    }
    existingConv = await convRepo.findByIdForUser(conversationId, userId);
    if (!existingConv) {
      throw createPersistenceError('Conversation not found.', {
        status: 404,
        code: 'CONVERSATION_NOT_FOUND'
      });
    }
  }

  // 2. Upload attachments to GridFS before DB transaction (GridFS streams cannot join transactions)
  const uploadedAttachments = [];
  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (!att || !att.data) continue;
      const buffer = decodeAttachmentBuffer(att.data);
      const saved = await attRepo.uploadAndCreate({
        userId,
        name: att.name || 'attachment',
        mimeType: att.mimeType || att.type || 'application/octet-stream',
        buffer,
        extractedText: att.text || ''
      });
      uploadedAttachments.push(saved);
    }
  }

  const attachmentIds = uploadedAttachments.map((a) => a._id);
  const derivedTitle = deriveConversationTitle(userContent, attachments);

  const cleanupUploadedAttachments = async () => {
    for (const att of uploadedAttachments) {
      try {
        await attRepo.deleteByIdForUser(att._id, userId);
      } catch {
        // Best-effort cleanup
      }
    }
  };

  let persistedConv = null;
  let userDoc = null;
  let assistantDoc = null;
  let usedTransaction = false;

  // 3. Primary path: MongoDB ACID transaction
  const session = await startSessionFn();
  try {
    await session.withTransaction(async () => {
      let targetConv = existingConv;
      if (!targetConv) {
        targetConv = await convRepo.create(userId, { title: derivedTitle }, { session });
      }

      userDoc = await msgRepo.create(
        {
          conversationId: targetConv._id,
          userId,
          role: 'user',
          content: userContent,
          attachmentIds,
          generationId
        },
        { session }
      );

      const normalizedCitations =
        Array.isArray(citations) && citations.length > 0 ? citations : undefined;
      const normalizedToolTrace =
        Array.isArray(toolTrace) && toolTrace.length > 0 ? toolTrace.slice(0, 50) : undefined;

      assistantDoc = await msgRepo.create(
        {
          conversationId: targetConv._id,
          userId,
          role: 'assistant',
          content: assistantContent,
          provider,
          model,
          fallbackFrom,
          generationId,
          latencyMs,
          usage,
          ...(normalizedCitations ? { citations: normalizedCitations } : {}),
          ...(normalizedToolTrace ? { toolTrace: normalizedToolTrace } : {}),
          ...(executionStatus ? { executionStatus } : {}),
          ...(terminationReason ? { terminationReason } : {}),
          ...(agentProfile ? { agentProfile } : {})
        },
        { session }
      );

      if (existingConv && (existingConv.title === 'New Chat' || !existingConv.title) && userContent.trim()) {
        await convRepo.renameForUser(targetConv._id, userId, derivedTitle, { session });
      }

      persistedConv =
        (await convRepo.touchOnNewMessage(targetConv._id, userId, 2, { session })) || targetConv;
    });
    usedTransaction = true;
  } catch (txErr) {
    if (!isUnsupportedTransactionError(txErr)) {
      // Handle race condition where another concurrent request with the same generationId committed first
      if (txErr?.code === 11000) {
        await cleanupUploadedAttachments();
        const raced = await msgRepo.findPairByGenerationIdForUser(generationId, userId);
        if (raced.userMessage && raced.assistantMessage) {
          const conv = await convRepo.findByIdForUser(raced.userMessage.conversationId, userId);
          return {
            conversation: conv,
            conversationId: raced.userMessage.conversationId.toString(),
            userMessage: formatPersistedMessage(raced.userMessage),
            assistantMessage: formatPersistedMessage(raced.assistantMessage),
            usedTransaction: true,
            deduplicated: true
          };
        }
      }
      await cleanupUploadedAttachments();
      throw createPersistenceError('Failed to persist chat messages.', {
        status: 500,
        code: 'PERSISTENCE_ERROR',
        cause: txErr
      });
    }

    // 4. Standalone MongoDB fallback with explicit compensating rollback
    let createdConversationId = null;
    const createdMessageIds = [];
    try {
      let targetConv = existingConv;
      if (!targetConv) {
        targetConv = await convRepo.create(userId, { title: derivedTitle });
        createdConversationId = targetConv._id;
      }

      userDoc = await msgRepo.create({
        conversationId: targetConv._id,
        userId,
        role: 'user',
        content: userContent,
        attachmentIds,
        generationId
      });
      createdMessageIds.push(userDoc._id);

      const normalizedCitations =
        Array.isArray(citations) && citations.length > 0 ? citations : undefined;
      const normalizedToolTrace =
        Array.isArray(toolTrace) && toolTrace.length > 0 ? toolTrace.slice(0, 50) : undefined;

      assistantDoc = await msgRepo.create({
        conversationId: targetConv._id,
        userId,
        role: 'assistant',
        content: assistantContent,
        provider,
        model,
        fallbackFrom,
        generationId,
        latencyMs,
        usage,
        ...(normalizedCitations ? { citations: normalizedCitations } : {}),
        ...(normalizedToolTrace ? { toolTrace: normalizedToolTrace } : {}),
        ...(executionStatus ? { executionStatus } : {}),
        ...(terminationReason ? { terminationReason } : {}),
        ...(agentProfile ? { agentProfile } : {})
      });
      createdMessageIds.push(assistantDoc._id);

      if (existingConv && (existingConv.title === 'New Chat' || !existingConv.title) && userContent.trim()) {
        await convRepo.renameForUser(targetConv._id, userId, derivedTitle);
      }

      persistedConv = (await convRepo.touchOnNewMessage(targetConv._id, userId, 2)) || targetConv;
    } catch (standaloneErr) {
      // Compensating rollback: remove any partial messages, newly created conversation, and uploaded blobs
      if (createdMessageIds.length > 0) {
        await msgRepo.deleteByIdsForUser(createdMessageIds, userId).catch(() => {});
      }
      if (createdConversationId) {
        await convRepo.deleteForUser(createdConversationId, userId).catch(() => {});
      }
      await cleanupUploadedAttachments();

      if (standaloneErr?.code === 11000) {
        const raced = await msgRepo.findPairByGenerationIdForUser(generationId, userId);
        if (raced.userMessage && raced.assistantMessage) {
          const conv = await convRepo.findByIdForUser(raced.userMessage.conversationId, userId);
          return {
            conversation: conv,
            conversationId: raced.userMessage.conversationId.toString(),
            userMessage: formatPersistedMessage(raced.userMessage),
            assistantMessage: formatPersistedMessage(raced.assistantMessage),
            usedTransaction: false,
            deduplicated: true
          };
        }
      }

      throw createPersistenceError('Failed to persist chat messages.', {
        status: 500,
        code: 'PERSISTENCE_ERROR',
        cause: standaloneErr
      });
    }
  } finally {
    await session.endSession();
  }

  return {
    conversation: persistedConv,
    conversationId: persistedConv._id.toString(),
    userMessage: formatPersistedMessage(userDoc),
    assistantMessage: formatPersistedMessage(assistantDoc),
    usedTransaction,
    deduplicated: false
  };
}
