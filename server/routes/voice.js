/**
 * Server-Side Voice API Routes (Phase 5 Optional Upgrade C)
 *
 * Mounted at `/api/voice`:
 * - GET  /status     — Honest availability & supported voices/formats
 * - POST /transcribe — Multipart or base64 audio upload -> STT transcript
 * - POST /synthesize — Text -> synthesized audio bytes (no-store)
 *
 * All endpoints require JWT authentication and apply rate limiting.
 * Raw audio bytes are never logged or persisted to disk.
 */

import express from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { aiLimiter } from '../middleware/rateLimiter.js';
import { validateBody } from '../middleware/validateRequest.js';
import { speechService, SPEECH_LIMIT_DEFAULTS } from '../services/speechService.js';

function parseMultipartSingleAudio(bodyBuffer, contentTypeHeader) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader || '');
  if (!boundaryMatch) {
    const err = new Error('Missing multipart boundary in Content-Type header.');
    err.status = 400;
    err.code = 'INVALID_MULTIPART';
    throw err;
  }

  const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
  const boundaryBytes = Buffer.from(boundary, 'utf8');
  const headerSep = Buffer.from('\r\n\r\n', 'utf8');

  let pos = bodyBuffer.indexOf(boundaryBytes);
  let filePart = null;
  const fields = {};

  while (pos !== -1) {
    const startAfterBoundary = pos + boundaryBytes.length;
    if (bodyBuffer.subarray(startAfterBoundary, startAfterBoundary + 2).toString('utf8') === '--') {
      break;
    }

    const partStart =
      bodyBuffer.subarray(startAfterBoundary, startAfterBoundary + 2).toString('utf8') === '\r\n'
        ? startAfterBoundary + 2
        : startAfterBoundary;

    const nextBoundary = bodyBuffer.indexOf(boundaryBytes, partStart);
    if (nextBoundary === -1) break;

    const headerEnd = bodyBuffer.indexOf(headerSep, partStart);
    if (headerEnd === -1 || headerEnd > nextBoundary) {
      pos = nextBoundary;
      continue;
    }

    const rawHeaders = bodyBuffer.subarray(partStart, headerEnd).toString('utf8');
    let contentEnd = nextBoundary;
    if (
      contentEnd >= 2 &&
      bodyBuffer[contentEnd - 2] === 13 &&
      bodyBuffer[contentEnd - 1] === 10
    ) {
      contentEnd -= 2;
    }

    const contentSlice = bodyBuffer.subarray(headerEnd + 4, contentEnd);
    const nameMatch = /name="([^"]+)"/i.exec(rawHeaders);
    const filenameMatch = /filename="([^"]*)"/i.exec(rawHeaders);
    const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(rawHeaders);

    if (nameMatch) {
      const fieldName = nameMatch[1];
      if (filenameMatch) {
        filePart = {
          fieldName,
          filename: filenameMatch[1] || 'recording.webm',
          mimeType: ctMatch ? ctMatch[1].trim().toLowerCase() : 'application/octet-stream',
          buffer: Buffer.from(contentSlice)
        };
      } else {
        fields[fieldName] = contentSlice.toString('utf8').trim();
      }
    }

    pos = nextBoundary;
  }

  return { filePart, fields };
}

function readRawBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Audio upload exceeds maximum allowed size.');
        err.status = 413;
        err.code = 'AUDIO_TOO_LARGE';
        reject(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createVoiceRouter({ speechSvc = speechService } = {}) {
  const router = express.Router();

  // GET /api/voice/status
  router.get('/status', requireAuth, (req, res) => {
    return res.json({
      voice: speechSvc.getStatus()
    });
  });

  // POST /api/voice/transcribe
  router.post('/transcribe', requireAuth, aiLimiter, async (req, res) => {
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort(new Error('CLIENT_DISCONNECTED'));
      }
    });

    try {
      const status = speechSvc.getStatus();
      const maxAudioBytes = status.maxAudioBytes || SPEECH_LIMIT_DEFAULTS.maxAudioBytes;
      const contentType = String(req.headers['content-type'] || '').toLowerCase();

      let audioBuffer = null;
      let mimeType = '';
      let filename = '';
      let language = '';

      if (contentType.startsWith('multipart/form-data')) {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : await readRawBodyLimited(req, maxAudioBytes + 128 * 1024);
        const { filePart, fields } = parseMultipartSingleAudio(rawBody, req.headers['content-type']);
        if (!filePart) {
          return res.status(400).json({
            error: 'Missing audio file in multipart upload.',
            code: 'AUDIO_MISSING'
          });
        }
        audioBuffer = filePart.buffer;
        mimeType = fields.mimeType || filePart.mimeType;
        filename = filePart.filename;
        language = fields.language || '';
      } else {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.audioBase64 !== 'string' || !body.audioBase64.trim()) {
          return res.status(400).json({
            error: 'Provide either multipart/form-data audio file or JSON audioBase64.',
            code: 'AUDIO_MISSING'
          });
        }
        const cleaned = body.audioBase64.replace(/^data:[^;]+;base64,/i, '').trim();
        if (cleaned.length > Math.ceil((maxAudioBytes * 4) / 3) + 64) {
          return res.status(413).json({
            error: 'Audio payload exceeds maximum allowed size.',
            code: 'AUDIO_TOO_LARGE'
          });
        }
        audioBuffer = Buffer.from(cleaned, 'base64');
        mimeType = typeof body.mimeType === 'string' ? body.mimeType : '';
        filename = typeof body.filename === 'string' ? body.filename : '';
        language = typeof body.language === 'string' ? body.language : '';
      }

      const result = await speechSvc.transcribeAudio({
        userId: req.user.id,
        buffer: audioBuffer,
        mimeType,
        filename,
        language,
        signal: abortController.signal
      });

      return res.json(result);
    } catch (err) {
      const statusCode = err?.status && Number.isInteger(err.status) ? err.status : 500;
      if (statusCode === 499) {
        return;
      }
      return res.status(statusCode).json({
        error: err?.message || 'Speech transcription failed.',
        code: err?.code || 'TRANSCRIBE_FAILED'
      });
    }
  });

  // POST /api/voice/synthesize
  router.post(
    '/synthesize',
    requireAuth,
    aiLimiter,
    validateBody({
      text: { type: 'string', required: true, maxLength: 4096 },
      voice: { type: 'string', maxLength: 32 },
      format: { type: 'string', maxLength: 16 },
      speed: { type: 'number', min: 0.25, max: 4.0 }
    }),
    async (req, res) => {
      const abortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          abortController.abort(new Error('CLIENT_DISCONNECTED'));
        }
      });

      try {
        const result = await speechSvc.synthesizeSpeech({
          userId: req.user.id,
          text: req.body.text,
          voice: req.body.voice,
          format: req.body.format || 'mp3',
          speed: req.body.speed ?? 1,
          signal: abortController.signal
        });

        res.setHeader('Content-Type', result.contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Speech-Provider', result.provider);
        res.setHeader('X-Speech-Model', result.model);
        res.setHeader('X-Speech-Voice', result.voice);
        return res.status(200).send(result.buffer);
      } catch (err) {
        const statusCode = err?.status && Number.isInteger(err.status) ? err.status : 500;
        if (statusCode === 499) {
          return;
        }
        return res.status(statusCode).json({
          error: err?.message || 'Speech synthesis failed.',
          code: err?.code || 'SYNTHESIZE_FAILED'
        });
      }
    }
  );

  return router;
}

export default createVoiceRouter();
