/**
 * Phase 4.7: Pure Frontend HITL Confirmation State & API Helpers
 *
 * Manages pending/resolved tool confirmation requests, handles duplicate/out-of-order
 * Socket.IO events, expiration checks, double-click prevention, and reconnect recovery.
 */

export const CONFIRMATION_EVENTS = Object.freeze([
  'confirmation:requested',
  'confirmation:approved',
  'confirmation:denied',
  'confirmation:expired',
  'confirmation:cancelled'
]);

const TERMINAL_STATUSES = new Set(['APPROVED', 'DENIED', 'EXPIRED', 'CANCELLED', 'REJECTED']);

export function isConfirmationExpired(request, nowMs = Date.now()) {
  if (!request || typeof request !== 'object') return false;
  if (request.status === 'EXPIRED') return true;
  if (request.status !== 'PENDING') return false;
  const exp = Date.parse(request.expiresAt || '');
  return Number.isFinite(exp) && nowMs >= exp;
}

/**
 * Pure reducer that inserts or updates a confirmation record in a list.
 * Never regresses a terminal state back to PENDING on out-of-order events.
 */
export function upsertConfirmation(list = [], incoming = null) {
  if (!incoming || typeof incoming !== 'object' || !incoming.approvalId) return list;
  const arr = Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
  const idx = arr.findIndex((item) => item.approvalId === incoming.approvalId);

  if (idx === -1) {
    arr.push({ ...incoming });
    return arr;
  }

  const prev = arr[idx];
  if (TERMINAL_STATUSES.has(prev.status) && incoming.status === 'PENDING') {
    return arr;
  }

  arr[idx] = { ...prev, ...incoming };
  return arr;
}

export async function submitConfirmationDecision({
  approvalId,
  decision, // 'approve' | 'deny'
  token = null,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!approvalId || (decision !== 'approve' && decision !== 'deny')) {
    return { ok: false, error: 'Invalid confirmation decision.' };
  }
  if (!token) {
    return { ok: false, error: 'Authentication is required to respond to confirmation requests.' };
  }
  try {
    const res = await fetchImpl(
      `/api/chat/confirmations/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );
    const data = await res.json().catch(() => ({}));
    return {
      ok: res.ok,
      httpStatus: res.status,
      confirmation: data?.confirmation || null,
      error: res.ok ? null : (data?.error || `Failed to ${decision} confirmation.`),
      code: data?.code || null
    };
  } catch {
    return { ok: false, error: 'Network error while submitting confirmation decision.' };
  }
}

export async function fetchExecutionConfirmations({
  executionId,
  token = null,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!executionId || !token) return [];
  try {
    const res = await fetchImpl(
      `/api/chat/executions/${encodeURIComponent(executionId)}/confirmations`,
      {
        headers: { Authorization: `Bearer ${token}` }
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.confirmations) ? data.confirmations : [];
  } catch {
    return [];
  }
}
