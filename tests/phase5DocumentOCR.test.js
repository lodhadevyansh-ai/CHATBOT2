import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  identifyPagesNeedingOcr,
  mergeExtractedAndOcrPages,
  createOcrService
} from '../server/services/ocrService.js';
import { processDocumentById } from '../server/services/documentIngestionService.js';
import { buildCitationRegistry } from '../server/rag/citations.js';

const FAKE_PDF_BUFFER = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

function createMockProc({ stdout = '', stderr = '', exitCode = 0, onRun = null, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit('close', 137));
    return true;
  };

  if (!hang) {
    setImmediate(async () => {
      try {
        if (onRun) await onRun();
        if (stdout) child.stdout.write(stdout);
        if (stderr) child.stderr.write(stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', exitCode);
      } catch (err) {
        child.emit('error', err);
      }
    });
  }

  return child;
}

function createMockOcrSpawn({ pageTexts = { 1: 'Scanned page one financial report total revenue $42M.' }, hangTesseract = false } = {}) {
  return (bin, args) => {
    if (args.includes('--version') || args.includes('-v')) {
      return createMockProc({ stdout: 'tesseract 5.3.0\n', stderr: 'pdftoppm version 24.02.0\n', exitCode: 0 });
    }
    if (bin.includes('pdftoppm')) {
      const fIdx = args.indexOf('-f');
      const pageNum = Number(args[fIdx + 1]);
      const outPrefix = args[args.length - 1];
      return createMockProc({
        exitCode: 0,
        onRun: async () => {
          await fs.writeFile(`${outPrefix}-${pageNum}.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        }
      });
    }
    if (bin.includes('tesseract')) {
      if (hangTesseract) return createMockProc({ hang: true });
      const imgPath = args[0];
      const match = /page-(\d+)/.exec(path.basename(imgPath));
      const pageNum = match ? Number(match[1]) : 1;
      const text = pageTexts[pageNum] || '';
      return createMockProc({ stdout: text, exitCode: 0 });
    }
    return createMockProc({ exitCode: 0 });
  };
}

test('Phase 5 Optional B — identifyPagesNeedingOcr and mergeExtractedAndOcrPages handle normal, scanned, and mixed PDFs', () => {
  const normalPages = [
    { page: 1, text: 'This is a normal text PDF page with plenty of readable content for RAG indexing.' },
    { page: 2, text: 'Page two also contains substantial selectable text extracted directly by pdf-parse.' }
  ];
  assert.deepEqual(identifyPagesNeedingOcr(normalPages), []);

  const mixedPages = [
    { page: 1, text: 'Selectable introduction paragraph on page one with complete sentences.' },
    { page: 2, text: '   ' },
    { page: 3, text: 'Short' }
  ];
  assert.deepEqual(identifyPagesNeedingOcr(mixedPages), [2, 3]);

  const ocrPageMap = new Map([
    [3, 'OCR recovered appendix notes on page three.'],
    [2, 'OCR recovered scanned diagram table on page two.']
  ]);
  const merged = mergeExtractedAndOcrPages(mixedPages, ocrPageMap);
  assert.deepEqual(
    merged.map((p) => p.page),
    [1, 2, 3]
  );
  assert.match(merged[0].text, /Selectable introduction/);
  assert.equal(merged[0].extractionMethod, 'text');
  assert.match(merged[1].text, /OCR recovered scanned diagram/);
  assert.equal(merged[1].extractionMethod, 'ocr');
  assert.match(merged[2].text, /OCR recovered appendix/);
  assert.equal(merged[2].extractionMethod, 'ocr');
});

test('Phase 5 Optional B — ocrService validates PDF magic bytes, size limit, page cap, and daily quota', async () => {
  const ocrSvc = createOcrService({
    env: {
      OCR_ENABLED: 'true',
      OCR_MAX_PAGES: '2',
      OCR_MAX_PDF_BYTES: String(256 * 1024),
      OCR_DAILY_QUOTA: '1'
    },
    spawnImpl: createMockOcrSpawn({
      pageTexts: {
        1: 'Page one OCR text.',
        2: 'Page two OCR text.'
      }
    })
  });

  // Malformed PDF rejected
  await assert.rejects(
    () => ocrSvc.runPdfOcrForPages({ userId: 'u1', pdfBuffer: Buffer.from('NOT_A_PDF'), pagesToOcr: [1] }),
    (err) => err.code === 'INVALID_PDF'
  );

  // Oversized PDF rejected
  const bigFakePdf = Buffer.concat([FAKE_PDF_BUFFER, Buffer.alloc(300 * 1024, 0x20)]);
  await assert.rejects(
    () => ocrSvc.runPdfOcrForPages({ userId: 'u1', pdfBuffer: bigFakePdf, pagesToOcr: [1] }),
    (err) => err.code === 'OCR_FILE_TOO_LARGE'
  );

  // Page cap enforced (>2 pages rejected)
  await assert.rejects(
    () => ocrSvc.runPdfOcrForPages({ userId: 'u1', pdfBuffer: FAKE_PDF_BUFFER, pagesToOcr: [1, 2, 3] }),
    (err) => err.code === 'OCR_PAGE_LIMIT_EXCEEDED'
  );

  // Valid 2-page OCR succeeds
  const res = await ocrSvc.runPdfOcrForPages({
    userId: 'u1',
    pdfBuffer: FAKE_PDF_BUFFER,
    pagesToOcr: [1, 2]
  });
  assert.equal(res.completed, true);
  assert.equal(res.ocrPageCount, 2);
  assert.equal(res.engine, 'tesseract');
  assert.equal(res.pageTextMap.get(1), 'Page one OCR text.');
  assert.equal(res.pageTextMap.get(2), 'Page two OCR text.');

  // Second run for same user hits daily quota (limit 1)
  await assert.rejects(
    () => ocrSvc.runPdfOcrForPages({ userId: 'u1', pdfBuffer: FAKE_PDF_BUFFER, pagesToOcr: [1] }),
    (err) => err.code === 'OCR_QUOTA_EXCEEDED'
  );
});

test('Phase 5 Optional B — ocrService handles timeout and disabled/unavailable states cleanly', async () => {
  const disabledOcr = createOcrService({ env: { OCR_ENABLED: 'false' } });
  const status = await disabledOcr.checkAvailability({ force: true });
  assert.equal(status.enabled, false);
  assert.equal(status.available, false);

  await assert.rejects(
    () => disabledOcr.runPdfOcrForPages({ userId: 'u1', pdfBuffer: FAKE_PDF_BUFFER, pagesToOcr: [1] }),
    (err) => err.code === 'OCR_UNAVAILABLE'
  );

  const timeoutOcr = createOcrService({
    env: {
      OCR_ENABLED: 'true',
      OCR_TIMEOUT_MS: '5000'
    },
    spawnImpl: createMockOcrSpawn({ hangTesseract: true })
  });

  await assert.rejects(
    () => timeoutOcr.runPdfOcrForPages({ userId: 'u-t', pdfBuffer: FAKE_PDF_BUFFER, pagesToOcr: [1] }),
    (err) => err.code === 'OCR_TIMEOUT'
  );
});

test('Phase 5 Optional B — processDocumentById rescues scanned PDF, merges mixed PDFs in page order, and supports citations', async () => {
  const storedChunks = [];
  const docRecord = {
    _id: 'doc-mixed-1',
    userId: 'user-ocr-1',
    attachmentId: 'att-1',
    filename: 'scanned-contract.pdf',
    mimeType: 'application/pdf',
    size: FAKE_PDF_BUFFER.length,
    status: 'uploaded',
    pageCount: 2,
    chunkCount: 0,
    ocr: null,
    error: null
  };

  const mockDocumentRepo = {
    findByIdForUser: async () => docRecord,
    updateStatusForUser: async (_id, _uid, patch) => {
      Object.assign(docRecord, patch);
      return docRecord;
    }
  };
  const mockDocumentModel = {
    updateOne: async (_filter, update) => {
      if (update?.$set) Object.assign(docRecord, update.$set);
      return { modifiedCount: 1 };
    }
  };
  const mockChunkRepo = {
    replaceForDocument: async (_uid, _docId, chunks) => {
      storedChunks.length = 0;
      storedChunks.push(...chunks);
      return chunks;
    },
    deleteByDocumentForUser: async () => {
      storedChunks.length = 0;
    }
  };
  const mockAttachmentRepo = {
    readBytesForUser: async () => ({ buffer: FAKE_PDF_BUFFER })
  };
  const mockEmbeddingSvc = {
    embedText: async () => ({
      embedding: [0.1, 0.2, 0.3],
      provider: 'openai',
      model: 'text-embedding-3-small',
      dimensions: 3
    })
  };
  const mockOcrSvc = createOcrService({
    env: { OCR_ENABLED: 'true' },
    spawnImpl: createMockOcrSpawn({
      pageTexts: {
        2: 'Scanned signature clause: Warranty period is 36 months from delivery date.'
      }
    })
  });

  const result = await processDocumentById({
    documentId: 'doc-mixed-1',
    userId: 'user-ocr-1',
    documentRepo: mockDocumentRepo,
    documentModel: mockDocumentModel,
    chunkRepo: mockChunkRepo,
    attachmentRepo: mockAttachmentRepo,
    embedSvc: mockEmbeddingSvc,
    ocrSvc: mockOcrSvc,
    consumeEmbeddingQuotaFn: async () => ({ allowed: true }),
    pdfExtractor: async () => [
      { page: 1, text: 'Agreement overview: This contract governs hardware supply and support obligations.' },
      { page: 2, text: '' }
    ]
  });

  assert.equal(result.failed, false);
  assert.equal(result.document.status, 'completed');
  assert.equal(result.document.ocr.required, true);
  assert.equal(result.document.ocr.status, 'completed');
  assert.equal(result.document.ocr.pageCount, 1);
  assert.ok(storedChunks.length >= 2);
  assert.equal(storedChunks[0].page, 1);
  assert.equal(storedChunks[storedChunks.length - 1].page, 2);

  // Verify OCR-derived chunks produce valid page-numbered RAG citations
  const registry = buildCitationRegistry(
    storedChunks.map((c, idx) => ({
      chunkId: `chk-${idx}`,
      documentId: 'doc-mixed-1',
      filename: 'scanned-contract.pdf',
      page: c.page,
      text: c.text,
      score: 0.9 - idx * 0.05
    }))
  );
  assert.equal(registry.entries.length, storedChunks.length);
  assert.equal(registry.entries[registry.entries.length - 1].page, 2);
  assert.equal(registry.entries[registry.entries.length - 1].filename, 'scanned-contract.pdf');
});

test('Phase 5 Optional B — non-destructive reprocessing preserves existing chunks when OCR fails', async () => {
  let deleteCalled = false;
  const docRecord = {
    _id: 'doc-reprocess-1',
    userId: 'user-ocr-2',
    attachmentId: 'att-2',
    filename: 'scanned-only.pdf',
    mimeType: 'application/pdf',
    size: FAKE_PDF_BUFFER.length,
    status: 'completed',
    pageCount: 1,
    chunkCount: 3,
    ocr: null,
    error: null
  };

  const disabledOcr = createOcrService({ env: { OCR_ENABLED: 'false' } });

  const res = await processDocumentById({
    documentId: 'doc-reprocess-1',
    userId: 'user-ocr-2',
    preserveExistingOnFailure: true,
    documentRepo: {
      findByIdForUser: async () => docRecord,
      updateStatusForUser: async (_id, _uid, patch) => {
        Object.assign(docRecord, patch);
        return docRecord;
      }
    },
    documentModel: {
      updateOne: async (_filter, update) => {
        if (update?.$set) Object.assign(docRecord, update.$set);
        return { modifiedCount: 1 };
      }
    },
    chunkRepo: {
      replaceForDocument: async () => [],
      deleteByDocumentForUser: async () => {
        deleteCalled = true;
      }
    },
    attachmentRepo: {
      readBytesForUser: async () => ({ buffer: FAKE_PDF_BUFFER })
    },
    ocrSvc: disabledOcr,
    pdfExtractor: async () => [{ page: 1, text: '' }]
  });

  assert.equal(res.failed, true);
  assert.equal(res.preservedExistingChunks, true);
  assert.equal(res.failureCode, 'OCR_UNAVAILABLE');
  assert.equal(deleteCalled, false, 'Existing chunks must NOT be deleted when OCR reprocessing fails');
  assert.equal(docRecord.status, 'completed', 'Previous completed status preserved on non-destructive reprocess failure');
  assert.equal(docRecord.ocr.status, 'unavailable');
});
