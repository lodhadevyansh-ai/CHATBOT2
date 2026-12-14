/**
 * Phase 3.5: Deterministic Page-Aware Document Chunker
 *
 * Splits extracted document pages into bounded, overlapping text chunks while
 * preserving page attribution and chunk ordering. Zero external dependencies.
 */

export const DEFAULT_CHUNKER_CONFIG = Object.freeze({
  maxChunkSize: 1000,
  chunkOverlap: 150,
  minChunkSize: 40
});

/**
 * Normalizes extracted page text while preserving paragraph breaks.
 * @param {string} rawText
 * @returns {string}
 */
export function normalizeDocumentText(rawText) {
  if (typeof rawText !== 'string') return '';
  return rawText
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits a single long segment that exceeds maxChunkSize into word-boundary slices.
 * Guarantees every returned piece is non-empty and <= maxChunkSize.
 * @param {string} segment
 * @param {number} maxChunkSize
 * @returns {string[]}
 */
function splitByWordBoundary(segment, maxChunkSize) {
  const pieces = [];
  let remaining = segment.trim();

  while (remaining.length > maxChunkSize) {
    let splitIdx = remaining.lastIndexOf(' ', maxChunkSize);
    if (splitIdx <= 0 || splitIdx < Math.floor(maxChunkSize * 0.4)) {
      splitIdx = maxChunkSize;
    }
    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) pieces.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    pieces.push(remaining);
  }
  return pieces;
}

/**
 * Splits normalized text into semantic units (paragraphs -> sentences -> word slices)
 * each guaranteed to be <= maxChunkSize.
 * @param {string} text
 * @param {number} maxChunkSize
 * @returns {Array<{ text: string, joiner: string }>}
 */
function splitIntoUnits(text, maxChunkSize) {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const units = [];

  for (const para of paragraphs) {
    if (para.length <= maxChunkSize) {
      units.push({ text: para, joiner: '\n\n' });
      continue;
    }

    // Split oversized paragraph on sentence boundaries first.
    const sentences = para
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i];
      const joiner = i === 0 ? '\n\n' : ' ';
      if (sentence.length <= maxChunkSize) {
        units.push({ text: sentence, joiner });
      } else {
        const slices = splitByWordBoundary(sentence, maxChunkSize);
        for (let j = 0; j < slices.length; j++) {
          units.push({ text: slices[j], joiner: j === 0 ? joiner : ' ' });
        }
      }
    }
  }

  return units;
}

/**
 * Extracts a trailing overlap prefix of up to `overlapChars` from `prevChunk`,
 * preferring a word or newline boundary so words are not cut mid-token.
 * @param {string} prevChunk
 * @param {number} overlapChars
 * @returns {string}
 */
function extractOverlapTail(prevChunk, overlapChars) {
  if (!prevChunk || overlapChars <= 0) return '';
  if (prevChunk.length <= overlapChars) return prevChunk;

  const rawTail = prevChunk.slice(prevChunk.length - overlapChars);
  const boundaryIdx = rawTail.search(/[\s\n]/);
  if (boundaryIdx >= 0 && boundaryIdx < rawTail.length - 1) {
    const trimmed = rawTail.slice(boundaryIdx + 1).trim();
    if (trimmed) return trimmed;
  }
  return rawTail.trim();
}

/**
 * Chunks a single page's text with bounded size and overlap.
 * @param {string} rawText
 * @param {{ maxChunkSize: number, chunkOverlap: number }} opts
 * @returns {string[]}
 */
function chunkSinglePageText(rawText, { maxChunkSize, chunkOverlap }) {
  const normalized = normalizeDocumentText(rawText);
  if (!normalized) return [];

  if (normalized.length <= maxChunkSize) {
    return [normalized];
  }

  const units = splitIntoUnits(normalized, maxChunkSize);
  const chunks = [];
  let current = '';

  for (const unit of units) {
    if (!current) {
      current = unit.text;
      continue;
    }

    const candidate = `${current}${unit.joiner}${unit.text}`;
    if (candidate.length <= maxChunkSize) {
      current = candidate;
      continue;
    }

    // Flush current chunk.
    const finalized = current.trim();
    if (finalized && (chunks.length === 0 || chunks[chunks.length - 1] !== finalized)) {
      chunks.push(finalized);
    }

    // Seed next chunk with overlap from previous chunk + new unit (respecting maxChunkSize).
    const overlapBudget = Math.min(chunkOverlap, Math.max(0, maxChunkSize - unit.text.length - 1));
    const overlap = overlapBudget > 0 ? extractOverlapTail(finalized, overlapBudget) : '';
    current = overlap ? `${overlap} ${unit.text}` : unit.text;
  }

  const tail = current.trim();
  if (tail && (chunks.length === 0 || chunks[chunks.length - 1] !== tail)) {
    chunks.push(tail);
  }

  return chunks;
}

/**
 * Deterministically chunks extracted document pages while preserving page numbers
 * and assigning sequential 0-based `chunkIndex` values.
 *
 * @param {Array<{ page?: number | null, text: string }> | string} pages
 * @param {{ maxChunkSize?: number, chunkOverlap?: number, minChunkSize?: number }} [options]
 * @returns {Array<{ chunkIndex: number, page: number | null, text: string, charCount: number }>}
 */
export function chunkDocumentPages(pages, options = {}) {
  const maxChunkSize = Number.isInteger(options.maxChunkSize)
    ? options.maxChunkSize
    : DEFAULT_CHUNKER_CONFIG.maxChunkSize;
  const chunkOverlap = Number.isInteger(options.chunkOverlap)
    ? options.chunkOverlap
    : DEFAULT_CHUNKER_CONFIG.chunkOverlap;

  if (maxChunkSize < 50) {
    throw new Error('maxChunkSize must be an integer >= 50');
  }
  if (chunkOverlap < 0 || chunkOverlap >= maxChunkSize) {
    throw new Error('chunkOverlap must be an integer >= 0 and < maxChunkSize');
  }

  const normalizedPages =
    typeof pages === 'string'
      ? [{ page: null, text: pages }]
      : Array.isArray(pages)
        ? pages
        : [];

  const result = [];
  let chunkIndex = 0;

  for (const entry of normalizedPages) {
    if (!entry || typeof entry.text !== 'string') continue;
    const pageNum =
      typeof entry.page === 'number' && Number.isInteger(entry.page) && entry.page >= 1
        ? entry.page
        : null;

    const pageChunks = chunkSinglePageText(entry.text, { maxChunkSize, chunkOverlap });
    for (const text of pageChunks) {
      if (!text) continue;
      result.push({
        chunkIndex,
        page: pageNum,
        text,
        charCount: text.length
      });
      chunkIndex += 1;
    }
  }

  return result;
}
