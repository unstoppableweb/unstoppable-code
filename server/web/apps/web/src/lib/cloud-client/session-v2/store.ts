import {
  CONVERSATION_DELIVERY_UNSAVED,
  DELIVERY_UNSAVED_NOTICE,
} from './send-failure-notices';
import {
  createQueuedEditHoldClient,
  type QueuedEditHoldClient,
} from './edit-hold-client';
import { EMPTY_AGENT_TASK_FOLD } from '@/lib/cloud/agent-task-fold';
import type { CloudChatAgentWork } from '@canopy/app-state/core-cowork';
import { showsAgentWork } from './background-work';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';
import { CloudRequestError } from '@/components/chat/cloud-request-error';
import type {
  ConversationSendReceipt,
  ConversationCommandInput,
  ConversationSendInput,
  ConversationSnapshot,
  QueuedTurnEditHoldInput,
  QueuedTurnEditHoldReceipt,
} from '@/lib/cloud/conversation-v2-wire';
import {
  CONVERSATION_STREAM_CONNECTING,
  CONVERSATION_STREAM_OPEN,
  ConversationTransportError,
  conversationRequestBound,
  awaitingQueueRead,
  type ConversationBinding,
  type ConversationResult,
  type ConversationStreamFrame,
  type ConversationTransportSendInput,
  type QueueRead,
} from '../transport/conversation-v2-transport-contract';
import { type ConversationV2Transport } from '../transport/conversation-v2-transport';
import {
  CONVERSATION_V2_PERSISTENCE_REVOKED,
  type ConversationV2CacheRecord,
  type ConversationV2Persistence,
  type ConversationV2PersistenceResult,
} from '../persistence/conversation-v2-persistence';
import {
  deriveConversationV2Effects,
  isEditableDelivery,
  isEditHeldDelivery,
} from './effects';
import {
  initialConversationV2State,
  reduceConversationV2,
  withoutEditHold,
} from './reducer';
import type {
  ConversationV2Event,
  ConversationV2State,
  QuarantinedLegacyDelivery,
} from './types';

type NewConversationSendInput = Omit<
  ConversationSendInput,
  'clientRequestId' | 'retryUncertain' | 'deliveryRetry'
> & { readonly requestId?: string };

const PERSIST_COALESCE_MS = 250;
const PERSIST_RETRY_BASE_MS = 250;
const PERSIST_RETRY_MAX_MS = 8_000;
/**
 * How long a rebind waits for the rebound delivery to persist before it
 * follows the chat anyway: a write that never commits must not hold the page
 * on a session the chat has left (REG-3022 C3).
 */
const REBOUND_DURABILITY_WAIT_MS = 5_000;
const SNAPSHOT_RETRY_BASE_MS = 250;
const SNAPSHOT_RETRY_MAX_MS = 8_000;
const ATTACH_RETRY_BASE_MS = 250;
const ATTACH_RETRY_MAX_MS = 8_000;

export class ConversationCommandRecoveredError extends Error {
  readonly name = 'ConversationCommandRecoveredError';

  constructor(
    readonly code: 'CONVERSATION_VERSION_CONFLICT' | 'TURN_NOT_QUEUED',
    readonly stateVersion: string,
    /**
     * `retry_expired`: Core no longer holds the command's first attempt, so
     * its intent is stale and nothing tries it again (CAN-7196).
     */
    readonly reason?: 'retry_expired',
  ) {
    super(
      reason === 'retry_expired'
        ? 'This message changed while you were away, so the queue was reloaded.'
        : code === 'CONVERSATION_VERSION_CONFLICT'
          ? 'The queue changed in another client. The latest queue is now shown.'
          : 'That turn is no longer queued. The latest queue is now shown.',
    );
  }
}

/**
 * Another route for sends, queued-turn commands and edit holds: the web core
 * with `canopy-web-core-client` on (CAN-6092). Each method answers null when
 * REST serves the call. A command that finds the queue moved throws
 * `ConversationCommandRecoveredError`; the store then reads the queue again.
 */
export interface ConversationQueueRoute {
  /**
   * A send's answer as the REST send's, rebound when another session took it.
   * Null, now or once its wait settles (CAN-7248), when REST serves it.
   */
  send(request: {
    readonly binding: ConversationBinding;
    readonly input: ConversationTransportSendInput;
  }): Promise<ConversationResult<ConversationSendReceipt> | null> | null;
  command(request: {
    readonly binding: ConversationBinding;
    readonly turnId: string;
    readonly operation: 'edit' | 'cancel' | 'promote';
    readonly input: ConversationCommandInput;
  }): Promise<void> | null;
  editHold(request: {
    readonly binding: ConversationBinding;
    readonly turnId: string;
    readonly stateVersion: string | null;
    readonly input: Exclude<
      QueuedTurnEditHoldInput,
      { readonly operation: 'release' }
    >;
  }): Promise<QueuedTurnEditHoldReceipt> | null;
  releaseHold(request: {
    readonly binding: ConversationBinding;
    readonly turnId: string;
    readonly holdId: string;
    /** Released as the page hides: the request must outlive the page. */
    readonly keepalive?: boolean;
  }): Promise<void> | null;
}

export interface ConversationV2Store {
  createEditHold(turnId: string, onLost: () => void): QueuedEditHoldClient;
  start(): Promise<void>;
  send(input: NewConversationSendInput): string;
  retry(clientRequestId: string): void;
  editDelivery(clientRequestId: string, content: unknown): void;
  /** Credit-held and queued rows send on this model (CAN-7502). */
  retargetCreditHeldDeliveries(modelDefinitionId: string): void;
  /**
   * Pauses (or resumes) an editable local delivery while its row is edited.
   * The pause lives only in this tab and never makes a delivery editable.
   */
  setDeliveryEditLock(clientRequestId: string, locked: boolean): void;
  cancelDelivery(clientRequestId: string): void;
  reorderDelivery(
    clientRequestId: string,
    beforeClientRequestId: string | null,
  ): void;
  command(
    turnId: string,
    operation: 'edit' | 'cancel' | 'promote',
    input: ConversationCommandInput,
  ): Promise<void>;
  loadOlder(): Promise<void>;
  /** Folds task rows read from Core's task list (CAN-5279 reconciliation). */
  applyAgentTasks(tasks: readonly CloudAgentTask[]): void;
  /** Retires accepted sends whose message the web core transcript holds (CAN-6509). */
  observeTranscriptMessageIds(messageIds: ReadonlySet<string>): void;
  /** The web core thread's session, or null once it closes (CAN-6509 web core mode). */
  observeWebCoreSession(session: ConversationV2WebCoreSession | null): void;
  /**
   * Re-reads the snapshot for a change the thread reported (web core mode);
   * with `work`, only when the state does not show it (CAN-6746).
   */
  readWebCoreChange(work?: CloudChatAgentWork): void;
  /**
   * Whether a rebind now strands nothing: nothing posting or continuing, no
   * edit open, and a durable outbox; `whenReadyForHandover` waits for it.
   */
  readyForHandover(): boolean;
  whenReadyForHandover(): Promise<void>;
  replaceBinding(
    binding: ConversationBinding,
    quarantinedLegacyDeliveries?: readonly QuarantinedLegacyDelivery[],
  ): Promise<void>;
  setDraft(text: string): void;
  getDraft(): string;
  getSnapshot(): ConversationV2State;
  subscribe(listener: () => void): () => void;
  revokeAccount(): Promise<void>;
  dispose(): void;
}

/** What the store reads from a web core thread's session (CAN-6509). */
export interface ConversationV2WebCoreSession {
  readonly runtimeStatus: string;
  readonly activeTurnId?: string | null;
}

export interface ConversationV2StoreOptions {
  readonly isAccountAuthorized?: () => boolean;
  readonly binding: ConversationBinding;
  readonly transport: ConversationV2Transport;
  /**
   * A snapshot read, where it does not come from the transport: the web core
   * thread's, falling back to REST (CAN-6863). History pages stay on the
   * transport.
   */
  readonly readSnapshot?: (
    binding: ConversationBinding,
  ) => ReturnType<ConversationV2Transport['snapshot']>;
  /** An older history page, where it does not come from the transport (CAN-6924). */
  readonly readOlder?: (
    binding: ConversationBinding,
    cursor: string,
  ) => ReturnType<ConversationV2Transport['snapshot']>;
  readonly persistence: ConversationV2Persistence;
  readonly accountKey: string;
  readonly authGeneration: string;
  /** Only recipient bindings may interpret a snapshot 404 as revoked access. */
  readonly notFoundMeansRevoked?: boolean;
  readonly quarantinedLegacyDeliveries?: readonly QuarantinedLegacyDelivery[];
  /** Observes the store's existing, binding-fenced stream; it never attaches. */
  readonly onStreamFrame?: (frame: ConversationStreamFrame) => void;
  readonly onTurnAccepted?: (receipt: ConversationSendReceipt) => void;
  readonly queueRoute?: ConversationQueueRoute;
  /**
   * How long a queued message's command waits before the queue is read
   * again while it is still pending (CAN-7196). Defaults to the request
   * bound the host gives up at.
   */
  readonly commandDeadlineMs?: (
    operation: 'edit' | 'cancel' | 'promote',
  ) => number;
  readonly continueSession?: (
    sourceSessionId: string,
    beforeBindingReplace: () => Promise<void>,
  ) => Promise<void>;
  /**
   * The server accepted a turn on the chat's new current session (the chat
   * was continued after a worktree rebuild). The delivery stays uncertain,
   * so it is never re-sent; the host rebinds to the chat's current session,
   * whose chained snapshot shows the turn and retires the entry.
   */
  readonly onSessionRebound?: () => void;
  /**
   * Web core mode (CAN-6509, flag on): the binding is a session the chat's
   * web core thread named. The store reads snapshots as ever but attaches
   * no stream: the thread's events stand in for it, and a runtime change
   * they report re-reads the snapshot, which the stream would have updated.
   */
  readonly webCore?: { readonly session: ConversationV2WebCoreSession | null };
  /** No REST stream attaches: the web core thread takes the chat (CAN-6509, CAN-7248). */
  readonly holdAttach?: true;
  /**
   * The first snapshot, already read while the account generation activated
   * (CAN-6863). It stands in for the first read and installs like one.
   */
  readonly firstSnapshot?: ReturnType<ConversationV2Transport['snapshot']>;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly recoveryBufferLimit?: number;
}

/** Where the store stood when a snapshot read was asked. */
interface SnapshotRequestState {
  stateVersion: string | null;
  lastStreamToken: string | null;
}

function isSameBinding(
  left: ConversationBinding,
  right: ConversationBinding,
): boolean {
  return (
    left.chatId === right.chatId &&
    left.sessionId === right.sessionId &&
    left.protocolVersion === right.protocolVersion &&
    left.bindingGeneration === right.bindingGeneration
  );
}

function isSameDurableBinding(
  left: ConversationBinding,
  right: ConversationBinding,
): boolean {
  return (
    left.chatId === right.chatId &&
    left.sessionId === right.sessionId &&
    left.protocolVersion === right.protocolVersion &&
    left.adapter === right.adapter
  );
}

function isSnapshot(value: unknown): value is ConversationSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    !('@type' in value) &&
    'stateVersion' in value &&
    'streamResume' in value
  );
}

function advancedStateVersion(
  previous: string | null,
  current: string | null,
): boolean {
  return (
    current !== null &&
    (previous === null || BigInt(current) > BigInt(previous))
  );
}

function persistsImmediately(event: ConversationV2Event): boolean {
  return event.type.startsWith('delivery.') || event.type === 'binding.replace';
}

function projectionChanged(
  previous: ConversationV2State,
  next: ConversationV2State,
): boolean {
  return (
    previous.stateVersion !== next.stateVersion ||
    previous.messages !== next.messages ||
    previous.turns !== next.turns ||
    previous.sessionStatus !== next.sessionStatus ||
    previous.pendingTurnCount !== next.pendingTurnCount ||
    previous.historyIncomplete !== next.historyIncomplete ||
    previous.hasMoreHistory !== next.hasMoreHistory ||
    previous.historyCursor !== next.historyCursor ||
    previous.historySnapshotStateVersion !== next.historySnapshotStateVersion ||
    previous.eventAfter !== next.eventAfter ||
    previous.streamResume !== next.streamResume
  );
}

function samePersistedInput(
  left: ConversationSendInput,
  right: ConversationSendInput,
): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function samePersistedOutbox(
  left: ConversationV2State['outbox'],
  right: ConversationV2State['outbox'],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        entry.clientRequestId === other.clientRequestId &&
        entry.status === other.status &&
        entry.enqueuedAtMs === other.enqueuedAtMs &&
        entry.attempts === other.attempts &&
        entry.acceptedStateVersion === other.acceptedStateVersion &&
        entry.acceptedTurnId === other.acceptedTurnId &&
        entry.nextAttemptAtMs === other.nextAttemptAtMs &&
        entry.lastError === other.lastError &&
        entry.lastErrorCode === other.lastErrorCode &&
        entry.lastErrorStatus === other.lastErrorStatus &&
        samePersistedInput(entry.input, other.input)
      );
    })
  );
}

function quarantineSiblingPostings(
  outbox: ConversationV2State['outbox'],
  locallyOwnedClientRequestId: string | null,
): {
  readonly outbox: ConversationV2State['outbox'];
  readonly quarantinedClientRequestIds: readonly string[];
} {
  const quarantinedClientRequestIds: string[] = [];
  const adopted = outbox.map((entry) => {
    if (
      entry.status !== 'posting' ||
      entry.clientRequestId === locallyOwnedClientRequestId
    ) {
      return entry;
    }
    quarantinedClientRequestIds.push(entry.clientRequestId);
    return {
      ...entry,
      status: 'uncertain' as const,
      lastError: 'Delivery outcome is uncertain after a sibling write',
    };
  });
  return {
    outbox: quarantinedClientRequestIds.length === 0 ? outbox : adopted,
    quarantinedClientRequestIds,
  };
}

function confirmedDurableDeliveryInput(
  committed: ConversationV2CacheRecord | null,
  bindingEpoch: string,
  binding: ConversationBinding,
  entry: ConversationV2State['outbox'][number],
): ConversationSendInput | null {
  if (
    committed === null ||
    committed.bindingEpoch !== bindingEpoch ||
    !isSameDurableBinding(committed.state.binding, binding)
  ) {
    return null;
  }
  const durable = committed.state.outbox.find(
    (candidate) => candidate.clientRequestId === entry.clientRequestId,
  );
  if (
    durable?.status !== 'posting' ||
    durable.attempts !== entry.attempts ||
    !samePersistedInput(
      { ...durable.input, deliveryRetry: undefined },
      { ...entry.input, deliveryRetry: undefined },
    )
  )
    return null;
  return durable.input;
}

class ConversationV2StoreImpl implements ConversationV2Store {
  private state: ConversationV2State;
  private draftText = '';
  private bindingEpoch: string;
  private bindingParentEpoch: string | null = null;
  private durableBindingEpoch: string | null = null;
  private draftRevision = 0;
  private draftUpdatedAtMs = 0;
  private outboxUpdatedAtMs = 0;
  private deliveryUpdatedAtMs = new Map<string, number>();
  private outboxOrderUpdatedAtMs = 0;
  private projectionUpdatedAtMs = 0;
  private outboxRevision = 0;
  private durableOutboxRevision = 0;
  private readonly retiredDeliveryIds = new Set<string>();
  /** The chat's web core transcript ids, as last observed (CAN-6509). */
  private observedMessageIds: ReadonlySet<string> = new Set();
  /** This tab's edit pauses; reapplied to every outbox it installs. */
  private readonly editHeldDeliveryIds = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly durabilityWaiters = new Set<() => void>();
  private readonly handoverWaiters = new Set<() => void>();
  private readonly snapshotRequests = new Map<number, Promise<void>>();
  private lastRecoveryGenerationStarted = 0;
  private persistenceRetryAttempts = 0;
  private snapshotRetryAttempts = 0;
  private attachmentRetryAttempts = 0;
  private postRunning = false;
  private webCoreSession: ConversationV2WebCoreSession | null = null;
  private webCoreStarted = false;
  /** A change the thread reported that no read has caught up with yet. */
  private webCoreReadPending = false;
  /** A read started in this synchronous span covers what it already knew. */
  private webCoreReadFresh = false;
  /** Agent work reported during a read, compared once it lands (CAN-6746). */
  private webCoreWorkAfterRead: CloudChatAgentWork | undefined;
  private webCoreReadTimer: ReturnType<typeof setTimeout> | null = null;
  private preflightClientRequestId: string | null = null;
  private inFlightClientRequestId: string | null = null;
  private pendingPersist: Promise<ConversationV2PersistenceResult> | null =
    null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistenceRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private attachmentRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private deliveryRetryTimer: {
    readonly clientRequestId: string;
    readonly nextAttemptAtMs: number;
    readonly handle: ReturnType<typeof setTimeout>;
  } | null = null;
  private attachmentCleanup: (() => void) | null = null;
  private readonly editHolds = new Set<QueuedEditHoldClient>();
  private editHoldListeners = false;
  private readonly checkEditHolds = (): void => {
    for (const hold of this.editHolds) hold.checkExpiry();
  };
  private readonly suspendEditHolds = (): void => {
    // A bfcache restore can retain the editor. Stop renewal now and preserve
    // its text with the same loss notice instead of treating it as protected.
    this.keepaliveRelease = true;
    try {
      for (const hold of this.editHolds) hold.lose();
    } finally {
      this.keepaliveRelease = false;
    }
  };
  /**
   * Set while the page hides: holds then release with a keepalive request,
   * which outlives the page. A teardown's release is an ordinary one, which
   * the web core connection's close lets land (CAN-6924).
   */
  private keepaliveRelease = false;
  private readonly releaseEditHolds = (): void => {
    for (const hold of this.editHolds) hold.dispose();
    this.editHolds.clear();
    if (this.editHoldListeners && typeof window !== 'undefined') {
      window.removeEventListener('focus', this.checkEditHolds);
      window.removeEventListener('pagehide', this.suspendEditHolds);
      document.removeEventListener('visibilitychange', this.checkEditHolds);
      this.editHoldListeners = false;
    }
  };
  private disposed = false;
  private revoked = false;
  private revocationPromise: Promise<void> | null = null;

  private readonly now: () => number;
  private readonly uuid: () => string;

  private mergeQuarantinedLegacyDeliveries(
    cached: readonly QuarantinedLegacyDelivery[],
  ): readonly QuarantinedLegacyDelivery[] {
    const merged = new Map(
      cached.map((entry) => [entry.clientRequestId, entry]),
    );
    for (const entry of this.state.quarantinedLegacyDeliveries) {
      merged.set(entry.clientRequestId, entry);
    }
    return [...merged.values()];
  }

  constructor(private readonly options: ConversationV2StoreOptions) {
    this.now = options.now ?? Date.now;
    this.uuid = options.uuid ?? ((): string => crypto.randomUUID());
    this.bindingEpoch = crypto.randomUUID();
    this.webCoreSession = options.webCore?.session ?? null;
    const initial = initialConversationV2State(options.binding, {
      recoveryBufferLimit: options.recoveryBufferLimit,
    });
    this.state =
      options.quarantinedLegacyDeliveries === undefined ||
      options.quarantinedLegacyDeliveries.length === 0
        ? initial
        : {
            ...initial,
            quarantinedLegacyDeliveries: [
              ...options.quarantinedLegacyDeliveries,
            ],
          };
  }

  private restoreOutboxMetadata(record: ConversationV2CacheRecord): void {
    const fallback = record.outboxUpdatedAtMs ?? record.updatedAtMs;
    this.deliveryUpdatedAtMs = new Map(
      record.state.outbox.map((entry) => [
        entry.clientRequestId,
        record.deliveryUpdatedAtMs !== undefined &&
        Object.hasOwn(record.deliveryUpdatedAtMs, entry.clientRequestId)
          ? (record.deliveryUpdatedAtMs[entry.clientRequestId] ?? fallback)
          : fallback,
      ]),
    );
    this.outboxOrderUpdatedAtMs = record.outboxOrderUpdatedAtMs ?? fallback;
  }

  private hydrateCachedOutbox(
    record: ConversationV2CacheRecord,
    cachedOutbox: ConversationV2State['outbox'],
    preserveLiveOutbox: boolean,
  ): ConversationV2State['outbox'] {
    if (!preserveLiveOutbox) {
      this.outboxUpdatedAtMs = record.outboxUpdatedAtMs ?? record.updatedAtMs;
      this.restoreOutboxMetadata(record);
      return cachedOutbox;
    }
    const liveOutbox = this.state.outbox;
    const liveDeliveryUpdatedAtMs = this.deliveryUpdatedAtMs;
    const liveOutboxUpdatedAtMs = this.outboxUpdatedAtMs;
    const liveOutboxOrderUpdatedAtMs = this.outboxOrderUpdatedAtMs;
    const liveIds = new Set(liveOutbox.map((entry) => entry.clientRequestId));
    const merged = [
      ...cachedOutbox.filter(
        (entry) =>
          !liveIds.has(entry.clientRequestId) &&
          !this.retiredDeliveryIds.has(entry.clientRequestId),
      ),
      ...liveOutbox,
    ];
    this.restoreOutboxMetadata(record);
    const cachedDeliveryUpdatedAtMs = this.deliveryUpdatedAtMs;
    const fallback = record.outboxUpdatedAtMs ?? record.updatedAtMs;
    this.deliveryUpdatedAtMs = new Map(
      merged.map((entry) => [
        entry.clientRequestId,
        liveDeliveryUpdatedAtMs.get(entry.clientRequestId) ??
          cachedDeliveryUpdatedAtMs.get(entry.clientRequestId) ??
          fallback,
      ]),
    );
    this.outboxUpdatedAtMs = Math.max(
      liveOutboxUpdatedAtMs,
      record.outboxUpdatedAtMs ?? record.updatedAtMs,
    );
    this.outboxOrderUpdatedAtMs = Math.max(
      liveOutboxOrderUpdatedAtMs,
      this.outboxOrderUpdatedAtMs,
    );
    if (!samePersistedOutbox(merged, liveOutbox)) this.outboxRevision += 1;
    return merged;
  }

  private recordOutboxChanges(
    previous: ConversationV2State['outbox'],
    next: ConversationV2State['outbox'],
    changedAtMs: number,
    updatesOrderAuthority = false,
  ): boolean {
    const previousById = new Map(
      previous.map((entry) => [entry.clientRequestId, entry]),
    );
    const nextIds = new Set(next.map((entry) => entry.clientRequestId));
    let changed = previous.length !== next.length;
    const orderChanged =
      previous.length !== next.length ||
      next.some(
        (entry, index) =>
          previous[index]?.clientRequestId !== entry.clientRequestId,
      );
    for (const entry of next) {
      if (previousById.get(entry.clientRequestId) !== entry) {
        this.deliveryUpdatedAtMs.set(entry.clientRequestId, changedAtMs);
        changed = true;
      }
    }
    for (const entry of previous) {
      if (!nextIds.has(entry.clientRequestId)) {
        this.deliveryUpdatedAtMs.delete(entry.clientRequestId);
      }
    }
    if (updatesOrderAuthority && orderChanged) {
      this.outboxOrderUpdatedAtMs = changedAtMs;
    }
    return changed;
  }

  async start(): Promise<void> {
    if (this.disposed || this.revoked) return;
    const binding = this.state.binding;
    // The first read leaves with the cache read rather than after it (CAN-6863);
    // its answer still installs only once the cache is applied, so a cache read
    // that lands late never replaces the network's state.
    let cacheApplied = (): void => undefined;
    const firstRead = this.requestSnapshot(
      binding,
      new Promise<void>((resolve) => {
        cacheApplied = resolve;
      }),
      this.options.firstSnapshot,
    );
    try {
      if (!(await this.applyCachedRecord(binding))) return;
    } finally {
      cacheApplied();
    }
    await firstRead;
  }

  /** Hydrates the store from its cache; false when start must stop. */
  private async applyCachedRecord(
    binding: ConversationBinding,
  ): Promise<boolean> {
    const draftRevisionAtStart = this.draftRevision;
    const outboxRevisionAtStart = this.outboxRevision;
    const cached = await this.options.persistence.get(
      this.options.accountKey,
      this.options.authGeneration,
      binding.chatId,
    );
    if (
      this.disposed ||
      this.revoked ||
      !isSameBinding(binding, this.state.binding)
    ) {
      return false;
    }
    if (cached === CONVERSATION_V2_PERSISTENCE_REVOKED) {
      this.transitionToRevoked();
      return false;
    }
    const matchesCachedBinding =
      cached !== null &&
      cached.state.binding.chatId === binding.chatId &&
      cached.state.binding.sessionId === binding.sessionId &&
      cached.state.binding.protocolVersion === binding.protocolVersion;
    const draftChangedWhileHydrating =
      this.draftRevision !== draftRevisionAtStart;
    const outboxChangedWhileHydrating =
      this.outboxRevision !== outboxRevisionAtStart;
    if (cached !== null && !matchesCachedBinding) {
      if (!draftChangedWhileHydrating) {
        this.draftText = cached.draftText;
        this.draftUpdatedAtMs = cached.draftUpdatedAtMs ?? cached.updatedAtMs;
      }
      if (cached.bindingEpoch !== undefined) {
        this.durableBindingEpoch = cached.bindingEpoch;
        this.bindingParentEpoch = cached.bindingEpoch;
      }
      for (const clientRequestId of cached.retiredDeliveryIds ?? []) {
        this.retiredDeliveryIds.add(clientRequestId);
      }
      const cachedHandover = {
        ...reduceConversationV2(cached.state, {
          type: 'binding.replace',
          binding,
        }),
        quarantinedLegacyDeliveries: this.mergeQuarantinedLegacyDeliveries(
          cached.state.quarantinedLegacyDeliveries,
        ),
        persistenceError: null,
      };
      const handover = {
        ...cachedHandover,
        outbox: this.hydrateCachedOutbox(
          cached,
          cachedHandover.outbox,
          outboxChangedWhileHydrating,
        ),
      };
      if (handover.outbox !== cached.state.outbox) {
        const outboxChangedAtMs = this.now();
        if (
          this.recordOutboxChanges(
            cached.state.outbox,
            handover.outbox,
            outboxChangedAtMs,
          )
        ) {
          this.outboxUpdatedAtMs = outboxChangedAtMs;
        }
      }
      if (handover.outbox.length > 0) this.outboxRevision += 1;
      this.replaceState(
        handover,
        true,
        cached.projectionUpdatedAtMs ?? cached.updatedAtMs,
      );
    }
    if (matchesCachedBinding) {
      if (!draftChangedWhileHydrating) {
        this.draftText = cached.draftText;
        this.draftUpdatedAtMs = cached.draftUpdatedAtMs ?? cached.updatedAtMs;
      }
      if (cached.bindingEpoch !== undefined) {
        this.bindingEpoch = cached.bindingEpoch;
        this.durableBindingEpoch = cached.bindingEpoch;
        this.bindingParentEpoch = cached.bindingParentEpoch ?? null;
      }
      const hydratedOutbox = this.hydrateCachedOutbox(
        cached,
        cached.state.outbox,
        outboxChangedWhileHydrating,
      );
      for (const clientRequestId of cached.retiredDeliveryIds ?? []) {
        this.retiredDeliveryIds.add(clientRequestId);
      }
      if (cached.state.outbox.length > 0) this.outboxRevision += 1;
      this.replaceState(
        {
          ...cached.state,
          binding,
          autoRoutingByTurnId: {},
          toolActivity: [],
          agentTaskLive: EMPTY_AGENT_TASK_FOLD,
          wakeParked: undefined,
          backgroundWork: undefined,
          turnAuthors: cached.state.turnAuthors ?? {},
          status: 'cached',
          queuedEditHoldSupported: false,
          queuedEditHoldUnsupportedVersion: undefined,
          attachment: 'detached',
          provisional: null,
          recovery: null,
          continuation: null,
          snapshotError: cached.state.snapshotError ?? null,
          persistenceError: null,
          outbox: hydratedOutbox,
          quarantinedLegacyDeliveries: this.mergeQuarantinedLegacyDeliveries(
            cached.state.quarantinedLegacyDeliveries,
          ),
        },
        false,
        cached.projectionUpdatedAtMs ?? cached.updatedAtMs,
      );
      // A send the transcript showed before its cached entry was read.
      this.observeTranscriptMessageIds(this.observedMessageIds);
    }
    this.webCoreStarted = true;
    if (this.options.webCore !== undefined) this.applyWebCoreAttachment();
    return true;
  }

  observeWebCoreSession(session: ConversationV2WebCoreSession | null): void {
    const previous = this.webCoreSession;
    this.webCoreSession = session;
    if (this.options.webCore === undefined) return;
    const changed =
      session !== null &&
      (session.runtimeStatus !== previous?.runtimeStatus ||
        (session.activeTurnId ?? null) !== (previous.activeTurnId ?? null));
    if (!this.webCoreStarted) {
      if (changed) this.noteWebCoreChangeDuringLoad();
      return;
    }
    this.applyWebCoreAttachment();
    if (changed) this.readWebCoreChange();
  }

  readWebCoreChange(work?: CloudChatAgentWork): void {
    if (this.options.webCore === undefined) return;
    if (!this.webCoreStarted) {
      // Compared with the first snapshot once it lands, as a read out is.
      if (work !== undefined) this.webCoreWorkAfterRead = work;
      else this.noteWebCoreChangeDuringLoad();
      return;
    }
    const reading = this.snapshotRequests.has(
      this.state.binding.bindingGeneration,
    );
    if (work !== undefined) {
      // A read out may answer from before it: compared once that lands.
      if (reading) {
        this.webCoreWorkAfterRead = work;
        return;
      }
      if (showsAgentWork(this.state, work)) return;
    }
    // A read that left in this span, as a reopen's session read does before
    // its re-read request, was asked after the change (CAN-6746).
    if (reading && this.webCoreReadFresh) return;
    this.webCoreReadPending = true;
    // A read already out was asked before the change: it reads again after.
    if (!reading) this.readWebCoreAgain();
  }

  /**
   * The first read left with the cache read, and its answer waits for the
   * cache (CAN-6863): a change reported meanwhile postdates the read, so it
   * reads again once that read settles. Before the read leaves, it covers it.
   */
  private noteWebCoreChangeDuringLoad(): void {
    if (this.snapshotRequests.has(this.state.binding.bindingGeneration))
      this.webCoreReadPending = true;
  }

  private readWebCoreAgain(): void {
    if (this.disposed || this.revoked || this.webCoreReadTimer !== null) return;
    this.webCoreReadPending = false;
    this.webCoreReadFresh = true;
    queueMicrotask(() => {
      this.webCoreReadFresh = false;
    });
    void this.requestSnapshot(this.state.binding);
  }

  async whenReadyForHandover(): Promise<void> {
    while (!this.disposed && !this.revoked && !this.readyForHandover()) {
      await new Promise<void>((resolve) => {
        this.handoverWaiters.add(resolve);
      });
    }
  }

  readyForHandover(): boolean {
    return (
      !this.postRunning &&
      this.state.continuation?.status !== 'in_flight' &&
      this.editHeldDeliveryIds.size === 0 &&
      this.editHolds.size === 0 &&
      this.preflightClientRequestId === null &&
      this.inFlightClientRequestId === null &&
      this.durableOutboxRevision === this.outboxRevision &&
      !this.state.outbox.some((entry) => entry.status === 'posting')
    );
  }

  /** The thread's events stream is open while it names the session. */
  private applyWebCoreAttachment(): void {
    this.commit({
      type:
        this.webCoreSession === null
          ? 'attachment.detached'
          : 'attachment.attached',
      binding: this.state.binding,
    });
  }

  send(input: NewConversationSendInput): string {
    const clientRequestId = input.requestId ?? this.uuid();
    this.commit({
      type: 'delivery.enqueue',
      clientRequestId,
      input: { ...input, clientRequestId },
      nowMs: this.now(),
    });
    return clientRequestId;
  }

  retry(clientRequestId: string): void {
    this.cancelDeliveryRetry(clientRequestId);
    this.commit({ type: 'delivery.retry', clientRequestId });
  }

  editDelivery(clientRequestId: string, content: unknown): void {
    this.cancelDeliveryRetry(clientRequestId);
    this.commit({ type: 'delivery.edit', clientRequestId, content });
  }

  retargetCreditHeldDeliveries(modelDefinitionId: string): void {
    this.commit({ type: 'delivery.retargetCreditHeld', modelDefinitionId });
  }

  setDeliveryEditLock(clientRequestId: string, locked: boolean): void {
    if (this.disposed || this.revoked) return;
    if (locked) {
      const entry = this.state.outbox.find(
        (candidate) => candidate.clientRequestId === clientRequestId,
      );
      if (entry === undefined || !isEditableDelivery(entry)) return;
      this.editHeldDeliveryIds.add(clientRequestId);
      this.cancelDeliveryRetry(clientRequestId);
    } else if (!this.editHeldDeliveryIds.delete(clientRequestId)) {
      return;
    }
    // A pause is transient tab state: it neither persists nor counts as an
    // outbox edit for sibling reconciliation.
    const next = reduceConversationV2(this.state, {
      type: 'delivery.setEditHold',
      clientRequestId,
      held: locked,
    });
    if (next !== this.state) {
      this.state = next;
      this.emit();
    }
    if (!locked) this.drive();
  }

  cancelDelivery(clientRequestId: string): void {
    this.cancelDeliveryRetry(clientRequestId);
    const preflightIsStillPosting = this.state.outbox.some(
      (entry) =>
        entry.clientRequestId === clientRequestId && entry.status === 'posting',
    );
    this.commit({
      type:
        this.preflightClientRequestId === clientRequestId &&
        preflightIsStillPosting
          ? 'delivery.cancelPreflight'
          : 'delivery.cancel',
      clientRequestId,
    });
  }

  reorderDelivery(
    clientRequestId: string,
    beforeClientRequestId: string | null,
  ): void {
    this.commit({
      type: 'delivery.reorder',
      clientRequestId,
      beforeClientRequestId,
    });
  }

  createEditHold(turnId: string, onLost: () => void): QueuedEditHoldClient {
    if (
      this.disposed ||
      this.revoked ||
      this.state.status !== 'ready' ||
      !this.state.queuedEditHoldSupported
    ) {
      throw new ConversationTransportError(
        'Queued edit holds are unsupported',
        { stale: this.disposed || this.revoked },
      );
    }
    const binding = this.state.binding;
    const request = async (
      input:
        | { operation: 'acquire'; clientKey: string }
        | { operation: 'renew'; holdId: string },
    ) => {
      try {
        const routed = this.options.queueRoute?.editHold({
          binding,
          turnId,
          stateVersion: this.state.stateVersion,
          input,
        });
        if (routed) return await routed;
        const result = await this.options.transport.editHold(
          binding.chatId,
          binding,
          turnId,
          input,
        );
        if (!('holdId' in result.value))
          throw new Error('Unreadable queued edit hold');
        return result.value;
      } catch (error) {
        if (
          error instanceof ConversationTransportError &&
          error.coreError?.code === 'QUEUED_EDIT_HOLDS_UNSUPPORTED' &&
          error.coreError.metadata.sessionId === binding.sessionId &&
          error.coreError.metadata.turnId === turnId &&
          isSameBinding(binding, this.state.binding) &&
          !this.disposed &&
          !this.revoked
        ) {
          this.commit({
            type: 'editHold.unsupported',
            binding,
            stateVersion: error.coreError.metadata.stateVersion,
          });
          void this.requestSnapshot(binding);
        }
        throw error;
      }
    };
    const clientKey = crypto.randomUUID();
    const client = createQueuedEditHoldClient({
      acquire: () => request({ operation: 'acquire', clientKey }),
      renew: (holdId) => request({ operation: 'renew', holdId }),
      release: (holdId) =>
        (this.revoked || this.options.isAccountAuthorized?.() === false
          ? null
          : this.options.queueRoute?.releaseHold({
              binding,
              turnId,
              holdId,
              keepalive: this.keepaliveRelease,
            })) ??
        this.options.transport.releaseCapturedEditHold(
          binding,
          turnId,
          holdId,
          () => !this.revoked && this.options.isAccountAuthorized?.() !== false,
        ),
      onLost: () => {
        if (
          !this.disposed &&
          !this.revoked &&
          isSameBinding(binding, this.state.binding)
        )
          onLost();
      },
    });
    const owned: QueuedEditHoldClient = {
      ...client,
      saved: () => {
        client.saved();
        this.editHolds.delete(owned);
        this.releaseHandoverWaiters();
      },
      release: () => {
        this.editHolds.delete(owned);
        this.releaseHandoverWaiters();
        return client.release();
      },
      dispose: () => {
        this.editHolds.delete(owned);
        this.releaseHandoverWaiters();
        client.dispose();
      },
    };
    this.editHolds.add(owned);
    if (!this.editHoldListeners && typeof window !== 'undefined') {
      this.editHoldListeners = true;
      window.addEventListener('focus', this.checkEditHolds);
      window.addEventListener('pagehide', this.suspendEditHolds);
      document.addEventListener('visibilitychange', this.checkEditHolds);
    }
    return owned;
  }

  async command(
    turnId: string,
    operation: 'edit' | 'cancel' | 'promote',
    input: ConversationCommandInput,
  ): Promise<void> {
    if (this.disposed || this.revoked)
      throw new ConversationTransportError('Conversation binding was closed', {
        stale: true,
      });
    const binding = this.state.binding;
    // The host gives up at this bound while the command may still land: the
    // queue is read again, once, so its row shows what happened. Nothing is
    // sent again (CAN-7196).
    const deadline = setTimeout(
      () => {
        if (
          !this.disposed &&
          !this.revoked &&
          isSameBinding(binding, this.state.binding)
        )
          void this.requestSnapshot(binding);
      },
      this.options.commandDeadlineMs?.(operation) ??
        conversationRequestBound(operation).timeoutMs,
    );
    try {
      await (this.options.queueRoute?.command({
        binding,
        turnId,
        operation,
        input,
      }) ??
        this.options.transport.command(
          binding.chatId,
          binding,
          turnId,
          operation,
          input,
        ));
      clearTimeout(deadline);
    } catch (error) {
      clearTimeout(deadline);
      // The route found the queue moved: read it again, as for REST's 409.
      if (
        error instanceof ConversationCommandRecoveredError &&
        isSameBinding(binding, this.state.binding)
      ) {
        this.commit({ type: 'recovery.required', binding });
        await this.requestSnapshot(binding);
        throw error;
      }
      if (
        error instanceof ConversationTransportError &&
        (error.coreError?.code === 'CONVERSATION_VERSION_CONFLICT' ||
          error.coreError?.code === 'TURN_NOT_QUEUED') &&
        isSameBinding(binding, this.state.binding)
      ) {
        const coreError = error.coreError;
        this.commit({ type: 'recovery.required', binding });
        await this.requestSnapshot(binding);
        throw new ConversationCommandRecoveredError(
          coreError.code,
          coreError.metadata.stateVersion,
        );
      }
      // It may have applied: the queue is read again, and the person is told
      // once its row shows what happened, so they never save again blind.
      // When that read fails, the answer says the queue is still being
      // checked and waits on the read, which the store tries again on its
      // backoff. It is never sent again on its own (CAN-7196).
      if (
        error instanceof ConversationTransportError &&
        error.uncertain &&
        isSameBinding(binding, this.state.binding)
      ) {
        const reader = this.queueReadAfter(binding);
        if (!(await reader.first))
          throw awaitingQueueRead(error, reader.queueRead);
      }
      throw error;
    }
  }

  async loadOlder(): Promise<void> {
    const binding = this.state.binding;
    const cursor = this.state.historyCursor;
    if (
      this.disposed ||
      this.revoked ||
      cursor === null ||
      !this.state.hasMoreHistory
    ) {
      return;
    }
    const result = await (this.options.readOlder === undefined
      ? this.options.transport.snapshot(binding.chatId, binding, cursor)
      : this.options.readOlder(binding, cursor));
    if (
      this.disposed ||
      this.revoked ||
      !isSameBinding(binding, this.state.binding) ||
      this.state.historyCursor !== cursor ||
      isSnapshot(result.value)
    ) {
      return;
    }
    this.commit({
      type: 'history.install',
      binding: result.binding,
      page: result.value,
    });
  }

  async replaceBinding(
    binding: ConversationBinding,
    quarantinedLegacyDeliveries: readonly QuarantinedLegacyDelivery[] = [],
  ): Promise<void> {
    if (
      this.disposed ||
      this.revoked ||
      isSameBinding(binding, this.state.binding)
    )
      return;
    this.releaseEditHolds();
    this.detach();
    this.cancelPersistenceRetry();
    this.cancelSnapshotRetry();
    this.cancelAttachmentRetry();
    this.cancelDeliveryRetry();
    this.preflightClientRequestId = null;
    this.inFlightClientRequestId = null;
    this.lastRecoveryGenerationStarted = 0;
    this.snapshotRetryAttempts = 0;
    this.attachmentRetryAttempts = 0;
    this.bindingParentEpoch = this.durableBindingEpoch;
    this.bindingEpoch = crypto.randomUUID();
    const next = reduceConversationV2(this.state, {
      type: 'binding.replace',
      binding,
      quarantinedLegacyDeliveries,
    });
    // The new epoch must re-confirm durability, but only a real entry change
    // counts as an outbox edit for sibling reconciliation.
    let outboxChanged = false;
    if (next.outbox !== this.state.outbox) {
      const outboxChangedAtMs = this.now();
      outboxChanged = this.recordOutboxChanges(
        this.state.outbox,
        next.outbox,
        outboxChangedAtMs,
      );
      if (outboxChanged) this.outboxUpdatedAtMs = outboxChangedAtMs;
    }
    if (outboxChanged || next.outbox.length > 0) {
      this.outboxRevision += 1;
    }
    this.replaceState(next, true);
    await this.requestSnapshot(binding);
  }

  setDraft(text: string): void {
    if (this.disposed || this.revoked) return;
    this.draftText = text;
    this.draftRevision += 1;
    this.draftUpdatedAtMs = this.now();
    this.emit();
    this.schedulePersist(true);
  }

  getDraft(): string {
    return this.draftText;
  }

  applyAgentTasks(tasks: readonly CloudAgentTask[]): void {
    if (tasks.length === 0) return;
    this.commit({
      type: 'tasks.reconciled',
      binding: this.state.binding,
      tasks,
    });
  }

  observeTranscriptMessageIds(messageIds: ReadonlySet<string>): void {
    // Kept for a send still posting: its acceptance checks them (CAN-6509).
    this.observedMessageIds = messageIds;
    if (
      this.state.outbox.some(
        (entry) =>
          entry.status === 'accepted' &&
          entry.acceptedMessageId !== undefined &&
          messageIds.has(entry.acceptedMessageId),
      )
    )
      this.commit({ type: 'delivery.observed', messageIds });
  }

  readonly getSnapshot = (): ConversationV2State => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  async revokeAccount(): Promise<void> {
    if (this.revocationPromise !== null) return this.revocationPromise;
    this.transitionToRevoked();
    const request = this.options.persistence.revokeAccount(
      this.options.accountKey,
      this.options.authGeneration,
    );
    this.revocationPromise = request;
    try {
      await request;
    } catch (error) {
      if (this.revocationPromise === request) this.revocationPromise = null;
      throw error;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.flushPersist();
    this.disposed = true;
    this.releaseEditHolds();
    this.cancelPersistenceRetry();
    this.cancelSnapshotRetry();
    this.cancelAttachmentRetry();
    this.cancelDeliveryRetry();
    this.detach();
    this.preflightClientRequestId = null;
    this.inFlightClientRequestId = null;
    this.releaseDurabilityWaiters();
    this.listeners.clear();
  }

  private transitionToRevoked(): void {
    if (this.revoked) return;
    this.revoked = true;
    this.releaseEditHolds();
    this.cancelPersist();
    this.cancelPersistenceRetry();
    this.cancelSnapshotRetry();
    this.cancelAttachmentRetry();
    this.cancelDeliveryRetry();
    this.preflightClientRequestId = null;
    this.inFlightClientRequestId = null;
    this.releaseDurabilityWaiters();
    this.detach();
    this.options.transport.invalidate();
    this.state = {
      ...this.state,
      status: 'revoked',
      attachment: 'detached',
      persistenceError: null,
    };
    this.emit();
  }

  private commit(event: ConversationV2Event): void {
    if (this.disposed || this.revoked) return;
    const recovering = this.state.recovery !== null;
    const next = reduceConversationV2(this.state, event);
    if (next === this.state) return;
    if (next.outbox !== this.state.outbox) {
      const outboxChangedAtMs = this.now();
      if (
        this.recordOutboxChanges(
          this.state.outbox,
          next.outbox,
          outboxChangedAtMs,
          event.type === 'delivery.reorder',
        )
      ) {
        this.outboxUpdatedAtMs = outboxChangedAtMs;
        this.outboxRevision += 1;
      }
    }
    const retained = new Set(next.outbox.map((entry) => entry.clientRequestId));
    for (const entry of this.state.outbox) {
      if (!retained.has(entry.clientRequestId)) {
        this.rememberRetiredDelivery(entry.clientRequestId);
      }
    }
    if (recovering && next.recovery === null) {
      this.lastRecoveryGenerationStarted = 0;
      this.cancelSnapshotRetry();
    }
    this.replaceState(next, persistsImmediately(event));
    this.drive();
  }

  private replaceState(
    next: ConversationV2State,
    persistImmediately = false,
    hydratedProjectionUpdatedAtMs?: number,
  ): void {
    if (hydratedProjectionUpdatedAtMs !== undefined) {
      this.projectionUpdatedAtMs = hydratedProjectionUpdatedAtMs;
    } else if (projectionChanged(this.state, next)) {
      this.projectionUpdatedAtMs = this.now();
    }
    const outbox = this.withEditHolds(next.outbox);
    this.state = outbox === next.outbox ? next : { ...next, outbox };
    this.emit();
    this.schedulePersist(persistImmediately);
  }

  /**
   * Applies exactly this tab's active pauses to an installed outbox. A pause
   * whose entry left or stopped being editable is dropped, never revived.
   */
  private withEditHolds(
    outbox: ConversationV2State['outbox'],
  ): ConversationV2State['outbox'] {
    if (
      this.editHeldDeliveryIds.size === 0 &&
      !outbox.some((entry) => entry.editHeld === true)
    ) {
      return outbox;
    }
    const live = new Set<string>();
    let changed = false;
    const held = outbox.map((entry) => {
      const paused =
        this.editHeldDeliveryIds.has(entry.clientRequestId) &&
        isEditableDelivery(entry);
      if (paused) live.add(entry.clientRequestId);
      if (paused === (entry.editHeld === true)) return entry;
      changed = true;
      return paused
        ? { ...entry, editHeld: true as const }
        : withoutEditHold(entry);
    });
    for (const clientRequestId of this.editHeldDeliveryIds) {
      if (!live.has(clientRequestId)) {
        this.editHeldDeliveryIds.delete(clientRequestId);
      }
    }
    return changed ? held : outbox;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
    this.releaseHandoverWaiters();
  }

  private rememberRetiredDelivery(clientRequestId: string): void {
    this.retiredDeliveryIds.add(clientRequestId);
  }

  private drive(): void {
    if (this.disposed || this.revoked) return;
    const nowMs = this.now();
    const head = this.state.outbox.find((entry) => entry.status !== 'accepted');
    if (
      head?.status === 'queued' &&
      !isEditHeldDelivery(head) &&
      head.nextAttemptAtMs !== undefined &&
      head.nextAttemptAtMs > nowMs
    ) {
      this.scheduleDeliveryRetry(
        this.state.binding,
        head.clientRequestId,
        head.nextAttemptAtMs,
      );
    }
    for (const effect of deriveConversationV2Effects(this.state, nowMs)) {
      // The web core thread's events stand in for the REST stream.
      if (
        (this.options.webCore !== undefined ||
          this.options.holdAttach === true) &&
        effect.type === 'attach'
      )
        continue;
      if (effect.type === 'snapshot') {
        void this.requestSnapshot(this.state.binding);
      } else if (
        effect.type === 'recover' &&
        effect.generation > this.lastRecoveryGenerationStarted
      ) {
        this.lastRecoveryGenerationStarted = effect.generation;
        void this.requestSnapshot(this.state.binding);
      } else if (effect.type === 'post') {
        if (this.durableOutboxRevision === this.outboxRevision) {
          void this.post(effect.clientRequestId);
        }
      } else if (effect.type === 'continue') {
        if (this.durableOutboxRevision !== this.outboxRevision) continue;
        const binding = this.state.binding;
        const previousState = this.state;
        this.commit({
          type: 'continuation.start',
          binding,
          sourceSessionId: effect.sourceSessionId,
        });
        if (this.state === previousState) continue;
        void this.continueSession(binding, effect.sourceSessionId);
      } else if (effect.type === 'attach') {
        if (this.attachmentRetryTimer === null) {
          this.attach(effect.streamResume);
        }
      }
    }
  }

  private async continueSession(
    binding: ConversationBinding,
    sourceSessionId: string,
  ): Promise<void> {
    try {
      if (this.options.continueSession === undefined) {
        throw new Error('Conversation continuation is unavailable');
      }
      await this.options.continueSession(sourceSessionId, () =>
        this.waitForDurableOutbox(binding),
      );
    } catch (error) {
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding)
      ) {
        return;
      }
      this.commit({
        type: 'continuation.failed',
        binding,
        message:
          error instanceof Error
            ? error.message
            : 'Conversation continuation failed',
        // A rebuild refused it as it refuses the send: wait, then continue
        // and resend under the same key (REG-3119).
        ...(error instanceof CloudRequestError &&
        error.code === 'cloud-worktree-recovery-in-progress'
          ? { retryAtMs: this.now() + (error.retryAfterSeconds ?? 1) * 1_000 }
          : {}),
      });
    }
  }

  /**
   * Resolves once the outbox is durable, or as soon as `giveUp` says so;
   * throws once the binding moves on or the store closes.
   */
  private async waitForDurableOutbox(
    binding: ConversationBinding,
    giveUp: () => boolean = () => false,
  ): Promise<void> {
    while (this.durableOutboxRevision !== this.outboxRevision) {
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding)
      ) {
        throw new Error('Conversation binding changed before outbox persisted');
      }
      if (giveUp()) return;
      await new Promise<void>((resolve) => {
        this.durabilityWaiters.add(resolve);
      });
    }
  }

  private releaseDurabilityWaiters(): void {
    for (const resolve of this.durabilityWaiters) resolve();
    this.durabilityWaiters.clear();
    this.releaseHandoverWaiters();
  }

  private releaseHandoverWaiters(): void {
    for (const resolve of this.handoverWaiters) resolve();
    this.handoverWaiters.clear();
  }

  /**
   * Reads the conversation again until a read of this binding is installed:
   * `first` is whether the first read was, and `queueRead` settles once one
   * is. Failed reads are tried again on the store's backoff (250 ms doubling,
   * capped at 8 s); the reads stop when the store closes or moves to another
   * binding (CAN-7196).
   */
  private queueReadAfter(binding: ConversationBinding): {
    readonly first: Promise<boolean>;
    readonly queueRead: QueueRead;
  } {
    const closed = (): boolean =>
      this.disposed ||
      this.revoked ||
      !isSameBinding(binding, this.state.binding);
    let done = false;
    let markShown: () => void = () => undefined;
    const shown = new Promise<void>((resolve) => {
      markShown = resolve;
    });
    const readOnceNow = async (): Promise<boolean> => {
      for (;;) {
        if (closed()) return true;
        // A read already out may have been asked before this answer: let it
        // finish, then read once more.
        const out = this.snapshotRequests.get(binding.bindingGeneration);
        if (out !== undefined) {
          await out;
          continue;
        }
        const read =
          this.options.readSnapshot === undefined
            ? this.options.transport.snapshot(binding.chatId, binding)
            : this.options.readSnapshot(binding);
        await this.requestSnapshot(binding, undefined, read);
        return read.then(
          (result) => isSnapshot(result.value),
          () => false,
        );
      }
    };
    let running: Promise<boolean> | null = null;
    const readOnce = (): Promise<boolean> => {
      if (done) return Promise.resolve(true);
      running ??= readOnceNow().then((installed) => {
        running = null;
        if (installed) {
          done = true;
          markShown();
        }
        return installed;
      });
      return running;
    };
    const first = readOnce();
    void (async () => {
      if (await first) return;
      for (let failed = 1; !done; failed += 1) {
        await new Promise<void>((resolve) =>
          setTimeout(
            resolve,
            Math.min(
              SNAPSHOT_RETRY_BASE_MS * 2 ** Math.min(failed - 1, 30),
              SNAPSHOT_RETRY_MAX_MS,
            ),
          ),
        );
        await readOnce();
      }
    })();
    return { first, queueRead: { shown } };
  }

  private requestSnapshot(
    binding: ConversationBinding,
    installAfter?: Promise<void>,
    prefetched?: ReturnType<ConversationV2Transport['snapshot']>,
  ): Promise<void> {
    const key = binding.bindingGeneration;
    const existing = this.snapshotRequests.get(key);
    if (existing !== undefined) return existing;
    const asked: SnapshotRequestState = {
      stateVersion: this.state.stateVersion,
      lastStreamToken: this.state.lastStreamToken,
    };
    const request = this.fetchSnapshot(
      binding,
      asked,
      installAfter,
      prefetched,
    );
    const tracked = request.finally(() => {
      if (this.snapshotRequests.get(key) === tracked) {
        this.snapshotRequests.delete(key);
        const work = this.webCoreWorkAfterRead;
        this.webCoreWorkAfterRead = undefined;
        if (work !== undefined && !showsAgentWork(this.state, work))
          this.webCoreReadPending = true;
        // A change during the read, or a failed one, reads again on backoff.
        if (this.webCoreReadPending && this.webCoreReadTimer === null)
          this.webCoreReadTimer = setTimeout(
            () => {
              this.webCoreReadTimer = null;
              this.readWebCoreAgain();
            },
            Math.min(
              SNAPSHOT_RETRY_BASE_MS *
                2 ** Math.min(Math.max(this.snapshotRetryAttempts - 1, 0), 30),
              SNAPSHOT_RETRY_MAX_MS,
            ),
          );
        if (
          !this.disposed &&
          !this.revoked &&
          isSameBinding(binding, this.state.binding) &&
          this.state.recovery !== null &&
          advancedStateVersion(asked.stateVersion, this.state.stateVersion)
        ) {
          this.lastRecoveryGenerationStarted = 0;
          this.drive();
        } else if (
          !this.disposed &&
          !this.revoked &&
          isSameBinding(binding, this.state.binding) &&
          this.state.recovery !== null
        ) {
          this.scheduleSnapshotRetry(binding);
        } else if (
          !this.disposed &&
          !this.revoked &&
          isSameBinding(binding, this.state.binding) &&
          (this.state.status === 'empty' || this.state.status === 'cached')
        ) {
          this.scheduleSnapshotRetry(binding);
        }
      }
    });
    this.snapshotRequests.set(key, tracked);
    return tracked;
  }

  private async fetchSnapshot(
    binding: ConversationBinding,
    asked: SnapshotRequestState,
    installAfter?: Promise<void>,
    prefetched?: ReturnType<ConversationV2Transport['snapshot']>,
  ): Promise<void> {
    try {
      const answer =
        prefetched ??
        (this.options.readSnapshot === undefined
          ? this.options.transport.snapshot(binding.chatId, binding)
          : this.options.readSnapshot(binding));
      if (installAfter !== undefined) {
        // Handled below, after the cache, like an answer.
        answer.catch(() => undefined);
        await installAfter;
        // No stream runs before the cache is applied, so the read stands
        // where a read asked after the cache would have.
        asked.stateVersion = this.state.stateVersion;
        asked.lastStreamToken = this.state.lastStreamToken;
      }
      const result = await answer;
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding) ||
        !isSnapshot(result.value)
      ) {
        return;
      }
      const stateBeforeSnapshot = this.state;
      this.commit({
        type: 'snapshot.install',
        binding: result.binding,
        snapshot: result.value,
        lastStreamTokenAtRequest: asked.lastStreamToken,
      });
      if (
        this.state !== stateBeforeSnapshot &&
        this.state.recovery === null &&
        this.state.status !== 'cached' &&
        this.state.status !== 'empty'
      ) {
        this.snapshotRetryAttempts = 0;
      } else {
        this.snapshotRetryAttempts += 1;
      }
    } catch (error) {
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding)
      ) {
        return;
      }
      if (
        this.options.notFoundMeansRevoked === true &&
        error instanceof ConversationTransportError &&
        error.status === 404
      ) {
        this.transitionToRevoked();
        return;
      }
      const retryable =
        !(error instanceof ConversationTransportError) || error.retryable;
      // The reducer drops a ready store's failure: keep a retryable change pending.
      if (
        retryable &&
        this.options.webCore !== undefined &&
        this.state.status === 'ready'
      )
        this.webCoreReadPending = true;
      this.snapshotRetryAttempts = retryable
        ? this.snapshotRetryAttempts + 1
        : 0;
      this.commit({
        type: 'snapshot.failed',
        binding,
        message:
          error instanceof Error
            ? error.message
            : 'Conversation snapshot failed',
        retryable,
      });
    }
  }

  private attach(streamResume: string): void {
    if (
      this.attachmentCleanup !== null ||
      this.state.attachment !== 'detached' ||
      this.disposed ||
      this.revoked
    ) {
      return;
    }
    const binding = this.state.binding;
    this.commit({ type: 'attachment.attaching', binding });
    try {
      this.attachmentCleanup = this.options.transport.attach(
        binding.chatId,
        binding,
        streamResume,
        {
          onFrame: (frame) => {
            if (
              !this.disposed &&
              !this.revoked &&
              isSameBinding(binding, this.state.binding)
            ) {
              this.attachmentRetryAttempts = 0;
              this.commit({ type: 'stream.frame', frame });
              try {
                this.options.onStreamFrame?.(frame);
              } catch {
                // Host observers cannot disrupt canonical conversation state.
              }
            }
          },
          onRecoveryRequired: (result) => {
            if (
              !this.disposed &&
              !this.revoked &&
              isSameBinding(binding, this.state.binding)
            ) {
              this.attachmentRetryAttempts = 0;
              this.commit({
                type: 'recovery.required',
                binding: result.binding,
              });
            }
          },
          onOpenChange: (open) => {
            if (
              this.disposed ||
              this.revoked ||
              !isSameBinding(binding, this.state.binding)
            )
              return;
            try {
              this.options.onStreamFrame?.({
                binding,
                event: open
                  ? CONVERSATION_STREAM_OPEN
                  : CONVERSATION_STREAM_CONNECTING,
                payload: null,
              });
            } catch {
              // Host observers cannot disrupt canonical conversation state.
            }
          },
          onError: () => {
            if (
              this.disposed ||
              this.revoked ||
              !isSameBinding(binding, this.state.binding)
            ) {
              return;
            }
            this.detach();
            this.emit();
            this.scheduleAttachmentRecovery(binding);
          },
        },
      );
      this.commit({ type: 'attachment.attached', binding });
    } catch {
      this.detach();
      this.emit();
      this.scheduleAttachmentRecovery(binding);
    }
  }

  private detach(): void {
    this.attachmentCleanup?.();
    this.attachmentCleanup = null;
    if (this.state.attachment !== 'detached') {
      this.state = { ...this.state, attachment: 'detached' };
    }
  }

  private scheduleAttachmentRecovery(binding: ConversationBinding): void {
    if (this.attachmentRetryTimer !== null) return;
    const delayMs = Math.min(
      ATTACH_RETRY_BASE_MS * 2 ** Math.min(this.attachmentRetryAttempts, 30),
      ATTACH_RETRY_MAX_MS,
    );
    this.attachmentRetryAttempts += 1;
    this.attachmentRetryTimer = setTimeout(() => {
      this.attachmentRetryTimer = null;
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding) ||
        this.state.attachment !== 'detached'
      ) {
        return;
      }
      this.commit({ type: 'recovery.required', binding });
    }, delayMs);
  }

  private cancelAttachmentRetry(): void {
    if (this.attachmentRetryTimer === null) return;
    clearTimeout(this.attachmentRetryTimer);
    this.attachmentRetryTimer = null;
  }

  private scheduleSnapshotRetry(binding: ConversationBinding): void {
    if (
      this.snapshotRetryTimer !== null ||
      this.state.snapshotError?.retryable === false
    )
      return;
    const delayMs = Math.min(
      SNAPSHOT_RETRY_BASE_MS *
        2 ** Math.min(Math.max(this.snapshotRetryAttempts - 1, 0), 30),
      SNAPSHOT_RETRY_MAX_MS,
    );
    this.snapshotRetryTimer = setTimeout(() => {
      this.snapshotRetryTimer = null;
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding) ||
        (this.state.recovery === null &&
          this.state.status !== 'empty' &&
          this.state.status !== 'cached')
      ) {
        return;
      }
      this.lastRecoveryGenerationStarted = 0;
      if (this.state.snapshotError?.retryable === true) {
        this.commit({ type: 'snapshot.retry', binding });
      } else {
        this.drive();
      }
    }, delayMs);
  }

  private cancelSnapshotRetry(): void {
    if (this.webCoreReadTimer !== null) clearTimeout(this.webCoreReadTimer);
    this.webCoreReadTimer = null;
    if (this.snapshotRetryTimer === null) return;
    clearTimeout(this.snapshotRetryTimer);
    this.snapshotRetryTimer = null;
  }

  private async post(clientRequestId: string): Promise<void> {
    if (this.postRunning || this.disposed || this.revoked) return;
    const entry = this.state.outbox.find(
      (candidate) => candidate.clientRequestId === clientRequestId,
    );
    if (
      entry === undefined ||
      entry.status !== 'queued' ||
      isEditHeldDelivery(entry)
    ) {
      return;
    }
    this.postRunning = true;
    this.preflightClientRequestId = clientRequestId;
    const binding = this.state.binding;
    this.commit({ type: 'delivery.start', clientRequestId });
    const postingWrite = this.pendingPersist;
    let acceptedReceipt: ConversationSendReceipt | undefined;
    let rebound = false;
    try {
      const committed = postingWrite === null ? null : await postingWrite;
      const postingEntry = this.state.outbox.find(
        (candidate) => candidate.clientRequestId === clientRequestId,
      );
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding) ||
        postingEntry?.status !== 'posting'
      ) {
        return;
      }
      if (committed === CONVERSATION_V2_PERSISTENCE_REVOKED) {
        this.transitionToRevoked();
        return;
      }
      const durableInput = confirmedDurableDeliveryInput(
        committed,
        this.bindingEpoch,
        binding,
        postingEntry,
      );
      if (durableInput === null) {
        this.preflightClientRequestId = null;
        this.commit({
          type: 'delivery.preflightAbandoned',
          clientRequestId,
          message: 'Delivery was not sent because persistence was unavailable',
        });
        return;
      }
      this.preflightClientRequestId = null;
      this.inFlightClientRequestId = clientRequestId;
      const input =
        entry.attempts > 0 ||
        postingEntry.input.deliveryRetry === true ||
        durableInput.deliveryRetry === true
          ? { ...durableInput, deliveryRetry: true }
          : durableInput;
      const result =
        (await this.options.queueRoute?.send({
          binding,
          input,
        })) ??
        (await this.options.transport.send(binding.chatId, binding, input));
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding)
      ) {
        return;
      }
      if (result.rebound === true) {
        this.commit({
          type: 'delivery.rebound',
          binding: result.binding,
          clientRequestId,
        });
        rebound = true;
      } else {
        this.commit({
          type: 'delivery.accepted',
          binding: result.binding,
          clientRequestId,
          receipt: result.value,
          observedMessageIds: this.observedMessageIds,
        });
      }
      acceptedReceipt = result.value;
    } catch (error) {
      if (!isSameBinding(binding, this.state.binding)) return;
      if (
        error instanceof ConversationTransportError &&
        error.status === 409 &&
        error.code === 'terminal_chat_state_changed'
      ) {
        this.commit({
          type: 'delivery.rejectedTerminal',
          binding,
          clientRequestId,
        });
        return;
      }
      this.commit({
        type: 'delivery.failed',
        binding,
        clientRequestId,
        uncertain:
          error instanceof ConversationTransportError && error.uncertain,
        message: error instanceof Error ? error.message : 'Delivery failed',
        ...(error instanceof ConversationTransportError &&
        error.code !== undefined
          ? { code: error.code }
          : {}),
        ...(error instanceof ConversationTransportError && error.status !== 0
          ? { status: error.status }
          : {}),
        // Refused before any Core post, so the same request is resent; a
        // rebuild's resend lands on the chat's new session (REG-3119).
        retryable:
          error instanceof ConversationTransportError &&
          error.retryable &&
          (error.code === 'model_routing_in_progress' ||
            error.code === 'cloud-worktree-recovery-in-progress'),
        ...(error instanceof ConversationTransportError &&
        error.retryAfterMs !== undefined
          ? { retryAfterMs: error.retryAfterMs }
          : {}),
        nowMs: this.now(),
      });
    } finally {
      if (this.preflightClientRequestId === clientRequestId) {
        this.preflightClientRequestId = null;
      }
      if (this.inFlightClientRequestId === clientRequestId) {
        this.inFlightClientRequestId = null;
      }
      this.postRunning = false;
      this.drive();
      this.releaseHandoverWaiters();
    }
    if (
      acceptedReceipt !== undefined &&
      !this.disposed &&
      !this.revoked &&
      isSameBinding(binding, this.state.binding)
    ) {
      this.options.onTurnAccepted?.(acceptedReceipt);
    }
    if (rebound) await this.followSessionRebound(binding);
  }

  private async followSessionRebound(
    binding: ConversationBinding,
  ): Promise<void> {
    // The uncertain entry is waited for so the replacement store reads it
    // back, but only so long: once persistence reports a failure, or the
    // bound passes, the chat is followed without it.
    let expired = false;
    const bound = setTimeout(() => {
      expired = true;
      this.releaseDurabilityWaiters();
    }, REBOUND_DURABILITY_WAIT_MS);
    try {
      await this.waitForDurableOutbox(
        binding,
        () => expired || this.state.persistenceError !== null,
      );
    } catch {
      // The binding moved on (or the store closed) before the uncertain
      // entry persisted; whoever replaced it already follows the chat.
      return;
    } finally {
      clearTimeout(bound);
    }
    if (
      this.disposed ||
      this.revoked ||
      !isSameBinding(binding, this.state.binding)
    ) {
      return;
    }
    this.options.onSessionRebound?.();
  }

  private scheduleDeliveryRetry(
    binding: ConversationBinding,
    clientRequestId: string,
    nextAttemptAtMs: number,
  ): void {
    if (
      this.deliveryRetryTimer?.clientRequestId === clientRequestId &&
      this.deliveryRetryTimer.nextAttemptAtMs === nextAttemptAtMs
    )
      return;
    this.cancelDeliveryRetry();
    const delayMs = Math.max(0, nextAttemptAtMs - this.now());
    const handle = setTimeout(() => {
      if (this.deliveryRetryTimer?.handle !== handle) return;
      this.deliveryRetryTimer = null;
      if (
        this.disposed ||
        this.revoked ||
        !isSameBinding(binding, this.state.binding) ||
        !this.state.outbox.some(
          (entry) =>
            entry.clientRequestId === clientRequestId &&
            entry.status === 'queued' &&
            (entry.nextAttemptAtMs ?? 0) <= this.now(),
        )
      ) {
        return;
      }
      this.drive();
    }, delayMs);
    this.deliveryRetryTimer = { clientRequestId, nextAttemptAtMs, handle };
  }

  private cancelDeliveryRetry(clientRequestId?: string): void {
    if (
      this.deliveryRetryTimer === null ||
      (clientRequestId !== undefined &&
        this.deliveryRetryTimer.clientRequestId !== clientRequestId)
    ) {
      return;
    }
    clearTimeout(this.deliveryRetryTimer.handle);
    this.deliveryRetryTimer = null;
  }

  private schedulePersist(immediately = false): void {
    if (this.disposed || this.revoked) return;
    if (immediately) {
      this.cancelPersist();
      this.persistNow();
      return;
    }
    if (this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, PERSIST_COALESCE_MS);
  }

  private flushPersist(): void {
    if (this.persistTimer === null) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.persistNow();
  }

  private cancelPersist(): void {
    if (this.persistTimer === null) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  /**
   * A page that can't cache the chat can't hold a send (CAN-6871): queued
   * sends fail with a notice. Once the user has cancelled them all, nothing
   * is left to lose, so a handover no longer waits on the cache.
   */
  private failUncachedDeliveries(): boolean {
    const { persistence, accountKey, authGeneration } = this.options;
    if (!persistence.uncached(accountKey, authGeneration)) return false;
    for (const entry of this.state.outbox) {
      if (entry.status !== 'queued') continue;
      this.commit({
        type: 'delivery.failed',
        binding: this.state.binding,
        clientRequestId: entry.clientRequestId,
        uncertain: false,
        message: DELIVERY_UNSAVED_NOTICE,
        code: CONVERSATION_DELIVERY_UNSAVED,
      });
    }
    if (this.state.outbox.length === 0) {
      this.durableOutboxRevision = this.outboxRevision;
      this.releaseDurabilityWaiters();
    }
    return true;
  }

  private schedulePersistenceRetry(): void {
    if (this.persistenceRetryTimer !== null || this.disposed || this.revoked) {
      return;
    }
    const delayMs = Math.min(
      PERSIST_RETRY_BASE_MS * 2 ** Math.min(this.persistenceRetryAttempts, 30),
      PERSIST_RETRY_MAX_MS,
    );
    this.persistenceRetryAttempts += 1;
    this.persistenceRetryTimer = setTimeout(() => {
      this.persistenceRetryTimer = null;
      this.persistNow();
    }, delayMs);
  }

  private cancelPersistenceRetry(): void {
    if (this.persistenceRetryTimer !== null) {
      clearTimeout(this.persistenceRetryTimer);
      this.persistenceRetryTimer = null;
    }
    this.persistenceRetryAttempts = 0;
  }

  private persistNow(): void {
    if (this.disposed || this.revoked) return;
    const state = this.state;
    const draftText = this.draftText;
    const outboxRevision = this.outboxRevision;
    const bindingEpoch = this.bindingEpoch;
    const pending = this.options.persistence
      .put({
        accountKey: this.options.accountKey,
        authGeneration: this.options.authGeneration,
        chatId: state.binding.chatId,
        state: {
          ...state,
          outbox: state.outbox.map(withoutEditHold),
          autoRoutingByTurnId: {},
          toolActivity: [],
          agentTaskLive: EMPTY_AGENT_TASK_FOLD,
          wakeParked: undefined,
          backgroundWork: undefined,
          continuation: null,
        },
        retiredDeliveryIds: [...this.retiredDeliveryIds],
        draftText,
        bindingEpoch: this.bindingEpoch,
        bindingParentEpoch: this.bindingParentEpoch,
        draftUpdatedAtMs: this.draftUpdatedAtMs,
        outboxUpdatedAtMs: this.outboxUpdatedAtMs,
        deliveryUpdatedAtMs: Object.fromEntries(this.deliveryUpdatedAtMs),
        outboxOrderUpdatedAtMs: this.outboxOrderUpdatedAtMs,
        projectionUpdatedAtMs: this.projectionUpdatedAtMs,
        updatedAtMs: this.now(),
      })
      .then((committed) => {
        if (this.disposed || this.revoked) return committed;
        if (committed === CONVERSATION_V2_PERSISTENCE_REVOKED) {
          this.transitionToRevoked();
          return committed;
        }
        if (committed === null) {
          // Retrying can't help a page that can't cache the chat.
          if (!this.failUncachedDeliveries()) this.schedulePersistenceRetry();
          return committed;
        }
        if (
          this.bindingEpoch !== bindingEpoch ||
          !isSameBinding(state.binding, this.state.binding) ||
          this.outboxRevision !== outboxRevision
        ) {
          return committed;
        }
        if (
          committed.bindingEpoch === undefined ||
          !isSameDurableBinding(committed.state.binding, state.binding)
        ) {
          this.schedulePersistenceRetry();
          return committed;
        }
        this.cancelPersistenceRetry();
        if (this.state.persistenceError !== null) {
          this.state = { ...this.state, persistenceError: null };
          this.emit();
          this.schedulePersist();
        }
        this.bindingEpoch = committed.bindingEpoch;
        this.durableBindingEpoch = committed.bindingEpoch;
        this.bindingParentEpoch = committed.bindingParentEpoch ?? null;
        for (const clientRequestId of committed.retiredDeliveryIds ?? []) {
          this.retiredDeliveryIds.add(clientRequestId);
        }
        const locallyOwnedClientRequestId =
          this.inFlightClientRequestId ?? this.preflightClientRequestId;
        const locallyOwnedPosting =
          locallyOwnedClientRequestId !== null &&
          state.outbox.some(
            (entry) =>
              entry.clientRequestId === locallyOwnedClientRequestId &&
              entry.status === 'posting',
          );
        const adopted = quarantineSiblingPostings(
          committed.state.outbox,
          locallyOwnedPosting ? locallyOwnedClientRequestId : null,
        );
        const committedOutboxChanged = !samePersistedOutbox(
          state.outbox,
          adopted.outbox,
        );
        if (committedOutboxChanged && locallyOwnedPosting) {
          return committed;
        }
        if (committedOutboxChanged) {
          const adoptedRecord = {
            ...committed,
            state: { ...committed.state, outbox: adopted.outbox },
          };
          this.state = {
            ...this.state,
            outbox: this.withEditHolds(adopted.outbox),
          };
          this.restoreOutboxMetadata(adoptedRecord);
          this.outboxUpdatedAtMs =
            committed.outboxUpdatedAtMs ?? committed.updatedAtMs;
          if (adopted.quarantinedClientRequestIds.length > 0) {
            const quarantinedAtMs = Math.max(this.now(), committed.updatedAtMs);
            this.outboxUpdatedAtMs = quarantinedAtMs;
            for (const clientRequestId of adopted.quarantinedClientRequestIds) {
              this.deliveryUpdatedAtMs.set(clientRequestId, quarantinedAtMs);
            }
          }
          this.outboxRevision += 1;
          this.emit();
        }
        if (adopted.quarantinedClientRequestIds.length > 0) {
          this.durableOutboxRevision = Math.max(
            this.durableOutboxRevision,
            outboxRevision,
          );
          this.schedulePersist(true);
          return committed;
        }
        this.durableOutboxRevision = Math.max(
          this.durableOutboxRevision,
          this.outboxRevision,
        );
        if (this.durableOutboxRevision === this.outboxRevision) {
          this.releaseDurabilityWaiters();
          this.drive();
        }
        return committed;
      })
      .catch((error: unknown) => {
        if (this.disposed || this.revoked) return null;
        this.state = reduceConversationV2(this.state, {
          type: 'persistence.failed',
          message:
            error instanceof Error ? error.message : 'Persistence failed',
        });
        this.emit();
        // A waiter that gives up on a failed write re-checks; the rest wait
        // on for the retry.
        this.releaseDurabilityWaiters();
        this.schedulePersistenceRetry();
        return null;
      });
    this.pendingPersist = pending;
    void pending.then(() => {
      if (this.pendingPersist === pending) this.pendingPersist = null;
    });
  }
}

export function createConversationV2Store(
  options: ConversationV2StoreOptions,
): ConversationV2Store {
  return new ConversationV2StoreImpl(options);
}
