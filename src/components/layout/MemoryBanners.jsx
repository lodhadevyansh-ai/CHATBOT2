export function MemoryBanners({
  token,
  memoryToast,
  pendingMemories = [],
  pendingMemoryError = null,
  confirmingMemoryId = null,
  onOpenMemoryModal,
  onConfirmPendingMemory,
  onRejectPendingMemory
}) {
  return (
    <>
      {memoryToast && (
        <div className="memory-toast-banner" role="status" aria-live="polite">
          <span>{memoryToast}</span>
          <button type="button" className="btn-view-memory-toast" onClick={onOpenMemoryModal}>
            View Memory 🧠
          </button>
        </div>
      )}

      {token && pendingMemories.length > 0 && (
        <div className="pending-memory-banner" role="status">
          <div className="pending-memory-banner-text">
            <strong>🧠 Confirm memory?</strong>{' '}
            Save <code>{pendingMemories[0].key}</code> = &quot;{pendingMemories[0].value}&quot;
            {pendingMemories[0].conflictWith
              ? ` (replaces "${pendingMemories[0].conflictWith.existingValue}")`
              : ''}
            {pendingMemoryError && (
              <span className="pending-memory-error"> — {pendingMemoryError}</span>
            )}
          </div>
          <div className="pending-memory-banner-actions">
            <button
              type="button"
              className="btn-confirm-pending"
              disabled={confirmingMemoryId === pendingMemories[0].id}
              onClick={() => onConfirmPendingMemory(pendingMemories[0].id)}
            >
              {confirmingMemoryId === pendingMemories[0].id ? 'Saving...' : 'Confirm'}
            </button>
            <button
              type="button"
              className="btn-reject-pending"
              disabled={confirmingMemoryId === pendingMemories[0].id}
              onClick={() => onRejectPendingMemory(pendingMemories[0].id)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export default MemoryBanners;
