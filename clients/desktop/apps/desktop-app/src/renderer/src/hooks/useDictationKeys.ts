import { useEffect } from 'react';
import { ReactEditor } from 'slate-react';
import type { ChatEditor } from '@canopy/ui-rich/types';

export interface UseDictationKeysOptions {
  readonly editor: ChatEditor;
  readonly active: boolean;
  readonly recording: boolean;
  readonly menuOpen: boolean;
  readonly onCancel: () => void;
  readonly onSend: () => void;
}

function inEditor(editor: ChatEditor, target: EventTarget | null): boolean {
  return target instanceof Node && ReactEditor.hasTarget(editor, target);
}

export function useDictationKeys({
  editor,
  active,
  recording,
  menuOpen,
  onCancel,
  onSend,
}: UseDictationKeysOptions): void {
  useEffect(() => {
    if (!active) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onCancel();
    };
    const onEnter = (event: globalThis.KeyboardEvent): void => {
      if (
        !recording ||
        menuOpen ||
        event.key !== 'Enter' ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !inEditor(editor, event.target)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      onSend();
    };
    window.addEventListener('keydown', onEscape);
    window.addEventListener('keydown', onEnter, true);
    return (): void => {
      window.removeEventListener('keydown', onEscape);
      window.removeEventListener('keydown', onEnter, true);
    };
  }, [editor, active, recording, menuOpen, onCancel, onSend]);
}
