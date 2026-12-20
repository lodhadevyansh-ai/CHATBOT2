import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import { config } from '../config/index.js';
import { isMongoConnected, getMongoStatus } from '../db/mongo.js';
import { jsonReadFallback } from '../db/jsonFallback.js';
import { ConversationRepo, MessageRepo, AttachmentRepo, ToolExecutionLogRepo } from '../repositories/index.js';
import { activeExecutions } from '../agents/activeExecutions.js';
import { buildExecutionOwnerKey } from '../agents/executionContext.js';
import { confirmationManager } from '../agents/confirmationPolicy.js';
import { agentProfileRegistry, GENERAL_PROFILE_ID } from '../agents/profiles/index.js';
import Document from '../models/Document.js';
import TranslationHistory from '../models/TranslationHistory.js';
import { normalizeDocumentScope } from '../rag/chatRetrievalService.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { optionalAuth } from '../middleware/optionalAuth.js';
import { aiLimiter, guestGenerateLimiter } from '../middleware/rateLimit.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { generateAIResponse, generateAIResponseStream, processCodeAssistantTaskDetailed } from '../services/aiService.js';
import { generateAIImageDetailed } from '../services/imageService.js';
import {
  translationService,
  isValidLanguageCode,
  normalizeLanguageCode
} from '../services/translationService.js';
import {
  getUserMemories,
  getUserMemoriesPaginated,
  MEMORY_PAGINATION_DEFAULTS,
  saveMemory,
  updateMemory,
  deleteMemory,
  clearUserMemories,
  getPendingMemories,
  confirmPendingMemory,
  rejectPendingMemory
} from '../services/memoryService.js';
import { analyticsService } from '../services/analyticsService.js';
import {
  resolveOrValidateConversation,
  findExistingGenerationPair,
  persistMessagePairAtomic
} from '../services/chatPersistenceService.js';
import { getUserRoom } from '../socket/index.js';

const router = express.Router();

const uploadBodyParser = express.json({ limit: config.uploadLimit });

function generateRateLimit(req, res, next) {
  if (req.isGuest) {
    return guestGenerateLimiter(req, res, next);
  }
  return aiLimiter(req, res, next);
}

function formatConversationSummary(doc) {
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : doc.id,
    userId: doc.userId ? doc.userId.toString() : doc.userId,
    title: doc.title,
    messageCount: doc.messageCount ?? (Array.isArray(doc.messages) ? doc.messages.length : 0),
    documentIds: Array.isArray(doc.documentIds) ? doc.documentIds.map((id) => id.toString()) : [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt
  };
}

/**
 * Reconstruct legacy Q&A message pairs from ordered MongoDB Message documents
 * so the existing React frontend renders conversations without breaking changes.
 */
function buildQAPairs(messages = [], attachmentMap = new Map()) {
  const pairs = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'user') {
      const next = messages[i + 1];
      const hasAnswer = next && next.role === 'assistant';
      const attachments = (m.attachmentIds || [])
        .map((id) => attachmentMap.get(id.toString()))
        .filter(Boolean)
        .map((att) => ({
          id: att._id.toString(),
          name: att.name,
          type: att.mimeType,
          mimeType: att.mimeType,
          isImage: Boolean(att.mimeType && att.mimeType.startsWith('image/')),
          size: att.size
        }));

      pairs.push({
        id: m._id.toString(),
        userMessageId: m._id.toString(),
        ...(hasAnswer ? { assistantMessageId: next._id.toString() } : {}),
        question: m.content || '',
        answer: hasAnswer ? (next.content || '') : '',
        attachments,
        timestamp: m.createdAt,
        ...(hasAnswer && next.provider ? { provider: next.provider } : {}),
        ...(hasAnswer && next.model ? { model: next.model } : {}),
        ...(hasAnswer && next.fallbackFrom ? { fallbackFrom: next.fallbackFrom } : {}),
        ...(hasAnswer && typeof next.latencyMs === 'number' ? { latencyMs: next.latencyMs } : {}),
        ...(hasAnswer && next.usage ? { usage: next.usage } : {}),
        ...(hasAnswer && Array.isArray(next.citations) && next.citations.length > 0
          ? { citations: next.citations }
          : {}),
        ...(hasAnswer && Array.isArray(next.toolTrace) && next.toolTrace.length > 0
          ? { toolTrace: next.toolTrace }
          : {}),
        ...(hasAnswer && next.executionStatus ? { executionStatus: next.executionStatus } : {}),
        ...(hasAnswer && next.terminationReason ? { terminationReason: next.terminationReason } : {}),
        ...(hasAnswer && next.agentProfile && agentProfileRegistry.has(next.agentProfile)
          ? { agentProfile: next.agentProfile }
          : {})
      });
      if (hasAnswer) i += 1;
    } else if (m.role === 'assistant') {
      pairs.push({
        id: m._id.toString(),
        question: '',
        answer: m.content || '',
        attachments: [],
        timestamp: m.createdAt
      });
    }
  }
  return pairs;
}

function decodeAttachmentBuffer(rawData) {
  if (!rawData) return Buffer.alloc(0);
  if (Buffer.isBuffer(rawData)) return rawData;
  if (typeof rawData === 'string') {
    const base64 = rawData.includes(',') ? rawData.split(',')[1] : rawData;
    return Buffer.from(base64, 'base64');
  }
  return Buffer.alloc(0);
}

// POST /api/chat/translate - On-Demand Message Translation Endpoint (authenticated + rate-limited + bounded concurrency)
router.post(
  '/translate',
  requireAuth,
  aiLimiter,
  validateBody({
    text: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 20000,
      requiredMessage: 'Text content is required for translation.'
    },
    targetLanguage: { type: 'string', maxLength: 32 },
    sourceLanguage: { type: 'string', maxLength: 32 }
  }),
  async (req, res) => {
    const abortController = new AbortController();
    const handleDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', handleDisconnect);
    req.on('aborted', handleDisconnect);

    try {
      const { text, targetLanguage, sourceLanguage } = req.body;
      const effectiveTarget = targetLanguage || 'en';
      const result = await translationService.translateDetailed(text, effectiveTarget, {
        sourceLanguage: sourceLanguage || 'auto',
        userId: req.user.id,
        signal: abortController.signal
      });

      analyticsService.trackFeature('translation', 'auto', req.user.id);
      if (isMongoConnected() && !result.unchanged && result.translatedText) {
        await TranslationHistory.create({
          userId: req.user.id,
          sourceLanguage: result.sourceLanguage || 'auto',
          targetLanguage: result.targetLanguage || effectiveTarget,
          sourceText: text.slice(0, 2000),
          translatedText: result.translatedText.slice(0, 4000),
          provider: result.provider || 'gtx',
          isOfficialApi: Boolean(result.isOfficialApi)
        }).catch(() => {});
      }
      res.json({
        translatedText: result.translatedText,
        originalText: text,
        sourceLanguage: result.sourceLanguage,
        targetLanguage: result.targetLanguage,
        cached: result.cached,
        unchanged: result.unchanged,
        provider: result.provider,
        isOfficialApi: Boolean(result.isOfficialApi)
      });
    } catch (err) {
      if (abortController.signal.aborted || err?.code === 'TRANSLATION_ABORTED') {
        if (!res.writableEnded) res.end();
        return;
      }
      const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      const safeMessage =
        err?.name === 'TranslationError'
          ? err.message
          : 'Failed to complete translation.';
      console.error('Error in translation endpoint:', err?.code || 'TRANSLATION_ERROR');
      res.status(status).json({
        error: safeMessage,
        code: err?.code || 'TRANSLATION_ERROR'
      });
    } finally {
      res.off('close', handleDisconnect);
      req.off('aborted', handleDisconnect);
    }
  }
);

// GET /api/chat/translations — Paginated user-scoped translation history (Phase 5)
router.get('/translations', requireAuth, async (req, res) => {
  try {
    if (!isMongoConnected()) return res.status(503).json({ error: 'Database temporarily unavailable.' });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;
    const filter = { userId: req.user.id };
    const [items, total] = await Promise.all([
      TranslationHistory.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      TranslationHistory.countDocuments(filter)
    ]);
    return res.json({
      translations: items.map((t) => ({
        id: t._id.toString(),
        sourceLanguage: t.sourceLanguage,
        targetLanguage: t.targetLanguage,
        sourceText: t.sourceText,
        translatedText: t.translatedText,
        provider: t.provider,
        isOfficialApi: Boolean(t.isOfficialApi),
        createdAt: t.createdAt
      })),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load translation history.' });
  }
});

// DELETE /api/chat/translations/:id — Delete owner's translation history entry (Phase 5)
router.delete('/translations/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: 'Invalid translation ID.' });
    const deleted = await TranslationHistory.findOneAndDelete({ _id: id, userId: req.user.id });
    if (!deleted) return res.status(404).json({ error: 'Translation record not found.' });
    return res.json({ ok: true, id });
  } catch {
    return res.status(500).json({ error: 'Failed to delete translation record.' });
  }
});

// POST /api/chat/generate-image - AI Image Generation Endpoint (authenticated + rate-limited + persisted)
router.post(
  '/generate-image',
  requireAuth,
  aiLimiter,
  validateBody({
    prompt: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 2000,
      requiredMessage: 'Image prompt is required.'
    },
    conversationId: { type: 'string', maxLength: 64 }
  }),
  async (req, res) => {
    try {
      const { prompt, conversationId } = req.body;
      const result = await generateAIImageDetailed(prompt, {
        userId: req.user.id,
        conversationId: conversationId && mongoose.Types.ObjectId.isValid(conversationId) ? conversationId : null
      });
      analyticsService.trackFeature('image_generation', result.model || result.provider, req.user.id, result.provider);
      analyticsService.trackMessage({ userId: req.user.id, model: result.model || result.provider, command: '/image' });
      res.json({
        response: result.response,
        provider: result.provider,
        providerLabel: result.providerLabel,
        model: result.model,
        fallbackFrom: result.fallbackFrom,
        imageUrl: result.imageUrl,
        persisted: result.persisted,
        attachmentId: result.attachmentId,
        moderation: result.moderation
      });
    } catch (err) {
      if (err?.code === 'MODERATION_BLOCKED') {
        return res.status(400).json({ error: err.message, code: err.code, moderation: err.moderation });
      }
      console.error('Error generating image:', err.message);
      res.status(500).json({ error: 'Failed to generate image.' });
    }
  }
);

// POST /api/chat/code-assistant - Code Assistant (authenticated + rate-limited)
router.post(
  '/code-assistant',
  requireAuth,
  aiLimiter,
  validateBody({
    code: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 50000,
      requiredMessage: 'Code content is required.'
    },
    language: { type: 'string', maxLength: 32 },
    mode: { type: 'string', enum: ['full', 'explain', 'bugs', 'optimize', 'complexity'] },
    model: { type: 'string', maxLength: 32 }
  }),
  async (req, res) => {
    const startTime = Date.now();
    try {
      const { code, language, mode, model } = req.body;
      const result = await processCodeAssistantTaskDetailed(
        code,
        language || 'auto',
        mode || 'full',
        model || 'auto'
      );
      const latencyMs = Math.max(0, Date.now() - startTime);

      if (result.isOffline) {
        // Offline heuristic analysis must NOT be recorded as an external AI generation
        await analyticsService.trackFeature('offline_code_analysis', null, req.user.id, null);
      } else {
        await analyticsService.trackFeature('code_assistant', result.model, req.user.id, result.provider);
        await analyticsService.trackGeneration({
          generationId: crypto.randomUUID(),
          userId: req.user.id,
          isGuest: false,
          provider: result.provider,
          model: result.model,
          fallbackFrom: result.fallbackFrom,
          usage: result.usage,
          latencyMs,
          command: '/code',
          requestType: 'code-assistant',
          status: 'ok'
        });
      }

      res.json({
        analysis: result.analysis,
        structured: result.structured ?? null,
        structuredValid: Boolean(result.structuredValid),
        languageDetection: result.languageDetection ?? null,
        execution: result.execution ?? { enabled: false },
        isOffline: result.isOffline,
        analysisSource: result.analysisSource,
        provider: result.provider,
        model: result.model,
        usage: result.usage,
        fallbackFrom: result.fallbackFrom
      });
    } catch (err) {
      console.error('Error in code assistant endpoint:', err.message);
      res.status(500).json({ error: 'Failed to complete code assistant analysis.' });
    }
  }
);

// POST /api/chat/generate - Generate AI response (authenticated: atomic server-side persistence; guest: rate-limited, no persistence)
router.post(
  '/generate',
  uploadBodyParser,
  optionalAuth,
  generateRateLimit,
  validateBody({
    prompt: { type: 'string', maxLength: 50000 },
    history: { type: 'array', maxItems: 100 },
    attachments: { type: 'array', maxItems: 10 },
    model: { type: 'string', maxLength: 128 },
    provider: { type: 'string', maxLength: 64 },
    conversationId: { type: 'string', maxLength: 64 },
    idempotencyKey: { type: 'string', maxLength: 128 },
    targetLanguage: { type: 'string', maxLength: 32 },
    language: { type: 'string', maxLength: 32 },
    documentScope: { type: 'string', maxLength: 32 },
    documentIds: { type: 'array', maxItems: 50 },
    allowedTools: { type: 'array', maxItems: 30 },
    agentProfile: { type: 'string', maxLength: 40 },
    deepResearch: { type: 'boolean' }
  }),
  async (req, res) => {
    const io = req.app.get('io');
    const startTime = Date.now();
    const {
      prompt,
      history,
      attachments,
      model,
      provider,
      conversationId,
      idempotencyKey,
      targetLanguage,
      language,
      documentScope,
      documentIds,
      allowedTools,
      agentProfile,
      deepResearch
    } = req.body;
    const generationId =
      typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : crypto.randomUUID();
    try {
      if (!prompt && (!attachments || attachments.length === 0)) {
        return res.status(400).json({ error: 'Prompt or attachment is required.' });
      }

      // Pre-generation conversation validation & ownership check for authenticated users
      if (!req.isGuest && conversationId) {
        try {
          await resolveOrValidateConversation({ userId: req.user.id, conversationId });
        } catch (convErr) {
          return res.status(convErr.status || 400).json({ error: convErr.message });
        }
      }

      // Idempotent replay check when client supplies an explicit idempotencyKey
      if (!req.isGuest && typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
        const existingPair = await findExistingGenerationPair({ generationId, userId: req.user.id });
        if (existingPair) {
          return res.json({
            response: existingPair.assistantMessage.content,
            newMemories: [],
            totalMemoriesCount: 0,
            generationId,
            provider: existingPair.assistantMessage.provider,
            model: existingPair.assistantMessage.model,
            usage: existingPair.assistantMessage.usage,
            citations: existingPair.assistantMessage.citations || [],
            fallbackFrom: existingPair.assistantMessage.fallbackFrom,
            latencyMs: existingPair.assistantMessage.latencyMs ?? 0,
            conversationId: existingPair.assistantMessage.conversationId,
            conversationTitle: existingPair.conversation?.title || null,
            userMessage: existingPair.userMessage,
            assistantMessage: existingPair.assistantMessage,
            messageId: existingPair.assistantMessage.id,
            deduplicated: true
          });
        }
      }

      const persistenceUserId = req.isGuest ? null : req.user.id;
      const analyticsUserId = req.isGuest ? req.guestId : req.user.id;
      const userRoom = !req.isGuest && req.user?.id ? getUserRoom(req.user.id) : null;
      const rawLang = targetLanguage || language || 'en';
      if (!isValidLanguageCode(rawLang, { allowAuto: true })) {
        return res.status(400).json({ error: `Unsupported language "${rawLang}".` });
      }
      const chosenLang = normalizeLanguageCode(rawLang, { allowAuto: true }) || 'en';
      const resolvedDocScope = normalizeDocumentScope(documentScope, 'global');
      if (!resolvedDocScope) {
        return res.status(400).json({
          error: `Unsupported documentScope "${documentScope}". Allowed values: global, conversation, none.`
        });
      }
      if (resolvedDocScope === 'conversation' && (req.isGuest || !conversationId)) {
        return res.status(400).json({
          error: 'Conversation-scoped document retrieval requires an authenticated user and a valid conversationId.'
        });
      }
      const resolvedProfile = agentProfileRegistry.resolve(agentProfile);
      if (!resolvedProfile.ok) {
        return res.status(400).json({ error: resolvedProfile.error });
      }
      if (deepResearch === true && resolvedProfile.profileId !== 'research') {
        return res.status(400).json({
          error: 'Deep Research mode requires the Research Assistant profile (agentProfile: "research").'
        });
      }

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_start', { model: model || 'auto' });
      }

      const result = await generateAIResponse(
        prompt || '',
        history || [],
        attachments || [],
        model || 'auto',
        persistenceUserId,
        chosenLang,
        {
          requestedProvider: provider || null,
          conversationId: conversationId || null,
          documentScope: req.isGuest ? 'none' : resolvedDocScope,
          documentIds: Array.isArray(documentIds) ? documentIds : [],
          executionId: generationId,
          guestId: req.isGuest ? req.guestId : null,
          agentProfile: resolvedProfile.profile || resolvedProfile.profileId,
          deepResearch: Boolean(deepResearch),
          requestedAllowList: Array.isArray(allowedTools) ? allowedTools : null,
          onExecutionEvent: (evt) => {
            if (io && userRoom) {
              io.to(userRoom).emit('agent:progress', evt);
            }
          },
          onResearchEvent: (eventName, payload) => {
            if (io && userRoom) {
              io.to(userRoom).emit(eventName, payload);
            }
          },
          onConfirmationEvent: (eventName, payload) => {
            if (io && userRoom) {
              io.to(userRoom).emit(eventName, payload);
            }
          }
        }
      );

      const latencyMs = Math.max(0, Date.now() - startTime);
      const aiResponse = typeof result === 'string' ? result : result.response;
      const newMemories = req.isGuest ? [] : (result.newMemories || []);
      const pendingMemories = req.isGuest ? [] : (result.pendingMemories || []);
      const userMemories = req.isGuest ? [] : (result.userMemories || []);
      const actualProvider = result?.provider ?? null;
      const actualModel = result?.model ?? null;
      const actualUsage = result?.usage ?? null;
      const validatedCitations = req.isGuest ? [] : (Array.isArray(result?.citations) ? result.citations : []);
      const toolTrace = Array.isArray(result?.toolTrace) ? result.toolTrace : [];
      const executionId = result?.executionId || generationId;
      const executionStatus = result?.executionStatus || 'completed';
      const terminationReason = result?.terminationReason || null;
      const effectiveAgentProfile = result?.agentProfile || resolvedProfile.profileId || GENERAL_PROFILE_ID;
      const costEstimate = result?.costEstimate || null;
      const fallbackFrom = result?.fallbackFrom ?? null;
      const generationSucceeded = Boolean(actualProvider);

      // Server-side atomic persistence of user + assistant messages for authenticated users
      let persisted = null;
      if (!req.isGuest && generationSucceeded && isMongoConnected()) {
        try {
          persisted = await persistMessagePairAtomic({
            userId: req.user.id,
            conversationId: conversationId || null,
            userContent: prompt || '',
            assistantContent: aiResponse || '',
            attachments: attachments || [],
            generationId,
            provider: actualProvider,
            model: actualModel,
            fallbackFrom,
            latencyMs,
            usage: actualUsage,
            citations: validatedCitations,
            toolTrace,
            executionStatus,
            terminationReason,
            agentProfile: effectiveAgentProfile
          });
        } catch (persistErr) {
          console.error('Error persisting chat messages:', persistErr?.code || 'PERSISTENCE_ERROR');
          if (io && userRoom) {
            io.to(userRoom).emit('bot_typing_stop');
          }
          return res.status(persistErr?.status || 500).json({ error: 'Failed to persist chat messages.' });
        }
      }

      const persistedConversationId = persisted?.conversation?._id || null;
      const persistedAssistantMessageId = persisted?.assistantMessage?.id
        ? new mongoose.Types.ObjectId(persisted.assistantMessage.id)
        : null;

      const detectedCmd = (prompt && prompt.trim().startsWith('/')) ? prompt.trim().split(' ')[0] : null;
      // Safely await analytics persistence; DB failure never fails a successful chat generation
      await analyticsService.trackGeneration({
        generationId,
        userId: analyticsUserId,
        isGuest: req.isGuest,
        conversationId: persistedConversationId,
        messageId: persistedAssistantMessageId,
        provider: actualProvider,
        model: actualModel,
        fallbackFrom,
        usage: actualUsage,
        latencyMs,
        command: detectedCmd,
        language: chosenLang,
        requestType: actualProvider === 'tool' ? 'tool' : 'chat',
        status: generationSucceeded ? 'ok' : 'error'
      });

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
        io.to(userRoom).emit('instant_message_received', {
          type: 'ai_response',
          response: aiResponse,
          generationId,
          provider: actualProvider,
          model: actualModel,
          usage: actualUsage,
          fallbackFrom,
          latencyMs,
          timestamp: new Date().toISOString(),
          newMemories: newMemories
        });
      }

      res.json({
        response: aiResponse,
        newMemories: newMemories,
        pendingMemories: pendingMemories,
        totalMemoriesCount: userMemories.length,
        generationId,
        executionId,
        executionStatus,
        terminationReason,
        agentProfile: effectiveAgentProfile,
        costEstimate,
        toolTrace,
        provider: actualProvider,
        model: actualModel,
        usage: actualUsage,
        citations: validatedCitations,
        fallbackFrom,
        latencyMs,
        ...(persisted
          ? {
              conversationId: persisted.conversationId,
              conversationTitle: persisted.conversation?.title || null,
              userMessage: persisted.userMessage,
              assistantMessage: persisted.assistantMessage,
              messageId: persisted.assistantMessage.id
            }
          : {})
      });
    } catch (err) {
      const userRoom = !req.isGuest && req.user?.id ? getUserRoom(req.user.id) : null;
      const safeCodes = new Set([
        'INVALID_PDF',
        'ENCRYPTED_PDF',
        'EMPTY_PDF',
        'EMPTY_FILE',
        'FILE_TOO_LARGE',
        'OCR_FAILED',
        'OCR_UNAVAILABLE',
        'PDF_EXTRACTION_FAILED',
        'UNSUPPORTED_FILE_TYPE',
        'RATE_LIMIT',
        'RATE_LIMITED'
      ]);
      const isSafeUserErr = Boolean(err?.code && safeCodes.has(err.code));
      const statusCode = isSafeUserErr && Number.isInteger(err?.status) ? err.status : 500;
      const safeMessage = isSafeUserErr && typeof err?.message === 'string' && err.message.trim()
        ? err.message.trim().slice(0, 300)
        : 'Failed to generate AI response.';
      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
        io.to(userRoom).emit('ai_error', { error: safeMessage, code: err?.code || 'GENERATION_ERROR' });
      }
      console.error('Error generating AI response:', err?.code || err?.message);
      res.status(statusCode).json({ error: safeMessage, code: err?.code || 'GENERATION_ERROR' });
    }
  }
);

// POST /api/chat/generate/stream - Real-time SSE AI response streaming with atomic server-side persistence (Phases 2.9 & 2.10)
router.post(
  '/generate/stream',
  uploadBodyParser,
  optionalAuth,
  generateRateLimit,
  validateBody({
    prompt: { type: 'string', maxLength: 50000 },
    history: { type: 'array', maxItems: 100 },
    attachments: { type: 'array', maxItems: 10 },
    model: { type: 'string', maxLength: 128 },
    provider: { type: 'string', maxLength: 64 },
    conversationId: { type: 'string', maxLength: 64 },
    idempotencyKey: { type: 'string', maxLength: 128 },
    targetLanguage: { type: 'string', maxLength: 32 },
    language: { type: 'string', maxLength: 32 },
    documentScope: { type: 'string', maxLength: 32 },
    documentIds: { type: 'array', maxItems: 50 },
    allowedTools: { type: 'array', maxItems: 30 },
    agentProfile: { type: 'string', maxLength: 40 },
    deepResearch: { type: 'boolean' }
  }),
  async (req, res) => {
    const io = req.app.get('io');
    const startTime = Date.now();
    const {
      prompt,
      history,
      attachments,
      model,
      provider,
      conversationId,
      idempotencyKey,
      targetLanguage,
      language,
      documentScope,
      documentIds,
      allowedTools,
      agentProfile,
      deepResearch
    } = req.body;
    const generationId =
      typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : crypto.randomUUID();

    if (!prompt && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'Prompt or attachment is required.' });
    }

    // Validate & authorize conversation BEFORE starting SSE stream
    if (!req.isGuest && conversationId) {
      try {
        await resolveOrValidateConversation({ userId: req.user.id, conversationId });
      } catch (convErr) {
        return res.status(convErr.status || 400).json({ error: convErr.message });
      }
    }

    const persistenceUserId = req.isGuest ? null : req.user.id;
    const analyticsUserId = req.isGuest ? req.guestId : req.user.id;
    const userRoom = !req.isGuest && req.user?.id ? getUserRoom(req.user.id) : null;
    const rawLang = targetLanguage || language || 'en';
    if (!isValidLanguageCode(rawLang, { allowAuto: true })) {
      return res.status(400).json({ error: `Unsupported language "${rawLang}".` });
    }
    const chosenLang = normalizeLanguageCode(rawLang, { allowAuto: true }) || 'en';
    const resolvedDocScope = normalizeDocumentScope(documentScope, 'global');
    if (!resolvedDocScope) {
      return res.status(400).json({
        error: `Unsupported documentScope "${documentScope}". Allowed values: global, conversation, none.`
      });
    }
    if (resolvedDocScope === 'conversation' && (req.isGuest || !conversationId)) {
      return res.status(400).json({
        error: 'Conversation-scoped document retrieval requires an authenticated user and a valid conversationId.'
      });
    }
    const resolvedProfile = agentProfileRegistry.resolve(agentProfile);
    if (!resolvedProfile.ok) {
      return res.status(400).json({ error: resolvedProfile.error });
    }
    if (deepResearch === true && resolvedProfile.profileId !== 'research') {
      return res.status(400).json({
        error: 'Deep Research mode requires the Research Assistant profile (agentProfile: "research").'
      });
    }
    const detectedCmd = (prompt && prompt.trim().startsWith('/')) ? prompt.trim().split(' ')[0] : null;

    // Set SSE response headers
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const abortController = new AbortController();
    let closed = false;
    let terminalSent = false;
    let streamedText = '';

    const handleDisconnect = () => {
      if (!res.writableEnded) {
        closed = true;
        abortController.abort();
      }
    };

    res.on('close', handleDisconnect);
    req.on('aborted', handleDisconnect);

    const sendEvent = (eventName, payload) => {
      if (closed || res.writableEnded || res.destroyed) return false;
      const isTerminal = eventName === 'done' || eventName === 'error';
      if (isTerminal) {
        if (terminalSent) return false;
        terminalSent = true;
      }
      try {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        if (typeof res.flush === 'function') {
          res.flush();
        }
        return true;
      } catch {
        closed = true;
        return false;
      }
    };

    if (io && userRoom) {
      io.to(userRoom).emit('bot_typing_start', { model: model || 'auto' });
    }

    sendEvent('start', {
      generationId,
      executionId: generationId,
      requestedModel: model || 'auto',
      timestamp: new Date().toISOString()
    });

    try {
      // Idempotent replay check when client supplies an explicit idempotencyKey
      if (!req.isGuest && typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
        const existingPair = await findExistingGenerationPair({ generationId, userId: req.user.id });
        if (existingPair) {
          const replayContent = existingPair.assistantMessage.content || '';
          if (replayContent) {
            sendEvent('token', { delta: replayContent });
          }
          const replayMeta = {
            generationId,
            provider: existingPair.assistantMessage.provider,
            model: existingPair.assistantMessage.model,
            usage: existingPair.assistantMessage.usage,
            citations: existingPair.assistantMessage.citations || [],
            fallbackFrom: existingPair.assistantMessage.fallbackFrom,
            latencyMs: existingPair.assistantMessage.latencyMs ?? 0,
            streamed: false,
            deduplicated: true,
            newMemories: [],
            totalMemoriesCount: 0,
            conversationId: existingPair.assistantMessage.conversationId,
            conversationTitle: existingPair.conversation?.title || null,
            userMessage: existingPair.userMessage,
            assistantMessage: existingPair.assistantMessage,
            messageId: existingPair.assistantMessage.id
          };
          sendEvent('metadata', replayMeta);
          sendEvent('done', { ...replayMeta, response: replayContent });
          if (io && userRoom) {
            io.to(userRoom).emit('bot_typing_stop');
          }
          return;
        }
      }

      const result = await generateAIResponseStream(
        prompt || '',
        history || [],
        attachments || [],
        model || 'auto',
        persistenceUserId,
        chosenLang,
        {
          signal: abortController.signal,
          requestedProvider: provider || null,
          conversationId: conversationId || null,
          documentScope: req.isGuest ? 'none' : resolvedDocScope,
          documentIds: Array.isArray(documentIds) ? documentIds : [],
          executionId: generationId,
          guestId: req.isGuest ? req.guestId : null,
          agentProfile: resolvedProfile.profile || resolvedProfile.profileId,
          deepResearch: Boolean(deepResearch),
          requestedAllowList: Array.isArray(allowedTools) ? allowedTools : null,
          onExecutionEvent: (evt) => {
            if (!closed && !abortController.signal.aborted) {
              sendEvent('progress', evt);
            }
            if (io && userRoom) {
              io.to(userRoom).emit('agent:progress', evt);
            }
          },
          onResearchEvent: (eventName, payload) => {
            if (!closed && !abortController.signal.aborted) {
              sendEvent('research', payload);
            }
            if (io && userRoom) {
              io.to(userRoom).emit(eventName, payload);
            }
          },
          onConfirmationEvent: (eventName, payload) => {
            if (!closed && !abortController.signal.aborted) {
              sendEvent('confirmation', { event: eventName, ...payload });
            }
            if (io && userRoom) {
              io.to(userRoom).emit(eventName, payload);
            }
          },
          onToken: (delta) => {
            if (closed || abortController.signal.aborted) return;
            streamedText += delta;
            sendEvent('token', { delta });
          }
        }
      );

      // Do not persist or emit done if client cancelled/disconnected before completion
      if (closed || abortController.signal.aborted) {
        const abortErr = new Error('Client disconnected before stream completion.');
        abortErr.code = 'ABORTED';
        abortErr.callerAborted = true;
        throw abortErr;
      }

      const latencyMs = Math.max(0, Date.now() - startTime);
      const aiResponse = typeof result === 'string' ? result : result.response;
      const newMemories = req.isGuest ? [] : (result.newMemories || []);
      const pendingMemories = req.isGuest ? [] : (result.pendingMemories || []);
      const userMemories = req.isGuest ? [] : (result.userMemories || []);
      const actualProvider = result?.provider ?? null;
      const actualModel = result?.model ?? null;
      const actualUsage = result?.usage ?? null;
      const validatedCitations = req.isGuest ? [] : (Array.isArray(result?.citations) ? result.citations : []);
      const toolTrace = Array.isArray(result?.toolTrace) ? result.toolTrace : [];
      const executionId = result?.executionId || generationId;
      const executionStatus = result?.executionStatus || 'completed';
      const terminationReason = result?.terminationReason || null;
      const effectiveAgentProfile = result?.agentProfile || resolvedProfile.profileId || GENERAL_PROFILE_ID;
      const costEstimate = result?.costEstimate || null;
      const fallbackFrom = result?.fallbackFrom ?? null;
      const streamed = Boolean(result?.streamed);
      const generationSucceeded = Boolean(actualProvider);

      // Atomic server-side persistence of user + assistant messages after successful completion
      let persisted = null;
      if (!req.isGuest && generationSucceeded && isMongoConnected()) {
        persisted = await persistMessagePairAtomic({
          userId: req.user.id,
          conversationId: conversationId || null,
          userContent: prompt || '',
          assistantContent: aiResponse || '',
          attachments: attachments || [],
          generationId,
          provider: actualProvider,
          model: actualModel,
          fallbackFrom,
          latencyMs,
          usage: actualUsage,
          citations: validatedCitations,
          toolTrace,
          executionStatus,
          terminationReason,
          agentProfile: effectiveAgentProfile
        });
      }

      const persistedConversationId = persisted?.conversation?._id || null;
      const persistedAssistantMessageId = persisted?.assistantMessage?.id
        ? new mongoose.Types.ObjectId(persisted.assistantMessage.id)
        : null;

      await analyticsService.trackGeneration({
        generationId,
        userId: analyticsUserId,
        isGuest: req.isGuest,
        conversationId: persistedConversationId,
        messageId: persistedAssistantMessageId,
        provider: actualProvider,
        model: actualModel,
        fallbackFrom,
        usage: actualUsage,
        latencyMs,
        command: detectedCmd,
        language: chosenLang,
        requestType: actualProvider === 'tool' ? 'tool' : 'chat',
        status: generationSucceeded ? 'ok' : 'error'
      });

      const metaPayload = {
        generationId,
        executionId,
        executionStatus,
        terminationReason,
        agentProfile: effectiveAgentProfile,
        costEstimate,
        toolTrace,
        provider: actualProvider,
        model: actualModel,
        usage: actualUsage,
        citations: validatedCitations,
        fallbackFrom,
        latencyMs,
        streamed,
        newMemories,
        pendingMemories,
        totalMemoriesCount: userMemories.length,
        ...(persisted
          ? {
              conversationId: persisted.conversationId,
              conversationTitle: persisted.conversation?.title || null,
              userMessage: persisted.userMessage,
              assistantMessage: persisted.assistantMessage,
              messageId: persisted.assistantMessage.id
            }
          : {})
      };

      sendEvent('metadata', metaPayload);
      sendEvent('done', {
        ...metaPayload,
        response: aiResponse
      });

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
      }
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startTime);
      const wasAborted = Boolean(closed || abortController.signal.aborted || err?.callerAborted || err?.code === 'ABORTED');
      const isPersistenceErr = err?.code === 'PERSISTENCE_ERROR';

      // Record cancelled / failed stream with non-success status (never counted as successful generation)
      await analyticsService.trackGeneration({
        generationId,
        userId: analyticsUserId,
        isGuest: req.isGuest,
        conversationId: null,
        messageId: null,
        provider: err?.provider && err.provider !== 'router' ? err.provider : null,
        model: null,
        fallbackFrom: null,
        usage: null,
        latencyMs,
        command: detectedCmd,
        language: chosenLang,
        requestType: 'chat',
        status: 'error'
      }).catch(() => {});

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
      }

      if (!wasAborted) {
        const safeCodes = new Set([
          'INVALID_PDF',
          'ENCRYPTED_PDF',
          'EMPTY_PDF',
          'EMPTY_FILE',
          'FILE_TOO_LARGE',
          'OCR_FAILED',
          'OCR_UNAVAILABLE',
          'PDF_EXTRACTION_FAILED',
          'UNSUPPORTED_FILE_TYPE',
          'RATE_LIMIT',
          'RATE_LIMITED'
        ]);
        const isSafeUserErr = Boolean(err?.code && safeCodes.has(err.code));
        const safeStreamMsg = isPersistenceErr
          ? 'Failed to persist chat messages.'
          : isSafeUserErr && typeof err?.message === 'string' && err.message.trim()
            ? err.message.trim().slice(0, 300)
            : 'Failed to stream AI response.';
        console.error('Error streaming AI response:', err?.code || 'STREAM_ERROR');
        sendEvent('error', {
          generationId,
          error: safeStreamMsg,
          code: err?.code || 'STREAM_ERROR',
          partial: streamedText.length > 0
        });
      }
    } finally {
      res.off('close', handleDisconnect);
      req.off('aborted', handleDisconnect);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  }
);

// GET /api/chat/profiles - List available specialized agent profiles (Phase 4.5)
router.get('/profiles', optionalAuth, (req, res) => {
  const permContext = {
    userId: req.isGuest ? null : req.user?.id,
    isGuest: Boolean(req.isGuest)
  };
  return res.json({
    defaultProfile: GENERAL_PROFILE_ID,
    profiles: agentProfileRegistry.listPublic(permContext)
  });
});

// POST /api/chat/executions/:executionId/cancel - Ownership-verified cancellation of an active agent execution (Phase 4.4)
router.post('/executions/:executionId/cancel', optionalAuth, (req, res) => {
  const executionId = typeof req.params.executionId === 'string' ? req.params.executionId.trim() : '';
  if (!executionId || executionId.length > 128) {
    return res.status(400).json({ error: 'Invalid execution ID.' });
  }

  const ownerKey = buildExecutionOwnerKey({
    userId: req.isGuest ? null : req.user?.id,
    guestId: req.isGuest ? req.guestId : null,
    isGuest: Boolean(req.isGuest)
  });

  const result = activeExecutions.cancel({
    executionId,
    ownerKey,
    reason: 'user_cancelled'
  });

  if (result.status === 'forbidden') {
    return res.status(403).json({
      error: 'You are not authorized to cancel this execution.',
      executionId,
      status: 'forbidden'
    });
  }

  if (result.status === 'not_found') {
    return res.status(404).json({
      error: 'Active execution not found or already completed.',
      executionId,
      status: 'not_found'
    });
  }

  // Invalidate any pending HITL confirmations bound to this cancelled execution
  confirmationManager.cancelForExecution(result.executionId);

  return res.json({
    ok: true,
    executionId: result.executionId,
    status: result.status
  });
});

// --- Phase 4.7: Human-in-the-Loop Confirmation Endpoints (authenticated, owner-scoped, design hook) ---

router.get('/executions/:executionId/confirmations', requireAuth, (req, res) => {
  const executionId = typeof req.params.executionId === 'string' ? req.params.executionId.trim() : '';
  if (!executionId || executionId.length > 128) {
    return res.status(400).json({ error: 'Invalid execution ID.' });
  }
  const confirmations = confirmationManager.listForExecution({
    executionId,
    userId: req.user.id
  });
  return res.json({ executionId, confirmations });
});

router.get('/confirmations/:approvalId', requireAuth, (req, res) => {
  const approvalId = typeof req.params.approvalId === 'string' ? req.params.approvalId.trim() : '';
  if (!approvalId || approvalId.length > 128) {
    return res.status(400).json({ error: 'Invalid approval ID.' });
  }
  const result = confirmationManager.getStatusForUser({
    approvalId,
    userId: req.user.id
  });
  if (!result.ok) {
    return res.status(result.statusCode || 400).json({ error: result.message, code: result.code });
  }
  return res.json({ confirmation: result.request });
});

router.post('/confirmations/:approvalId/approve', requireAuth, (req, res) => {
  const approvalId = typeof req.params.approvalId === 'string' ? req.params.approvalId.trim() : '';
  if (!approvalId || approvalId.length > 128) {
    return res.status(400).json({ error: 'Invalid approval ID.' });
  }
  // Ignore any client-supplied status/argsHash/userId; transition is strictly server-controlled
  const result = confirmationManager.approve({
    approvalId,
    userId: req.user.id
  });
  if (!result.ok) {
    return res.status(result.statusCode || 400).json({
      error: result.message,
      code: result.code,
      ...(result.request ? { confirmation: result.request } : {})
    });
  }
  const io = req.app.get('io');
  const userRoom = getUserRoom(req.user.id);
  if (io && userRoom) {
    io.to(userRoom).emit('confirmation:approved', result.request);
  }
  return res.json({ ok: true, confirmation: result.request });
});

router.post('/confirmations/:approvalId/deny', requireAuth, (req, res) => {
  const approvalId = typeof req.params.approvalId === 'string' ? req.params.approvalId.trim() : '';
  if (!approvalId || approvalId.length > 128) {
    return res.status(400).json({ error: 'Invalid approval ID.' });
  }
  const result = confirmationManager.deny({
    approvalId,
    userId: req.user.id
  });
  if (!result.ok) {
    return res.status(result.statusCode || 400).json({
      error: result.message,
      code: result.code,
      ...(result.request ? { confirmation: result.request } : {})
    });
  }
  const io = req.app.get('io');
  const userRoom = getUserRoom(req.user.id);
  if (io && userRoom) {
    io.to(userRoom).emit('confirmation:denied', result.request);
  }
  return res.json({ ok: true, confirmation: result.request });
});

// GET /api/chat/executions/:executionId/status - Ownership-verified live execution state recovery (Phase 4.6 reconnect)
router.get('/executions/:executionId/status', requireAuth, (req, res) => {
  const executionId = typeof req.params.executionId === 'string' ? req.params.executionId.trim() : '';
  if (!executionId || executionId.length > 128) {
    return res.status(400).json({ error: 'Invalid execution ID.' });
  }

  const entry = activeExecutions.get(executionId);
  if (!entry) {
    return res.status(404).json({ error: 'Active execution not found.', executionId, active: false });
  }

  const ownerKey = buildExecutionOwnerKey({ userId: req.user.id, isGuest: false });
  if (!ownerKey || entry.ownerKey !== ownerKey) {
    return res.status(403).json({ error: 'You are not authorized to view this execution.', executionId });
  }

  const researchState = typeof entry.ctx.getResearchState === 'function' ? entry.ctx.getResearchState() : null;
  return res.json({
    active: true,
    executionId,
    status: entry.ctx.getStatus(),
    terminationReason: entry.ctx.getTerminationReason(),
    elapsedMs: entry.ctx.getElapsedMs(),
    researchState
  });
});

// GET /api/chat/executions/:executionId/audit - Retrieve user-scoped tool execution audit log (Phase 4.4)
router.get('/executions/:executionId/audit', requireAuth, async (req, res) => {
  const executionId = typeof req.params.executionId === 'string' ? req.params.executionId.trim() : '';
  if (!executionId || executionId.length > 128) {
    return res.status(400).json({ error: 'Invalid execution ID.' });
  }

  try {
    const logs = await ToolExecutionLogRepo.findByExecutionIdForUser(executionId, req.user.id);
    return res.json({
      executionId,
      logs: logs.map((entry) => ({
        id: entry._id ? entry._id.toString() : undefined,
        executionId: entry.executionId,
        conversationId: entry.conversationId ? entry.conversationId.toString() : null,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        provider: entry.provider,
        model: entry.model,
        status: entry.status,
        startedAt: entry.startedAt,
        completedAt: entry.completedAt,
        durationMs: entry.durationMs,
        argsSummary: entry.argsSummary,
        resultSummary: entry.resultSummary,
        errorCategory: entry.errorCategory,
        terminationReason: entry.terminationReason
      }))
    });
  } catch (err) {
    console.error('Error retrieving tool audit logs:', err?.code || 'AUDIT_READ_ERROR');
    return res.status(500).json({ error: 'Failed to retrieve tool execution audit log.' });
  }
});

// --- AI Memory CRUD Endpoints (strictly authenticated; identity derived from JWT only) ---

const ALLOWED_MEMORY_EDIT_FIELDS = new Set(['value', 'category']);
const ALLOWED_MEMORY_CATEGORIES = ['identity', 'preference', 'location', 'fact', 'custom', 'project'];

function parsePositiveIntParam(raw, fallback, fieldName) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: fallback };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `${fieldName} must be a positive integer.` };
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 1) {
    return { ok: false, error: `${fieldName} must be at least 1.` };
  }
  return { ok: true, value: num };
}

router.get('/memory', requireAuth, async (req, res) => {
  try {
    const pageParsed = parsePositiveIntParam(req.query.page, MEMORY_PAGINATION_DEFAULTS.defaultPage, 'page');
    if (!pageParsed.ok) {
      return res.status(400).json({ error: pageParsed.error });
    }
    const limitParsed = parsePositiveIntParam(req.query.limit, MEMORY_PAGINATION_DEFAULTS.defaultLimit, 'limit');
    if (!limitParsed.ok) {
      return res.status(400).json({ error: limitParsed.error });
    }

    const cappedLimit = Math.min(limitParsed.value, MEMORY_PAGINATION_DEFAULTS.maxLimit);
    const { memories, pagination } = await getUserMemoriesPaginated(req.user.id, {
      page: pageParsed.value,
      limit: cappedLimit
    });
    const pendingMemories = getPendingMemories(req.user.id);
    const mongoStatus = getMongoStatus();
    res.json({ memories, pendingMemories, pagination, mongoStatus });
  } catch (err) {
    console.error('Error fetching AI memories:', err.message);
    res.status(500).json({ error: 'Failed to fetch AI memories.' });
  }
});

// Phase 3.2: Pending low-confidence memory confirmation endpoints (strictly authenticated & owner-scoped)
router.get('/memory/pending', requireAuth, (req, res) => {
  res.json({ pendingMemories: getPendingMemories(req.user.id) });
});

router.post('/memory/pending/:id/confirm', requireAuth, async (req, res) => {
  try {
    const saved = await confirmPendingMemory(req.user.id, req.params.id);
    if (!saved) {
      return res.status(404).json({ error: 'Pending memory candidate not found.' });
    }
    res.status(201).json({ memory: saved, pendingMemories: getPendingMemories(req.user.id) });
  } catch (err) {
    console.error('Error confirming pending memory:', err.message);
    res.status(500).json({ error: 'Failed to confirm pending memory.' });
  }
});

router.post('/memory/pending/:id/reject', requireAuth, (req, res) => {
  const removed = rejectPendingMemory(req.user.id, req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'Pending memory candidate not found.' });
  }
  res.json({ rejected: true, pendingMemories: getPendingMemories(req.user.id) });
});

router.post(
  '/memory',
  requireAuth,
  validateBody({
    key: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 100,
      requiredMessage: 'Key and value are required.'
    },
    value: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 500,
      requiredMessage: 'Key and value are required.'
    },
    category: {
      type: 'string',
      enum: ['identity', 'preference', 'location', 'fact', 'custom', 'project']
    },
    rawText: { type: 'string', maxLength: 1000 }
  }),
  async (req, res) => {
    try {
      const { key, value, category, rawText } = req.body;
      const memory = await saveMemory(req.user.id, key, value, rawText || '', category || 'fact', {
        source: 'manual',
        confidence: 1
      });
      const mongoStatus = getMongoStatus();
      res.status(201).json({ memory, mongoStatus });
    } catch (err) {
      console.error('Error saving AI memory:', err.message);
      res.status(500).json({ error: 'Failed to save AI memory.' });
    }
  }
);

// PATCH /api/chat/memory/:id - Update an authenticated user's own memory (Phase 3.3)
router.patch(
  '/memory/:id',
  requireAuth,
  validateBody({
    value: {
      type: 'string',
      trim: true,
      minLength: 1,
      maxLength: 500,
      minLengthMessage: 'Memory value cannot be empty.'
    },
    category: {
      type: 'string',
      enum: ALLOWED_MEMORY_CATEGORIES
    }
  }),
  async (req, res) => {
    try {
      const memoryId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(memoryId)) {
        return res.status(400).json({ error: 'Invalid memory ID.' });
      }

      const bodyKeys = Object.keys(req.body || {});
      const disallowedKeys = bodyKeys.filter((k) => !ALLOWED_MEMORY_EDIT_FIELDS.has(k));
      if (disallowedKeys.length > 0) {
        return res.status(400).json({
          error: `Unsupported or protected field(s): ${disallowedKeys.join(', ')}.`
        });
      }

      if (bodyKeys.length === 0) {
        return res.status(400).json({ error: 'At least one editable field (value or category) is required.' });
      }

      const updated = await updateMemory(req.user.id, memoryId, {
        value: req.body.value,
        category: req.body.category
      });

      if (!updated) {
        return res.status(404).json({ error: 'Memory item not found.' });
      }

      const mongoStatus = getMongoStatus();
      res.json({ memory: updated, mongoStatus });
    } catch (err) {
      console.error('Error updating AI memory:', err.message);
      res.status(500).json({ error: 'Failed to update AI memory.' });
    }
  }
);

router.delete('/memory/:id', requireAuth, async (req, res) => {
  try {
    const success = await deleteMemory(req.user.id, req.params.id);
    if (!success) {
      return res.status(404).json({ error: 'Memory item not found or already deleted.' });
    }
    res.json({ message: 'Memory item deleted successfully.' });
  } catch (err) {
    console.error('Error deleting AI memory:', err.message);
    res.status(500).json({ error: 'Failed to delete AI memory.' });
  }
});

router.delete('/memory', requireAuth, async (req, res) => {
  try {
    await clearUserMemories(req.user.id);
    res.json({ message: 'All memories cleared successfully.' });
  } catch (err) {
    console.error('Error clearing AI memories:', err.message);
    res.status(500).json({ error: 'Failed to clear AI memories.' });
  }
});

// GET /api/chat/search - Universal Multi-Category Search Endpoint (authenticated only)
router.get(
  '/search',
  requireAuth,
  validateQuery({
    q: { type: 'string', maxLength: 200 }
  }),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const query = (req.query.q || '').trim().toLowerCase();

      const AVAILABLE_COMMANDS = [
        { command: '/image', name: 'AI Image Generator', desc: 'Generate high-resolution AI artwork and illustrations', icon: '🎨' },
        { command: '/code', name: 'Code AI Assistant', desc: 'Debug, explain, optimize code & analyze complexity (Phase 12)', icon: '💻' },
        { command: '/web', name: 'Web Search & Intelligence', desc: 'Search the live web for real-time answers and facts', icon: '🌐' },
        { command: '/translate', name: 'Multi-Language Translator', desc: 'Translate text between 16+ international languages (Phase 14)', icon: '🌐' },
        { command: '/memory', name: 'MongoDB AI Memory Manager', desc: 'View, store, and manage AI user memories', icon: '🧠' },
        { command: '/voice', name: 'Voice Assistant Settings', desc: 'Speech-to-text recognition and text-to-speech controls', icon: '🎙️' },
        { command: '/prompt', name: 'Prompt Library & Starters', desc: 'Browse curated prompt templates (Phase 11)', icon: '📚' },
        { command: '/analytics', name: 'Analytics Dashboard & Admin Panel', desc: 'Real-time metrics, API usage & admin directory (Phase 15)', icon: '📊' },
        { command: '/clear', name: 'Clear Current Conversation', desc: 'Clear messages in active chat window', icon: '🧹' },
        { command: '/help', name: 'Command Center & System Guide', desc: 'View help documentation and feature guides', icon: '❓' }
      ];

      const ALL_PROMPT_EXAMPLES = [
        { id: 'ex-1', title: 'Explain DSA', category: 'Algorithms', icon: '💡', prompt: 'Explain Data Structures & Algorithms (DSA) from scratch with key concepts and time complexity examples.' },
        { id: 'ex-2', title: 'Generate Resume', category: 'Career', icon: '📄', prompt: 'Generate a clean, modern professional resume template for a Full Stack Software Engineer.' },
        { id: 'ex-3', title: 'Write Email', category: 'Writing', icon: '✉️', prompt: 'Write a professional follow-up email regarding a project update, outlining status and deliverables.' },
        { id: 'ex-4', title: 'SQL Query', category: 'Database', icon: '🗄️', prompt: 'Write an optimized SQL query joining users and orders tables with aggregations and GROUP BY.' },
        { id: 'ex-5', title: 'React Code', category: 'Frontend', icon: '⚛️', prompt: 'Create a clean, modern React functional component using useState, useEffect, and CSS.' },
        { id: 'ex-6', title: 'Debug C++', category: 'Systems', icon: '🛠️', prompt: 'Debug a C++ code snippet with smart pointers, memory leak prevention, and segmentation fault analysis.' },
        { id: 'ex-7', title: 'Generate Image', category: 'AI Image', icon: '🎨', prompt: 'Generate an image of a majestic pirate ship sailing on a stormy ocean at sunset with dramatic lighting.' }
      ];

      const results = {
        chats: [],
        files: [],
        prompts: [],
        commands: [],
        memories: []
      };

      if (isMongoConnected()) {
        const userConvs = await ConversationRepo.listByUser(userId, { limit: 100 });
        const userAttachments = await AttachmentRepo.listByUser(userId, { limit: 100 });

        for (const conv of userConvs) {
          const titleMatch = !query || (conv.title && conv.title.toLowerCase().includes(query));
          if (titleMatch) {
            results.chats.push({
              id: conv._id.toString(),
              title: conv.title || 'Untitled Chat',
              updatedAt: conv.updatedAt || conv.createdAt,
              messageCount: conv.messageCount || 0,
              matchingSnippet: 'Conversation title match'
            });
          }
        }

        for (const att of userAttachments) {
          const nameMatch = att.name && att.name.toLowerCase().includes(query);
          const textMatch = att.extractedText && att.extractedText.toLowerCase().includes(query);
          const typeMatch = att.mimeType && att.mimeType.toLowerCase().includes(query);
          if (!query || nameMatch || textMatch || typeMatch) {
            results.files.push({
              id: att._id.toString(),
              name: att.name,
              type: att.mimeType || 'file',
              matchedInText: Boolean(textMatch)
            });
          }
        }
      } else if (config.jsonReadFallback) {
        const userConvs = jsonReadFallback.getConversationsByUser(userId, '');
        userConvs.forEach((conv) => {
          const titleMatch = !query || (conv.title && conv.title.toLowerCase().includes(query));
          if (titleMatch) {
            results.chats.push({
              id: conv.id,
              title: conv.title || 'Untitled Chat',
              updatedAt: conv.updatedAt || conv.createdAt,
              messageCount: conv.messages ? conv.messages.length : 0,
              matchingSnippet: 'Conversation title match'
            });
          }
        });
      }

      const memories = await getUserMemories(userId);
      memories.forEach((mem) => {
        const keyMatch = mem.key && mem.key.toLowerCase().includes(query);
        const valMatch = mem.value && mem.value.toLowerCase().includes(query);
        const catMatch = mem.category && mem.category.toLowerCase().includes(query);
        if (!query || keyMatch || valMatch || catMatch) {
          results.memories.push(mem);
        }
      });

      ALL_PROMPT_EXAMPLES.forEach((p) => {
        if (!query || p.title.toLowerCase().includes(query) || p.category.toLowerCase().includes(query) || p.prompt.toLowerCase().includes(query)) {
          results.prompts.push(p);
        }
      });

      AVAILABLE_COMMANDS.forEach((cmd) => {
        if (!query || cmd.command.toLowerCase().includes(query) || cmd.name.toLowerCase().includes(query) || cmd.desc.toLowerCase().includes(query)) {
          results.commands.push(cmd);
        }
      });

      res.json({
        success: true,
        query,
        resultsCount: results.chats.length + results.files.length + results.prompts.length + results.commands.length + results.memories.length,
        results
      });
    } catch (err) {
      console.error('Error executing universal search:', err.message);
      res.status(500).json({ error: 'Failed to perform search query.' });
    }
  }
);

// --- Conversations Management (MongoDB primary; optional read-only JSON fallback on reads) ---

router.get(
  '/conversations',
  requireAuth,
  validateQuery({
    search: { type: 'string', maxLength: 200 },
    limit: { type: 'string', maxLength: 10 },
    cursor: { type: 'string', maxLength: 80 }
  }),
  async (req, res) => {
    try {
      const searchQuery = req.query.search || '';
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        return res.status(400).json({ error: 'limit must be an integer between 1 and 100.' });
      }

      let parsedCursor = null;
      if (typeof req.query.cursor === 'string' && req.query.cursor.trim()) {
        const parts = req.query.cursor.trim().split('|');
        if (parts.length !== 2) {
          return res.status(400).json({ error: 'Invalid pagination cursor.' });
        }
        const tsMs = Number(parts[0]);
        const idStr = parts[1];
        if (!Number.isFinite(tsMs) || !mongoose.Types.ObjectId.isValid(idStr)) {
          return res.status(400).json({ error: 'Invalid pagination cursor.' });
        }
        parsedCursor = { updatedAt: new Date(tsMs), id: new mongoose.Types.ObjectId(idStr) };
      }

      if (isMongoConnected()) {
        const page = await ConversationRepo.listPaginatedByUser(req.user.id, {
          search: searchQuery,
          limit: rawLimit,
          cursor: parsedCursor
        });
        return res.json({
          conversations: page.items.map(formatConversationSummary),
          pagination: {
            limit: page.limit,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor
          }
        });
      }
      if (config.jsonReadFallback) {
        const legacyConvs = jsonReadFallback.getConversationsByUser(req.user.id, searchQuery);
        return res.json({ conversations: legacyConvs.map(formatConversationSummary) });
      }
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    } catch (err) {
      console.error('Error fetching conversations:', err.message);
      res.status(500).json({ error: 'Failed to fetch conversations.' });
    }
  }
);

router.post(
  '/conversations',
  requireAuth,
  validateBody({
    title: { type: 'string', maxLength: 200 }
  }),
  async (req, res) => {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    try {
      const { title } = req.body;
      const doc = await ConversationRepo.create(req.user.id, { title: title || 'New Chat' });
      res.status(201).json({
        conversation: {
          ...formatConversationSummary(doc),
          messages: []
        }
      });
    } catch (err) {
      console.error('Error creating conversation:', err.message);
      res.status(500).json({ error: 'Failed to create conversation.' });
    }
  }
);

router.get('/conversations/:id', requireAuth, async (req, res) => {
  try {
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 200;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      return res.status(400).json({ error: 'limit must be an integer between 1 and 200.' });
    }
    if (isMongoConnected()) {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      const conv = await ConversationRepo.findByIdForUser(req.params.id, req.user.id);
      if (!conv) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      const messages = await MessageRepo.listByConversationForUser(conv._id, req.user.id, { limit: rawLimit });

      // Fetch ONLY attachments actually referenced by these messages (0 DB round trips for text-only chats)
      const referencedAttIds = [];
      for (const m of messages) {
        if (Array.isArray(m.attachmentIds) && m.attachmentIds.length > 0) {
          for (const attId of m.attachmentIds) {
            referencedAttIds.push(attId);
          }
        }
      }
      const attMap = new Map();
      if (referencedAttIds.length > 0) {
        const referencedAtts = await AttachmentRepo.findByIdsForUser(referencedAttIds, req.user.id);
        for (const a of referencedAtts) {
          attMap.set(a._id.toString(), a);
        }
      }

      return res.json({
        conversation: {
          ...formatConversationSummary(conv),
          messages: buildQAPairs(messages, attMap)
        }
      });
    }
    if (config.jsonReadFallback) {
      const conv = jsonReadFallback.getConversationById(req.params.id, req.user.id);
      if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
      return res.json({ conversation: conv });
    }
    return res.status(503).json({ error: 'Database temporarily unavailable.' });
  } catch (err) {
    console.error('Error fetching conversation:', err.message);
    res.status(500).json({ error: 'Failed to fetch conversation.' });
  }
});

router.post(
  '/conversations/:id/messages',
  uploadBodyParser,
  requireAuth,
  validateBody({
    question: { type: 'string', maxLength: 50000 },
    answer: { type: 'string', maxLength: 100000 },
    attachments: { type: 'array', maxItems: 10 },
    provider: { type: 'string', maxLength: 64 },
    model: { type: 'string', maxLength: 128 },
    fallbackFrom: { type: 'string', maxLength: 64 },
    generationId: { type: 'string', maxLength: 128 },
    latencyMs: { type: 'number', min: 0 },
    usage: { type: 'object' }
  }),
  async (req, res) => {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    try {
      const { question, answer, attachments, provider, model, fallbackFrom, generationId, latencyMs, usage } = req.body;
      if (!question && (!attachments || attachments.length === 0)) {
        return res.status(400).json({ error: 'Question or attachment is required.' });
      }

      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      const conv = await ConversationRepo.findByIdForUser(req.params.id, req.user.id);
      if (!conv) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      const savedAttachments = [];
      if (Array.isArray(attachments) && attachments.length > 0) {
        for (const att of attachments) {
          const buffer = decodeAttachmentBuffer(att.data);
          const createdAtt = await AttachmentRepo.uploadAndCreate({
            userId: req.user.id,
            name: att.name || 'attachment',
            mimeType: att.mimeType || att.type || 'application/octet-stream',
            buffer,
            extractedText: att.text || ''
          });
          savedAttachments.push(createdAtt);
        }
      }

      const userMsg = await MessageRepo.create({
        conversationId: conv._id,
        userId: req.user.id,
        role: 'user',
        content: question || '',
        attachmentIds: savedAttachments.map((a) => a._id)
      });

      let incCount = 1;
      if (answer) {
        await MessageRepo.create({
          conversationId: conv._id,
          userId: req.user.id,
          role: 'assistant',
          content: answer,
          provider: provider || null,
          model: model || null,
          fallbackFrom: fallbackFrom || null,
          generationId,
          latencyMs: typeof latencyMs === 'number' ? latencyMs : null,
          usage: usage || null
        });
        incCount = 2;
      }

      if ((conv.title === 'New Chat' || !conv.title) && question) {
        const autoTitle = question.length > 30 ? question.substring(0, 30) + '...' : question;
        await ConversationRepo.renameForUser(conv._id, req.user.id, autoTitle);
      }

      const updatedConv = await ConversationRepo.touchOnNewMessage(conv._id, req.user.id, incCount);
      const allMsgs = await MessageRepo.listByConversationForUser(conv._id, req.user.id);
      const attMap = new Map(savedAttachments.map((a) => [a._id.toString(), a]));
      const qaPairs = buildQAPairs(allMsgs, attMap);

      res.status(201).json({
        conversation: {
          ...formatConversationSummary(updatedConv || conv),
          messages: qaPairs
        },
        message: {
          id: userMsg._id.toString(),
          question: question || '',
          answer: answer || '',
          attachments: savedAttachments.map((a) => ({
            id: a._id.toString(),
            name: a.name,
            mimeType: a.mimeType,
            size: a.size
          })),
          timestamp: userMsg.createdAt
        }
      });
    } catch (err) {
      console.error('Error saving message:', err.message);
      res.status(500).json({ error: 'Failed to save message to conversation.' });
    }
  }
);

router.patch(
  '/conversations/:id',
  requireAuth,
  validateBody({
    title: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 200,
      requiredMessage: 'New conversation title is required.'
    }
  }),
  async (req, res) => {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      const updated = await ConversationRepo.renameForUser(req.params.id, req.user.id, req.body.title);
      if (!updated) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      res.json({
        message: 'Conversation renamed successfully.',
        conversation: formatConversationSummary(updated)
      });
    } catch (err) {
      console.error('Error renaming conversation:', err.message);
      res.status(500).json({ error: 'Failed to rename conversation.' });
    }
  }
);

// PUT /api/chat/conversations/:id/documents - Persist owner-verified document associations on a conversation (Phase 3.7)
router.put(
  '/conversations/:id/documents',
  requireAuth,
  validateBody({
    documentIds: { type: 'array', required: true, maxItems: 50 }
  }),
  async (req, res) => {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      const existing = await ConversationRepo.findByIdForUser(id, req.user.id);
      if (!existing) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      const requestedIds = Array.isArray(req.body.documentIds) ? req.body.documentIds : [];
      const uniqueIds = [...new Set(requestedIds.map((d) => String(d || '').trim()).filter(Boolean))];
      for (const docId of uniqueIds) {
        if (!mongoose.Types.ObjectId.isValid(docId)) {
          return res.status(400).json({ error: 'Invalid document ID in documentIds.' });
        }
      }

      // Verify every requested document belongs to req.user.id (never allow attaching foreign documents)
      let ownedIds = [];
      if (uniqueIds.length > 0) {
        const objectIds = uniqueIds.map((docId) => new mongoose.Types.ObjectId(docId));
        const ownedDocs = await Document.find(
          {
            userId: new mongoose.Types.ObjectId(String(req.user.id)),
            _id: mongoose.trusted({ $in: objectIds })
          },
          { _id: 1 }
        ).lean();
        if (ownedDocs.length !== uniqueIds.length) {
          return res.status(404).json({ error: 'One or more documents were not found.' });
        }
        ownedIds = ownedDocs.map((d) => d._id);
      }

      const updated = await ConversationRepo.setDocumentsForUser(id, req.user.id, ownedIds);
      return res.json({
        conversation: formatConversationSummary(updated)
      });
    } catch (err) {
      console.error('Error updating conversation documents:', err.message);
      return res.status(500).json({ error: 'Failed to update conversation documents.' });
    }
  }
);

router.post(
  '/conversations/:id/truncate',
  requireAuth,
  validateBody({
    fromMessageId: { type: 'string', required: true, minLength: 1, maxLength: 64 }
  }),
  async (req, res) => {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    try {
      const convId = req.params.id;
      const fromMessageId = String(req.body.fromMessageId || '').trim();

      if (!mongoose.Types.ObjectId.isValid(convId)) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }
      if (!mongoose.Types.ObjectId.isValid(fromMessageId)) {
        return res.status(400).json({ error: 'Invalid message ID.' });
      }

      const conv = await ConversationRepo.findByIdForUser(convId, req.user.id);
      if (!conv) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      const result = await MessageRepo.deleteFromMessageForUser(conv._id, req.user.id, fromMessageId);
      if (!result.found) {
        return res.status(404).json({ error: 'Message not found in this conversation.' });
      }

      await ConversationRepo.syncMessageCountForUser(conv._id, req.user.id, result.remainingCount);

      return res.json({
        ok: true,
        conversationId: conv._id.toString(),
        deletedCount: result.deletedCount,
        remainingCount: result.remainingCount
      });
    } catch (err) {
      console.error('Error truncating conversation messages:', err.message);
      return res.status(500).json({ error: 'Failed to update conversation history.' });
    }
  }
);

router.delete('/conversations/:id', requireAuth, async (req, res) => {
  if (!isMongoConnected()) {
    return res.status(503).json({ error: 'Database temporarily unavailable.' });
  }
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    const deleted = await ConversationRepo.deleteForUser(req.params.id, req.user.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    await MessageRepo.deleteByConversationForUser(req.params.id, req.user.id);
    res.json({ message: 'Conversation deleted successfully.' });
  } catch (err) {
    console.error('Error deleting conversation:', err.message);
    res.status(500).json({ error: 'Failed to delete conversation.' });
  }
});

router.delete('/conversations', requireAuth, async (req, res) => {
  if (!isMongoConnected()) {
    return res.status(503).json({ error: 'Database temporarily unavailable.' });
  }
  try {
    await MessageRepo.deleteAllForUser(req.user.id);
    await ConversationRepo.deleteAllForUser(req.user.id);
    res.json({ message: 'All conversations cleared successfully.' });
  } catch (err) {
    console.error('Error clearing all conversations:', err.message);
    res.status(500).json({ error: 'Failed to clear conversations.' });
  }
});

// GET /api/chat/usage - Authenticated user's own usage summary (never exposes other users' data)
router.get(
  '/usage',
  requireAuth,
  validateQuery({
    timeRange: { type: 'string', enum: ['today', '7days', '30days', 'all'] }
  }),
  async (req, res) => {
    try {
      const data = await analyticsService.getUserUsage(req.user.id, req.query.timeRange || 'all');
      res.json({ success: true, data });
    } catch (err) {
      console.error('Error fetching user usage:', err.message);
      res.status(500).json({ error: 'Failed to retrieve usage statistics.' });
    }
  }
);

// --- Legacy / Backwards Compatible Endpoints (read-only over MongoDB) ---

router.get('/history', requireAuth, async (req, res) => {
  if (!isMongoConnected()) {
    return res.json({ history: [] });
  }
  const convs = await ConversationRepo.listByUser(req.user.id, { limit: 1 });
  if (convs.length === 0) return res.json({ history: [] });
  const msgs = await MessageRepo.listByConversationForUser(convs[0]._id, req.user.id);
  const flat = msgs.map((m) => ({
    id: m._id.toString(),
    sender: m.role === 'user' ? 'user' : 'robot',
    message: m.content
  }));
  res.json({ history: flat });
});

export default router;
