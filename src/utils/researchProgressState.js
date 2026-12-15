/**
 * Phase 4.6: Pure Frontend Deep Research Progress State Helpers
 *
 * Resilient against duplicate, out-of-order, and reconnect events using
 * monotonic stage ranks and executionId correlation.
 */

export const RESEARCH_EVENTS = Object.freeze([
  'research:started',
  'research:planning',
  'research:plan_ready',
  'research:search_started',
  'research:search_completed',
  'research:fetch_started',
  'research:fetch_completed',
  'research:source_summarized',
  'research:synthesis_started',
  'research:completed',
  'research:failed',
  'research:cancelled',
  'research:limit_reached'
]);

const STAGE_ORDER = Object.freeze({
  started: 0,
  planning: 1,
  searching: 2,
  fetching: 3,
  summarizing: 4,
  synthesizing: 5,
  completed: 6,
  limit_reached: 6,
  cancelled: 6,
  failed: 6
});

export const STAGE_LABELS = Object.freeze({
  started: 'Starting deep research…',
  planning: 'Planning research queries…',
  searching: 'Searching public sources…',
  fetching: 'Fetching & verifying webpages…',
  summarizing: 'Summarizing source evidence…',
  synthesizing: 'Synthesizing grounded answer…',
  completed: 'Deep research completed',
  limit_reached: 'Research limit reached (partial findings)',
  cancelled: 'Deep research cancelled',
  failed: 'Deep research failed'
});

export function getResearchStageLabel(stage) {
  return STAGE_LABELS[stage] || 'Researching…';
}

function inferStageFromEvent(eventName, payloadStage) {
  if (payloadStage && Object.prototype.hasOwnProperty.call(STAGE_ORDER, payloadStage)) {
    return payloadStage;
  }
  switch (eventName) {
    case 'research:started':
      return 'started';
    case 'research:planning':
    case 'research:plan_ready':
      return 'planning';
    case 'research:search_started':
    case 'research:search_completed':
      return 'searching';
    case 'research:fetch_started':
    case 'research:fetch_completed':
      return 'fetching';
    case 'research:source_summarized':
      return 'summarizing';
    case 'research:synthesis_started':
      return 'synthesizing';
    case 'research:completed':
      return 'completed';
    case 'research:cancelled':
      return 'cancelled';
    case 'research:failed':
      return 'failed';
    case 'research:limit_reached':
      return 'limit_reached';
    default:
      return 'started';
  }
}

/**
 * Pure reducer applying a research progress event monotonically (safe against duplicates & out-of-order frames).
 */
export function applyResearchEvent(prev = null, payload = null) {
  if (!payload || typeof payload !== 'object') return prev;

  const incomingExecId = payload.executionId || prev?.executionId || null;
  if (prev?.executionId && incomingExecId && prev.executionId !== incomingExecId) {
    return prev;
  }

  const incomingStage = inferStageFromEvent(payload.event, payload.stage);
  const prevRank = prev?.stage ? (STAGE_ORDER[prev.stage] ?? 0) : -1;
  const nextRank = STAGE_ORDER[incomingStage] ?? 0;

  // Ignore stale/out-of-order stage regressions (except terminal overrides)
  const isTerminal = ['completed', 'cancelled', 'failed'].includes(incomingStage);
  const wasTerminal = ['completed', 'cancelled', 'failed'].includes(prev?.stage);
  if (wasTerminal && !isTerminal) {
    return prev;
  }

  const nextStage = nextRank >= prevRank ? incomingStage : prev.stage;

  return {
    executionId: incomingExecId,
    stage: nextStage,
    status: payload.status || (isTerminal ? incomingStage : (prev?.status || 'running')),
    queriesTotal: Math.max(prev?.queriesTotal || 0, Number(payload.queriesTotal) || 0),
    queriesCompleted: Math.max(prev?.queriesCompleted || 0, Number(payload.queriesCompleted) || 0),
    sourcesDiscovered: Math.max(prev?.sourcesDiscovered || 0, Number(payload.sourcesDiscovered) || 0),
    sourcesFetched: Math.max(prev?.sourcesFetched || 0, Number(payload.sourcesFetched) || 0),
    sourcesFailed: Math.max(prev?.sourcesFailed || 0, Number(payload.sourcesFailed) || 0),
    sourcesSummarized: Math.max(prev?.sourcesSummarized || 0, Number(payload.sourcesSummarized) || 0),
    elapsedMs: Math.max(prev?.elapsedMs || 0, Number(payload.elapsedMs) || 0),
    terminationReason: payload.terminationReason ?? prev?.terminationReason ?? null,
    errorCode: payload.errorCode ?? prev?.errorCode ?? null
  };
}

export function applyResearchEventToMessages(messages, messageId, payload) {
  if (!Array.isArray(messages) || !messageId || !payload) return messages;
  return messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    return {
      ...msg,
      researchProgress: applyResearchEvent(msg.researchProgress || null, payload)
    };
  });
}

/**
 * Recovers active research execution status after a Socket.IO reconnect.
 */
export async function fetchResearchExecutionStatus({
  executionId,
  token = null,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!executionId || !token) return null;
  try {
    const res = await fetchImpl(`/api/chat/executions/${encodeURIComponent(executionId)}/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.researchState || null;
  } catch {
    return null;
  }
}
