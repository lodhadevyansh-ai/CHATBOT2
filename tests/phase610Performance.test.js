import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VIRTUALIZATION_THRESHOLD,
  estimateMessageHeight,
  computeVirtualWindow
} from '../src/utils/chatVirtualization.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function makeMessages(count, { lastStreaming = false } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    sender: i % 2 === 0 ? 'user' : 'robot',
    message:
      i % 5 === 0
        ? `Message ${i}\n\`\`\`js\nconst x = ${i};\nconsole.log(x);\n\`\`\``
        : `Short message #${i}`,
    isStreaming: lastStreaming && i === count - 1
  }));
}

describe('Phase 6.10 — Variable-Height Chat Virtualization', () => {
  it('handles empty and small conversations without virtualization overhead', () => {
    const emptyWin = computeVirtualWindow({ messages: [] });
    assert.equal(emptyWin.isVirtualized, false);
    assert.equal(emptyWin.endIndex, -1);

    const small = makeMessages(25);
    const smallWin = computeVirtualWindow({ messages: small, scrollTop: 0, viewportHeight: 600 });
    assert.equal(smallWin.isVirtualized, false);
    assert.equal(smallWin.startIndex, 0);
    assert.equal(smallWin.endIndex, 24);
    assert.equal(smallWin.topSpacerHeight, 0);
    assert.equal(smallWin.bottomSpacerHeight, 0);
  });

  it('virtualizes conversations with hundreds and thousands of messages and supports variable measured heights', () => {
    const messages = makeMessages(1500);
    const measured = new Map([
      ['msg-0', 95],
      ['msg-1', 420],
      ['msg-500', 310]
    ]);

    assert.equal(estimateMessageHeight(messages[0], measured), 95);
    assert.equal(estimateMessageHeight(messages[1], measured), 420);
    assert.ok(estimateMessageHeight(messages[5], null) > estimateMessageHeight(messages[2], null));

    const midWin = computeVirtualWindow({
      messages,
      measuredHeights: measured,
      scrollTop: 40000,
      viewportHeight: 700
    });
    assert.equal(midWin.isVirtualized, true);
    const renderedCount = midWin.endIndex - midWin.startIndex + 1;
    assert.ok(renderedCount < 60, `Expected bounded visible slice, got ${renderedCount}`);
    assert.ok(midWin.topSpacerHeight > 0);
    assert.ok(midWin.bottomSpacerHeight > 0);
    assert.ok(midWin.totalHeight > 100000);
  });

  it('always keeps an actively streaming tail message mounted when near the bottom', () => {
    const messages = makeMessages(VIRTUALIZATION_THRESHOLD + 40, { lastStreaming: true });
    const full = computeVirtualWindow({
      messages,
      scrollTop: 0,
      viewportHeight: 600
    });
    const nearBottomWin = computeVirtualWindow({
      messages,
      scrollTop: Math.max(0, full.totalHeight - 650),
      viewportHeight: 600
    });
    assert.equal(nearBottomWin.isVirtualized, true);
    assert.equal(nearBottomWin.endIndex, messages.length - 1);
  });
});

describe('Phase 6.10 — Modal Code Splitting & React.memo Architecture', () => {
  it('lazy-loads all 12 modals in AppModals.jsx with Suspense, ErrorBoundary, and conditional mounting', () => {
    const src = fs.readFileSync(
      path.join(projectRoot, 'src', 'components', 'layout', 'AppModals.jsx'),
      'utf8'
    );
    const lazyCalls = src.match(/\blazy\(\(\)\s*=>/g) || [];
    assert.equal(lazyCalls.length, 12, 'Expected all 12 modals to use React.lazy');
    assert.ok(src.includes('<Suspense fallback={<ModalLoadingFallback />}>'));
    assert.ok(src.includes('<ErrorBoundary'));
    assert.ok(src.includes('{modals.isAnalyticsModalOpen && ('));
    assert.ok(src.includes('{modals.isDocumentModalOpen && ('));
    assert.ok(src.includes('{modals.isMemoryModalOpen && ('));
  });

  it('memoizes ChatMessage, FormattedMessage, MessageMetadata, and MessageActions with React.memo', () => {
    const files = [
      'src/components/chat/ChatMessage.jsx',
      'src/components/chat/FormattedMessage.jsx',
      'src/components/chat/MessageMetadata.jsx',
      'src/components/chat/MessageActions.jsx'
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
      assert.ok(src.includes('memo('), `${rel} must be wrapped with React.memo`);
    }
  });
});
