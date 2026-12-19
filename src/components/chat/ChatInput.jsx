import { useState, useRef, useEffect } from 'react';
import { SUPPORTED_LANGUAGES } from '../../constants/languages';
import {
  DEFAULT_AGENT_PROFILE_ID,
  DEFAULT_AGENT_PROFILES,
  normalizeAgentProfileId
} from '../../utils/agentProfiles';
import { PaperclipIcon, ImageIcon, MicIcon, SendIcon, StopIcon } from '../Icons';
import { generateId } from '../../utils/id';
import { useToast } from '../../hooks/useToast';

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function getFileCategory(name, mimeType) {
  if (mimeType?.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(name)) return 'image';
  if (mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) return 'pdf';
  if (name.toLowerCase().endsWith('.docx') || name.toLowerCase().endsWith('.doc')) return 'word';
  return 'text';
}

function normalizeDisplayFilename(rawName, mimeType = '') {
  const clean = String(rawName || 'file')
    .trim()
    .replace(/(\.pdf)(?:\.?pdf)+$/i, '$1')
    .replace(/(\.docx)(?:\.?docx)+$/i, '$1')
    .replace(/(\.txt)(?:\.?txt)+$/i, '$1')
    .replace(/(\.md)(?:\.?md)+$/i, '$1');
  if (mimeType === 'application/pdf' && !/\.pdf$/i.test(clean)) {
    return `${clean}.pdf`;
  }
  return clean;
}

export function ChatInput({
  onSendMessage,
  isLoading,
  onTypingStart,
  onTypingStop,
  selectedLanguage = 'en',
  onStopGeneration,
  isAuthenticated = false,
  hasActiveConversation = false,
  documentScope = 'global',
  onChangeDocumentScope,
  agentProfile = DEFAULT_AGENT_PROFILE_ID,
  agentProfiles = DEFAULT_AGENT_PROFILES,
  onChangeAgentProfile,
  deepResearch = false,
  onToggleDeepResearch
}) {
  const { showWarning, showError } = useToast();
  const [inputText, setInputText] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const fileInputRef = useRef(null);
  const textInputRef = useRef(null);
  const recognitionRef = useRef(null);
  const typingTimerRef = useRef(null);
  const latestTranscriptRef = useRef('');

  const handleInputChange = (e) => {
    const val = e.target.value;
    setInputText(val);
    if (onTypingStart && val.trim()) onTypingStart();
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      if (onTypingStop) onTypingStop();
    }, 1500);
  };

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch { /* ignore */ }
      }
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    };
  }, []);

  const handleSendDictatedPrompt = (textOverride) => {
    const textToSend = textOverride || latestTranscriptRef.current || inputText;
    if (recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch { /* ignore */ }
    }
    setIsListening(false);
    if (textToSend && textToSend.trim()) {
      const finalPrompt = textToSend.trim();
      latestTranscriptRef.current = '';
      setInputText('');
      onSendMessage(finalPrompt, attachments);
      setAttachments([]);
    }
  };

  const toggleListening = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      showWarning('Speech recognition is not supported in your browser. Please use Chrome, Edge, Safari, or Brave.');
      return;
    }
    if (isListening) {
      handleSendDictatedPrompt();
      return;
    }
    try {
      latestTranscriptRef.current = '';
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = true;
      const targetLang = SUPPORTED_LANGUAGES.find((l) => l.code === selectedLanguage);
      recognition.lang = targetLang ? targetLang.speechCode : 'en-US';
      recognition.onstart = () => setIsListening(true);
      recognition.onresult = (event) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        if (transcript.trim()) {
          setInputText(transcript);
          latestTranscriptRef.current = transcript;
        }
      };
      recognition.onerror = (event) => {
        console.warn('Speech recognition error:', event.error);
        setIsListening(false);
        if (event.error === 'not-allowed') {
          showError('Microphone permission was denied. Please enable microphone access in browser settings.');
        }
      };
      recognition.onend = () => {
        setIsListening(false);
        if (latestTranscriptRef.current && latestTranscriptRef.current.trim()) {
          handleSendDictatedPrompt(latestTranscriptRef.current);
        }
      };
      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.error('Failed to start speech recognition:', err);
      setIsListening(false);
    }
  };

  const processFiles = (files) => {
    files.forEach((file) => {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        showError(`File "${file.name}" exceeds the 10 MB size limit.`);
        return;
      }
      const reader = new FileReader();
      reader.onload = (event) => {
        const base64Data = event.target.result;
        const cat = getFileCategory(file.name, file.type);
        const normalizedMime = file.type || (cat === 'pdf' ? 'application/pdf' : 'application/octet-stream');
        setAttachments((prev) => [
          ...prev,
          {
            id: generateId(),
            name: normalizeDisplayFilename(file.name, normalizedMime),
            size: file.size,
            mimeType: normalizedMime,
            type: cat,
            data: base64Data,
            isImage: cat === 'image'
          }
        ]);
      };
      reader.readAsDataURL(file);
    });
  };

  const handleFileChange = (e) => {
    processFiles(Array.from(e.target.files || []));
    e.target.value = '';
  };

  const removeAttachment = (id) => {
    setAttachments((prev) => prev.filter((att) => att.id !== id));
  };

  const handleSend = () => {
    if (isLoading) {
      if (onStopGeneration) onStopGeneration();
      return;
    }
    if (!inputText.trim() && attachments.length === 0) return;
    if (isListening && recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch { /* ignore */ }
      setIsListening(false);
    }
    onSendMessage(inputText, attachments);
    setInputText('');
    setAttachments([]);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processFiles(Array.from(e.dataTransfer.files));
    }
  };

  const hasDocAttached = attachments.some((a) => a.type === 'pdf' || a.type === 'word' || a.type === 'text');

  return (
    <div
      className={`chat-input-wrapper ${isDragging ? 'dragging-over' : ''} ${isListening ? 'voice-listening-active' : ''} ${isLoading ? 'generating-active' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
      onDragLeave={(e) => { e.preventDefault(); setIsDragging(false); }}
      onDrop={handleDrop}
    >
      {isListening && (
        <div className="listening-indicator-banner">
          <span className="pulse-mic-dot"></span>
          <span className="listening-banner-text">🎙️ Dictating prompt... Speak your question and it will generate as a prompt</span>
          <button type="button" className="btn-send-dictated-prompt" onClick={() => handleSendDictatedPrompt()}>
            Send Prompt 🚀
          </button>
          <button
            type="button"
            className="btn-stop-listening"
            onClick={() => {
              if (recognitionRef.current) {
                try { recognitionRef.current.stop(); } catch { /* ignore */ }
              }
              setIsListening(false);
              latestTranscriptRef.current = '';
            }}
          >
            Cancel
          </button>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="attachments-preview-bar">
          {attachments.map((att) => (
            <div key={att.id} className="attachment-chip">
              {att.isImage ? (
                <img src={att.data} alt={att.name} className="chip-img-thumbnail" />
              ) : (
                <span className="chip-icon font-emoji">
                  {att.type === 'pdf' ? '📕' : att.type === 'word' ? '📘' : '📝'}
                </span>
              )}
              <div className="chip-info">
                <span className="chip-filename">{att.name}</span>
                <span className="chip-filesize">{(att.size / 1024).toFixed(1)} KB</span>
              </div>
              <button
                type="button"
                className="chip-remove-btn"
                onClick={() => removeAttachment(att.id)}
                title="Remove file"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {hasDocAttached && (
        <div className="quick-suggestions-bar">
          <span className="suggestion-label">⚡ Suggestions:</span>
          <button
            type="button"
            className="suggestion-chip"
            onClick={() => {
              onSendMessage('What key information or skills are in this document?', attachments);
              setInputText('');
              setAttachments([]);
            }}
          >
            {'🎯 "Key information"'}
          </button>
          <button
            type="button"
            className="suggestion-chip"
            onClick={() => {
              onSendMessage('Summarize the key points and details from this document.', attachments);
              setInputText('');
              setAttachments([]);
            }}
          >
            {'📋 "Summarize document"'}
          </button>
        </div>
      )}

      <div className="chat-input-container">
        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileChange}
          style={{ display: 'none' }}
          multiple
          accept=".pdf,.docx,.doc,.txt,.md,.json,.csv,.png,.jpg,.jpeg,.webp,.gif"
        />
        <button
          type="button"
          className="attach-file-btn"
          onClick={() => fileInputRef.current?.click()}
          title="Upload File (PDF, Image, Word, Text)"
        >
          <PaperclipIcon size={18} />
        </button>

        <button
          type="button"
          className="attach-file-btn image-prompt-trigger-btn"
          onClick={() => {
            if (!inputText.toLowerCase().startsWith('generate an image of')) {
              setInputText('Generate an image of ');
            }
            textInputRef.current?.focus();
          }}
          title="Generate AI Image (Click to insert 'Generate an image of ')"
        >
          <ImageIcon size={18} />
        </button>

        <button
          type="button"
          className={`mic-voice-btn ${isListening ? 'listening' : ''}`}
          onClick={toggleListening}
          title={isListening ? 'Listening... Click to stop' : 'Voice Input (Speak to Chatbot)'}
        >
          <MicIcon size={18} />
        </button>

        {onChangeAgentProfile && (
          <select
            className="doc-scope-select agent-profile-select"
            value={normalizeAgentProfileId(agentProfile, agentProfiles)}
            onChange={(e) => onChangeAgentProfile(e.target.value)}
            aria-label="Assistant profile"
            title="Choose a specialized assistant profile"
            disabled={isLoading}
          >
            {(Array.isArray(agentProfiles) && agentProfiles.length > 0 ? agentProfiles : DEFAULT_AGENT_PROFILES).map((p) => (
              <option key={p.id} value={p.id} title={p.description}>
                {p.name}
              </option>
            ))}
          </select>
        )}

        {agentProfile === 'research' && onToggleDeepResearch && (
          <button
            type="button"
            className={`doc-scope-select deep-research-toggle ${deepResearch ? 'active' : ''}`}
            aria-pressed={deepResearch}
            title="Enable bounded multi-query Deep Research with verified web citations"
            disabled={isLoading}
            onClick={() => onToggleDeepResearch(!deepResearch)}
          >
            {deepResearch ? '🔬 Deep: On' : '🔬 Deep: Off'}
          </button>
        )}

        {isAuthenticated && onChangeDocumentScope && (
          <select
            className="doc-scope-select"
            value={documentScope === 'conversation' && !hasActiveConversation ? 'global' : documentScope}
            onChange={(e) => onChangeDocumentScope(e.target.value)}
            aria-label="Document retrieval scope"
            title="Choose which uploaded documents the assistant can reference"
            disabled={isLoading}
          >
            <option value="global">Docs: All mine</option>
            <option value="conversation" disabled={!hasActiveConversation}>
              Docs: This chat
            </option>
            <option value="none">Docs: Off</option>
          </select>
        )}

        <input
          ref={textInputRef}
          placeholder={
            isListening
              ? 'Listening to your voice...'
              : attachments.length > 0
                ? 'Ask a question about uploaded file...'
                : 'Ask anything...'
          }
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          value={inputText}
          className="chat-input"
        />

        {isLoading ? (
          <button
            type="button"
            onClick={handleSend}
            className="send-button stop-button"
            title="Stop AI Generation"
          >
            <StopIcon size={14} />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleSend}
            className="send-button"
            disabled={!inputText.trim() && attachments.length === 0}
            title="Send Message"
          >
            <SendIcon size={16} />
          </button>
        )}
      </div>
    </div>
  );
}

export default ChatInput;
