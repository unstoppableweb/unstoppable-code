import { latestRootUserMessageId } from './latest-root-user-message';
import type { ChatTab, StoppedTurnResumeState } from './types';

export function presentableStoppedTurnResume(
  tab: Pick<
    ChatTab,
    | 'status'
    | 'messages'
    | 'stoppedTurnResume'
    | 'pendingTurn'
    | 'pendingUserMessages'
    | 'queuedMessages'
  >,
): StoppedTurnResumeState | undefined {
  const offer = tab.stoppedTurnResume;
  if (!offer) return undefined;
  if (tab.status !== 'idle') return undefined;
  if (tab.pendingTurn || (tab.pendingUserMessages?.length ?? 0) > 0) {
    return undefined;
  }
  if (tab.queuedMessages.length > 0) return undefined;
  if (latestRootUserMessageId(tab.messages) !== offer.userMessageId) {
    return undefined;
  }
  return offer;
}

export const STOPPED_TURN_RESUME_STALE_MESSAGE =
  'That turn can no longer be resumed. Send a message to continue.';

export const STOPPED_TURN_RESUME_FAILED_MESSAGE =
  'Could not resume the stopped turn. Try again.';
