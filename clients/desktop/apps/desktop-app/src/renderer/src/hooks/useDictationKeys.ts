import { useEffect } from 'react';
import { ReactEditor } from 'slate-react';
import type { ChatEditor } from '@canopy/ui-rich/types';

export interface UseDictationKeysOptions {
  /** The composer's editor: Enter sends only when typed in it. */
  readonly editor: ChatEditor;
  /** The dictation controls are showing (a take, or the download it waits for). */
  readonly active: boolean;
  /** A take is recording, so Enter can send it. */
  readonly recording: boolean;
  /** A composer menu is open: Enter is its, to pick the highlighted item. */
  readonly menuOpen: boolean;
  /** Esc: throw the take away, or stop the download. */
  readonly onCancel: () => void;
  /** Enter: end the take and send the message once its words land. */
  readonly onSend: () => void;
}

/** Whether `target` is inside `editor`'s editable. */
function inEditor(editor: ChatEditor, target: EventTarget | null): boolean {
  return target instanceof Node && ReactEditor.hasTarget(editor, target);
}

/**
 * The composer's keys while dictating, from anywhere in the window: the
 * dictation controls replace the microphone that had focus. Esc discards.
 * Enter sends the draft with the take's words, which are only shown at the
 * caret until the take ends. Enter typed in this composer's editor is taken
 * before the editor sees it, so the editor never sends the draft without
 * them; Enter anywhere else is left alone.
 */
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
    // Esc bubbles: a menu or dialog that handles it first keeps it.
    const onEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onCancel();
    };
    // Enter is captured: it must not reach the editor's own send.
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
