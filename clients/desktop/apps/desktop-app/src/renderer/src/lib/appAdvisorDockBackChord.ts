/**
 * CAN-9059: the Back chord pressed inside the docked Orchestrator page's own
 * renderer closes the page, by the same rule as the main window's Back
 * (`closeDockedAppAdvisorForBack`). A chord another handler already took, a
 * text field or terminal (`isHistoryChordClaimed`), and a focused browser
 * (its own history) keep it. Returns whether the chord closed the page (and
 * claimed the event).
 */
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
