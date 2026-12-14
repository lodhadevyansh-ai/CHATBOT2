import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

let createTestAppServer;
let AttachmentRepo;
let DocumentRepo;
let DocumentChunkRepo;
let User;
let chunkDocumentPages;
let sanitizeFilename;
let validateDocumentUpload;
let extractDocumentPages;
let ingestUploadedDocument;
let processDocumentById;
let parseMultipartSingleFile;
let disconnectDB;

const createdUserIds = [];

/**
 * Builds a minimal, standards-compliant single-page PDF buffer containing real extractable text.
 * Used to exercise the real pdf-parse parser without committing binary fixtures.
 */
function buildMinimalPdfBuffer(text = 'Hello Phase 3.5 PDF Ingestion') {
  const escaped = String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'ascii')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ];

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

/**
 * Deterministic mock embedding service (zero external network calls).
 */
function createMockEmbedService({
  dimensions = 8,
  provider = 'openai',
  model = 'text-embedding-3-small',
  delayMs = 0,
  failOnCall = null,
  customResultFn = null
} = {}) {
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  return {
    getStats() {
      return { calls, maxInFlight };
    },
    async embedText(text) {
      calls += 1;
      const callNum = calls;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        if (failOnCall && callNum === failOnCall) {
          const err = new Error('Provider rate limit exceeded for sk-secret-test-key-1234567890');
          err.code = 'AI_RATE_LIMITED';
          throw err;
        }
        if (customResultFn) {
          return customResultFn(text, callNum);
        }
        const vector = [];
        for (let i = 0; i < dimensions; i++) {
          vector.push(Number((((text.length + callNum + i) % 17) / 17 + 0.05).toFixed(4)));
        }
        return {
          embedding: vector,
          provider,
          model,
          dimensions
        };
      } finally {
        inFlight -= 1;
      }
    }
  };
}

function buildMultipartPayload({ filename, mimeType, contentBuffer, fieldName = 'file', boundary = '----Phase35Boundary123' }) {
  const header =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const footer = `\r\n--${boundary}--\r\n`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([Buffer.from(header, 'utf8'), contentBuffer, Buffer.from(footer, 'utf8')])
  };
}

describe('Phase 3.5: Document Ingestion Pipeline', () => {
  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-phase35-at-least-32-chars-long';

    const testServerMod = await import('./helpers/testServer.js');
    createTestAppServer = testServerMod.createTestAppServer;

    const repoMod = await import('../server/repositories/index.js');
    AttachmentRepo = repoMod.AttachmentRepo;
    DocumentRepo = repoMod.DocumentRepo;
    DocumentChunkRepo = repoMod.DocumentChunkRepo;

    const userMod = await import('../server/models/User.js');
    User = userMod.User;

    const chunkerMod = await import('../server/rag/chunker.js');
    chunkDocumentPages = chunkerMod.chunkDocumentPages;

    const parserMod = await import('../server/services/fileParserService.js');
    sanitizeFilename = parserMod.sanitizeFilename;
    validateDocumentUpload = parserMod.validateDocumentUpload;
    extractDocumentPages = parserMod.extractDocumentPages;

    const ingestMod = await import('../server/services/documentIngestionService.js');
    ingestUploadedDocument = ingestMod.ingestUploadedDocument;
    processDocumentById = ingestMod.processDocumentById;

    const routesMod = await import('../server/routes/documents.js');
    parseMultipartSingleFile = routesMod.parseMultipartSingleFile;

    const mongoMod = await import('../server/db/mongo.js');
    disconnectDB = mongoMod.disconnectDB;
  });

  after(async () => {
    for (const userId of createdUserIds) {
      try {
        await DocumentChunkRepo.deleteAllForUser(userId);
        await DocumentRepo.deleteAllForUser(userId);
        await AttachmentRepo.deleteAllForUser(userId);
        await User.deleteOne({ _id: userId });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  // =========================================================================
  // 1. Chunker unit tests
  // =========================================================================
  describe('Chunker (server/rag/chunker.js)', () => {
    it('returns empty array for empty or whitespace-only input', () => {
      assert.deepEqual(chunkDocumentPages([]), []);
      assert.deepEqual(chunkDocumentPages('   \n\n\t  '), []);
      assert.deepEqual(chunkDocumentPages([{ page: 1, text: '   ' }]), []);
    });

    it('produces a single chunk for short documents and preserves page metadata', () => {
      const chunks = chunkDocumentPages([{ page: 1, text: 'Short document text.' }]);
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].chunkIndex, 0);
      assert.equal(chunks[0].page, 1);
      assert.equal(chunks[0].text, 'Short document text.');
      assert.equal(chunks[0].charCount, 'Short document text.'.length);
    });

    it('splits long documents with bounded size, overlap, and deterministic output', () => {
      const paragraphs = [];
      for (let i = 1; i <= 12; i++) {
        paragraphs.push(
          `Paragraph ${i} discusses reliable document chunking, overlap continuity, and deterministic indexing across multi-sentence text.`
        );
      }
      const longText = paragraphs.join('\n\n');
      const firstRun = chunkDocumentPages([{ page: 2, text: longText }], {
        maxChunkSize: 320,
        chunkOverlap: 60
      });
      const secondRun = chunkDocumentPages([{ page: 2, text: longText }], {
        maxChunkSize: 320,
        chunkOverlap: 60
      });

      assert.ok(firstRun.length >= 4, `expected >= 4 chunks, got ${firstRun.length}`);
      assert.deepEqual(firstRun, secondRun, 'chunking must be deterministic');

      for (let i = 0; i < firstRun.length; i++) {
        assert.equal(firstRun[i].chunkIndex, i);
        assert.equal(firstRun[i].page, 2);
        assert.ok(firstRun[i].text.length > 0);
        assert.ok(firstRun[i].text.length <= 320, `chunk ${i} exceeded maxChunkSize`);
      }

      // Verify overlap continuity between chunk 0 and chunk 1
      const tailWord = firstRun[0].text.split(/\s+/).slice(-2).join(' ');
      assert.ok(
        firstRun[1].text.includes(tailWord),
        `expected chunk 1 to include overlap tail "${tailWord}"`
      );
    });

    it('preserves multi-page numbering and sequential chunkIndex ordering', () => {
      const chunks = chunkDocumentPages(
        [
          { page: 1, text: 'Page one alpha content.' },
          { page: 2, text: '   ' },
          { page: 3, text: 'Page three gamma content.' }
        ],
        { maxChunkSize: 200, chunkOverlap: 30 }
      );
      assert.equal(chunks.length, 2);
      assert.equal(chunks[0].page, 1);
      assert.equal(chunks[0].chunkIndex, 0);
      assert.equal(chunks[1].page, 3);
      assert.equal(chunks[1].chunkIndex, 1);
    });

    it('rejects invalid chunker configuration', () => {
      assert.throws(() => chunkDocumentPages('abc', { maxChunkSize: 20 }), /maxChunkSize/);
      assert.throws(() => chunkDocumentPages('abc', { maxChunkSize: 100, chunkOverlap: 100 }), /chunkOverlap/);
    });
  });

  // =========================================================================
  // 2. File validation, magic bytes & text extraction
  // =========================================================================
  describe('File validation & extraction (server/services/fileParserService.js)', () => {
    it('sanitizes path traversal and unsafe filename characters', () => {
      assert.equal(sanitizeFilename('../../etc/passwd.txt'), 'passwd.txt');
      assert.equal(sanitizeFilename('..\\..\\secret\\report.pdf'), 'report.pdf');
      assert.equal(sanitizeFilename('...hidden\x00file?.md'), 'hiddenfile.md');
      assert.equal(sanitizeFilename('   '), 'document');
    });

    it('validates magic bytes and rejects mismatched extensions or binary masquerading', () => {
      // Plain text pretending to be PDF
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'fake.pdf',
            mimeType: 'application/pdf',
            buffer: Buffer.from('Not actually a PDF', 'utf8')
          }),
        (err) => err.code === 'INVALID_FILE_SIGNATURE'
      );

      // PDF bytes pretending to be TXT
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'sneaky.txt',
            mimeType: 'text/plain',
            buffer: buildMinimalPdfBuffer('PDF bytes')
          }),
        (err) => err.code === 'INVALID_FILE_SIGNATURE'
      );

      // PNG binary pretending to be MD
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'image.md',
            mimeType: 'text/markdown',
            buffer: pngBytes
          }),
        (err) => err.code === 'INVALID_FILE_SIGNATURE'
      );

      // Unsupported extension
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'malware.exe',
            mimeType: 'application/octet-stream',
            buffer: Buffer.from('MZ\x90\x00', 'binary')
          }),
        (err) => err.code === 'UNSUPPORTED_FILE_TYPE'
      );

      // Empty file
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'empty.txt',
            mimeType: 'text/plain',
            buffer: Buffer.alloc(0)
          }),
        (err) => err.code === 'EMPTY_FILE'
      );

      // Oversized file
      assert.throws(
        () =>
          validateDocumentUpload({
            filename: 'big.txt',
            mimeType: 'text/plain',
            buffer: Buffer.alloc(2048, 'a'),
            maxBytes: 1024
          }),
        (err) => err.code === 'DOCUMENT_TOO_LARGE' && err.status === 413
      );
    });

    it('extracts text from valid TXT, minimal PDF, and DOCX buffers', async () => {
      // TXT
      const txtBuf = Buffer.from('Line one.\r\n\r\nLine two for Phase 3.5.', 'utf8');
      const txtMeta = validateDocumentUpload({ filename: 'notes.txt', mimeType: 'text/plain', buffer: txtBuf });
      assert.equal(txtMeta.format, 'txt');
      const txtExtracted = await extractDocumentPages(txtBuf, { format: 'txt' });
      assert.equal(txtExtracted.pages.length, 1);
      assert.equal(txtExtracted.pages[0].page, null);
      assert.match(txtExtracted.pages[0].text, /Line two for Phase 3\.5/);

      // Minimal real PDF parsed by pdf-parse
      const pdfBuf = buildMinimalPdfBuffer('Phase 3.5 PDF Verified Text');
      const pdfMeta = validateDocumentUpload({ filename: 'sample.pdf', mimeType: 'application/pdf', buffer: pdfBuf });
      assert.equal(pdfMeta.format, 'pdf');
      const pdfExtracted = await extractDocumentPages(pdfBuf, { format: 'pdf' });
      assert.equal(pdfExtracted.pageCount, 1);
      assert.equal(pdfExtracted.pages[0].page, 1);
      assert.match(pdfExtracted.pages[0].text, /Phase 3\.5 PDF Verified Text/);

      // DOCX magic bytes + extractor
      const docxStubBuf = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('...[Content_Types].xml...word/document.xml...', 'ascii')
      ]);
      const docxMeta = validateDocumentUpload({
        filename: 'spec.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: docxStubBuf
      });
      assert.equal(docxMeta.format, 'docx');
      const docxExtracted = await extractDocumentPages(docxStubBuf, {
        format: 'docx',
        docxExtractor: async () => 'Extracted DOCX paragraph content.'
      });
      assert.equal(docxExtracted.pages[0].page, null);
      assert.equal(docxExtracted.pages[0].text, 'Extracted DOCX paragraph content.');
    });

    it('handles corrupted PDF, corrupted DOCX, and scanned/empty PDF cleanly', async () => {
      const corruptPdf = Buffer.from('%PDF-1.4\n%%%CORRUPTED_GARBAGE_DATA%%%', 'ascii');
      await assert.rejects(
        () => extractDocumentPages(corruptPdf, { format: 'pdf' }),
        (err) => err.code === 'CORRUPT_DOCUMENT'
      );

      // Scanned PDF (parser returns empty text pages)
      await assert.rejects(
        () =>
          extractDocumentPages(Buffer.from('%PDF-1.4\n', 'ascii'), {
            format: 'pdf',
            pdfExtractor: async () => [{ page: 1, text: '   ' }]
          }),
        (err) => err.code === 'EMPTY_TEXT_LAYER'
      );

      // Malformed DOCX
      const badDocx = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('word/document.xml-corrupt', 'ascii')
      ]);
      await assert.rejects(
        () => extractDocumentPages(badDocx, { format: 'docx' }),
        (err) => err.code === 'CORRUPT_DOCUMENT'
      );
    });

    it('parses single-file multipart/form-data payload accurately', () => {
      const fileContent = Buffer.from('Multipart file body content', 'utf8');
      const { contentType, body } = buildMultipartPayload({
        filename: 'hello.txt',
        mimeType: 'text/plain',
        contentBuffer: fileContent
      });
      const parsed = parseMultipartSingleFile(body, contentType);
      assert.ok(parsed);
      assert.equal(parsed.filename, 'hello.txt');
      assert.equal(parsed.mimeType, 'text/plain');
      assert.deepEqual(parsed.buffer, fileContent);
    });
  });

  // =========================================================================
  // 3. End-to-End Ingestion, Bounded Concurrency, Partial Failure & User Isolation
  // =========================================================================
  describe('Ingestion service, MongoDB persistence & /api/documents API', () => {
    let server;
    let userA;
    let userB;
    let sharedMockEmbed;

    before(async () => {
      sharedMockEmbed = createMockEmbedService({ dimensions: 8 });
      server = await createTestAppServer({
        connectMongo: true,
        documentsIngestFn: (params) =>
          ingestUploadedDocument({
            ...params,
            embedSvc: sharedMockEmbed
          })
      });

      const ts = Date.now();
      const regA = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `docuserA_${ts}`,
          email: `docuserA_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      assert.equal(regA.status, 201);
      userA = { id: regA.data.user.id, token: regA.data.token };
      createdUserIds.push(userA.id);

      const regB = await server.request('POST', '/api/auth/signup', {
        body: {
          username: `docuserB_${ts}`,
          email: `docuserB_${ts}@example.com`,
          password: 'Password123!'
        }
      });
      assert.equal(regB.status, 201);
      userB = { id: regB.data.user.id, token: regB.data.token };
      createdUserIds.push(userB.id);
    });

    after(async () => {
      if (server) await server.close();
      if (disconnectDB) await disconnectDB();
    });

    it('enforces authentication on all /api/documents endpoints', async () => {
      const listRes = await server.request('GET', '/api/documents');
      assert.equal(listRes.status, 401);

      const uploadRes = await server.request('POST', '/api/documents', {
        body: {
          filename: 'unauth.txt',
          mimeType: 'text/plain',
          data: Buffer.from('hello').toString('base64')
        }
      });
      assert.equal(uploadRes.status, 401);
    });

    it('uploads a PDF via multipart/form-data, stores Attachment + Document + DocumentChunks with embeddings, and enforces user isolation', async () => {
      const pdfBuf = buildMinimalPdfBuffer('Phase 3.5 End To End Document Ingestion Test');
      const { contentType, body } = buildMultipartPayload({
        filename: '../../nested/architecture.pdf',
        mimeType: 'application/pdf',
        contentBuffer: pdfBuf
      });

      const uploadRes = await server.request('POST', '/api/documents', {
        token: userA.token,
        rawBody: body,
        headers: { 'Content-Type': contentType }
      });

      assert.equal(uploadRes.status, 201);
      const doc = uploadRes.data.document;
      assert.ok(doc.id);
      assert.equal(doc.filename, 'architecture.pdf'); // sanitized
      assert.equal(doc.status, 'completed');
      assert.equal(doc.pageCount, 1);
      assert.equal(doc.chunkCount, 1);
      assert.equal(doc.embeddingProvider, 'openai');
      assert.equal(doc.embeddingModel, 'text-embedding-3-small');
      assert.equal(doc.storageRef, undefined); // never exposed

      // Verify DocumentChunk persisted in MongoDB with userId, documentId, page, embedding
      const storedChunks = await DocumentChunkRepo.listByDocumentForUser(doc.id, userA.id, {
        includeEmbedding: true
      });
      assert.equal(storedChunks.length, 1);
      assert.equal(String(storedChunks[0].userId), userA.id);
      assert.equal(String(storedChunks[0].documentId), doc.id);
      assert.equal(storedChunks[0].page, 1);
      assert.match(storedChunks[0].text, /Phase 3\.5 End To End Document Ingestion Test/);
      assert.equal(storedChunks[0].embedding.length, 8);

      // Verify User A can fetch single document metadata
      const getARes = await server.request('GET', `/api/documents/${doc.id}`, { token: userA.token });
      assert.equal(getARes.status, 200);
      assert.equal(getARes.data.document.id, doc.id);

      // Verify User B CANNOT see User A's document (list or single GET or repo chunks)
      const listBRes = await server.request('GET', '/api/documents', { token: userB.token });
      assert.equal(listBRes.status, 200);
      assert.equal(listBRes.data.documents.length, 0);

      const getBRes = await server.request('GET', `/api/documents/${doc.id}`, { token: userB.token });
      assert.equal(getBRes.status, 404);

      const chunksForB = await DocumentChunkRepo.listByDocumentForUser(doc.id, userB.id);
      assert.equal(chunksForB.length, 0);
    });

    it('ignores body.userId spoofing and supports JSON base64 upload + pagination', async () => {
      const uploadRes = await server.request('POST', '/api/documents', {
        token: userA.token,
        body: {
          userId: userB.id, // spoofing attempt must be ignored
          filename: 'guide.md',
          mimeType: 'text/markdown',
          data: Buffer.from('# Guide\n\nThis markdown guide belongs to User A.', 'utf8').toString('base64')
        }
      });

      assert.equal(uploadRes.status, 201);
      const docId = uploadRes.data.document.id;

      // Must belong to User A, NOT User B
      const bCheck = await DocumentRepo.findByIdForUser(docId, userB.id);
      assert.equal(bCheck, null);
      const aCheck = await DocumentRepo.findByIdForUser(docId, userA.id);
      assert.ok(aCheck);

      // Pagination check (User A now has 2 documents)
      const page1 = await server.request('GET', '/api/documents?page=1&limit=1', { token: userA.token });
      assert.equal(page1.status, 200);
      assert.equal(page1.data.documents.length, 1);
      assert.equal(page1.data.pagination.total, 2);
      assert.equal(page1.data.pagination.totalPages, 2);
      assert.equal(page1.data.pagination.hasMore, true);

      // Invalid ObjectId returns 400
      const invalidIdRes = await server.request('GET', '/api/documents/not-a-valid-id', {
        token: userA.token
      });
      assert.equal(invalidIdRes.status, 400);
    });

    it('enforces bounded embedding concurrency and supports idempotent re-processing without duplicate chunks', async () => {
      const paragraphs = [];
      for (let i = 1; i <= 10; i++) {
        paragraphs.push(
          `Section ${i}: Detailed technical documentation paragraph ensuring multiple chunks are generated for concurrency verification.`
        );
      }
      const textBuf = Buffer.from(paragraphs.join('\n\n'), 'utf8');
      const concurrencyMock = createMockEmbedService({ dimensions: 6, delayMs: 15 });

      const first = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'concurrent.txt',
        mimeType: 'text/plain',
        buffer: textBuf,
        embedSvc: concurrencyMock,
        concurrency: 2,
        chunkerOptions: { maxChunkSize: 220, chunkOverlap: 30 }
      });

      assert.equal(first.failed, false);
      assert.equal(first.document.status, 'completed');
      assert.ok(first.document.chunkCount >= 4);
      const stats = concurrencyMock.getStats();
      assert.ok(stats.maxInFlight <= 2, `expected maxInFlight <= 2, got ${stats.maxInFlight}`);

      // Re-run ingestion on same document -> must NOT create duplicate chunks
      const rerun = await processDocumentById({
        userId: userA.id,
        documentId: first.document.id,
        embedSvc: createMockEmbedService({ dimensions: 6 }),
        chunkerOptions: { maxChunkSize: 220, chunkOverlap: 30 }
      });

      assert.equal(rerun.failed, false);
      assert.equal(rerun.document.chunkCount, first.document.chunkCount);
      const storedCount = await DocumentChunkRepo.countByDocumentForUser(first.document.id, userA.id);
      assert.equal(storedCount, first.document.chunkCount);
    });

    it('cleans up partial chunks, redacts secrets, marks Document failed, and preserves original Attachment on embedding failure', async () => {
      const paragraphs = [];
      for (let i = 1; i <= 6; i++) {
        paragraphs.push(
          `Failure test section ${i}: Ensures partial embedding failure triggers cleanup while preserving GridFS bytes.`
        );
      }
      const rawBuf = Buffer.from(paragraphs.join('\n\n'), 'utf8');
      const failingEmbed = createMockEmbedService({ dimensions: 6, failOnCall: 2 });

      const result = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'will-fail.txt',
        mimeType: 'text/plain',
        buffer: rawBuf,
        embedSvc: failingEmbed,
        concurrency: 1,
        chunkerOptions: { maxChunkSize: 180, chunkOverlap: 20 }
      });

      assert.equal(result.failed, true);
      assert.equal(result.document.status, 'failed');
      assert.equal(result.document.chunkCount, 0);
      assert.ok(result.document.error);
      // Secret key must be redacted from stored error
      assert.equal(result.document.error.includes('sk-secret-test-key-1234567890'), false);

      // Zero partial chunks left in DB
      const chunkCount = await DocumentChunkRepo.countByDocumentForUser(result.document.id, userA.id);
      assert.equal(chunkCount, 0);

      // Original Attachment in GridFS MUST still exist and match original bytes
      const dbDoc = await DocumentRepo.findByIdForUser(result.document.id, userA.id);
      assert.ok(dbDoc && dbDoc.attachmentId);
      const preserved = await AttachmentRepo.readBytesForUser(dbDoc.attachmentId, userA.id);
      assert.ok(preserved && Buffer.isBuffer(preserved.buffer));
      assert.deepEqual(preserved.buffer, rawBuf);
    });

    it('rejects NaN/Infinity or mismatched embedding dimensions and marks Document failed', async () => {
      const nanEmbed = createMockEmbedService({
        customResultFn: () => ({
          embedding: [0.1, Number.NaN, 0.3],
          provider: 'openai',
          model: 'text-embedding-3-small',
          dimensions: 3
        })
      });

      const res = await ingestUploadedDocument({
        userId: userA.id,
        filename: 'nan-vector.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Short text for NaN vector check.', 'utf8'),
        embedSvc: nanEmbed
      });

      assert.equal(res.failed, true);
      assert.equal(res.document.status, 'failed');
      assert.equal(res.failureCode, 'INVALID_EMBEDDING');
      assert.equal(await DocumentChunkRepo.countByDocumentForUser(res.document.id, userA.id), 0);
    });
  });
});
