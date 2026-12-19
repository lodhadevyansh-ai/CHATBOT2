import { memo, useState, useCallback } from 'react';
import { SUPPORTED_LANGUAGES } from '../../constants/languages';
import { copyPlainTextToClipboard } from '../../utils/chatMessageHelpers';
import './ChatExperience.css';

/**
 * Phase 6.4: Reusable Message Action Toolbar
 * - Assistant messages: Copy, Read Aloud / Stop, Translate, Regenerate
 * - User messages: Copy, Edit & Resend
 */
function MessageActionsComponent({
  sender,
  msgId,
  message,
  isLoading = false,
  isSpeaking = false,
  onSpeak = null,
  onStopSpeech = null,
  translateTarget = 'en',
  onChangeTranslateTarget = null,
  onTranslateMessage = null,
  isTranslating = false,
  onRegenerate = null,
  canRegenerate = false,
  onStartEdit = null,
  canEdit = false
}) {
  const [copyState, setCopyState] = useState('idle'); // 'idle' | 'copied' | 'error'
  const [copyErrorMsg, setCopyErrorMsg] = useState('');

  const handleCopy = useCallback(async () => {
    const res = await copyPlainTextToClipboard(message);
    if (res.ok) {
      setCopyState('copied');
      setCopyErrorMsg('');
    } else {
      setCopyState('error');
      setCopyErrorMsg(res.error || 'Copy failed');
    }
    setTimeout(() => {
      setCopyState('idle');
      setCopyErrorMsg('');
    }, 2200);
  }, [message]);

  if (sender === 'user') {
    return (
      <div className="user-message-actions" aria-label="User message actions">
        {typeof message === 'string' && message.trim().length > 0 && (
          <button
            type="button"
            className={`btn-msg-action ${copyState === 'copied' ? 'copied' : ''} ${copyState === 'error' ? 'error' : ''}`}
            onClick={handleCopy}
            title={copyState === 'error' ? copyErrorMsg : 'Copy message text'}
            aria-label="Copy message"
          >
            {copyState === 'copied' ? '✓ Copied' : copyState === 'error' ? '⚠️ Failed' : '📋 Copy'}
          </button>
        )}
        {canEdit && onStartEdit && (
          <button
            type="button"
            className="btn-msg-action"
            onClick={onStartEdit}
            disabled={isLoading}
            title="Edit and resend this message"
            aria-label="Edit message"
          >
            ✏️ Edit
          </button>
        )}
      </div>
    );
  }

  const targetLangObj =
    SUPPORTED_LANGUAGES.find((l) => l.code === translateTarget) || SUPPORTED_LANGUAGES[0];

  return (
    <div className="message-voice-toolbar" aria-label="Assistant message actions">
      <button
        type="button"
        className={`btn-read-aloud ${copyState === 'copied' ? 'copied' : ''} ${copyState === 'error' ? 'error' : ''}`}
        onClick={handleCopy}
        title={copyState === 'error' ? copyErrorMsg : 'Copy message Markdown'}
        aria-label="Copy response"
      >
        {copyState === 'copied' ? '✓ Copied' : copyState === 'error' ? '⚠️ Copy failed' : '📋 Copy'}
      </button>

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
          onClick={() => onSpeak && onSpeak(message, msgId)}
          title="Read response aloud"
        >
          🔊 Read Aloud
        </button>
      )}

      <select
        className="message-translate-select"
        value={translateTarget}
        onChange={(e) => onChangeTranslateTarget && onChangeTranslateTarget(e.target.value)}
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
          disabled={isLoading}
          title="Regenerate response"
        >
          🔄 Regenerate
        </button>
      )}
    </div>
  );
}

export const MessageActions = memo(MessageActionsComponent);
export default MessageActions;
