import { useState, useEffect, useCallback } from 'react';
import { socketManager } from '../socket';
import { applyExecutionProgressToMessages } from '../utils/toolTraceState';
import {
  RESEARCH_EVENTS,
  applyResearchEventToMessages,
  fetchResearchExecutionStatus
} from '../utils/researchProgressState';
import {
  CONFIRMATION_EVENTS,
  upsertConfirmation,
  fetchExecutionConfirmations
} from '../utils/confirmationState';

export function useSocket({
  token,
  activeConvId,
  activeAssistantMsgIdRef,
  activeExecutionIdRef,
  setChatMessages
} = {}) {
  const [socketConnected, setSocketConnected] = useState(false);
  const [onlineUsers, setOnlineUsers] = useState([]);
  const [onlineCount, setOnlineCount] = useState(1);
  const [typingUsers, setTypingUsers] = useState([]);
  const [isBotTyping, setIsBotTyping] = useState(false);
  const [pingLatency, setPingLatency] = useState(0);

  useEffect(() => {
    socketManager.connect(token);

    const unsubConn = socketManager.subscribe('socket:connected', (data) => {
      setSocketConnected(true);
      if (data && data.onlineCount) setOnlineCount(data.onlineCount);

      const activeExecId = activeExecutionIdRef?.current;
      const targetMsgId = activeAssistantMsgIdRef?.current;
      if (token && activeExecId && targetMsgId && setChatMessages) {
        fetchResearchExecutionStatus({ executionId: activeExecId, token }).then((state) => {
          if (state) {
            setChatMessages((prev) => applyResearchEventToMessages(prev, targetMsgId, state));
          }
        });
        fetchExecutionConfirmations({ executionId: activeExecId, token }).then((items) => {
          if (items.length > 0) {
            setChatMessages((prev) =>
              prev.map((m) =>
                m.id === targetMsgId
                  ? { ...m, confirmations: items.reduce((acc, c) => upsertConfirmation(acc, c), m.confirmations || []) }
                  : m
              )
            );
          }
        });
      }
    });

    const unsubDisconnect = socketManager.subscribe('disconnect', () => setSocketConnected(false));
    const unsubConnectErr = socketManager.subscribe('connect_error', () => setSocketConnected(false));
    const unsubUsers = socketManager.subscribe('online_users_update', (data) => {
      setOnlineUsers(data?.users || []);
      setOnlineCount(data?.count || 1);
    });
    const unsubUserTypingStart = socketManager.subscribe('user_typing_start', (data) => {
      if (data && data.username) {
        setTypingUsers((prev) => Array.from(new Set([...prev, data.username])));
      }
    });
    const unsubUserTypingStop = socketManager.subscribe('user_typing_stop', (data) => {
      if (data && data.username) {
        setTypingUsers((prev) => prev.filter((u) => u !== data.username));
      }
    });
    const unsubBotTypingStart = socketManager.subscribe('bot_typing_start', () => setIsBotTyping(true));
    const unsubBotTypingStop = socketManager.subscribe('bot_typing_stop', () => setIsBotTyping(false));

    const unsubAgentProgress = socketManager.subscribe('agent:progress', (evt) => {
      const targetMsgId = activeAssistantMsgIdRef?.current;
      const currentExecId = activeExecutionIdRef?.current;
      if (!targetMsgId || !evt || (currentExecId && evt.executionId && evt.executionId !== currentExecId)) return;
      setChatMessages?.((prev) => applyExecutionProgressToMessages(prev, targetMsgId, evt));
    });

    const unsubResearchEvents = RESEARCH_EVENTS.map((eventName) =>
      socketManager.subscribe(eventName, (payload) => {
        const targetMsgId = activeAssistantMsgIdRef?.current;
        const currentExecId = activeExecutionIdRef?.current;
        if (!targetMsgId || !payload || (currentExecId && payload.executionId && payload.executionId !== currentExecId)) return;
        setChatMessages?.((prev) =>
          applyResearchEventToMessages(prev, targetMsgId, { event: eventName, ...payload })
        );
      })
    );

    const unsubConfirmationEvents = CONFIRMATION_EVENTS.map((eventName) =>
      socketManager.subscribe(eventName, (payload) => {
        if (!payload || !payload.approvalId) return;
        const targetMsgId = activeAssistantMsgIdRef?.current;
        setChatMessages?.((prev) =>
          prev.map((m) => {
            const matchesActive = targetMsgId && m.id === targetMsgId;
            const hasExisting =
              Array.isArray(m.confirmations) && m.confirmations.some((c) => c.approvalId === payload.approvalId);
            if (!matchesActive && !hasExisting) return m;
            return { ...m, confirmations: upsertConfirmation(m.confirmations || [], payload) };
          })
        );
      })
    );

    return () => {
      unsubConn();
      unsubDisconnect();
      unsubConnectErr();
      unsubUsers();
      unsubUserTypingStart();
      unsubUserTypingStop();
      unsubBotTypingStart();
      unsubBotTypingStop();
      unsubAgentProgress();
      unsubResearchEvents.forEach((unsub) => unsub());
      unsubConfirmationEvents.forEach((unsub) => unsub());
    };
  }, [token, activeAssistantMsgIdRef, activeExecutionIdRef, setChatMessages]);

  const handleTypingStart = useCallback(() => {
    socketManager.emitTypingStart(activeConvId);
  }, [activeConvId]);

  const handleTypingStop = useCallback(() => {
    socketManager.emitTypingStop(activeConvId);
  }, [activeConvId]);

  const handleCheckPing = useCallback((cb) => {
    socketManager.measurePing((lat) => {
      setPingLatency(lat);
      if (typeof cb === 'function') cb(lat);
    });
  }, []);

  return {
    socketConnected,
    onlineUsers,
    onlineCount,
    typingUsers,
    isBotTyping,
    pingLatency,
    handleCheckPing,
    handleTypingStart,
    handleTypingStop
  };
}

export default useSocket;
