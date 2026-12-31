'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import { CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION } from '@canopy/protocol/canopy-core';
import { useChatStore, useChatStoreApi } from '@canopy/app-state';
import type {
  CloudChatThread,
  CloudChatThreadTarget,
} from '@canopy/app-state/core-cowork';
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
  releaseUnscopedWebCoreCloudChatThreads,
  setWebCoreCloudChatScopes,
  retainWebCoreCloudChatThread,
  subscribeWebCoreCloudChatThreads,
  webCoreCloudChatThreadsVersion,
} from '@/lib/web-core-client/cloud-chat-threads';
import {
  webCoreRefused,
  webCoreSettled,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

interface WebCoreChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly recipient?: true;
}

export interface WebCoreCloudChats {
  readonly connection: WebCoreConnection;
  scopeFor(chatId: string): WebCoreChatScope | null;
  readonly recipientsPending?: boolean;
}

export const WebCoreCloudChatsContext = createContext<WebCoreCloudChats | null>(
  null,
);

export function useWebCoreReadKey(
  connection: WebCoreConnection | null,
): number | 'refused' | null {
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => connection?.subscribe(listener) ?? (() => {}),
      [connection],
    ),
    () => {
      const snapshot = connection?.getSnapshot();
      if (snapshot === undefined) return null;
      return webCoreRefused(snapshot) ? 'refused' : snapshot.generation;
    },
    () => null,
  );
}

export function webCoreCommandScope(
  state: RemoteControlSessionShellState,
  sharedChatScopes: Readonly<
    Record<
      string,
      { readonly workspaceId: string; readonly worktreeId: string }
    >
  >,
  connection: WebCoreConnection,
  chatId: string,
): WebCoreChatScope | null {
  const owned = webCoreChatScope(state, chatId);
  if (owned !== null) return owned;
  const shared = sharedChatScopes[chatId];
  return shared === undefined || webCoreNamesRecipientChats(connection) !== true
    ? null
    : { ...shared, recipient: true };
}

const recipientDecisions = new WeakMap<WebCoreConnection, boolean>();

function webCoreNamesRecipientChats(
  connection: WebCoreConnection,
): boolean | undefined {
  if (connection.getSnapshot().state === 'online')
    recipientDecisions.set(
      connection,
      (connection.schemaRevision?.('core.chat.events') ?? 1) >=
        CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
    );
  return recipientDecisions.get(connection);
}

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
  const workspace = state.workspaces.find(
    (each) => each.localId === summary.workspaceLocalId,
  );
  if (workspace?.sharedFrom === true) return null;
  return {
    workspaceId: cloudExternalIdOf(summary.workspaceLocalId),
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

const FIELD = '\u0001';
const ENTRY = '\u0000';

export function useWebCoreCloudChats(
  connection: WebCoreConnection | null,
  shellState: RemoteControlSessionShellState | null,
  v2ChatIds: readonly string[],
  sharedChatScopes: Readonly<
    Record<
      string,
      { readonly workspaceId: string; readonly worktreeId: string }
    >
  >,
): WebCoreCloudChats | null {
  useEffect(() => closeAllWebCoreCloudChatThreads, [connection]);
  const { state, generation } = useConnectionSnapshot(connection);
  const [decision, setDecision] = useState<{
    readonly connection: WebCoreConnection;
    readonly generation: number;
    readonly narrows: boolean;
  } | null>(null);
  if (
    connection !== null &&
    state === 'online' &&
    (decision?.connection !== connection || decision.generation !== generation)
  )
    setDecision({
      connection,
      generation,
      narrows: webCoreNamesRecipientChats(connection) === true,
    });
  const decided = decision?.connection === connection ? decision : null;
  const narrows = decided?.narrows === true;
  const recipientsPending =
    connection !== null &&
    decided === null &&
    !webCoreSettled(connection.getSnapshot());
  const signature =
    connection === null || shellState === null
      ? ''
      : [
          ...v2ChatIds.flatMap((chatId) => {
            const scope = webCoreChatScope(shellState, chatId);
            return scope === null
              ? []
              : [[chatId, scope.workspaceId, scope.worktreeId].join(FIELD)];
          }),
          ...(narrows
            ? Object.entries(sharedChatScopes).map(([chatId, scope]) =>
                [chatId, scope.workspaceId, scope.worktreeId, 'recipient'].join(
                  FIELD,
                ),
              )
            : []),
        ].join(ENTRY);
  const chats = useMemo((): WebCoreCloudChats | null => {
    if (connection === null) return null;
    const scopes = new Map<string, WebCoreChatScope>();
    for (const entry of signature === '' ? [] : signature.split(ENTRY)) {
      const [chatId = '', workspaceId = '', worktreeId = '', recipient] =
        entry.split(FIELD);
      scopes.set(chatId, {
        workspaceId,
        worktreeId,
        ...(recipient === undefined ? {} : { recipient: true }),
      });
    }
    return {
      connection,
      scopeFor: (chatId) => scopes.get(chatId) ?? null,
      recipientsPending,
    };
  }, [connection, recipientsPending, signature]);
  useLayoutEffect(() => {
    if (chats !== null)
      releaseUnscopedWebCoreCloudChatThreads(
        (chatId) => chats.scopeFor(chatId)?.recipient === true,
      );
  }, [chats]);
  useLayoutEffect(() => {
    setWebCoreCloudChatScopes(chats);
    return () => setWebCoreCloudChatScopes(null);
  }, [chats]);
  return chats;
}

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
  const recipient = scope?.recipient === true;
  const evicted = useChatStore((state) =>
    chatId ? state.threads[chatId]?.historyIncomplete === true : false,
  );
  const target = useMemo<CloudChatThreadTarget | null>(
    () =>
      !chatId || workspaceId === undefined || worktreeId === undefined
        ? null
        : {
            key: chatId,
            workspaceId,
            worktreeId,
            chatId: cloudExternalIdOf(chatId),
            ...(recipient ? { recipient: true } : {}),
          },
    [chatId, workspaceId, worktreeId, recipient],
  );
  const online = connection !== null && snapshot.state === 'online';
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
  const recipient = scope?.recipient === true;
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
        ...(recipient ? { recipient: true } : {}),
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
    recipient,
    chatStore,
  ]);
  return null;
}
