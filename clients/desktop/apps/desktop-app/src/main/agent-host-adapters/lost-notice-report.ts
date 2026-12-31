import { BrowserWindow } from 'electron';
import {
  CHAT_NOTICE_EVENT_TYPE,
  IPC_CHANNELS,
  type ChatEvent,
  type ChatNoticeEventData,
} from '@canopy/desktop-shared/types';
import { showOsNotification } from '../ipc/os-notifications';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { rendererContentsOf } from '../lib/renderer-surface';
import { isSpaceNotificationDeliverable } from '../lib/space-notification-gate';
import { resolveSpaceNotificationScope } from '../lib/space-notification-scope';
import { retryWindowDelivery, sendToWindowDetailed } from '../lib/window-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';

const RETRY_MS = 5_000;

const openWindow = (): BrowserWindow | null =>
  BrowserWindow.getAllWindows().find(
    (window) =>
      !window.isDestroyed() && !isRemoteBridgeSender(window.webContents),
  ) ?? null;

const sendHereOnly = (
  window: BrowserWindow | null,
  event: ChatEvent,
): boolean =>
  window !== null &&
  retryWindowDelivery(
    {
      isDestroyed: () => window.isDestroyed(),
      webContents: rendererContentsOf(window.webContents),
    },
    IPC_CHANNELS.chatEvent,
    event,
  );

export async function tellOfLostNotice(
  chat: { projectId: string; worktreeId: string; chatId: string },
  delegates: readonly string[],
  reason: string,
): Promise<void> {
  await tellInChat(chat, {
    id: 'lost-delegate-result',
    title: 'Delegate result not delivered',
    text: `The agent did not get the result of ${delegates.map((name) => `"${name}"`).join(', ')}. ${reason} Send a message to ask for it.`,
  });
}

export async function tellInChat(
  chat: { projectId: string; worktreeId: string; chatId: string },
  { id, title, text }: { id: string; title: string; text: string },
): Promise<void> {
  const data: ChatNoticeEventData = { type: CHAT_NOTICE_EVENT_TYPE, text };
  const event = { ...chat, data };
  let devicesTold = false;
  const tell = (): void => {
    const window = openWindow();
    const delivered = devicesTold
      ? sendHereOnly(window, event)
      : sendToWindowDetailed(window, IPC_CHANNELS.chatEvent, event).delivered;
    if (delivered) return;
    devicesTold ||= window === null;
    setTimeout(tell, RETRY_MS).unref?.();
  };
  try {
    tell();
    const scope = await resolveSpaceNotificationScope(chat);
    if (scope !== null && !isSpaceNotificationDeliverable(scope, 'attention'))
      return;
    showOsNotification(
      {
        id: `${id}:${chat.projectId}/${chat.worktreeId}/${chat.chatId}`,
        title,
        body: text,
      },
      openWindow,
    );
  } catch (error) {
    logMainProcessWarn(
      `[chat] A message to the person was not shown: ${id}`,
      error,
    );
  }
}
