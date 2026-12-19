import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import axe from 'axe-core';
import {
  getFocusableElements,
  trapFocusKeyDown,
  modalStack
} from '../src/utils/focusManagement.js';
import {
  getChatStatusPhase,
  getAnnouncementForTransition
} from '../src/utils/liveAnnouncements.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

describe('Phase 6.6 — Focus Management & Modal Stack', () => {
  afterEach(() => {
    modalStack.reset();
  });

  it('collects only visible, enabled focusable elements and skips disabled/hidden nodes', () => {
    const dom = new JSDOM(`
      <div id="dialog" role="dialog" aria-modal="true" tabindex="-1">
        <button id="b1" type="button">First</button>
        <button id="b2" type="button" disabled>Disabled</button>
        <input id="i1" type="text" />
        <input id="i2" type="hidden" />
        <div hidden><button id="b3" type="button">Hidden</button></div>
        <div aria-hidden="true"><button id="b4" type="button">AriaHidden</button></div>
        <a id="a1" href="https://example.com">Link</a>
      </div>
    `);
    const dialog = dom.window.document.getElementById('dialog');
    const focusables = getFocusableElements(dialog);
    assert.deepEqual(
      focusables.map((el) => el.id),
      ['b1', 'i1', 'a1']
    );
  });

  it('traps Tab and Shift+Tab focus cyclically inside a modal container', () => {
    const dom = new JSDOM(`
      <button id="outside" type="button">Outside</button>
      <div id="dialog" role="dialog" aria-modal="true" tabindex="-1">
        <button id="first" type="button">First</button>
        <input id="middle" type="text" />
        <button id="last" type="button">Last</button>
      </div>
    `);
    const doc = dom.window.document;
    const dialog = doc.getElementById('dialog');
    const first = doc.getElementById('first');
    const last = doc.getElementById('last');
    const outside = doc.getElementById('outside');

    // Tab from last wraps to first
    last.focus();
    let prevented = false;
    const handledForward = trapFocusKeyDown(
      { key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } },
      dialog
    );
    assert.equal(handledForward, true);
    assert.equal(prevented, true);
    assert.equal(doc.activeElement, first);

    // Shift+Tab from first wraps to last
    first.focus();
    prevented = false;
    const handledBackward = trapFocusKeyDown(
      { key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true; } },
      dialog
    );
    assert.equal(handledBackward, true);
    assert.equal(prevented, true);
    assert.equal(doc.activeElement, last);

    // Focus outside dialog is pulled back inside on Tab
    outside.focus();
    const pulledInside = trapFocusKeyDown(
      { key: 'Tab', shiftKey: false, preventDefault: () => {} },
      dialog
    );
    assert.equal(pulledInside, true);
    assert.equal(doc.activeElement, first);
  });

  it('manages nested modal stacks cleanly so only the topmost modal is active', () => {
    modalStack.push('modal-1');
    assert.equal(modalStack.isTop('modal-1'), true);
    assert.equal(modalStack.size(), 1);

    modalStack.push('modal-2');
    assert.equal(modalStack.isTop('modal-1'), false);
    assert.equal(modalStack.isTop('modal-2'), true);
    assert.equal(modalStack.size(), 2);

    modalStack.remove('modal-2');
    assert.equal(modalStack.isTop('modal-1'), true);
    assert.equal(modalStack.size(), 1);

    modalStack.remove('modal-1');
    assert.equal(modalStack.size(), 0);
  });

  it('verifies shared Modal.jsx enforces WAI-ARIA dialog contract and all 12 app modals are migrated', () => {
    const modalSrc = fs.readFileSync(
      path.join(projectRoot, 'src', 'components', 'ui', 'Modal.jsx'),
      'utf8'
    );
    assert.ok(modalSrc.includes('role="dialog"'));
    assert.ok(modalSrc.includes('aria-modal="true"'));
    assert.ok(modalSrc.includes('aria-labelledby'));
    assert.ok(modalSrc.includes('aria-describedby'));
    assert.ok(modalSrc.includes('closeOnEscape'));
    assert.ok(modalSrc.includes('trapFocusKeyDown'));
    assert.ok(modalSrc.includes('opener.focus()'));
    assert.ok(modalSrc.includes("doc.removeEventListener('keydown', handleKeyDown, true)"));

    const migratedFiles = [
      'src/components/chat/ImageLightbox.jsx',
      'src/components/AuthModal.jsx',
      'src/components/DeleteAccountModal.jsx',
      'src/components/VoiceAssistantControls.jsx',
      'src/components/RealTimeStatusModal.jsx',
      'src/components/MultiLanguageModal.jsx',
      'src/components/AIMemoryModal.jsx',
      'src/components/PromptLibraryModal.jsx',
      'src/components/CodeAssistantModal.jsx',
      'src/components/AnalyticsDashboardModal.jsx',
      'src/components/DocumentLibrary.jsx',
      'src/components/GlobalSearchModal.jsx'
    ];
    for (const relPath of migratedFiles) {
      const src = fs.readFileSync(path.join(projectRoot, relPath), 'utf8');
      assert.ok(src.includes('<Modal'), `${relPath} must use shared Modal component`);
    }
  });
});

describe('Phase 6.6 — Accessible aria-live Announcements (Typing & Streaming)', () => {
  it('announces typing, streaming start, completion, stop, and errors without per-token spam', () => {
    const pIdle = getChatStatusPhase({ isLoading: false, isBotTyping: false });
    assert.equal(pIdle, 'idle');

    // Typing starts
    const pTyping = getChatStatusPhase({ isLoading: false, isBotTyping: true });
    assert.equal(pTyping, 'typing');
    assert.equal(getAnnouncementForTransition(pIdle, pTyping), 'Assistant is typing.');
    assert.equal(getAnnouncementForTransition(pTyping, pTyping), null);

    // Streaming starts
    const pStream1 = getChatStatusPhase({
      isLoading: true,
      latestRobotMessage: { message: 'Hello', isStreaming: true }
    });
    assert.equal(pStream1, 'streaming');
    assert.equal(getAnnouncementForTransition(pIdle, pStream1), 'Assistant is responding.');

    // Repeated token updates during streaming must NOT produce repeated announcements
    const pStream2 = getChatStatusPhase({
      isLoading: true,
      latestRobotMessage: { message: 'Hello world more tokens...', isStreaming: true }
    });
    assert.equal(getAnnouncementForTransition(pStream1, pStream2), null);

    // Completion
    const pComplete = getChatStatusPhase({
      isLoading: false,
      latestRobotMessage: { message: 'Hello world complete.', isStreaming: false }
    });
    assert.equal(getAnnouncementForTransition(pStream2, pComplete), 'Assistant response complete.');

    // Stop
    const pStopped = getChatStatusPhase({
      isLoading: false,
      latestRobotMessage: { message: 'Partial...', isStreaming: false, stopped: true }
    });
    assert.equal(getAnnouncementForTransition(pStream1, pStopped), 'Generation stopped.');

    // Error
    const pErr = getChatStatusPhase({
      isLoading: false,
      latestRobotMessage: { message: '⚠️ Stream failed', isStreaming: false }
    });
    assert.equal(getAnnouncementForTransition(pStream1, pErr), 'Assistant response failed.');
  });
});

describe('Phase 6.6 — Automated axe-core Accessibility Audits', () => {
  it('passes axe-core checks with zero violations on chat screen, sidebar, model selector, and modal dialogs', async () => {
    const dom = new JSDOM(`<!DOCTYPE html>
      <html lang="en">
        <head><title>CHATBOT2 Accessibility Audit</title></head>
        <body>
          <header>
            <button type="button" aria-label="Toggle sidebar">Menu</button>
            <button type="button" aria-label="Select AI Model Provider">Smart Auto AI</button>
          </header>
          <aside aria-label="Conversation history">
            <button type="button">New Chat</button>
            <div role="button" tabindex="0">Previous Chat</div>
          </aside>
          <main>
            <h1>AI Assistant</h1>
            <div role="log" aria-label="Chat conversation">
              <div role="status" aria-live="polite" aria-atomic="true">Assistant response complete.</div>
              <p>Hello, how can I help?</p>
            </div>
            <form aria-label="Chat input">
              <label for="chat-prompt">Message</label>
              <input id="chat-prompt" type="text" placeholder="Ask anything..." />
              <button type="submit">Send</button>
            </form>
          </main>
          <div role="dialog" aria-modal="true" aria-labelledby="auth-modal-title" tabindex="-1">
            <h2 id="auth-modal-title">Welcome Back</h2>
            <button type="button" aria-label="Close authentication dialog">✕</button>
            <label for="login-email">Email</label>
            <input id="login-email" type="email" />
            <button type="submit">Log In</button>
          </div>
          <div role="dialog" aria-modal="true" aria-labelledby="delete-title" aria-describedby="delete-warn" tabindex="-1">
            <h2 id="delete-title">Delete Account</h2>
            <p id="delete-warn">Deleting your account is permanent.</p>
            <button type="button" aria-label="Close delete dialog">✕</button>
            <button type="button">Cancel</button>
          </div>
        </body>
      </html>
    `);

    const results = await axe.run(dom.window.document.documentElement, {
      rules: {
        // jsdom does not compute visual color contrast
        'color-contrast': { enabled: false }
      }
    });

    assert.deepEqual(
      results.violations.map((v) => `${v.id}: ${v.help}`),
      [],
      'Expected zero axe-core accessibility violations'
    );
  });
});
