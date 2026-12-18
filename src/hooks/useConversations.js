import { useState, useEffect, useCallback } from 'react';
import { api } from '../api/client';

export function useConversations({ token, onAbortActiveStream = null, onStopSpeech = null } = {}) {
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
      } catch (err) {
        console.error('Failed to delete conversation', err);
      }
    },
    [token, activeConvId, searchQuery, handleNewChat, fetchConversations]
  );

  const handleClearCurrentChat = useCallback(() => {
    if (chatMessages.length === 0 && !activeConvId) return;
    if (window.confirm('Are you sure you want to clear current chat messages?')) {
      if (activeConvId && token) {
        handleDeleteConversation(activeConvId);
      } else {
        handleNewChat();
      }
    }
  }, [chatMessages.length, activeConvId, token, handleDeleteConversation, handleNewChat]);

  const handleClearAllConversations = useCallback(async () => {
    handleNewChat();
    setConversations([]);
    if (token) {
      try {
        await api.delete('/api/chat/conversations', { token });
        fetchConversations(token, searchQuery);
      } catch (err) {
        console.error('Failed to clear all conversations:', err);
      }
    }
  }, [token, searchQuery, handleNewChat, fetchConversations]);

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
