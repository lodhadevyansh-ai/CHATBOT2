import { createRequire } from 'module';
import path from 'path';
import { ocrService } from './ocrService.js';
const require = createRequire(import.meta.url);

let pdfParseModule;
try {
  pdfParseModule = require('pdf-parse');
} catch (err) {
  console.warn('pdf-parse module load error:', err.message);
}

let mammothModule;
try {
  mammothModule = require('mammoth');
} catch (err) {
  console.warn('mammoth module load error:', err.message);
}

/**
 * Phase 3.5: Document ingestion validation limits & supported formats.
 */
export const DOCUMENT_UPLOAD_LIMITS = Object.freeze({
  maxBytes: 10 * 1024 * 1024, // 10 MB per document
  maxExtractedChars: 500_000, // 500k characters extracted text ceiling
  maxPages: 150,
  maxCharsPerPage: 25_000,
  maxTables: 20,
  maxTableRows: 50,
  maxTableCols: 15,
  maxSummaryInputChars: 8_000,
  maxConcurrentIngestionsPerUser: 2
});

export function isLegacyDocOle2(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0 &&
    buffer[4] === 0xa1 &&
    buffer[5] === 0xb1 &&
    buffer[6] === 0x1a &&
    buffer[7] === 0xe1
  );
}

/**
 * Extracts structured tables from HTML (e.g. DOCX mammoth.convertToHtml) or Markdown pipe tables,
 * bounding rows/columns and preserving headers & page provenance in a prompt-injection-safe format.
 */
export function extractStructuredTables({
  html = '',
  text = '',
  page = 1,
  maxTables = DOCUMENT_UPLOAD_LIMITS.maxTables,
  maxRows = DOCUMENT_UPLOAD_LIMITS.maxTableRows,
  maxCols = DOCUMENT_UPLOAD_LIMITS.maxTableCols
} = {}) {
  const tables = [];

  if (typeof html === 'string' && /<table\b/i.test(html)) {
    const tableMatches = html.match(/<table\b[^>]*>[\s\S]*?<\/table>/gi) || [];
    for (const rawTable of tableMatches) {
      if (tables.length >= maxTables) break;
      const rowMatches = rawTable.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      const rows = [];
      for (const rawRow of rowMatches) {
        if (rows.length >= maxRows) break;
        const cellMatches = rawRow.match(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/gi) || [];
        if (cellMatches.length === 0) continue;
        const cells = cellMatches.slice(0, maxCols).map((c) =>
          c
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/\|/g, '/')
            .trim()
            .slice(0, 200)
        );
        rows.push(cells);
      }
      if (rows.length >= 2) {
        const headers = rows[0];
        const dataRows = rows.slice(1);
        tables.push({ page, headers, rows: dataRows });
      }
    }
  }

  if (tables.length === 0 && typeof text === 'string' && text.includes('|')) {
    const lines = text.split(/\r?\n/);
    let i = 0;
    while (i < lines.length && tables.length < maxTables) {
      if (lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (line) =>
          line
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .slice(0, maxCols)
            .map((c) => c.trim().slice(0, 200));
        const headers = parseRow(lines[i]);
        const dataRows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && dataRows.length < maxRows) {
          const parsed = parseRow(lines[i]);
          if (parsed.some(Boolean)) dataRows.push(parsed);
          i += 1;
        }
        if (headers.length >= 2 && dataRows.length >= 1) {
          tables.push({ page, headers, rows: dataRows });
        }
        continue;
      }
      i += 1;
    }
  }

  return tables;
}

export function formatTablesForRag(tables = []) {
  if (!Array.isArray(tables) || tables.length === 0) return '';
  return tables
    .map((t, idx) => {
      const headerLine = `| ${t.headers.join(' | ')} |`;
      const sepLine = `| ${t.headers.map(() => '---').join(' | ')} |`;
      const bodyLines = t.rows.map((r) => `| ${t.headers.map((_, ci) => r[ci] ?? '').join(' | ')} |`);
      return `[Table ${idx + 1} — Page ${t.page || 1}]\n${headerLine}\n${sepLine}\n${bodyLines.join('\n')}`;
    })
    .join('\n\n');
}

/**
 * Optional P3 OCR status boundary (disabled unless explicitly configured; never fabricates OCR).
 */
export function getOcrStatus() {
  return Object.freeze({
    enabled: false,
    configured: false,
    message: 'OCR for scanned PDFs is disabled (no OCR engine configured).'
  });
}

export function detectScannedPages(pages = []) {
  if (!Array.isArray(pages)) return [];
  return pages
    .filter((p) => p && typeof p.page === 'number' && String(p.text || '').trim().length < 20)
    .map((p) => p.page);
}

export const SUPPORTED_DOCUMENT_FORMATS = Object.freeze({
  pdf: Object.freeze({
    extensions: ['.pdf'],
    mimeTypes: ['application/pdf'],
    canonicalMimeType: 'application/pdf'
  }),
  docx: Object.freeze({
    extensions: ['.docx'],
    mimeTypes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/docx'
    ],
    canonicalMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }),
  txt: Object.freeze({
    extensions: ['.txt'],
    mimeTypes: ['text/plain'],
    canonicalMimeType: 'text/plain'
  }),
  md: Object.freeze({
    extensions: ['.md', '.markdown'],
    mimeTypes: ['text/markdown', 'text/x-markdown', 'text/plain'],
    canonicalMimeType: 'text/markdown'
  })
});

function createDocumentError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

/**
 * Sanitizes an uploaded filename to prevent path traversal, control characters,
 * or empty names while keeping a readable extension.
 * @param {string} rawName
 * @returns {string}
 */
export function sanitizeFilename(rawName) {
  const raw = typeof rawName === 'string' ? rawName : '';
  // Normalize Windows & POSIX separators, take basename only.
  const base = path.posix.basename(raw.replace(/\\/g, '/'));
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'document';
  if (cleaned.length <= 180) return cleaned;

  const ext = path.posix.extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, 180 - ext.length).trim() || 'document';
  return `${stem}${ext}`;
}

function hasPdfMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  // Allow optional UTF-8 BOM or leading whitespace up to 16 bytes before %PDF-
  const head = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
  return head.trimStart().startsWith('%PDF-');
}

function hasZipMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  return (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  );
}

function hasDocxStructureMarkers(buffer) {
  if (!hasZipMagicBytes(buffer)) return false;
  // OOXML .docx archives contain [Content_Types].xml and/or word/document.xml entry names.
  return (
    buffer.includes(Buffer.from('word/document.xml', 'ascii')) ||
    buffer.includes(Buffer.from('[Content_Types].xml', 'ascii'))
  );
}

function hasKnownBinarySignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (hasPdfMagicBytes(buffer) || hasZipMagicBytes(buffer)) return true;
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  // GIF: 47 49 46 38
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return true;
  // ELF: 7F 45 4C 46
  if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) return true;
  // PE/MZ executable: 4D 5A
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true;
  // Legacy OLE2 .doc: D0 CF 11 E0
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) return true;
  return false;
}

function isLikelyPlainText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (hasKnownBinarySignature(buffer)) return false;
  const sampleLen = Math.min(buffer.length, 8192);
  let suspiciousControls = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buffer[i];
    if (b === 0x00) return false; // Null byte indicates binary data
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspiciousControls += 1;
    }
  }
  return suspiciousControls / sampleLen < 0.05;
}

function resolveDeclaredFormat(filename, mimeType) {
  const ext = path.posix.extname(String(filename || '').toLowerCase());
  const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();

  if (ext) {
    for (const [format, spec] of Object.entries(SUPPORTED_DOCUMENT_FORMATS)) {
      if (spec.extensions.includes(ext)) {
        return format;
      }
    }
    return null;
  }

  if (normalizedMime) {
    for (const [format, spec] of Object.entries(SUPPORTED_DOCUMENT_FORMATS)) {
      if (spec.mimeTypes.includes(normalizedMime)) {
        return format;
      }
    }
  }

  return null;
}

/**
 * Validates an uploaded document's size, filename, declared format, and magic-byte signature.
 * @param {{ filename: string, mimeType?: string, buffer: Buffer, maxBytes?: number }} params
 * @returns {{ filename: string, format: 'pdf'|'docx'|'txt'|'md', canonicalMimeType: string, size: number }}
 */
export function validateDocumentUpload({
  filename,
  mimeType = '',
  buffer,
  maxBytes = DOCUMENT_UPLOAD_LIMITS.maxBytes
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createDocumentError('EMPTY_FILE', 'Uploaded file is empty.', 400);
  }

  if (buffer.length > maxBytes) {
    const maxMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    throw createDocumentError(
      'DOCUMENT_TOO_LARGE',
      `File exceeds maximum allowed size of ${maxMb} MB.`,
      413
    );
  }

  const sanitizedName = sanitizeFilename(filename);
  const extLower = path.posix.extname(sanitizedName.toLowerCase());
  if (extLower === '.doc' || isLegacyDocOle2(buffer)) {
    throw createDocumentError(
      'UNSUPPORTED_LEGACY_DOC',
      'Legacy binary .doc (OLE2) files are not supported for direct parsing. Please save or convert the file to .docx or .pdf and re-upload.',
      422
    );
  }
  const format = resolveDeclaredFormat(sanitizedName, mimeType);
  if (!format) {
    throw createDocumentError(
      'UNSUPPORTED_FILE_TYPE',
      'Unsupported document format. Allowed formats: PDF (.pdf), Word (.docx), Plain Text (.txt), Markdown (.md).',
      400
    );
  }

  const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const isGenericMime =
    !normalizedMime ||
    normalizedMime === 'application/octet-stream' ||
    normalizedMime === 'binary/octet-stream';
  if (!isGenericMime && !SUPPORTED_DOCUMENT_FORMATS[format].mimeTypes.includes(normalizedMime)) {
    throw createDocumentError(
      'MIME_TYPE_MISMATCH',
      `Declared MIME type "${normalizedMime}" does not match the expected format (${format}).`,
      400
    );
  }

  if (format === 'pdf') {
    if (!hasPdfMagicBytes(buffer)) {
      throw createDocumentError(
        'INVALID_FILE_SIGNATURE',
        'File contents do not match a valid PDF document signature.',
        400
      );
    }
  } else if (format === 'docx') {
    if (!hasDocxStructureMarkers(buffer)) {
      throw createDocumentError(
        'INVALID_FILE_SIGNATURE',
        'File contents do not match a valid DOCX archive signature.',
        400
      );
    }
  } else if (format === 'txt' || format === 'md') {
    if (!isLikelyPlainText(buffer)) {
      throw createDocumentError(
        'INVALID_FILE_SIGNATURE',
        'File contents appear to be binary and not valid UTF-8 text.',
        400
      );
    }
  }

  return {
    filename: sanitizedName,
    format,
    canonicalMimeType: SUPPORTED_DOCUMENT_FORMATS[format].canonicalMimeType,
    size: buffer.length
  };
}

/**
 * Extracts per-page text from a PDF buffer using pdf-parse v2 (`PDFParse`) or v1 fallback.
 * @param {Buffer} buffer
 * @returns {Promise<Array<{ page: number | null, text: string }>>}
 */
async function extractPdfPages(buffer) {
  if (!pdfParseModule) {
    throw createDocumentError('PARSER_UNAVAILABLE', 'PDF parser dependency is missing.', 500);
  }

  // Handle pdf-parse v2 class format (PDFParse) — preserves page numbers cleanly.
  const PDFParseClass =
    pdfParseModule.PDFParse || (pdfParseModule.default && pdfParseModule.default.PDFParse);
  if (PDFParseClass) {
    const parser = new PDFParseClass({ data: buffer });
    try {
      const result = await parser.getText();
      if (result && Array.isArray(result.pages) && result.pages.length > 0) {
        return result.pages.map((p, idx) => ({
          page: typeof p?.num === 'number' && Number.isInteger(p.num) && p.num >= 1 ? p.num : idx + 1,
          text: typeof p?.text === 'string' ? p.text : ''
        }));
      }
      const rawText = typeof result === 'string' ? result : (result?.text || '');
      return splitFormFeedPages(rawText);
    } finally {
      if (typeof parser.destroy === 'function') {
        try {
          await parser.destroy();
        } catch {
          // Ignore cleanup errors on already-closed PDF.js worker.
        }
      }
    }
  }

  // Handle pdf-parse v1 function format
  const parseFn =
    typeof pdfParseModule === 'function'
      ? pdfParseModule
      : typeof pdfParseModule.default === 'function'
        ? pdfParseModule.default
        : null;
  if (parseFn) {
    const parsed = await parseFn(buffer);
    const rawText = parsed && typeof parsed.text === 'string' ? parsed.text : '';
    return splitFormFeedPages(rawText);
  }

  throw createDocumentError('PARSER_UNAVAILABLE', 'Compatible PDF parser was not found.', 500);
}

function splitFormFeedPages(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const parts = rawText.split('\f');
  if (parts.length <= 1) {
    return [{ page: 1, text: rawText }];
  }
  return parts.map((text, idx) => ({ page: idx + 1, text }));
}

/**
 * Extracts structured page text for Phase 3.5 document ingestion.
 * Never logs document contents.
 *
 * @param {Buffer} buffer
 * @param {{
 *   format: 'pdf'|'docx'|'txt'|'md',
 *   maxExtractedChars?: number,
 *   pdfExtractor?: (buffer: Buffer) => Promise<Array<{ page: number|null, text: string }>>,
 *   docxExtractor?: (buffer: Buffer) => Promise<string>
 * }} options
 * @returns {Promise<{ pages: Array<{ page: number|null, text: string }>, pageCount: number|null, extractedTextLength: number }>}
 */
export async function extractDocumentPages(
  buffer,
  {
    format,
    maxExtractedChars = DOCUMENT_UPLOAD_LIMITS.maxExtractedChars,
    pdfExtractor = null,
    docxExtractor = null
  } = {}
) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createDocumentError('EMPTY_FILE', 'Document buffer is empty.', 400);
  }

  let pages = [];
  let pageCount = null;

  if (format === 'pdf') {
    try {
      pages = pdfExtractor ? await pdfExtractor(buffer) : await extractPdfPages(buffer);
    } catch (err) {
      if (err && err.code) throw err;
      throw createDocumentError('CORRUPT_DOCUMENT', 'Failed to parse PDF document.', 422);
    }
    pageCount = Array.isArray(pages) && pages.length > 0 ? pages.length : 0;

    const totalNonEmpty = (Array.isArray(pages) ? pages : [])
      .map((p) => String(p?.text || '').trim())
      .join('');
    if (!totalNonEmpty) {
      throw createDocumentError(
        'EMPTY_TEXT_LAYER',
        'No extractable text found in PDF. Scanned or image-only PDFs without a text layer are not supported yet.',
        422
      );
    }
  } else if (format === 'docx') {
    let rawText = '';
    try {
      if (docxExtractor) {
        rawText = await docxExtractor(buffer);
      } else {
        if (!mammothModule || typeof mammothModule.extractRawText !== 'function') {
          throw createDocumentError('PARSER_UNAVAILABLE', 'Word document parser is unavailable.', 500);
        }
        const result = await mammothModule.extractRawText({ buffer });
        rawText = result && typeof result.value === 'string' ? result.value : '';
      }
    } catch (err) {
      if (err && err.code) throw err;
      throw createDocumentError('CORRUPT_DOCUMENT', 'Failed to parse DOCX document.', 422);
    }
    if (!String(rawText || '').trim()) {
      throw createDocumentError('EMPTY_DOCUMENT', 'No extractable text found in DOCX document.', 422);
    }
    pages = [{ page: null, text: rawText }];
    pageCount = null;
  } else if (format === 'txt' || format === 'md') {
    const rawText = buffer.toString('utf8').replace(/\uFEFF/g, '');
    if (!rawText.trim()) {
      throw createDocumentError('EMPTY_DOCUMENT', 'Document contains no extractable text.', 422);
    }
    pages = [{ page: null, text: rawText }];
    pageCount = null;
  } else {
    throw createDocumentError('UNSUPPORTED_FILE_TYPE', `Unsupported document format "${format}".`, 400);
  }

  const normalizedPages = pages
    .map((p) => ({
      page: typeof p?.page === 'number' && Number.isInteger(p.page) && p.page >= 1 ? p.page : null,
      text: typeof p?.text === 'string' ? p.text : ''
    }))
    .filter((p) => p.text.trim().length > 0);

  const extractedTextLength = normalizedPages.reduce((sum, p) => sum + p.text.trim().length, 0);
  if (extractedTextLength === 0) {
    throw createDocumentError('EMPTY_DOCUMENT', 'Document contains no extractable text.', 422);
  }

  if (extractedTextLength > maxExtractedChars) {
    throw createDocumentError(
      'DOCUMENT_TEXT_TOO_LARGE',
      `Extracted document text exceeds maximum limit of ${maxExtractedChars} characters.`,
      422
    );
  }

  return {
    pages: normalizedPages,
    pageCount,
    extractedTextLength
  };
}

/**
 * Extracts text from PDF buffer using multi-version fallback (v1 function vs v2 PDFParse class)
 * @param {Buffer} buffer 
 * @returns {Promise<string>}
 */
async function extractPdfText(buffer) {
  if (!pdfParseModule) {
    throw new Error('PDF parser dependency is missing');
  }

  // Handle pdf-parse v1 function format
  if (typeof pdfParseModule === 'function') {
    const parsed = await pdfParseModule(buffer);
    return parsed && parsed.text ? parsed.text : '';
  }
  if (typeof pdfParseModule.default === 'function') {
    const parsed = await pdfParseModule.default(buffer);
    return parsed && parsed.text ? parsed.text : '';
  }

  // Handle pdf-parse v2 class format (PDFParse)
  const PDFParseClass = pdfParseModule.PDFParse || (pdfParseModule.default && pdfParseModule.default.PDFParse);
  if (PDFParseClass) {
    const parser = new PDFParseClass({ data: buffer });
    try {
      const result = await parser.getText();
      if (typeof result === 'string') return result;
      if (result && typeof result.text === 'string') return result.text;
      return String(result || '');
    } finally {
      if (typeof parser.destroy === 'function') {
        try {
          await parser.destroy();
        } catch {
          // ignore cleanup error
        }
      }
    }
  }

  throw new Error('Compatible PDF parsing function not found in module');
}

/**
 * Normalizes an attachment filename while preserving spaces and normal characters,
 * stripping directory traversal, and collapsing accidental duplicate extensions
 * (e.g. "SP NOTES.pdf.pdf" or "SP NOTES.pdfPDF" -> "SP NOTES.pdf").
 */
export function normalizeAttachmentFilename(rawName, mimeType = '') {
  const base = path.basename(String(rawName || 'file')).trim().replace(/\s+/g, ' ');
  if (!base) return mimeType === 'application/pdf' ? 'document.pdf' : 'file';

  // Collapse duplicate ".pdfPDF", ".pdf.pdf", ".docxDOCX", etc.
  let clean = base
    .replace(/(\.pdf)(?:\.?pdf)+$/i, '$1')
    .replace(/(\.docx)(?:\.?docx)+$/i, '$1')
    .replace(/(\.txt)(?:\.?txt)+$/i, '$1')
    .replace(/(\.md)(?:\.?md)+$/i, '$1');

  if (mimeType === 'application/pdf' && !/\.pdf$/i.test(clean)) {
    clean = `${clean}.pdf`;
  }
  return clean.slice(0, 200);
}

/**
 * Parses an attached file payload (containing base64 data) and returns extracted text or image metadata.
 * @param {Object} attachment - { name, mimeType, data }
 * @param {Object} [options] - Optional DI hooks ({ pdfExtractor, ocrSvc, userId })
 * @returns {Promise<{ name: string, mimeType: string, isImage: boolean, text?: string, pages?: Array, pageCount?: number, base64Data?: string, error?: string, errorCode?: string, status?: number }>}
 */
export async function parseAttachment(attachment, options = {}) {
  if (!attachment) {
    return { name: 'Unknown', mimeType: '', isImage: false, error: 'No attachment provided', errorCode: 'EMPTY_ATTACHMENT', status: 400 };
  }

  const rawMime = attachment.mimeType || attachment.type || '';
  const name = normalizeAttachmentFilename(attachment.name || 'file', rawMime);
  const mimeType = rawMime;
  const data = attachment.data;

  if (!data) {
    return { name, mimeType, isImage: false, error: 'Empty file data', errorCode: 'EMPTY_FILE', status: 400 };
  }

  // Convert base64 data to Buffer
  const base64Data = typeof data === 'string' && data.includes(',') ? data.split(',')[1] : data;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(base64Data, 'base64');

  if (buffer.length === 0) {
    return { name, mimeType, isImage: false, error: `File "${name}" is empty.`, errorCode: 'EMPTY_FILE', status: 400 };
  }

  if (buffer.length > DOCUMENT_UPLOAD_LIMITS.maxBytes) {
    return {
      name,
      mimeType,
      isImage: false,
      error: `File "${name}" exceeds the maximum allowed size (${Math.round(DOCUMENT_UPLOAD_LIMITS.maxBytes / (1024 * 1024))} MB).`,
      errorCode: 'FILE_TOO_LARGE',
      status: 413
    };
  }

  // Check if image
  if ((mimeType && mimeType.startsWith('image/')) || /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(name)) {
    return {
      name,
      mimeType: mimeType || 'image/jpeg',
      isImage: true,
      base64Data: base64Data.toString ? base64Data.toString('base64') : base64Data
    };
  }

  // PDF Document
  if ((mimeType && mimeType.includes('pdf')) || name.toLowerCase().endsWith('.pdf')) {
    if (!hasPdfMagicBytes(buffer)) {
      return {
        name,
        mimeType: 'application/pdf',
        isImage: false,
        text: '',
        error: `File "${name}" is not a valid PDF document (invalid PDF header signature).`,
        errorCode: 'INVALID_PDF',
        status: 422
      };
    }

    try {
      const pdfPages = options.pdfExtractor
        ? await options.pdfExtractor(buffer)
        : await extractPdfPages(buffer).catch(async (pagesErr) => {
            if (/password|encrypt/i.test(pagesErr?.message || '')) {
              throw pagesErr;
            }
            const fallbackText = await extractPdfText(buffer);
            return fallbackText ? [{ page: 1, text: fallbackText }] : [];
          });

      let pages = Array.isArray(pdfPages) ? pdfPages : [];
      const pageCount = pages.length || 1;
      const nonEmptyPages = pages.filter((p) => String(p?.text || '').trim().length > 0);

      // Scanned PDF with no selectable text -> attempt Phase 5 local OCR if enabled & available
      if (nonEmptyPages.length === 0) {
        const activeOcr = options.ocrSvc !== undefined ? options.ocrSvc : ocrService;
        if (activeOcr) {
          const avail = await activeOcr.checkAvailability().catch(() => ({ enabled: false, available: false }));
          if (avail.enabled && avail.available) {
            try {
              const targetPages = Array.from({ length: Math.min(pageCount, 10) }, (_, i) => i + 1);
              const ocrRes = await activeOcr.runPdfOcrForPages({
                pdfBuffer: buffer,
                pagesToOcr: targetPages,
                userId: options.userId || null
              });
              pages = activeOcr.mergeExtractedAndOcrPages(
                targetPages.map((p) => ({ page: p, text: '' })),
                ocrRes.pageTextMap
              );
            } catch (ocrErr) {
              return {
                name,
                mimeType: 'application/pdf',
                isImage: false,
                text: '',
                pageCount,
                error: `PDF "${name}" appears to be scanned and OCR failed: ${ocrErr?.message || 'OCR error.'}`,
                errorCode: ocrErr?.code || 'OCR_FAILED',
                status: 422
              };
            }
          } else {
            return {
              name,
              mimeType: 'application/pdf',
              isImage: false,
              text: '',
              pageCount,
              error: `PDF "${name}" contains no selectable text (likely scanned or image-only), and OCR is currently disabled or unavailable.`,
              errorCode: 'EMPTY_PDF',
              status: 422
            };
          }
        } else {
          return {
            name,
            mimeType: 'application/pdf',
            isImage: false,
            text: '',
            pageCount,
            error: `PDF "${name}" contains no extractable text.`,
            errorCode: 'EMPTY_PDF',
            status: 422
          };
        }
      }

      const finalPages = pages
        .filter((p) => String(p?.text || '').trim().length > 0)
        .sort((a, b) => (a.page || 0) - (b.page || 0));

      if (finalPages.length === 0) {
        return {
          name,
          mimeType: 'application/pdf',
          isImage: false,
          text: '',
          pageCount,
          error: `PDF "${name}" contains no extractable text.`,
          errorCode: 'EMPTY_PDF',
          status: 422
        };
      }

      const formattedText = finalPages
        .map((p) => (p.page ? `[Page ${p.page}]\n${String(p.text).trim()}` : String(p.text).trim()))
        .join('\n\n')
        .slice(0, DOCUMENT_UPLOAD_LIMITS.maxExtractedChars);

      return {
        name,
        mimeType: 'application/pdf',
        isImage: false,
        pages: finalPages,
        pageCount,
        text: formattedText
      };
    } catch (err) {
      const msg = String(err?.message || 'Unknown PDF parsing error');
      const isEncrypted = /password|encrypt/i.test(msg);
      console.error(`Error parsing PDF "${name}":`, msg);
      return {
        name,
        mimeType: 'application/pdf',
        isImage: false,
        text: '',
        error: isEncrypted
          ? `PDF "${name}" is password-protected or encrypted and cannot be read.`
          : `Failed to extract text from PDF "${name}". The file may be corrupted or unsupported.`,
        errorCode: isEncrypted ? 'ENCRYPTED_PDF' : 'PDF_EXTRACTION_FAILED',
        status: 422
      };
    }
  }

  // Word Document (.docx / .doc)
  if (
    (mimeType && (mimeType.includes('word') || mimeType.includes('officedocument'))) ||
    name.toLowerCase().endsWith('.docx') ||
    name.toLowerCase().endsWith('.doc')
  ) {
    try {
      if (!mammothModule || typeof mammothModule.extractRawText !== 'function') {
        throw new Error('Mammoth Word parser not available');
      }
      const result = await mammothModule.extractRawText({ buffer });
      return {
        name,
        mimeType: 'application/docx',
        isImage: false,
        text: result && result.value ? result.value.trim() : 'No extractable text found in Word document.'
      };
    } catch (err) {
      console.error(`Error parsing Word file "${name}":`, err.message);
      return {
        name,
        mimeType: 'application/docx',
        isImage: false,
        text: `[Error extracting text from Word document "${name}": ${err.message}]`
      };
    }
  }

  // Plain Text, Code, JSON, Markdown, CSV, etc.
  try {
    const textContent = buffer.toString('utf-8');
    return {
      name,
      mimeType: mimeType || 'text/plain',
      isImage: false,
      text: textContent.trim()
    };
  } catch (err) {
    return {
      name,
      mimeType: mimeType || 'text/plain',
      isImage: false,
      text: `[Error reading text from file "${name}": ${err.message}]`
    };
  }
}
