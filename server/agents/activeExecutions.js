/**
 * Phase 4.4: Active Execution Registry & Ownership-Verified Cancellation
 *
 * Tracks in-flight agent executions in a concurrency-safe in-memory Map
 * so authenticated users (and rate-limited guests via their server-assigned guestId)
 * can explicitly cancel ONLY their own running execution.
 */

export function createActiveExecutionRegistry() {
  const active = new Map();

  function register(ctx) {
    if (!ctx || !ctx.executionId) return;
    active.set(ctx.executionId, {
      executionId: ctx.executionId,
      ownerKey: ctx.ownerKey || null,
      userId: ctx.userId || null,
      isGuest: Boolean(ctx.isGuest),
      conversationId: ctx.conversationId || null,
      startedAt: Date.now(),
      ctx
    });
  }

  function unregister(executionId) {
    if (!executionId) return false;
    return active.delete(executionId);
  }

  function get(executionId) {
    if (!executionId) return null;
    return active.get(executionId) || null;
  }

  /**
   * Cancels an active execution strictly after verifying server-side ownership.
   *
   * @param {{ executionId: string, ownerKey: string }} params
   * @returns {{ ok: boolean, status: 'cancelled' | 'already_cancelled' | 'not_found' | 'forbidden', executionId: string }}
   */
  function cancel({ executionId, ownerKey, reason = 'user_cancelled' } = {}) {
    if (!executionId || typeof executionId !== 'string') {
      return { ok: false, status: 'not_found', executionId: '' };
    }

    const entry = active.get(executionId.trim());
    if (!entry) {
      return { ok: false, status: 'not_found', executionId: executionId.trim() };
    }

    // Strict ownership verification: NEVER allow one user to cancel another user's execution
    if (!ownerKey || !entry.ownerKey || entry.ownerKey !== ownerKey) {
      return { ok: false, status: 'forbidden', executionId: entry.executionId };
    }

    if (entry.ctx.isCancelled()) {
      return { ok: true, status: 'already_cancelled', executionId: entry.executionId };
    }

    entry.ctx.cancel(reason);
    return { ok: true, status: 'cancelled', executionId: entry.executionId };
  }

  function size() {
    return active.size;
  }

  function clear() {
    for (const entry of active.values()) {
      try {
        entry.ctx.cleanup();
      } catch {
        // ignore
      }
    }
    active.clear();
  }

  return {
    register,
    unregister,
    get,
    cancel,
    size,
    clear
  };
}

export const activeExecutions = createActiveExecutionRegistry();
export default activeExecutions;
