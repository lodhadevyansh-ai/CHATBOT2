import { isImageGenerationPrompt, generateAIImage } from './imageService.js';
import { parseAttachment } from './fileParserService.js';
import {
  extractMemoriesWithPipeline,
  getUserMemories,
  retrieveRelevantMemories,
  markMemoriesUsed
} from './memoryService.js';
import { getLanguageSystemInstruction } from './translationService.js';
import { modelRouter } from '../ai/modelRouter.js';
import { runToolCallingLoop } from '../ai/toolCallLoop.js';
import { toolRegistry } from '../tools/registry.js';
import { agentProfileRegistry, GENERAL_PROFILE_ID } from '../agents/profiles/index.js';
import { runDeepResearch } from '../agents/deepResearch/index.js';
import { buildContext } from '../ai/contextBuilder.js';
import { fetchWebSearchResults as searchServiceFetchWebResults } from '../ai/searchService.js';
import {
  weatherTool,
  detectWeatherQuery,
  extractWeatherLocations
} from '../tools/weather.js';
import { getOfflineCodeAnalysis } from './offlineCodeAnalysis.js';
import {
  detectCodeLanguage,
  buildStructuredCodePrompt,
  validateStructuredCodeResponse,
  formatStructuredCodeAsMarkdown,
  getCodeExecutionStatus
} from './codeAnalysis.js';
import { retrieveChatDocumentContext } from '../rag/chatRetrievalService.js';
import { buildCitationRegistry, validateCitations } from '../rag/citations.js';
import { config } from '../config/index.js';
import { createComponentLogger } from '../utils/logger.js';

const aiLog = createComponentLogger('ai-service');

/**
 * Shared generation helper using centralized contextBuilder (Phase 2.3)
 * and capability-aware modelRouter + circuit breaker (Phase 2.4).
 */
async function routeWithContext({
  requestedModel = 'auto',
  requestedProvider = null,
  prompt = '',
  history = [],
  documents = [],
  retrievedChunks = [],
  citationRegistry = null,
  images = [],
  memories = [],
  profileInstructions = '',
  languageInstruction = '',
  searchContext = '',
  isSearchGrounded = false,
  requiresSearch = false,
  tools = null,
  enableToolLoop = false,
  toolContext = null,
  executionId = undefined,
  executionLimits = null,
  profileAllowList = null,
  requestedAllowList = null,
  onExecutionEvent = null,
  onConfirmationEvent = null,
  stream = false,
  onToken = null,
  signal = null
}) {
  const ctx = buildContext({
    prompt,
    history,
    memories: Array.isArray(memories) ? memories : [],
    documents: Array.isArray(documents) ? documents : [],
    retrievedChunks: Array.isArray(retrievedChunks) ? retrievedChunks : [],
    citationRegistry,
    maxRetrievedContextChars: config.rag.maxContextChars,
    searchContext,
    isSearchGrounded,
    profileInstructions,
    languageInstruction
  });

  if (enableToolLoop && !requiresSearch) {
    return runToolCallingLoop({
      router: modelRouter,
      registry: toolRegistry,
      requestedModel,
      requestedProvider,
      system: ctx.system,
      messages: ctx.messages,
      images,
      toolContext: toolContext || {},
      enableTools: true,
      stream,
      onToken,
      signal,
      estimatedTokens: ctx.meta.estimatedTokens,
      executionId,
      executionLimits,
      profileAllowList,
      requestedAllowList,
      onEvent: onExecutionEvent,
      onConfirmationEvent
    });
  }

  return modelRouter.routeAndGenerate({
    requestedModel,
    requestedProvider,
    system: ctx.system,
    messages: ctx.messages,
    images,
    tools,
    stream,
    onToken,
    signal,
    requiresSearch,
    estimatedTokens: ctx.meta.estimatedTokens
  });
}

/**
 * Helper to determine if a prompt requires current/real-time web search grounding
 * @param {string} prompt
 * @returns {boolean}
 */
/**
 * Intent-Based & Year-Aware Classifier to determine if a prompt requires real-time web search
 * @param {string} prompt - Current user prompt
 * @param {Array} history - Previous conversation history [{ question, answer }]
 * @returns {boolean}
 */
export function isCurrentInfoQuery(prompt, history = []) {
  if (!prompt || typeof prompt !== 'string') return false;

  const raw = prompt.trim();
  const p = raw.toLowerCase().replace(/['"’`]/g, '');
  const currentYear = new Date().getFullYear(); // e.g. 2026

  // 1. Check for explicit historical vs future years
  const yearMatch = p.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearMatch) {
    const explicitYear = parseInt(yearMatch[1], 10);
    if (explicitYear < currentYear) {
      aiLog.debug({ event: 'current_query_detection', current: false, reason: `historical_year_${explicitYear}` }, 'Query classified as non-current');
      return false;
    } else if (explicitYear > currentYear) {
      aiLog.debug({ event: 'current_query_detection', current: false, reason: `future_year_${explicitYear}` }, 'Query classified as non-current');
      return false;
    }
  }

  // 2. Educational & Conceptual Static Questions Exclusion Filter
  const staticExclusionPatterns = [
    /^(what\s+is|explain|how\s+does|how\s+to|definition\s+of)\s+(a|an|the)?\s*(binary\s+search|dijkstra|linked\s+list|inheritance|photosynthesis|mongodb|jwt|react\s+state|http\s+status|http|sorting|algorithm|flood\s+formation|cyclone|election|stock\s+market|flood|news|current\s+account|recent\s+event|recursion)/i,
    /^(what\s+does\s+currently\s+mean|what\s+does\s+recent\s+mean|difference\s+between|time\s+complexity)/i
  ];

  const hasStrongTemporalMarker = /\b(today|tonight|yesterday|tomorrow|this week|right now|currently|2026)\b/i.test(p);
  const hasNewsKeyword = /\b(latest|breaking|news|headline|headlines|updates?)\b/i.test(p);

  for (const pattern of staticExclusionPatterns) {
    if (pattern.test(p) && !hasStrongTemporalMarker && !hasNewsKeyword) {
      aiLog.debug({ event: 'current_query_detection', current: false, reason: 'static_concept_exclusion' }, 'Query classified as non-current');
      return false;
    }
  }

  // 3. Sports & Major Event Winner / Outcome Intent
  const sportsEventPatterns = [
    /\bwho\s+(won|is\s+winning|leads?|lost|scored)\b/i,
    /\b(who\s+won\s+the|what\s+happened\s+in\s+the)\s+(fifa|world\s+cup|champions\s+league|wimbledon|super\b|ipl|olympics|nba|super\s+bowl|world\s+series|premier\s+league|election|match)\b/i,
    /\b(who\s+won\s+the\s+match|who\s+won\s+the\s+game|who\s+won\s+the\s+election|who\s+won\s+the\s+race)\b/i,
    /\b(match|game|election|race|tournament|final)\s+(results?|outcome|score|scores|winner)\b/i
  ];

  for (const rx of sportsEventPatterns) {
    if (rx.test(p)) {
      aiLog.debug({ event: 'current_query_detection', current: true, reason: 'sports_event_winner_intent' }, 'Query classified as current');
      return true;
    }
  }

  // 4. Current Status & Office Holders Intent
  const currentStatusPatterns = [
    /\b(is|has|was)\s+[a-z0-9\s.'-]+\s+(currently|now|recently|today|in\s+custody|held|arrested|alive|in\s+office|resigned)\b/i,
    /\bwho\s+(is|was)\s+(currently|the\s+current)\s+[a-z0-9\s.'-]+\b/i,
    /\bwhat\s+(is|are)\s+the\s+current\s+(status|situation|price|weather|president|prime\s+minister|leader|rate)\b/i,
    /\bcurrent\s+(situation|status|news|updates?)\s+in\b/i,
    /\b(flash\s+floods?|earthquake|floods?|cyclone|war|conflict)\s+news\b/i,
    /\bnews\s+(about|on|for|in)\b/i
  ];

  for (const rx of currentStatusPatterns) {
    if (rx.test(p)) {
      aiLog.debug({ event: 'current_query_detection', current: true, reason: 'current_status_intent' }, 'Query classified as current');
      return true;
    }
  }

  // 5. Open Broad Real-Time / World News Queries
  const broadNewsPatterns = [
    /\b(world|international|national|global|top|breaking|today'?s?)\s+(news|headlines|updates|stories|developments|events)\b/i,
    /\b(latest|recent)\s+(major\s+)?(world|international|national|global|tech|technology|ai|business|stock\s+market|sports|cricket|football|election|earthquake|flood|floods|cyclone|disaster|government)\s*(news|headlines|updates|stories|developments)?\b/i,
    /\b(latest|recent)\s+(developments?|updates?|news|breakthroughs?)\s+(in|on|about|around)\b/i,
    /\bwhat'?s?\s+(happening|going\s+on)\b/i,
    /\bwhat\s+(happened|occurred|transpired)\b/i,
    /\b(give\s+me|tell\s+me|show\s+me)\s+(today'?s?|the\s+latest|breaking)\s*(news|headlines|updates|stories)?\b/i,
    /\b(anything\s+important\s+happening|top\s+stories\s+today|breaking\s+news\s+today)\b/i,
    /^(latest\s+news|today'?s?\s+news|world\s+news|international\s+news|national\s+news|global\s+news|top\s+headlines|breaking\s+news)$/i
  ];

  for (const rx of broadNewsPatterns) {
    if (rx.test(p)) {
      aiLog.debug({ event: 'current_query_detection', current: true, reason: 'broad_realtime_news_pattern' }, 'Query classified as current');
      return true;
    }
  }

  // 6. Topic/Entity + Real-Time Signal Combination
  const temporalSignals = [
    'latest', 'today', 'todays', 'tonight', 'yesterday', 'this week', 'right now',
    'currently', 'recent', 'recently', 'new', 'newest', 'breaking', 'ongoing',
    'just in', 'as of', 'current', 'updates', 'update'
  ];

  const eventSignals = [
    'news', 'headline', 'headlines', 'update', 'updates', 'development', 'developments',
    'flood', 'floods', 'earthquake', 'cyclone', 'hurricane', 'storm', 'wildfire', 'disaster',
    'protest', 'protests', 'election', 'elections', 'war', 'conflict', 'attack', 'incident',
    'custody', 'president', 'prime minister', 'ruling', 'decision', 'court', 'strike',
    'match', 'score', 'scores', 'result', 'results', 'price', 'rates', 'market', 'status',
    'situation', 'announcement', 'outbreak'
  ];

  const hasTemporal = temporalSignals.some(s => p.includes(s));
  const hasEvent = eventSignals.some(s => p.includes(s));

  if (hasTemporal && hasEvent) {
    aiLog.debug({ event: 'current_query_detection', current: true, reason: 'temporal_and_event_combination' }, 'Query classified as current');
    return true;
  }

  // 7. Conversational History Context Tracking (Follow-up Queries)
  if (Array.isArray(history) && history.length > 0) {
    const lastTurn = history[history.length - 1];
    const lastQ = (lastTurn.question || '').toLowerCase();

    const prevTurnWasCurrent = isCurrentInfoQuery(lastQ, []);

    if (prevTurnWasCurrent) {
      const followUpSignals = [
        /^what\s+about\b/i,
        /^any\s+(updates?|news|developments?)\??$/i,
        /^what\s+happened\s+today\??$/i,
        /^and\s+[a-z0-9\s.'-]+\??$/i,
        /^how\s+about\b/i,
        /^more\s+details\??$/i
      ];

      for (const rx of followUpSignals) {
        if (rx.test(p)) {
          aiLog.debug({ event: 'current_query_detection', current: true, reason: 'conversational_history_followup_context' }, 'Query classified as current');
          return true;
        }
      }
    }
  }

  aiLog.debug({ event: 'current_query_detection', current: false, reason: 'no_realtime_signal' }, 'Query classified as non-current');
  return false;
}

/**
 * Dedicated News & Current Search Query Generator
 * Transform user natural language prompt into high-precision search query
 * @param {string} prompt
 * @param {Array} history
 * @returns {string}
 */
export function generateNewsSearchQuery(prompt, history = []) {
  let cleaned = prompt.trim();
  const currentYear = new Date().getFullYear();

  // Conversational follow-up resolution
  if (Array.isArray(history) && history.length > 0) {
    const lastTurn = history[history.length - 1];
    const lastQ = (lastTurn.question || '').toLowerCase();

    if (/^what\s+about\s+(.+)/i.test(cleaned)) {
      const topicMatch = cleaned.match(/^what\s+about\s+(.+)/i);
      const newTopic = topicMatch ? topicMatch[1].replace(/\?$/, '').trim() : '';
      if (newTopic) {
        return `${newTopic} latest breaking news today ${currentYear}`;
      }
    } else if (/^any\s+updates\??$/i.test(cleaned)) {
      const prevTopic = lastQ.replace(/(what'?s?|the|latest|news|about|in|today|right|now|\?)/gi, '').trim();
      if (prevTopic) {
        return `${prevTopic} latest breaking news updates today ${currentYear}`;
      }
    }
  }

  // Broad current news prompts
  if (/^(latest\s+news|today'?s?\s+news|world\s+news|international\s+news|national\s+news|global\s+news|top\s+headlines|breaking\s+news|what'?s?\s+happening\s+(in\s+the\s+world|today|right\s+now)?\??|what\s+happened\s+today\??)$/i.test(cleaned)) {
    return `world latest breaking news top headlines today ${currentYear}`;
  }

  // Specific handling for Sports & Event Winner Queries
  if (/\bwho\s+won\b/i.test(cleaned) || /\bwinner\b/i.test(cleaned)) {
    const eventTerm = cleaned.replace(/^(who\s+won\s+(the\s+)?|what\s+is\s+the\s+winner\s+of\s+(the\s+)?)/gi, '').replace(/\?$/g, '').trim();
    return `${eventTerm} winner final result news ${currentYear}`;
  }

  // Strip conversational question prefixes & filler
  cleaned = cleaned
    .replace(/^(please|can\s+you|tell\s+me|give\s+me|show\s+me|what\s+are|what\s+is|what'?s?|where\s+is|who\s+is)\s+(the\s+latest\s+(developments|updates|news)\s+(in|on|about)\s+)?/gi, '')
    .replace(/^the\s+latest\s+(developments|updates|news)\s+(in|on|about)\s+/gi, '')
    .replace(/\?$/g, '')
    .trim();

  // Specific handling for AI & Technology combinations
  if (/\b(ai|artificial\s+intelligence)\b/i.test(cleaned) && /\b(tech|technology)\b/i.test(cleaned)) {
    return `latest AI artificial intelligence technology news today ${currentYear}`;
  }

  if (!/\b(news|latest|today|updates?|breaking)\b/i.test(cleaned)) {
    cleaned += ` latest news today ${currentYear}`;
  } else if (!/\b(today|2025|2026)\b/i.test(cleaned)) {
    cleaned += ` today ${currentYear}`;
  }

  return cleaned;
}

/**
 * Multi-Source Live Web & News Retrieval Engine
 * Delegated to dedicated server/ai/searchService.js (Phase 2.7).
 * Preserves backward-compatible export signature for existing callers.
 */
export async function fetchWebSearchResults(query, options = {}) {
  return searchServiceFetchWebResults(query, options);
}

/**
 * Generate AI Response with auto-memory extraction, multi-language system prompt, and context injection (Phase 14)
 * @param {string} prompt - The user's input prompt
 * @param {Array} history - Previous messages [{ question, answer }]
 * @param {Array} attachments - Uploaded file attachments [{ name, mimeType, data }]
 * @param {string} modelProvider - Provider selection ('gemini', 'openai', 'copilot', 'auto')
 * @param {string} userId - User or Session ID
 * @param {string} targetLanguage - Language code preference ('en', 'hi', 'fr', 'es', etc.)
 * @returns {Promise<{ response: string, newMemories: Array, totalMemories: Array }>}
 */
export function generateAIResponse(
  prompt,
  history = [],
  attachments = [],
  modelProvider = 'auto',
  userId = 'default_user',
  targetLanguage = 'en',
  options = {}
) {
  const {
    stream = false,
    onToken = null,
    signal = null,
    requestedProvider = null,
    conversationId = null,
    documentScope = 'global',
    documentIds = [],
    ragRetrievalFn = retrieveChatDocumentContext,
    executionId = undefined,
    guestId = null,
    executionLimits = null,
    agentProfile = null,
    deepResearch = false,
    requestedAllowList = null,
    onExecutionEvent = null,
    onResearchEvent = null,
    onConfirmationEvent = null
  } = options || {};
  const resolvedProfileEntry =
    agentProfile && typeof agentProfile === 'object' && agentProfile.id
      ? { ok: true, profileId: agentProfile.id, profile: agentProfile }
      : agentProfileRegistry.resolve(agentProfile);
  const activeProfile = resolvedProfileEntry.ok ? resolvedProfileEntry.profile : null;
  const activeProfileId = resolvedProfileEntry.ok ? resolvedProfileEntry.profileId : GENERAL_PROFILE_ID;
  const profileInstructions = activeProfile?.systemInstructions || '';
  const profileAllowList = activeProfile ? [...activeProfile.allowedTools] : null;
  let streamedAnyChunk = false;
  const wrappedOnToken = typeof onToken === 'function'
    ? (delta) => {
        if (typeof delta === 'string' && delta.length > 0) {
          streamedAnyChunk = true;
          onToken(delta);
        }
      }
    : null;

  return (async () => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted by client.');
      abortErr.code = 'ABORTED';
      abortErr.callerAborted = true;
      throw abortErr;
    }

    const isCurrentInfo = isCurrentInfoQuery(prompt, history);
    aiLog.info(
      {
        event: 'ai_chat_generation_started',
        model: modelProvider,
        userId: userId || undefined,
        promptLength: typeof prompt === 'string' ? prompt.length : 0,
        attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
        targetLanguage,
        stream: Boolean(stream),
        isCurrentInfoQuery: isCurrentInfo,
        route: isCurrentInfo ? 'PATH_B_CURRENT_SEARCH' : 'PATH_A_NORMAL'
      },
      'AI chat generation started'
    );

    // 1. Dedicated AI Image Generation check (not keyword tool routing; Phase 4.3 uses model-driven function calling for tools)
    if (!isCurrentInfo && (!attachments || attachments.length === 0) && isImageGenerationPrompt(prompt)) {
      const imageResult = await generateAIImage(prompt);
      if (imageResult) {
        const userMemories = await getUserMemories(userId).catch(() => []);
        if (stream && wrappedOnToken) {
          wrappedOnToken(imageResult);
        }
        return {
          response: imageResult,
          citations: [],
          newMemories: [],
          pendingMemories: [],
          userMemories,
          provider: 'image',
          model: 'image-generator',
          usage: null,
          fallbackFrom: null,
          streamed: false
        };
      }
    }

    // 2. Parallel relevance-ranked top-k memory retrieval, attachment parsing, and Phase 3.7 document RAG retrieval
    const [retrievalResult, parsedAttachments, docRetrievalResult] = await Promise.all([
      userId
        ? retrieveRelevantMemories(userId, prompt, { signal }).catch(() => ({
            memories: [],
            scored: [],
            fallbackUsed: true,
            fallbackReason: 'retrieval_error'
          }))
        : Promise.resolve({ memories: [], scored: [], fallbackUsed: false, fallbackReason: 'guest' }),
      Array.isArray(attachments) && attachments.length > 0
        ? Promise.all(attachments.map(att => parseAttachment(att, { userId })))
        : Promise.resolve([]),
      userId && prompt && typeof ragRetrievalFn === 'function'
        ? ragRetrievalFn({
            userId,
            query: prompt,
            conversationId,
            documentScope,
            documentIds,
            signal
          }).catch((err) => {
            if (signal?.aborted || err?.callerAborted || err?.code === 'ABORTED') throw err;
            return {
              chunks: [],
              scope: documentScope || 'global',
              strategy: null,
              skipped: false,
              unavailable: true,
              reason: err?.code || 'retrieval_error'
            };
          })
        : Promise.resolve({
            chunks: [],
            scope: 'none',
            strategy: null,
            skipped: true,
            unavailable: false,
            reason: 'guest_or_empty'
          })
    ]);

    const userMemories = Array.isArray(retrievalResult?.memories) ? retrievalResult.memories : [];
    const retrievedChunks = Array.isArray(docRetrievalResult?.chunks) ? docRetrievalResult.chunks : [];
    const citationRegistry = buildCitationRegistry(retrievedChunks);

    // Update lastUsedAt in a single batched write ONLY for memories actually selected for chat context
    if (userId && userMemories.length > 0) {
      markMemoriesUsed(userId, userMemories).catch(() => {});
    }

    if (signal?.aborted) {
      const abortErr = new Error('Request aborted by client.');
      abortErr.code = 'ABORTED';
      abortErr.callerAborted = true;
      throw abortErr;
    }

    const memoryExtractionPromise = userId
      ? extractMemoriesWithPipeline(prompt, userId, {
          history,
          existingMemories: userMemories,
          requestedModel: modelProvider || 'auto',
          signal
        }).catch(() => ({ savedMemories: [], pendingMemories: [] }))
      : Promise.resolve({ savedMemories: [], pendingMemories: [] });
    const langInstruction = getLanguageSystemInstruction(targetLanguage);

    // 3. Dedicated Phase 4.6 Bounded Deep Research workflow (explicit opt-in under Research Assistant)
    if (deepResearch === true && activeProfileId === 'research') {
      const researchRes = await runDeepResearch({
        question: prompt,
        history,
        userId: userId || null,
        guestId: guestId || null,
        isGuest: !userId,
        conversationId: conversationId || null,
        executionId,
        requestedModel: modelProvider || 'auto',
        requestedProvider,
        languageInstruction: langInstruction,
        existingDocumentChunks: retrievedChunks,
        signal,
        onResearchEvent,
        onExecutionEvent,
        stream,
        onToken: wrappedOnToken
      });
      const memResult = await memoryExtractionPromise;
      return {
        response: researchRes.text,
        citations: Array.isArray(researchRes.citations) ? researchRes.citations : [],
        newMemories: Array.isArray(memResult?.savedMemories) ? memResult.savedMemories : [],
        pendingMemories: Array.isArray(memResult?.pendingMemories) ? memResult.pendingMemories : [],
        userMemories,
        provider: researchRes.provider || null,
        model: researchRes.model || null,
        usage: researchRes.usage || null,
        fallbackFrom: researchRes.fallbackFrom ?? null,
        streamed: Boolean(researchRes.streamed),
        agentProfile: activeProfileId,
        deepResearch: true,
        executionId: researchRes.executionId || executionId || null,
        executionStatus: researchRes.executionStatus || 'completed',
        terminationReason: researchRes.terminationReason || null,
        costEstimate: researchRes.costEstimate || null,
        toolTrace: Array.isArray(researchRes.toolTrace) ? researchRes.toolTrace : [],
        researchSummary: researchRes.researchSummary || null
      };
    }

    // Check for document extraction failures — never let the LLM fabricate content for an unreadable PDF
    const failedDocAttachments = parsedAttachments.filter(a => !a.isImage && a.error && !a.text);
    const MAX_BOUNDED_DOC_CHARS = 24000;
    const boundDocumentText = (rawText) => {
      const text = String(rawText || '').trim();
      if (text.length <= MAX_BOUNDED_DOC_CHARS) return text;
      const headLen = Math.floor(MAX_BOUNDED_DOC_CHARS * 0.45);
      const midLen = Math.floor(MAX_BOUNDED_DOC_CHARS * 0.3);
      const tailLen = Math.floor(MAX_BOUNDED_DOC_CHARS * 0.2);
      const midStart = Math.max(headLen, Math.floor((text.length - midLen) / 2));
      return [
        text.slice(0, headLen),
        `\n\n[... middle excerpt from document (${text.length} total chars) ...]\n\n`,
        text.slice(midStart, midStart + midLen),
        `\n\n[... final section excerpt ...]\n\n`,
        text.slice(text.length - tailLen)
      ].join('');
    };

    // Prepare structured document parts & image parts for contextBuilder
    const documents = parsedAttachments
      .filter(a => !a.isImage && a.text)
      .map(a => ({ name: a.name || 'Attachment', text: boundDocumentText(a.text) }));

    const imageParts = parsedAttachments
      .filter(a => a.isImage && a.base64Data)
      .map(img => ({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64Data
        }
      }));

    if (failedDocAttachments.length > 0 && documents.length === 0 && imageParts.length === 0) {
      const firstErr = failedDocAttachments[0];
      const err = new Error(firstErr.error || 'Failed to extract text from the attached document.');
      err.code = firstErr.errorCode || 'PDF_EXTRACTION_FAILED';
      err.status = firstErr.status || 422;
      throw err;
    }

    const effectiveProfileInstructions =
      documents.length > 0
        ? [
            profileInstructions,
            'When answering or summarizing the attached document(s), base your response strictly on the provided document content. Cover main topics, important concepts, key points, definitions, technical details/formulas where present, and conclusions, referencing [Page N] markers when available. Never fabricate content not present in the document.'
          ]
            .filter(Boolean)
            .join('\n\n')
        : profileInstructions;

    let aiResult = null;
    let responseSource = 'Unknown';
    let routingError = null;
    let responseMeta = {
      provider: null,
      model: null,
      usage: null,
      fallbackFrom: null,
      streamed: false
    };

    // PATH W: Live Weather Grounding (Open-Meteo / OpenWeatherMap) — works with ALL providers
    const isWeatherQuery = detectWeatherQuery(prompt);
    if (isWeatherQuery) {
      const locations = extractWeatherLocations(prompt);
      if (locations.length > 0) {
        console.log(`[Weather Pipeline] Fetching live weather for: ${locations.join(', ')}`);
        const wxResults = await Promise.allSettled(
          locations.map((loc) => weatherTool.execute({ location: loc, units: 'metric' }, { signal }))
        );

        const weatherBlocks = wxResults.map((res, idx) => {
          const locLabel = locations[idx];
          if (res.status === 'rejected') {
            return `Location "${locLabel}": LIVE WEATHER UNAVAILABLE (${res.reason?.message || 'API error'}). Do NOT fabricate weather data for this location.`;
          }
          const w = res.value;
          if (w?.ambiguous) {
            const options = (w.candidates || []).map((c) => c.name).join('; ');
            return `Location "${locLabel}" is AMBIGUOUS. Ask the user to clarify which location they mean from: ${options}.`;
          }
          const forecastSummary = Array.isArray(w.forecast) && w.forecast.length > 0
            ? w.forecast
                .slice(0, 5)
                .map((d) => `  - ${d.date}: ${d.condition}, High ${d.tempMax}${w.temperatureUnit} / Low ${d.tempMin}${w.temperatureUnit}, Precip ${d.precipitationMm ?? 0}mm (${d.precipitationProbabilityPercent ?? 'N/A'}% chance)`)
                .join('\n')
            : '  - Forecast unavailable';
          return [
            `Location: ${w.location} (Source: ${w.source} | Timezone: ${w.timezone || 'local'} | Observed At: ${w.observedAt || 'N/A'})`,
            `CURRENT CONDITIONS: ${w.temperature}${w.temperatureUnit} (feels like ${w.feelsLike ?? 'N/A'}${w.temperatureUnit}), ${w.condition}, Humidity: ${w.humidityPercent ?? 'N/A'}%, Wind: ${w.windSpeed ?? 'N/A'} ${w.windUnit}, Precipitation: ${w.precipitationMm ?? 0} mm`,
            `FORECAST (distinct from current conditions):\n${forecastSummary}`
          ].join('\n');
        });

        const weatherContext = [
          'LIVE WEATHER DATA RETRIEVED FROM OFFICIAL WEATHER API (USE ONLY THESE VALUES, NEVER FABRICATE):',
          'Clearly distinguish CURRENT CONDITIONS from FORECAST periods, include local date/time, temperature, apparent temperature, conditions, humidity, wind, precipitation, and cite the source.',
          ...weatherBlocks
        ].join('\n\n');

        try {
          const wxSynth = await routeWithContext({
            requestedModel: modelProvider || 'auto',
            requestedProvider,
            prompt,
            history,
            documents,
            retrievedChunks,
            citationRegistry,
            images: imageParts,
            memories: userMemories,
            profileInstructions: effectiveProfileInstructions,
            languageInstruction: langInstruction,
            searchContext: weatherContext,
            isSearchGrounded: true,
            stream,
            onToken: wrappedOnToken,
            signal
          });
          aiResult = wxSynth.text;
          responseMeta = {
            provider: wxSynth.provider || null,
            model: wxSynth.model || null,
            usage: wxSynth.usage || null,
            fallbackFrom: wxSynth.fallbackFrom ?? null,
            streamed: Boolean(wxSynth.streamed)
          };
          responseSource = `Live Weather + ${wxSynth.provider}:${wxSynth.model}`;
        } catch (err) {
          if (signal?.aborted || err?.callerAborted || err?.partialOutput || streamedAnyChunk) {
            throw err;
          }
          routingError = err;
        }
      }
    }

    // PATH B: Real-Time Search Routing Pipeline
    if (!aiResult && isCurrentInfo) {
      aiLog.info(
        { event: 'ai_realtime_pipeline_started', model: modelProvider, promptLength: typeof prompt === 'string' ? prompt.length : 0 },
        'Started real-time search pipeline'
      );

      // Step 1: Try Native Search Grounding via capability-aware modelRouter (requiresSearch: true)
      if (modelProvider === 'gemini' || modelProvider === 'auto') {
        try {
          const groundedRes = await routeWithContext({
            requestedModel: modelProvider,
            prompt,
            history,
            documents,
            retrievedChunks,
            citationRegistry,
            images: imageParts,
            memories: userMemories,
            profileInstructions: effectiveProfileInstructions,
            languageInstruction: langInstruction,
            isSearchGrounded: true,
            requiresSearch: true,
            tools: [{ googleSearch: {} }],
            stream,
            onToken: wrappedOnToken,
            signal
          });
          aiResult = groundedRes.text;
          responseMeta = {
            provider: groundedRes.provider || null,
            model: groundedRes.model || null,
            usage: groundedRes.usage || null,
            fallbackFrom: groundedRes.fallbackFrom ?? null,
            streamed: Boolean(groundedRes.streamed)
          };
          responseSource = `Search Grounding (${groundedRes.provider}:${groundedRes.model})`;
          console.log(`[AI] ${groundedRes.provider} Search Grounding -> SUCCESS`);
        } catch (err) {
          if (signal?.aborted || err?.callerAborted || err?.partialOutput || streamedAnyChunk) {
            throw err;
          }
          console.warn(`[AI] Native Search Grounding -> FAILURE / Unavailable`);
        }
      }

      // Step 2: Fallback to Multi-Source Web Search Engine if Native Search Grounding is unavailable
      if (!aiResult) {
        console.log(`[Real-Time Pipeline] Initiating multi-source web search engine fallback...`);
        const searchQuery = generateNewsSearchQuery(prompt, history);
        console.log(`[Real-Time Pipeline] generated_news_search_query="${searchQuery}"`);

        const searchResults = await fetchWebSearchResults(searchQuery, { signal });
        console.log(`[Real-Time Pipeline] fallback_results=${searchResults ? searchResults.length : 0}`);

        if (signal?.aborted) {
          const abortErr = new Error('Request aborted by client.');
          abortErr.code = 'ABORTED';
          abortErr.callerAborted = true;
          throw abortErr;
        }

        if (searchResults && searchResults.length > 0) {
          const formattedContext = searchResults.map((r, i) =>
            `Source [${i + 1}] (${r.source} | Date: ${r.date || 'Recent'}): "${r.title}" (${r.url})\nSnippet: ${r.snippet}`
          ).join('\n\n');

          try {
            const synthRes = await routeWithContext({
              requestedModel: modelProvider || 'auto',
              requestedProvider,
              prompt,
              history,
              documents,
              retrievedChunks,
              citationRegistry,
              images: imageParts,
              memories: userMemories,
              profileInstructions,
              languageInstruction: langInstruction,
              searchContext: formattedContext,
              isSearchGrounded: true,
              stream,
              onToken: wrappedOnToken,
              signal
            });
            aiResult = synthRes.text;
            responseMeta = {
              provider: synthRes.provider || null,
              model: synthRes.model || null,
              usage: synthRes.usage || null,
              fallbackFrom: synthRes.fallbackFrom ?? null,
              streamed: Boolean(synthRes.streamed)
            };
            responseSource = `Web Search + ${synthRes.provider}:${synthRes.model} Synthesis`;
            console.log(`[AI] ${synthRes.provider} Web Search Synthesis -> SUCCESS`);
          } catch (err) {
            if (signal?.aborted || err?.callerAborted || err?.partialOutput || streamedAnyChunk) {
              throw err;
            }
            routingError = err;
            console.warn(`[AI] Web Search Synthesis -> FAILURE (${err.code || 'ERROR'})`);
          }
        }
      }

      console.log(`[Real-Time Pipeline] completed`);
    } else {
      // PATH A: Normal non-real-time routing via capability-aware modelRouter + Phase 4.3 model-driven function calling
      try {
        const genRes = await routeWithContext({
          requestedModel: modelProvider || 'auto',
          requestedProvider,
          prompt,
          history,
          documents,
          retrievedChunks,
          citationRegistry,
          images: imageParts,
          memories: userMemories,
          profileInstructions,
          languageInstruction: langInstruction,
          isSearchGrounded: false,
          enableToolLoop: true,
          toolContext: {
            userId: userId || null,
            guestId: guestId || null,
            isGuest: !userId,
            conversationId: conversationId || null
          },
          executionId,
          executionLimits,
          profileAllowList,
          requestedAllowList,
          onExecutionEvent,
          onConfirmationEvent,
          stream,
          onToken: wrappedOnToken,
          signal
        });
        aiResult = genRes.text;
        responseMeta = {
          provider: genRes.provider || null,
          model: genRes.model || null,
          usage: genRes.usage || null,
          fallbackFrom: genRes.fallbackFrom ?? null,
          streamed: Boolean(genRes.streamed),
          agentProfile: activeProfileId,
          executionId: genRes.executionId || executionId || null,
          executionStatus: genRes.executionStatus || 'completed',
          terminationReason: genRes.terminationReason || null,
          costEstimate: genRes.costEstimate || null,
          toolTrace: Array.isArray(genRes.toolTrace) ? genRes.toolTrace : []
        };
        responseSource = genRes.fallbackFrom
          ? `${genRes.provider}:${genRes.model} (Fallback from ${genRes.fallbackFrom})`
          : `${genRes.provider}:${genRes.model} Standard Generation`;
      } catch (err) {
        if (signal?.aborted || err?.callerAborted || err?.partialOutput || streamedAnyChunk) {
          throw err;
        }
        routingError = err;
        console.warn(`[AI Router] Generation failed (${err.code || 'ERROR'}): ${err.message}`);
      }
    }

    // PATH C / TRANSPARENT ERROR NOTICE HANDLING
    if (!aiResult) {
      const memResult = await memoryExtractionPromise;
      const newlySavedMemories = Array.isArray(memResult?.savedMemories) ? memResult.savedMemories : [];
      const pendingMemories = Array.isArray(memResult?.pendingMemories) ? memResult.pendingMemories : [];

      if (routingError && (routingError.code === 'INVALID_MODEL' || routingError.code === 'PROVIDER_MODEL_MISMATCH' || routingError.code === 'CAPABILITY_NOT_SUPPORTED')) {
        const noticeText = `⚠️ **AI Service Notice**: ${routingError.message}`;
        if (stream && wrappedOnToken) wrappedOnToken(noticeText);
        return {
          response: noticeText,
          newMemories: newlySavedMemories,
          pendingMemories,
          userMemories,
          ...responseMeta
        };
      }

      if (isCurrentInfo) {
        console.log(`[AI FINAL] response source: Current Information Verification Notice`);
        const noticeText = `⚠️ **Current Information Verification Notice**:

I couldn't verify reliable current information for this query right now. The live search results were insufficient or temporarily unavailable, and the AI providers were unable to process the request.

To ensure accuracy and prevent providing outdated or fabricated answers, I cannot verify the current real-time status right now. Please check your API provider quotas or try again in a few moments.`;
        if (stream && wrappedOnToken) wrappedOnToken(noticeText);
        return {
          response: noticeText,
          newMemories: newlySavedMemories,
          pendingMemories,
          userMemories,
          ...responseMeta
        };
      } else {
        console.log(`[AI FINAL] response source: AI Service Error Notice`);
        const noticeText = `⚠️ **AI Service Notice**:

All configured AI providers (**Google Gemini**, **OpenAI**, and **Groq**) were unable to complete this request at the moment.

**Diagnostic Details**:
- **Google Gemini**: Request limit / HTTP 429 (Quota exceeded or temporary failure).
- **OpenAI**: Service unavailable or API key quota limit reached.
- **Groq**: Rate limit, quota exceeded, or service unavailable.

**Action Required**: Please check your API key quotas in [Google AI Studio](https://aistudio.google.dev/), [OpenAI Platform](https://platform.openai.com/), or [Groq Console](https://console.groq.com/) or try again in a short moment.`;
        if (stream && wrappedOnToken) wrappedOnToken(noticeText);
        return {
          response: noticeText,
          newMemories: newlySavedMemories,
          pendingMemories,
          userMemories,
          ...responseMeta
        };
      }
    }

    console.log(`[AI FINAL] response source: ${responseSource}`);

    // Validate inline citations strictly against this request's citation registry (Phase 3.8)
    const validatedCitationResult = validateCitations(aiResult, citationRegistry);
    const finalResponseText = validatedCitationResult.sanitizedText || aiResult;
    const validatedCitations = validatedCitationResult.citations;

    // Native LLM output language (via contextBuilder system instruction) is the single primary
    // response-language mechanism (Phase 2.12) — no post-hoc re-translation of LLM answers.
    const memResult = await memoryExtractionPromise;
    return {
      response: finalResponseText,
      citations: validatedCitations,
      newMemories: Array.isArray(memResult?.savedMemories) ? memResult.savedMemories : [],
      pendingMemories: Array.isArray(memResult?.pendingMemories) ? memResult.pendingMemories : [],
      userMemories,
      ...responseMeta
    };
  })();
}

/**
 * Streaming wrapper around generateAIResponse (Phase 2.9).
 * Emits incremental text deltas via onToken(delta) and respects AbortSignal.
 */
export function generateAIResponseStream(
  prompt,
  history = [],
  attachments = [],
  modelProvider = 'auto',
  userId = 'default_user',
  targetLanguage = 'en',
  options = {}
) {
  const { onToken = null, signal = null, requestedProvider = null, ...restOptions } = options || {};
  return generateAIResponse(prompt, history, attachments, modelProvider, userId, targetLanguage, {
    ...restOptions,
    stream: true,
    onToken,
    signal,
    requestedProvider
  });
}

/**
 * Process Code Assistant Task with AI LLM Provider or explicitly labelled
 * Offline Code Analysis fallback (server/services/offlineCodeAnalysis.js).
 */
export async function processCodeAssistantTaskDetailed(
  code,
  language = 'auto',
  mode = 'full',
  modelProvider = 'auto',
  options = {}
) {
  const languageDetection = detectCodeLanguage({
    code,
    explicitLanguage: language || 'auto',
    filename: options?.filename || ''
  });
  const effectiveLang =
    languageDetection.language !== 'unknown' ? languageDetection.language : 'auto';
  const systemPrompt = buildStructuredCodePrompt(mode, effectiveLang);
  const prompt = `\`\`\`${effectiveLang === 'auto' ? '' : effectiveLang}\n${code}\n\`\`\``;
  const execution = getCodeExecutionStatus();

  try {
    const routed = await routeWithContext({
      requestedModel: modelProvider || 'auto',
      profileInstructions: systemPrompt,
      prompt,
      history: [],
      documents: [],
      images: [],
      memories: []
    });
    if (routed?.text) {
      const validated = validateStructuredCodeResponse(routed.text, {
        mode,
        detectedLanguage: languageDetection.language
      });
      if (validated.valid) {
        return {
          analysis: formatStructuredCodeAsMarkdown(validated.data),
          structured: validated.data,
          structuredValid: true,
          languageDetection,
          execution,
          isOffline: false,
          analysisSource: 'ai',
          provider: routed.provider || null,
          model: routed.model || null,
          usage: routed.usage || null,
          fallbackFrom: routed.fallbackFrom ?? null
        };
      }
      // Transparent unstructured fallback when provider didn't return valid schema JSON
      return {
        analysis: `> ⚠️ **Unstructured AI Output**: Provider response did not match the strict "${mode}" JSON schema.\n\n${routed.text}`,
        structured: null,
        structuredValid: false,
        structuredError: validated.error,
        languageDetection,
        execution,
        isOffline: false,
        analysisSource: 'ai-unstructured',
        provider: routed.provider || null,
        model: routed.model || null,
        usage: routed.usage || null,
        fallbackFrom: routed.fallbackFrom ?? null
      };
    }
  } catch {
    // Fall through to clearly labelled local offline heuristic analysis
  }

  return {
    analysis: getOfflineCodeAnalysis(code, effectiveLang, mode),
    structured: null,
    structuredValid: false,
    languageDetection,
    execution,
    isOffline: true,
    analysisSource: 'offline-heuristic',
    provider: null,
    model: null,
    usage: null,
    fallbackFrom: null
  };
}

/**
 * Backward-compatible string wrapper around processCodeAssistantTaskDetailed.
 */
export async function processCodeAssistantTask(code, language = 'auto', mode = 'full', modelProvider = 'auto') {
  const res = await processCodeAssistantTaskDetailed(code, language, mode, modelProvider);
  return res.analysis;
}

