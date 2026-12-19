import { useState } from 'react';
import { useToast } from '../hooks/useToast';
import { Modal } from './ui/Modal';
import './AIMemoryModal.css';
import { ClearIcon, TrashIcon } from './Icons';

export function AIMemoryModal({
  isOpen,
  onClose,
  memories = [],
  pendingMemories = [],
  pagination = { page: 1, limit: 10, total: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false },
  isLoadingMemories = false,
  mongoStatus = {},
  onAddMemory,
  onEditMemory,
  onDeleteMemory,
  onClearAllMemories,
  onPageChange,
  onConfirmPendingMemory,
  onRejectPendingMemory,
  confirmingMemoryId = null
}) {
  const { showSuccess, requestConfirm } = useToast();
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [newCategory, setNewCategory] = useState('fact');
  const [memorySearch, setMemorySearch] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editVal, setEditVal] = useState('');
  const [editCategory, setEditCategory] = useState('fact');
  const [savingEditId, setSavingEditId] = useState(null);
  const [editError, setEditError] = useState(null);

  if (!isOpen) return null;

  const handleStartEdit = (mem) => {
    setEditingId(mem.id);
    setEditVal(mem.value || '');
    setEditCategory(mem.category || 'fact');
    setEditError(null);
  };

  const handleCancelEdit = () => {
    if (savingEditId) return;
    setEditingId(null);
    setEditVal('');
    setEditCategory('fact');
    setEditError(null);
  };

  const handleSaveEdit = async (e, memId) => {
    e.preventDefault();
    if (savingEditId) return;
    const trimmed = editVal.trim();
    if (!trimmed) {
      setEditError('Memory value cannot be empty.');
      return;
    }
    if (trimmed.length > 500) {
      setEditError('Memory value must not exceed 500 characters.');
      return;
    }

    setSavingEditId(memId);
    setEditError(null);
    try {
      const result = onEditMemory ? await onEditMemory(memId, { value: trimmed, category: editCategory }) : { ok: false, error: 'Edit handler unavailable.' };
      if (result?.ok) {
        setEditingId(null);
        setEditVal('');
      } else {
        setEditError(result?.error || 'Failed to update memory.');
      }
    } catch {
      setEditError('Unexpected error while saving memory.');
    } finally {
      setSavingEditId(null);
    }
  };

  const handleAddSubmit = (e) => {
    e.preventDefault();
    if (!newKey.trim() || !newVal.trim()) return;

    if (onAddMemory) {
      onAddMemory({ key: newKey.trim(), value: newVal.trim(), category: newCategory });
    }

    setNewKey('');
    setNewVal('');
  };

  const isConnected = mongoStatus?.connected;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="memory-modal-title"
      overlayClassName="memory-modal-overlay"
      containerClassName="memory-modal-container"
    >
      <div className="memory-modal-header">
        <div className="memory-title-group">
          <h2 id="memory-modal-title" className="memory-modal-title">🧠 AI Memory</h2>
          <div className={`mongo-status-badge ${isConnected ? 'connected' : 'offline'}`} title={mongoStatus.statusMessage || ''}>
            <span className="status-dot-indicator"></span>
            <span>{isConnected ? 'MongoDB Connected' : 'Database Unavailable'}</span>
          </div>
        </div>
        <button type="button" className="memory-modal-close-btn" onClick={onClose} title="Close" aria-label="Close AI memory dialog">
          &times;
        </button>
      </div>

        <div className="memory-modal-body">
          <div className="memory-intro-banner">
            💡 <strong>How AI Memory Works:</strong> When you type personal statements (e.g. <em>&quot;My name is Devyansh&quot;</em>, <em>&quot;I live in Seattle&quot;</em>, <em>&quot;My favorite language is Python&quot;</em>), the chatbot automatically extracts and saves these facts in <strong>MongoDB</strong> so it can answer questions like <em>&quot;What&apos;s my name?&quot;</em> anytime later!
          </div>

          <form className="memory-add-form" onSubmit={handleAddSubmit}>
            <input
              type="text"
              className="memory-input-key"
              placeholder="Key (e.g. name, location)"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
              required
            />
            <input
              type="text"
              className="memory-input-val"
              placeholder="Value (e.g. Devyansh, Chicago)"
              value={newVal}
              onChange={(e) => setNewVal(e.target.value)}
              required
            />
            <select
              className="memory-select-category"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
            >
              <option value="identity">Identity</option>
              <option value="location">Location</option>
              <option value="preference">Preference</option>
              <option value="project">Project</option>
              <option value="fact">Fact</option>
              <option value="custom">Custom</option>
            </select>
            <button type="submit" className="btn-add-memory">
              + Add Memory
            </button>
          </form>

          {pendingMemories.length > 0 && (
            <div className="memory-pending-section">
              <div className="memory-section-header">
                <span className="memory-count-title">
                  Pending Confirmation ({pendingMemories.length})
                </span>
              </div>
              <div className="memory-items-grid">
                {pendingMemories.map((cand) => {
                  const isBusy = confirmingMemoryId === cand.id;
                  return (
                    <div key={cand.id} className="memory-card memory-card-pending">
                      <div className="memory-card-main">
                        <div className="memory-card-key-row">
                          <span className="memory-key-name">{cand.key}</span>
                          <span className="memory-category-tag">{cand.category || 'fact'}</span>
                        </div>
                        <div className="memory-val-text">{cand.value}</div>
                        {cand.conflictWith && (
                          <span className="memory-source-tag">
                            Replaces existing: &quot;{cand.conflictWith.existingValue}&quot;
                          </span>
                        )}
                        {cand.reason && <span className="memory-source-tag">{cand.reason}</span>}
                      </div>
                      <div className="memory-pending-actions">
                        <button
                          type="button"
                          className="btn-add-memory"
                          disabled={isBusy}
                          onClick={() => onConfirmPendingMemory && onConfirmPendingMemory(cand.id)}
                        >
                          {isBusy ? 'Saving...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          className="btn-delete-memory-item"
                          disabled={isBusy}
                          onClick={() => onRejectPendingMemory && onRejectPendingMemory(cand.id)}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="memory-list-section">
            <div className="memory-section-header">
              <span className="memory-count-title">
                Remembered Facts ({pagination?.total ?? memories.length})
              </span>
            </div>

            {isLoadingMemories ? (
              <div className="empty-memory-state">Loading memories...</div>
            ) : memories.length === 0 ? (
              <div className="empty-memory-state">
                🧠 No memories stored yet! Type something like <strong>&quot;My name is Devyansh&quot;</strong> in chat or add a fact manually above.
              </div>
            ) : (
              <>
              <div style={{ marginBottom: '10px' }}>
                <input
                  type="search"
                  className="memory-input-val"
                  style={{ width: '100%' }}
                  aria-label="Search stored memories"
                  placeholder="Filter memories by key, value, or category..."
                  value={memorySearch}
                  onChange={(e) => setMemorySearch(e.target.value)}
                />
              </div>
              <div className="memory-items-grid">
                {memories
                  .filter((m) => {
                    const q = memorySearch.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      String(m.key || '').toLowerCase().includes(q) ||
                      String(m.value || '').toLowerCase().includes(q) ||
                      String(m.category || '').toLowerCase().includes(q)
                    );
                  })
                  .map((m) => {
                  const isEditing = editingId === m.id;
                  const isSaving = savingEditId === m.id;
                  return (
                    <div key={m.id || m.key} className="memory-card">
                      <div className="memory-card-main">
                        <div className="memory-card-key-row">
                          <span className="memory-key-name">{m.key}</span>
                          <span className="memory-category-tag">{m.category || 'fact'}</span>
                        </div>
                        {isEditing ? (
                          <form className="memory-inline-edit-form" onSubmit={(e) => handleSaveEdit(e, m.id)}>
                            <input
                              type="text"
                              className="memory-input-val"
                              value={editVal}
                              onChange={(e) => setEditVal(e.target.value)}
                              disabled={isSaving}
                              maxLength={500}
                              aria-label={`Edit value for ${m.key}`}
                            />
                            <select
                              className="memory-select-category"
                              value={editCategory}
                              onChange={(e) => setEditCategory(e.target.value)}
                              disabled={isSaving}
                              aria-label={`Edit category for ${m.key}`}
                            >
                              <option value="identity">Identity</option>
                              <option value="location">Location</option>
                              <option value="preference">Preference</option>
                              <option value="project">Project</option>
                              <option value="fact">Fact</option>
                              <option value="custom">Custom</option>
                            </select>
                            {editError && <div className="memory-edit-error">{editError}</div>}
                            <div className="memory-inline-edit-actions">
                              <button type="submit" className="btn-add-memory" disabled={isSaving}>
                                {isSaving ? 'Saving...' : 'Save'}
                              </button>
                              <button
                                type="button"
                                className="btn-delete-memory-item"
                                onClick={handleCancelEdit}
                                disabled={isSaving}
                              >
                                Cancel
                              </button>
                            </div>
                          </form>
                        ) : (
                          <>
                            <div className="memory-val-text">{m.value}</div>
                            <span className="memory-source-tag">
                              Source: {m.source || 'extracted'}
                              {typeof m.confidence === 'number' ? ` · Confidence: ${Math.round(m.confidence * 100)}%` : ''}
                              {m.lastUsedAt ? ` · Last used: ${new Date(m.lastUsedAt).toLocaleDateString()}` : ''}
                            </span>
                          </>
                        )}
                      </div>
                      {!isEditing && (
                        <div className="memory-card-actions">
                          {m.id && onEditMemory && (
                            <button
                              type="button"
                              className="btn-edit-memory-item"
                              onClick={() => handleStartEdit(m)}
                              title="Edit Memory"
                            >
                              Edit
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-delete-memory-item"
                            onClick={() =>
                              requestConfirm({
                                title: 'Delete Memory',
                                description: `Delete memory "${m.key}"? This action cannot be undone.`,
                                confirmLabel: 'Delete Memory',
                                destructive: true,
                                onConfirm: async () => {
                                  if (onDeleteMemory) {
                                    await onDeleteMemory(m.id || m.key);
                                    showSuccess(`Memory "${m.key}" deleted.`);
                                  }
                                }
                              })
                            }
                            title="Delete Memory"
                          >
                            <TrashIcon size={14} />
                            <span>Delete</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              </>
            )}

            {pagination && pagination.totalPages > 1 && (
              <div className="memory-pagination-bar">
                <button
                  type="button"
                  className="btn-memory-page"
                  disabled={!pagination.hasPrevPage || isLoadingMemories}
                  onClick={() => onPageChange && onPageChange(pagination.page - 1)}
                >
                  Previous
                </button>
                <span className="memory-pagination-info">
                  Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
                </span>
                <button
                  type="button"
                  className="btn-memory-page"
                  disabled={!pagination.hasNextPage || isLoadingMemories}
                  onClick={() => onPageChange && onPageChange(pagination.page + 1)}
                >
                  Next
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="memory-modal-footer">
          {memories.length > 0 && (
            <button
              type="button"
              className="btn-clear-all-memory"
              onClick={() =>
                requestConfirm({
                  title: 'Clear All Memories',
                  description: 'Delete all stored memories for your account? This action cannot be undone.',
                  confirmLabel: 'Clear All',
                  destructive: true,
                  onConfirm: async () => {
                    if (onClearAllMemories) {
                      await onClearAllMemories();
                      showSuccess('All memories cleared.');
                    }
                  }
                })
              }
            >
              <ClearIcon size={14} />
              <span>Clear All Memory</span>
            </button>
          )}
          <button type="button" className="btn-done-modal" onClick={onClose}>
            Done
          </button>
        </div>
    </Modal>
  );
}
