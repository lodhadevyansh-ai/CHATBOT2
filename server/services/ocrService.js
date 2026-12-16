import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

/**
 * Phase 5 — Upgrade B: Local OCR Service for Scanned & Mixed PDFs
 *
 * Uses local `pdftoppm` (Poppler) + `tesseract` CLI via safe argument-array `spawn`
 * (never invokes a shell, never accepts client-supplied binaries/flags).
 * - Probes binary availability honestly on startup/request.
 * - Detects scanned pages in full or mixed PDFs without overwriting valid text pages.
 * - Enforces file-size, page-count, DPI, output-char, timeout, concurrency, and daily quota limits.
 * - Always removes temporary directories and rendered images in `finally`.
 * - Never sends uploaded documents to external third-party OCR services.
 */

export const OCR_LIMIT_DEFAULTS = Object.freeze({
  maxPdfBytes: 10 * 1024 * 1024, // 10 MB
  maxPages: 20,
  maxDpi: 200,
  maxTotalPixels: 80_000_000,
  maxOutputChars: 250_000,
  timeoutMs: 30_000,
  maxConcurrentJobs: 2,
  minTextCharsPerPage: 25,
  dailyQuotaPerUser: 20
});

const VALID_TESS_LANG_REGEX = /^[a-z]{3}(?:\+[a-z]{3})*$/;

export function loadOcrConfig(env = process.env) {
  const enabled = String(env.OCR_ENABLED || '').trim().toLowerCase() === 'true';
  const parseIntBounded = (raw, fb, min, max) => {
    const n = Number.parseInt(String(raw || ''), 10);
    return Number.isFinite(n) && n >= min && n <= max ? n : fb;
  };
  const rawLang = String(env.OCR_LANGUAGE || 'eng').trim().toLowerCase();
  const language = VALID_TESS_LANG_REGEX.test(rawLang) ? rawLang : 'eng';

  return Object.freeze({
    enabled,
    tesseractBin: String(env.OCR_TESSERACT_BIN || 'tesseract').trim() || 'tesseract',
    pdftoppmBin: String(env.OCR_PDFTOPPM_BIN || 'pdftoppm').trim() || 'pdftoppm',
    language,
    maxPdfBytes: parseIntBounded(env.OCR_MAX_PDF_BYTES, OCR_LIMIT_DEFAULTS.maxPdfBytes, 1024, 25 * 1024 * 1024),
    maxPages: parseIntBounded(env.OCR_MAX_PAGES, OCR_LIMIT_DEFAULTS.maxPages, 1, 50),
    maxDpi: parseIntBounded(env.OCR_DPI, OCR_LIMIT_DEFAULTS.maxDpi, 72, 300),
    maxOutputChars: parseIntBounded(env.OCR_MAX_OUTPUT_CHARS, OCR_LIMIT_DEFAULTS.maxOutputChars, 1000, 500_000),
    timeoutMs: parseIntBounded(env.OCR_TIMEOUT_MS, OCR_LIMIT_DEFAULTS.timeoutMs, 1000, 120_000),
    maxConcurrentJobs: parseIntBounded(env.OCR_MAX_CONCURRENT, OCR_LIMIT_DEFAULTS.maxConcurrentJobs, 1, 4),
    minTextCharsPerPage: parseIntBounded(
      env.OCR_MIN_TEXT_CHARS_PER_PAGE,
      OCR_LIMIT_DEFAULTS.minTextCharsPerPage,
      5,
      200
    ),
    dailyQuotaPerUser: parseIntBounded(env.OCR_DAILY_QUOTA, OCR_LIMIT_DEFAULTS.dailyQuotaPerUser, 1, 200)
  });
}

function hasPdfSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  return buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii').trimStart().startsWith('%PDF-');
}

/**
 * Identifies which extracted PDF pages have insufficient text and require OCR.
 * Preserves pages that already have valid extracted text (handles mixed PDFs cleanly).
 */
export function identifyPagesNeedingOcr(pages = [], { minTextCharsPerPage = OCR_LIMIT_DEFAULTS.minTextCharsPerPage } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) return [];
  return pages
    .filter((p) => {
      if (!p || typeof p.page !== 'number') return false;
      const meaningful = String(p.text || '').replace(/\s+/g, ' ').trim();
      return meaningful.length < minTextCharsPerPage;
    })
    .map((p) => p.page)
    .sort((a, b) => a - b);
}

/**
 * Merges normally extracted pages and OCR-extracted pages in exact ascending page order
 * without duplicating overlapping text, tagging each page's extractionMethod.
 */
export function mergeExtractedAndOcrPages(extractedPages = [], ocrPageMap = new Map()) {
  const byPage = new Map();

  for (const p of extractedPages) {
    if (!p || typeof p.page !== 'number') continue;
    byPage.set(p.page, {
      page: p.page,
      text: String(p.text || '').trim(),
      extractionMethod: 'text'
    });
  }

  for (const [pageNum, ocrText] of ocrPageMap.entries()) {
    const cleanOcr = String(ocrText || '').trim();
    const existing = byPage.get(pageNum);
    if (cleanOcr && (!existing || existing.text.length < cleanOcr.length)) {
      byPage.set(pageNum, {
        page: pageNum,
        text: cleanOcr,
        extractionMethod: 'ocr'
      });
    }
  }

  return Array.from(byPage.values()).sort((a, b) => a.page - b.page);
}

function runBinary(spawnImpl, bin, args, { timeoutMs = 5000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('OCR operation cancelled.');
      err.code = 'OCR_ABORTED';
      reject(err);
      return;
    }

    let settled = false;
    const done = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(out);
    };

    let proc;
    try {
      proc = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (spawnErr) {
      const err = new Error(`Failed to invoke ${bin}.`);
      err.code = 'OCR_BINARY_UNAVAILABLE';
      err.cause = spawnErr;
      done(err);
      return;
    }

    const onAbort = () => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      const err = new Error('OCR operation cancelled.');
      err.code = 'OCR_ABORTED';
      done(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      const err = new Error(`OCR process timed out after ${timeoutMs}ms.`);
      err.code = 'OCR_TIMEOUT';
      done(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const stdoutChunks = [];
    const stderrChunks = [];
    proc.stdout?.on('data', (c) => stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    proc.stderr?.on('data', (c) => stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    proc.on('error', () => {
      const err = new Error(`Required OCR binary "${bin}" is not installed.`);
      err.code = 'OCR_BINARY_UNAVAILABLE';
      done(err);
    });
    proc.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        done(null, { stdout, stderr });
      } else {
        const err = new Error(`OCR binary exited with code ${code}.`);
        err.code = 'OCR_EXECUTION_FAILED';
        done(err);
      }
    });
  });
}

export function createOcrService({
  env = process.env,
  spawnImpl = spawn,
  nowFn = () => Date.now()
} = {}) {
  const cfg = loadOcrConfig(env);
  let activeJobs = 0;
  const dailyByUser = new Map();
  let cachedAvailability = null;

  function quotaKey(userId) {
    return `${userId}:${new Date(nowFn()).toISOString().split('T')[0]}`;
  }

  async function checkAvailability({ force = false } = {}) {
    if (!cfg.enabled) {
      return {
        enabled: false,
        available: false,
        engine: 'tesseract',
        engineVersion: null,
        missingBinaries: [],
        reason: 'OCR is disabled (set OCR_ENABLED=true with tesseract and pdftoppm installed).'
      };
    }

    if (!force && cachedAvailability && nowFn() - cachedAvailability.checkedAt < 60_000) {
      return cachedAvailability.result;
    }

    const missing = [];
    let engineVersion = null;

    try {
      const tess = await runBinary(spawnImpl, cfg.tesseractBin, ['--version'], { timeoutMs: 3000 });
      const firstLine = (tess.stdout || tess.stderr || '').split(/\r?\n/)[0]?.trim();
      engineVersion = firstLine ? firstLine.slice(0, 80) : 'tesseract';
    } catch {
      missing.push('tesseract');
    }

    try {
      await runBinary(spawnImpl, cfg.pdftoppmBin, ['-v'], { timeoutMs: 3000 });
    } catch {
      missing.push('pdftoppm');
    }

    const available = missing.length === 0;
    const result = {
      enabled: true,
      available,
      engine: 'tesseract',
      engineVersion,
      missingBinaries: missing,
      reason: available
        ? null
        : `Required local OCR binaries missing: ${missing.join(', ')}. Install Tesseract OCR and Poppler (pdftoppm).`
    };
    cachedAvailability = { checkedAt: nowFn(), result };
    return result;
  }

  async function runPdfOcrForPages({
    pdfBuffer,
    pagesToOcr = [],
    userId = null,
    signal = null
  } = {}) {
    if (!hasPdfSignature(pdfBuffer)) {
      const err = new Error('Invalid PDF file signature for OCR.');
      err.code = 'INVALID_PDF';
      throw err;
    }
    if (pdfBuffer.length > cfg.maxPdfBytes) {
      const err = new Error(`PDF exceeds OCR size limit of ${cfg.maxPdfBytes} bytes.`);
      err.code = 'OCR_FILE_TOO_LARGE';
      throw err;
    }

    const uniquePages = Array.from(
      new Set((Array.isArray(pagesToOcr) ? pagesToOcr : []).filter((n) => Number.isInteger(n) && n >= 1))
    ).sort((a, b) => a - b);

    if (uniquePages.length === 0) {
      return {
        attempted: false,
        completed: true,
        ocrPageCount: 0,
        engine: 'tesseract',
        engineVersion: null,
        pageTextMap: new Map()
      };
    }

    if (uniquePages.length > cfg.maxPages) {
      const err = new Error(`PDF has ${uniquePages.length} scanned pages, exceeding OCR page limit (${cfg.maxPages}).`);
      err.code = 'OCR_PAGE_LIMIT_EXCEEDED';
      throw err;
    }

    const avail = await checkAvailability();
    if (!avail.enabled || !avail.available) {
      const err = new Error(avail.reason || 'OCR engine is unavailable.');
      err.code = 'OCR_UNAVAILABLE';
      throw err;
    }

    if (activeJobs >= cfg.maxConcurrentJobs) {
      const err = new Error('OCR service is busy. Please retry shortly.');
      err.code = 'OCR_CONCURRENCY_LIMIT';
      throw err;
    }

    if (userId) {
      const used = dailyByUser.get(quotaKey(userId)) || 0;
      if (used >= cfg.dailyQuotaPerUser) {
        const err = new Error(`Daily OCR quota (${cfg.dailyQuotaPerUser}) exceeded.`);
        err.code = 'OCR_QUOTA_EXCEEDED';
        throw err;
      }
      dailyByUser.set(quotaKey(userId), used + 1);
    }

    activeJobs += 1;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatbot-ocr-'));
    const pdfPath = path.join(tempDir, 'input.pdf');
    const startedAt = nowFn();

    try {
      await fs.writeFile(pdfPath, pdfBuffer);
      const pageTextMap = new Map();
      let totalChars = 0;

      for (const pageNum of uniquePages) {
        const elapsed = nowFn() - startedAt;
        const remainingMs = cfg.timeoutMs - elapsed;
        if (remainingMs <= 200) {
          const err = new Error(`OCR timed out after ${cfg.timeoutMs}ms.`);
          err.code = 'OCR_TIMEOUT';
          throw err;
        }

        const outPrefix = path.join(tempDir, `page-${pageNum}`);
        await runBinary(
          spawnImpl,
          cfg.pdftoppmBin,
          ['-png', '-r', String(cfg.maxDpi), '-f', String(pageNum), '-l', String(pageNum), pdfPath, outPrefix],
          { timeoutMs: Math.min(10_000, remainingMs), signal }
        );

        const files = await fs.readdir(tempDir);
        const rendered = files.find((f) => f.startsWith(`page-${pageNum}`) && f.endsWith('.png'));
        if (!rendered) continue;

        const imgPath = path.join(tempDir, rendered);
        const remainingAfterRender = Math.max(200, cfg.timeoutMs - (nowFn() - startedAt));
        const tessOut = await runBinary(
          spawnImpl,
          cfg.tesseractBin,
          [imgPath, 'stdout', '-l', cfg.language],
          { timeoutMs: remainingAfterRender, signal }
        );

        const clean = String(tessOut.stdout || '').replace(/\r\n/g, '\n').trim();
        const allowedRoom = Math.max(0, cfg.maxOutputChars - totalChars);
        const bounded = clean.slice(0, allowedRoom);
        totalChars += bounded.length;
        if (bounded) {
          pageTextMap.set(pageNum, bounded);
        }

        // Remove intermediate rendered page image immediately to keep disk usage minimal
        await fs.unlink(imgPath).catch(() => {});
      }

      return {
        attempted: true,
        completed: true,
        ocrPageCount: pageTextMap.size,
        engine: 'tesseract',
        engineVersion: avail.engineVersion,
        pageTextMap
      };
    } finally {
      activeJobs = Math.max(0, activeJobs - 1);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    config: cfg,
    checkAvailability,
    runPdfOcrForPages,
    identifyPagesNeedingOcr: (pages) => identifyPagesNeedingOcr(pages, { minTextCharsPerPage: cfg.minTextCharsPerPage }),
    mergeExtractedAndOcrPages
  };
}

export const ocrService = createOcrService();
export default ocrService;
