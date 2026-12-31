import type { StaleSessionInfo } from '@canopy/desktop-shared/types';
import { getRecoverableLastUserMessage } from './messages';
import type { ChatTab } from './types';

export function undeliveredMessage(
  tab: Pick<ChatTab, 'messages' | 'staleSessionDetected'>,
): StaleSessionInfo | null {
  const stale = tab.staleSessionDetected ?? null;
  if (stale === null || stale.droppedFileReferences) return stale;
  const message = getRecoverableLastUserMessage(tab.messages);
  return message &&
    (stale.droppedMessageText === '' ||
      stale.droppedMessageText === message.droppedMessageText)
    ? message
    : stale;
}
