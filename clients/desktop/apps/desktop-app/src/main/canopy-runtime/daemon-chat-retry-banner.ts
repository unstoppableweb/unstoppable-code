import {
  IPC_CHANNELS,
  TRANSIENT_RETRY_STATE_EVENT_TYPE,
  type ChatStateChangedEvent,
  type TransientRetryStateEventData,
} from '@canopy/desktop-shared/types';
import { sendToAllWindows } from '../lib/window-send';
import { takeHydratedRetry } from './daemon-chat-sessions-route';

/** One chat's retry banner state, as main's retry service pushed it. */
export interface ChatRetryBannerEvent {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly data: TransientRetryStateEventData;
}

/**
 * CAN-9908: under the daemon route the daemon's scheduler owns daemon turns'
 * retries and commits each state to the chat runtime
 * (`runtime.transientRetry`). Main's legacy chat push rebuilds the
 * renderer's `chatEvent` retry banner from those batches: a changed live
 * state goes out as is, and a chat whose shown state is gone goes out
 * inactive, which clears its banner. Only shown chats are remembered.
 * Absent `send`, each banner goes to every window's `chatEvent` channel.
 */
export function createChatRetryBannerRelay(
  send: (event: ChatRetryBannerEvent) => void = (event): void =>
    sendToAllWindows(IPC_CHANNELS.chatEvent, event),
): (event: ChatStateChangedEvent) => void {
  const shown = new Map<string, TransientRetryStateEventData>();
  return (event): void => {
    for (const change of event.changes) {
      if (change.type === 'tab.removed') {
        // A removed tab shows no banner; forget it.
        const key = JSON.stringify([
          event.projectId,
          event.worktreeId,
          change.tabId,
        ]);
        shown.delete(key);
        takeHydratedRetry(key);
        continue;
      }
      if (change.type !== 'runtime.patched') continue;
      const target = {
        projectId: event.projectId,
        worktreeId: event.worktreeId,
        chatId: change.chatId,
      };
      const key = JSON.stringify([
        target.projectId,
        target.worktreeId,
        target.chatId,
      ]);
      const retry = change.runtime.transientRetry;
      const hydrated = takeHydratedRetry(key);
      const before = shown.get(key) ?? hydrated;
      if (retry?.active) {
        const data: TransientRetryStateEventData = {
          type: TRANSIENT_RETRY_STATE_EVENT_TYPE,
          provider: retry.provider,
          active: true,
          attempt: retry.attempt,
          maxAttempts: retry.maxAttempts,
          nextRetryAt: retry.nextRetryAt,
          exhausted: retry.exhausted,
        };
        shown.set(key, data);
        if (before && JSON.stringify(before) === JSON.stringify(data)) continue;
        send({ ...target, data });
      } else if (before) {
        shown.delete(key);
        send({
          ...target,
          data: {
            ...before,
            active: false,
            nextRetryAt: null,
            exhausted: false,
          },
        });
      }
    }
  };
}
