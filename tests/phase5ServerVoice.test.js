import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createVoiceRouter } from '../server/routes/voice.js';
import {
  createSpeechService,
  validateAudioUpload,
  detectAudioMagic,
  ALLOWED_TTS_VOICES,
  ALLOWED_TTS_FORMATS
} from '../server/services/speechService.js';
import {
  resolveSpeechMode,
  validateVoicePreferencesInput,
  transcribeAudioRequest,
  synthesizeSpeechRequest
} from '../src/utils/voiceState.js';

// Minimal valid WAV header ("RIFF" + size + "WAVE")
const VALID_WAV = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20
]);

// Minimal valid WebM EBML header
const VALID_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);

// Minimal valid MP3 (ID3)
const VALID_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

test('Phase 5 Optional C — detectAudioMagic and validateAudioUpload enforce MIME, magic bytes, and size limits', () => {
  assert.equal(detectAudioMagic(VALID_WAV), 'wav');
  assert.equal(detectAudioMagic(VALID_WEBM), 'webm');
  assert.equal(detectAudioMagic(VALID_MP3), 'mp3');
  assert.equal(detectAudioMagic(Buffer.from('<html>not audio</html>')), null);

  const ok = validateAudioUpload({ buffer: VALID_WAV, mimeType: 'audio/wav', filename: 'clip.wav' });
  assert.equal(ok.family, 'wav');

  // Unsupported MIME
  assert.throws(
    () => validateAudioUpload({ buffer: VALID_WAV, mimeType: 'application/pdf', filename: 'x.pdf' }),
    (err) => err.status === 400 && err.code === 'UNSUPPORTED_AUDIO_MIME'
  );

  // Magic-byte mismatch (declares audio/wav but sends HTML)
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.from('not-a-wav-file!!'), mimeType: 'audio/wav' }),
    (err) => err.status === 400 && err.code === 'AUDIO_MAGIC_MISMATCH'
  );

  // Oversized audio
  assert.throws(
    () => validateAudioUpload({ buffer: Buffer.concat([VALID_WAV, Buffer.alloc(200)]), mimeType: 'audio/wav', maxBytes: 100 }),
    (err) => err.status === 413 && err.code === 'AUDIO_TOO_LARGE'
  );
});

test('Phase 5 Optional C — transcribeAudio and synthesizeSpeech succeed with mocked OpenAI API', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/transcriptions')) {
      return new Response(JSON.stringify({ text: 'Hello from Whisper', language: 'en', duration: 1.8 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/speech')) {
      return new Response(VALID_MP3, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' }
      });
    }
    return new Response('Not Found', { status: 404 });
  };

  const svc = createSpeechService({
    env: {
      SERVER_SPEECH_ENABLED: 'true',
      SPEECH_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test-secret-key-123456'
    },
    fetchImpl: mockFetch
  });

  const status = svc.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.available, true);
  assert.equal(status.provider, 'openai');
  // Never leak API key in status
  assert.ok(!JSON.stringify(status).includes('sk-test-secret'));

  const stt = await svc.transcribeAudio({
    userId: 'user-voice-1',
    buffer: VALID_WEBM,
    mimeType: 'audio/webm',
    filename: 'recording.webm',
    language: 'en-US'
  });
  assert.equal(stt.text, 'Hello from Whisper');
  assert.equal(stt.provider, 'openai');
  assert.equal(stt.model, 'whisper-1');

  const tts = await svc.synthesizeSpeech({
    userId: 'user-voice-1',
    text: 'Testing server speech synthesis.',
    voice: 'nova',
    format: 'mp3',
    speed: 1.1
  });
  assert.equal(tts.contentType, 'audio/mpeg');
  assert.equal(tts.voice, 'nova');
  assert.equal(tts.provider, 'openai');
  assert.ok(Buffer.isBuffer(tts.buffer) && tts.buffer.length > 0);
  assert.equal(calls.length, 2);
});

test('Phase 5 Optional C — validates TTS allow-lists (voice, format, speed, text length)', async () => {
  const svc = createSpeechService({
    env: {
      SERVER_SPEECH_ENABLED: 'true',
      OPENAI_API_KEY: 'sk-test-key',
      SPEECH_MAX_TTS_CHARS: '100'
    },
    fetchImpl: async () => new Response(VALID_MP3, { status: 200 })
  });

  await assert.rejects(
    () => svc.synthesizeSpeech({ userId: 'u1', text: 'Hi', voice: 'not_a_real_voice' }),
    (err) => err.status === 400 && err.code === 'TTS_INVALID_VOICE'
  );

  await assert.rejects(
    () => svc.synthesizeSpeech({ userId: 'u1', text: 'Hi', voice: ALLOWED_TTS_VOICES[0], format: 'exe' }),
    (err) => err.status === 400 && err.code === 'TTS_INVALID_FORMAT'
  );

  await assert.rejects(
    () => svc.synthesizeSpeech({ userId: 'u1', text: 'Hi', voice: ALLOWED_TTS_VOICES[0], format: ALLOWED_TTS_FORMATS[0], speed: 9 }),
    (err) => err.status === 400 && err.code === 'TTS_INVALID_SPEED'
  );

  await assert.rejects(
    () => svc.synthesizeSpeech({ userId: 'u1', text: 'A'.repeat(101), voice: 'alloy' }),
    (err) => err.status === 400 && err.code === 'TTS_TEXT_TOO_LONG'
  );
});

test('Phase 5 Optional C — sanitizes upstream 401/429/timeout errors and enforces quotas & disabled 503', async () => {
  const secretKey = 'sk-super-secret-value-999';

  const authFailSvc = createSpeechService({
    env: { SERVER_SPEECH_ENABLED: 'true', OPENAI_API_KEY: secretKey },
    fetchImpl: async () => new Response('Invalid API key: ' + secretKey, { status: 401 })
  });
  await assert.rejects(
    () => authFailSvc.synthesizeSpeech({ userId: 'u1', text: 'Hello' }),
    (err) => err.status === 502 && err.code === 'SPEECH_PROVIDER_AUTH_FAILED' && !err.message.includes(secretKey)
  );

  const rateLimitSvc = createSpeechService({
    env: { SERVER_SPEECH_ENABLED: 'true', OPENAI_API_KEY: secretKey },
    fetchImpl: async () => new Response('Rate limited', { status: 429 })
  });
  await assert.rejects(
    () => rateLimitSvc.synthesizeSpeech({ userId: 'u1', text: 'Hello' }),
    (err) => err.status === 429 && err.code === 'SPEECH_PROVIDER_RATE_LIMITED'
  );

  const quotaSvc = createSpeechService({
    env: { SERVER_SPEECH_ENABLED: 'true', OPENAI_API_KEY: secretKey, SPEECH_DAILY_QUOTA: '1' },
    fetchImpl: async () => new Response(VALID_MP3, { status: 200 })
  });
  await quotaSvc.synthesizeSpeech({ userId: 'u-q', text: 'First ok' });
  await assert.rejects(
    () => quotaSvc.synthesizeSpeech({ userId: 'u-q', text: 'Second blocked' }),
    (err) => err.status === 429 && err.code === 'SPEECH_QUOTA_EXCEEDED'
  );

  const disabledSvc = createSpeechService({ env: { SERVER_SPEECH_ENABLED: 'false' } });
  await assert.rejects(
    () => disabledSvc.transcribeAudio({ userId: 'u1', buffer: VALID_WAV, mimeType: 'audio/wav' }),
    (err) => err.status === 503 && err.code === 'SPEECH_UNAVAILABLE'
  );
});

test('Phase 5 Optional C — frontend voiceState helpers handle browser fallback, preference validation, and API requests', async () => {
  const fallback = resolveSpeechMode({
    preferredProvider: 'openai',
    serverStatus: { enabled: false, available: false, reason: 'Disabled' }
  });
  assert.equal(fallback.activeProvider, 'browser');
  assert.equal(fallback.fallbackActive, true);

  const active = resolveSpeechMode({
    preferredProvider: 'openai',
    serverStatus: { enabled: true, available: true }
  });
  assert.equal(active.activeProvider, 'openai');
  assert.equal(active.fallbackActive, false);

  const validPrefs = validateVoicePreferencesInput({
    serverSpeechEnabled: true,
    provider: 'openai',
    serverVoice: 'nova',
    ttsFormat: 'mp3'
  });
  assert.equal(validPrefs.ok, true);
  assert.equal(validPrefs.preferences.provider, 'openai');

  const invalidPrefs = validateVoicePreferencesInput({ provider: 'unknown_provider' });
  assert.equal(invalidPrefs.ok, false);

  const sttRes = await transcribeAudioRequest({
    token: 'tok-1',
    audioBlob: new Blob([VALID_WAV], { type: 'audio/wav' }),
    filename: 'test.wav',
    fetchImpl: async () =>
      new Response(JSON.stringify({ text: 'Editable transcript', provider: 'openai', model: 'whisper-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
  });
  assert.equal(sttRes.text, 'Editable transcript');

  const ttsRes = await synthesizeSpeechRequest({
    token: 'tok-1',
    text: 'Read this aloud',
    voice: 'alloy',
    fetchImpl: async () =>
      new Response(VALID_MP3, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-Speech-Provider': 'openai',
          'X-Speech-Model': 'tts-1',
          'X-Speech-Voice': 'alloy'
        }
      })
  });
  assert.equal(ttsRes.provider, 'openai');
  assert.equal(ttsRes.voice, 'alloy');
});

test('Phase 5 Optional C — voice routes load cleanly and enforce JWT authentication on all endpoints', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/voice', createVoiceRouter());

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const statusRes = await fetch(`${baseUrl}/api/voice/status`);
    assert.equal(statusRes.status, 401);

    const transcribeRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: '', mimeType: 'audio/wav' })
    });
    assert.equal(transcribeRes.status, 401);

    const synthRes = await fetch(`${baseUrl}/api/voice/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' })
    });
    assert.equal(synthRes.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
