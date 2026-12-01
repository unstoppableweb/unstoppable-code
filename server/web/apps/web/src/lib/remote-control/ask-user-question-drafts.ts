/**
 * In-progress answers for Portal question cards, keyed by request id, so a
 * panel switch that unmounts a card does not restart the questions.
 *
 * Client-only, in-memory state: drafts can hold secret answers, so they are
 * never persisted, and a reload or sign-out drops them. Every function is a
 * no-op on the server so an accidental server import can never share drafts
 * between users. Entries are cleared on answer or dismiss, and the map is
 * capped so abandoned requests cannot accumulate for the session.
 */
import type { AskUserQuestionDraft } from '@canopy/ui-shared/components';

const MAX_ENTRIES = 32;

const draftsByRequest = new Map<string, AskUserQuestionDraft>();

function onServer(): boolean {
  return typeof window === 'undefined';
}

export function getAskUserQuestionDraft(
  requestId: string,
): AskUserQuestionDraft | undefined {
  if (onServer()) return undefined;
  return draftsByRequest.get(requestId);
}

export function setAskUserQuestionDraft(
  requestId: string,
  draft: AskUserQuestionDraft,
): void {
  if (onServer()) return;
  // Re-insert so the entry counts as the newest for eviction.
  draftsByRequest.delete(requestId);
  draftsByRequest.set(requestId, draft);
  while (draftsByRequest.size > MAX_ENTRIES) {
    const oldest = draftsByRequest.keys().next();
    if (oldest.done) break;
    draftsByRequest.delete(oldest.value);
  }
}

export function clearAskUserQuestionDraft(requestId: string): void {
  if (onServer()) return;
  draftsByRequest.delete(requestId);
}
