import { defaultSchema } from 'rehype-sanitize';

/**
 * Trusted hostnames for AI-generated images produced by server/services/imageService.js
 * when GridFS persistence (/api/images/:id/content) is unavailable.
 * All other remote Markdown image URLs are blocked by default for privacy and security.
 */
const TRUSTED_GENERATED_IMAGE_HOSTS = new Set([
  'image.pollinations.ai',
  'oaidalleapiprodscus.blob.core.windows.net'
]);

const INTERNAL_GENERATED_IMAGE_PATH_RE = /^\/api\/images\/[a-zA-Z0-9_-]+\/content$/;

/**
 * Strip ASCII control characters and surrounding whitespace before URL validation
 * so obfuscated protocols like "java\tscript:" or " javascript:" cannot slip through.
 */
function sanitizeUrlInput(rawUrl) {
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

/**
 * Returns true only for safe HTTP/HTTPS URLs.
 * Rejects javascript:, data:, vbscript:, file:, blob:, protocol-relative //, and malformed URLs.
 */
export function isSafeExternalUrl(rawUrl) {
  const cleaned = sanitizeUrlInput(rawUrl);
  if (!cleaned || cleaned.startsWith('//')) return false;

  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Returns true only for trusted internal or AI-generated image URLs.
 * Arbitrary remote Markdown images (tracking pixels, external hosts, data:/javascript: URLs)
 * return false and are blocked before rendering any <img> element.
 */
export function isTrustedImageUrl(rawUrl) {
  const cleaned = sanitizeUrlInput(rawUrl);
  if (!cleaned || cleaned.startsWith('//')) return false;

  // Same-origin persisted AI-generated image served by our backend
  if (INTERNAL_GENERATED_IMAGE_PATH_RE.test(cleaned)) {
    return true;
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }

    // Same-origin absolute URL to /api/images/:id/content (when VITE_API_BASE_URL is configured)
    if (INTERNAL_GENERATED_IMAGE_PATH_RE.test(parsed.pathname)) {
      return true;
    }

    // Only allow HTTPS for trusted AI image-generation hosts
    if (parsed.protocol === 'https:' && TRUSTED_GENERATED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) {
      if (parsed.hostname.toLowerCase() === 'image.pollinations.ai') {
        return parsed.pathname.startsWith('/prompt/');
      }
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Normalizes LaTeX delimiters (`\[...\]` and `\(...\)`) into `$$...$$` and `$...$`
 * for remark-math, while strictly skipping fenced code blocks and inline code spans.
 * Safe for partial/streaming Markdown (unclosed code fences or incomplete math).
 */
export function normalizeMathDelimiters(markdown) {
  if (typeof markdown !== 'string' || markdown.length === 0) return '';
  if (!markdown.includes('\\(') && !markdown.includes('\\[')) {
    return markdown;
  }

  const lines = markdown.split('\n');
  const outputLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let textBuffer = [];

  const convertInlineSegment = (segment) => {
    // Convert display math \[ ... \] -> \n$$\n...\n$$\n
    let converted = segment.replace(/\\\[([\s\S]*?)\\\]/g, (_match, expr) => {
      const trimmed = expr.trim();
      return `\n$$\n${trimmed}\n$$\n`;
    });

    // Convert inline math \( ... \) -> $...$
    converted = converted.replace(/\\\(([\s\S]*?)\\\)/g, (_match, expr) => {
      const trimmed = expr.trim();
      return `$${trimmed}$`;
    });

    return converted;
  };

  const flushTextBuffer = () => {
    if (textBuffer.length === 0) return;
    const block = textBuffer.join('\n');
    textBuffer = [];

    // Split around inline code spans (`...` or ``...``) so code is never altered
    const parts = block.split(/(`+[^`]*?`+)/g);
    const transformed = parts
      .map((part, idx) => (idx % 2 === 1 ? part : convertInlineSegment(part)))
      .join('');

    outputLines.push(transformed);
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (!inFence && fenceMatch) {
      flushTextBuffer();
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLength = fenceMatch[1].length;
      outputLines.push(line);
      continue;
    }

    if (inFence) {
      outputLines.push(line);
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLength},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }

    textBuffer.push(line);
  }

  flushTextBuffer();
  return outputLines.join('\n');
}

/**
 * Centralized rehype-sanitize schema.
 * Runs BEFORE rehype-katex and rehype-highlight:
 * - Blocks all script/iframe/object/embed/style/form/event-handler vectors.
 * - Restricts link/image protocols to http and https only.
 * - Preserves language-* classes for syntax highlighting and math-inline/math-display classes for KaTeX.
 */
export const MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https'],
    src: ['http', 'https']
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code || []),
      ['className', /^language-[a-z0-9_+-]+$/i, 'math-inline', 'math-display']
    ],
    span: [
      ...(defaultSchema.attributes?.span || []),
      ['className', 'math-inline', 'math-display']
    ],
    div: [
      ...(defaultSchema.attributes?.div || []),
      ['className', 'math-display']
    ]
  }
};

/**
 * Safe KaTeX configuration:
 * - throwOnError: false prevents crashes on malformed or incomplete streaming LaTeX.
 * - strict: false avoids noisy warnings on non-standard LLM LaTeX.
 * - trust: false disables unsafe LaTeX commands (\href{javascript:...}, \htmlStyle, etc.).
 * - maxExpand: 100 protects against macro-expansion DoS payloads.
 */
export const KATEX_OPTIONS = {
  throwOnError: false,
  strict: false,
  trust: false,
  maxExpand: 100
};

/**
 * Safe rehype-highlight configuration:
 * - detect: false avoids misclassifying plain text blocks without an explicit language.
 * - ignoreMissing: true gracefully falls back to plain code for unknown language tags.
 */
export const HIGHLIGHT_OPTIONS = {
  detect: false,
  ignoreMissing: true
};

/**
 * Extracts exact plain text from React children (including syntax-highlighted spans)
 * so the code block Copy button always copies clean source code.
 */
export function extractTextFromChildren(children) {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(extractTextFromChildren).join('');
  }
  if (children && typeof children === 'object' && children.props) {
    return extractTextFromChildren(children.props.children);
  }
  return '';
}

/**
 * Extracts a normalized language label from a code element's className (e.g. "hljs language-python").
 */
export function extractCodeLanguage(className = '') {
  if (typeof className !== 'string') return '';
  const match = className.match(/language-([a-z0-9_+-]+)/i);
  return match ? match[1].toLowerCase() : '';
}
