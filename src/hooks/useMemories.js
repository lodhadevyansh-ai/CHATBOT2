import { useState, useEffect, useCallback } from 'react';
import { api } from '../api/client';

const DEFAULT_PAGINATION = {
  page: 1,
  limit: 10,
  total: 0,
  totalPages: 0,
  hasNextPage: false,
  hasPrevPage: false
};

export function useMemories({ token, user } = {}) {
  const [memories, setMemories] = useState([]);
  const [memoryPagination, setMemoryPagination] = useState(DEFAULT_PAGINATION);
  const [isLoadingMemories, setIsLoadingMemories] = useState(false);
  const [pendingMemories, setPendingMemories] = useState([]);
  const [confirmingMemoryId, setConfirmingMemoryId] = useState(null);
  const [pendingMemoryError, setPendingMemoryError] = useState(null);
  const [mongoStatus, setMongoStatus] = useState({});
  const [memoryToast, setMemoryToast] = useState(null);

  const fetchMemories = useCallback(
    async (pageOverride = null, limitOverride = null) => {
      if (!token) {
        setMemories([]);
        setPendingMemories([]);
        setMemoryPagination(DEFAULT_PAGINATION);
        return;
      }
      const targetPage = pageOverride ?? memoryPagination.page ?? 1;
      const targetLimit = limitOverride ?? memoryPagination.limit ?? 10;
      setIsLoadingMemories(true);
      try {
        const data = await api.get(
          `/api/chat/memory?page=${encodeURIComponent(targetPage)}&limit=${encodeURIComponent(targetLimit)}`,
          { token }
        );
        setMemories(data?.memories || []);
        if (data?.pagination) setMemoryPagination(data.pagination);
        if (Array.isArray(data?.pendingMemories)) setPendingMemories(data.pendingMemories);
        setMongoStatus(data?.mongoStatus || {});
      } catch (err) {
        console.warn('Failed to fetch memories:', err);
      } finally {
        setIsLoadingMemories(false);
      }
    },
    [token, memoryPagination.page, memoryPagination.limit]
  );

  useEffect(() => {
    fetchMemories(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, user]);

  const handleEditMemory = useCallback(
    async (memoryId, updates) => {
      if (!token || !memoryId) return { ok: false, error: 'Authentication required.' };
      try {
        const data = await api.patch(`/api/chat/memory/${encodeURIComponent(memoryId)}`, updates, { token });
        if (data?.memory) {
          setMemories((prev) => prev.map((m) => (m.id === memoryId ? data.memory : m)));
          return { ok: true, memory: data.memory };
        }
        return { ok: false, error: 'Failed to update memory.' };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error while updating memory.' };
      }
    },
    [token]
  );

  const handleConfirmPendingMemory = useCallback(
    async (candidateId) => {
      if (!token || !candidateId || confirmingMemoryId === candidateId) return;
      setConfirmingMemoryId(candidateId);
      setPendingMemoryError(null);
      try {
        const data = await api.post(`/api/chat/memory/pending/${encodeURIComponent(candidateId)}/confirm`, undefined, { token });
        setPendingMemories(Array.isArray(data?.pendingMemories) ? data.pendingMemories : []);
        fetchMemories();
      } catch (err) {
        setPendingMemoryError(err?.message || 'Could not confirm memory. Please try again.');
      } finally {
        setConfirmingMemoryId(null);
      }
    },
    [token, confirmingMemoryId, fetchMemories]
  );

  const handleRejectPendingMemory = useCallback(
    async (candidateId) => {
      if (!token || !candidateId || confirmingMemoryId === candidateId) return;
      setConfirmingMemoryId(candidateId);
      setPendingMemoryError(null);
      try {
        const data = await api.post(`/api/chat/memory/pending/${encodeURIComponent(candidateId)}/reject`, undefined, { token });
        setPendingMemories(Array.isArray(data?.pendingMemories) ? data.pendingMemories : []);
      } catch (err) {
        setPendingMemoryError(err?.message || 'Could not dismiss memory suggestion.');
      } finally {
        setConfirmingMemoryId(null);
      }
    },
    [token, confirmingMemoryId]
  );

  const handleAddMemory = useCallback(
    async ({ key, value, category }) => {
      try {
        await api.post('/api/chat/memory', { key, value, category }, { token: token || undefined });
        fetchMemories();
      } catch (err) {
        console.error('Failed to add memory:', err);
      }
    },
    [token, fetchMemories]
  );

  const handleDeleteMemory = useCallback(
    async (memoryId) => {
      try {
        await api.delete(`/api/chat/memory/${encodeURIComponent(memoryId)}`, { token: token || undefined });
        fetchMemories();
      } catch (err) {
        console.error('Failed to delete memory:', err);
      }
    },
    [token, fetchMemories]
  );

  const handleClearAllMemories = useCallback(async () => {
    try {
      await api.delete('/api/chat/memory', { token: token || undefined });
      fetchMemories();
    } catch (err) {
      console.error('Failed to clear memories:', err);
    }
  }, [token, fetchMemories]);

  const notifyNewMemories = useCallback(
    (newMems, pendingMems) => {
      if (Array.isArray(newMems) && newMems.length > 0) {
        const memDetails = newMems.map((m) => `${m.key} = "${m.value}"`).join(', ');
        setMemoryToast(`🧠 AI remembered: ${memDetails} (Saved to MongoDB)`);
        setTimeout(() => setMemoryToast(null), 5000);
        fetchMemories();
      }
      if (token && Array.isArray(pendingMems) && pendingMems.length > 0) {
        setPendingMemories((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const merged = [...prev];
          for (const item of pendingMems) {
            if (item?.id && !existingIds.has(item.id)) merged.push(item);
          }
          return merged;
        });
      }
    },
    [token, fetchMemories]
  );

  return {
    memories,
    memoryPagination,
    isLoadingMemories,
    pendingMemories,
    confirmingMemoryId,
    pendingMemoryError,
    mongoStatus,
    memoryToast,
    setMemoryToast,
    fetchMemories,
    handleEditMemory,
    handleConfirmPendingMemory,
    handleRejectPendingMemory,
    handleAddMemory,
    handleDeleteMemory,
    handleClearAllMemories,
    notifyNewMemories
  };
}

export default useMemories;
