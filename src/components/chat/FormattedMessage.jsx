import { GeneratedImageCard } from './GeneratedImageCard';

function formatBold(str) {
  if (typeof str !== 'string') return str;
  const parts = str.split(/(\*\*.*?\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    return part;
  });
}

export function FormattedMessage({ text, onOpenLightbox }) {
  if (!text) return null;
  if (text === '__loading__') return <span className="loading-spinner"></span>;

  const parts = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className="formatted-message-content">
      {parts.map((part, index) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const firstLineEnd = part.indexOf('\n');
          const lang = part.substring(3, firstLineEnd > 0 ? firstLineEnd : 3).trim();
          const code = firstLineEnd > 0 ? part.substring(firstLineEnd + 1, part.length - 3) : part.substring(3, part.length - 3);

          return (
            <div key={index} className="ai-code-block">
              <div className="ai-code-header">
                <span className="code-lang">{lang || 'CODE'}</span>
                <button
                  type="button"
                  className="btn-copy-code"
                  onClick={() => navigator.clipboard?.writeText(code.trim())}
                >
                  📋 Copy
                </button>
              </div>
              <pre className="ai-code-pre">
                <code>{code.trim()}</code>
              </pre>
            </div>
          );
        }

        const paragraphs = part.split('\n\n');
        return (
          <div key={index} className="text-segment">
            {paragraphs.map((p, pIdx) => {
              if (!p.trim()) return null;

              const imgMatch = p.match(/!\[(.*?)\]\((.*?)\)/);
              if (imgMatch) {
                const alt = imgMatch[1];
                const url = imgMatch[2];
                const beforeText = p.substring(0, imgMatch.index).trim();
                const afterText = p.substring(imgMatch.index + imgMatch[0].length).trim();

                return (
                  <div key={pIdx} className="paragraph-image-block">
                    {beforeText && <p className="ai-paragraph">{formatBold(beforeText)}</p>}
                    <GeneratedImageCard alt={alt} url={url} onOpenLightbox={onOpenLightbox} />
                    {afterText && <p className="ai-paragraph">{formatBold(afterText)}</p>}
                  </div>
                );
              }

              if (p.startsWith('### ')) {
                return <h4 key={pIdx} className="ai-heading">{formatBold(p.substring(4))}</h4>;
              }
              if (p.startsWith('## ')) {
                return <h3 key={pIdx} className="ai-heading">{formatBold(p.substring(3))}</h3>;
              }
              if (p.startsWith('# ')) {
                return <h2 key={pIdx} className="ai-heading">{formatBold(p.substring(2))}</h2>;
              }

              const lines = p.split('\n');
              return (
                <p key={pIdx} className="ai-paragraph">
                  {lines.map((line, lIdx) => (
                    <span key={lIdx}>
                      {formatBold(line)}
                      {lIdx < lines.length - 1 && <br />}
                    </span>
                  ))}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export default FormattedMessage;
