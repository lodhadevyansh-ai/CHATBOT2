import { useEffect, useRef, useId } from 'react';
import { getFocusableElements, trapFocusKeyDown, modalStack } from '../../utils/focusManagement';

/**
 * Phase 6.6: Shared Accessible Modal Dialog
 *
 * Enforces WAI-ARIA Dialog (Modal) semantics:
 * - role="dialog" and aria-modal="true"
 * - aria-labelledby / aria-describedby / aria-label
 * - Focus moves into the dialog on open and returns to the opener on close
 * - Tab / Shift+Tab focus trap
 * - Escape key dismissal (configurable via closeOnEscape)
 * - Background scroll lock & nested modal stack awareness
 * - Strict-Mode safe cleanup of listeners and focus state
 */
export function Modal({
  isOpen,
  onClose,
  labelledBy,
  describedBy,
  ariaLabel,
  closeOnEscape = true,
  closeOnBackdrop = true,
  overlayClassName = 'modal-overlay',
  containerClassName = 'modal-container',
  initialFocusRef = null,
  children
}) {
  const modalId = useId();
  const dialogRef = useRef(null);
  const openerRef = useRef(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return undefined;

    const doc = dialogRef.current?.ownerDocument || document;
    const prevActive = doc?.activeElement;
    openerRef.current = prevActive && prevActive !== doc.body ? prevActive : null;

    modalStack.push(modalId);

    // Move focus into the modal after mount
    const focusTarget = () => {
      const container = dialogRef.current;
      if (!container) return;
      if (initialFocusRef?.current && typeof initialFocusRef.current.focus === 'function') {
        initialFocusRef.current.focus();
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else if (typeof container.focus === 'function') {
        container.focus();
      }
    };

    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(focusTarget)
        : setTimeout(focusTarget, 0);

    const handleKeyDown = (event) => {
      if (!modalStack.isTop(modalId)) return;

      if (event.key === 'Escape') {
        if (closeOnEscape && typeof onCloseRef.current === 'function') {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }
        return;
      }

      if (event.key === 'Tab') {
        trapFocusKeyDown(event, dialogRef.current);
      }
    };

    doc.addEventListener('keydown', handleKeyDown, true);

    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      } else {
        clearTimeout(rafId);
      }
      doc.removeEventListener('keydown', handleKeyDown, true);
      modalStack.remove(modalId);

      // Restore focus to the triggering element if still connected to the DOM
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected && typeof opener.focus === 'function') {
        try {
          opener.focus();
        } catch {
          // Ignore focus restoration errors
        }
      }
    };
  }, [isOpen, modalId, closeOnEscape, initialFocusRef]);

  if (!isOpen) return null;

  const handleBackdropMouseDown = (e) => {
    if (!closeOnBackdrop || !modalStack.isTop(modalId)) return;
    if (e.target === e.currentTarget && typeof onClose === 'function') {
      onClose();
    }
  };

  return (
    // Backdrop mouse-down dismissal is intentionally paired with Escape key handling above
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={overlayClassName}
      onMouseDown={handleBackdropMouseDown}
      data-modal-backdrop="true"
    >
      <div
        ref={dialogRef}
        className={containerClassName}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy || undefined}
        aria-describedby={describedBy || undefined}
        aria-label={!labelledBy ? ariaLabel || 'Dialog' : undefined}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  );
}

export default Modal;
