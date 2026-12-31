import type { ChatEditor } from '@canopy/ui-rich/types';
import {
  commitPendingInsertion,
  setPendingInsertion,
} from '@canopy/ui-rich/editor';
import type { VoiceTarget } from './voice-target';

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
