import {
  IPC_CHANNELS,
  type ChatQueueUpdatedEvent,
  type ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import { BrowserWindow } from 'electron';
import {
  isOutboundMessageBlocked,
  recordWebContentsSend,
  runRendererDeliveryBarriers,
} from '../lib/web-contents-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { readDaemonChatQueue } from './daemon-chat-live-turns-route';
import type { DaemonChatQueueRead } from './live-turns-route-session';
import { noteQueuedInTerminal } from './queued-in-terminal-notice';
import { staleCoworkChatQueue } from '../services/cowork-chat-queue-stale';
import type { TurnRecordEvent } from './daemon-chat-turn-records-route';

type QueueScope = { readonly projectId: string; readonly worktreeId: string };

export interface ChatQueueRefreshOptions {
  readonly read: (scope: QueueScope) => Promise<DaemonChatQueueRead | null>;
  readonly send: (event: ChatQueueUpdatedEvent) => void;
  readonly changed?: (scope: QueueScope) => void;
  readonly delayMs?: number;
}

export function deliverLocalChatQueueUpdate(
  windows: readonly Pick<BrowserWindow, 'isDestroyed' | 'webContents'>[],
  event: ChatQueueUpdatedEvent,
  isBridge: (contents: { id: number }) => boolean = isRemoteBridgeSender,
): void {
  deliverToOwnWindows(
    windows,
    IPC_CHANNELS.chatQueueUpdated,
    event,
    isBridge,
    (contents) => contents.send(IPC_CHANNELS.chatQueueUpdated, event),
  );
}

export function deliverLocalTurnRecord(
  windows: readonly Pick<BrowserWindow, 'isDestroyed' | 'webContents'>[],
  event: TurnRecordEvent,
  isBridge: (contents: { id: number }) => boolean = isRemoteBridgeSender,
): void {
  deliverToOwnWindows(
    windows,
    IPC_CHANNELS.chatEvent,
    event,
    isBridge,
    (contents) => contents.send(IPC_CHANNELS.chatEvent, event),
  );
}

export const sendLocalTurnRecord = (event: TurnRecordEvent): void => {
  deliverLocalTurnRecord(BrowserWindow.getAllWindows(), event);
};

function deliverToOwnWindows(
  windows: readonly Pick<BrowserWindow, 'isDestroyed' | 'webContents'>[],
  channel: string,
  event: ChatQueueUpdatedEvent | TurnRecordEvent,
  isBridge: (contents: { id: number }) => boolean,
  send: (contents: BrowserWindow['webContents']) => void,
): void {
  if (isOutboundMessageBlocked(channel, [event])) return;
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    const { webContents } = window;
    if (webContents.isDestroyed() || isBridge(webContents)) continue;
    runRendererDeliveryBarriers(webContents, channel);
    try {
      send(webContents);
    } catch {
      continue;
    }
    recordWebContentsSend(webContents, channel, [event]);
  }
}

export const electronQueueRefresh: ChatQueueRefreshOptions = {
  read: (scope) => readDaemonChatQueue(scope),
  send: (event) => {
    deliverLocalChatQueueUpdate(BrowserWindow.getAllWindows(), event);
    noteQueuedInTerminal(event);
  },
  changed: (scope) => {
    staleCoworkChatQueue(scope.projectId);
  },
};

export interface ChatQueueRefresh {
  readonly afterEvent: (event: ChatStateChangedEvent) => void;
  readonly ofChats: (scope: QueueScope, chatIds: readonly string[]) => void;
}

export function createChatQueueRefresh(
  options: ChatQueueRefreshOptions,
): ChatQueueRefresh {
  const scopes = new Map<
    string,
    {
      scope: QueueScope;
      chats: Set<string>;
      timer?: ReturnType<typeof setTimeout>;
      running?: boolean;
    }
  >();
  const schedule = (key: string): void => {
    const entry = scopes.get(key);
    if (!entry || entry.timer || entry.running) return;
    entry.timer = setTimeout(() => void run(key), options.delayMs ?? 50);
    entry.timer.unref?.();
  };
  const run = async (key: string): Promise<void> => {
    const entry = scopes.get(key);
    if (!entry) return;
    entry.timer = undefined;
    entry.running = true;
    const chats = entry.chats;
    entry.chats = new Set();
    let failed = false;
    let newerDuringFailure = false;
    try {
      const queue = await options.read(entry.scope);
      if (!queue) chats.clear();
      for (const chatId of queue?.unreadChatIds ?? []) chats.delete(chatId);
      for (const snapshot of queue?.snapshots ?? []) {
        chats.delete(snapshot.chatId);
        options.send(snapshot);
      }
      for (const chatId of chats)
        options.send({ ...entry.scope, chatId, queue: [] });
    } catch {
      failed = true;
      const newer = entry.chats;
      newerDuringFailure = newer.size > 0;
      entry.chats = new Set([...chats, ...newer]);
    } finally {
      entry.running = false;
      if (!failed || newerDuringFailure) {
        if (entry.chats.size > 0) schedule(key);
        else scopes.delete(key);
      }
    }
  };
  const ofChats: ChatQueueRefresh['ofChats'] = (
    { projectId, worktreeId },
    chatIds,
  ) => {
    if (chatIds.length === 0) return;
    const scope = { projectId, worktreeId };
    options.changed?.(scope);
    const key = JSON.stringify([scope.projectId, scope.worktreeId]);
    const entry = scopes.get(key) ?? { scope, chats: new Set<string>() };
    for (const chatId of chatIds) entry.chats.add(chatId);
    scopes.set(key, entry);
    schedule(key);
  };
  return {
    ofChats,
    afterEvent: (event): void =>
      ofChats(
        event,
        event.changes.flatMap((change) =>
          change.type === 'runtime.patched' ? [change.chatId] : [],
        ),
      ),
  };
}
