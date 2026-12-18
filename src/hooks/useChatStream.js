import { useState, useRef, useEffect, useCallback } from 'react';
import { api } from '../api/client';
import { generateId } from '../utils/id';
import {
  streamChatResponse,
  appendTokenToMessage,
  reconcilePersistedMessages,
  markMessageStopped
} from '../utils/streamChat';
import {
  applyExecutionProgressToMessages,
  cancelActiveExecutionRequest
} from '../utils/toolTraceState';
import { applyResearchEventToMessages } from '../utils/researchProgressState';
import { upsertConfirmation, submitConfirmationDecision } from '../utils/confirmationState';
import { buildGenerationModelPayload } from '../utils/modelsApi';
import { buildHistoryPairs, resolvePersistedMessageId } from '../utils/chatMessageHelpers';

function formatClientError(errorObj) {
  const code = String(errorObj?.code || '').toUpperCase();
  const status = errorObj?.status || 0;
  const rawMsg = typeof errorObj?.message === 'string' ? errorObj.message.trim() : '';
  if (status === 413 || code === 'FILE_TOO_LARGE' || code === 'PAYLOAD_TOO_LARGE') {
    return 'The attached file is too large (maximum 10 MB). Please upload a smaller document.';
  }
  if (status === 429 || code === 'RATE_LIMIT' || code === 'RATE_LIMITED') {
    return rawMsg || 'Rate limit reached. Please wait a moment and try again.';
  }
  if (errorObj?.isTimeout || status === 408 || code === 'TIMEOUT') {
    return 'The request timed out while processing your document. Please try again.';
  }
  if (errorObj?.isNetworkError || code === 'NETWORK_ERROR') {
    return 'Unable to reach the backend server. Please verify the server is running and try again.';
  }
  if (rawMsg && !rawMsg.includes('<html') && !rawMsg.includes('at ') && rawMsg.length <= 300) {
    return rawMsg;
  }
  return 'Server encountered an error processing your request. Please try again or check backend server logs.';
}

export function useChatStream({
  token,
  chatMessages,
  setChatMessages,
  activeConvId,
  setActiveConvId,
  searchQuery,
  fetchConversations,
  modelsCatalog,
  selectedModel,
  selectedLanguage,
  documentScope,
  agentProfile,
  deepResearch,
  autoSpeak,
  handleSpeakMessage,
  handleStopSpeech,
  notifyNewMemories
}) {
  const [isLoading, setIsLoading] = useState(false);
  const [translatedMessagesMap, setTranslatedMessagesMap] = useState({});
  const [translatingMsgId, setTranslatingMsgId] = useState(null);

  const activeStreamControllerRef = useRef(null);
  const activeAssistantMsgIdRef = useRef(null);
  const activeExecutionIdRef = useRef(null);
  const activeStreamConvIdRef = useRef(null);

  useEffect(() => {
    return () => {
      if (activeStreamControllerRef.current) {
        activeStreamControllerRef.current.abort();
        activeStreamControllerRef.current = null;
      }
      activeAssistantMsgIdRef.current = null;
      activeExecutionIdRef.current = null;
      activeStreamConvIdRef.current = null;
    };
  }, []);

  const abortActiveStream = useCallback(() => {
    const activeExecutionId = activeExecutionIdRef.current;
    if (activeExecutionId) {
      cancelActiveExecutionRequest({ executionId: activeExecutionId, token }).catch(() => {});
      activeExecutionIdRef.current = null;
    }
    if (activeStreamControllerRef.current) {
      activeStreamControllerRef.current.abort();
      activeStreamControllerRef.current = null;
      activeAssistantMsgIdRef.current = null;
      activeStreamConvIdRef.current = null;
      setIsLoading(false);
    }
  }, [token]);

  const handleStopGeneration = useCallback(() => {
    const activeController = activeStreamControllerRef.current;
    const activeMsgId = activeAssistantMsgIdRef.current;
    const activeExecutionId = activeExecutionIdRef.current;
    const streamConvId = activeStreamConvIdRef.current;

    // Never allow one conversation's Stop button to cancel another conversation's stream
    if (streamConvId && activeConvId && streamConvId !== activeConvId) {
      return;
    }

    if (activeExecutionId) {
      cancelActiveExecutionRequest({ executionId: activeExecutionId, token }).catch(() => {});
      activeExecutionIdRef.current = null;
    }

    if (activeController) {
      activeController.abort();
      activeStreamControllerRef.current = null;
    }
    activeStreamConvIdRef.current = null;
    if (activeMsgId) {
      setChatMessages((prev) => markMessageStopped(prev, activeMsgId));
      activeAssistantMsgIdRef.current = null;
    }
    setIsLoading(false);
  }, [token, activeConvId, setChatMessages]);

  const runStreamedGeneration = useCallback(
    async ({ inputText, attachments = [], historyContext = [], userMsgId = null, assistantMsgId }) => {
      if (activeStreamControllerRef.current) {
        activeStreamControllerRef.current.abort();
      }
      const controller = new AbortController();
      activeStreamControllerRef.current = controller;
      activeAssistantMsgIdRef.current = assistantMsgId;
      activeStreamConvIdRef.current = activeConvId || null;
      setIsLoading(true);

      const isStreamStillActive = () =>
        !controller.signal.aborted && activeStreamControllerRef.current === controller;

      const generateHeaders = { 'Content-Type': 'application/json' };
      if (token) generateHeaders['Authorization'] = `Bearer ${token}`;

      const modelPayload = buildGenerationModelPayload(modelsCatalog, selectedModel);
      const effectiveDocScope =
        !token
          ? 'none'
          : documentScope === 'conversation' && !activeConvId
            ? 'global'
            : documentScope;
      const executionId = generateId();
      activeExecutionIdRef.current = executionId;

      const requestBody = {
        prompt: inputText,
        history: historyContext,
        attachments,
        model: modelPayload.model,
        ...(modelPayload.provider ? { provider: modelPayload.provider } : {}),
        targetLanguage: selectedLanguage,
        documentScope: effectiveDocScope,
        agentProfile,
        deepResearch: Boolean(deepResearch && agentProfile === 'research'),
        executionId,
        ...(token && activeConvId ? { conversationId: activeConvId } : {})
      };

      let finalResponse = '';
      let finalMeta = {};
      let wasAborted = false;

      try {
        const result = await streamChatResponse({
          headers: generateHeaders,
          body: requestBody,
          signal: controller.signal,
          onStart: (startPayload) => {
            if (!isStreamStillActive()) return;
            if (startPayload?.executionId) {
              activeExecutionIdRef.current = startPayload.executionId;
            }
          },
          onProgress: (evt) => {
            if (!isStreamStillActive()) return;
            setChatMessages((prev) => applyExecutionProgressToMessages(prev, assistantMsgId, evt));
          },
          onResearch: (evt) => {
            if (!isStreamStillActive()) return;
            setChatMessages((prev) => applyResearchEventToMessages(prev, assistantMsgId, evt));
          },
          onConfirmation: (evt) => {
            if (!isStreamStillActive() || !evt || !evt.approvalId) return;
            setChatMessages((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, confirmations: upsertConfirmation(m.confirmations || [], evt) }
                  : m
              )
            );
          },
          onToken: (delta) => {
            if (!isStreamStillActive()) return;
            setChatMessages((prev) => appendTokenToMessage(prev, assistantMsgId, delta));
          },
          onMetadata: (meta) => {
            if (!isStreamStillActive()) return;
            finalMeta = { ...finalMeta, ...(meta || {}) };
          }
        });

        if (!isStreamStillActive()) {
          wasAborted = true;
        } else {
          finalResponse = typeof result?.response === 'string' ? result.response : '';
          if (!finalResponse.trim()) {
            finalResponse = '⚠️ The model returned an empty response. Please try regenerating.';
          }
          finalMeta = { ...finalMeta, ...(result || {}) };
          notifyNewMemories?.(finalMeta.newMemories, finalMeta.pendingMemories);
        }
      } catch (err) {
        if (controller.signal.aborted || err?.aborted || err?.name === 'AbortError' || err?.isAborted) {
          wasAborted = true;
        } else {
          console.warn('AI generation stream failed:', err);
          const partialText = typeof err?.partialText === 'string' ? err.partialText : '';
          const friendlyMsg = formatClientError(err);
          finalResponse = partialText
            ? `${partialText}\n\n⚠️ Stream interrupted: ${friendlyMsg}`
            : `⚠️ ${friendlyMsg}`;
        }
      } finally {
        if (activeStreamControllerRef.current === controller) {
          activeStreamControllerRef.current = null;
          activeAssistantMsgIdRef.current = null;
          activeExecutionIdRef.current = null;
          activeStreamConvIdRef.current = null;
          setIsLoading(false);
        }
      }

      if (wasAborted || controller.signal.aborted) {
        setChatMessages((prev) => markMessageStopped(prev, assistantMsgId));
        return;
      }

      const reconciledAssistantId = finalMeta?.assistantMessage?.id || finalMeta?.messageId || assistantMsgId;
      setChatMessages((prev) =>
        reconcilePersistedMessages(prev, {
          tempUserMsgId: userMsgId,
          tempAssistantMsgId: assistantMsgId,
          userMessage: finalMeta?.userMessage || null,
          assistantMessage: finalMeta?.assistantMessage || null,
          finalResponse,
          metadata: finalMeta
        })
      );

      if (autoSpeak && finalResponse && handleSpeakMessage) {
        handleSpeakMessage(finalResponse, reconciledAssistantId);
      }

      if (token && finalMeta?.conversationId) {
        if (finalMeta.conversationId !== activeConvId) {
          setActiveConvId(finalMeta.conversationId);
        }
        fetchConversations?.(token, searchQuery);
      }
    },
    [
      token,
      modelsCatalog,
      selectedModel,
      documentScope,
      activeConvId,
      selectedLanguage,
      agentProfile,
      deepResearch,
      autoSpeak,
      searchQuery,
      setChatMessages,
      setActiveConvId,
      fetchConversations,
      handleSpeakMessage,
      notifyNewMemories
    ]
  );

  const handleSendMessage = useCallback(
    async (inputText, attachments = []) => {
      if (isLoading || activeStreamControllerRef.current) return;
      if (!inputText.trim() && attachments.length === 0) return;

      handleStopSpeech?.();

      const userMsg = {
        message: inputText,
        sender: 'user',
        attachments,
        id: generateId()
      };
      const assistantMsgId = generateId();
      const historyContext = chatMessages
        .filter((m) => m.message !== '__loading__')
        .reduce((acc, curr, idx, arr) => {
          if (curr.sender === 'user' && arr[idx + 1] && arr[idx + 1].sender === 'robot') {
            acc.push({ question: curr.message, answer: arr[idx + 1].message });
          }
          return acc;
        }, []);

      setChatMessages([
        ...chatMessages,
        userMsg,
        {
          message: '__loading__',
          sender: 'robot',
          id: assistantMsgId,
          isStreaming: true,
          stopped: false
        }
      ]);

      await runStreamedGeneration({
        inputText,
        attachments,
        historyContext,
        userMsgId: userMsg.id,
        assistantMsgId
      });
    },
    [isLoading, chatMessages, setChatMessages, handleStopSpeech, runStreamedGeneration]
  );

  const handleRegenerate = useCallback(
    async (assistantMsgId) => {
      if (isLoading || activeStreamControllerRef.current) return;

      const targetIdx = chatMessages.findIndex((m) => m.id === assistantMsgId && m.sender === 'robot');
      if (targetIdx <= 0) return;

      const prevUserMsg = chatMessages[targetIdx - 1];
      if (!prevUserMsg || prevUserMsg.sender !== 'user') return;

      handleStopSpeech?.();

      const priorMessages = chatMessages.slice(0, targetIdx - 1);
      const historyContext = buildHistoryPairs(priorMessages);

      // If persisted in MongoDB, truncate from the preceding user message first so
      // atomic persistence on regenerate does not create duplicate user messages.
      const persistedUserId = resolvePersistedMessageId(prevUserMsg);
      if (token && activeConvId && persistedUserId) {
        try {
          await api.post(
            `/api/chat/conversations/${encodeURIComponent(activeConvId)}/truncate`,
            { fromMessageId: persistedUserId },
            { token }
          );
        } catch (err) {
          console.warn('Failed to prepare persisted conversation for regenerate:', err);
          return { ok: false, error: formatClientError(err) };
        }
      }

      const freshAssistantId = assistantMsgId;
      setChatMessages([
        ...priorMessages,
        prevUserMsg,
        {
          id: freshAssistantId,
          sender: 'robot',
          message: '__loading__',
          isStreaming: true,
          stopped: false
        }
      ]);

      await runStreamedGeneration({
        inputText: prevUserMsg.message || '',
        attachments: prevUserMsg.attachments || [],
        historyContext,
        userMsgId: prevUserMsg.id,
        assistantMsgId: freshAssistantId
      });
      return { ok: true };
    },
    [isLoading, chatMessages, token, activeConvId, setChatMessages, handleStopSpeech, runStreamedGeneration]
  );

  const handleEditAndResend = useCallback(
    async (userMsgId, editedText) => {
      if (isLoading || activeStreamControllerRef.current) {
        return { ok: false, error: 'Wait for the current response to finish or stop it first.' };
      }

      const targetIdx = chatMessages.findIndex((m) => m.id === userMsgId && m.sender === 'user');
      if (targetIdx === -1) {
        return { ok: false, error: 'Message not found.' };
      }

      const targetUserMsg = chatMessages[targetIdx];
      const trimmedText = typeof editedText === 'string' ? editedText.trim() : '';
      const preservedAttachments = Array.isArray(targetUserMsg.attachments) ? targetUserMsg.attachments : [];

      if (!trimmedText && preservedAttachments.length === 0) {
        return { ok: false, error: 'Edited message cannot be empty.' };
      }

      handleStopSpeech?.();

      // Truncate persisted history from this user message onward before mutating UI state
      // so a failed backend call never corrupts the conversation view.
      const persistedUserId = resolvePersistedMessageId(targetUserMsg);
      if (token && activeConvId && persistedUserId) {
        try {
          await api.post(
            `/api/chat/conversations/${encodeURIComponent(activeConvId)}/truncate`,
            { fromMessageId: persistedUserId },
            { token }
          );
        } catch (err) {
          console.warn('Failed to truncate conversation for edit-and-resend:', err);
          return { ok: false, error: formatClientError(err) };
        }
      }

      const priorMessages = chatMessages.slice(0, targetIdx);
      const historyContext = buildHistoryPairs(priorMessages);
      const updatedUserMsgId = generateId();
      const newAssistantMsgId = generateId();

      const updatedUserMsg = {
        ...targetUserMsg,
        id: updatedUserMsgId,
        persistedMessageId: undefined,
        message: trimmedText,
        attachments: preservedAttachments
      };

      setChatMessages([
        ...priorMessages,
        updatedUserMsg,
        {
          id: newAssistantMsgId,
          sender: 'robot',
          message: '__loading__',
          isStreaming: true,
          stopped: false
        }
      ]);

      await runStreamedGeneration({
        inputText: trimmedText,
        attachments: preservedAttachments,
        historyContext,
        userMsgId: updatedUserMsgId,
        assistantMsgId: newAssistantMsgId
      });

      return { ok: true };
    },
    [isLoading, chatMessages, token, activeConvId, setChatMessages, handleStopSpeech, runStreamedGeneration]
  );

  const handleConfirmationDecision = useCallback(
    async (approvalId, decision) => {
      const res = await submitConfirmationDecision({ approvalId, decision, token });
      if (res.confirmation) {
        setChatMessages((prev) =>
          prev.map((m) =>
            Array.isArray(m.confirmations) && m.confirmations.some((c) => c.approvalId === approvalId)
              ? { ...m, confirmations: upsertConfirmation(m.confirmations, res.confirmation) }
              : m
          )
        );
      }
      return res;
    },
    [token, setChatMessages]
  );

  const handleDismissTranslation = useCallback((msgId) => {
    setTranslatedMessagesMap((prev) => {
      if (!prev[msgId]) return prev;
      const next = { ...prev };
      delete next[msgId];
      return next;
    });
  }, []);

  const handleTranslateMessage = useCallback(
    async (msgId, textContent, targetLang) => {
      const chosenTarget = targetLang || selectedLanguage || 'en';
      if (translatedMessagesMap[msgId]?.targetLanguage === chosenTarget && !translatedMessagesMap[msgId]?.error) {
        handleDismissTranslation(msgId);
        return;
      }

      try {
        setTranslatingMsgId(msgId);
        const data = await api.post(
          '/api/chat/translate',
          { text: textContent, targetLanguage: chosenTarget },
          { token: token || undefined }
        );
        if (data?.translatedText) {
          setTranslatedMessagesMap((prev) => ({
            ...prev,
            [msgId]: {
              text: data.translatedText,
              targetLanguage: data.targetLanguage || chosenTarget,
              error: null
            }
          }));
        } else {
          setTranslatedMessagesMap((prev) => ({
            ...prev,
            [msgId]: { text: '', targetLanguage: chosenTarget, error: 'Translation failed. Please try again.' }
          }));
        }
      } catch (err) {
        setTranslatedMessagesMap((prev) => ({
          ...prev,
          [msgId]: {
            text: '',
            targetLanguage: chosenTarget,
            error:
              err?.status === 401
                ? 'Please log in to translate messages.'
                : err?.message || 'Network error while translating message.'
          }
        }));
      } finally {
        setTranslatingMsgId(null);
      }
    },
    [token, selectedLanguage, translatedMessagesMap, handleDismissTranslation]
  );

  return {
    isLoading,
    activeStreamControllerRef,
    activeAssistantMsgIdRef,
    activeExecutionIdRef,
    abortActiveStream,
    handleStopGeneration,
    handleSendMessage,
    handleRegenerate,
    handleEditAndResend,
    handleConfirmationDecision,
    translatedMessagesMap,
    translatingMsgId,
    handleTranslateMessage,
    handleDismissTranslation
  };
}

export default useChatStream;
