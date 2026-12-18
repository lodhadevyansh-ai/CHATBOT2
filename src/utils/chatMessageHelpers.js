/**
 * Phase 6.4: Pure helpers for chat message actions, provider/usage badges,
 * auto-scroll detection, history construction, and persisted ID resolution.
 */

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

const PROVIDER_LABELS = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  tool: 'Tool'
};

export function isValidObjectId(value) {
  return typeof value === 'string' && OBJECT_ID_RE.test(value.trim());
}

/**
 * Resolves the MongoDB Message._id for a frontend message object, handling both:
 * - freshly reconciled messages (`id` or `persistedMessageId` is a 24-hex ObjectId)
 * - hydrated conversation messages (`id: "<oid>-q"` / `persistedMessageId: "<oid>"`)
 */
export function resolvePersistedMessageId(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (isValidObjectId(msg.persistedMessageId)) {
    return msg.persistedMessageId.trim();
  }
  if (isValidObjectId(msg.id)) {
    return msg.id.trim();
  }
  if (typeof msg.id === 'string') {
    const stripped = msg.id.replace(/-(q|a)$/i, '').trim();
    if (isValidObjectId(stripped)) return stripped;
  }
  return null;
}

/**
 * Builds [{ question, answer }] pairs from an ordered flat chatMessages array.
 */
export function buildHistoryPairs(messages = []) {
  if (!Array.isArray(messages)) return [];
  const filtered = messages.filter((m) => m && m.message !== '__loading__');
  const pairs = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const curr = filtered[i];
    const next = filtered[i + 1];
    if (curr.sender === 'user' && next && next.sender === 'robot') {
      pairs.push({ question: curr.message || '', answer: next.message || '' });
    }
  }
  return pairs;
}

/**
 * Determines whether a scrollable container is close enough to the bottom
 * to auto-scroll on new streamed tokens without hijacking manual upward scrolling.
 */
export function isNearBottom(container, thresholdPx = 100) {
  if (!container) return true;
  const scrollHeight = Number(container.scrollHeight) || 0;
  const scrollTop = Number(container.scrollTop) || 0;
  const clientHeight = Number(container.clientHeight) || 0;
  if (scrollHeight <= clientHeight) return true;
  return scrollHeight - (scrollTop + clientHeight) <= thresholdPx;
}

/**
 * Formats a provider slug into a clean user-facing label without fabricating unknown values.
 */
export function formatProviderLabel(provider) {
  if (typeof provider !== 'string' || !provider.trim()) return null;
  const key = provider.trim().toLowerCase();
  return PROVIDER_LABELS[key] || provider.trim();
}

function toValidTokenNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * Extracts normalized, honest per-message provider and usage metadata for display.
 * Never fabricates missing token counts, provider names, or costs.
 * Returns null when no trustworthy metadata is present.
 */
export function buildUsageBadgeData({
  provider = null,
  model = null,
  usage = null,
  fallbackFrom = null,
  latencyMs = null,
  costEstimate = null
} = {}) {
  const providerLabel = formatProviderLabel(provider);
  const modelLabel = typeof model === 'string' && model.trim() ? model.trim() : null;
  const fallbackLabel = formatProviderLabel(fallbackFrom);

  const inputTokens = toValidTokenNumber(usage?.prompt ?? usage?.promptTokens ?? usage?.inputTokens);
  const outputTokens = toValidTokenNumber(usage?.completion ?? usage?.completionTokens ?? usage?.outputTokens);
  let totalTokens = toValidTokenNumber(usage?.total ?? usage?.totalTokens);
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }

  const hasTokens = inputTokens !== null || outputTokens !== null || totalTokens !== null;
  const validLatencyMs =
    typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0
      ? Math.round(latencyMs)
      : null;

  const rawCost =
    typeof costEstimate === 'number'
      ? costEstimate
      : typeof costEstimate?.estimatedUsd === 'number'
        ? costEstimate.estimatedUsd
        : typeof costEstimate?.totalCostUsd === 'number'
          ? costEstimate.totalCostUsd
          : null;
  const validCostUsd =
    typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost > 0
      ? rawCost
      : null;

  if (!providerLabel && !modelLabel && !hasTokens && validLatencyMs === null && validCostUsd === null) {
    return null;
  }

  let compactTokensLabel = null;
  if (inputTokens !== null && outputTokens !== null) {
    compactTokensLabel = `↑${inputTokens.toLocaleString()} ↓${outputTokens.toLocaleString()}`;
  } else if (totalTokens !== null) {
    compactTokensLabel = `${totalTokens.toLocaleString()} tok`;
  } else if (outputTokens !== null) {
    compactTokensLabel = `↓${outputTokens.toLocaleString()}`;
  } else if (inputTokens !== null) {
    compactTokensLabel = `↑${inputTokens.toLocaleString()}`;
  }

  const costLabel =
    validCostUsd !== null
      ? validCostUsd < 0.0001
        ? '<$0.0001'
        : `$${validCostUsd.toFixed(4)}`
      : null;

  return {
    providerLabel,
    modelLabel,
    fallbackLabel,
    inputTokens,
    outputTokens,
    totalTokens,
    compactTokensLabel,
    latencyMs: validLatencyMs,
    costUsd: validCostUsd,
    costLabel,
    hasDetails: Boolean(hasTokens || validLatencyMs !== null || fallbackLabel || costLabel)
  };
}

/**
 * Safely copies plain text to the clipboard using navigator.clipboard with graceful fallback.
 * Returns { ok: boolean, error?: string }.
 */
export async function copyPlainTextToClipboard(text, clipboardImpl = undefined) {
  const safeText = typeof text === 'string' ? text : '';
  if (!safeText) {
    return { ok: false, error: 'Nothing to copy.' };
  }

  try {
    const clip = clipboardImpl !== undefined ? clipboardImpl : globalThis?.navigator?.clipboard;
    if (clip && typeof clip.writeText === 'function') {
      await clip.writeText(safeText);
      return { ok: true };
    }
    return { ok: false, error: 'Clipboard access is unavailable in this browser context.' };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Clipboard permission denied.'
    };
  }
}
