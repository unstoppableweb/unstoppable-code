import { useEffect } from 'react';
import { focusEditor } from '@canopy/ui-rich/editor';
import type { ChatEditor } from '@canopy/ui-rich/types';
import { useNavigationStore } from '@/stores/navigationStore';

function hasVisibleModal(): boolean {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
  ).some((modal) => modal.getClientRects().length > 0);
}

function hasExistingFocusTarget(): boolean {
  const activeElement = document.activeElement;
  return (
    activeElement !== null &&
    activeElement !== document.body &&
    activeElement !== document.documentElement
  );
}

export function useHomeComposerAutofocus(
  editor: ChatEditor,
  enabled: boolean,
): void {
  const focusRequest = useNavigationStore(
    (state) => state.homeComposerFocusRequest,
  );

  useEffect(() => {
    if (!enabled) return;

    let frame: number | undefined;
    const requestFocus = (preserveExistingFocus = false): void => {
      frame = window.requestAnimationFrame(() => {
        if (hasVisibleModal()) return;
        if (preserveExistingFocus && hasExistingFocusTarget()) return;
        focusEditor(editor);
      });
    };

    const handleWindowFocus = (): void => requestFocus(true);

    if (document.hasFocus()) {
      requestFocus();
    } else {
      window.addEventListener('focus', handleWindowFocus, { once: true });
    }

    return (): void => {
      window.removeEventListener('focus', handleWindowFocus);
      if (frame !== undefined) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [editor, enabled, focusRequest]);
}
