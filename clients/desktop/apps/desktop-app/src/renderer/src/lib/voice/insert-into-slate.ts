import type { ChatEditor } from '@canopy/ui-rich/types';
import {
  commitPendingInsertion,
  setPendingInsertion,
} from '@canopy/ui-rich/editor';
import type { VoiceTarget } from './voice-target';

/**
 * Creates a {@link VoiceTarget} that edits the provided Slate chat editor.
 *
 * While a take records, its words show at the caret in light italics and
 * follow it as the person types or clicks elsewhere; they reach the draft
 * only when the take ends. The transcript lands once, at the selection as
 * it stands then: a selection is replaced, and a take started before the
 * editor was ever focused appends to the end of the draft. A space keeps
 * it apart from a word on either side.
 */
export function createSlateVoiceTarget(editor: ChatEditor): VoiceTarget {
  return {
    preview(text: string): void {
      setPendingInsertion(editor, text);
    },
    commitFinal(text: string): void {
      commitPendingInsertion(editor, text);
    },
  };
}
