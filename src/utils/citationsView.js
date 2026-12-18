/**
 * Pure frontend helpers for rendering persisted, backend-validated source citations
 * (Phase 3.8 document citations + Phase 4.6 web research citations).
 * Never parses filenames, URLs, or page numbers from model-generated text; relies
 * exclusively on trusted server metadata.
 */

function sanitizeCitationUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += rawUrl[i];
    }
  }
  return cleaned.trim();
}

export function isSafeHttpUrl(rawUrl) {
  const cleaned = sanitizeCitationUrl(rawUrl);
  if (!cleaned || cleaned.startsWith('//')) return false;
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeCitationList(citations = []) {
  if (!Array.isArray(citations) || citations.length === 0) return [];

  const seenRefs = new Set();
  const seenKeys = new Set();
  const normalized = [];

  for (const item of citations) {
    if (!item || typeof item !== 'object') continue;
    const reference = Number(item.reference);
    if (!Number.isInteger(reference) || reference < 1) continue;
    if (seenRefs.has(reference)) continue;

    const cleanUrl = sanitizeCitationUrl(item.url);
    const hasSafeUrl = isSafeHttpUrl(cleanUrl);
    const isWeb = item.sourceType === 'web' || hasSafeUrl;

    if (isWeb && hasSafeUrl) {
      const dedupeKey = `web:${cleanUrl}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenRefs.add(reference);
      seenKeys.add(dedupeKey);

      let derivedDomain = typeof item.domain === 'string' ? item.domain.trim() : '';
      if (!derivedDomain) {
        try {
          derivedDomain = new URL(cleanUrl).hostname.replace(/^www\./i, '');
        } catch {
          derivedDomain = '';
        }
      }
      const title =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.trim()
          : typeof item.filename === 'string' && item.filename.trim()
            ? item.filename.trim()
            : derivedDomain || cleanUrl;
      normalized.push({
        reference,
        sourceType: 'web',
        chunkId: String(item.chunkId || dedupeKey),
        documentId: '',
        filename: title,
        title,
        url: cleanUrl,
        domain: derivedDomain,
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
        : typeof item.title === 'string' && item.title.trim()
          ? item.title.trim()
          : 'Document';
    const page =
      typeof item.page === 'number' && Number.isInteger(item.page) && item.page >= 1
        ? item.page
        : null;
    const chunkId = String(item.chunkId || item.id || '');
    const dedupeKey = chunkId ? `doc:${chunkId}` : `doc:${filename}:${page ?? 'none'}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenRefs.add(reference);
    seenKeys.add(dedupeKey);

    normalized.push({
      reference,
      sourceType: 'document',
      chunkId,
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
