import type {
  ConversationHostAdapter,
  ConversationHostAdapterContext,
  ConversationHostAdapterFactory,
  ConversationHostBindingResource,
  ConversationHostSideEffect,
  ConversationPresentationView,
  ConversationSendCommand,
  ResolvedConversationHostBinding,
  WebCoreQueue,
} from '../conversation-host-binding';
import type { ConversationHostIdentity } from '@canopy/app-core/conversation';
import {
  ConversationV2GenerationRevokedError,
  type ConversationV2Persistence,
} from '../persistence/conversation-v2-persistence';
import {
  ConversationTransportError,
  type ConversationBinding,
  type ConversationRead,
  type ConversationStreamFrame,
} from '../transport/conversation-v2-transport-contract';
import {
  parseConversationHistoryPage,
  parseConversationSnapshot,
  type ConversationSendReceipt,
  type ConversationCommandInput,
} from '@/lib/cloud/conversation-v2-wire';
import {
  conversationDiscoveryScope,
  trackConversationDiscovery,
} from '../conversation-discovery-record';
import {
  CONVERSATION_NOT_LOADED,
  createConversationV2Store,
  type ConversationQueueRoute,
} from './store';
import { projectConversationV2Presentation } from './presentation';
import {
  webCoreConnectSettled,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

export interface ConversationHostBindingResourceOptions {
  readonly identity: ConversationHostIdentity;
  readonly persistence: ConversationV2Persistence;
  readonly legacyAdapter: ConversationHostAdapterFactory;
  readonly conversationV2Adapter?: ConversationHostAdapterFactory;
  readonly userMessageIdFor?: (clientRequestId: string) => string | undefined;
  readonly onTurnAccepted?: (receipt: ConversationSendReceipt) => void;
  readonly notFoundMeansRevoked?: boolean;
  /**
   * Asked before a recipient's not-found revokes, once per thread scope:
   * true when the listing still shares the chat (its task moved), so the
   * thread reopens under its new scope instead (CAN-6924).
   */
  readonly recheckShare?: () => Promise<boolean>;
  /** Sends, queued-turn commands and holds over the web core (CAN-6092). */
  readonly queueRoute: ConversationQueueRoute;
  readonly continueSession?: (
    sourceSessionId: string,
    beforeBindingReplace: () => Promise<void>,
  ) => Promise<void>;
  /**
   * A background chat bound only to learn its protocol (CAN-6092): a v2
   * session ends the open there, with no adapter and no snapshot read, and
   * `onDiscoveredV2` reports it so the host unbinds the chat. Read when the
   * session is known, so the host can change it without a new resource.
   */
  readonly discoveryOnlyIfV2?: () => boolean;
  readonly onDiscoveredV2?: () => void;
  /**
   * The session and protocol the cloud listing names for this chat
   * (CAN-6744): an open binds it until the chat's thread names one. With
   * neither, the binding waits for the thread (CAN-6924).
   */
  readonly listedSession?: () =>
    | { readonly sessionId: string; readonly protocolVersion: 1 | 2 }
    | undefined;
  /**
   * The chat's web core thread (CAN-6509). Once it names the chat's session
   * the binding is that session; a binding from the listing moves there once
   * nothing is in flight. `refresh` re-reads the thread.
   */
  readonly webCoreSession?: {
    readonly observe: (
      listener: (session: WebCoreBindingSession | null) => void,
    ) => () => void;
    readonly refresh: () => void;
    /**
     * The page's connection (CAN-6924): a read waits out its first connect,
     * so a page load shows loading, and a failed one says offline only when
     * it is not online.
     */
    readonly connection?: () => Pick<
      WebCoreConnection,
      'getSnapshot' | 'subscribe'
    > | null;
    /**
     * The thread, by its scope, was refused as not found (CAN-6924); `thread`
     * is its opaque identity.
     */
    readonly notFound?: (
      listener: (scope: string, thread: object) => void,
    ) => () => void;
    /** The chat's current thread, or null. */
    readonly current?: () => object | null;
    /**
     * Binds the chat's thread afresh while `refused` is still current: a
     * recipient refused as not found whose share the recheck confirms gets a
     * thread that reads again (CAN-6924). Returns the new thread.
     */
    readonly rebind?: (refused: object) => object | null;
    /** Closes the chat's thread once a recipient's share is revoked (CAN-6924). */
    readonly revoke?: () => void;
    /**
     * The chat's v2 conversation through its web core thread (CAN-6863): the
     * thread's own snapshot reads carry it while held, so the store reads it
     * there, and paged over the web core when the thread gives none.
     */
    readonly conversation?: {
      /** Asks the thread's reads for the conversation; returns the release. */
      readonly hold: () => () => void;
      /** The thread's last conversation, while no later runtime change came. */
      readonly latest: () => WebCoreBindingConversation | null;
      /** Reads it through the thread again; null when that gave none. */
      readonly reread: () => Promise<WebCoreBindingConversation | null>;
      /**
       * A page of it over the web core (CAN-6924): the snapshot without a
       * cursor, an older page with one; `tooLarge` when one message is over
       * the page's ceiling; null when the connection gives none.
       */
      readonly page?: (cursor?: string) => Promise<WebCoreConversationPage>;
    };
  };
}

/** A conversation page over the web core, as the binding reads it (CAN-6924). */
export type WebCoreConversationPage =
  | { readonly page: unknown }
  | { readonly tooLarge: true }
  | null;

/**
 * The chat's conversation could not be read over the web core: its
 * connection is offline or the read failed. The store reads it again on its
 * backoff, so it loads once the connection is back (CAN-6924).
 */
export const CONVERSATION_OFFLINE =
  "Cloud chats are offline. This chat loads when they're back.";
/** One message is over the web core page's ceiling (CAN-6924). */
export const CONVERSATION_TOO_LARGE =
  'A message in this chat is too large to show here.';
/**
 * A recipient's chat the web core does not scope yet, so it has no thread
 * session to read (CAN-6924): not offline. The listing's reload brings its
 * scope, and the chat binds onto its thread.
 */
export const CONVERSATION_UNSCOPED = "This chat's messages aren't here yet.";
/** How long an open waits for the chat's thread to name its session (CAN-6924). */
export const AWAIT_SESSION_MS = 10_000;

/** A conversation the web core thread read (CAN-6863). */
export interface WebCoreBindingConversation {
  readonly sessionId: string;
  /** The REST conversation body, as JSON. */
  readonly value: unknown;
}

export interface WebCoreBindingSession {
  readonly sessionId: string;
  readonly runtimeStatus: string;
  readonly activeTurnId: string | null;
}

function resolvedBinding(
  identity: ConversationHostIdentity,
  binding: ConversationBinding,
): ResolvedConversationHostBinding {
  return {
    ...identity,
    coreSessionId: binding.sessionId,
    protocolVersion: binding.protocolVersion,
    bindingGeneration: binding.bindingGeneration,
  };
}

function emptyView(
  draft: string,
  hostStatus: ConversationPresentationView['hostStatus'] = 'closed',
  error: string | null = null,
): ConversationPresentationView {
  return {
    hostStatus,
    binding: null,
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
    error,
  };
}

function withHostStatus(
  view: ConversationPresentationView,
  hostStatus: ConversationPresentationView['hostStatus'],
  draft: string,
  error: string | null = null,
): ConversationPresentationView {
  return {
    ...view,
    hostStatus,
    draft,
    error,
    queuedEditHoldSupported:
      hostStatus === 'ready' && view.queuedEditHoldSupported === true,
  };
}

function defaultConversationV2Adapter(
  options: ConversationHostBindingResourceOptions,
  readSnapshot: (binding: ConversationBinding) => ConversationRead,
  readOlder: (binding: ConversationBinding, cursor: string) => ConversationRead,
): ConversationHostAdapterFactory {
  return (context) => {
    const store = createConversationV2Store({
      binding: context.binding,
      readSnapshot,
      readOlder,
      persistence: options.persistence,
      accountKey: context.identity.accountKey,
      isAccountAuthorized: context.isAccountAuthorized,
      authGeneration: context.identity.authGeneration,
      notFoundMeansRevoked: options.notFoundMeansRevoked,
      quarantinedLegacyDeliveries: context.quarantinedLegacyDeliveries,
      onTurnAccepted: options.onTurnAccepted,
      queueRoute: options.queueRoute,
      continueSession: options.continueSession,
      onSessionRebound: context.onSessionRebound,
      ...(context.webCoreSession === undefined
        ? {}
        : { webCore: { session: context.webCoreSession } }),
      ...(context.firstSnapshot === undefined
        ? {}
        : { firstSnapshot: context.firstSnapshot }),
    });
    return {
      protocolVersion: 2,
      start: () => store.start(),
      getSnapshot: () => ({
        ...projectConversationV2Presentation(store.getSnapshot(), {
          identity: context.identity,
          draft: store.getDraft(),
          userMessageIdFor: options.userMessageIdFor,
        }),
        olderPageError: store.getOlderPageError(),
      }),
      subscribe: store.subscribe,
      setDraft: (text) => store.setDraft(text),
      getDraft: () => store.getDraft(),
      quarantinedForHandover: () =>
        store.getSnapshot().quarantinedLegacyDeliveries,
      revokeAccount: () => store.revokeAccount(),
      dispose: () => store.dispose(),
      send: (input) => store.send(input),
      retry: (clientRequestId) => store.retry(clientRequestId),
      editDelivery: (clientRequestId, content) =>
        store.editDelivery(clientRequestId, content),
      retargetCreditHeldDeliveries: (modelDefinitionId) =>
        store.retargetCreditHeldDeliveries(modelDefinitionId),
      setDeliveryEditLock: (clientRequestId, locked) =>
        store.setDeliveryEditLock(clientRequestId, locked),
      cancelDelivery: (clientRequestId) =>
        store.cancelDelivery(clientRequestId),
      reorderDelivery: (clientRequestId, beforeClientRequestId) =>
        store.reorderDelivery(clientRequestId, beforeClientRequestId),
      command: (turnId, operation, input) =>
        store.command(turnId, operation, input),
      createEditHold: (turnId, onLost) => store.createEditHold(turnId, onLost),
      loadOlder: () => store.loadOlder(),
      dismissOlderPageError: () => store.dismissOlderPageError(),
      applyAgentTasks: (tasks) => store.applyAgentTasks(tasks),
      observeTranscriptMessageIds: (messageIds) =>
        store.observeTranscriptMessageIds(messageIds),
      observeWebCoreSession: (session) => store.observeWebCoreSession(session),
      readWebCoreSnapshot: (work) => store.readWebCoreChange(work),
      retrySnapshot: () => store.retrySnapshot(),
      readyForHandover: () => store.readyForHandover(),
      whenReadyForHandover: () => store.whenReadyForHandover(),
    };
  };
}

export function createConversationHostBindingResource(
  options: ConversationHostBindingResourceOptions,
): ConversationHostBindingResource {
  let identity = options.identity;
  let draft = '';
  let draftRevision = 0;
  /** The web core transcript's ids, replayed to each new adapter (CAN-6509). */
  let observedMessageIds: ReadonlySet<string> = new Set();
  /** The web core thread's queue; undefined until one is observed (CAN-6509). */
  let webCoreQueue: WebCoreQueue | null | undefined;
  /** The web core thread's session; undefined until the thread is read (CAN-6509). */
  let webCoreSession: WebCoreBindingSession | null | undefined;
  /** The adapter whose idle moment a handover is waiting for. */
  let handoverWaiting: ConversationHostAdapter | undefined;
  let operation = 0;
  let disposed = false;
  /** An open is waiting for the chat's thread to name its session (CAN-6924). */
  let awaitingSession = false;
  let awaitTimer: ReturnType<typeof setTimeout> | null = null;
  const stopAwaiting = (): void => {
    awaitingSession = false;
    if (awaitTimer !== null) clearTimeout(awaitTimer);
    awaitTimer = null;
  };
  const revokedGenerations = new Set<string>();
  let snapshot = emptyView(draft);
  let current:
    | {
        readonly adapter: ConversationHostAdapter;
        readonly binding: ConversationBinding;
        readonly identity: ConversationHostIdentity;
        readonly operation: number;
        /** Bound from the web core thread's session, not the listing. */
        readonly adopted: boolean;
        readonly unsubscribe: () => void;
        readonly disposeAdapter: () => void;
      }
    | undefined;
  const listeners = new Set<() => void>();
  const sideEffectListeners = new Set<
    (effect: ConversationHostSideEffect) => void
  >();
  /** Each binding's generation fences what an earlier one answers. */
  let generation = 0;
  const bind = (
    chatId: string,
    sessionId: string,
    protocolVersion: 1 | 2,
  ): ConversationBinding => ({
    chatId,
    sessionId,
    protocolVersion,
    adapter:
      protocolVersion === 2
        ? ('conversation-v2' as const)
        : ('legacy' as const),
    bindingGeneration: ++generation,
  });
  const conversationSource = options.webCoreSession?.conversation;
  /**
   * The thread's conversation hold, taken once the binding first opens (after
   * commit), never at construction: React may build a resource during render
   * and drop it, which would leave the hold behind.
   */
  let releaseConversation: (() => void) | undefined;
  /**
   * A page of this binding's session over the web core (CAN-6924): the
   * snapshot without a cursor, an older history page with one. With none, a
   * typed failure the store reads again on its backoff; one message too large
   * for a page is refused for good.
   */
  const connection = (): Pick<
    WebCoreConnection,
    'getSnapshot' | 'subscribe'
  > | null => options.webCoreSession?.connection?.() ?? null;
  /** Waits out the connection's first connect (CAN-6924). */
  const connected = async (): Promise<void> => {
    const live = connection();
    if (live !== null) await webCoreConnectSettled(live);
  };
  /**
   * Why nothing was read: unscoped with no thread session, else offline
   * unless the connection is online.
   */
  const unreadMessage = (): string =>
    conversationSource === undefined
      ? CONVERSATION_UNSCOPED
      : connection()?.getSnapshot().state === 'online'
        ? CONVERSATION_NOT_LOADED
        : CONVERSATION_OFFLINE;
  const readPage = async (
    binding: ConversationBinding,
    cursor?: string,
  ): ConversationRead => {
    await connected();
    const answer =
      (await conversationSource?.page?.(cursor).catch(() => null)) ?? null;
    if (answer !== null && 'tooLarge' in answer)
      throw new ConversationTransportError(CONVERSATION_TOO_LARGE, {
        code: 'core.chat.conversation.page.tooLarge',
      });
    if (answer !== null) {
      try {
        const value =
          cursor === undefined
            ? parseConversationSnapshot(answer.page)
            : parseConversationHistoryPage(answer.page);
        if (value.sessionId === binding.sessionId) return { binding, value };
      } catch {
        // Unreadable: read again, as for none.
      }
    }
    throw new ConversationTransportError(unreadMessage(), {
      retryable: true,
    });
  };
  /**
   * One snapshot read: the web core thread's conversation for this binding's
   * session when it has one (the last, while fresh, unless `again`), else
   * paged over the web core (CAN-6863, CAN-6924): a thread that names another
   * session, or carries none (one too large for its snapshot), pages it.
   */
  const readSnapshot = async (
    binding: ConversationBinding,
    again: boolean,
  ): ConversationRead => {
    await connected();
    const read =
      conversationSource === undefined
        ? null
        : ((again ? null : conversationSource.latest()) ??
          (await conversationSource.reread()));
    if (read !== null && read.sessionId === binding.sessionId) {
      try {
        return { binding, value: parseConversationSnapshot(read.value) };
      } catch {
        // Unreadable: paged below.
      }
    }
    return readPage(binding);
  };
  const v2Factory =
    options.conversationV2Adapter ??
    defaultConversationV2Adapter(
      options,
      (binding) => readSnapshot(binding, true),
      (binding, cursor) => readPage(binding, cursor),
    );

  const publish = (next: ConversationPresentationView): void => {
    // Never observed (flag off), the view is the adapter's own.
    const view =
      webCoreQueue === undefined || next.webCoreQueue === webCoreQueue
        ? next
        : { ...next, webCoreQueue };
    if (snapshot === view) return;
    snapshot = view;
    for (const listener of listeners) listener();
  };

  const detachCurrent = (): void => {
    const previous = current;
    current = undefined;
    previous?.unsubscribe();
    previous?.disposeAdapter();
  };

  const publishAdapter = (
    adapter: ConversationHostAdapter,
    adapterIdentity: ConversationHostIdentity,
  ): void => {
    const next = adapter.getSnapshot();
    draft = adapter.getDraft();
    publish({ ...next, draft });
    if (next.hostStatus !== 'revoked') return;
    revokedGenerations.add(generationKey(adapterIdentity));
    if (current?.adapter === adapter) detachCurrent();
  };

  const generationKey = (value: ConversationHostIdentity): string =>
    JSON.stringify([value.accountKey, value.authGeneration]);

  /**
   * A v2 chat to move onto the session its thread names: one bound from the
   * listing once the thread names any, an adopted one once it names another.
   */
  const wantsHandover = (
    active: typeof current,
  ): active is NonNullable<typeof current> =>
    !disposed &&
    webCoreSession != null &&
    active?.binding.protocolVersion === 2 &&
    (!active.adopted || active.binding.sessionId !== webCoreSession.sessionId);

  /** Hands an adopted adapter its session's runtime; another session moves the chat instead. */
  const forwardWebCoreSession = (active: typeof current): void => {
    if (active?.adopted !== true || webCoreSession === undefined) return;
    if (
      webCoreSession === null ||
      webCoreSession.sessionId === active.binding.sessionId
    )
      active.adapter.observeWebCoreSession?.(webCoreSession);
  };

  /**
   * Moves the chat onto the session its thread names once nothing is in
   * flight: a rebind mid-post would leave that send uncertain. The wait is
   * asynchronous, so it never lands inside a frame or commit being applied.
   */
  const scheduleHandover = (): void => {
    const active = current;
    if (!wantsHandover(active) || handoverWaiting === active.adapter) return;
    const ready = active.adapter.whenReadyForHandover?.();
    if (ready === undefined) return;
    handoverWaiting = active.adapter;
    void ready.then(() => {
      if (handoverWaiting === active.adapter) handoverWaiting = undefined;
      if (current === active && wantsHandover(active))
        void open().catch(() => undefined);
    });
  };

  const observeWebCoreSession = (
    session: WebCoreBindingSession | null,
  ): void => {
    webCoreSession = session;
    if (disposed) return;
    // An open waiting for the thread binds the session it now names.
    if (awaitingSession && current === undefined && session !== null) {
      void open().catch(() => undefined);
      return;
    }
    forwardWebCoreSession(current);
    scheduleHandover();
  };
  const stopObservingSession = options.webCoreSession?.observe(
    observeWebCoreSession,
  );
  // A shared chat's recipient whose thread is refused as not found lost the
  // share: revoked, as a REST 404 says (CAN-6924). Unless the listing still
  // shares it (its task moved), which rebinds its thread. A recheck answers
  // only the thread it was asked for: a reconnect's replacement, or a newer
  // refusal, drops it. The thread a recheck rebound is not asked again under
  // its scope, so a server that keeps refusing it cannot loop.
  let pendingRecheck: object | null = null;
  let rebound: { readonly scope: string; readonly thread: object } | null =
    null;
  let shareRevoked = false;
  const revokeShare = (): void => {
    if (disposed) return;
    operation += 1;
    revokedGenerations.add(generationKey(identity));
    detachCurrent();
    publish(emptyView(draft, 'revoked'));
    // Its thread goes too, once, or its feed would run on for a chat it lost.
    if (!shareRevoked) {
      shareRevoked = true;
      options.webCoreSession?.revoke?.();
    }
  };
  // Heard only once a committed render opens the binding: one built in a
  // render React drops never subscribes, so it never rechecks.
  let stopObservingNotFound: (() => void) | undefined;
  const observeNotFound = (): (() => void) | undefined =>
    options.notFoundMeansRevoked === true
      ? options.webCoreSession?.notFound?.((scope, thread) => {
          const recheck = options.recheckShare;
          if (
            recheck === undefined ||
            (rebound?.scope === scope && rebound.thread === thread)
          )
            return revokeShare();
          pendingRecheck = thread;
          const current = options.webCoreSession?.current;
          // A thread a reconnect closed or replaced is no longer answered for.
          const answers = (): boolean =>
            !disposed &&
            pendingRecheck === thread &&
            (current === undefined || current() === thread);
          const settle = (shared: boolean): void => {
            if (!answers()) return;
            pendingRecheck = null;
            if (!shared) return revokeShare();
            const next = options.webCoreSession?.rebind?.(thread) ?? null;
            if (next !== null) rebound = { scope, thread: next };
          };
          void recheck().then(settle, () => settle(false));
        })
      : undefined;

  /**
   * Binds the chat: to the session its thread names, else to the one the
   * listing names; with neither, it waits for the thread (CAN-6924).
   */
  const openBinding = async (
    /** A rediscover moves now: it never waits for the adapter to idle. */
    rebind = false,
  ): Promise<void> => {
    if (disposed) return;
    stopObservingNotFound ??= observeNotFound();
    releaseConversation ??= conversationSource?.hold();
    const attemptIdentity = identity;
    if (revokedGenerations.has(generationKey(attemptIdentity))) {
      operation += 1;
      detachCurrent();
      publish(emptyView(draft, 'revoked'));
      return;
    }
    const attempt = ++operation;
    stopAwaiting();
    const previous = current;
    const preservePrevious =
      previous?.identity.accountKey === attemptIdentity.accountKey;
    const keepPreviousUntilDiscovery =
      preservePrevious &&
      previous.identity.authGeneration === attemptIdentity.authGeneration;
    if (preservePrevious) draft = previous.adapter.getDraft();
    const previousView = preservePrevious
      ? previous.adapter.getSnapshot()
      : undefined;
    const previousQuarantine =
      preservePrevious && previous.adapter.protocolVersion === 1
        ? previous.adapter.quarantinedForHandover()
        : [];
    publish(
      previousView === undefined
        ? emptyView(draft, 'discovering')
        : withHostStatus(previousView, 'discovering', draft),
    );
    if (!keepPreviousUntilDiscovery) detachCurrent();
    let activationRevoked = false;
    let accountActivation: Promise<void> | undefined;
    // Shares this answer with the page's transcript fan-out, which would
    // otherwise discover the same chat again (see the record module).
    const settleDiscoveryRecord = trackConversationDiscovery(
      conversationDiscoveryScope(
        attemptIdentity.accountKey,
        attemptIdentity.authGeneration,
      ),
      attemptIdentity.externalChatId,
    );
    try {
      let binding: ConversationBinding;
      const adoptedSession =
        options.webCoreSession === undefined ? null : (webCoreSession ?? null);
      const listed =
        adoptedSession === null ? options.listedSession?.() : undefined;
      if (adoptedSession !== null) {
        settleDiscoveryRecord({
          sessionId: adoptedSession.sessionId,
          protocolVersion: 2,
        });
        try {
          await options.persistence.activateAccountGeneration(
            attemptIdentity.accountKey,
            attemptIdentity.authGeneration,
          );
        } catch (error) {
          activationRevoked =
            error instanceof ConversationV2GenerationRevokedError;
          throw error;
        }
        if (disposed || attempt !== operation) return;
        // A send or edit may have started on the kept adapter meanwhile:
        // keep it, and move once it is done.
        if (
          !rebind &&
          keepPreviousUntilDiscovery &&
          previous !== undefined &&
          current === previous &&
          previous.adapter.readyForHandover?.() === false
        ) {
          publishAdapter(previous.adapter, previous.identity);
          scheduleHandover();
          return;
        }
        binding = bind(
          attemptIdentity.externalChatId,
          adoptedSession.sessionId,
          2,
        );
      } else if (listed !== undefined) {
        settleDiscoveryRecord(listed);
        if (listed.protocolVersion === 2) {
          const activation = options.persistence
            .activateAccountGeneration(
              attemptIdentity.accountKey,
              attemptIdentity.authGeneration,
            )
            .catch((error: unknown) => {
              activationRevoked =
                error instanceof ConversationV2GenerationRevokedError;
              throw error;
            });
          // A first open has no live binding to keep, so it binds while the
          // activation runs (below). A rebind activates first, so a refusal
          // leaves the current binding live.
          if (previous === undefined) {
            activation.catch(() => undefined);
            accountActivation = activation;
          } else {
            await activation;
          }
        }
        binding = bind(
          attemptIdentity.externalChatId,
          listed.sessionId,
          listed.protocolVersion,
        );
      } else {
        settleDiscoveryRecord(null);
        // Neither names a session yet: the thread's read does (CAN-6924).
        if (options.webCoreSession === undefined)
          throw new ConversationTransportError(CONVERSATION_UNSCOPED, {
            retryable: true,
          });
        awaitingSession = true;
        // Unbound past the wait: a typed failure, read again once the
        // thread names a session (CAN-6924).
        awaitTimer = setTimeout(() => {
          awaitTimer = null;
          void connected().then(() => {
            if (disposed || !awaitingSession || attempt !== operation) return;
            publish({
              ...emptyView(draft, 'discovering'),
              snapshotError: { message: unreadMessage(), retryable: true },
            });
          });
        }, AWAIT_SESSION_MS);
        return;
      }
      if (disposed || attempt !== operation) return;
      if (keepPreviousUntilDiscovery && current === previous) detachCurrent();
      if (
        binding.protocolVersion === 2 &&
        options.discoveryOnlyIfV2?.() === true
      ) {
        // Reports a v2 chat only once its account generation is activated.
        await accountActivation;
        if (disposed || attempt !== operation) return;
        publish(emptyView(draft));
        options.onDiscoveredV2?.();
        return;
      }
      // While a first open's activation runs, one plain read of its first
      // snapshot is out: no store, cache or write exists until the
      // activation succeeds, and a refused activation discards the read
      // (CAN-6863). The store then takes it as its first read.
      // Only the default store takes it; another adapter reads for itself.
      const firstSnapshot =
        accountActivation === undefined ||
        options.conversationV2Adapter !== undefined
          ? undefined
          : readSnapshot(binding, false);
      firstSnapshot?.catch(() => undefined);
      await accountActivation;
      if (disposed || attempt !== operation) return;
      // Any other v2 open still takes its first read from the thread's last
      // one when it has it (CAN-6863), rather than reading again.
      const firstRead =
        firstSnapshot ??
        (conversationSource !== undefined &&
        options.conversationV2Adapter === undefined &&
        binding.protocolVersion === 2
          ? readSnapshot(binding, false)
          : undefined);
      const quarantined =
        preservePrevious &&
        previous.adapter.protocolVersion === 1 &&
        binding.protocolVersion === 2
          ? previousQuarantine
          : [];
      const context: ConversationHostAdapterContext = {
        identity: attemptIdentity,
        isAccountAuthorized: () =>
          identity.accountKey === attemptIdentity.accountKey &&
          identity.authGeneration === attemptIdentity.authGeneration &&
          !revokedGenerations.has(generationKey(attemptIdentity)),
        binding,
        quarantinedLegacyDeliveries: quarantined,
        observeSideEffect: (frame: ConversationStreamFrame): void => {
          if (
            disposed ||
            current?.operation !== attempt ||
            current.binding.bindingGeneration !==
              frame.binding.bindingGeneration ||
            current.binding.chatId !== frame.binding.chatId
          ) {
            return;
          }
          const effect: ConversationHostSideEffect = {
            binding: resolvedBinding(attemptIdentity, frame.binding),
            event: frame.event,
            ...(frame.streamToken === undefined
              ? {}
              : { streamToken: frame.streamToken }),
            payload: frame.payload,
          };
          for (const listener of sideEffectListeners) listener(effect);
        },
        onSessionRebound: (): void => {
          if (disposed || current?.operation !== attempt) return;
          void rediscover().catch(() => undefined);
        },
        ...(adoptedSession === null ? {} : { webCoreSession: adoptedSession }),
        ...(firstRead === undefined ? {} : { firstSnapshot: firstRead }),
      };
      const factory =
        binding.protocolVersion === 2 ? v2Factory : options.legacyAdapter;
      const adapter = factory(context);
      if (draft !== '' || draftRevision > 0) {
        adapter.setDraft(draft);
      }
      // Before start: the store re-checks its cached outbox against them.
      if (observedMessageIds.size > 0)
        adapter.observeTranscriptMessageIds?.(observedMessageIds);
      const unsubscribe = adapter.subscribe(() => {
        if (!disposed && current?.operation === attempt) {
          publishAdapter(adapter, attemptIdentity);
          scheduleHandover();
        }
      });
      let adapterDisposed = false;
      const disposeAdapter = (): void => {
        if (adapterDisposed) return;
        adapterDisposed = true;
        adapter.dispose();
      };
      current = {
        adapter,
        binding,
        identity: attemptIdentity,
        operation: attempt,
        adopted: adoptedSession !== null,
        unsubscribe,
        disposeAdapter,
      };
      // The runtime may have changed while the account generation activated.
      forwardWebCoreSession(current);
      draft = adapter.getDraft();
      publish(withHostStatus(adapter.getSnapshot(), 'opening', draft));
      await adapter.start();
      if (disposed || current?.operation !== attempt) {
        unsubscribe();
        disposeAdapter();
        return;
      }
      publishAdapter(adapter, attemptIdentity);
      scheduleHandover();
    } catch (error) {
      if (activationRevoked) {
        revokedGenerations.add(generationKey(attemptIdentity));
        if (!disposed && attempt === operation) {
          detachCurrent();
          publish(emptyView(draft, 'revoked'));
        }
        return;
      }
      if (disposed || attempt !== operation) return;
      const message =
        error instanceof Error
          ? error.message
          : 'Conversation discovery failed';
      const currentView = current?.adapter.getSnapshot();
      if (current?.operation === attempt) detachCurrent();
      publish(
        currentView === undefined
          ? emptyView(draft, 'error', message)
          : withHostStatus(currentView, 'error', draft, message),
      );
      throw error;
    }
  };

  const open = (): Promise<void> => openBinding();
  /**
   * Binds where the chat is now: after a continuation the thread's re-read
   * names the session the chat moved to (CAN-6924).
   */
  const rediscover = async (): Promise<void> => {
    if (conversationSource === undefined) options.webCoreSession?.refresh();
    else await conversationSource.reread();
    return openBinding(true);
  };

  const requireAdapter = (): ConversationHostAdapter => {
    if (current === undefined) {
      throw new Error('Conversation binding is not open');
    }
    return current.adapter;
  };

  return {
    open,
    rediscover,
    async replaceIdentity(nextIdentity): Promise<void> {
      if (nextIdentity.accountKey !== identity.accountKey) {
        draft = '';
        draftRevision = 0;
      }
      identity = nextIdentity;
      await open();
    },
    close(): void {
      if (disposed) return;
      operation += 1;
      stopAwaiting();
      detachCurrent();
      publish(emptyView(draft));
    },
    dispose(): void {
      if (disposed) return;
      operation += 1;
      stopAwaiting();
      detachCurrent();
      disposed = true;
      stopObservingSession?.();
      stopObservingNotFound?.();
      releaseConversation?.();
      options.persistence.close();
      snapshot = emptyView(draft);
      listeners.clear();
      sideEffectListeners.clear();
    },
    async revokeAccount(): Promise<void> {
      if (disposed) return;
      const attempt = ++operation;
      const revokedIdentity = identity;
      revokedGenerations.add(generationKey(revokedIdentity));
      const active = current;
      const adapter = active?.adapter;
      active?.unsubscribe();
      current = undefined;
      try {
        if (adapter !== undefined) {
          try {
            await adapter.revokeAccount();
          } finally {
            active?.disposeAdapter();
          }
        } else {
          await options.persistence.revokeAccount(
            revokedIdentity.accountKey,
            revokedIdentity.authGeneration,
          );
        }
      } finally {
        if (!disposed && operation === attempt) {
          publish(emptyView(draft, 'revoked'));
        }
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeSideEffects(listener): () => void {
      sideEffectListeners.add(listener);
      return () => sideEffectListeners.delete(listener);
    },
    setDraft(text): void {
      draft = text;
      draftRevision += 1;
      if (current === undefined) {
        publish({ ...snapshot, draft });
      } else {
        current.adapter.setDraft(text);
      }
    },
    getDraft: () => draft,
    send(input: ConversationSendCommand): string {
      return requireAdapter().send(input);
    },
    retry(clientRequestId): void {
      requireAdapter().retry(clientRequestId);
    },
    editDelivery(clientRequestId, content): void {
      requireAdapter().editDelivery(clientRequestId, content);
    },
    retargetCreditHeldDeliveries(modelDefinitionId): void {
      requireAdapter().retargetCreditHeldDeliveries(modelDefinitionId);
    },
    setDeliveryEditLock(clientRequestId, locked): void {
      requireAdapter().setDeliveryEditLock(clientRequestId, locked);
    },
    cancelDelivery(clientRequestId): void {
      requireAdapter().cancelDelivery(clientRequestId);
    },
    reorderDelivery(clientRequestId, beforeClientRequestId): void {
      requireAdapter().reorderDelivery(clientRequestId, beforeClientRequestId);
    },
    command(
      turnId: string,
      operation: 'edit' | 'cancel' | 'promote',
      input: ConversationCommandInput,
    ): Promise<void> {
      return requireAdapter().command(turnId, operation, input);
    },
    createEditHold(turnId, onLost) {
      return requireAdapter().createEditHold(turnId, onLost);
    },
    loadOlder(): Promise<void> {
      return requireAdapter().loadOlder();
    },
    applyAgentTasks(tasks): void {
      current?.adapter.applyAgentTasks?.(tasks);
    },
    observeWebCoreQueue(queue): void {
      webCoreQueue = queue;
      publish(snapshot);
    },
    readWebCoreSnapshot(work): void {
      if (current?.adopted === true)
        current.adapter.readWebCoreSnapshot?.(work);
    },
    dismissOlderPageError(): void {
      current?.adapter.dismissOlderPageError?.();
    },
    retrySnapshot(): void {
      // Unbound, the thread's re-read names the session to bind.
      if (current === undefined && awaitingSession)
        options.webCoreSession?.refresh();
      current?.adapter.retrySnapshot?.();
    },
    observeTranscriptMessageIds(messageIds): void {
      observedMessageIds = messageIds;
      current?.adapter.observeTranscriptMessageIds?.(messageIds);
    },
  };
}
