import { useState, useEffect, useCallback } from 'react';
import {
  DEFAULT_AGENT_PROFILES,
  normalizeAgentProfileId,
  fetchAgentProfiles
} from '../utils/agentProfiles';
import {
  fetchModelsCatalog,
  readStoredModelSelection,
  saveModelSelection,
  reconcileStoredSelection
} from '../utils/modelsApi';

export function useAppPreferences({ token } = {}) {
  const [selectedModel, setSelectedModelState] = useState(() => readStoredModelSelection());
  const [modelsCatalog, setModelsCatalog] = useState(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState(null);
  const [modelSelectionNotice, setModelSelectionNotice] = useState(null);

  const [themeChoice, setThemeChoice] = useState(() => localStorage.getItem('chatbot_theme') || 'system');
  const [selectedLanguage, setSelectedLanguage] = useState(() => localStorage.getItem('chatbot_language') || 'en');
  const [documentScope, setDocumentScope] = useState(() => {
    const saved = localStorage.getItem('chatbot_doc_scope');
    return saved === 'global' || saved === 'conversation' || saved === 'none' ? saved : 'global';
  });
  const [agentProfiles, setAgentProfiles] = useState(DEFAULT_AGENT_PROFILES);
  const [agentProfile, setAgentProfile] = useState(() =>
    normalizeAgentProfileId(localStorage.getItem('chatbot_agent_profile'))
  );
  const [deepResearch, setDeepResearch] = useState(false);

  const setSelectedModel = useCallback((nextModel) => {
    const clean = typeof nextModel === 'string' && nextModel.trim() ? nextModel.trim() : 'auto';
    setSelectedModelState(clean);
    setModelSelectionNotice(null);
    saveModelSelection(clean);
  }, []);

  const loadModelsCatalog = useCallback(async (signal = null) => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const catalog = await fetchModelsCatalog({ signal });
      setModelsCatalog(catalog);
      setSelectedModelState((prev) => {
        const { selection, fallbackNotice } = reconcileStoredSelection(catalog, prev);
        setModelSelectionNotice(fallbackNotice);
        if (selection) {
          saveModelSelection(selection);
          return selection;
        }
        return prev;
      });
    } catch (err) {
      if (err?.name !== 'AbortError' && !err?.isAborted) {
        setModelsError(err?.message || 'Unable to load models.');
      }
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadModelsCatalog(controller.signal);
    return () => controller.abort();
  }, [loadModelsCatalog]);

  useEffect(() => {
    const controller = new AbortController();
    fetchAgentProfiles({ token, signal: controller.signal }).then((list) => {
      if (!controller.signal.aborted && Array.isArray(list) && list.length > 0) {
        setAgentProfiles(list);
        setAgentProfile((prev) => normalizeAgentProfileId(prev, list));
      }
    });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    const applyTheme = (choice) => {
      const activeTheme =
        choice === 'system'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'
          : choice;
      document.documentElement.setAttribute('data-theme', activeTheme);
    };
    applyTheme(themeChoice);
    localStorage.setItem('chatbot_theme', themeChoice);
    if (themeChoice === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => applyTheme('system');
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
  }, [themeChoice]);

  const handleSelectLanguage = useCallback((code) => {
    setSelectedLanguage(code);
    localStorage.setItem('chatbot_language', code);
  }, []);

  const handleChangeDocumentScope = useCallback((nextScope) => {
    setDocumentScope(nextScope);
    localStorage.setItem('chatbot_doc_scope', nextScope);
  }, []);

  const handleChangeAgentProfile = useCallback(
    (nextProfile) => {
      const normalized = normalizeAgentProfileId(nextProfile, agentProfiles);
      setAgentProfile(normalized);
      if (normalized !== 'research') setDeepResearch(false);
      localStorage.setItem('chatbot_agent_profile', normalized);
    },
    [agentProfiles]
  );

  return {
    selectedModel,
    setSelectedModel,
    modelsCatalog,
    modelsLoading,
    modelsError,
    modelSelectionNotice,
    loadModelsCatalog,
    themeChoice,
    setThemeChoice,
    selectedLanguage,
    handleSelectLanguage,
    documentScope,
    handleChangeDocumentScope,
    agentProfiles,
    agentProfile,
    handleChangeAgentProfile,
    deepResearch,
    setDeepResearch
  };
}

export default useAppPreferences;
