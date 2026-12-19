/**
 * Phase 6.6: Screen-reader announcement state machine for chat streaming & typing.
 *
 * Produces polite status announcements ONLY on meaningful lifecycle transitions:
 * - typing / responding start
 * - completion
 * - user cancellation (stop)
 * - error / timeout
 *
 * Explicitly avoids announcing individual streamed tokens or re-reading message text.
 */

export function getChatStatusPhase({ isLoading = false, isBotTyping = false, latestRobotMessage = null } = {}) {
  if (isLoading || latestRobotMessage?.isStreaming) {
    return 'streaming';
  }
  if (isBotTyping) {
    return 'typing';
  }
  if (latestRobotMessage?.stopped || latestRobotMessage?.executionStatus === 'cancelled') {
    return 'stopped';
  }
  if (
    latestRobotMessage?.executionStatus === 'timed_out' ||
    (typeof latestRobotMessage?.message === 'string' && latestRobotMessage.message.startsWith('⚠️'))
  ) {
    return 'error';
  }
  if (latestRobotMessage && latestRobotMessage.message && latestRobotMessage.message !== '__loading__') {
    return 'complete';
  }
  return 'idle';
}

export function getAnnouncementForTransition(prevPhase, nextPhase) {
  if (prevPhase === nextPhase) return null;

  if (nextPhase === 'streaming') {
    return 'Assistant is responding.';
  }
  if (nextPhase === 'typing') {
    return 'Assistant is typing.';
  }
  if (nextPhase === 'stopped' && (prevPhase === 'streaming' || prevPhase === 'typing')) {
    return 'Generation stopped.';
  }
  if (nextPhase === 'error' && (prevPhase === 'streaming' || prevPhase === 'typing')) {
    return 'Assistant response failed.';
  }
  if (nextPhase === 'complete' && (prevPhase === 'streaming' || prevPhase === 'typing')) {
    return 'Assistant response complete.';
  }
  return null;
}
