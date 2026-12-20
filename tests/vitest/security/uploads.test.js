import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Attachment from '../../../server/models/Attachment.js';
import Document from '../../../server/models/Document.js';
import { ingestUploadedDocument } from '../../../server/services/documentIngestionService.js';
import { DOCUMENT_UPLOAD_LIMITS } from '../../../server/services/fileParserService.js';
import {
  buildMultipartFile,
  createSecurityTestContext,
  createTestIdentities
} from './securityHelpers.js';

const deterministicEmbedService = {
  isConfigured: () => true,
  embedText: async () => ({
    embedding: [0.1, 0.2, 0.3, 0.4],
    provider: 'test',
    model: 'test-embed-v1'
  })
};

describe('Security Regression — File Upload Hardening & Limits', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await createSecurityTestContext({
      documentsIngestFn: (params) =>
        ingestUploadedDocument({
          ...params,
          embedSvc: deterministicEmbedService
        })
    });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.teardown();
  });

  it('rejects unauthenticated document uploads with 401 and stores zero records', async () => {
    const mp = buildMultipartFile({
      filename: 'notes.txt',
      mimeType: 'text/plain',
      content: 'Unauthenticated upload attempt'
    });

    const res = await ctx.agent
      .post('/api/documents')
      .set('Content-Type', mp.contentType)
      .send(mp.body);

    expect(res.status).toBe(401);
    expect(await Document.countDocuments({})).toBe(0);
    expect(await Attachment.countDocuments({})).toBe(0);
  });

  it('accepts valid supported text/markdown files and sanitizes path-traversal filenames', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const mp = buildMultipartFile({
      filename: '../../etc/passwd/../../../secret-notes.txt',
      mimeType: 'text/plain',
      content: 'Legitimate text content for security regression test.'
    });

    const res = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', mp.contentType)
      .send(mp.body);

    expect(res.status).toBe(201);
    expect(res.body.document).toBeTruthy();
    expect(res.body.document.filename).toBe('secret-notes.txt');
    expect(res.body.document.filename).not.toContain('..');
    expect(res.body.document.filename).not.toContain('/');
    expect(res.body.document.filename).not.toContain('\\');
    expect(res.body.document.status).toBe('completed');
  });

  it('rejects missing files, empty files, unsupported extensions, executables, and spoofed signatures with zero orphaned DB records', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    // 1. Missing file payload
    const missingRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .send({});
    expect(missingRes.status).toBe(400);
    expect(missingRes.body.code).toBe('MISSING_FILE');

    // 2. Empty file (0 bytes)
    const emptyMp = buildMultipartFile({
      filename: 'empty.txt',
      mimeType: 'text/plain',
      content: Buffer.alloc(0)
    });
    const emptyRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', emptyMp.contentType)
      .send(emptyMp.body);
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.code).toBe('EMPTY_FILE');

    // 3. Unsupported / dangerous executable & HTML extensions
    const dangerousFiles = [
      { filename: 'payload.exe', mimeType: 'application/x-msdownload', content: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) },
      { filename: 'shell.sh', mimeType: 'application/x-sh', content: '#!/bin/sh\necho pwned' },
      { filename: 'xss.html', mimeType: 'text/html', content: '<script>alert(1)</script>' },
      { filename: 'script.js', mimeType: 'application/javascript', content: 'console.log(1)' }
    ];

    for (const df of dangerousFiles) {
      const mp = buildMultipartFile(df);
      const res = await ctx.agent
        .post('/api/documents')
        .set('Authorization', `Bearer ${userA.token}`)
        .set('Content-Type', mp.contentType)
        .send(mp.body);
      expect(res.status, `${df.filename} must be rejected`).toBe(400);
      expect(res.body.code).toBe('UNSUPPORTED_FILE_TYPE');
      expect(JSON.stringify(res.body)).not.toMatch(/at\s+\w+|node_modules|C:\\/i);
    }

    // 4. Extension spoofing: PE executable bytes disguised as .pdf or .txt
    const exeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const spoofedPdf = buildMultipartFile({
      filename: 'invoice.pdf',
      mimeType: 'application/pdf',
      content: exeBytes
    });
    const spoofPdfRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', spoofedPdf.contentType)
      .send(spoofedPdf.body);
    expect(spoofPdfRes.status).toBe(400);
    expect(spoofPdfRes.body.code).toBe('INVALID_FILE_SIGNATURE');

    const spoofedTxt = buildMultipartFile({
      filename: 'readme.txt',
      mimeType: 'text/plain',
      content: exeBytes
    });
    const spoofTxtRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', spoofedTxt.contentType)
      .send(spoofedTxt.body);
    expect(spoofTxtRes.status).toBe(400);
    expect(spoofTxtRes.body.code).toBe('INVALID_FILE_SIGNATURE');

    // 5. Corrupted PDF (plain non-PDF text pretending to be PDF)
    const fakePdf = buildMultipartFile({
      filename: 'corrupt.pdf',
      mimeType: 'application/pdf',
      content: 'This is not a real PDF file header'
    });
    const fakePdfRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', fakePdf.contentType)
      .send(fakePdf.body);
    expect(fakePdfRes.status).toBe(400);
    expect(fakePdfRes.body.code).toBe('INVALID_FILE_SIGNATURE');

    // Verify ZERO orphaned Document or Attachment records were left behind
    expect(await Document.countDocuments({})).toBe(0);
    expect(await Attachment.countDocuments({})).toBe(0);
  });

  it('rejects explicitly mismatched dangerous MIME types declared on supported extensions', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const mismatched = buildMultipartFile({
      filename: 'harmless.txt',
      mimeType: 'text/html',
      content: 'Plain text content but declared as text/html'
    });

    const res = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', mismatched.contentType)
      .send(mismatched.body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('MIME_TYPE_MISMATCH');
    expect(await Document.countDocuments({})).toBe(0);
    expect(await Attachment.countDocuments({})).toBe(0);
  });

  it('rejects oversized files exceeding the 10 MB upload limit with 413 and zero orphaned records', async () => {
    const { userA } = await createTestIdentities(ctx.agent);

    const oversizedBuffer = Buffer.alloc(DOCUMENT_UPLOAD_LIMITS.maxBytes + 1024, 'A');
    const mp = buildMultipartFile({
      filename: 'huge.txt',
      mimeType: 'text/plain',
      content: oversizedBuffer
    });

    const res = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', mp.contentType)
      .send(mp.body);

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('DOCUMENT_TOO_LARGE');
    expect(await Document.countDocuments({})).toBe(0);
    expect(await Attachment.countDocuments({})).toBe(0);
  });

  it('prevents cross-user access and deletion of uploaded documents', async () => {
    const { userA, userB } = await createTestIdentities(ctx.agent);

    const mp = buildMultipartFile({
      filename: 'userA-doc.md',
      mimeType: 'text/markdown',
      content: '# Private Notes\nOnly User A may read or delete this.'
    });

    const uploadRes = await ctx.agent
      .post('/api/documents')
      .set('Authorization', `Bearer ${userA.token}`)
      .set('Content-Type', mp.contentType)
      .send(mp.body);
    expect(uploadRes.status).toBe(201);
    const docId = uploadRes.body.document.id;

    // User B cannot read or delete User A's document
    const getByB = await ctx.agent
      .get(`/api/documents/${docId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(getByB.status).toBe(404);

    const delByB = await ctx.agent
      .delete(`/api/documents/${docId}`)
      .set('Authorization', `Bearer ${userB.token}`);
    expect(delByB.status).toBe(404);

    // Owner (User A) can delete cleanly
    const delByA = await ctx.agent
      .delete(`/api/documents/${docId}`)
      .set('Authorization', `Bearer ${userA.token}`);
    expect(delByA.status).toBe(200);
    expect(await Document.countDocuments({ _id: docId })).toBe(0);
  });
});
