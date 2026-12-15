/**
 * Pure frontend helpers for rendering persisted, backend-validated source citations
 * (Phase 3.8 document citations + Phase 4.6 web research citations).
 * Never parses filenames, URLs, or page numbers from model-generated text; relies
 * exclusively on trusted server metadata.
 */

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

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

    const isWeb = item.sourceType === 'web' || (typeof item.url === 'string' && isSafeHttpUrl(item.url));
    if (isWeb && isSafeHttpUrl(item.url)) {
      const title =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.trim()
          : typeof item.filename === 'string' && item.filename.trim()
            ? item.filename.trim()
            : item.domain || item.url;
      normalized.push({
        reference,
        sourceType: 'web',
        chunkId: String(item.chunkId || `web:${item.url}`),
        documentId: '',
        filename: title,
        title,
        url: item.url.trim(),
        domain: typeof item.domain === 'string' ? item.domain.trim() : '',
        publishedAt: item.publishedAt || null,
        retrievedAt: item.retrievedAt || null,
        excerpt: typeof item.excerpt === 'string' ? item.excerpt : '',
        page: null
      });
      continue;
    }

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
      sourceType: 'document',
      chunkId: String(item.chunkId || item.id || ''),
      documentId: String(item.documentId || ''),
      filename,
      page
    });
  }

  return normalized;
}

export function formatCitationSource(citation) {
  if (!citation) return 'Source';
  if (citation.sourceType === 'web') {
    const label = citation.title || citation.filename || citation.domain || 'Web Source';
    return citation.domain ? `${label} (${citation.domain})` : label;
  }
  const filename =
    typeof citation.filename === 'string' && citation.filename.trim()
      ? citation.filename.trim()
      : 'Document';
  if (typeof citation.page === 'number' && Number.isInteger(citation.page) && citation.page >= 1) {
    return `${filename}, p. ${citation.page}`;
  }
  return filename;
}

export function getCitationAriaLabel(citation) {
  if (!citation) return 'View citation source';
  const source = formatCitationSource(citation);
  return `Citation ${citation.reference}: ${source}`;
}
