/**
 * Phase 3.8: Source Citations Registry & Backend Validation
 *
 * Maps retrieved document chunks for a single request to sequential `[1]`, `[2]`
 * citation references, extracts references from the model's final answer,
 * validates every reference strictly against the current request's registry,
 * deduplicates while preserving first-appearance order, and strips unknown references.
 *
 * Never trusts model-generated filenames, page numbers, or chunk IDs.
 */

/**
 * Builds an immutable per-request citation registry from retrieved chunks.
 * Deduplicates by `chunkId` while preserving retrieval order.
 *
 * @param {Array<{
 *   chunkId?: string,
 *   id?: string,
 *   documentId?: string,
 *   filename?: string,
 *   page?: number | null,
 *   chunkIndex?: number | null
 * }>} retrievedChunks
 * @returns {{
 *   entries: Array<{
 *     id: string,
 *     chunkId: string,
 *     reference: number,
 *     documentId: string,
 *     filename: string,
 *     page: number | null,
 *     chunkIndex: number | null
 *   }>,
 *   byReference: Map<number, Object>,
 *   byChunkId: Map<string, Object>
 * }}
 */
export function buildCitationRegistry(retrievedChunks = []) {
  const entries = [];
  const byReference = new Map();
  const byChunkId = new Map();

  if (!Array.isArray(retrievedChunks) || retrievedChunks.length === 0) {
    return { entries, byReference, byChunkId };
  }

  for (let i = 0; i < retrievedChunks.length; i++) {
    const chunk = retrievedChunks[i];
    if (!chunk || typeof chunk !== 'object') continue;

    const isWebSource = chunk.sourceType === 'web' || (typeof chunk.url === 'string' && !chunk.documentId);
    if (isWebSource) {
      const rawUrl = typeof chunk.url === 'string' ? chunk.url.trim() : '';
      if (!rawUrl) continue;
      const webKey = `web:${rawUrl}`;
      if (byChunkId.has(webKey)) continue;

      const reference = entries.length + 1;
      const title =
        typeof chunk.title === 'string' && chunk.title.trim()
          ? chunk.title.trim().slice(0, 200)
          : (typeof chunk.domain === 'string' && chunk.domain.trim() ? chunk.domain.trim() : rawUrl);
      const domain = typeof chunk.domain === 'string' && chunk.domain.trim() ? chunk.domain.trim() : '';

      const entry = Object.freeze({
        id: webKey,
        chunkId: webKey,
        sourceType: 'web',
        reference,
        documentId: '',
        filename: title,
        title,
        url: rawUrl,
        domain,
        publishedAt: chunk.publishedAt || null,
        retrievedAt: chunk.retrievedAt || null,
        excerpt: typeof chunk.excerpt === 'string' ? chunk.excerpt.slice(0, 300) : '',
        page: null,
        chunkIndex: null
      });

      entries.push(entry);
      byReference.set(reference, entry);
      byChunkId.set(webKey, entry);
      continue;
    }

    const rawChunkId = String(chunk.chunkId || chunk.id || '').trim();
    const rawDocId = String(chunk.documentId || '').trim();
    if (!rawChunkId || !rawDocId) continue;

    // Deduplicate identical chunkIds within the same request registry.
    if (byChunkId.has(rawChunkId)) continue;

    const reference = entries.length + 1;
    const filename =
      typeof chunk.filename === 'string' && chunk.filename.trim()
        ? chunk.filename.trim()
        : 'Document';
    const page =
      typeof chunk.page === 'number' && Number.isInteger(chunk.page) && chunk.page >= 1
        ? chunk.page
        : null;
    const chunkIndex =
      typeof chunk.chunkIndex === 'number' && Number.isInteger(chunk.chunkIndex) && chunk.chunkIndex >= 0
        ? chunk.chunkIndex
        : null;

    const entry = Object.freeze({
      id: rawChunkId,
      chunkId: rawChunkId,
      sourceType: 'document',
      reference,
      documentId: rawDocId,
      filename,
      page,
      chunkIndex
    });

    entries.push(entry);
    byReference.set(reference, entry);
    byChunkId.set(rawChunkId, entry);
  }

  return { entries, byReference, byChunkId };
}

/**
 * Splits text into segments distinguishing fenced/inline code blocks from prose
 * so `[1]` array indexing inside code blocks is not treated as a document citation.
 */
function splitCodeAndProse(text) {
  const segments = [];
  const codePattern = /(```[\s\S]*?```|`[^`\n]+`)/g;
  let lastIndex = 0;
  let match;

  while ((match = codePattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ isCode: false, text: text.slice(lastIndex, match.index) });
    }
    segments.push({ isCode: true, text: match[0] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ isCode: false, text: text.slice(lastIndex) });
  }

  return segments;
}

// Matches `[1]` or `[1, 2]` when NOT immediately followed by `(` or `:` (markdown links/footnotes)
const CITATION_BRACKET_REGEX = /\[(\d+(?:\s*,\s*\d+)*)\](?![(:])/g;

/**
 * Extracts numeric citation references from answer prose in order of appearance.
 * Ignores code blocks and markdown links like `[1](https://...)`.
 *
 * @param {string} answerText
 * @returns {number[]}
 */
export function extractCitationReferences(answerText = '') {
  if (typeof answerText !== 'string' || !answerText.trim()) return [];

  const refs = [];
  const segments = splitCodeAndProse(answerText);

  for (const seg of segments) {
    if (seg.isCode) continue;
    CITATION_BRACKET_REGEX.lastIndex = 0;
    let match;
    while ((match = CITATION_BRACKET_REGEX.exec(seg.text)) !== null) {
      const nums = match[1]
        .split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isInteger(n));
      refs.push(...nums);
    }
  }

  return refs;
}

/**
 * Removes unknown citation markers (e.g. `[99]`) from answer prose while keeping
 * valid citations from `registry` and code blocks intact.
 */
export function stripInvalidCitationMarkers(answerText = '', registry) {
  if (typeof answerText !== 'string' || !answerText) return '';
  const byRef = registry?.byReference instanceof Map ? registry.byReference : new Map();

  const segments = splitCodeAndProse(answerText);
  const rebuilt = segments.map((seg) => {
    if (seg.isCode) return seg.text;
    return seg.text.replace(CITATION_BRACKET_REGEX, (fullMatch, inner) => {
      const nums = inner
        .split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isInteger(n));
      const validNums = nums.filter((n) => byRef.has(n));
      if (validNums.length === 0) return '';
      if (validNums.length === nums.length) return fullMatch;
      return `[${validNums.join(', ')}]`;
    });
  });

  // Clean up any double spaces created before punctuation when an invalid marker was removed.
  return rebuilt.join('').replace(/ {2,}([.,;:!?])/g, '$1');
}

/**
 * Validates citation references in `answerText` strictly against the current request's
 * citation `registry`.
 *
 * - Rejects unknown/out-of-range references.
 * - Deduplicates repeated references while preserving first-appearance order.
 * - Builds final citation metadata exclusively from trusted server-side chunk records.
 * - Never invents citations if the answer contains none.
 *
 * @param {string} answerText
 * @param {ReturnType<typeof buildCitationRegistry>} registry
 * @returns {{
 *   citations: Array<{
 *     reference: number,
 *     chunkId: string,
 *     documentId: string,
 *     filename: string,
 *     page: number | null,
 *     chunkIndex?: number
 *   }>,
 *   validReferences: number[],
 *   invalidReferences: number[],
 *   sanitizedText: string
 * }}
 */
export function validateCitations(answerText = '', registry) {
  const byRef = registry?.byReference instanceof Map ? registry.byReference : new Map();
  if (byRef.size === 0 || typeof answerText !== 'string' || !answerText.trim()) {
    return {
      citations: [],
      validReferences: [],
      invalidReferences: [],
      sanitizedText: typeof answerText === 'string' ? answerText : ''
    };
  }

  const extracted = extractCitationReferences(answerText);
  const seenValid = new Set();
  const seenInvalid = new Set();
  const validReferences = [];
  const invalidReferences = [];
  const citations = [];

  for (const refNum of extracted) {
    const entry = byRef.get(refNum);
    if (!entry) {
      if (!seenInvalid.has(refNum)) {
        seenInvalid.add(refNum);
        invalidReferences.push(refNum);
      }
      continue;
    }

    if (seenValid.has(refNum)) continue;
    seenValid.add(refNum);
    validReferences.push(refNum);

    if (entry.sourceType === 'web') {
      citations.push({
        reference: entry.reference,
        sourceType: 'web',
        title: entry.title,
        filename: entry.title,
        url: entry.url,
        domain: entry.domain,
        ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
        ...(entry.retrievedAt ? { retrievedAt: entry.retrievedAt } : {}),
        ...(entry.excerpt ? { excerpt: entry.excerpt } : {})
      });
    } else {
      citations.push({
        reference: entry.reference,
        chunkId: entry.chunkId,
        documentId: entry.documentId,
        filename: entry.filename,
        page: entry.page,
        ...(entry.chunkIndex !== null ? { chunkIndex: entry.chunkIndex } : {})
      });
    }
  }

  const sanitizedText =
    invalidReferences.length > 0
      ? stripInvalidCitationMarkers(answerText, registry)
      : answerText;

  return {
    citations,
    validReferences,
    invalidReferences,
    sanitizedText
  };
}
