import { useState, useEffect, useCallback, useRef } from 'react';
import { AuthProvider } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { BREAKPOINTS, isMobileViewportWidth, getInitialSidebarOpen } from './utils/responsiveLayout';
import { useAuth } from './hooks/useAuth';
import { useConversations } from './hooks/useConversations';
import { useMemories } from './hooks/useMemories';
import { useSpeech } from './hooks/useSpeech';
import { useSocket } from './hooks/useSocket';
import { useChatStream } from './hooks/useChatStream';
import { useAppPreferences } from './hooks/useAppPreferences';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { ChatInput } from './components/chat/ChatInput';
import { ChatMessages } from './components/chat/ChatMessages';
import { MemoryBanners } from './components/layout/MemoryBanners';
import { AppModals } from './components/layout/AppModals';
import './App.css';

function AppContent() {
  const auth = useAuth();
  const speech = useSpeech();
  const memoriesState = useMemories({ token: auth.token, user: auth.user });
  const prefs = useAppPreferences({ token: auth.token });

  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' && isMobileViewportWidth(window.innerWidth)
  );
  const [isSidebarOpen, setIsSidebarOpen] = useState(() =>
    typeof window === 'undefined' || getInitialSidebarOpen(window.innerWidth)
  );
  const [isBottom, setIsBottom] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(`(max-width: ${BREAKPOINTS.TABLET - 1}px)`);
    const onChange = (e) => { setIsMobileViewport(e.matches); setIsSidebarOpen(!e.matches); };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Modal visibility state
  const [lightboxData, setLightboxData] = useState(null);
  const [isVoiceModalOpen, setIsVoiceModalOpen] = useState(false);
  const [isRealTimeModalOpen, setIsRealTimeModalOpen] = useState(false);
  const [isMemoryModalOpen, setIsMemoryModalOpen] = useState(false);
  const [isPromptModalOpen, setIsPromptModalOpen] = useState(false);
  const [isCodeModalOpen, setIsCodeModalOpen] = useState(false);
  const [isLangModalOpen, setIsLangModalOpen] = useState(false);
  const [isAnalyticsModalOpen, setIsAnalyticsModalOpen] = useState(false);
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const [isDocumentModalOpen, setIsDocumentModalOpen] = useState(false);

  const handleOpenLightbox = useCallback((url, title) => setLightboxData({ url, title }), []);
  const abortStreamRef = useRef(null);
  const onAbortActiveStream = useCallback(() => {
    abortStreamRef.current?.();
  }, []);

  const conversationsState = useConversations({
    token: auth.token,
    onAbortActiveStream,
    onStopSpeech: speech.handleStopSpeech
  });

  const chatStream = useChatStream({
    token: auth.token,
    chatMessages: conversationsState.chatMessages,
    setChatMessages: conversationsState.setChatMessages,
    activeConvId: conversationsState.activeConvId,
    setActiveConvId: conversationsState.setActiveConvId,
    searchQuery: conversationsState.searchQuery,
    fetchConversations: conversationsState.fetchConversations,
    modelsCatalog: prefs.modelsCatalog,
    selectedModel: prefs.selectedModel,
    selectedLanguage: prefs.selectedLanguage,
    documentScope: prefs.documentScope,
    agentProfile: prefs.agentProfile,
    deepResearch: prefs.deepResearch,
    autoSpeak: speech.autoSpeak,
    handleSpeakMessage: speech.handleSpeakMessage,
    handleStopSpeech: speech.handleStopSpeech,
    notifyNewMemories: memoriesState.notifyNewMemories
  });

  useEffect(() => {
    abortStreamRef.current = chatStream.abortActiveStream;
  }, [chatStream.abortActiveStream]);

  const socket = useSocket({
    token: auth.token,
    activeConvId: conversationsState.activeConvId,
    activeAssistantMsgIdRef: chatStream.activeAssistantMsgIdRef,
    activeExecutionIdRef: chatStream.activeExecutionIdRef,
    setChatMessages: conversationsState.setChatMessages
  });

  const chatInputProps = {
    onSendMessage: chatStream.handleSendMessage,
    isLoading: chatStream.isLoading,
    onTypingStart: socket.handleTypingStart,
    onTypingStop: socket.handleTypingStop,
    selectedLanguage: prefs.selectedLanguage,
    onStopGeneration: chatStream.handleStopGeneration,
    isAuthenticated: Boolean(auth.token),
    hasActiveConversation: Boolean(conversationsState.activeConvId),
    documentScope: prefs.documentScope,
    onChangeDocumentScope: prefs.handleChangeDocumentScope,
    agentProfile: prefs.agentProfile,
    agentProfiles: prefs.agentProfiles,
    deepResearch: prefs.deepResearch,
    onToggleDeepResearch: prefs.setDeepResearch,
    onChangeAgentProfile: prefs.handleChangeAgentProfile
  };

  const activeTitle = conversationsState.activeConvId
    ? conversationsState.conversations.find((c) => c.id === conversationsState.activeConvId)?.title
    : 'New Chat';

  return (
    <div className="app-root">
      <div className="main-layout-wrapper">
        <ErrorBoundary sectionName="Sidebar">
          <Sidebar
          conversations={conversationsState.conversations}
          activeConvId={conversationsState.activeConvId}
          onSelectConversation={conversationsState.handleSelectConversation}
          onNewChat={conversationsState.handleNewChat}
          onRenameConversation={conversationsState.handleRenameConversation}
          onDeleteConversation={conversationsState.handleDeleteConversation}
          onClearAllConversations={conversationsState.handleClearAllConversations}
          searchQuery={conversationsState.searchQuery}
          onSearchChange={conversationsState.handleSearchChange}
          isOpen={isSidebarOpen}
          isMobile={isMobileViewport}
          onCloseDrawer={() => setIsSidebarOpen(false)}
          user={auth.user}
          savedAccounts={auth.savedAccounts}
          onSwitchAccount={auth.switchAccount}
          onAddAccount={() => auth.openAuthModal('login')}
          onOpenAuth={auth.openAuthModal}
          onLogoutAccount={auth.logoutAccount}
          onLogoutAllAccounts={auth.logoutAllAccounts}
          onOpenDeleteAccount={auth.openDeleteAccountModal}
          themeChoice={prefs.themeChoice}
          onSelectTheme={prefs.setThemeChoice}
          onlineUsers={socket.onlineUsers}
          onlineCount={socket.onlineCount}
          onOpenRealTimeModal={() => setIsRealTimeModalOpen(true)}
          />
        </ErrorBoundary>

        <div className="chat-viewport">
          <Header
            user={auth.user}
            savedAccounts={auth.savedAccounts}
            onSwitchAccount={auth.switchAccount}
            onAddAccount={() => auth.openAuthModal('login')}
            onLogoutAccount={auth.logoutAccount}
            onLogoutAllAccounts={auth.logoutAllAccounts}
            selectedModel={prefs.selectedModel}
            onSelectModel={prefs.setSelectedModel}
            modelsCatalog={prefs.modelsCatalog}
            modelsLoading={prefs.modelsLoading}
            modelsError={prefs.modelsError}
            modelSelectionNotice={prefs.modelSelectionNotice}
            onRetryModels={() => prefs.loadModelsCatalog()}
            themeChoice={prefs.themeChoice}
            onSelectTheme={prefs.setThemeChoice}
            onOpenAuth={auth.openAuthModal}
            onLogout={() => auth.logoutAccount()}
            onOpenDeleteAccount={auth.openDeleteAccountModal}
            isSidebarOpen={isSidebarOpen}
            onToggleSidebar={() => setIsSidebarOpen((prev) => !prev)}
            activeTitle={activeTitle}
            onOpenVoiceSettings={() => setIsVoiceModalOpen(true)}
            autoSpeak={speech.autoSpeak}
            onlineCount={socket.onlineCount}
            socketConnected={socket.socketConnected}
            onOpenRealTimeModal={() => setIsRealTimeModalOpen(true)}
            onOpenMemoryModal={() => setIsMemoryModalOpen(true)}
            memoryCount={memoriesState.memoryPagination.total || memoriesState.memories.length}
            onOpenPromptLibrary={() => setIsPromptModalOpen(true)}
            onOpenCodeAssistant={() => setIsCodeModalOpen(true)}
            onClearCurrentChat={conversationsState.handleClearCurrentChat}
            selectedLanguage={prefs.selectedLanguage}
            onSelectLanguage={prefs.handleSelectLanguage}
            onOpenMultiLanguageModal={() => setIsLangModalOpen(true)}
            onOpenAnalytics={() => setIsAnalyticsModalOpen(true)}
            onOpenSearch={() => setIsSearchModalOpen(true)}
            onOpenDocumentLibrary={() => setIsDocumentModalOpen(true)}
          />

          <MemoryBanners
            token={auth.token}
            memoryToast={memoriesState.memoryToast}
            pendingMemories={memoriesState.pendingMemories}
            pendingMemoryError={memoriesState.pendingMemoryError}
            confirmingMemoryId={memoriesState.confirmingMemoryId}
            onOpenMemoryModal={() => setIsMemoryModalOpen(true)}
            onConfirmPendingMemory={memoriesState.handleConfirmPendingMemory}
            onRejectPendingMemory={memoriesState.handleRejectPendingMemory}
          />

          {!isBottom && <ChatInput {...chatInputProps} />}

          <ErrorBoundary sectionName="Chat" onReset={conversationsState.handleNewChat}>
            <ChatMessages
            chatMessages={conversationsState.chatMessages}
            user={auth.user}
            onOpenAuth={auth.openAuthModal}
            onSpeak={speech.handleSpeakMessage}
            onStopSpeech={speech.handleStopSpeech}
            speakingMsgId={speech.speakingMsgId}
            isBotTyping={socket.isBotTyping}
            typingUsers={socket.typingUsers}
            onSelectPrompt={(text) => {
              if (!chatStream.isLoading) chatStream.handleSendMessage(text, []);
            }}
            onOpenPromptLibrary={() => setIsPromptModalOpen(true)}
            onOpenCodeAssistant={() => setIsCodeModalOpen(true)}
            onOpenLightbox={handleOpenLightbox}
            onTranslateMessage={chatStream.handleTranslateMessage}
            onDismissTranslation={chatStream.handleDismissTranslation}
            translatedMessagesMap={chatStream.translatedMessagesMap}
            translatingMsgId={chatStream.translatingMsgId}
            selectedLanguage={prefs.selectedLanguage}
            onRegenerate={chatStream.handleRegenerate}
            onEditAndResend={chatStream.handleEditAndResend}
            onConfirmationDecision={chatStream.handleConfirmationDecision}
            isLoading={chatStream.isLoading}
            />
          </ErrorBoundary>

          {isBottom && <ChatInput {...chatInputProps} />}

          <div className="position-change">
            <button
              type="button"
              className="link"
              style={{ background: 'none', border: 'none', padding: 0, font: 'inherit' }}
              onClick={() => setIsBottom((prev) => !prev)}
            >
              {isBottom ? 'Move textbox to top' : 'Move textbox to bottom'}
            </button>
          </div>
        </div>
      </div>

      <AppModals
        auth={auth}
        speech={speech}
        socket={socket}
        memoriesState={memoriesState}
        conversationsState={conversationsState}
        chatStream={chatStream}
        selectedModel={prefs.selectedModel}
        selectedLanguage={prefs.selectedLanguage}
        onSelectLanguage={prefs.handleSelectLanguage}
        modals={{
          lightboxData, setLightboxData, isVoiceModalOpen, setIsVoiceModalOpen,
          isRealTimeModalOpen, setIsRealTimeModalOpen, isMemoryModalOpen, setIsMemoryModalOpen,
          isPromptModalOpen, setIsPromptModalOpen, isCodeModalOpen, setIsCodeModalOpen,
          isLangModalOpen, setIsLangModalOpen, isAnalyticsModalOpen, setIsAnalyticsModalOpen,
          isSearchModalOpen, setIsSearchModalOpen, isDocumentModalOpen, setIsDocumentModalOpen
        }}
      />

      {auth.isSwitchingAccount && (
        <div className="switching-accounts-overlay">
          <div className="switching-spinner"></div>
          <div className="switching-title">Switching accounts</div>
          <div className="switching-subtitle">Please wait</div>
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary sectionName="Application">
      <ToastProvider>
        <AuthProvider>
          <AppContent />
        </AuthProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}

export default App;
