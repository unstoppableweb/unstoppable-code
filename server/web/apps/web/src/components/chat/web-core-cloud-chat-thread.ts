'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { useChatStore, useChatStoreApi } from '@canopy/app-state';
import type { CloudChatThread } from '@canopy/app-state/core-cowork';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import {
  cloudExternalIdOf,
  cloudWorktreeOwnerChatId,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  closeAllWebCoreCloudChatThreads,
  peekWebCoreCloudChatThread,
  keepWebCoreCloudChatThread,
  pinWebCoreCloudChatThread,
  retainWebCoreCloudChatThread,
  subscribeWebCoreCloudChatThreads,
  webCoreCloudChatThreadsVersion,
} from '@/lib/web-core-client/cloud-chat-threads';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

interface WebCoreChatScope {
  readonly workspaceId: string;
  /** The chat's task: its root chat, as the web core scopes chats. */
  readonly worktreeId: string;
}

/** Cloud chats whose transcript the web core serves (CAN-6092). */
export interface WebCoreCloudChats {
  readonly connection: WebCoreConnection;
  /** The chat's ids on the web core, or null while it stays on REST. */
  scopeFor(chatId: string): WebCoreChatScope | null;
}

export const WebCoreCloudChatsContext = createContext<WebCoreCloudChats | null>(
  null,
);

/** A projected cloud chat's ids on the web core, from the page's shell state. */
export function webCoreChatScope(
  state: RemoteControlSessionShellState,
  chatId: string,
): WebCoreChatScope | null {
  const summary = state.chatSummaries.find((each) => each.chatId === chatId);
  if (
    summary?.workspaceLocalId === undefined ||
    summary.worktreeLocalId === undefined
  )
    return null;
  // A chat shared with this viewer lists under a synthetic project the web
  // core cannot resolve; it stays on REST until CAN-6046.
  const workspace = state.workspaces.find(
    (each) => each.localId === summary.workspaceLocalId,
  );
  if (workspace?.sharedFrom === true) return null;
  return {
    workspaceId: cloudExternalIdOf(summary.workspaceLocalId),
    // A repository worktree's chats share its root chat's task.
    worktreeId:
      cloudWorktreeOwnerChatId(state, summary.worktreeLocalId) ??
      cloudExternalIdOf(chatId),
  };
}

const OFFLINE = { state: 'offline', generation: 0 } as const;
const noSubscription = (): (() => void) => () => undefined;

function useConnectionSnapshot(connection: WebCoreConnection | null): {
  readonly state: string;
  readonly generation: number;
} {
  const subscribe = useCallback(
    (listener: () => void) =>
      connection === null ? noSubscription() : connection.subscribe(listener),
    [connection],
  );
  return useSyncExternalStore(
    subscribe,
    () => connection?.getSnapshot() ?? OFFLINE,
    () => OFFLINE,
  );
}

/** Scopes as one string, so the context changes only when a scope does. */
const FIELD = '\u0001';
const ENTRY = '\u0000';

/**
 * The context value for the page's cloud chats over `connection`, or null
 * when the flag is off. Every thread ends when the connection leaves online
 * (the registry listens for that) or the page goes, so a later read starts
 * from an authoritative view.
 */
export function useWebCoreCloudChats(
  connection: WebCoreConnection | null,
  shellState: RemoteControlSessionShellState | null,
  v2ChatIds: readonly string[],
): WebCoreCloudChats | null {
  useEffect(() => closeAllWebCoreCloudChatThreads, [connection]);
  // Conversation v1 chats have no web core transcript (CAN-6096).
  const signature =
    connection === null || shellState === null
      ? ''
      : v2ChatIds
          .flatMap((chatId) => {
            const scope = webCoreChatScope(shellState, chatId);
            return scope === null
              ? []
              : [[chatId, scope.workspaceId, scope.worktreeId].join(FIELD)];
          })
          .join(ENTRY);
  return useMemo(() => {
    if (connection === null) return null;
    const scopes = new Map<string, WebCoreChatScope>();
    for (const entry of signature === '' ? [] : signature.split(ENTRY)) {
      const [chatId = '', workspaceId = '', worktreeId = ''] =
        entry.split(FIELD);
      scopes.set(chatId, { workspaceId, worktreeId });
    }
    return { connection, scopeFor: (chatId) => scopes.get(chatId) ?? null };
  }, [connection, signature]);
}

/**
 * The cloud chat's web core thread, writing its transcript and live reply
 * into the chat store; null while the chat stays on REST. A shown pane pins
 * its thread, so the LRU only evicts hidden panes' threads.
 */
export function useWebCoreCloudChatThread(
  chatId: string | null | undefined,
  visible: boolean,
): CloudChatThread | null {
  const chats = useContext(WebCoreCloudChatsContext);
  const chatStore = useChatStoreApi();
  const connection = chats?.connection ?? null;
  const snapshot = useConnectionSnapshot(connection);
  useSyncExternalStore(
    subscribeWebCoreCloudChatThreads,
    webCoreCloudChatThreadsVersion,
    webCoreCloudChatThreadsVersion,
  );
  const scope = chatId && chats ? chats.scopeFor(chatId) : null;
  const workspaceId = scope?.workspaceId;
  const worktreeId = scope?.worktreeId;
  // An evicted transcript (a long-hidden pane) rebinds, which re-reads it.
  const evicted = useChatStore((state) =>
    chatId ? state.threads[chatId]?.historyIncomplete === true : false,
  );
  const target = useMemo(
    () =>
      !chatId || workspaceId === undefined || worktreeId === undefined
        ? null
        : {
            key: chatId,
            workspaceId,
            worktreeId,
            chatId: cloudExternalIdOf(chatId),
          },
    [chatId, workspaceId, worktreeId],
  );
  const online = connection !== null && snapshot.state === 'online';
  // A shown pane pins and binds its thread, so only hidden panes' threads are
  // ever evicted. The registry says which thread, if any, writes this chat.
  useEffect(() => {
    if (connection === null || target === null || !visible || !online) return;
    const unpin = pinWebCoreCloudChatThread(target.key);
    retainWebCoreCloudChatThread(
      connection,
      snapshot.generation,
      target,
      chatStore,
      evicted,
    );
    return unpin;
  }, [
    connection,
    target,
    visible,
    online,
    snapshot.generation,
    chatStore,
    evicted,
  ]);
  return target === null || !online
    ? null
    : peekWebCoreCloudChatThread(target, chatStore);
}

/**
 * Keeps the web core thread of a chat bound with no pane showing it, while
 * mounted (CAN-7248): that thread is the binding's only live source.
 */
export function KeptWebCoreCloudChatThread({
  chatId,
}: {
  readonly chatId: string;
}): null {
  const chats = useContext(WebCoreCloudChatsContext);
  const chatStore = useChatStoreApi();
  const connection = chats?.connection ?? null;
  const snapshot = useConnectionSnapshot(connection);
  const scope = chats?.scopeFor(chatId) ?? null;
  const workspaceId = scope?.workspaceId;
  const worktreeId = scope?.worktreeId;
  const online = snapshot.state === 'online';
  useEffect(() => keepWebCoreCloudChatThread(chatId), [chatId]);
  useEffect(() => {
    if (
      connection === null ||
      !online ||
      workspaceId === undefined ||
      worktreeId === undefined
    )
      return;
    retainWebCoreCloudChatThread(
      connection,
      snapshot.generation,
      {
        key: chatId,
        workspaceId,
        worktreeId,
        chatId: cloudExternalIdOf(chatId),
      },
      chatStore,
      false,
    );
  }, [
    connection,
    online,
    snapshot.generation,
    chatId,
    workspaceId,
    worktreeId,
    chatStore,
  ]);
  return null;
}
