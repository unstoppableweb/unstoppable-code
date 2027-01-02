import {
  isBrowserHistoryShortcutEvent,
  isBrowserSurfaceTarget,
  isHistoryChordClaimed,
} from '@/lib/keyboardShortcuts';
import { closeDockedAppAdvisorForBack } from '@/stores/appAdvisorStore';

export function runDockedAppAdvisorBackChord(event: KeyboardEvent): boolean {
  if (
    !isBrowserHistoryShortcutEvent(event, 'ArrowLeft') ||
    isHistoryChordClaimed(event) ||
    isBrowserSurfaceTarget(event.target) ||
    closeDockedAppAdvisorForBack() === null
  ) {
    return false;
  }
  event.preventDefault();
  return true;
}
