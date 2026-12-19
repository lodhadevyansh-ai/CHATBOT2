import { Modal } from '../ui/Modal';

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
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="lightbox-modal-title"
      overlayClassName="lightbox-modal-overlay"
      containerClassName="lightbox-modal-container"
    >
      <div className="lightbox-header">
        <div className="lightbox-title-box">
          <span className="lightbox-icon" aria-hidden="true">🎨</span>
          <h2 id="lightbox-modal-title" className="lightbox-title">
            {imageData.title || 'AI Generated Image'}
          </h2>
        </div>
        <div className="lightbox-header-actions">
          <button type="button" className="btn-lightbox-action" onClick={handleDownload} title="Download Image">
            📥 Download
          </button>
          <a href={imageData.url} target="_blank" rel="noopener noreferrer" className="btn-lightbox-action" title="Open Link">
            🔗 External Link
          </a>
          <button
            type="button"
            className="btn-lightbox-close"
            onClick={onClose}
            title="Close"
            aria-label="Close image preview"
          >
            ✕
          </button>
        </div>
      </div>
      <div className="lightbox-body">
        <img src={imageData.url} alt={imageData.title || 'AI Generated Image'} className="lightbox-main-img" />
      </div>
    </Modal>
  );
}

export default ImageLightboxModal;
