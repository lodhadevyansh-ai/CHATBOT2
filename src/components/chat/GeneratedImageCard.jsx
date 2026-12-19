import { useState } from 'react';

export function GeneratedImageCard({ alt, url, onOpenLightbox }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleDownload = async () => {
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `ai-generated-image-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch {
      window.open(url, '_blank');
    }
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="generated-image-card">
      <div className="generated-image-card-header">
        <span className="img-badge font-emoji">🎨 AI Generated Image</span>
        <span className="img-hd-badge">1024x1024 HD</span>
      </div>

      <div
        className="generated-image-frame"
        role="button"
        tabIndex={0}
        aria-label={`Open fullscreen preview of ${alt || 'AI Generated Image'}`}
        onClick={() => onOpenLightbox && onOpenLightbox(url, alt)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (onOpenLightbox) onOpenLightbox(url, alt);
          }
        }}
      >
        {loading && !error && (
          <div className="image-loading-skeleton">
            <div className="skeleton-spinner"></div>
            <span>Generating & loading high-res AI image...</span>
          </div>
        )}

        {error ? (
          <div className="image-error-box">
            <span>⚠️ Failed to load image preview. Click to view image link.</span>
            <a href={url} target="_blank" rel="noreferrer" className="btn-retry-image">
              Open Image Link ➔
            </a>
          </div>
        ) : (
          <img
            src={url}
            alt={alt || 'AI Generated Image'}
            className={`generated-img-element ${loading ? 'hidden' : 'visible'}`}
            onLoad={() => setLoading(false)}
            onError={() => {
              setLoading(false);
              setError(true);
            }}
          />
        )}

        {!loading && !error && (
          <div className="img-hover-overlay">
            <span>🔍 Click for Fullscreen Lightbox</span>
          </div>
        )}
      </div>

      <div className="generated-image-card-footer">
        <button
          type="button"
          className="img-action-btn primary"
          onClick={() => onOpenLightbox && onOpenLightbox(url, alt)}
          title="Open in fullscreen view"
        >
          🔍 Lightbox
        </button>

        <button
          type="button"
          className="img-action-btn"
          onClick={handleDownload}
          title="Download image file to PC"
        >
          📥 Download
        </button>

        <button
          type="button"
          className="img-action-btn"
          onClick={handleCopy}
          title="Copy direct image link"
        >
          {copied ? '✓ Copied' : '🔗 Copy Link'}
        </button>
      </div>
    </div>
  );
}

export default GeneratedImageCard;
