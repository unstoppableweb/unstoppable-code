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
  /** The chat's task: its root chat, as the web core scopes chats. */
  readonly worktreeId: string;
  /** A chat shared with this viewer: its reads name it (CAN-6924). */
  readonly recipient?: true;
}

/** Cloud chats whose transcript the web core serves (CAN-6092). */
export interface WebCoreCloudChats {
  readonly connection: WebCoreConnection;
  /** The chat's ids on the web core, or null while it stays on REST. */
  scopeFor(chatId: string): WebCoreChatScope | null;
  /**
   * True until it is known whether shared chats' recipients read over this
   * connection; their bindings wait, so none opens on REST first (CAN-6924).
   */
  readonly recipientsPending?: boolean;
}

export const WebCoreCloudChatsContext = createContext<WebCoreCloudChats | null>(
  null,
);

/**
 * When a read over the connection runs again (CAN-6924): its generation,
 * which bumps on each new connection, or `'refused'` once it is refused for
 * good, when the read moves to its route.
 */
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

/**
 * A chat's ids for its sends and answers on the web core: an owned chat's
 * (webCoreChatScope), or a recipient's from the shared listing once the
 * connection names chats in task scopes (CAN-6924). Marked `recipient`, so
 * queue commands, the owner's alone, keep REST.
 */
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

/**
 * Whether this connection names a recipient's chat in its owner's task scope
 * (CAN-6924): decided on each online generation and kept while it reconnects,
 * so a recipient's reads and commands agree; undefined until first online.
 */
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
  // A chat shared with this viewer lists under a synthetic project: its
  // scope is the listing's (useWebCoreCloudChats), never the shell's.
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
  sharedChatScopes: Readonly<
    Record<
      string,
      { readonly workspaceId: string; readonly worktreeId: string }
    >
  >,
): WebCoreCloudChats | null {
  useEffect(() => closeAllWebCoreCloudChatThreads, [connection]);
  // A shared chat's recipient reads it once the web core takes a task scope
  // that names it (CAN-6924); decided again on each online generation, as a
  // reconnect may reach an older server, and kept while a later one connects.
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
  // Undecided until the connection's first online generation, or until it
  // settles otherwise (closed, failed for good). While it retries, recipients
  // wait as owners' v2 chats do.
  const recipientsPending =
    connection !== null &&
    decided === null &&
    !webCoreSettled(connection.getSnapshot());
  // Conversation v1 chats have no web core transcript (CAN-6096); a shared
  // chat is listed only as v2.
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
  // Before the bindings' effects, so REST's hydrate finds no claim held.
  useLayoutEffect(() => {
    if (chats !== null)
      releaseUnscopedWebCoreCloudChatThreads(
        (chatId) => chats.scopeFor(chatId)?.recipient === true,
      );
  }, [chats]);
  // A chat opened before its thread binds reads its page by these scopes.
  useLayoutEffect(() => {
    setWebCoreCloudChatScopes(chats);
    return () => setWebCoreCloudChatScopes(null);
  }, [chats]);
  return chats;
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
  const recipient = scope?.recipient === true;
  // An evicted transcript (a long-hidden pane) rebinds, which re-reads it.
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
