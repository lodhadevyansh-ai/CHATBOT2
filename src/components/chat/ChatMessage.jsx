import { memo, useState, useEffect, useCallback } from 'react';
import RobotProfileImage from '../../assets/robot.png';
import UserProfileImage from '../../assets/user.png';
import { SUPPORTED_LANGUAGES } from '../../constants/languages';
import { CitationList } from '../CitationList';
import { ToolCallTrace } from '../ToolCallTrace';
import { ResearchProgress } from '../ResearchProgress';
import { ToolConfirmationCard } from '../ToolConfirmationCard';
import { getAgentProfileBadge } from '../../utils/agentProfiles';
import { FormattedMessage } from './FormattedMessage';
import { MessageMetadata } from './MessageMetadata';
import { MessageActions } from './MessageActions';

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

function ChatMessageComponent({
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
  provider = null,
  model = null,
  usage = null,
  fallbackFrom = null,
  latencyMs = null,
  costEstimate = null,
  msgId,
  isStreaming = false,
  stopped = false,
  isLoading = false,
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
  canRegenerate = false,
  onEditAndResend = null,
  hasSubsequentMessages = false
}) {
  const [translateTarget, setTranslateTarget] = useState(selectedLanguage || 'en');
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message || '');
  const [editError, setEditError] = useState('');
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false);

  useEffect(() => {
    setTranslateTarget(selectedLanguage || 'en');
  }, [selectedLanguage]);

  const handleStartEdit = useCallback(() => {
    if (isLoading) return;
    setEditDraft(typeof message === 'string' ? message : '');
    setEditError('');
    setIsEditing(true);
  }, [isLoading, message]);

  const handleCancelEdit = useCallback(() => {
    setIsEditing(false);
    setEditDraft(typeof message === 'string' ? message : '');
    setEditError('');
  }, [message]);

  const handleSaveEdit = useCallback(async () => {
    if (!onEditAndResend || isSubmittingEdit) return;
    const trimmed = editDraft.trim();
    const hasAtts = Array.isArray(attachments) && attachments.length > 0;
    if (!trimmed && !hasAtts) {
      setEditError('Message cannot be empty.');
      return;
    }

    setIsSubmittingEdit(true);
    setEditError('');
    try {
      const res = await onEditAndResend(msgId, trimmed);
      if (res && res.ok === false) {
        setEditError(res.error || 'Failed to resend edited message.');
      } else {
        setIsEditing(false);
      }
    } catch (err) {
      setEditError(err?.message || 'Failed to resend edited message.');
    } finally {
      setIsSubmittingEdit(false);
    }
  }, [onEditAndResend, isSubmittingEdit, editDraft, attachments, msgId]);

  const handleEditKeyDown = useCallback(
    (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleCancelEdit();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleSaveEdit();
      }
    },
    [handleCancelEdit, handleSaveEdit]
  );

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

        {sender === 'user' && isEditing ? (
          <div className="user-edit-box">
            <textarea
              className="user-edit-textarea"
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={handleEditKeyDown}
              aria-label="Edit message content"
              disabled={isSubmittingEdit}
            />
            {hasSubsequentMessages && (
              <div className="user-edit-hint">
                Saving will regenerate the response and replace later messages in this thread.
              </div>
            )}
            {editError && <div className="user-edit-error" role="alert">⚠️ {editError}</div>}
            <div className="user-edit-actions">
              <button
                type="button"
                className="btn-edit-cancel"
                onClick={handleCancelEdit}
                disabled={isSubmittingEdit}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-edit-save"
                onClick={handleSaveEdit}
                disabled={isSubmittingEdit || isLoading}
              >
                {isSubmittingEdit ? 'Sending...' : 'Save & Resend'}
              </button>
            </div>
          </div>
        ) : (
          <FormattedMessage text={message} onOpenLightbox={onOpenLightbox} />
        )}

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
        {sender === 'robot' && !isStreaming && message !== '__loading__' && (
          <MessageMetadata
            provider={provider}
            model={model}
            usage={usage}
            fallbackFrom={fallbackFrom}
            latencyMs={latencyMs}
            costEstimate={costEstimate}
          />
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
          <MessageActions
            sender="robot"
            msgId={msgId}
            message={message}
            isLoading={isLoading}
            isSpeaking={isSpeaking}
            onSpeak={onSpeak}
            onStopSpeech={onStopSpeech}
            translateTarget={translateTarget}
            onChangeTranslateTarget={setTranslateTarget}
            onTranslateMessage={onTranslateMessage}
            isTranslating={isTranslating}
            onRegenerate={onRegenerate}
            canRegenerate={canRegenerate}
          />
        )}
        {sender === 'user' && !isEditing && (
          <MessageActions
            sender="user"
            msgId={msgId}
            message={message}
            isLoading={isLoading}
            onStartEdit={handleStartEdit}
            canEdit={Boolean(onEditAndResend)}
          />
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

export const ChatMessage = memo(ChatMessageComponent);
export default ChatMessage;
