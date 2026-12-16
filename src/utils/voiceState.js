/**
 * Phase 5 (Stage 5): Pure Voice Recognition & Push-to-Talk State Helpers
 *
 * Eliminates duplicate final transcript insertion, separates interim vs final
 * transcripts cleanly, prevents concurrent sessions, and tracks explicit recording states.
 */

export const VOICE_STATES = Object.freeze({
  IDLE: 'idle',
  LISTENING: 'listening',
  PROCESSING: 'processing',
  STOPPED: 'stopped',
  DENIED: 'denied',
  UNSUPPORTED: 'unsupported',
  ERROR: 'error'
});

export function createTranscriptAccumulator() {
  let committedFinal = '';
  let lastResultIndex = -1;
  let lastCommittedSegment = '';

  return {
    /**
     * Processes a SpeechRecognitionResultList-like event without duplicating final segments.
     * Returns `{ committedText, interimText, newlyCommitted }`.
     */
    processEvent({ results = [], resultIndex = 0 } = {}) {
      let interimText = '';
      let newlyCommitted = '';

      for (let i = Math.max(0, resultIndex); i < results.length; i++) {
        const res = results[i];
        const transcript = String(res?.[0]?.transcript || '').trim();
        if (!transcript) continue;

        if (res.isFinal) {
          // Guard against duplicate final events at the same index or repeated tail
          if (i <= lastResultIndex && transcript === lastCommittedSegment) {
            continue;
          }
          lastResultIndex = i;
          lastCommittedSegment = transcript;
          committedFinal = committedFinal ? `${committedFinal} ${transcript}` : transcript;
          newlyCommitted = newlyCommitted ? `${newlyCommitted} ${transcript}` : transcript;
        } else {
          interimText = interimText ? `${interimText} ${transcript}` : transcript;
        }
      }

      return {
        committedText: committedFinal,
        interimText,
        newlyCommitted
      };
    },

    reset() {
      committedFinal = '';
      lastResultIndex = -1;
      lastCommittedSegment = '';
    },

    getCommitted() {
      return committedFinal;
    }
  };
}

export function validateVoicePreferencesInput(body = {}) {
  const out = {};
  if (body.recognitionLanguage !== undefined) {
    if (typeof body.recognitionLanguage !== 'string' || body.recognitionLanguage.length > 20) {
      return { ok: false, error: 'Invalid recognitionLanguage.' };
    }
    out.recognitionLanguage = body.recognitionLanguage.trim();
  }
  if (body.speechLanguage !== undefined) {
    if (typeof body.speechLanguage !== 'string' || body.speechLanguage.length > 20) {
      return { ok: false, error: 'Invalid speechLanguage.' };
    }
    out.speechLanguage = body.speechLanguage.trim();
  }
  if (body.voiceId !== undefined) {
    if (typeof body.voiceId !== 'string' || body.voiceId.length > 120) {
      return { ok: false, error: 'Invalid voiceId.' };
    }
    out.voiceId = body.voiceId.trim();
  }
  if (body.rate !== undefined) {
    const r = Number(body.rate);
    if (!Number.isFinite(r) || r < 0.5 || r > 2) return { ok: false, error: 'rate must be between 0.5 and 2.' };
    out.rate = r;
  }
  if (body.pitch !== undefined) {
    const p = Number(body.pitch);
    if (!Number.isFinite(p) || p < 0.5 || p > 2) return { ok: false, error: 'pitch must be between 0.5 and 2.' };
    out.pitch = p;
  }
  if (body.volume !== undefined) {
    const v = Number(body.volume);
    if (!Number.isFinite(v) || v < 0 || v > 1) return { ok: false, error: 'volume must be between 0 and 1.' };
    out.volume = v;
  }
  if (body.mode !== undefined) {
    if (body.mode !== 'push_to_talk' && body.mode !== 'toggle') {
      return { ok: false, error: 'mode must be "push_to_talk" or "toggle".' };
    }
    out.mode = body.mode;
  }
  return { ok: true, preferences: out };
}
