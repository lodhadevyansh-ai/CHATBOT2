import { useRef, useEffect, useCallback, useState, useMemo, memo } from 'react';
import RobotProfileImage from '../../assets/robot.png';
import { EditIcon, PaletteIcon, GlobeIcon, CodeIcon, PromptIcon } from '../Icons';
import { isNearBottom } from '../../utils/chatMessageHelpers';
import { getChatStatusPhase, getAnnouncementForTransition } from '../../utils/liveAnnouncements';
import { computeVirtualWindow } from '../../utils/chatVirtualization';
import { ChatMessage } from './ChatMessage';

const MeasuredMessageWrapper = memo(function MeasuredMessageWrapper({ msgId, onMeasure, children }) {
  const rowRef = useRef(null);

  useEffect(() => {
    const el = rowRef.current;
    if (!el || !msgId || typeof onMeasure !== 'function') return undefined;

    const report = () => {
      const h = el.getBoundingClientRect().height;
      if (h > 0) onMeasure(msgId, h);
    };
    report();

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(report);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [msgId, onMeasure]);

  return <div ref={rowRef}>{children}</div>;
});

export function TypingIndicator({ isBotTyping, typingUsers }) {
  if (!isBotTyping && (!typingUsers || typingUsers.length === 0)) return null;

  return (
    <div className="typing-indicator-wrapper" role="status" aria-live="polite" aria-atomic="true">
      {isBotTyping && (
        <div className="chat-message-robot typing-bubble">
          <img src={RobotProfileImage} className="chat-message-profile" alt="Robot Profile" />
          <div className="typing-dots-card">
            <span className="typing-bot-label">🤖 AI Assistant is typing</span>
            <div className="typing-bounce-dots" aria-hidden="true">
              <span className="dot dot1"></span>
              <span className="dot dot2"></span>
              <span className="dot dot3"></span>
            </div>
          </div>
        </div>
      )}

      {!isBotTyping && typingUsers && typingUsers.length > 0 && (
        <div className="user-typing-bar">
          <span className="user-typing-icon font-emoji">✍️</span>
          <span className="user-typing-text">
            {typingUsers.join(', ')} {typingUsers.length === 1 ? 'is' : 'are'} typing...
          </span>
          <div className="typing-bounce-dots mini">
            <span className="dot dot1"></span>
            <span className="dot dot2"></span>
            <span className="dot dot3"></span>
          </div>
        </div>
      )}
    </div>
  );
}

export function ChatMessages({
  chatMessages,
  user,
  onOpenAuth,
  onSpeak,
  onStopSpeech,
  speakingMsgId,
  isBotTyping,
  typingUsers,
  onSelectPrompt,
  onOpenPromptLibrary,
  onOpenCodeAssistant,
  onOpenLightbox,
  onTranslateMessage,
  onDismissTranslation,
  translatedMessagesMap = {},
  translatingMsgId,
  selectedLanguage,
  onRegenerate,
  onEditAndResend,
  onConfirmationDecision,
  isLoading
}) {
  const chatMessagesRef = useRef(null);
  const shouldAutoScrollRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const prevPhaseRef = useRef('idle');
  const measuredHeightsRef = useRef(new Map());
  const scrollRafRef = useRef(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [scrollMetrics, setScrollMetrics] = useState({ scrollTop: 0, viewportHeight: 640 });
  const [measureTick, setMeasureTick] = useState(0);

  const handleMeasureMessage = useCallback((msgId, height) => {
    const prev = measuredHeightsRef.current.get(msgId);
    if (prev === undefined || Math.abs(prev - height) >= 4) {
      measuredHeightsRef.current.set(msgId, height);
      setMeasureTick((t) => (t + 1) % 100000);
    }
  }, []);

  const latestRobotMessage =
    chatMessages.length > 0 && chatMessages[chatMessages.length - 1]?.sender === 'robot'
      ? chatMessages[chatMessages.length - 1]
      : null;

  useEffect(() => {
    const nextPhase = getChatStatusPhase({ isLoading, isBotTyping, latestRobotMessage });
    const announcement = getAnnouncementForTransition(prevPhaseRef.current, nextPhase);
    prevPhaseRef.current = nextPhase;
    if (announcement) {
      setLiveAnnouncement(announcement);
    }
  }, [isLoading, isBotTyping, latestRobotMessage]);

  useEffect(() => {
    const container = chatMessagesRef.current;
    if (!container || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => {
      setScrollMetrics((prev) =>
        Math.abs(prev.viewportHeight - container.clientHeight) >= 4
          ? { ...prev, viewportHeight: container.clientHeight || 640 }
          : prev
      );
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const handleScroll = useCallback(() => {
    const containerElem = chatMessagesRef.current;
    if (!containerElem) return;
    shouldAutoScrollRef.current = isNearBottom(containerElem, 100);
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = chatMessagesRef.current;
      if (!el) return;
      setScrollMetrics({
        scrollTop: el.scrollTop,
        viewportHeight: el.clientHeight || 640
      });
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        messages: chatMessages,
        measuredHeights: measuredHeightsRef.current,
        scrollTop: scrollMetrics.scrollTop,
        viewportHeight: scrollMetrics.viewportHeight
      }),
    // measureTick intentionally triggers recalculation when ResizeObserver records new heights
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatMessages, scrollMetrics.scrollTop, scrollMetrics.viewportHeight, measureTick]
  );

  const visibleMessages = virtualWindow.isVirtualized
    ? chatMessages.slice(virtualWindow.startIndex, virtualWindow.endIndex + 1)
    : chatMessages;

  useEffect(() => {
    const containerElem = chatMessagesRef.current;
    const messageCountChanged = chatMessages.length !== prevMsgCountRef.current;
    prevMsgCountRef.current = chatMessages.length;

    if (containerElem && (shouldAutoScrollRef.current || messageCountChanged)) {
      containerElem.scrollTop = containerElem.scrollHeight;
    }
  }, [chatMessages, isBotTyping, typingUsers]);

  return (
    <div className="chat-messages-container" ref={chatMessagesRef} onScroll={handleScroll} role="log" aria-label="Chat conversation">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>
      {!user && (
        <div className="guest-banner">
          <span>🔒 You are chatting as a guest. </span>
          <button className="banner-link" onClick={() => onOpenAuth('signup')}>
            Create an Account
          </button>
          <span> or </span>
          <button className="banner-link" onClick={() => onOpenAuth('login')}>
            Log In
          </button>
          <span> to save your chat history!</span>
        </div>
      )}

      {chatMessages.length === 0 && (
        <div className="welcome-hero-container">
          <div className="ai-identity-badge">✦ AI ASSISTANT</div>
          <h2 className="welcome-hero-headline">What&apos;s on the agenda today?</h2>
          <p className="welcome-hero-subtitle">
            Your intelligent workspace for ideas, research, coding, creativity and productivity.
          </p>

          <div className="welcome-hero-chips-grid">
            <button
              type="button"
              className="hero-chip-card"
              onClick={() => onSelectPrompt('Generate an image of a majestic landscape at sunset')}
              title="Create an AI image using vision models"
            >
              <span className="hero-chip-icon"><PaletteIcon size={16} /></span>
              <span className="hero-chip-label">Create an image</span>
            </button>

            <button
              type="button"
              className="hero-chip-card"
              onClick={() => onSelectPrompt('Write a clean, professional document regarding a project update')}
              title="Draft or edit documents and text"
            >
              <span className="hero-chip-icon"><EditIcon size={16} /></span>
              <span className="hero-chip-label">Write or edit</span>
            </button>

            <button
              type="button"
              className="hero-chip-card"
              onClick={() => onSelectPrompt('/web Search the web for latest AI breakthroughs')}
              title="Search live web search results"
            >
              <span className="hero-chip-icon"><GlobeIcon size={16} /></span>
              <span className="hero-chip-label">Search the web</span>
            </button>

            <button
              type="button"
              className="hero-chip-card"
              onClick={() =>
                onOpenCodeAssistant
                  ? onOpenCodeAssistant()
                  : onSelectPrompt('Help me debug and optimize this code')
              }
              title="Open specialized Code AI Assistant"
            >
              <span className="hero-chip-icon"><CodeIcon size={16} /></span>
              <span className="hero-chip-label">Code &amp; debug</span>
            </button>

            <button
              type="button"
              className="hero-chip-card"
              onClick={onOpenPromptLibrary}
              title="Browse pre-built prompt templates"
            >
              <span className="hero-chip-icon"><PromptIcon size={16} /></span>
              <span className="hero-chip-label">Browse prompts</span>
            </button>
          </div>
        </div>
      )}

      {virtualWindow.isVirtualized && virtualWindow.topSpacerHeight > 0 && (
        <div
          className="virtual-list-spacer"
          style={{ height: `${virtualWindow.topSpacerHeight}px` }}
          aria-hidden="true"
        />
      )}

      {visibleMessages.map((chatMessage, localIndex) => {
        const index = virtualWindow.isVirtualized ? virtualWindow.startIndex + localIndex : localIndex;
        const isLatestRobotMessage = chatMessage.sender === 'robot' && index === chatMessages.length - 1;
        const hasSubsequentMessages = index < chatMessages.length - 1;
        const msgNode = (
          <ChatMessage
            key={chatMessage.id}
            msgId={chatMessage.id}
            message={chatMessage.message}
            sender={chatMessage.sender}
            user={user}
            attachments={chatMessage.attachments}
            citations={chatMessage.citations}
            toolTrace={chatMessage.toolTrace}
            researchProgress={chatMessage.researchProgress}
            confirmations={chatMessage.confirmations}
            onConfirmationDecision={onConfirmationDecision}
            executionStatus={chatMessage.executionStatus}
            terminationReason={chatMessage.terminationReason}
            agentProfile={chatMessage.agentProfile}
            provider={chatMessage.provider || null}
            model={chatMessage.model || null}
            usage={chatMessage.usage || null}
            fallbackFrom={chatMessage.fallbackFrom || null}
            latencyMs={typeof chatMessage.latencyMs === 'number' ? chatMessage.latencyMs : null}
            costEstimate={chatMessage.costEstimate || null}
            isStreaming={Boolean(chatMessage.isStreaming)}
            stopped={Boolean(chatMessage.stopped)}
            isLoading={isLoading}
            onSpeak={onSpeak}
            onStopSpeech={onStopSpeech}
            isSpeaking={speakingMsgId === chatMessage.id}
            onOpenLightbox={onOpenLightbox}
            onTranslateMessage={onTranslateMessage}
            onDismissTranslation={onDismissTranslation}
            translationEntry={translatedMessagesMap[chatMessage.id] || null}
            isTranslating={translatingMsgId === chatMessage.id}
            selectedLanguage={selectedLanguage}
            onRegenerate={onRegenerate}
            canRegenerate={isLatestRobotMessage && !isLoading}
            onEditAndResend={onEditAndResend}
            hasSubsequentMessages={hasSubsequentMessages}
          />
        );
        return virtualWindow.isVirtualized ? (
          <MeasuredMessageWrapper key={chatMessage.id} msgId={chatMessage.id} onMeasure={handleMeasureMessage}>
            {msgNode}
          </MeasuredMessageWrapper>
        ) : (
          msgNode
        );
      })}

      {virtualWindow.isVirtualized && virtualWindow.bottomSpacerHeight > 0 && (
        <div
          className="virtual-list-spacer"
          style={{ height: `${virtualWindow.bottomSpacerHeight}px` }}
          aria-hidden="true"
        />
      )}

      <TypingIndicator isBotTyping={isBotTyping} typingUsers={typingUsers} />
    </div>
  );
}

export default ChatMessages;
