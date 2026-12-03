'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { CloudCanopyClient } from '@/lib/canopy-client/cloud-canopy-client';
import type {
  ConversationHostAdapterFactory,
  ConversationHostBindingResource,
  ConversationHostSideEffect,
  ConversationPresentationView,
} from '@/lib/cloud-client/conversation-host-binding';
import type { ConversationHostIdentity } from '@canopy/app-core/conversation';
import { conversationV2AccountLifecycle } from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import {
  createConversationV2Persistence,
  pageSharedConversationV2Persistence,
  type SharedConversationV2Persistence,
} from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import { createConversationHostBindingResource } from '@/lib/cloud-client/session-v2/host-binding';
import {
  createConversationHostClientBridge,
  useConversationHostBinding,
} from '@canopy/app-state/conversation';
import { cloudAgentTaskReconciler } from '@/lib/cloud-client/agent-tasks/cloud-agent-task-reconciler';
import type { ConversationSendReceipt } from '@/lib/cloud/conversation-v2-wire';
import type { ConversationQueueRoute } from '@/lib/cloud-client/session-v2/store';
import {
  KeptWebCoreCloudChatThread,
  WebCoreCloudChatsContext,
} from './web-core-cloud-chat-thread';
import { cloudInteractionStore } from '@/lib/cloud-client/cloud-interaction-store';
import {
  observeWebCoreCloudChatAgentTasks,
  observeWebCoreCloudChatApprovals,
  observeWebCoreCloudChatCompactionReads,
  observeWebCoreCloudChatMessageIds,
  observeWebCoreCloudChatMeters,
  observeWebCoreCloudChatQuestions,
  observeWebCoreCloudChatQueue,
  observeWebCoreCloudChatRunning,
  observeWebCoreCloudChatNotFound,
  observeWebCoreCloudChatSession,
  observeWebCoreCloudChatTurnSettled,
  holdWebCoreCloudChatConversation,
  latestWebCoreCloudChatConversation,
  currentWebCoreCloudChatThread,
  rebindWebCoreCloudChatThread,
  revokeWebCoreCloudChatThread,
  refreshWebCoreCloudChatQueue,
  rereadWebCoreCloudChatConversation,
  readWebCoreCloudChatConversationPage,
} from '@/lib/web-core-client/cloud-chat-threads';
import type {
  CloudChatCompactionRead,
  CloudChatMeter,
  CloudChatSettledTurn,
} from '@canopy/app-state/core-cowork';

export type CloudConversationBindingDescriptor = ConversationHostIdentity & {
  readonly sharedRecipient: boolean;
  readonly sharedContainerId?: string;
  /** The session and protocol the listing names for this chat (CAN-6744). */
  readonly listedSession?: {
    readonly sessionId: string;
    readonly protocolVersion: 1 | 2;
  };
};

interface CloudConversationBindingsProps {
  readonly bindings: readonly CloudConversationBindingDescriptor[];
  /**
   * Chats on screen only as rail rows. Their first discovery is sent at low
   * fetch priority so it queues behind the selected chat and the page's own
   * first-screen requests. Read once, when a binding mounts.
   */
  readonly backgroundChatIds?: ReadonlySet<string>;
  /**
   * Chats bound only to learn their protocol (CAN-6092). A v2 answer stops
   * their binding at discovery and calls `onDiscoveredV2`, so they unbind
   * without fetching a snapshot.
   */
  readonly discoveryOnlyChatIds?: ReadonlySet<string>;
  readonly onDiscoveredV2?: (chatId: string) => void;
  /** A chat the listing named v2 turned out v1 (CAN-6744). */
  readonly onListedV2Refused?: (chatId: string) => void;
  /**
   * Refreshes the listing and answers whether it still shares the chat with
   * this recipient (CAN-6924): asked before a not-found revokes it.
   */
  readonly onRecheckShare?: (chatId: string) => Promise<boolean>;
  /**
   * Queued-message commands over the web core (CAN-6092, flag on). Must be
   * stable: a new one rebuilds every binding.
   */
  readonly queueRoute?: ConversationQueueRoute;
  /**
   * Flag on: an open chat binds from the session its web core thread names
   * (CAN-6509). A shared recipient has no thread, so it keeps REST.
   */
  readonly bindFromWebCoreThreads?: boolean;
  readonly client: CloudCanopyClient | null;
  readonly userMessageIdFor: (clientRequestId: string) => string | undefined;
  readonly onSnapshot: (
    chatId: string,
    resource: ConversationHostBindingResource,
    view: ConversationPresentationView,
    identity: CloudConversationBindingDescriptor,
  ) => void;
  readonly onRemove: (
    chatId: string,
    resource: ConversationHostBindingResource,
  ) => void;
  readonly onSideEffect: (
    chatId: string,
    effect: ConversationHostSideEffect,
  ) => void;
  readonly onTurnAccepted: (
    chatId: string,
    receipt: ConversationSendReceipt,
  ) => void;
  /** `offline` is checked as the queued step runs, before its /fork POST. */
  readonly onContinueSession: (
    chatId: string,
    sourceSessionId: string,
    beforeBindingReplace: () => Promise<void>,
    offline: () => boolean,
  ) => Promise<void>;
  readonly onTranscriptReplaced: (chatId: string) => void;
  readonly onOpenError: (chatId: string, error: unknown) => void;
  /** A turn the chat's web core thread saw stop running (CAN-6509). */
  readonly onWebCoreTurnSettled?: (
    chatId: string,
    turn: CloudChatSettledTurn,
  ) => void;
  /** A live answer's meter on the chat's web core thread (CAN-6509). */
  readonly onWebCoreMeter?: (chatId: string, meter: CloudChatMeter) => void;
  /** A newest-page read by the chat's web core thread (CAN-6509). */
  readonly onWebCoreCompactionRead?: (
    chatId: string,
    read: CloudChatCompactionRead,
  ) => void;
  /** Whether the chat's web core thread runs a turn (CAN-6509). */
  readonly onWebCoreRunning?: (chatId: string, running: boolean) => void;
}

const legacyAdapter: ConversationHostAdapterFactory = (context) => {
  let draft = '';
  const getSnapshot = (): ConversationPresentationView => ({
    hostStatus: 'ready',
    binding: {
      ...context.identity,
      coreSessionId: context.binding.sessionId,
      protocolVersion: 1,
      bindingGeneration: context.binding.bindingGeneration,
    },
    stateVersion: null,
    sessionStatus: 'UNKNOWN',
    queuedEditHoldSupported: false,
    transcript: [],
    provisional: null,
    activeExecution: null,
    running: false,
    localDeliveries: [],
    acceptedQueuedTurns: [],
    queuedMessages: [],
    quarantinedLegacyDeliveries: [],
    recovery: null,
    snapshotError: null,
    persistenceError: null,
    attachment: 'detached',
    hasMoreHistory: false,
    historyCursor: null,
    draft,
    error: null,
  });
  const unavailable = (): never => {
    throw new Error('Legacy conversation commands stay with the legacy host');
  };
  return {
    protocolVersion: 1,
    start: async () => undefined,
    getSnapshot,
    subscribe: () => () => undefined,
    setDraft: (text) => {
      draft = text;
    },
    getDraft: () => draft,
    quarantinedForHandover: () => [],
    revokeAccount: async () => undefined,
    dispose: () => undefined,
    send: unavailable,
    retry: unavailable,
    editDelivery: unavailable,
    // The v1 queue reads the chat's model when it drains: nothing to move.
    retargetCreditHeldDeliveries: () => undefined,
    setDeliveryEditLock: unavailable,
    cancelDelivery: unavailable,
    reorderDelivery: unavailable,
    createEditHold: () => {
      throw new Error('Queued edit holds are unsupported');
    },
    command: async () => unavailable(),
    loadOlder: async () => unavailable(),
  };
};

/**
 * Whether a binding stops at a v2 discovery answer. The resource reads it when
 * discovery answers, so a switch never rebuilds it (which would reject the
 * chat's binding waiters). It goes from discovery-only to full, never back: a
 * full binding may be mid-start.
 */
function discoveryOnlyMode(initial: boolean): {
  readonly read: () => boolean;
  readonly stopped: () => void;
  /** Ends discovery-only; true when the binding had stopped and must reopen. */
  readonly promote: () => boolean;
} {
  let discoveryOnly = initial;
  let stoppedAtDiscovery = false;
  return {
    read: () => discoveryOnly,
    stopped: () => {
      stoppedAtDiscovery = true;
    },
    promote: () => {
      discoveryOnly = false;
      const reopen = stoppedAtDiscovery;
      stoppedAtDiscovery = false;
      return reopen;
    },
  };
}

function CloudConversationBinding({
  identity,
  backgroundChatIds,
  discoveryOnlyChatIds,
  onDiscoveredV2,
  onListedV2Refused,
  onRecheckShare,
  queueRoute,
  bindFromWebCoreThreads,
  client,
  userMessageIdFor,
  onSnapshot,
  onRemove,
  onSideEffect,
  onTurnAccepted,
  onContinueSession,
  onTranscriptReplaced,
  onOpenError,
  onWebCoreTurnSettled,
  onWebCoreMeter,
  onWebCoreCompactionRead,
  onWebCoreRunning,
  sharedPersistence,
}: Omit<CloudConversationBindingsProps, 'bindings'> & {
  readonly identity: CloudConversationBindingDescriptor;
  readonly sharedPersistence: SharedConversationV2Persistence;
}): JSX.Element | null {
  const stableIdentity = useMemo(
    () => identity,
    // Identity objects are projected from shell state and are recreated when
    // unrelated chat state changes. Only a changed identity rebinds a chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      identity.accountKey,
      identity.authGeneration,
      identity.localChatId,
      identity.externalChatId,
      identity.workspaceLocalId,
      identity.worktreeLocalId,
      identity.sharedRecipient,
      identity.sharedContainerId,
    ],
  );
  const [initialDiscoveryPriority] = useState<RequestPriority | undefined>(
    () =>
      backgroundChatIds?.has(identity.localChatId) === true ? 'low' : undefined,
  );
  const discoveryOnly =
    discoveryOnlyChatIds?.has(identity.localChatId) === true &&
    onDiscoveredV2 !== undefined;
  const [mode] = useState(() => discoveryOnlyMode(discoveryOnly));
  const reportDiscoveredV2 = useCallback(() => {
    mode.stopped();
    onDiscoveredV2?.(identity.localChatId);
  }, [identity.localChatId, mode, onDiscoveredV2]);
  // The resource this row has mounted: a Strict Mode remount keeps it, a
  // replacement or an unmount disposes it.
  const mountedResourceRef = useRef<object | null>(null);
  // A chat opened in a pane when it binds confirms a listed v1 by discovery;
  // a background row trusts the listing (CAN-6744). Read once, at mount.
  const [trustsListedV1] = useState(
    () => backgroundChatIds?.has(identity.localChatId) === true,
  );
  // Read when the binding first opens, so a listing refresh never rebinds.
  const listedSessionRef = useRef(identity.listedSession);
  const onListedV2RefusedRef = useRef(onListedV2Refused);
  const onRecheckShareRef = useRef(onRecheckShare);
  const webCoreChats = useContext(WebCoreCloudChatsContext);
  const webCoreConnection = webCoreChats?.connection;
  // A shared chat's recipient reads it from the web core once that serves it
  // (CAN-6924); until then it stays on REST.
  const fromWebCoreThreads =
    bindFromWebCoreThreads === true &&
    (!stableIdentity.sharedRecipient ||
      webCoreChats?.scopeFor(stableIdentity.localChatId)?.recipient === true);
  // Whether a v2 chat on the web core waits for one that is offline: its
  // continuation is refused as its sends are (CAN-7248). Set once bound.
  const webCoreOfflineRef = useRef<() => boolean>(() => false);
  // The connection a revoked recipient's thread stays closed over (CAN-6924).
  const webCoreConnectionRef = useRef(webCoreConnection);
  useEffect(() => {
    webCoreConnectionRef.current = webCoreConnection;
  }, [webCoreConnection]);
  useEffect(() => {
    listedSessionRef.current = identity.listedSession;
    onListedV2RefusedRef.current = onListedV2Refused;
    onRecheckShareRef.current = onRecheckShare;
  }, [identity.listedSession, onListedV2Refused, onRecheckShare]);
  // Each resource leases the page's one cache (CAN-6863), so disposing one
  // a replacement abandoned closes only its own lease.
  const { resource, persistence } = useMemo(() => {
    const lease = sharedPersistence.lease();
    return {
      persistence: lease,
      resource: createConversationHostBindingResource({
        identity: stableIdentity,
        persistence: lease,
        legacyAdapter,
        userMessageIdFor,
        notFoundMeansRevoked: stableIdentity.sharedRecipient,
        listedSession: () => {
          const listed = listedSessionRef.current;
          return listed?.protocolVersion === 1 && !trustsListedV1
            ? undefined
            : listed;
        },
        onListedV2Refused: () =>
          onListedV2RefusedRef.current?.(stableIdentity.localChatId),
        recheckShare: () =>
          onRecheckShareRef.current?.(stableIdentity.localChatId) ??
          Promise.resolve(false),
        ...(initialDiscoveryPriority === undefined
          ? {}
          : { initialDiscoveryPriority }),
        discoveryOnlyIfV2: mode.read,
        onDiscoveredV2: reportDiscoveredV2,
        ...(queueRoute === undefined ? {} : { queueRoute }),
        ...(!fromWebCoreThreads
          ? {}
          : {
              webCoreSession: {
                observe: (listener) =>
                  observeWebCoreCloudChatSession(
                    stableIdentity.localChatId,
                    listener,
                  ),
                refresh: () =>
                  refreshWebCoreCloudChatQueue(stableIdentity.externalChatId),
                current: () =>
                  currentWebCoreCloudChatThread(stableIdentity.localChatId),
                rebind: (refused) =>
                  rebindWebCoreCloudChatThread(
                    stableIdentity.localChatId,
                    refused,
                  ),
                revoke: () => {
                  const connection = webCoreConnectionRef.current;
                  if (connection !== undefined)
                    revokeWebCoreCloudChatThread(
                      connection,
                      stableIdentity.localChatId,
                    );
                },
                notFound: (listener) =>
                  observeWebCoreCloudChatNotFound(
                    stableIdentity.localChatId,
                    listener,
                  ),
                // The store's snapshot reads are the thread's (CAN-6863).
                conversation: {
                  hold: () =>
                    holdWebCoreCloudChatConversation(
                      stableIdentity.localChatId,
                    ),
                  latest: () =>
                    latestWebCoreCloudChatConversation(
                      stableIdentity.localChatId,
                    ),
                  reread: () =>
                    rereadWebCoreCloudChatConversation(
                      stableIdentity.localChatId,
                    ),
                  page: (cursor) =>
                    readWebCoreCloudChatConversationPage(
                      stableIdentity.localChatId,
                      cursor,
                    ),
                },
              },
            }),
        onTurnAccepted: (receipt) =>
          onTurnAccepted(identity.localChatId, receipt),
        continueSession: (sourceSessionId, beforeBindingReplace) =>
          onContinueSession(
            identity.localChatId,
            sourceSessionId,
            beforeBindingReplace,
            () => webCoreOfflineRef.current(),
          ),
      }),
    };
  }, [
    identity.localChatId,
    initialDiscoveryPriority,
    onContinueSession,
    mode,
    reportDiscoveredV2,
    queueRoute,
    fromWebCoreThreads,
    onTurnAccepted,
    sharedPersistence,
    stableIdentity,
    trustsListedV1,
    userMessageIdFor,
  ]);
  // A lease counts once taken after commit, here, before the binding opens.
  useEffect(() => {
    persistence.acquire();
  }, [persistence]);
  // A discovery-only chat that opens gets a full binding: one that already
  // stopped at discovery opens again, now in full.
  useEffect(() => {
    if (discoveryOnly || !mode.promote()) return;
    void resource.open().catch((error: unknown) => {
      onOpenError(identity.localChatId, error);
    });
  }, [discoveryOnly, identity.localChatId, mode, onOpenError, resource]);
  const handleOpenError = useCallback(
    (error: unknown) => onOpenError(identity.localChatId, error),
    [identity.localChatId, onOpenError],
  );
  const view = useConversationHostBinding(resource, {
    onOpenError: handleOpenError,
  });
  const onWebCore = fromWebCoreThreads && view.binding?.protocolVersion === 2;
  useEffect(() => {
    webCoreOfflineRef.current = () => {
      const state = webCoreConnection?.getSnapshot().state;
      return onWebCore && (state === 'offline' || state === 'closed');
    };
  }, [onWebCore, webCoreConnection]);
  const bridge = useMemo(
    () =>
      client === null
        ? null
        : createConversationHostClientBridge(
            {
              emitChatMessage: (payload) => client.emitChatMessage(payload),
              startTurn: (
                chatId,
                userMessageId,
                canonicalUserMessageId,
                startedAtMs,
                hostOwnsTimer,
              ) =>
                client.startTurn(chatId, userMessageId, {
                  canonicalUserMessageId,
                  ...(startedAtMs === undefined ? {} : { startedAtMs }),
                  ...(hostOwnsTimer === undefined ? {} : { hostOwnsTimer }),
                }),
              settleTurn: (chatId, status, turnId) =>
                client.settleTerminalStream(chatId, status, turnId),
              resetStream: (chatId) => client.resetStream(chatId),
            },
            { onTranscriptReplaced },
          ),
    [client, onTranscriptReplaced],
  );

  useEffect(() => {
    onSnapshot(stableIdentity.localChatId, resource, view, stableIdentity);
  }, [onSnapshot, resource, stableIdentity, view]);
  useEffect(
    () =>
      cloudAgentTaskReconciler.registerSink(identity.localChatId, (tasks) =>
        resource.applyAgentTasks?.(tasks),
      ),
    [identity.localChatId, resource],
  );
  // With the flag on, an accepted send retires once Core's message shows in
  // the chat's web core transcript (CAN-6509); flag off no thread binds.
  useEffect(
    () =>
      observeWebCoreCloudChatMessageIds(identity.localChatId, (ids) =>
        resource.observeTranscriptMessageIds?.(ids),
      ),
    [identity.localChatId, resource],
  );
  // The queue's rows and Cancel, Edit and Send now read the thread's queue
  // when it is current (CAN-6509).
  useEffect(
    () =>
      observeWebCoreCloudChatQueue(identity.localChatId, (queue) =>
        resource.observeWebCoreQueue?.(queue),
      ),
    [identity.localChatId, resource],
  );
  // With the flag on, the thread's turn ends run the turn-end reactions,
  // once per turn with REST's (CAN-6509); flag off no thread binds.
  useEffect(
    () =>
      onWebCoreTurnSettled === undefined
        ? undefined
        : observeWebCoreCloudChatTurnSettled(identity.localChatId, (turn) =>
            onWebCoreTurnSettled(identity.localChatId, turn),
          ),
    [identity.localChatId, onWebCoreTurnSettled],
  );
  // With the flag on, the thread's live meters and page reads feed the usage
  // meter, once per answer with REST's (CAN-6509); flag off no thread binds.
  useEffect(
    () =>
      onWebCoreMeter === undefined
        ? undefined
        : observeWebCoreCloudChatMeters(identity.localChatId, (meter) =>
            onWebCoreMeter(identity.localChatId, meter),
          ),
    [identity.localChatId, onWebCoreMeter],
  );
  useEffect(
    () =>
      onWebCoreCompactionRead === undefined
        ? undefined
        : observeWebCoreCloudChatCompactionReads(identity.localChatId, (read) =>
            onWebCoreCompactionRead(identity.localChatId, read),
          ),
    [identity.localChatId, onWebCoreCompactionRead],
  );
  // The chat's approval cards also re-read on its web core approval events,
  // and its question cards as its thread's questions change (CAN-6509);
  // flag off no thread binds.
  useEffect(
    () =>
      observeWebCoreCloudChatApprovals(identity.localChatId, () =>
        cloudInteractionStore.requestRefresh(identity.localChatId),
      ),
    [identity.localChatId],
  );
  useEffect(
    () =>
      observeWebCoreCloudChatQuestions(identity.localChatId, () =>
        cloudInteractionStore.requestRefresh(identity.localChatId),
      ),
    [identity.localChatId],
  );
  // Background work can end, and wake turns park or resume, with the runtime
  // unchanged: read the chat again (CAN-6746).
  useEffect(
    () =>
      observeWebCoreCloudChatAgentTasks(identity.localChatId, (work) =>
        resource.readWebCoreSnapshot?.(work),
      ),
    [identity.localChatId, resource],
  );
  // The rail marks the chat working while its thread runs a turn (CAN-6509).
  useEffect(() => {
    if (onWebCoreRunning === undefined) return;
    const chatId = identity.localChatId;
    const stop = observeWebCoreCloudChatRunning(chatId, (running) =>
      onWebCoreRunning(chatId, running),
    );
    return () => {
      stop();
      onWebCoreRunning(chatId, false);
    };
  }, [identity.localChatId, onWebCoreRunning]);
  // A conversation stream that comes back may have missed task updates.
  const attachedOnceRef = useRef(false);
  useEffect(() => {
    if (view.attachment !== 'attached') return;
    if (attachedOnceRef.current)
      cloudAgentTaskReconciler.request(identity.localChatId, 'reconnect');
    attachedOnceRef.current = true;
  }, [identity.localChatId, view.attachment]);
  useEffect(
    () =>
      resource.subscribeSideEffects((effect) =>
        onSideEffect(identity.localChatId, effect),
      ),
    [identity.localChatId, onSideEffect, resource],
  );
  useEffect(() => {
    bridge?.apply(view);
  }, [bridge, view]);
  useEffect(
    () =>
      conversationV2AccountLifecycle.register(
        identity.accountKey,
        identity.authGeneration,
        resource,
      ),
    [identity.accountKey, identity.authGeneration, resource],
  );
  useEffect(() => {
    mountedResourceRef.current = resource;
    return () => {
      mountedResourceRef.current = null;
      onRemove(identity.localChatId, resource);
      queueMicrotask(() => {
        if (mountedResourceRef.current !== resource) resource.dispose();
      });
    };
  }, [identity.localChatId, onRemove, resource]);
  useEffect(() => () => bridge?.reset(), [bridge]);
  // Flag on, a v2 chat's binding never streams over REST (CAN-7248): one no
  // pane shows (a send in flight, the route chat) keeps a thread of its own.
  // A recipient's binding opens with no pane (it is always bound): its thread
  // binds first, so its first snapshot is the thread's, not REST's (CAN-6924).
  return onWebCore || (fromWebCoreThreads && stableIdentity.sharedRecipient) ? (
    <KeptWebCoreCloudChatThread chatId={identity.localChatId} />
  ) : null;
}

export function CloudConversationBindings(
  props: CloudConversationBindingsProps,
): JSX.Element {
  // Every chat's binding shares one cache database and one account
  // generation activation (CAN-6863).
  const [sharedPersistence] = useState(() =>
    pageSharedConversationV2Persistence(() =>
      createConversationV2Persistence(),
    ),
  );
  // A recipient's chat binds once the web core says whether it serves it.
  const recipientsPending =
    useContext(WebCoreCloudChatsContext)?.recipientsPending === true;
  const bindings =
    props.bindFromWebCoreThreads === true && recipientsPending
      ? props.bindings.filter((identity) => !identity.sharedRecipient)
      : props.bindings;
  return (
    <>
      {bindings.map((identity) => (
        <CloudConversationBinding
          key={identity.localChatId}
          {...props}
          identity={identity}
          sharedPersistence={sharedPersistence}
        />
      ))}
    </>
  );
}
