import { useState, useEffect, useRef, useCallback } from 'react';
import { api } from '../api/client';
import { Modal } from './ui/Modal';
import {
  fetchVoiceStatus,
  transcribeAudioRequest,
  synthesizeSpeechRequest,
  resolveSpeechMode
} from '../utils/voiceState';
import './VoiceAssistantControls.css';

export function VoiceAssistantControls({
  isOpen,
  onClose,
  autoSpeak,
  onToggleAutoSpeak,
  selectedVoice,
  onSelectVoice,
  speechRate,
  onChangeSpeechRate,
  speechPitch,
  onChangeSpeechPitch,
  availableVoices = [],
  token = null,
  onSendTranscript = null
}) {
  const [serverStatus, setServerStatus] = useState(null);
  const [preferredProvider, setPreferredProvider] = useState('browser');
  const [serverVoice, setServerVoice] = useState('alloy');
  const [ttsFormat, setTtsFormat] = useState('mp3');
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [transcriptDraft, setTranscriptDraft] = useState('');
  const [transcriptMeta, setTranscriptMeta] = useState(null);
  const [speechError, setSpeechError] = useState('');
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [isPlayingServerAudio, setIsPlayingServerAudio] = useState(false);
  const [ttsPreviewText, setTtsPreviewText] = useState('Hello! Server-side voice synthesis is ready.');

  const mediaRecorderRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const recordedChunksRef = useRef([]);
  const audioElRef = useRef(null);
  const audioUrlRef = useRef(null);
  const abortRef = useRef(null);
  const audioFileInputRef = useRef(null);

  const stopPlayback = useCallback(() => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current.src = '';
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setIsPlayingServerAudio(false);
  }, []);

  const stopRecordingTracks = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore already-stopped recorder
      }
    }
    mediaRecorderRef.current = null;
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    setIsRecording(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopRecordingTracks();
      stopPlayback();
      abortRef.current?.abort();
      return;
    }

    if (!token) {
      setServerStatus(null);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const status = await fetchVoiceStatus({ token });
        if (!cancelled) setServerStatus(status);
      } catch {
        if (!cancelled) setServerStatus(null);
      }

      try {
        const data = await api.get('/api/auth/voice-preferences', { token });
        if (!cancelled) {
          const prefs = data?.voicePreferences || {};
          if (prefs.provider === 'openai' || prefs.provider === 'browser') {
            setPreferredProvider(prefs.provider);
          }
          if (prefs.serverVoice) setServerVoice(prefs.serverVoice);
          if (prefs.ttsFormat) setTtsFormat(prefs.ttsFormat);
        }
      } catch {
        // Non-fatal preference load failure
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen, token, stopRecordingTracks, stopPlayback]);

  useEffect(() => {
    return () => {
      stopRecordingTracks();
      stopPlayback();
      abortRef.current?.abort();
    };
  }, [stopRecordingTracks, stopPlayback]);

  const persistServerPrefs = async (patch) => {
    if (!token) return;
    try {
      await api.patch('/api/auth/voice-preferences', patch, { token });
    } catch {
      // Non-fatal preference save failure
    }
  };

  if (!isOpen) return null;

  const modeInfo = resolveSpeechMode({ preferredProvider, serverStatus });

  const runServerTranscription = async (blob, filename) => {
    setSpeechError('');
    setIsTranscribing(true);
    setTranscriptMeta(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await transcribeAudioRequest({
        token,
        audioBlob: blob,
        filename,
        signal: controller.signal
      });
      setTranscriptDraft(result.text || '');
      setTranscriptMeta({
        provider: result.provider,
        model: result.model,
        language: result.language
      });
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setSpeechError(err?.message || 'Server transcription failed.');
      }
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleStartServerRecording = async () => {
    setSpeechError('');
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      setSpeechError('Audio recording is not supported in this browser. You can upload an audio file instead.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      recordedChunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const chunks = recordedChunksRef.current;
        recordedChunksRef.current = [];
        if (mediaStreamRef.current) {
          mediaStreamRef.current.getTracks().forEach((t) => t.stop());
          mediaStreamRef.current = null;
        }
        setIsRecording(false);
        if (chunks.length > 0) {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          runServerTranscription(blob, 'recording.webm');
        }
      };

      recorder.start();
      setIsRecording(true);
    } catch (err) {
      setSpeechError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission was denied. Allow microphone access or upload an audio file.'
          : err?.message || 'Unable to start audio recording.'
      );
      stopRecordingTracks();
    }
  };

  const handleAudioFileUpload = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    runServerTranscription(file, file.name);
  };

  const handlePreviewServerTts = async () => {
    if (!ttsPreviewText.trim()) return;
    stopPlayback();
    setSpeechError('');
    setIsSynthesizing(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await synthesizeSpeechRequest({
        token,
        text: ttsPreviewText.trim(),
        voice: serverVoice,
        format: ttsFormat,
        speed: Math.min(4, Math.max(0.25, Number(speechRate) || 1)),
        signal: controller.signal
      });
      const url = URL.createObjectURL(result.blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioElRef.current = audio;
      audio.onended = () => stopPlayback();
      audio.onerror = () => {
        stopPlayback();
        setSpeechError('Failed to play synthesized audio.');
      };
      setIsPlayingServerAudio(true);
      await audio.play();
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setSpeechError(err?.message || 'Server speech synthesis failed.');
      }
      stopPlayback();
    } finally {
      setIsSynthesizing(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="voice-modal-title"
      overlayClassName="voice-modal-overlay"
      containerClassName="voice-modal-card"
    >
      <div className="voice-modal-header">
        <div className="voice-title-group">
          <span className="voice-modal-icon" aria-hidden="true">🎙️</span>
          <h3 id="voice-modal-title">Voice Assistant Settings</h3>
        </div>
        <button type="button" className="voice-modal-close" onClick={onClose} title="Close" aria-label="Close voice settings">✕</button>
      </div>

        <div className="voice-modal-body">
          {/* Speech Engine Selector (Browser Native vs Server-Side) */}
          <div className="voice-setting-group">
            <div className="slider-label-row">
              <label htmlFor="voice-speech-engine" className="setting-label">Speech Engine</label>
              <span className="slider-value-badge">
                {modeInfo.activeProvider === 'openai' ? 'Server (OpenAI)' : 'Browser Native'}
              </span>
            </div>
            <select
              id="voice-speech-engine"
              className="voice-select-dropdown"
              value={preferredProvider}
              onChange={(e) => {
                const next = e.target.value;
                setPreferredProvider(next);
                persistServerPrefs({
                  provider: next,
                  serverSpeechEnabled: next === 'openai'
                });
              }}
            >
              <option value="browser">Browser Native (Web Speech API)</option>
              <option value="openai" disabled={!token || !serverStatus?.available}>
                Server-Side Speech (OpenAI Whisper + TTS){!serverStatus?.available ? ' — Unavailable' : ''}
              </option>
            </select>
            {token && serverStatus && !serverStatus.available && (
              <span className="setting-desc" style={{ marginTop: 4 }}>
                {serverStatus.reason || 'Server-side speech is unavailable; using browser fallback.'}
              </span>
            )}
            {modeInfo.fallbackActive && (
              <span className="setting-desc" style={{ marginTop: 4, color: '#f59e0b' }}>
                {modeInfo.reason}
              </span>
            )}
          </div>

          {/* Auto Speak Toggle */}
          <div className="voice-setting-row">
            <div className="setting-info">
              <label htmlFor="auto-speak-toggle" className="setting-label">Auto-Speak AI Responses</label>
              <span className="setting-desc">Bot automatically reads out responses when received</span>
            </div>
            <span className="toggle-switch">
              <input
                id="auto-speak-toggle"
                type="checkbox"
                checked={autoSpeak}
                onChange={(e) => onToggleAutoSpeak(e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </span>
          </div>

          {/* Browser Voice Selector */}
          <div className="voice-setting-group">
            <label htmlFor="browser-voice-select" className="setting-label">Browser Voice Accent / Speaker</label>
            <select
              id="browser-voice-select"
              className="voice-select-dropdown"
              value={selectedVoice ? selectedVoice.name : ''}
              onChange={(e) => {
                const chosen = availableVoices.find((v) => v.name === e.target.value);
                if (chosen) onSelectVoice(chosen);
              }}
            >
              {availableVoices.length === 0 && <option value="">Default System Voice</option>}
              {availableVoices.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name} ({v.lang}) {v.default ? '⭐' : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Speech Rate Slider */}
          <div className="voice-setting-group">
            <div className="slider-label-row">
              <label htmlFor="speech-rate-slider" className="setting-label">Speech Speed / Rate</label>
              <span className="slider-value-badge">{speechRate}x</span>
            </div>
            <input
              id="speech-rate-slider"
              type="range"
              min="0.5"
              max="2"
              step="0.1"
              value={speechRate}
              onChange={(e) => onChangeSpeechRate(parseFloat(e.target.value))}
              className="voice-slider"
            />
          </div>

          {/* Speech Pitch Slider */}
          <div className="voice-setting-group">
            <div className="slider-label-row">
              <label htmlFor="speech-pitch-slider" className="setting-label">Voice Pitch</label>
              <span className="slider-value-badge">{speechPitch}</span>
            </div>
            <input
              id="speech-pitch-slider"
              type="range"
              min="0.5"
              max="1.5"
              step="0.1"
              value={speechPitch}
              onChange={(e) => onChangeSpeechPitch(parseFloat(e.target.value))}
              className="voice-slider"
            />
          </div>

          {/* Server-Side Speech Controls (when signed in & available) */}
          {token && serverStatus?.available && (
            <div className="voice-setting-group" style={{ borderTop: '1px solid var(--border-color, #2a2a35)', paddingTop: 12 }}>
              <label htmlFor="server-voice-select" className="setting-label">Server-Side Voice &amp; Transcription ({serverStatus.provider})</label>

              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <select
                  id="server-voice-select"
                  className="voice-select-dropdown"
                  value={serverVoice}
                  onChange={(e) => {
                    setServerVoice(e.target.value);
                    persistServerPrefs({ serverVoice: e.target.value });
                  }}
                >
                  {(serverStatus.voices || ['alloy']).map((v) => (
                    <option key={v} value={v}>{v}</option>
                  ))}
                </select>
                <select
                  className="voice-select-dropdown"
                  value={ttsFormat}
                  onChange={(e) => {
                    setTtsFormat(e.target.value);
                    persistServerPrefs({ ttsFormat: e.target.value });
                  }}
                >
                  {(serverStatus.formats || ['mp3']).map((fmt) => (
                    <option key={fmt} value={fmt}>{fmt.toUpperCase()}</option>
                  ))}
                </select>
              </div>

              {/* Server STT: Record or Upload -> Editable Transcript */}
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                {!isRecording ? (
                  <button
                    type="button"
                    className="btn-voice-done"
                    disabled={isTranscribing}
                    onClick={handleStartServerRecording}
                  >
                    🎤 Record for Server STT
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-voice-done"
                    onClick={stopRecordingTracks}
                  >
                    ⏹️ Stop &amp; Transcribe
                  </button>
                )}
                <input
                  ref={audioFileInputRef}
                  type="file"
                  accept="audio/webm,audio/mpeg,audio/mp3,audio/wav,audio/ogg,audio/mp4,audio/flac"
                  style={{ display: 'none' }}
                  onChange={handleAudioFileUpload}
                />
                <button
                  type="button"
                  className="btn-voice-done"
                  disabled={isTranscribing || isRecording}
                  onClick={() => audioFileInputRef.current?.click()}
                >
                  📁 Upload Audio
                </button>
              </div>

              {isTranscribing && (
                <span className="setting-desc" style={{ marginTop: 6 }}>Transcribing audio on server...</span>
              )}

              {transcriptDraft && (
                <div style={{ marginTop: 8 }}>
                  <label className="setting-desc">
                    Editable Transcript Preview{transcriptMeta ? ` (${transcriptMeta.provider}/${transcriptMeta.model})` : ''}:
                  </label>
                  <textarea
                    value={transcriptDraft}
                    onChange={(e) => setTranscriptDraft(e.target.value)}
                    rows={3}
                    style={{ width: '100%', marginTop: 4, padding: 8, borderRadius: 6 }}
                  />
                  {onSendTranscript && (
                    <button
                      type="button"
                      className="btn-voice-done"
                      style={{ marginTop: 6 }}
                      onClick={() => {
                        const clean = transcriptDraft.trim();
                        if (!clean) return;
                        onSendTranscript(clean);
                        setTranscriptDraft('');
                        onClose();
                      }}
                    >
                      Send Transcript to Chat
                    </button>
                  )}
                </div>
              )}

              {/* Server TTS Preview */}
              <div style={{ marginTop: 10 }}>
                <input
                  type="text"
                  value={ttsPreviewText}
                  onChange={(e) => setTtsPreviewText(e.target.value)}
                  maxLength={500}
                  style={{ width: '100%', padding: 6, borderRadius: 6, marginBottom: 6 }}
                  placeholder="Enter text to preview server TTS..."
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-voice-done"
                    disabled={isSynthesizing || !ttsPreviewText.trim()}
                    onClick={handlePreviewServerTts}
                  >
                    {isSynthesizing ? 'Synthesizing...' : '🔊 Test Server TTS'}
                  </button>
                  {isPlayingServerAudio && (
                    <button type="button" className="btn-voice-done" onClick={stopPlayback}>
                      ⏹️ Stop Audio
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {speechError && (
            <div className="voice-features-tip" role="alert" style={{ borderColor: '#ef4444' }}>
              <span className="tip-icon">⚠️</span>
              <div className="tip-content">{speechError}</div>
            </div>
          )}

          {/* Quick info feature highlight */}
          <div className="voice-features-tip">
            <span className="tip-icon">💡</span>
            <div className="tip-content">
              <strong>Tip:</strong> Click the microphone 🎤 icon next to the chat box to speak your prompt, or click 🔊 Read Aloud on any message!
            </div>
          </div>
        </div>

        <div className="voice-modal-footer">
          <button type="button" className="btn-voice-done" onClick={onClose}>Done</button>
        </div>
    </Modal>
  );
}
