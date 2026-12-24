import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

let lastFocusedOutsideModal: HTMLElement | null = null;

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (event) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        !target.closest('.modal-backdrop')
      ) {
        lastFocusedOutsideModal = target;
      }
    },
    true
  );
}

function isVisible(element: HTMLElement): boolean {
  // getClientRects is empty for display:none elements (e.g. hidden file inputs),
  // yet works for position:fixed containers unlike offsetParent checks.
  // :disabled also covers controls disabled by an ancestor <fieldset disabled>.
  return !element.matches(':disabled') && element.getClientRects().length > 0;
}

/**
 * Moves keyboard focus into a modal dialog on open, traps Tab/Shift+Tab within
 * it, and restores focus to the previously focused control on unmount.
 * Escape/backdrop close behaviour is left to the caller.
 */
export function useModalFocusTrap<T extends HTMLElement = HTMLDivElement>() {
  const containerRef = useRef<T | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const activeOnMount = document.activeElement;
    const previouslyFocused =
      activeOnMount instanceof HTMLElement &&
      activeOnMount !== document.body &&
      activeOnMount !== document.documentElement
        ? activeOnMount
        : lastFocusedOutsideModal;

    const focusables = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible);

    const autofocusTarget = container.querySelector<HTMLElement>('[data-modal-autofocus]');
    if (autofocusTarget && container.contains(autofocusTarget) && isVisible(autofocusTarget)) {
      autofocusTarget.focus();
    } else {
      const initial = focusables();
      if (initial.length > 0) {
        initial[0].focus();
      } else {
        container.setAttribute('tabindex', '-1');
        container.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
        return;
      }

      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const outside = !active || !container.contains(active);

      if (event.shiftKey) {
        if (outside || active === container || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (outside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const restore =
        previouslyFocused && document.contains(previouslyFocused) && isVisible(previouslyFocused)
          ? previouslyFocused
          : document.querySelector<HTMLElement>('button:not(:disabled)');
      if (restore && typeof restore.focus === 'function') {
        restore.focus();
      }
    };
  }, []);

  return containerRef;
}
