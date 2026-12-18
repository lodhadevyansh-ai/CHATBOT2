import { api } from '../api/client.js';

/**
 * Frontend SSE Chat Streaming Client & Message State Helpers (Phase 2.9 + Phase 6.1).
 *
 * Streams incremental chunks from POST /api/chat/generate/stream via Fetch + ReadableStream,
 * supports genuine AbortController cancellation, and transparently falls back to
 * POST /api/chat/generate when streaming cannot be established before any chunks arrive.
 */

/**
 * Incrementally parses Server-Sent Events (SSE) frames from a text buffer.
 * Returns any incomplete trailing fragment so split chunks across network boundaries are preserved.
 */
export function parseSSEBuffer(buffer, onEvent) {
  let remaining = typeof buffer === 'string' ? buffer : '';
  const separatorRegex = /\r?\n\r?\n/;

  while (true) {
    const match = separatorRegex.exec(remaining);
    if (!match) break;

    const rawFrame = remaining.slice(0, match.index);
    remaining = remaining.slice(match.index + match[0].length);

    if (!rawFrame.trim()) continue;

    let eventName = 'message';
    const dataLines = [];

    for (const rawLine of rawFrame.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim() || 'message';
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) continue;

    const rawData = dataLines.join('\n');
    let parsedData = rawData;
    try {
      parsedData = JSON.parse(rawData);
    } catch {
      // Keep raw string if payload is not JSON
    }

    if (typeof onEvent === 'function') {
      onEvent(eventName, parsedData);
    }
  }

  return remaining;
}

/**
 * Pure state helper: append a streamed text delta to a single target assistant message.
 * Replaces the '__loading__' placeholder on the first chunk without creating duplicate messages.
 */
export function appendTokenToMessage(messages, messageId, delta) {
  if (!delta || typeof delta !== 'string') return messages;
  return messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    const baseText = msg.message === '__loading__' ? '' : (msg.message || '');
    return {
      ...msg,
      message: baseText + delta,
      isStreaming: true,
      stopped: false
    };
  });
}

/**
 * Pure state helper: finalize a streamed assistant message with completion metadata.
 */
export function finalizeStreamedMessage(messages, messageId, finalText, metadata = {}) {
  return messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    return {
      ...msg,
      message: finalText,
      isStreaming: false,
      stopped: false,
      ...(metadata.provider ? { provider: metadata.provider } : {}),
      ...(metadata.model ? { model: metadata.model } : {}),
      ...(metadata.usage !== undefined ? { usage: metadata.usage } : {}),
      ...(Array.isArray(metadata.citations) && metadata.citations.length > 0
        ? { citations: metadata.citations }
        : {}),
      ...(metadata.fallbackFrom ? { fallbackFrom: metadata.fallbackFrom } : {})
    };
  });
}

/**
 * Pure state helper: reconcile optimistic user & assistant messages with server-persisted IDs
 * and generation metadata returned by POST /api/chat/generate or POST /api/chat/generate/stream.
 * Prevents duplicate messages and removes any need for a second client upload.
 */
export function reconcilePersistedMessages(
  messages,
  {
    tempUserMsgId = null,
    tempAssistantMsgId = null,
    userMessage = null,
    assistantMessage = null,
    finalResponse = '',
    metadata = {}
  } = {}
) {
  const persistedUserId = userMessage?.id || null;
  const persistedAssistantId = assistantMessage?.id || metadata?.messageId || null;

  return messages.map((msg) => {
    if (tempUserMsgId && msg.id === tempUserMsgId) {
      return {
        ...msg,
        ...(persistedUserId ? { id: persistedUserId, persistedMessageId: persistedUserId } : {})
      };
    }

    if (tempAssistantMsgId && msg.id === tempAssistantMsgId) {
      const resolvedCitations =
        Array.isArray(assistantMessage?.citations) && assistantMessage.citations.length > 0
          ? assistantMessage.citations
          : Array.isArray(metadata?.citations) && metadata.citations.length > 0
            ? metadata.citations
            : undefined;
      const resolvedToolTrace =
        Array.isArray(assistantMessage?.toolTrace) && assistantMessage.toolTrace.length > 0
          ? assistantMessage.toolTrace
          : Array.isArray(metadata?.toolTrace) && metadata.toolTrace.length > 0
            ? metadata.toolTrace
            : Array.isArray(msg.toolTrace) && msg.toolTrace.length > 0
              ? msg.toolTrace
              : undefined;
      const resolvedExecutionStatus =
        assistantMessage?.executionStatus || metadata?.executionStatus || msg.executionStatus || null;
      const resolvedTerminationReason =
        assistantMessage?.terminationReason || metadata?.terminationReason || msg.terminationReason || null;
      const resolvedAgentProfile =
        assistantMessage?.agentProfile || metadata?.agentProfile || msg.agentProfile || null;
      const resolvedProvider = assistantMessage?.provider || metadata?.provider || null;
      const resolvedModel = assistantMessage?.model || metadata?.model || null;
      const resolvedUsage = assistantMessage?.usage ?? metadata?.usage;
      const resolvedFallbackFrom = assistantMessage?.fallbackFrom || metadata?.fallbackFrom || null;
      const resolvedLatencyMs =
        typeof assistantMessage?.latencyMs === 'number'
          ? assistantMessage.latencyMs
          : typeof metadata?.latencyMs === 'number'
            ? metadata.latencyMs
            : null;
      const resolvedCostEstimate = metadata?.costEstimate ?? null;
      return {
        ...msg,
        ...(persistedAssistantId ? { id: persistedAssistantId, persistedMessageId: persistedAssistantId } : {}),
        message: finalResponse,
        isStreaming: false,
        stopped: resolvedExecutionStatus === 'cancelled',
        ...(resolvedCitations ? { citations: resolvedCitations } : {}),
        ...(resolvedToolTrace ? { toolTrace: resolvedToolTrace } : {}),
        ...(resolvedExecutionStatus ? { executionStatus: resolvedExecutionStatus } : {}),
        ...(resolvedTerminationReason ? { terminationReason: resolvedTerminationReason } : {}),
        ...(resolvedAgentProfile ? { agentProfile: resolvedAgentProfile } : {}),
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedUsage !== undefined ? { usage: resolvedUsage } : {}),
        ...(resolvedFallbackFrom ? { fallbackFrom: resolvedFallbackFrom } : {}),
        ...(resolvedLatencyMs !== null ? { latencyMs: resolvedLatencyMs } : {}),
        ...(resolvedCostEstimate !== null ? { costEstimate: resolvedCostEstimate } : {}),
        ...(metadata.generationId ? { generationId: metadata.generationId } : {}),
        ...(metadata.executionId ? { executionId: metadata.executionId } : {})
      };
    }

    return msg;
  });
}

/**
 * Pure state helper: mark an active assistant message as stopped/interrupted.
 * Removes an empty '__loading__' placeholder or preserves partial streamed text cleanly.
 */
export function markMessageStopped(messages, messageId) {
  return messages.reduce((acc, msg) => {
    if (msg.id !== messageId) {
      acc.push(msg);
      return acc;
    }
    if (!msg.message || msg.message === '__loading__') {
      if (Array.isArray(msg.toolTrace) && msg.toolTrace.length > 0) {
        acc.push({
          ...msg,
          message: '',
          isStreaming: false,
          stopped: true,
          executionStatus: 'cancelled',
          terminationReason: 'user_cancelled',
          toolTrace: msg.toolTrace.map((t) =>
            t.status === 'running' || t.status === 'requested'
              ? { ...t, status: 'cancelled', errorMessage: t.errorMessage || 'Execution cancelled by user.' }
              : t
          )
        });
      }
      return acc;
    }
    acc.push({
      ...msg,
      isStreaming: false,
      stopped: true,
      executionStatus: 'cancelled',
      terminationReason: 'user_cancelled',
      ...(Array.isArray(msg.toolTrace)
        ? {
            toolTrace: msg.toolTrace.map((t) =>
              t.status === 'running' || t.status === 'requested'
                ? { ...t, status: 'cancelled', errorMessage: t.errorMessage || 'Execution cancelled by user.' }
                : t
            )
          }
        : {})
    });
    return acc;
  }, []);
}

/**
 * Streams a chat generation response via SSE with automatic non-streaming fallback
 * ONLY if streaming cannot be established before any chunk is received.
 */
export async function streamChatResponse({
  url = '/api/chat/generate/stream',
  fallbackUrl = '/api/chat/generate',
  headers = {},
  body = {},
  signal = null,
  enableStreaming = true,
  fetchImpl = undefined,
  onStart = null,
  onProgress = null,
  onResearch = null,
  onConfirmation = null,
  onToken = null,
  onMetadata = null,
  onDone = null,
  onError = null
} = {}) {
  let receivedAnyToken = false;
  let accumulatedText = '';
  let latestMetadata = {};
  let donePayload = null;
  let streamErrorPayload = null;

  const runNonStreamingFallback = async () => {
    const data = await api.post(fallbackUrl, body, {
      headers,
      signal,
      ...(fetchImpl ? { fetchImpl } : {})
    });

    const responseText = typeof data?.response === 'string' ? data.response : '';
    const finalPayload = {
      ...data,
      response: responseText,
      streamed: false,
      usedFallback: true
    };
    if (typeof onMetadata === 'function') onMetadata(finalPayload);
    if (typeof onDone === 'function') onDone(finalPayload);
    return finalPayload;
  };

  if (!enableStreaming) {
    return runNonStreamingFallback();
  }

  let res;
  try {
    res = await api.stream(url, body, {
      headers,
      signal,
      ...(fetchImpl ? { fetchImpl } : {})
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || err?.isAborted) {
      const abortErr = new Error('Generation stopped by user.');
      abortErr.name = 'AbortError';
      abortErr.aborted = true;
      abortErr.partialText = accumulatedText;
      throw abortErr;
    }
    // If streaming endpoint is unavailable/unsupported before any chunks arrive, fall back cleanly
    if (err?.status === 404 || err?.status === 405 || err?.status === 501 || err?.isNetworkError) {
      if (!signal?.aborted && !receivedAnyToken) {
        return runNonStreamingFallback();
      }
    }
    throw err;
  }

  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  const isSSE = contentType.includes('text/event-stream');
  const hasReadableBody = Boolean(res.body && typeof res.body.getReader === 'function');

  if (!isSSE || !hasReadableBody) {
    if (!signal?.aborted && !receivedAnyToken) {
      return runNonStreamingFallback();
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleEvent = (eventName, payload) => {
    if (eventName === 'start') {
      if (typeof onStart === 'function') onStart(payload);
    } else if (eventName === 'progress') {
      if (typeof onProgress === 'function') onProgress(payload);
    } else if (eventName === 'research') {
      if (typeof onResearch === 'function') onResearch(payload);
    } else if (eventName === 'confirmation') {
      if (typeof onConfirmation === 'function') onConfirmation(payload);
    } else if (eventName === 'token') {
      const delta = typeof payload?.delta === 'string' ? payload.delta : '';
      if (delta.length > 0) {
        receivedAnyToken = true;
        accumulatedText += delta;
        if (typeof onToken === 'function') onToken(delta, accumulatedText);
      }
    } else if (eventName === 'metadata') {
      latestMetadata = { ...latestMetadata, ...(payload || {}) };
      if (typeof onMetadata === 'function') onMetadata(latestMetadata);
    } else if (eventName === 'done') {
      donePayload = {
        ...latestMetadata,
        ...(payload || {}),
        response: typeof payload?.response === 'string' ? payload.response : accumulatedText
      };
      if (typeof onDone === 'function') onDone(donePayload);
    } else if (eventName === 'error') {
      streamErrorPayload = payload || { error: 'Stream error' };
      if (typeof onError === 'function') onError(streamErrorPayload);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch { /* ignore */ }
        const abortErr = new Error('Generation stopped by user.');
        abortErr.name = 'AbortError';
        abortErr.aborted = true;
        abortErr.partialText = accumulatedText;
        throw abortErr;
      }

      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      buffer = parseSSEBuffer(buffer, handleEvent);
    }

    // Flush any remaining decoded bytes
    buffer += decoder.decode();
    if (buffer.trim()) {
      parseSSEBuffer(`${buffer}\n\n`, handleEvent);
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || err?.aborted) {
      try { await reader.cancel(); } catch { /* ignore */ }
      const abortErr = new Error('Generation stopped by user.');
      abortErr.name = 'AbortError';
      abortErr.aborted = true;
      abortErr.partialText = accumulatedText;
      throw abortErr;
    }
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* reader may already be released or closed */
    }
  }

  if (streamErrorPayload) {
    const err = new Error(streamErrorPayload.error || 'Failed to stream AI response.');
    err.code = streamErrorPayload.code || 'STREAM_ERROR';
    err.partial = receivedAnyToken;
    err.partialText = accumulatedText;
    throw err;
  }

  if (donePayload) {
    return donePayload;
  }

  // Stream ended without explicit done event
  if (receivedAnyToken) {
    const fallbackDone = {
      ...latestMetadata,
      response: accumulatedText,
      streamed: true
    };
    if (typeof onDone === 'function') onDone(fallbackDone);
    return fallbackDone;
  }

  // No chunks received and no done event -> fall back once if not aborted
  if (!signal?.aborted) {
    return runNonStreamingFallback();
  }

  const abortErr = new Error('Generation stopped by user.');
  abortErr.name = 'AbortError';
  abortErr.aborted = true;
  abortErr.partialText = accumulatedText;
  throw abortErr;
}
