/**
 * Pure frontend helpers for rendering persisted, backend-validated source citations (Phase 3.8).
 * Never parses filenames or page numbers from model-generated text; relies exclusively on
 * trusted server metadata.
 */

/**
 * Normalizes and deduplicates persisted citation metadata while preserving server order.
 * Handles missing filename or page gracefully (never infers a page number).
 *
 * @param {Array<Object>} citations
 * @returns {Array<{ reference: number, chunkId: string, documentId: string, filename: string, page: number | null }>}
 */
export function normalizeCitationList(citations = []) {
  if (!Array.isArray(citations) || citations.length === 0) return [];

  const seenRefs = new Set();
  const normalized = [];

  for (const item of citations) {
    if (!item || typeof item !== 'object') continue;
    const reference = Number(item.reference);
    if (!Number.isInteger(reference) || reference < 1) continue;
    if (seenRefs.has(reference)) continue;
    seenRefs.add(reference);

    const filename =
      typeof item.filename === 'string' && item.filename.trim()
        ? item.filename.trim()
        : 'Document';
    const page =
      typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1
        ? item.page
        : null;

    normalized.push({
      reference,
      chunkId: String(item.chunkId || item.id || ''),
      documentId: String(item.documentId || ''),
      filename,
      page
    });
  }

  return normalized;
}

/**
 * Formats a concise human-readable source label: e.g. "architecture.pdf, p. 4" or "notes.txt".
 */
export function formatCitationSource(citation) {
  if (!citation) return 'Document';
  const filename =
    typeof citation.filename === 'string' && citation.filename.trim()
      ? citation.filename.trim()
      : 'Document';
  if (typeof citation.page === 'number' && Number.isInteger(citation.page) && citation.page >= 1) {
    return `${filename}, p. ${citation.page}`;
  }
  return filename;
}

/**
 * Builds an accessible aria-label for a citation button.
 */
export function getCitationAriaLabel(citation) {
  if (!citation) return 'View citation source';
  const source = formatCitationSource(citation);
  return `Citation ${citation.reference}: ${source}`;
}
