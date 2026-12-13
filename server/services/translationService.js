import crypto from 'crypto';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';

/**
 * Phase 2.12: Translation Service
 *
 * Design:
 * - Primary chat response language mechanism: Native LLM output language via
 *   getLanguageSystemInstruction() injected into contextBuilder's trusted system prompt.
 * - On-demand message translation (/api/chat/translate): Bounded-concurrency translation
 *   with bounded queue, AbortSignal + timeout slot release, URL/code-block preservation,
 *   and bounded per-user TTL cache.
 *
 * Official translation API status:
 * - No official paid translation API (e.g. Google Cloud Translate or DeepL) is currently
 *   configured in environment variables. Uses the existing free GTX endpoint with MyMemory
 *   fallback behind bounded concurrency and timeouts.
 */

export const SUPPORTED_LANGUAGES = Object.freeze([
  { code: 'en', name: 'English', nativeName: 'English', flag: '🇺🇸', speechCode: 'en-US' },
  { code: 'hi', name: 'Hindi', nativeName: 'हिंदी', flag: '🇮🇳', speechCode: 'hi-IN' },
  { code: 'es', name: 'Spanish', nativeName: 'Español', flag: '🇪🇸', speechCode: 'es-ES' },
  { code: 'fr', name: 'French', nativeName: 'Français', flag: '🇫🇷', speechCode: 'fr-FR' },
  { code: 'de', name: 'German', nativeName: 'Deutsch', flag: '🇩🇪', speechCode: 'de-DE' },
  { code: 'zh', name: 'Chinese (Simplified)', nativeName: '中文', flag: '🇨🇳', speechCode: 'zh-CN' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', flag: '🇯🇵', speechCode: 'ja-JP' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', flag: '🇸🇦', speechCode: 'ar-SA' },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', flag: '🇷🇺', speechCode: 'ru-RU' },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', flag: '🇵🇹', speechCode: 'pt-PT' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', flag: '🇮🇹', speechCode: 'it-IT' },
  { code: 'ko', name: 'Korean', nativeName: '한국어', flag: '🇰🇷', speechCode: 'ko-KR' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', flag: '🇳🇱', speechCode: 'nl-NL' },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', flag: '🇹🇷', speechCode: 'tr-TR' },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', flag: '🇵🇱', speechCode: 'pl-PL' },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা', flag: '🇧🇩', speechCode: 'bn-BD' }
]);

export const TRANSLATION_DEFAULTS = Object.freeze({
  maxConcurrent: 3,
  maxQueueSize: 10,
  timeoutMs: 6000,
  maxInputLength: 20000,
  cacheMaxEntries: 200,
  cacheTtlMs: 10 * 60 * 1000,
  engineVersion: 'v2.12-gtx-mymemory'
});

export function createTranslationError(message, { status = 500, code = 'TRANSLATION_ERROR', cause = null } = {}) {
  const err = new Error(message);
  err.name = 'TranslationError';
  err.status = status;
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Resolves a language input (code, English name, or native name) to its canonical code,
 * or returns null if invalid.
 */
export function normalizeLanguageCode(langInput, { allowAuto = true } = {}) {
  if (langInput === null || langInput === undefined || langInput === '') {
    return allowAuto ? 'auto' : null;
  }
  if (typeof langInput !== 'string') return null;

  const query = langInput.trim().toLowerCase();
  if (!query) return allowAuto ? 'auto' : null;
  if (query === 'auto') return allowAuto ? 'auto' : null;

  const found = SUPPORTED_LANGUAGES.find(
    (l) =>
      l.code.toLowerCase() === query ||
      l.name.toLowerCase() === query ||
      l.nativeName.toLowerCase() === query
  );
  return found ? found.code : null;
}

export function isValidLanguageCode(langInput, { allowAuto = true } = {}) {
  return normalizeLanguageCode(langInput, { allowAuto }) !== null;
}

/**
 * Get language details by code or name (defaults to English for backward compatibility).
 */
export function getLanguageInfo(langInput) {
  const code = normalizeLanguageCode(langInput, { allowAuto: true });
  if (!code || code === 'auto') return SUPPORTED_LANGUAGES[0];
  return SUPPORTED_LANGUAGES.find((l) => l.code === code) || SUPPORTED_LANGUAGES[0];
}

/**
 * Trusted system instruction for native LLM output language (Phase 2.12 primary mechanism).
 * Injected into contextBuilder's trusted system prompt — kept strictly separate from untrusted user content.
 */
export function getLanguageSystemInstruction(langCode) {
  const normalized = normalizeLanguageCode(langCode, { allowAuto: true });
  if (!normalized || normalized === 'en' || normalized === 'auto') {
    return '';
  }

  const lang = getLanguageInfo(normalized);
  return [
    `RESPONSE LANGUAGE PREFERENCE: Respond natively in ${lang.name} (${lang.nativeName}) unless the user explicitly asks you to respond in another language.`,
    `- Write explanations, headings, and prose naturally in ${lang.name} script and grammar.`,
    '- Preserve source code blocks, programming identifiers, URLs, file paths, JSON keys, and mathematical notation without translating them unless explicitly requested.'
  ].join('\n');
}

/**
 * Process-local bounded concurrency limiter with bounded wait queue and AbortSignal support.
 */
export function createConcurrencyLimiter({
  maxConcurrent = TRANSLATION_DEFAULTS.maxConcurrent,
  maxQueueSize = TRANSLATION_DEFAULTS.maxQueueSize
} = {}) {
  let activeCount = 0;
  const queue = [];

  function dispatchNext() {
    while (activeCount < maxConcurrent && queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      activeCount += 1;
      next.resolve();
    }
  }

  async function acquire(signal = null) {
    if (signal?.aborted) {
      throw createTranslationError('Translation request was cancelled.', {
        status: 499,
        code: 'TRANSLATION_ABORTED'
      });
    }

    if (activeCount < maxConcurrent) {
      activeCount += 1;
      return;
    }

    if (queue.length >= maxQueueSize) {
      throw createTranslationError('Translation service is currently busy. Please try again shortly.', {
        status: 503,
        code: 'TRANSLATION_QUEUE_FULL'
      });
    }

    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, cancelled: false, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          entry.cancelled = true;
          const idx = queue.indexOf(entry);
          if (idx !== -1) queue.splice(idx, 1);
          reject(
            createTranslationError('Translation request was cancelled while queued.', {
              status: 499,
              code: 'TRANSLATION_ABORTED'
            })
          );
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      queue.push(entry);
    });
  }

  function release() {
    if (activeCount > 0) {
      activeCount -= 1;
    }
    dispatchNext();
  }

  return {
    async run(taskFn, signal = null) {
      await acquire(signal);
      try {
        return await taskFn();
      } finally {
        release();
      }
    },
    getStats() {
      return {
        active: activeCount,
        queued: queue.length,
        maxConcurrent,
        maxQueueSize
      };
    }
  };
}

/**
 * Bounded, TTL-enforced, user-scoped in-memory translation cache.
 * Keys hash the source text alongside userId so private user messages are never shared across users.
 */
export function createTranslationCache({
  maxEntries = TRANSLATION_DEFAULTS.cacheMaxEntries,
  ttlMs = TRANSLATION_DEFAULTS.cacheTtlMs,
  now = () => Date.now()
} = {}) {
  const store = new Map();

  function buildKey({ userId, text, sourceLanguage, targetLanguage, engineVersion }) {
    const scope = userId ? String(userId) : 'anonymous';
    const textHash = crypto.createHash('sha256').update(text).digest('hex');
    return `${scope}|${sourceLanguage}|${targetLanguage}|${engineVersion}|${textHash}`;
  }

  function pruneExpired() {
    const current = now();
    for (const [key, entry] of store.entries()) {
      if (current >= entry.expiresAt) {
        store.delete(key);
      }
    }
  }

  return {
    get(params) {
      if (!params?.userId) return null; // Never share cache across unauthenticated/anonymous scopes
      const key = buildKey(params);
      const entry = store.get(key);
      if (!entry) return null;
      if (now() >= entry.expiresAt) {
        store.delete(key);
        return null;
      }
      // Refresh insertion order for LRU eviction
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },

    set(params, value) {
      if (!params?.userId || typeof value !== 'string' || !value.trim()) return;
      pruneExpired();
      const key = buildKey(params);
      if (store.has(key)) {
        store.delete(key);
      }
      while (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        store.delete(oldestKey);
      }
      store.set(key, {
        value,
        expiresAt: now() + ttlMs
      });
    },

    size() {
      pruneExpired();
      return store.size;
    },

    clear() {
      store.clear();
    }
  };
}

/**
 * Protects URLs and inline code spans (`...`) with neutral placeholder tokens during translation.
 */
function protectTechnicalTokens(text) {
  const tokens = [];
  const protectedText = text.replace(/(`[^`\n]+`|https?:\/\/[^\s)<>]+)/g, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `__TECH_TOKEN_${idx}__`;
  });
  return { protectedText, tokens };
}

function restoreTechnicalTokens(text, tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return text;
  return text.replace(/__TECH_TOKEN_(\d+)__/g, (full, idxStr) => {
    const idx = Number(idxStr);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : full;
  });
}

function splitIntoChunks(text, maxChunkLength = 600) {
  if (text.length <= maxChunkLength) return [text];
  const paragraphs = text.split(/(\n\n+)/);
  const chunks = [];
  let current = '';

  for (const segment of paragraphs) {
    if (current.length + segment.length <= maxChunkLength) {
      current += segment;
    } else {
      if (current) chunks.push(current);
      if (segment.length <= maxChunkLength) {
        current = segment;
      } else {
        // Hard split oversized single paragraph
        for (let i = 0; i < segment.length; i += maxChunkLength) {
          chunks.push(segment.slice(i, i + maxChunkLength));
        }
        current = '';
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Factory for creating a bounded, testable translation service instance.
 */
export function createTranslationService({
  maxConcurrent = TRANSLATION_DEFAULTS.maxConcurrent,
  maxQueueSize = TRANSLATION_DEFAULTS.maxQueueSize,
  timeoutMs = TRANSLATION_DEFAULTS.timeoutMs,
  maxInputLength = TRANSLATION_DEFAULTS.maxInputLength,
  cacheMaxEntries = TRANSLATION_DEFAULTS.cacheMaxEntries,
  cacheTtlMs = TRANSLATION_DEFAULTS.cacheTtlMs,
  engineVersion = TRANSLATION_DEFAULTS.engineVersion,
  fetchImpl = null,
  now = () => Date.now()
} = {}) {
  const limiter = createConcurrencyLimiter({ maxConcurrent, maxQueueSize });
  const cache = createTranslationCache({ maxEntries: cacheMaxEntries, ttlMs: cacheTtlMs, now });

  async function doFetch(url, options, signal) {
    if (typeof fetchImpl === 'function') {
      return fetchImpl(url, { ...options, signal });
    }
    return fetchWithTimeout(url, options, timeoutMs, signal);
  }

  async function translateChunk(textChunk, sourceCode, targetCode, signal) {
    if (!textChunk || !textChunk.trim()) return textChunk;
    if (signal?.aborted) {
      throw createTranslationError('Translation request was cancelled.', {
        status: 499,
        code: 'TRANSLATION_ABORTED'
      });
    }

    const { protectedText, tokens } = protectTechnicalTokens(textChunk);
    const sl = sourceCode && sourceCode !== 'auto' ? sourceCode : 'auto';

    // 1. Primary: Google Translate GTX endpoint
    try {
      const gtxUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(targetCode)}&dt=t&q=${encodeURIComponent(protectedText)}`;
      const res = await doFetch(gtxUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, signal);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.[0])) {
          const translated = data[0].map((item) => item?.[0]).filter(Boolean).join('');
          if (translated && translated.trim()) {
            return restoreTechnicalTokens(translated, tokens);
          }
        }
      }
    } catch (gtxErr) {
      if (signal?.aborted || gtxErr?.name === 'AbortError') {
        throw createTranslationError('Translation request timed out or was cancelled.', {
          status: 504,
          code: signal?.aborted ? 'TRANSLATION_ABORTED' : 'TRANSLATION_TIMEOUT',
          cause: gtxErr
        });
      }
    }

    // 2. Fallback: MyMemory API
    try {
      const mmSource = sl === 'auto' ? 'autodetect' : sl;
      const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(protectedText.substring(0, 500))}&langpair=${encodeURIComponent(mmSource)}|${encodeURIComponent(targetCode)}`;
      const res = await doFetch(mmUrl, {}, signal);
      if (res.ok) {
        const data = await res.json();
        const translated = data?.responseData?.translatedText;
        if (typeof translated === 'string' && translated.trim()) {
          return restoreTechnicalTokens(translated, tokens);
        }
      }
    } catch (mmErr) {
      if (signal?.aborted || mmErr?.name === 'AbortError') {
        throw createTranslationError('Translation request timed out or was cancelled.', {
          status: 504,
          code: signal?.aborted ? 'TRANSLATION_ABORTED' : 'TRANSLATION_TIMEOUT',
          cause: mmErr
        });
      }
    }

    throw createTranslationError('Translation provider is temporarily unavailable.', {
      status: 502,
      code: 'TRANSLATION_PROVIDER_ERROR'
    });
  }

  return {
    limiter,
    cache,

    /**
     * Translates text on demand with validation, bounded concurrency, and per-user caching.
     */
    async translateDetailed(
      text,
      targetLangInput,
      { sourceLanguage = 'auto', userId = null, signal = null, useCache = true } = {}
    ) {
      if (typeof text !== 'string' || !text.trim()) {
        throw createTranslationError('Text content is required for translation.', {
          status: 400,
          code: 'EMPTY_TEXT'
        });
      }

      if (text.length > maxInputLength) {
        throw createTranslationError(`Text exceeds maximum translation length (${maxInputLength} characters).`, {
          status: 400,
          code: 'TEXT_TOO_LONG'
        });
      }

      const targetCode = normalizeLanguageCode(targetLangInput, { allowAuto: false });
      if (!targetCode) {
        throw createTranslationError(`Unsupported target language "${targetLangInput}".`, {
          status: 400,
          code: 'INVALID_TARGET_LANGUAGE'
        });
      }

      const sourceCode = normalizeLanguageCode(sourceLanguage, { allowAuto: true });
      if (!sourceCode) {
        throw createTranslationError(`Unsupported source language "${sourceLanguage}".`, {
          status: 400,
          code: 'INVALID_SOURCE_LANGUAGE'
        });
      }

      // Identical source and target language short-circuit
      if (sourceCode !== 'auto' && sourceCode === targetCode) {
        return {
          translatedText: text,
          sourceLanguage: sourceCode,
          targetLanguage: targetCode,
          cached: false,
          unchanged: true,
          provider: 'noop-same-language'
        };
      }

      const cacheParams = {
        userId,
        text,
        sourceLanguage: sourceCode,
        targetLanguage: targetCode,
        engineVersion
      };

      if (useCache && userId) {
        const cachedValue = cache.get(cacheParams);
        if (cachedValue !== null) {
          return {
            translatedText: cachedValue,
            sourceLanguage: sourceCode,
            targetLanguage: targetCode,
            cached: true,
            unchanged: false,
            provider: 'cache'
          };
        }
      }

      const translatedText = await limiter.run(async () => {
        // Preserve fenced code blocks (``` ... ```) without translating code
        const parts = text.split(/(```[\s\S]*?```)/g);
        const translatedParts = [];

        for (const part of parts) {
          if (part.startsWith('```') && part.endsWith('```')) {
            translatedParts.push(part);
            continue;
          }
          if (!part.trim()) {
            translatedParts.push(part);
            continue;
          }

          const chunks = splitIntoChunks(part, 600);
          const translatedChunks = [];
          for (const chunk of chunks) {
            if (!chunk.trim()) {
              translatedChunks.push(chunk);
              continue;
            }
            const t = await translateChunk(chunk, sourceCode, targetCode, signal);
            translatedChunks.push(t);
          }
          translatedParts.push(translatedChunks.join(''));
        }

        return translatedParts.join('');
      }, signal);

      if (useCache && userId && translatedText && translatedText.trim()) {
        cache.set(cacheParams, translatedText);
      }

      return {
        translatedText,
        sourceLanguage: sourceCode,
        targetLanguage: targetCode,
        cached: false,
        unchanged: false,
        provider: 'gtx-mymemory'
      };
    }
  };
}

export const translationService = createTranslationService();

/**
 * Backward-compatible string wrapper for on-demand translation.
 */
export async function translateText(text, targetLangCode, options = {}) {
  const result = await translationService.translateDetailed(text, targetLangCode, options);
  return result.translatedText;
}
