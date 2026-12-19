import { ImageLightboxModal } from '../chat/ImageLightbox';
import { VoiceAssistantControls } from '../VoiceAssistantControls';
import { RealTimeStatusModal } from '../RealTimeStatusModal';
import { AuthModal } from '../AuthModal';
import { DeleteAccountModal } from '../DeleteAccountModal';
import { AIMemoryModal } from '../AIMemoryModal';
import { PromptLibraryModal } from '../PromptLibraryModal';
import { CodeAssistantModal } from '../CodeAssistantModal';
import { MultiLanguageModal } from '../MultiLanguageModal';
import { AnalyticsDashboardModal } from '../AnalyticsDashboardModal';
import { DocumentLibrary } from '../DocumentLibrary';
import { GlobalSearchModal } from '../GlobalSearchModal';
import { isAdminUser } from '../../utils/analyticsView';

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
    <>
      <ImageLightboxModal
        isOpen={Boolean(modals.lightboxData)}
        imageData={modals.lightboxData}
        onClose={() => modals.setLightboxData(null)}
      />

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

      <AuthModal
        isOpen={auth.isAuthModalOpen}
        onClose={auth.closeAuthModal}
        initialTab={auth.authModalTab}
        onAuthSuccess={auth.handleAuthSuccess}
      />

      <DeleteAccountModal
        isOpen={auth.isDeleteModalOpen}
        onClose={auth.closeDeleteAccountModal}
        user={auth.user}
        token={auth.token}
        savedAccounts={auth.savedAccounts}
        targetAccount={auth.targetDeleteAccount}
        onAccountDeleted={auth.handleAccountDeleted}
      />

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

      <PromptLibraryModal
        isOpen={modals.isPromptModalOpen}
        onClose={() => modals.setIsPromptModalOpen(false)}
        onSelectPrompt={(text) => chatStream.handleSendMessage(text, [])}
      />

      <CodeAssistantModal
        isOpen={modals.isCodeModalOpen}
        onClose={() => modals.setIsCodeModalOpen(false)}
        onSendToChat={(text) => chatStream.handleSendMessage(text, [])}
        selectedModel={selectedModel}
        token={auth.token}
      />

      <MultiLanguageModal
        isOpen={modals.isLangModalOpen}
        onClose={() => modals.setIsLangModalOpen(false)}
        selectedLanguage={selectedLanguage}
        onSelectLanguage={onSelectLanguage}
      />

      <AnalyticsDashboardModal
        isOpen={modals.isAnalyticsModalOpen}
        onClose={() => modals.setIsAnalyticsModalOpen(false)}
        token={auth.token}
        user={auth.user}
      />

      <DocumentLibrary
        isOpen={modals.isDocumentModalOpen}
        onClose={() => modals.setIsDocumentModalOpen(false)}
        token={auth.token}
        activeConversationId={conversationsState.activeConvId}
        onOpenAuth={auth.openAuthModal}
      />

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
    </>
  );
}

export default AppModals;
