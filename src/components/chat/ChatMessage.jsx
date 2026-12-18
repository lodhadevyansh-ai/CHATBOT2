import { useState, useEffect } from 'react';
import RobotProfileImage from '../../assets/robot.png';
import UserProfileImage from '../../assets/user.png';
import { SUPPORTED_LANGUAGES } from '../MultiLanguageModal';
import { CitationList } from '../CitationList';
import { ToolCallTrace } from '../ToolCallTrace';
import { ResearchProgress } from '../ResearchProgress';
import { ToolConfirmationCard } from '../ToolConfirmationCard';
import { getAgentProfileBadge } from '../../utils/agentProfiles';
import { FormattedMessage } from './FormattedMessage';

export function FileBadge({ attachment }) {
  const getIcon = () => {
    if (attachment.isImage) return '🖼️';
    if (attachment.type === 'pdf' || attachment.mimeType?.includes('pdf')) return '📕';
    if (attachment.type === 'word' || attachment.mimeType?.includes('word')) return '📘';
    return '📝';
  };

  return (
    <div className="message-attachment-card">
      {attachment.isImage && attachment.data ? (
        <div className="attached-image-wrapper">
          <img src={attachment.data} alt={attachment.name} className="attached-img-preview" />
          <span className="attached-img-name">{attachment.name}</span>
        </div>
      ) : (
        <div className="attached-doc-wrapper">
          <span className="doc-icon font-emoji">{getIcon()}</span>
          <div className="doc-meta">
            <span className="doc-name">
              {String(attachment.name || 'Document').replace(/(\.pdf)(?:\.?pdf)+$/i, '$1')}
            </span>
            {typeof attachment.size === 'number' && attachment.size > 0 && (
              <span className="doc-badge-type">
                {attachment.size >= 1024 * 1024
                  ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB`
                  : `${Math.max(1, Math.round(attachment.size / 1024))} KB`}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ChatMessage({
  message,
  sender,
  user,
  attachments,
  citations = [],
  toolTrace = [],
  researchProgress = null,
  confirmations = [],
  onConfirmationDecision = null,
  executionStatus = null,
  terminationReason = null,
  agentProfile = null,
  msgId,
  isStreaming = false,
  stopped = false,
  onSpeak,
  onStopSpeech,
  isSpeaking,
  onOpenLightbox,
  onTranslateMessage,
  onDismissTranslation,
  translationEntry = null,
  isTranslating,
  selectedLanguage,
  onRegenerate,
  canRegenerate = false
}) {
  const [translateTarget, setTranslateTarget] = useState(selectedLanguage || 'en');

  useEffect(() => {
    setTranslateTarget(selectedLanguage || 'en');
  }, [selectedLanguage]);

  const targetLangObj = SUPPORTED_LANGUAGES.find((l) => l.code === translateTarget) || SUPPORTED_LANGUAGES[0];
  const profileBadge = sender === 'robot' ? getAgentProfileBadge(agentProfile) : null;

  return (
    <div className={sender === 'user' ? 'chat-message-user' : 'chat-message-robot'}>
      {sender === 'robot' && <img src={RobotProfileImage} className="chat-message-profile" alt="Robot Profile" />}
      <div className="chat-message-text">
        {profileBadge && (
          <div className="agent-profile-badge" aria-label={`Assistant profile: ${profileBadge.label}`}>
            {profileBadge.label}
          </div>
        )}
        {Array.isArray(attachments) && attachments.length > 0 && (
          <div className="message-attachments-container">
            {attachments.map((att, i) => (
              <FileBadge key={att.id || i} attachment={att} />
            ))}
          </div>
        )}
        {sender === 'robot' && researchProgress && <ResearchProgress progress={researchProgress} />}
        {sender === 'robot' &&
          Array.isArray(confirmations) &&
          confirmations.length > 0 &&
          confirmations.map((conf) => (
            <ToolConfirmationCard
              key={conf.approvalId}
              confirmation={conf}
              onDecision={onConfirmationDecision}
            />
          ))}
        {sender === 'robot' &&
          ((Array.isArray(toolTrace) && toolTrace.length > 0) ||
            executionStatus === 'timed_out' ||
            executionStatus === 'limit_reached') && (
            <ToolCallTrace
              trace={toolTrace}
              executionStatus={executionStatus}
              terminationReason={terminationReason}
            />
          )}
        <FormattedMessage text={message} onOpenLightbox={onOpenLightbox} />
        {sender === 'robot' && !isStreaming && Array.isArray(citations) && citations.length > 0 && (
          <CitationList citations={citations} />
        )}
        {sender === 'robot' && isStreaming && message !== '__loading__' && (
          <span className="streaming-cursor" aria-label="Streaming response">▍</span>
        )}
        {sender === 'robot' && stopped && (
          <div className="stopped-generation-notice">⏹️ Generation cancelled</div>
        )}
        {sender === 'robot' && !stopped && executionStatus === 'timed_out' && (
          <div className="stopped-generation-notice">⏱️ Execution timed out</div>
        )}
        {sender === 'robot' && translationEntry && (
          <div className="translated-message-panel">
            <div className="translated-message-header">
              <span>
                🌐 Translated (
                {SUPPORTED_LANGUAGES.find((l) => l.code === translationEntry.targetLanguage)?.name ||
                  translationEntry.targetLanguage}
                )
              </span>
              {onDismissTranslation && (
                <button
                  type="button"
                  className="btn-dismiss-translation"
                  onClick={() => onDismissTranslation(msgId)}
                >
                  Show Original Only
                </button>
              )}
            </div>
            {translationEntry.error ? (
              <div className="translated-message-error">⚠️ {translationEntry.error}</div>
            ) : (
              <FormattedMessage text={translationEntry.text} onOpenLightbox={onOpenLightbox} />
            )}
          </div>
        )}
        {sender === 'robot' && message !== '__loading__' && !isStreaming && (
          <div className="message-voice-toolbar">
            {isSpeaking ? (
              <button
                type="button"
                className="btn-read-aloud speaking"
                onClick={onStopSpeech}
                title="Stop speaking response"
              >
                <span className="sound-wave-icon">
                  <span className="bar bar1"></span>
                  <span className="bar bar2"></span>
                  <span className="bar bar3"></span>
                </span>
                <span>⏹️ Stop</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-read-aloud"
                onClick={() => onSpeak(message, msgId)}
                title="Read response aloud"
              >
                🔊 Read Aloud
              </button>
            )}

            <select
              className="message-translate-select"
              value={translateTarget}
              onChange={(e) => setTranslateTarget(e.target.value)}
              aria-label="Target translation language"
              disabled={isTranslating}
            >
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              className={`btn-read-aloud ${isTranslating ? 'speaking' : ''}`}
              onClick={() => onTranslateMessage && onTranslateMessage(msgId, message, translateTarget)}
              title={`Translate message to ${targetLangObj.name} without altering original`}
              disabled={isTranslating}
            >
              {isTranslating ? '⏳ Translating...' : `🌐 Translate (${targetLangObj.code.toUpperCase()})`}
            </button>

            {canRegenerate && onRegenerate && (
              <button
                type="button"
                className="btn-read-aloud"
                onClick={() => onRegenerate(msgId)}
                title="Regenerate response"
              >
                🔄 Regenerate
              </button>
            )}
          </div>
        )}
      </div>
      {sender === 'user' && (
        <div className="user-profile-wrapper">
          {user ? (
            <div className="user-avatar-small" title={user.username || user.name || user.email || 'User'}>
              {(user.username || user.name || user.email || 'U').charAt(0).toUpperCase()}
            </div>
          ) : (
            <img src={UserProfileImage} className="chat-message-profile" alt="User Profile" />
          )}
        </div>
      )}
    </div>
  );
}

export default ChatMessage;
