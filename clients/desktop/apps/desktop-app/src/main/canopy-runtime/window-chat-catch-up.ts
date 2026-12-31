import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type ChatGetStateRequest,
  type ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import { BrowserWindow } from 'electron';
import {
  declaredChatScopesOf,
  rendererWantsScope,
} from '../ipc/chat-state-delivery';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { rendererContentsOf } from '../lib/renderer-surface';
import { sendToWebContents } from '../lib/web-contents-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  DAEMON_CHAT_READS_CLIENT,
  openDaemonChatSession,
} from './daemon-chat-session';

export type RefreshChatQueues = (
  scope: ChatGetStateRequest,
  chatIds: readonly string[],
) => void;

export type CatchUpWindowChats = (
  refreshQueues: RefreshChatQueues,
) => Promise<void>;

const BEFORE_EVERY_REVISION = -1;

function ownRenderers(): BrowserWindow['webContents'][] {
  return BrowserWindow.getAllWindows().flatMap((window) => {
    if (window.isDestroyed()) return [];
    const renderer = rendererContentsOf(window.webContents);
    return renderer.isDestroyed() || isRemoteBridgeSender(renderer)
      ? []
      : [renderer];
  });
}

function scopesOnScreen(): ChatGetStateRequest[] {
  const scopes = new Map<string, ChatGetStateRequest>();
  for (const renderer of ownRenderers())
    for (const [key, scope] of declaredChatScopesOf(renderer))
      scopes.set(key, scope);
  return Array.from(scopes.values());
}

function rereadRequest(
  { projectId, worktreeId }: ChatGetStateRequest,
  revision: number,
): ChatStateChangedEvent {
  return {
    schemaVersion: 1,
    eventId: `chat-catch-up:${randomUUID()}`,
    occurredAt: new Date().toISOString(),
    projectId,
    worktreeId,
    baseRevision: BEFORE_EVERY_REVISION,
    revision,
    changes: [],
  };
}

export const catchUpWindowChats: CatchUpWindowChats = async (refreshQueues) => {
  const scopes = scopesOnScreen();
  if (scopes.length === 0) return;
  const client = await openDaemonChatSession(DAEMON_CHAT_READS_CLIENT, [
    'core.chat.read',
  ]);
  let failure: { readonly error: unknown } | undefined;
  for (const scope of scopes)
    try {
      const { revision, tabs } = await client.query('core.chat.snapshot.get', {
        scope: canonicalDaemonRoutedChatScope({
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
        }),
      });
      const event = rereadRequest(scope, revision);
      for (const renderer of ownRenderers())
        if (rendererWantsScope(renderer, scope.projectId, scope.worktreeId))
          sendToWebContents(renderer, IPC_CHANNELS.chatStateChanged, event);
      refreshQueues(
        scope,
        tabs.items.map(({ chatId }) => chatId),
      );
    } catch (error) {
      failure ??= { error };
    }
  if (failure) throw failure.error;
};
