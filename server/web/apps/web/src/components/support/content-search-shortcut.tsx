'use client';

import { useEffect } from 'react';

export interface ContentSearchShortcutProps {
  inputId: string;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.closest('[role="textbox"], [role="combobox"]') !== null
  );
}

/**
 * Focuses a page's search field when `/` is pressed outside another field,
 * as on most documentation and blog sites. Renders nothing.
 */
export function ContentSearchShortcut({
  inputId,
}: ContentSearchShortcutProps): null {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (
        event.key !== '/' ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditable(event.target)
      ) {
        return;
      }
      const input = document.getElementById(inputId);
      if (!(input instanceof HTMLInputElement)) return;
      event.preventDefault();
      input.focus();
      input.select();
    }
    document.addEventListener('keydown', onKeyDown);
    return (): void => document.removeEventListener('keydown', onKeyDown);
  }, [inputId]);
  return null;
}
