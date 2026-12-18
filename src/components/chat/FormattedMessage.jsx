import { memo, useMemo, useState, useCallback, isValidElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import './FormattedMessage.css';
import { GeneratedImageCard } from './GeneratedImageCard';
import {
  MARKDOWN_SANITIZE_SCHEMA,
  KATEX_OPTIONS,
  HIGHLIGHT_OPTIONS,
  isSafeExternalUrl,
  isTrustedImageUrl,
  normalizeMathDelimiters,
  extractTextFromChildren,
  extractCodeLanguage
} from '../../utils/markdownConfig';

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [
  [rehypeSanitize, MARKDOWN_SANITIZE_SCHEMA],
  [rehypeKatex, KATEX_OPTIONS],
  [rehypeHighlight, HIGHLIGHT_OPTIONS]
];

function CodeBlock({ children }) {
  const [copied, setCopied] = useState(false);

  const codeElement = isValidElement(children) ? children : null;
  const className = codeElement?.props?.className || '';
  const language = extractCodeLanguage(className);
  const rawCode = extractTextFromChildren(codeElement ? codeElement.props.children : children);
  const codeToCopy = rawCode.replace(/\n$/, '');

  const handleCopy = useCallback(async () => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(codeToCopy);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail gracefully
    }
  }, [codeToCopy]);

  return (
    <div className="ai-code-block">
      <div className="ai-code-header">
        <span className="code-lang">{language ? language.toUpperCase() : 'CODE'}</span>
        <button
          type="button"
          className={`btn-copy-code ${copied ? 'copied' : ''}`}
          onClick={handleCopy}
          aria-label="Copy code block"
        >
          {copied ? '✓ Copied' : '📋 Copy'}
        </button>
      </div>
      <pre className="ai-code-pre">{children}</pre>
    </div>
  );
}

function safeUrlTransform(url, key) {
  if (key === 'href') {
    return isSafeExternalUrl(url) ? url : '';
  }
  if (key === 'src') {
    return isTrustedImageUrl(url) ? url : '';
  }
  return '';
}

function FormattedMessageComponent({ text, onOpenLightbox }) {
  const normalizedText = useMemo(() => {
    if (typeof text !== 'string' || !text || text === '__loading__') return '';
    return normalizeMathDelimiters(text);
  }, [text]);

  const components = useMemo(
    () => ({
      h1: ({ children }) => <h1 className="md-heading md-h1">{children}</h1>,
      h2: ({ children }) => <h2 className="md-heading md-h2">{children}</h2>,
      h3: ({ children }) => <h3 className="md-heading md-h3">{children}</h3>,
      h4: ({ children }) => <h4 className="md-heading md-h4">{children}</h4>,
      h5: ({ children }) => <h5 className="md-heading md-h5">{children}</h5>,
      h6: ({ children }) => <h6 className="md-heading md-h6">{children}</h6>,

      p: ({ node, children }) => {
        const hasTrustedImage = Array.isArray(node?.children) && node.children.some(
          (child) =>
            child.type === 'element' &&
            child.tagName === 'img' &&
            isTrustedImageUrl(child.properties?.src)
        );
        if (hasTrustedImage) {
          return <div className="ai-paragraph paragraph-image-block">{children}</div>;
        }
        return <p className="ai-paragraph">{children}</p>;
      },

      ul: ({ children }) => <ul className="md-list md-ul">{children}</ul>,
      ol: ({ children }) => <ol className="md-list md-ol">{children}</ol>,
      li: ({ children }) => <li className="md-list-item">{children}</li>,

      blockquote: ({ children }) => <blockquote className="md-blockquote">{children}</blockquote>,
      hr: () => <hr className="md-hr" />,

      table: ({ children }) => (
        <div className="md-table-wrapper">
          <table className="md-table">{children}</table>
        </div>
      ),
      thead: ({ children }) => <thead className="md-thead">{children}</thead>,
      tbody: ({ children }) => <tbody className="md-tbody">{children}</tbody>,
      tr: ({ children }) => <tr className="md-tr">{children}</tr>,
      th: ({ children, style }) => (
        <th className="md-th" style={style}>
          {children}
        </th>
      ),
      td: ({ children, style }) => (
        <td className="md-td" style={style}>
          {children}
        </td>
      ),

      a: ({ href, children }) => {
        if (!isSafeExternalUrl(href)) {
          return <span className="md-unsafe-link">{children}</span>;
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {children}
          </a>
        );
      },

      img: ({ src, alt }) => {
        if (isTrustedImageUrl(src)) {
          return <GeneratedImageCard alt={alt} url={src} onOpenLightbox={onOpenLightbox} />;
        }
        return (
          <span
            className="md-blocked-image"
            role="note"
            title="Remote image blocked for privacy and security"
          >
            🖼️ Remote image blocked{alt ? `: ${alt}` : ''}
          </span>
        );
      },

      pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,

      code: ({ className, children, ...rest }) => {
        const isBlock = Boolean(className && /(?:language-|hljs)/.test(className));
        if (isBlock) {
          return (
            <code className={className} {...rest}>
              {children}
            </code>
          );
        }
        return (
          <code className="md-inline-code" {...rest}>
            {children}
          </code>
        );
      }
    }),
    [onOpenLightbox]
  );

  if (!text) return null;
  if (text === '__loading__') return <span className="loading-spinner"></span>;

  return (
    <div className="formatted-message-content">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={safeUrlTransform}
        components={components}
      >
        {normalizedText}
      </ReactMarkdown>
    </div>
  );
}

export const FormattedMessage = memo(FormattedMessageComponent);
export default FormattedMessage;
