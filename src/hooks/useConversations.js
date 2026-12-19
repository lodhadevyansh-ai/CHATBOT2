import { useState, useEffect, useCallback } from 'react';
import { api } from '../api/client';
import { useToast } from './useToast';
import { normalizeUiError } from '../utils/uiFeedback';

export function useConversations({ token, onAbortActiveStream = null, onStopSpeech = null } = {}) {
  const { showSuccess, showError, requestConfirm } = useToast();
  const [chatMessages, setChatMessages] = useState([]);
  const [conversations, setConversations] = useState([]);
  const [activeConvId, setActiveConvId] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');

  const fetchConversations = useCallback(async (authToken, search = '') => {
    if (!authToken) {
      setConversations([]);
      return;
    }
    try {
      const data = await api.get(`/api/chat/conversations?search=${encodeURIComponent(search)}`, {
        token: authToken
      });
      setConversations(data?.conversations || []);
    } catch (err) {
      console.error('Error fetching conversations:', err);
    }
  }, []);

  // Refresh conversations when token changes (login, switch account, logout)
  useEffect(() => {
    if (!token) {
      setConversations([]);
      setActiveConvId(null);
      setChatMessages([]);
      return;
    }
    fetchConversations(token, '');
  }, [token, fetchConversations]);

  const handleSearchChange = useCallback(
    (query) => {
      setSearchQuery(query);
      if (token) {
        fetchConversations(token, query);
      }
    },
    [token, fetchConversations]
  );

  const fetchSpecificConversation = useCallback(async (convId, authToken) => {
    try {
      const data = await api.get(`/api/chat/conversations/${encodeURIComponent(convId)}`, {
        token: authToken
      });
      const conv = data?.conversation;
      if (conv && conv.messages) {
        const flattened = [];
        conv.messages.forEach((m) => {
          const userPersistedId = m.userMessageId || m.id || null;
          const assistantPersistedId = m.assistantMessageId || null;
          flattened.push({
            id: m.id + '-q',
            ...(userPersistedId ? { persistedMessageId: userPersistedId } : {}),
            sender: 'user',
            message: m.question,
            attachments: m.attachments || []
          });
          flattened.push({
            id: m.id + '-a',
            ...(assistantPersistedId ? { persistedMessageId: assistantPersistedId } : {}),
            sender: 'robot',
            message: m.answer,
            ...(m.provider ? { provider: m.provider } : {}),
            ...(m.model ? { model: m.model } : {}),
            ...(m.fallbackFrom ? { fallbackFrom: m.fallbackFrom } : {}),
            ...(typeof m.latencyMs === 'number' ? { latencyMs: m.latencyMs } : {}),
            ...(m.usage ? { usage: m.usage } : {}),
            ...(Array.isArray(m.citations) && m.citations.length > 0 ? { citations: m.citations } : {}),
            ...(Array.isArray(m.toolTrace) && m.toolTrace.length > 0 ? { toolTrace: m.toolTrace } : {}),
            ...(m.executionStatus ? { executionStatus: m.executionStatus } : {}),
            ...(m.terminationReason ? { terminationReason: m.terminationReason } : {}),
            ...(m.agentProfile ? { agentProfile: m.agentProfile } : {})
          });
        });
        setChatMessages(flattened);
      }
    } catch (err) {
      console.error('Error fetching conversation details:', err);
    }
  }, []);

  const handleNewChat = useCallback(() => {
    if (onAbortActiveStream) onAbortActiveStream();
    setActiveConvId(null);
    setChatMessages([]);
    if (onStopSpeech) onStopSpeech();
  }, [onAbortActiveStream, onStopSpeech]);

  const handleSelectConversation = useCallback(
    (convId) => {
      if (onAbortActiveStream) onAbortActiveStream();
      setActiveConvId(convId);
      if (token) {
        fetchSpecificConversation(convId, token);
      }
    },
    [onAbortActiveStream, token, fetchSpecificConversation]
  );

  const handleRenameConversation = useCallback(
    async (convId, newTitle) => {
      if (!token) return;
      try {
        await api.patch(`/api/chat/conversations/${encodeURIComponent(convId)}`, { title: newTitle }, { token });
        fetchConversations(token, searchQuery);
      } catch (err) {
        console.error('Failed to rename conversation', err);
      }
    },
    [token, searchQuery, fetchConversations]
  );

  const handleDeleteConversation = useCallback(
    async (convId) => {
      if (!token) return;
      try {
        await api.delete(`/api/chat/conversations/${encodeURIComponent(convId)}`, { token });
        if (activeConvId === convId) {
          handleNewChat();
        }
        fetchConversations(token, searchQuery);
        showSuccess('Conversation deleted.');
      } catch (err) {
        console.error('Failed to delete conversation', err);
        const msg = normalizeUiError(err, 'Failed to delete conversation.');
        if (msg) showError(msg);
        throw err;
      }
    },
    [token, activeConvId, searchQuery, handleNewChat, fetchConversations, showSuccess, showError]
  );

  const handleClearCurrentChat = useCallback(async () => {
    if (chatMessages.length === 0 && !activeConvId) return;
    await requestConfirm({
      title: 'Clear Current Chat',
      description: activeConvId && token
        ? 'Delete this conversation and its persisted messages? This action cannot be undone.'
        : 'Clear the current chat messages from the screen?',
      confirmLabel: 'Clear Chat',
      destructive: true,
      onConfirm: async () => {
        if (activeConvId && token) {
          await handleDeleteConversation(activeConvId);
        } else {
          handleNewChat();
          showSuccess('Chat cleared.');
        }
      }
    });
  }, [chatMessages.length, activeConvId, token, requestConfirm, handleDeleteConversation, handleNewChat, showSuccess]);

  const handleClearAllConversations = useCallback(async () => {
    if (token) {
      try {
        await api.delete('/api/chat/conversations', { token });
        handleNewChat();
        setConversations([]);
        fetchConversations(token, searchQuery);
        showSuccess('All conversations deleted.');
      } catch (err) {
        console.error('Failed to clear all conversations:', err);
        const msg = normalizeUiError(err, 'Failed to clear conversations.');
        if (msg) showError(msg);
        throw err;
      }
    } else {
      handleNewChat();
      setConversations([]);
      showSuccess('Chat cleared.');
    }
  }, [token, searchQuery, handleNewChat, fetchConversations, showSuccess, showError]);

  return {
    chatMessages,
    setChatMessages,
    conversations,
    activeConvId,
    setActiveConvId,
    searchQuery,
    fetchConversations,
    handleSearchChange,
    handleSelectConversation,
    handleNewChat,
    handleRenameConversation,
    handleDeleteConversation,
    handleClearCurrentChat,
    handleClearAllConversations
  };
}

export default useConversations;
