export function ImageLightboxModal({ isOpen, imageData, onClose }) {
  if (!isOpen || !imageData) return null;

  const handleDownload = async () => {
    try {
      const res = await fetch(imageData.url);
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
      window.open(imageData.url, '_blank');
    }
  };

  return (
    <div className="lightbox-modal-overlay" onClick={onClose}>
      <div className="lightbox-modal-container" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-header">
          <div className="lightbox-title-box">
            <span className="lightbox-icon">🎨</span>
            <span className="lightbox-title">{imageData.title || 'AI Generated Image'}</span>
          </div>
          <div className="lightbox-header-actions">
            <button type="button" className="btn-lightbox-action" onClick={handleDownload} title="Download Image">
              📥 Download
            </button>
            <a href={imageData.url} target="_blank" rel="noreferrer" className="btn-lightbox-action" title="Open Link">
              🔗 External Link
            </a>
            <button type="button" className="btn-lightbox-close" onClick={onClose} title="Close">
              ✕
            </button>
          </div>
        </div>
        <div className="lightbox-body">
          <img src={imageData.url} alt={imageData.title} className="lightbox-main-img" />
        </div>
      </div>
    </div>
  );
}

export default ImageLightboxModal;
