/**
 * Phase 6.10: Variable-Height Virtualization Window Calculator for Long Chats
 *
 * Keeps conversations with <= VIRTUALIZATION_THRESHOLD messages unvirtualized
 * (zero overhead) and slices long conversations (hundreds/thousands of messages)
 * into a visible window + overscan with exact measured-height caching.
 */

export const VIRTUALIZATION_THRESHOLD = 60;
export const DEFAULT_ESTIMATED_HEIGHT = 132;
export const DEFAULT_OVERSCAN = 8;

/**
 * Returns the measured height for a message if recorded, otherwise a fast
 * heuristic estimate based on text length, code blocks, and attachments.
 */
export function estimateMessageHeight(msg, measuredHeights = null) {
  if (msg?.id && measuredHeights && typeof measuredHeights.get === 'function') {
    const measured = measuredHeights.get(msg.id);
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 20) {
      return measured;
    }
  }
  const text = typeof msg?.message === 'string' ? msg.message : '';
  const lineCount = Math.min(20, Math.max(1, Math.ceil(text.length / 80) + (text.match(/\n/g)?.length || 0)));
  const hasCode = text.includes('```');
  const hasAttachments = Array.isArray(msg?.attachments) && msg.attachments.length > 0;
  return Math.min(480, Math.max(76, 56 + lineCount * 20 + (hasCode ? 90 : 0) + (hasAttachments ? 64 : 0)));
}

/**
 * Computes the visible message index range [startIndex, endIndex] and spacer heights
 * for variable-height messages.
 */
export function computeVirtualWindow({
  messages = [],
  measuredHeights = null,
  scrollTop = 0,
  viewportHeight = 600,
  overscan = DEFAULT_OVERSCAN,
  threshold = VIRTUALIZATION_THRESHOLD
} = {}) {
  const count = Array.isArray(messages) ? messages.length : 0;
  if (count === 0) {
    return {
      isVirtualized: false,
      startIndex: 0,
      endIndex: -1,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0
    };
  }

  if (count <= threshold) {
    return {
      isVirtualized: false,
      startIndex: 0,
      endIndex: count - 1,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0
    };
  }

  const safeScrollTop = Math.max(0, Number(scrollTop) || 0);
  const safeViewport = Math.max(200, Number(viewportHeight) || 600);
  const viewBottom = safeScrollTop + safeViewport;

  const heights = new Array(count);
  let totalHeight = 0;
  for (let i = 0; i < count; i += 1) {
    const h = estimateMessageHeight(messages[i], measuredHeights);
    heights[i] = h;
    totalHeight += h;
  }

  let acc = 0;
  let visibleStart = 0;
  let visibleEnd = count - 1;
  let foundStart = false;

  for (let i = 0; i < count; i += 1) {
    const itemBottom = acc + heights[i];
    if (!foundStart && itemBottom >= safeScrollTop) {
      visibleStart = i;
      foundStart = true;
    }
    if (acc > viewBottom) {
      visibleEnd = Math.max(visibleStart, i - 1);
      break;
    }
    acc = itemBottom;
  }

  const startIndex = Math.max(0, visibleStart - overscan);
  let endIndex = Math.min(count - 1, visibleEnd + overscan);

  // Always keep an actively streaming tail message mounted when near the bottom
  const lastMsg = messages[count - 1];
  if (lastMsg?.isStreaming && totalHeight - viewBottom <= safeViewport * 1.5) {
    endIndex = count - 1;
  }

  let topSpacerHeight = 0;
  for (let i = 0; i < startIndex; i += 1) {
    topSpacerHeight += heights[i];
  }

  let bottomSpacerHeight = 0;
  for (let i = endIndex + 1; i < count; i += 1) {
    bottomSpacerHeight += heights[i];
  }

  return {
    isVirtualized: true,
    startIndex,
    endIndex,
    topSpacerHeight: Math.round(topSpacerHeight),
    bottomSpacerHeight: Math.round(bottomSpacerHeight),
    totalHeight: Math.round(totalHeight)
  };
}
