/**
 * Phase 4.6: Bounded, Deterministic HTML & Text Content Extractor
 *
 * Extracts clean main text and title from fetched webpages without executing
 * scripts, loading remote resources, or running a headless browser.
 * Sanitizes delimiter-spoofing tags so fetched text remains strictly untrusted data.
 */

const MIN_USABLE_TEXT_LENGTH = 40;
const DEFAULT_MAX_EXTRACTED_CHARS = 6_000;

const HTML_ENTITY_MAP = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…'
});

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp|mdash|ndash|hellip);/gi, (match) => {
      return HTML_ENTITY_MAP[match.toLowerCase()] || match;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function sanitizeUntrustedWebText(text) {
  return String(text || '')
    .replace(
      /<\s*\/?\s*(untrusted_source|untrusted_memory|untrusted_document|untrusted_search_results|retrieved_document_context|system_instruction)\b[^>]*>/gi,
      '[delimiter-removed]'
    )
    .trim();
}

function extractTitleFromHtml(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1]) {
    const clean = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) return clean.slice(0, 200);
  }
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    const clean = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) return clean.slice(0, 200);
  }
  return '';
}

function stripNonContentBlocks(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|object|embed|canvas|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ');
}

function pickMainHtmlRegion(cleanedHtml) {
  const articleMatch = cleanedHtml.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch && articleMatch[1] && articleMatch[1].replace(/<[^>]+>/g, '').trim().length >= 120) {
    return articleMatch[1];
  }
  const mainMatch = cleanedHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch && mainMatch[1] && mainMatch[1].replace(/<[^>]+>/g, '').trim().length >= 120) {
    return mainMatch[1];
  }
  const bodyMatch = cleanedHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch && bodyMatch[1]) {
    return bodyMatch[1];
  }
  return cleanedHtml;
}

function htmlToStructuredText(htmlRegion) {
  let text = htmlRegion
    // Preserve heading & paragraph breaks
    .replace(/<\/?(?:h[1-6]|p|div|section|li|tr|blockquote|pre|br|hr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  text = decodeHtmlEntities(text)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return sanitizeUntrustedWebText(text);
}

/**
 * Extracts bounded, clean textual content from a fetched HTML or plain-text response.
 */
export function extractWebContent({
  body = '',
  contentType = 'text/html',
  url = '',
  fallbackTitle = '',
  maxChars = DEFAULT_MAX_EXTRACTED_CHARS,
  retrievedAt = new Date().toISOString()
} = {}) {
  if (typeof body !== 'string' || !body.trim()) {
    return {
      ok: false,
      error: { code: 'EMPTY_CONTENT', message: 'Fetched source contained no readable text.' }
    };
  }

  const safeMax = Math.max(200, Math.min(30_000, Number(maxChars) || DEFAULT_MAX_EXTRACTED_CHARS));
  const isHtml = String(contentType || '').toLowerCase().includes('html');

  let title = typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '';
  let text = '';

  if (isHtml) {
    const htmlTitle = extractTitleFromHtml(body);
    if (htmlTitle) title = htmlTitle;
    const stripped = stripNonContentBlocks(body);
    const region = pickMainHtmlRegion(stripped);
    text = htmlToStructuredText(region);
  } else {
    text = sanitizeUntrustedWebText(
      body
        .replace(/\r\n/g, '\n')
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    );
  }

  if (text.length < MIN_USABLE_TEXT_LENGTH) {
    return {
      ok: false,
      error: { code: 'EMPTY_CONTENT', message: 'Extracted page text was too short or empty.' }
    };
  }

  const truncated = text.length > safeMax;
  const boundedText = truncated ? `${text.slice(0, safeMax).trim()}…` : text;

  return {
    ok: true,
    url,
    title: title || url || 'Web Source',
    text: boundedText,
    charCount: boundedText.length,
    truncated,
    retrievedAt
  };
}

export default extractWebContent;
