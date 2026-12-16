/**
 * Server-Side Speech-to-Text (STT) & Text-to-Speech (TTS) Service (Phase 5 Optional Upgrade C)
 *
 * Provider-abstracted server speech service backed by OpenAI Audio APIs
 * (Whisper `/v1/audio/transcriptions` and TTS `/v1/audio/speech`), with:
 * - Strict audio MIME, magic-byte, and size validation
 * - Allow-listed voices, formats, and models
 * - Bounded text length, request timeouts, per-user concurrency, and daily quotas
 * - Zero permanent disk persistence of audio uploads
 * - Zero logging of raw audio bytes or API keys
 * - Honest availability reporting and sanitized upstream error handling
 */

import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';

export const ALLOWED_TTS_VOICES = Object.freeze([
  'alloy',
  'ash',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer'
]);

export const ALLOWED_TTS_FORMATS = Object.freeze(['mp3', 'opus', 'aac', 'flac', 'wav']);

export const ALLOWED_TTS_MODELS = Object.freeze(['tts-1', 'tts-1-hd']);

export const ALLOWED_STT_MODELS = Object.freeze(['whisper-1', 'gpt-4o-mini-transcribe']);

export const FORMAT_TO_CONTENT_TYPE = Object.freeze({
  mp3: 'audio/mpeg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav'
});

export const ALLOWED_AUDIO_MIMES = Object.freeze([
  'audio/webm',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/flac',
  'audio/x-flac'
]);

export const SPEECH_LIMIT_DEFAULTS = Object.freeze({
  maxAudioBytes: 10 * 1024 * 1024, // 10 MB
  maxTtsChars: 4096,
  timeoutMs: 20_000,
  maxConcurrentPerUser: 2,
  dailyQuotaPerUser: 40
});

const OPENAI_AUDIO_BASE_URL = 'https://api.openai.com/v1/audio';

function parseBoundedInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeMime(raw) {
  if (typeof raw !== 'string') return '';
  return raw.split(';')[0].trim().toLowerCase();
}

export function loadSpeechConfig(env = process.env) {
  const enabled = String(env.SERVER_SPEECH_ENABLED || 'false').toLowerCase() === 'true';
  const provider = String(env.SPEECH_PROVIDER || 'openai').trim().toLowerCase();
  const apiKey = typeof env.OPENAI_API_KEY === 'string' ? env.OPENAI_API_KEY.trim() : '';

  const requestedSttModel = String(env.SPEECH_STT_MODEL || 'whisper-1').trim();
  const sttModel = ALLOWED_STT_MODELS.includes(requestedSttModel) ? requestedSttModel : 'whisper-1';

  const requestedTtsModel = String(env.SPEECH_TTS_MODEL || 'tts-1').trim();
  const ttsModel = ALLOWED_TTS_MODELS.includes(requestedTtsModel) ? requestedTtsModel : 'tts-1';

  const defaultVoice = ALLOWED_TTS_VOICES.includes(String(env.SPEECH_TTS_VOICE || '').trim())
    ? String(env.SPEECH_TTS_VOICE).trim()
    : 'alloy';

  return {
    enabled,
    provider,
    hasApiKey: Boolean(apiKey && !apiKey.startsWith('your_')),
    apiKey,
    sttModel,
    ttsModel,
    defaultVoice,
    maxAudioBytes: parseBoundedInt(
      env.SPEECH_MAX_AUDIO_BYTES,
      SPEECH_LIMIT_DEFAULTS.maxAudioBytes,
      64 * 1024,
      25 * 1024 * 1024
    ),
    maxTtsChars: parseBoundedInt(
      env.SPEECH_MAX_TTS_CHARS,
      SPEECH_LIMIT_DEFAULTS.maxTtsChars,
      100,
      4096
    ),
    timeoutMs: parseBoundedInt(env.SPEECH_TIMEOUT_MS, SPEECH_LIMIT_DEFAULTS.timeoutMs, 3000, 60_000),
    maxConcurrentPerUser: parseBoundedInt(
      env.SPEECH_MAX_CONCURRENT,
      SPEECH_LIMIT_DEFAULTS.maxConcurrentPerUser,
      1,
      5
    ),
    dailyQuotaPerUser: parseBoundedInt(
      env.SPEECH_DAILY_QUOTA,
      SPEECH_LIMIT_DEFAULTS.dailyQuotaPerUser,
      1,
      500
    )
  };
}

/**
 * Inspect magic bytes of an audio buffer and return the detected container/codec family, or null.
 */
export function detectAudioMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  // WAV: "RIFF" .... "WAVE"
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'wav';
  }

  // OGG: "OggS"
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'ogg';
  }

  // FLAC: "fLaC"
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'flac';
  }

  // WebM / Matroska EBML header: 0x1A 0x45 0xDF 0xA3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'webm';
  }

  // MP3 with ID3 tag: "ID3"
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'mp3';
  }

  // MP3 raw MPEG audio frame sync: 0xFF followed by 0xE0 mask (e.g. 0xFB, 0xF3, 0xF2, 0xFA)
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    return 'mp3';
  }

  // MP4 / M4A ISO Base Media: bytes 4..7 === "ftyp"
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'mp4';
  }

  return null;
}

const MIME_TO_FAMILY = Object.freeze({
  'audio/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'audio/m4a': 'mp4',
  'audio/x-m4a': 'mp4',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac'
});

const FAMILY_TO_EXT = Object.freeze({
  webm: 'webm',
  mp3: 'mp3',
  wav: 'wav',
  ogg: 'ogg',
  mp4: 'm4a',
  flac: 'flac'
});

function createSpeechError(message, { status = 400, code = 'SPEECH_ERROR' } = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

export function validateAudioUpload({ buffer, mimeType, filename = '', maxBytes = SPEECH_LIMIT_DEFAULTS.maxAudioBytes }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createSpeechError('Audio payload is required and cannot be empty.', {
      status: 400,
      code: 'AUDIO_EMPTY'
    });
  }

  if (buffer.length > maxBytes) {
    throw createSpeechError(`Audio file exceeds the maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`, {
      status: 413,
      code: 'AUDIO_TOO_LARGE'
    });
  }

  const normalizedMime = normalizeMime(mimeType);
  if (!normalizedMime || !ALLOWED_AUDIO_MIMES.includes(normalizedMime)) {
    throw createSpeechError('Unsupported audio MIME type. Allowed: webm, mp3, wav, ogg, mp4/m4a, flac.', {
      status: 400,
      code: 'UNSUPPORTED_AUDIO_MIME'
    });
  }

  const detectedFamily = detectAudioMagic(buffer);
  const expectedFamily = MIME_TO_FAMILY[normalizedMime];
  if (!detectedFamily || detectedFamily !== expectedFamily) {
    throw createSpeechError('Audio file content does not match its declared MIME type.', {
      status: 400,
      code: 'AUDIO_MAGIC_MISMATCH'
    });
  }

  const safeExt = FAMILY_TO_EXT[detectedFamily] || 'webm';
  const baseName = typeof filename === 'string' && filename.trim()
    ? filename.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
    : `recording.${safeExt}`;
  const safeFilename = baseName.includes('.') ? baseName : `${baseName}.${safeExt}`;

  return {
    mimeType: normalizedMime,
    family: detectedFamily,
    filename: safeFilename,
    sizeBytes: buffer.length
  };
}

function sanitizeUpstreamError(status, providerName) {
  if (status === 401 || status === 403) {
    return createSpeechError(`Server speech provider (${providerName}) authentication failed. Check server credentials.`, {
      status: 502,
      code: 'SPEECH_PROVIDER_AUTH_FAILED'
    });
  }
  if (status === 429) {
    return createSpeechError(`Server speech provider (${providerName}) rate limit reached. Please retry shortly.`, {
      status: 429,
      code: 'SPEECH_PROVIDER_RATE_LIMITED'
    });
  }
  if (status >= 500) {
    return createSpeechError(`Server speech provider (${providerName}) is temporarily unavailable.`, {
      status: 502,
      code: 'SPEECH_PROVIDER_UNAVAILABLE'
    });
  }
  return createSpeechError(`Server speech request failed (HTTP ${status}).`, {
    status: 502,
    code: 'SPEECH_PROVIDER_ERROR'
  });
}

function getDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createSpeechService({ env = process.env, fetchImpl = null, nowFn = () => Date.now() } = {}) {
  const activeByUser = new Map();
  const dailyUsageByUser = new Map();

  function getConfig() {
    return loadSpeechConfig(env);
  }

  function getStatus() {
    const cfg = getConfig();
    if (!cfg.enabled) {
      return {
        enabled: false,
        available: false,
        provider: cfg.provider,
        sttModel: cfg.sttModel,
        ttsModel: cfg.ttsModel,
        defaultVoice: cfg.defaultVoice,
        voices: [...ALLOWED_TTS_VOICES],
        formats: [...ALLOWED_TTS_FORMATS],
        maxAudioBytes: cfg.maxAudioBytes,
        maxTtsChars: cfg.maxTtsChars,
        reason: 'Server-side speech is disabled (set SERVER_SPEECH_ENABLED=true and configure OPENAI_API_KEY to enable).'
      };
    }

    if (cfg.provider !== 'openai') {
      return {
        enabled: true,
        available: false,
        provider: cfg.provider,
        sttModel: cfg.sttModel,
        ttsModel: cfg.ttsModel,
        defaultVoice: cfg.defaultVoice,
        voices: [...ALLOWED_TTS_VOICES],
        formats: [...ALLOWED_TTS_FORMATS],
        maxAudioBytes: cfg.maxAudioBytes,
        maxTtsChars: cfg.maxTtsChars,
        reason: `Unsupported speech provider "${cfg.provider}". Supported provider: openai.`
      };
    }

    if (!cfg.hasApiKey) {
      return {
        enabled: true,
        available: false,
        provider: cfg.provider,
        sttModel: cfg.sttModel,
        ttsModel: cfg.ttsModel,
        defaultVoice: cfg.defaultVoice,
        voices: [...ALLOWED_TTS_VOICES],
        formats: [...ALLOWED_TTS_FORMATS],
        maxAudioBytes: cfg.maxAudioBytes,
        maxTtsChars: cfg.maxTtsChars,
        reason: 'OPENAI_API_KEY is not configured for server-side speech.'
      };
    }

    return {
      enabled: true,
      available: true,
      provider: cfg.provider,
      sttModel: cfg.sttModel,
      ttsModel: cfg.ttsModel,
      defaultVoice: cfg.defaultVoice,
      voices: [...ALLOWED_TTS_VOICES],
      formats: [...ALLOWED_TTS_FORMATS],
      maxAudioBytes: cfg.maxAudioBytes,
      maxTtsChars: cfg.maxTtsChars,
      reason: null
    };
  }

  function acquireSlot(userId, cfg) {
    const key = String(userId || '').trim();
    if (!key) {
      throw createSpeechError('Authenticated user is required for server speech.', {
        status: 401,
        code: 'SPEECH_AUTH_REQUIRED'
      });
    }

    const active = activeByUser.get(key) || 0;
    if (active >= cfg.maxConcurrentPerUser) {
      throw createSpeechError(
        `Too many concurrent speech requests (limit ${cfg.maxConcurrentPerUser}). Please wait for current requests to finish.`,
        { status: 429, code: 'SPEECH_CONCURRENCY_EXCEEDED' }
      );
    }

    const dayKey = getDayKey(nowFn());
    const usage = dailyUsageByUser.get(key);
    const usedToday = usage && usage.day === dayKey ? usage.count : 0;
    if (usedToday >= cfg.dailyQuotaPerUser) {
      throw createSpeechError(
        `Daily server speech quota exceeded (${usedToday}/${cfg.dailyQuotaPerUser}).`,
        { status: 429, code: 'SPEECH_QUOTA_EXCEEDED' }
      );
    }

    activeByUser.set(key, active + 1);
    dailyUsageByUser.set(key, { day: dayKey, count: usedToday + 1 });

    return () => {
      const remaining = (activeByUser.get(key) || 1) - 1;
      if (remaining <= 0) {
        activeByUser.delete(key);
      } else {
        activeByUser.set(key, remaining);
      }
    };
  }

  async function doFetch(url, options, timeoutMs, externalSignal) {
    if (fetchImpl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('SPEECH_TIMEOUT')), timeoutMs);
      const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('SPEECH_ABORTED'));
      if (externalSignal) {
        if (externalSignal.aborted) {
          clearTimeout(timer);
          throw createSpeechError('Speech request was cancelled.', { status: 499, code: 'SPEECH_CANCELLED' });
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      try {
        return await fetchImpl(url, { ...options, signal: controller.signal });
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          const isExternal = Boolean(externalSignal?.aborted);
          throw createSpeechError(
            isExternal ? 'Speech request was cancelled.' : `Speech provider timed out after ${timeoutMs}ms.`,
            { status: isExternal ? 499 : 504, code: isExternal ? 'SPEECH_CANCELLED' : 'SPEECH_TIMEOUT' }
          );
        }
        throw createSpeechError('Failed to reach server speech provider.', {
          status: 502,
          code: 'SPEECH_NETWORK_ERROR'
        });
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    try {
      return await fetchWithTimeout(url, options, timeoutMs, externalSignal);
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'ETIMEDOUT' || /timed out/i.test(err?.message || '')) {
        throw createSpeechError(`Speech provider timed out after ${timeoutMs}ms.`, {
          status: 504,
          code: 'SPEECH_TIMEOUT'
        });
      }
      throw createSpeechError('Failed to reach server speech provider.', {
        status: 502,
        code: 'SPEECH_NETWORK_ERROR'
      });
    }
  }

  async function transcribeAudio({ userId, buffer, mimeType, filename = '', language = '', signal } = {}) {
    const status = getStatus();
    if (!status.available) {
      throw createSpeechError(status.reason || 'Server-side speech-to-text is unavailable.', {
        status: 503,
        code: 'SPEECH_UNAVAILABLE'
      });
    }

    const cfg = getConfig();
    const validated = validateAudioUpload({
      buffer,
      mimeType,
      filename,
      maxBytes: cfg.maxAudioBytes
    });

    const normalizedLang = typeof language === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(language.trim())
      ? language.trim().split('-')[0].toLowerCase()
      : '';

    const release = acquireSlot(userId, cfg);
    try {
      const form = new FormData();
      const blob = new Blob([buffer], { type: validated.mimeType });
      form.append('file', blob, validated.filename);
      form.append('model', cfg.sttModel);
      form.append('response_format', 'verbose_json');
      if (normalizedLang) {
        form.append('language', normalizedLang);
      }

      const response = await doFetch(
        `${OPENAI_AUDIO_BASE_URL}/transcriptions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`
          },
          body: form
        },
        cfg.timeoutMs,
        signal
      );

      if (!response.ok) {
        throw sanitizeUpstreamError(response.status, cfg.provider);
      }

      const payload = await response.json().catch(() => ({}));
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';

      return {
        text,
        language: typeof payload.language === 'string' ? payload.language : normalizedLang || null,
        durationSec: typeof payload.duration === 'number' && Number.isFinite(payload.duration) ? payload.duration : null,
        provider: cfg.provider,
        model: cfg.sttModel
      };
    } finally {
      release();
    }
  }

  async function synthesizeSpeech({ userId, text, voice, format = 'mp3', speed = 1, signal } = {}) {
    const status = getStatus();
    if (!status.available) {
      throw createSpeechError(status.reason || 'Server-side text-to-speech is unavailable.', {
        status: 503,
        code: 'SPEECH_UNAVAILABLE'
      });
    }

    const cfg = getConfig();
    if (typeof text !== 'string' || !text.trim()) {
      throw createSpeechError('Text is required for speech synthesis.', {
        status: 400,
        code: 'TTS_TEXT_REQUIRED'
      });
    }

    const cleanText = text.trim();
    if (cleanText.length > cfg.maxTtsChars) {
      throw createSpeechError(`Text exceeds maximum length of ${cfg.maxTtsChars} characters.`, {
        status: 400,
        code: 'TTS_TEXT_TOO_LONG'
      });
    }

    const selectedVoice = voice ? String(voice).trim().toLowerCase() : cfg.defaultVoice;
    if (!ALLOWED_TTS_VOICES.includes(selectedVoice)) {
      throw createSpeechError(
        `Unsupported voice "${selectedVoice}". Allowed voices: ${ALLOWED_TTS_VOICES.join(', ')}.`,
        { status: 400, code: 'TTS_INVALID_VOICE' }
      );
    }

    const selectedFormat = String(format || 'mp3').trim().toLowerCase();
    if (!ALLOWED_TTS_FORMATS.includes(selectedFormat)) {
      throw createSpeechError(
        `Unsupported audio format "${selectedFormat}". Allowed formats: ${ALLOWED_TTS_FORMATS.join(', ')}.`,
        { status: 400, code: 'TTS_INVALID_FORMAT' }
      );
    }

    const numericSpeed = Number(speed);
    if (!Number.isFinite(numericSpeed) || numericSpeed < 0.25 || numericSpeed > 4.0) {
      throw createSpeechError('Speed must be a number between 0.25 and 4.0.', {
        status: 400,
        code: 'TTS_INVALID_SPEED'
      });
    }

    const release = acquireSlot(userId, cfg);
    try {
      const response = await doFetch(
        `${OPENAI_AUDIO_BASE_URL}/speech`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: cfg.ttsModel,
            input: cleanText,
            voice: selectedVoice,
            response_format: selectedFormat,
            speed: numericSpeed
          })
        },
        cfg.timeoutMs,
        signal
      );

      if (!response.ok) {
        throw sanitizeUpstreamError(response.status, cfg.provider);
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length === 0) {
        throw createSpeechError('Speech provider returned empty audio output.', {
          status: 502,
          code: 'TTS_EMPTY_AUDIO'
        });
      }

      return {
        buffer,
        contentType: FORMAT_TO_CONTENT_TYPE[selectedFormat] || 'audio/mpeg',
        provider: cfg.provider,
        model: cfg.ttsModel,
        voice: selectedVoice,
        format: selectedFormat
      };
    } finally {
      release();
    }
  }

  return {
    getStatus,
    transcribeAudio,
    synthesizeSpeech
  };
}

export const speechService = createSpeechService();

export default speechService;
