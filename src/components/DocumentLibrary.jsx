import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api/client';
import { useToast } from '../hooks/useToast';
import { normalizeUiError } from '../utils/uiFeedback';
import { Modal } from './ui/Modal';
import { ClearIcon, PaperclipIcon } from './Icons';
import './DocumentLibrary.css';

const ACCEPTED_EXTENSIONS = '.pdf,.docx,.txt,.md,.markdown';
const PAGE_LIMIT = 20;

function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatStatusLabel(status) {
  switch (status) {
    case 'completed':
      return 'Completed';
    case 'processing':
      return 'Processing';
    case 'failed':
      return 'Failed';
    case 'uploaded':
    default:
      return 'Uploaded';
  }
}

export function DocumentLibrary({ isOpen, onClose, token, activeConversationId = null, onOpenAuth }) {
  const { showSuccess, showError, requestConfirm } = useToast();
  const [documents, setDocuments] = useState([]);
  const [docSearch, setDocSearch] = useState('');
  const [pagination, setPagination] = useState({
    page: 1,
    limit: PAGE_LIMIT,
    total: 0,
    totalPages: 0,
    hasMore: false
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [busyDocId, setBusyDocId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [quota, setQuota] = useState(null);
  const [ocrStatus, setOcrStatus] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [uploadError, setUploadError] = useState(null);
  const [uploadNotice, setUploadNotice] = useState(null);
  const fileInputRef = useRef(null);

  const fetchOcrStatus = useCallback(async () => {
    if (!token) {
      setOcrStatus(null);
      return;
    }
    try {
      const data = await api.get('/api/documents/ocr-status', { token });
      setOcrStatus(data?.ocr || null);
    } catch {
      // Non-fatal OCR status refresh failure
    }
  }, [token]);

  const fetchQuota = useCallback(async () => {
    if (!token) {
      setQuota(null);
      return;
    }
    try {
      const data = await api.get('/api/documents/quota', { token });
      setQuota(data?.quota || null);
    } catch {
      // Non-fatal quota display refresh failure
    }
  }, [token]);

  const fetchDocuments = useCallback(
    async (page = 1) => {
      if (!token) {
        setDocuments([]);
        setPagination({ page: 1, limit: PAGE_LIMIT, total: 0, totalPages: 0, hasMore: false });
        return;
      }

      setIsLoading(true);
      setLoadError(null);
      try {
        const data = await api.get(`/api/documents?page=${page}&limit=${PAGE_LIMIT}`, { token });
        setDocuments(Array.isArray(data?.documents) ? data.documents : []);
        setPagination(
          data?.pagination || {
            page,
            limit: PAGE_LIMIT,
            total: Array.isArray(data?.documents) ? data.documents.length : 0,
            totalPages: 1,
            hasMore: false
          }
        );
      } catch (err) {
        setLoadError(err?.message || 'Unable to load documents.');
      } finally {
        setIsLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    if (isOpen && token) {
      setUploadError(null);
      setUploadNotice(null);
      setConfirmDeleteId(null);
      fetchDocuments(1);
      fetchQuota();
      fetchOcrStatus();
    }
  }, [isOpen, token, fetchDocuments, fetchQuota, fetchOcrStatus]);

  if (!isOpen) return null;

  const handleReprocess = async (doc) => {
    if (!token || !doc?.id || busyDocId || isUploading) return;
    setBusyDocId(doc.id);
    setConfirmDeleteId(null);
    setUploadError(null);
    setUploadNotice(null);
    try {
      const data = await api.post(`/api/documents/${encodeURIComponent(doc.id)}/reprocess`, undefined, { token });
      setUploadNotice(
        `Reprocessed "${doc.filename}" (${data?.document?.chunkCount ?? doc.chunkCount} chunks).`
      );
      await Promise.all([fetchDocuments(pagination.page), fetchQuota()]);
    } catch (err) {
      setUploadError(err?.message || `Failed to reprocess "${doc.filename}".`);
      await Promise.all([fetchDocuments(pagination.page), fetchQuota()]);
    } finally {
      setBusyDocId(null);
    }
  };

  const handleDelete = async (doc) => {
    if (!token || !doc?.id || busyDocId || isUploading) return;
    await requestConfirm({
      title: 'Delete Document',
      description: `Delete "${doc.filename}" and all of its indexed search chunks? This action cannot be undone.`,
      confirmLabel: 'Delete Document',
      destructive: true,
      onConfirm: async () => {
        setBusyDocId(doc.id);
        setUploadError(null);
        setUploadNotice(null);
        try {
          await api.delete(`/api/documents/${encodeURIComponent(doc.id)}`, { token });
          setConfirmDeleteId(null);
          setUploadNotice(`Deleted "${doc.filename}".`);
          showSuccess(`Deleted "${doc.filename}".`);
          const nextPage = documents.length === 1 && pagination.page > 1 ? pagination.page - 1 : pagination.page;
          await Promise.all([fetchDocuments(nextPage), fetchQuota()]);
        } catch (err) {
          const msg = normalizeUiError(err, 'Failed to delete document.');
          setUploadError(msg || 'Failed to delete document.');
          throw err;
        } finally {
          setBusyDocId(null);
        }
      }
    });
  };

  const handleFileChange = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file || !token) return;

    setIsUploading(true);
    setUploadError(null);
    setUploadNotice(null);

    try {
      const formData = new FormData();
      formData.append('file', file, file.name);

      const uploadUrl = activeConversationId
        ? `/api/documents?conversationId=${encodeURIComponent(activeConversationId)}`
        : '/api/documents';
      const data = await api.post(uploadUrl, formData, { token });

      const uploadedDoc = data?.document;
      const statusMsg =
        uploadedDoc?.status === 'indexed' || uploadedDoc?.status === 'ready'
          ? `Indexed "${uploadedDoc.filename}" (${uploadedDoc.chunkCount ?? 0} chunk${uploadedDoc.chunkCount === 1 ? '' : 's'}) and ready for retrieval.`
          : uploadedDoc?.status === 'failed'
            ? `Uploaded "${uploadedDoc.filename}", but processing failed.`
            : uploadedDoc
              ? `Uploaded "${uploadedDoc.filename}" (status: ${uploadedDoc.status || 'processing'}).`
              : 'Document uploaded.';
      setUploadNotice(statusMsg);
      if (uploadedDoc?.status === 'failed') {
        showError(statusMsg);
      } else {
        showSuccess(statusMsg);
      }
      await Promise.all([fetchDocuments(1), fetchQuota()]);
    } catch (err) {
      const msg = normalizeUiError(err, 'Failed to upload document.');
      setUploadError(msg || 'Failed to upload document.');
      if (msg) showError(msg);
      if (err?.status === 422 || err?.status === 500) {
        await Promise.all([fetchDocuments(1), fetchQuota()]);
      }
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="doclib-modal-title"
      describedBy="doclib-modal-subtitle"
      overlayClassName="doclib-overlay"
      containerClassName="doclib-modal"
    >
      <div className="doclib-header">
        <div>
          <h2 id="doclib-modal-title">Document Library</h2>
          <p id="doclib-modal-subtitle" className="doclib-subtitle">
            Upload PDF, DOCX, TXT, or Markdown files to extract, chunk, and index them.
          </p>
        </div>
        <button type="button" className="doclib-close-btn" onClick={onClose} title="Close" aria-label="Close document library">
          <ClearIcon size={18} />
        </button>
      </div>

        {!token ? (
          <div className="doclib-auth-notice">
            <p>Sign in to upload and view your personal document library.</p>
            {onOpenAuth && (
              <button
                type="button"
                className="doclib-btn-primary"
                onClick={() => {
                  onClose();
                  onOpenAuth();
                }}
              >
                Sign In
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="doclib-toolbar">
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_EXTENSIONS}
                onChange={handleFileChange}
                className="doclib-file-input"
                disabled={isUploading}
              />
              <button
                type="button"
                className="doclib-btn-primary"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploading}
              >
                <PaperclipIcon size={14} />
                <span>{isUploading ? 'Uploading & Processing...' : 'Upload Document'}</span>
              </button>
              <button
                type="button"
                className="doclib-btn-secondary"
                onClick={() => {
                  fetchDocuments(pagination.page);
                  fetchQuota();
                }}
                disabled={isLoading || isUploading || Boolean(busyDocId)}
              >
                {isLoading ? 'Refreshing...' : 'Refresh'}
              </button>
              <input
                type="search"
                className="doclib-search-input"
                aria-label="Filter documents by name or status"
                placeholder="Filter documents..."
                value={docSearch}
                onChange={(e) => setDocSearch(e.target.value)}
                style={{ flex: 1, minWidth: '140px', padding: '6px 10px', borderRadius: '8px', border: '1px solid var(--border-strong)', background: 'var(--bg-input)', color: 'var(--text-primary)', fontSize: '0.84rem' }}
              />
              <span className="doclib-count">
                {pagination.total} document{pagination.total === 1 ? '' : 's'}
              </span>
            </div>

            {quota && (
              <div className="doclib-quota-bar" aria-label="Document usage quota">
                <span>
                  Docs: {quota.documents?.used ?? 0}/{quota.documents?.limit ?? '—'}
                </span>
                <span>•</span>
                <span>
                  Storage: {formatFileSize(quota.storageBytes?.used ?? 0)} /{' '}
                  {formatFileSize(quota.storageBytes?.limit ?? 0)}
                </span>
                <span>•</span>
                <span>
                  Daily embeds: {quota.embeddingOpsToday?.used ?? 0}/{quota.embeddingOpsToday?.limit ?? '—'}
                </span>
                {ocrStatus && (
                  <>
                    <span>•</span>
                    <span
                      title={
                        ocrStatus.available
                          ? `Scanned PDF OCR ready (${ocrStatus.engine || 'tesseract'}${ocrStatus.engineVersion ? ` ${ocrStatus.engineVersion}` : ''})`
                          : ocrStatus.reason || 'Scanned PDF OCR is not available'
                      }
                    >
                      OCR: {ocrStatus.available ? 'Ready' : ocrStatus.enabled ? 'Unavailable' : 'Disabled'}
                    </span>
                  </>
                )}
              </div>
            )}

            {uploadNotice && (
              <div className="doclib-banner doclib-banner-success" role="status">
                {uploadNotice}
              </div>
            )}

            {uploadError && (
              <div className="doclib-banner doclib-banner-error" role="alert">
                {uploadError}
              </div>
            )}

            {loadError && (
              <div className="doclib-banner doclib-banner-error" role="alert">
                {loadError}
              </div>
            )}

            <div className="doclib-list">
              {isLoading && documents.length === 0 ? (
                <div className="doclib-empty">Loading documents...</div>
              ) : documents.length === 0 ? (
                <div className="doclib-empty">
                  No documents uploaded yet. Upload a PDF, DOCX, TXT, or MD file to get started.
                </div>
              ) : (
                documents
                  .filter((doc) => {
                    const q = docSearch.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      String(doc.filename || '').toLowerCase().includes(q) ||
                      String(doc.status || '').toLowerCase().includes(q)
                    );
                  })
                  .map((doc) => (
                  <div key={doc.id} className="doclib-item">
                    <div className="doclib-item-main">
                      <div className="doclib-item-title-row">
                        <span className="doclib-item-name" title={doc.filename}>
                          {doc.filename}
                        </span>
                        <span className={`doclib-status doclib-status-${doc.status || 'uploaded'}`}>
                          {formatStatusLabel(doc.status)}
                        </span>
                        {doc.ocr?.required && doc.ocr.status === 'completed' && (
                          <span
                            className="doclib-status doclib-status-completed"
                            title={`Extracted via ${doc.ocr.engine || 'OCR'}${doc.ocr.engineVersion ? ` (${doc.ocr.engineVersion})` : ''}`}
                          >
                            OCR: {doc.ocr.pageCount || 1} page{doc.ocr.pageCount === 1 ? '' : 's'}
                          </span>
                        )}
                        {doc.ocr?.required && doc.ocr.status === 'unavailable' && (
                          <span
                            className="doclib-status doclib-status-failed"
                            title={doc.ocr.error || 'Scanned PDF requires OCR, which is currently unavailable.'}
                          >
                            OCR Unavailable
                          </span>
                        )}
                        {doc.ocr?.required && doc.ocr.status === 'failed' && (
                          <span
                            className="doclib-status doclib-status-failed"
                            title={doc.ocr.error || 'OCR processing failed for scanned pages.'}
                          >
                            OCR Failed
                          </span>
                        )}
                      </div>
                      <div className="doclib-item-meta">
                        <span>{formatFileSize(doc.size)}</span>
                        <span>•</span>
                        <span>
                          {doc.chunkCount || 0} chunk{doc.chunkCount === 1 ? '' : 's'}
                        </span>
                        {typeof doc.pageCount === 'number' && doc.pageCount > 0 && (
                          <>
                            <span>•</span>
                            <span>
                              {doc.pageCount} page{doc.pageCount === 1 ? '' : 's'}
                            </span>
                          </>
                        )}
                      </div>
                      {doc.status === 'failed' && doc.error && (
                        <div className="doclib-item-error">{doc.error}</div>
                      )}
                      {doc.status === 'completed' && doc.error && (
                        <div className="doclib-item-error">{doc.error}</div>
                      )}
                      <div className="doclib-item-actions">
                        <button
                          type="button"
                          className="doclib-action-btn"
                          disabled={Boolean(busyDocId) || isUploading}
                          onClick={() => handleReprocess(doc)}
                        >
                          {busyDocId === doc.id ? 'Working...' : 'Reprocess'}
                        </button>
                        {confirmDeleteId === doc.id ? (
                          <>
                            <button
                              type="button"
                              className="doclib-action-btn doclib-action-danger"
                              disabled={Boolean(busyDocId) || isUploading}
                              onClick={() => handleDelete(doc)}
                            >
                              Confirm Delete
                            </button>
                            <button
                              type="button"
                              className="doclib-action-btn"
                              disabled={Boolean(busyDocId)}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="doclib-action-btn doclib-action-danger"
                            disabled={Boolean(busyDocId) || isUploading}
                            onClick={() => setConfirmDeleteId(doc.id)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            {pagination.totalPages > 1 && (
              <div className="doclib-pagination">
                <button
                  type="button"
                  className="doclib-btn-secondary"
                  disabled={pagination.page <= 1 || isLoading}
                  onClick={() => fetchDocuments(pagination.page - 1)}
                >
                  Previous
                </button>
                <span className="doclib-page-info">
                  Page {pagination.page} of {pagination.totalPages}
                </span>
                <button
                  type="button"
                  className="doclib-btn-secondary"
                  disabled={!pagination.hasMore || isLoading}
                  onClick={() => fetchDocuments(pagination.page + 1)}
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
    </Modal>
  );
}
