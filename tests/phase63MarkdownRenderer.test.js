import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import {
  MARKDOWN_SANITIZE_SCHEMA,
  KATEX_OPTIONS,
  HIGHLIGHT_OPTIONS,
  isSafeExternalUrl,
  isTrustedImageUrl,
  normalizeMathDelimiters,
  extractTextFromChildren,
  extractCodeLanguage
} from '../src/utils/markdownConfig.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

/**
 * Renders Markdown using the exact same plugin stack, schema, urlTransform,
 * and security policies configured in FormattedMessage.jsx.
 */
function renderSecureMarkdown(markdown) {
  const normalized = normalizeMathDelimiters(markdown);
  const el = React.createElement(
    ReactMarkdown,
    {
      remarkPlugins: [remarkGfm, remarkMath],
      rehypePlugins: [
        [rehypeSanitize, MARKDOWN_SANITIZE_SCHEMA],
        [rehypeKatex, KATEX_OPTIONS],
        [rehypeHighlight, HIGHLIGHT_OPTIONS]
      ],
      urlTransform: (url, key) => {
        if (key === 'href') return isSafeExternalUrl(url) ? url : '';
        if (key === 'src') return isTrustedImageUrl(url) ? url : '';
        return '';
      },
      components: {
        a: ({ href, children }) =>
          isSafeExternalUrl(href)
            ? React.createElement('a', { href, target: '_blank', rel: 'noopener noreferrer', className: 'md-link' }, children)
            : React.createElement('span', { className: 'md-unsafe-link' }, children),
        img: ({ src, alt }) =>
          isTrustedImageUrl(src)
            ? React.createElement('div', { className: 'generated-image-card', 'data-trusted-src': src }, alt || 'AI Generated Image')
            : React.createElement('span', { className: 'md-blocked-image', role: 'note' }, `Remote image blocked${alt ? `: ${alt}` : ''}`),
        table: ({ children }) =>
          React.createElement('div', { className: 'md-table-wrapper' }, React.createElement('table', { className: 'md-table' }, children))
      }
    },
    normalized
  );
  return renderToStaticMarkup(el);
}

describe('Phase 6.3 — URL & Image Security Helpers', () => {
  it('allows only http and https external URLs', () => {
    assert.equal(isSafeExternalUrl('https://example.com/docs?q=1#top'), true);
    assert.equal(isSafeExternalUrl('http://localhost:5000/health'), true);
    assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
    assert.equal(isSafeExternalUrl('JaVaScRiPt:alert(1)'), false);
    assert.equal(isSafeExternalUrl('java\tscript:alert(1)'), false);
    assert.equal(isSafeExternalUrl('data:text/html,<script>alert(1)</script>'), false);
    assert.equal(isSafeExternalUrl('vbscript:msgbox(1)'), false);
    assert.equal(isSafeExternalUrl('//evil.example.com/phish'), false);
    assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
    assert.equal(isSafeExternalUrl(''), false);
  });

  it('blocks arbitrary remote images while preserving trusted generated images', () => {
    // Trusted persisted GridFS generated image
    assert.equal(isTrustedImageUrl('/api/images/67a1b2c3d4e5f6a7b8c9d0e1/content'), true);
    assert.equal(isTrustedImageUrl('http://localhost:5000/api/images/abc_123/content'), true);
    // Trusted fallback AI image generators from imageService.js
    assert.equal(isTrustedImageUrl('https://image.pollinations.ai/prompt/sunset?width=1024'), true);
    assert.equal(isTrustedImageUrl('https://oaidalleapiprodscus.blob.core.windows.net/private/img.png'), true);

    // Blocked untrusted remote images & tracking pixels
    assert.equal(isTrustedImageUrl('https://tracker.evil.com/pixel.gif'), false);
    assert.equal(isTrustedImageUrl('https://example.com/image.png'), false);
    assert.equal(isTrustedImageUrl('http://image.pollinations.ai/prompt/http-not-https'), false);
    assert.equal(isTrustedImageUrl('https://image.pollinations.ai/other/path'), false);
    assert.equal(isTrustedImageUrl('data:image/svg+xml,<svg onload=alert(1)>'), false);
    assert.equal(isTrustedImageUrl('javascript:alert(1)'), false);
    assert.equal(isTrustedImageUrl('//evil.com/x.png'), false);
  });

  it('normalizes LaTeX delimiters outside code blocks and inline code', () => {
    const input = [
      'Inline: \\(O(n \\log n)\\) and block:',
      '\\[E = mc^2\\]',
      'Inline code `\\(not math\\)` stays untouched.',
      '```python',
      'x = "\\(not math in fence\\)"',
      'y = "\\[also untouched\\]"',
      '```'
    ].join('\n');

    const out = normalizeMathDelimiters(input);
    assert.ok(out.includes('$O(n \\log n)$'));
    assert.ok(out.includes('$$\nE = mc^2\n$$'));
    assert.ok(out.includes('`\\(not math\\)`'));
    assert.ok(out.includes('x = "\\(not math in fence\\)"'));
    assert.ok(out.includes('y = "\\[also untouched\\]"'));
  });

  it('extracts plain text from nested React code children and detects language', () => {
    const nested = [
      React.createElement('span', { className: 'hljs-keyword', key: '1' }, 'const'),
      ' x = ',
      React.createElement('span', { className: 'hljs-number', key: '2' }, '42'),
      ';'
    ];
    assert.equal(extractTextFromChildren(nested), 'const x = 42;');
    assert.equal(extractCodeLanguage('hljs language-cpp'), 'cpp');
    assert.equal(extractCodeLanguage('language-python'), 'python');
    assert.equal(extractCodeLanguage(''), '');
  });
});

describe('Phase 6.3 — GFM Markdown Rendering', () => {
  it('renders headings, emphasis, lists, nested lists, blockquotes, hr, inline code, and safe links', () => {
    const md = [
      '# Heading 1',
      '## Heading 2',
      '### Heading 3',
      '',
      'This has **bold**, *italic*, ~~strike~~, and `inlineCode()`.',
      '',
      '- Item A',
      '  - Nested A1',
      '- Item B',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Quoted insight',
      '',
      '---',
      '',
      'Visit [Example Docs](https://example.com/docs).'
    ].join('\n');

    const html = renderSecureMarkdown(md);
    assert.ok(html.includes('<h1>Heading 1</h1>'));
    assert.ok(html.includes('<h2>Heading 2</h2>'));
    assert.ok(html.includes('<h3>Heading 3</h3>'));
    assert.ok(html.includes('<strong>bold</strong>'));
    assert.ok(html.includes('<em>italic</em>'));
    assert.ok(html.includes('<del>strike</del>'));
    assert.ok(html.includes('<code>inlineCode()</code>'));
    assert.ok(html.includes('<ul>') && html.includes('<li>Nested A1</li>'));
    assert.ok(html.includes('<ol>') && html.includes('<li>Step two</li>'));
    assert.ok(html.includes('<blockquote>'));
    assert.ok(html.includes('<hr/>'));
    assert.ok(html.includes('href="https://example.com/docs"'));
    assert.ok(html.includes('target="_blank"'));
    assert.ok(html.includes('rel="noopener noreferrer"'));
  });

  it('renders GFM tables inside a scrollable wrapper with aligned headers and cells', () => {
    const md = [
      '| Algorithm | Time | Space |',
      '| :--- | :---: | ---: |',
      '| Binary Search | O(log n) | O(1) |',
      '| Merge Sort | O(n log n) | O(n) |'
    ].join('\n');

    const html = renderSecureMarkdown(md);
    assert.ok(html.includes('class="md-table-wrapper"'));
    assert.ok(html.includes('<table class="md-table">'));
    assert.ok(html.includes('<thead'));
    assert.ok(html.includes('Binary Search'));
    assert.ok(html.includes('Merge Sort'));
  });
});

describe('Phase 6.3 — Syntax Highlighting', () => {
  it('highlights C++, Python, JavaScript, and JSON code blocks and preserves indentation', () => {
    const md = [
      '```cpp',
      '#include <iostream>',
      'int main() {',
      '    return 0;',
      '}',
      '```',
      '',
      '```python',
      'def greet(name):',
      '    return f"Hello {name}"',
      '```',
      '',
      '```javascript',
      'const add = (a, b) => a + b;',
      '```',
      '',
      '```json',
      '{"ok": true, "count": 3}',
      '```'
    ].join('\n');

    const html = renderSecureMarkdown(md);
    const plainText = html.replace(/<[^>]+>/g, '');
    assert.ok(html.includes('hljs-keyword'), 'Expected highlighted keywords');
    assert.ok(html.includes('hljs-string'), 'Expected highlighted strings');
    assert.ok(html.includes('hljs-number'), 'Expected highlighted numbers');
    assert.ok(plainText.includes('    return 0;'), 'Expected indentation preserved');
    assert.ok(html.includes('language-cpp'));
    assert.ok(html.includes('language-python'));
    assert.ok(html.includes('language-javascript'));
    assert.ok(html.includes('language-json'));
  });

  it('falls back gracefully for unknown language tags without crashing', () => {
    const md = '```unknownlangxyz\nhello world\n```';
    const html = renderSecureMarkdown(md);
    assert.ok(html.includes('hello world'));
  });
});

describe('Phase 6.3 — LaTeX Mathematical Expressions (KaTeX)', () => {
  it('renders inline and block LaTeX using both $/$$ and \\(...\\)/\\[...\\] syntax', () => {
    const md = [
      'Complexity is \\(O(n \\log n)\\) and quadratic is $ax^2 + bx + c = 0$.',
      '',
      '\\[\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\\]',
      '',
      '$$E = mc^2$$'
    ].join('\n');

    const html = renderSecureMarkdown(md);
    assert.ok(html.includes('class="katex"'), 'Expected KaTeX inline markup');
    assert.ok(html.includes('class="katex-display"'), 'Expected KaTeX block display markup');
    assert.ok(html.includes('katex-mathml') || html.includes('katex-html'));
  });

  it('handles malformed LaTeX gracefully without throwing', () => {
    const md = 'Broken math: $$\\frac{1}{$$ and $\\unknowncommand{x}$.';
    assert.doesNotThrow(() => {
      const html = renderSecureMarkdown(md);
      assert.ok(html.length > 0);
    });
  });
});

describe('Phase 6.3 — XSS & Remote Image Protection', () => {
  it('blocks script tags, event handlers, iframes, svgs, and javascript: links', () => {
    const xssPayloads = [
      '<script>alert("xss")</script>',
      '<img src=x onerror=alert(1)>',
      '[Click me](javascript:alert(1))',
      '[Encoded](JaVaScRiPt:alert(1))',
      '[Data](data:text/html,<script>alert(1)</script>)',
      '<svg onload=alert(1)></svg>',
      '<iframe src="https://evil.com/embed"></iframe>',
      '<a href="javascript:alert(1)" onclick="alert(2)">bad</a>'
    ].join('\n\n');

    const html = renderSecureMarkdown(xssPayloads);
    assert.ok(!/<script\b/i.test(html), 'Must never render <script> elements');
    assert.ok(!/<iframe\b/i.test(html), 'Must never render <iframe> elements');
    assert.ok(!/<svg\b/i.test(html), 'Must never render raw <svg> elements');
    assert.ok(!/\bonerror\s*=/i.test(html), 'Must never render onerror handlers');
    assert.ok(!/\bonload\s*=/i.test(html), 'Must never render onload handlers');
    assert.ok(!/\bonclick\s*=/i.test(html), 'Must never render onclick handlers');
    assert.ok(!/href\s*=\s*"javascript:/i.test(html), 'Must never render javascript: href');
    assert.ok(!/href\s*=\s*"data:/i.test(html), 'Must never render data: href');
    assert.ok(html.includes('class="md-unsafe-link"'), 'Unsafe markdown links should degrade to plain text spans');
  });

  it('blocks arbitrary remote images while rendering trusted generated images', () => {
    const md = [
      '![Tracking Pixel](https://evil.tracker.example/1x1.gif)',
      '',
      '![AI Generated Image: Sunset](/api/images/67a1b2c3d4e5f6a7b8c9d0e1/content)'
    ].join('\n');

    const html = renderSecureMarkdown(md);
    assert.ok(!html.includes('evil.tracker.example'), 'Blocked remote image URL must not appear in rendered DOM');
    assert.ok(html.includes('class="md-blocked-image"'), 'Blocked image should show safe placeholder');
    assert.ok(html.includes('Remote image blocked: Tracking Pixel'));
    assert.ok(html.includes('data-trusted-src="/api/images/67a1b2c3d4e5f6a7b8c9d0e1/content"'));
  });
});

describe('Phase 6.3 — Streaming Resilience & Component Safety Invariants', () => {
  it('renders partial streaming Markdown, incomplete fences, incomplete tables, and incomplete math safely', () => {
    const chunks = [
      '# Streaming Title\n\nHere is some **partial',
      '```python\ndef compute(x):\n    return x * 2',
      '| Col1 | Col2 |\n| --- |',
      'Formula in progress: $$\\frac{a+b}{'
    ];

    for (const partial of chunks) {
      assert.doesNotThrow(() => {
        const html = renderSecureMarkdown(partial);
        assert.ok(typeof html === 'string' && html.length > 0);
      });
    }
  });

  it('FormattedMessage.jsx enforces secure renderer invariants without dangerouslySetInnerHTML or rehype-raw', () => {
    const src = fs.readFileSync(
      path.join(projectRoot, 'src', 'components', 'chat', 'FormattedMessage.jsx'),
      'utf8'
    );
    assert.ok(!src.includes('dangerouslySetInnerHTML'), 'Must not use dangerouslySetInnerHTML');
    assert.ok(!src.includes('rehype-raw'), 'Must not enable raw HTML parsing via rehype-raw');
    assert.ok(src.includes('rehypeSanitize'), 'Must apply rehype-sanitize');
    assert.ok(src.includes('rehypeKatex'), 'Must apply rehype-katex');
    assert.ok(src.includes('rehypeHighlight'), 'Must apply rehype-highlight');
    assert.ok(src.includes('rel="noopener noreferrer"'), 'Links must enforce rel="noopener noreferrer"');
    assert.ok(src.includes('memo('), 'FormattedMessage should be memoized with React.memo');
    assert.ok(src.includes("katex/dist/katex.min.css"), 'KaTeX stylesheet must be imported');
  });
});
