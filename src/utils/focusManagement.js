/**
 * Phase 6.6: Shared focus-management & modal-stack utilities for accessible dialogs.
 */

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]'
].join(', ');

/**
 * Returns focusable elements inside a container in DOM order, skipping hidden or disabled nodes.
 */
export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const candidates = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true' || el.hidden) {
      return false;
    }
    if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) {
      return false;
    }
    if (typeof globalThis.getComputedStyle === 'function') {
      try {
        const style = globalThis.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) {
          return false;
        }
      } catch {
        // Ignore computed-style errors in non-layout environments
      }
    }
    return true;
  });
}

/**
 * Keeps Tab and Shift+Tab focus trapped inside `container`.
 * Returns true if the event was handled/wrapped.
 */
export function trapFocusKeyDown(event, container) {
  if (!event || event.key !== 'Tab' || !container) return false;

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    if (typeof container.focus === 'function') {
      container.focus();
    }
    return true;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const doc = container.ownerDocument || globalThis.document;
  const active = doc?.activeElement;

  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
      return true;
    }
  } else if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
    return true;
  }

  return false;
}

/**
 * Lightweight stack tracking active open modal IDs so Escape/backdrop events
 * only act on the topmost modal and body scroll lock nests cleanly.
 */
const openModalIds = [];
let savedBodyOverflow = null;

export const modalStack = {
  push(id) {
    const idx = openModalIds.indexOf(id);
    if (idx !== -1) openModalIds.splice(idx, 1);
    if (openModalIds.length === 0 && typeof globalThis.document !== 'undefined' && globalThis.document.body) {
      savedBodyOverflow = globalThis.document.body.style.overflow;
      globalThis.document.body.style.overflow = 'hidden';
    }
    openModalIds.push(id);
  },

  remove(id) {
    const idx = openModalIds.indexOf(id);
    if (idx !== -1) openModalIds.splice(idx, 1);
    if (openModalIds.length === 0 && typeof globalThis.document !== 'undefined' && globalThis.document.body) {
      globalThis.document.body.style.overflow = savedBodyOverflow ?? '';
      savedBodyOverflow = null;
    }
  },

  isTop(id) {
    return openModalIds.length > 0 && openModalIds[openModalIds.length - 1] === id;
  },

  size() {
    return openModalIds.length;
  },

  reset() {
    openModalIds.length = 0;
    if (typeof globalThis.document !== 'undefined' && globalThis.document.body) {
      globalThis.document.body.style.overflow = savedBodyOverflow ?? '';
    }
    savedBodyOverflow = null;
  }
};
