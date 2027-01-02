import type { BrowserWindow } from 'electron';
import type { ChatInterestChatRef } from '@canopy/desktop-shared/types';
import {
  DAEMON_CHAT_READS_CLIENT,
  openDaemonChatSession,
} from '../canopy-runtime/daemon-chat-session';
import { recordedChatInterest } from '../ipc/chat-interest-registry';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { rendererContentsOf } from '../lib/renderer-surface';

export const OPEN_CHAT_TOUCH_MS = 4 * 60_000;

function openChats(
  windows: readonly (BrowserWindow | null)[],
): ChatInterestChatRef[] {
  const onePerStore = new Map<string, ChatInterestChatRef>();
  for (const window of windows) {
    if (!window || window.isDestroyed() || window.webContents.isDestroyed())
      continue;
    const interest = recordedChatInterest(
      rendererContentsOf(window.webContents),
    );
    for (const chat of [
      ...(interest?.focused ?? []),
      ...(interest?.warm ?? []),
    ]) {
      const store = JSON.stringify([chat.projectId, chat.worktreeId]);
      if (!onePerStore.has(store)) onePerStore.set(store, chat);
    }
  }
  return [...onePerStore.values()];
}

async function touch({
  projectId,
  worktreeId,
  chatId,
}: ChatInterestChatRef): Promise<void> {
  const client = await openDaemonChatSession(DAEMON_CHAT_READS_CLIENT, [
    'core.chat.read',
  ]);
  await client.query('core.chat.transcript.page', {
    scope: {
      workspaceId: resolveCoworkWorkspaceId(projectId),
      worktreeId,
      chatId,
    },
    before: 1,
  });
}

export function keepOpenChatStoresLoaded(
  getWindows: () => readonly (BrowserWindow | null)[],
): () => void {
  const timer = setInterval(() => {
    for (const chat of openChats(getWindows()))
      void touch(chat).catch(() => undefined);
  }, OPEN_CHAT_TOUCH_MS);
  timer.unref?.();
  return (): void => clearInterval(timer);
}
