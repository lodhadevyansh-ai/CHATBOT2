import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOAST_DEFAULTS,
  normalizeUiError,
  enqueueToast
} from '../src/utils/uiFeedback.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.jsx')) {
      results.push(full);
    }
  }
  return results;
}

describe('Phase 6.8 — Toast Queue, Deduplication & Error Normalization', () => {
  it('supports success, error, warning, info toasts, deduplicates rapid duplicates, and bounds queue size', () => {
    let list = [];
    list = enqueueToast(list, { type: 'success', message: 'Saved!' }, { now: 1000 });
    assert.equal(list.length, 1);
    assert.equal(list[0].type, 'success');
    assert.equal(list[0].duration, TOAST_DEFAULTS.DURATION_BY_TYPE.success);

    // Duplicate within dedupe window is suppressed
    const duped = enqueueToast(list, { type: 'success', message: 'Saved!' }, { now: 1500 });
    assert.equal(duped.length, 1);

    // Same message after dedupe window is allowed
    list = enqueueToast(list, { type: 'success', message: 'Saved!' }, { now: 5000 });
    assert.equal(list.length, 2);

    // Persistent error toast has duration 0
    list = enqueueToast(list, { type: 'error', message: 'Auth required', persistent: true }, { now: 5100 });
    assert.equal(list[2].persistent, true);
    assert.equal(list[2].duration, 0);

    // Empty message ignored
    const afterEmpty = enqueueToast(list, { type: 'info', message: '   ' }, { now: 5200 });
    assert.equal(afterEmpty.length, 3);

    // Bounds max visible toasts
    for (let i = 0; i < 8; i += 1) {
      list = enqueueToast(list, { type: 'info', message: `Msg ${i}` }, { now: 6000 + i });
    }
    assert.equal(list.length, TOAST_DEFAULTS.MAX_VISIBLE);
  });

  it('normalizes API errors safely, suppresses AbortError, and strips stack traces/secrets', () => {
    // Intentional cancellation returns null (no false error toast)
    assert.equal(normalizeUiError({ name: 'AbortError' }), null);
    assert.equal(normalizeUiError({ isAborted: true }), null);

    // Standard HTTP & network cases
    assert.ok(normalizeUiError({ isNetworkError: true }).includes('Unable to reach'));
    assert.ok(normalizeUiError({ status: 408 }).includes('timed out'));
    assert.ok(normalizeUiError({ status: 413 }).includes('too large'));
    assert.ok(normalizeUiError({ status: 429 }).includes('Too many requests'));
    assert.ok(normalizeUiError({ status: 503 }).includes('temporarily unavailable'));

    // Safe backend message preserved
    assert.equal(normalizeUiError({ status: 400, message: 'Title is required.' }), 'Title is required.');

    // Sensitive / raw error payloads sanitized to fallback
    assert.equal(
      normalizeUiError({ message: 'Failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret' }, 'Fallback msg'),
      'Fallback msg'
    );
    assert.equal(
      normalizeUiError({ message: 'TypeError: x\n    at handler (server.js:12)' }, 'Fallback msg'),
      'Fallback msg'
    );
    assert.equal(
      normalizeUiError({ message: '<html>502 Bad Gateway</html>' }, 'Fallback msg'),
      'Fallback msg'
    );
  });
});

describe('Phase 6.8 — Zero Native alert/confirm, Accurate Storage Messages & Component Contracts', () => {
  it('contains zero native alert() or confirm() calls across the entire src/ directory', () => {
    const files = collectSourceFiles(path.join(projectRoot, 'src'));
    const nativeCalls = [];
    const pattern = /\b(?:window\.)?(?:alert|confirm)\s*\(/;

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (pattern.test(content)) {
        nativeCalls.push(path.relative(projectRoot, file));
      }
    }

    assert.deepEqual(nativeCalls, [], 'All native alert()/confirm() calls must be replaced');
  });

  it('uses honest storage status wording and confirms backend deletion before showing success', () => {
    const memoryModalSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'AIMemoryModal.jsx'), 'utf8');
    assert.ok(!memoryModalSrc.includes('Local DB Sync Mode'), 'AIMemoryModal must not display misleading "Local DB Sync Mode"');
    assert.ok(memoryModalSrc.includes('Database Unavailable'), 'AIMemoryModal must honestly indicate when DB is unavailable');

    const convHookSrc = fs.readFileSync(path.join(projectRoot, 'src', 'hooks', 'useConversations.js'), 'utf8');
    const delIdx = convHookSrc.indexOf("api.delete('/api/chat/conversations'");
    const toastIdx = convHookSrc.indexOf("showSuccess('All conversations deleted.')");
    assert.ok(delIdx !== -1 && toastIdx > delIdx, 'Success toast must only fire after backend DELETE succeeds');
  });

  it('verifies Toast, ConfirmDialog, ErrorBoundary, StateDisplay, and App wiring', () => {
    const toastSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'ui', 'Toast.jsx'), 'utf8');
    const confirmSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'ui', 'ConfirmDialog.jsx'), 'utf8');
    const ebSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'ui', 'ErrorBoundary.jsx'), 'utf8');
    const stateSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'ui', 'StateDisplay.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(projectRoot, 'src', 'App.jsx'), 'utf8');

    // Toast ARIA roles
    assert.ok(toastSrc.includes("role={isUrgent ? 'alert' : 'status'}"));
    assert.ok(toastSrc.includes("aria-live={isUrgent ? 'assertive' : 'polite'}"));

    // ConfirmDialog built on shared Modal with async guard & error retention
    assert.ok(confirmSrc.includes("from './Modal'"));
    assert.ok(confirmSrc.includes('closeOnEscape={!isSubmitting}'));
    assert.ok(confirmSrc.includes('setErrorMessage('));

    // ErrorBoundary catches errors & offers Retry without leaking stack traces
    assert.ok(ebSrc.includes('getDerivedStateFromError'));
    assert.ok(ebSrc.includes('componentDidCatch'));
    assert.ok(ebSrc.includes('Retry'));

    // Standardized states
    assert.ok(stateSrc.includes('export function LoadingState'));
    assert.ok(stateSrc.includes('export function EmptyState'));
    assert.ok(stateSrc.includes('export function ErrorState'));

    // App wiring
    assert.ok(appSrc.includes('<ToastProvider>'));
    assert.ok(appSrc.includes('<ErrorBoundary'));
  });
});
