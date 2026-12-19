import { useState, useEffect, useCallback } from 'react';
import { useToast } from './useToast';

function stripMarkdown(txt) {
  if (typeof txt !== 'string') return '';
  return txt
    .replace(/```[\s\S]*?```/g, 'Code snippet omitted.')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/#{1,6}\s*(.*?)\n/g, '$1. ')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/!\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\n+/g, ' ');
}

export function useSpeech() {
  const { showWarning } = useToast();
  const [autoSpeak, setAutoSpeak] = useState(() => {
    try {
      return localStorage.getItem('chatbot_auto_speak') === 'true';
    } catch {
      return false;
    }
  });
  const [speechRate, setSpeechRate] = useState(1);
  const [speechPitch, setSpeechPitch] = useState(1);
  const [availableVoices, setAvailableVoices] = useState([]);
  const [selectedVoice, setSelectedVoice] = useState(null);
  const [speakingMsgId, setSpeakingMsgId] = useState(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const updateVoices = () => {
      const voices = window.speechSynthesis.getVoices();
      setAvailableVoices(voices);
      if (voices.length > 0) {
        const defaultVoice = voices.find((v) => v.default || v.lang.startsWith('en')) || voices[0];
        setSelectedVoice((prev) => prev || defaultVoice);
      }
    };

    updateVoices();
    window.speechSynthesis.onvoiceschanged = updateVoices;
    return () => {
      window.speechSynthesis.onvoiceschanged = null;
      window.speechSynthesis.cancel();
    };
  }, []);

  const handleToggleAutoSpeak = useCallback((val) => {
    setAutoSpeak(val);
    try {
      localStorage.setItem('chatbot_auto_speak', val ? 'true' : 'false');
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleStopSpeech = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingMsgId(null);
  }, []);

  const handleSpeakMessage = useCallback(
    (text, msgId) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        showWarning('Text-to-speech is not supported in your browser.');
        return;
      }

      window.speechSynthesis.cancel();

      if (speakingMsgId === msgId) {
        setSpeakingMsgId(null);
        return;
      }

      const cleanText = stripMarkdown(text);
      if (!cleanText.trim()) return;

      const utterance = new SpeechSynthesisUtterance(cleanText);
      if (selectedVoice) utterance.voice = selectedVoice;
      utterance.rate = speechRate;
      utterance.pitch = speechPitch;
      utterance.onstart = () => setSpeakingMsgId(msgId);
      utterance.onend = () => setSpeakingMsgId(null);
      utterance.onerror = () => setSpeakingMsgId(null);

      window.speechSynthesis.speak(utterance);
    },
    [speakingMsgId, selectedVoice, speechRate, speechPitch, showWarning]
  );

  return {
    autoSpeak,
    speechRate,
    setSpeechRate,
    speechPitch,
    setSpeechPitch,
    availableVoices,
    selectedVoice,
    setSelectedVoice,
    speakingMsgId,
    handleToggleAutoSpeak,
    handleSpeakMessage,
    handleStopSpeech
  };
}

export default useSpeech;
