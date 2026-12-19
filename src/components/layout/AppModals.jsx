import { lazy, Suspense } from 'react';
import { isAdminUser } from '../../utils/analyticsView';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { LoadingState } from '../ui/StateDisplay';

/**
 * Phase 6.10: Code-split all feature modals via React.lazy so their JS & CSS
 * chunks are downloaded only when the user actually opens each modal.
 */
const ImageLightboxModal = lazy(() =>
  import('../chat/ImageLightbox').then((m) => ({ default: m.ImageLightboxModal }))
);
const VoiceAssistantControls = lazy(() =>
  import('../VoiceAssistantControls').then((m) => ({ default: m.VoiceAssistantControls }))
);
const RealTimeStatusModal = lazy(() =>
  import('../RealTimeStatusModal').then((m) => ({ default: m.RealTimeStatusModal }))
);
const AuthModal = lazy(() =>
  import('../AuthModal').then((m) => ({ default: m.AuthModal }))
);
const DeleteAccountModal = lazy(() =>
  import('../DeleteAccountModal').then((m) => ({ default: m.DeleteAccountModal }))
);
const AIMemoryModal = lazy(() =>
  import('../AIMemoryModal').then((m) => ({ default: m.AIMemoryModal }))
);
const PromptLibraryModal = lazy(() =>
  import('../PromptLibraryModal').then((m) => ({ default: m.PromptLibraryModal }))
);
const CodeAssistantModal = lazy(() =>
  import('../CodeAssistantModal').then((m) => ({ default: m.CodeAssistantModal }))
);
const MultiLanguageModal = lazy(() =>
  import('../MultiLanguageModal').then((m) => ({ default: m.MultiLanguageModal }))
);
const AnalyticsDashboardModal = lazy(() =>
  import('../AnalyticsDashboardModal').then((m) => ({ default: m.AnalyticsDashboardModal }))
);
const DocumentLibrary = lazy(() =>
  import('../DocumentLibrary').then((m) => ({ default: m.DocumentLibrary }))
);
const GlobalSearchModal = lazy(() =>
  import('../GlobalSearchModal').then((m) => ({ default: m.GlobalSearchModal }))
);

function ModalLoadingFallback() {
  return (
    <div className="ui-confirm-overlay" role="status" aria-live="polite">
      <div className="ui-confirm-card">
        <LoadingState message="Loading dialog..." />
      </div>
    </div>
  );
}

export function AppModals({
  auth,
  speech,
  socket,
  memoriesState,
  conversationsState,
  chatStream,
  modals,
  selectedModel,
  selectedLanguage,
  onSelectLanguage
}) {
  return (
    <ErrorBoundary sectionName="Dialog">
      <Suspense fallback={<ModalLoadingFallback />}>
        {Boolean(modals.lightboxData) && (
          <ImageLightboxModal
            isOpen={Boolean(modals.lightboxData)}
            imageData={modals.lightboxData}
            onClose={() => modals.setLightboxData(null)}
          />
        )}

        {modals.isVoiceModalOpen && (
          <VoiceAssistantControls
            isOpen={modals.isVoiceModalOpen}
            onClose={() => modals.setIsVoiceModalOpen(false)}
            autoSpeak={speech.autoSpeak}
            onToggleAutoSpeak={speech.handleToggleAutoSpeak}
            selectedVoice={speech.selectedVoice}
            onSelectVoice={speech.setSelectedVoice}
            speechRate={speech.speechRate}
            onChangeSpeechRate={speech.setSpeechRate}
            speechPitch={speech.speechPitch}
            onChangeSpeechPitch={speech.setSpeechPitch}
            availableVoices={speech.availableVoices}
            token={auth.token}
            onSendTranscript={(text) => chatStream.handleSendMessage(text, [])}
          />
        )}

        {modals.isRealTimeModalOpen && (
          <RealTimeStatusModal
            isOpen={modals.isRealTimeModalOpen}
            onClose={() => modals.setIsRealTimeModalOpen(false)}
            socketConnected={socket.socketConnected}
            onlineUsers={socket.onlineUsers}
            onlineCount={socket.onlineCount}
            pingLatency={socket.pingLatency}
            user={auth.user}
            onCheckPing={socket.handleCheckPing}
          />
        )}

        {auth.isAuthModalOpen && (
          <AuthModal
            isOpen={auth.isAuthModalOpen}
            onClose={auth.closeAuthModal}
            initialTab={auth.authModalTab}
            onAuthSuccess={auth.handleAuthSuccess}
          />
        )}

        {auth.isDeleteModalOpen && (
          <DeleteAccountModal
            isOpen={auth.isDeleteModalOpen}
            onClose={auth.closeDeleteAccountModal}
            user={auth.user}
            token={auth.token}
            savedAccounts={auth.savedAccounts}
            targetAccount={auth.targetDeleteAccount}
            onAccountDeleted={auth.handleAccountDeleted}
          />
        )}

        {modals.isMemoryModalOpen && (
          <AIMemoryModal
            isOpen={modals.isMemoryModalOpen}
            onClose={() => modals.setIsMemoryModalOpen(false)}
            memories={memoriesState.memories}
            pendingMemories={memoriesState.pendingMemories}
            pagination={memoriesState.memoryPagination}
            isLoadingMemories={memoriesState.isLoadingMemories}
            mongoStatus={memoriesState.mongoStatus}
            onAddMemory={memoriesState.handleAddMemory}
            onEditMemory={memoriesState.handleEditMemory}
            onDeleteMemory={memoriesState.handleDeleteMemory}
            onClearAllMemories={memoriesState.handleClearAllMemories}
            onPageChange={(nextPage) =>
              memoriesState.fetchMemories(nextPage, memoriesState.memoryPagination.limit)
            }
            onConfirmPendingMemory={memoriesState.handleConfirmPendingMemory}
            onRejectPendingMemory={memoriesState.handleRejectPendingMemory}
            confirmingMemoryId={memoriesState.confirmingMemoryId}
          />
        )}

        {modals.isPromptModalOpen && (
          <PromptLibraryModal
            isOpen={modals.isPromptModalOpen}
            onClose={() => modals.setIsPromptModalOpen(false)}
            onSelectPrompt={(text) => chatStream.handleSendMessage(text, [])}
          />
        )}

        {modals.isCodeModalOpen && (
          <CodeAssistantModal
            isOpen={modals.isCodeModalOpen}
            onClose={() => modals.setIsCodeModalOpen(false)}
            onSendToChat={(text) => chatStream.handleSendMessage(text, [])}
            selectedModel={selectedModel}
            token={auth.token}
          />
        )}

        {modals.isLangModalOpen && (
          <MultiLanguageModal
            isOpen={modals.isLangModalOpen}
            onClose={() => modals.setIsLangModalOpen(false)}
            selectedLanguage={selectedLanguage}
            onSelectLanguage={onSelectLanguage}
          />
        )}

        {modals.isAnalyticsModalOpen && (
          <AnalyticsDashboardModal
            isOpen={modals.isAnalyticsModalOpen}
            onClose={() => modals.setIsAnalyticsModalOpen(false)}
            token={auth.token}
            user={auth.user}
          />
        )}

        {modals.isDocumentModalOpen && (
          <DocumentLibrary
            isOpen={modals.isDocumentModalOpen}
            onClose={() => modals.setIsDocumentModalOpen(false)}
            token={auth.token}
            activeConversationId={conversationsState.activeConvId}
            onOpenAuth={auth.openAuthModal}
          />
        )}

        {modals.isSearchModalOpen && (
          <GlobalSearchModal
            isOpen={modals.isSearchModalOpen}
            onClose={() => modals.setIsSearchModalOpen(false)}
            token={auth.token}
            onSelectConversation={(convId) => {
              conversationsState.handleSelectConversation(convId);
              modals.setIsSearchModalOpen(false);
            }}
            onSelectPrompt={(text) => {
              if (!chatStream.isLoading) chatStream.handleSendMessage(text, []);
              modals.setIsSearchModalOpen(false);
            }}
            onRunCommand={(cmdStr) => {
              const cmd = cmdStr.toLowerCase();
              if (cmd === '/code') modals.setIsCodeModalOpen(true);
              else if (cmd === '/translate') modals.setIsLangModalOpen(true);
              else if (cmd === '/memory') modals.setIsMemoryModalOpen(true);
              else if (cmd === '/voice') modals.setIsVoiceModalOpen(true);
              else if (cmd === '/prompt') modals.setIsPromptModalOpen(true);
              else if (cmd === '/analytics' && isAdminUser(auth.user)) modals.setIsAnalyticsModalOpen(true);
              else if (cmd === '/clear') conversationsState.handleClearCurrentChat();
              else if (!chatStream.isLoading) chatStream.handleSendMessage(`${cmdStr} `, []);
              modals.setIsSearchModalOpen(false);
            }}
            onOpenMemoryModal={() => {
              modals.setIsMemoryModalOpen(true);
              modals.setIsSearchModalOpen(false);
            }}
          />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}

export default AppModals;
