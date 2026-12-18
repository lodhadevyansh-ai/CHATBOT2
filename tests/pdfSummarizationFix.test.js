import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  normalizeAttachmentFilename,
  parseAttachment,
  DOCUMENT_UPLOAD_LIMITS
} from '../server/services/fileParserService.js';
import { chunkDocumentPages } from '../server/rag/chunker.js';
import { config } from '../server/config/index.js';

const FAKE_PDF_HEADER = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

test('PDF Bug Fix — filename normalization preserves spaces and eliminates duplicate extensions (SP NOTES.pdfPDF -> SP NOTES.pdf)', () => {
  assert.equal(normalizeAttachmentFilename('SP NOTES.pdf', 'application/pdf'), 'SP NOTES.pdf');
  assert.equal(normalizeAttachmentFilename('SP NOTES.pdfPDF', 'application/pdf'), 'SP NOTES.pdf');
  assert.equal(normalizeAttachmentFilename('SP NOTES.pdf.pdf', 'application/pdf'), 'SP NOTES.pdf');
  assert.equal(normalizeAttachmentFilename('Lecture 01 - OS Notes', 'application/pdf'), 'Lecture 01 - OS Notes.pdf');
  assert.equal(normalizeAttachmentFilename('../../etc/SP NOTES.pdf.pdf', 'application/pdf'), 'SP NOTES.pdf');
});

test('PDF Bug Fix — parseAttachment extracts multipage PDFs in page order and chunks them cleanly', async () => {
  const res = await parseAttachment(
    {
      name: 'SP NOTES.pdfPDF',
      mimeType: 'application/pdf',
      data: `data:application/pdf;base64,${FAKE_PDF_HEADER.toString('base64')}`
    },
    {
      pdfExtractor: async () => [
        { page: 2, text: 'Page two covers process scheduling, round robin, and deadlock avoidance.' },
        { page: 1, text: 'Page one introduces System Programming concepts, assemblers, and two-pass loaders.' },
        { page: 3, text: '   ' } // empty page handled gracefully
      ]
    }
  );

  assert.equal(res.name, 'SP NOTES.pdf');
  assert.equal(res.mimeType, 'application/pdf');
  assert.equal(res.isImage, false);
  assert.equal(res.error, undefined);
  assert.equal(res.pageCount, 3);
  assert.ok(res.text.indexOf('[Page 1]') < res.text.indexOf('[Page 2]'), 'Pages must remain in ascending order');
  assert.match(res.text, /two-pass loaders/);
  assert.match(res.text, /deadlock avoidance/);

  const chunks = chunkDocumentPages(res.pages);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].page, 1);
  assert.equal(chunks[chunks.length - 1].page, 2);
});

test('PDF Bug Fix — rejects invalid PDF magic bytes, encrypted PDFs, empty PDFs, and oversized PDFs (>10 MB) with structured codes', async () => {
  // 1. Invalid PDF signature despite .pdf extension
  const invalid = await parseAttachment({
    name: 'fake.pdf',
    mimeType: 'application/pdf',
    data: Buffer.from('<html>Not a PDF</html>').toString('base64')
  });
  assert.equal(invalid.errorCode, 'INVALID_PDF');
  assert.equal(invalid.status, 422);
  assert.equal(invalid.text, '');

  // 2. Encrypted / password-protected PDF
  const encrypted = await parseAttachment(
    {
      name: 'secret.pdf',
      mimeType: 'application/pdf',
      data: FAKE_PDF_HEADER.toString('base64')
    },
    {
      pdfExtractor: async () => {
        throw new Error('PasswordException: No password given for encrypted PDF');
      }
    }
  );
  assert.equal(encrypted.errorCode, 'ENCRYPTED_PDF');
  assert.equal(encrypted.status, 422);
  assert.match(encrypted.error, /password-protected|encrypted/i);

  // 3. Empty / scanned PDF when OCR is unavailable
  const empty = await parseAttachment(
    {
      name: 'scanned.pdf',
      mimeType: 'application/pdf',
      data: FAKE_PDF_HEADER.toString('base64')
    },
    {
      pdfExtractor: async () => [{ page: 1, text: '' }],
      ocrSvc: {
        checkAvailability: async () => ({ enabled: false, available: false })
      }
    }
  );
  assert.equal(empty.errorCode, 'EMPTY_PDF');
  assert.equal(empty.status, 422);

  // 4. Oversized PDF (>10 MB)
  const oversizedBuf = Buffer.concat([FAKE_PDF_HEADER, Buffer.alloc(DOCUMENT_UPLOAD_LIMITS.maxBytes + 64, 0x20)]);
  const tooLarge = await parseAttachment({
    name: 'huge.pdf',
    mimeType: 'application/pdf',
    data: oversizedBuf
  });
  assert.equal(tooLarge.errorCode, 'FILE_TOO_LARGE');
  assert.equal(tooLarge.status, 413);
});

test('PDF Bug Fix — scanned PDF invokes Phase 5 OCR service when available and returns recovered text', async () => {
  const rescued = await parseAttachment(
    {
      name: 'scanned-notes.pdf',
      mimeType: 'application/pdf',
      data: FAKE_PDF_HEADER.toString('base64')
    },
    {
      pdfExtractor: async () => [{ page: 1, text: '' }],
      ocrSvc: {
        checkAvailability: async () => ({ enabled: true, available: true }),
        runPdfOcrForPages: async () => ({
          attempted: true,
          completed: true,
          ocrPageCount: 1,
          pageTextMap: new Map([[1, 'OCR extracted lecture notes: Lexical analysis and syntax trees.']])
        }),
        mergeExtractedAndOcrPages: (_orig, map) => [{ page: 1, text: map.get(1), extractionMethod: 'ocr' }]
      }
    }
  );

  assert.equal(rescued.error, undefined);
  assert.match(rescued.text, /Lexical analysis and syntax trees/);
});

test('PDF Bug Fix — attachment-bearing chat route accepts >1.5 MB JSON payload (does not fail with 1mb global limit 413)', async () => {
  // Mirrors exact server.js + chat.js middleware split
  const app = express();
  const standardJsonParser = express.json({ limit: config.jsonBodyLimit }); // 1mb
  const uploadBodyParser = express.json({ limit: config.uploadLimit }); // 20mb
  const ATTACHMENT_UPLOAD_ROUTE_RE = /^\/api\/chat\/(?:generate(?:\/stream)?|conversations\/[^/]+\/messages)\/?$/i;

  app.use((req, res, next) => {
    if (req.method === 'POST' && ATTACHMENT_UPLOAD_ROUTE_RE.test(req.path)) {
      return next();
    }
    return standardJsonParser(req, res, next);
  });

  app.post('/api/chat/generate/stream', uploadBodyParser, (req, res) => {
    res.status(200).json({
      receivedBytes: req.body?.attachments?.[0]?.data?.length || 0,
      name: req.body?.attachments?.[0]?.name
    });
  });

  // Non-attachment route still enforces 1mb limit
  app.post('/api/other', (req, res) => {
    res.status(200).json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1.5 MB base64 string (simulating a ~1.1 MB PDF like SP NOTES.pdf)
    const largeBase64 = 'A'.repeat(1_500_000);
    const okRes = await fetch(`${baseUrl}/api/chat/generate/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Summarize the key points and details from this document.',
        attachments: [{ name: 'SP NOTES.pdf', mimeType: 'application/pdf', data: largeBase64 }]
      })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.receivedBytes, 1_500_000);
    assert.equal(okJson.name, 'SP NOTES.pdf');

    // Non-attachment endpoint still rejects >1mb with 413
    const blockedRes = await fetch(`${baseUrl}/api/other`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: largeBase64 })
    });
    assert.equal(blockedRes.status, 413);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
