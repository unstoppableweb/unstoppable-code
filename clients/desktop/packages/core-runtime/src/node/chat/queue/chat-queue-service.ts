import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { DELEGATION_NOTICE_KIND } from '@canopy/protocol/delegation';
import { isBotTriggerWatcherKind } from '@canopy/protocol/bots/bot-triggers';
import {
  isSteerTurnId,
  readAutoResumeMetadata,
  type ChatSteerBlockedReason,
  type QueuedMessageSteerRefusal,
} from '@canopy/protocol/remote-control/shell';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { AgentSendAcceptanceFacts } from '@canopy/agent-transcript/chat-state/chat-send-actions';
import type {
  WatcherDeliveryIngressCheck,
  AgentSendRefusalCode,
  GeneratedSteeringResult,
  ChatMutationOptions,
} from '../host/queue/port';
import type {
  ChatQueueEditRequest,
  ChatQueueOrigin,
  ChatQueueTarget,
  ChatQueueUpdatedEvent,
  ChatSendMessageRequest,
  ChatWatcherHeldOutcome,
  HostQueuedMessageView,
  PersistedHostQueuedMessage,
} from '@canopy/agent-transcript/chat-state/types';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { isInternalChatRequest } from '@canopy/agent-transcript/chat-state/internal-chat-row';
import type { AgentSenderContextError } from '../host/messaging/sender-context';
import type { ChatTurnLaunchAttemptOwner } from '../storage/chat-turn-launch-attempts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as turnSessionReuse from '../host/turn-edges/turn-session-reuse';
import type { TurnSessionReuseDecision } from '../host/turn-edges/turn-session-reuse';
import type {
  ChatTurnPhase,
  QueuedMessageRetryBlockedReason,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import {
  canRecoverCodexTurn,
  evaluateTurnAdmission,
  readChatTurnPhase,
  type ChatTurnReservation,
  type TurnOwnershipRecord,
} from './chat-turn-phase';
import { type ChatTurnOwnershipSource } from './chat-turn-ownership';
import { isCurrentTurnBindingFull } from './chat-turn-binding-slots';
import {
  assertChatPairingAuthorized,
  ChatSendAuthorizationRevokedError,
  ChatSendCommitRefusedError,
  ChatSendPromptWithdrawnError,
  TerminalDeliveryRefusedError,
  getChatDispatchAuthorization,
  getChatDispatchOutcomeAction,
  type AuthorizedChatDispatch,
  type ChatDispatchAuthorizationPort,
  type ChatDispatchOutcome,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from './chat-dispatch-authorization';

function remoteEditRefused(): Error {
  return classifyError(
    new Error("This message can't be edited from another computer."),
    'input.remote_edit_refused',
  );
}

function carriesAutomationGrant(
  dispatch: ChatSendMessageRequest['automationDispatch'],
): boolean {
  return (
    dispatch !== undefined &&
    (Object.keys(dispatch.sharedConnectionWrites ?? {}).length > 0 ||
      dispatch.artifactRepublishAutomationId !== undefined)
  );
}

type InputRequestClassification =
  | 'watcher'
  | 'answer'
  | 'automation'
  | 'delegation'
  | 'ordinary';

function classifyInputRequest(
  request: Pick<
    ChatSendMessageRequest,
    | 'watcherFired'
    | 'asyncQuestionId'
    | 'initiationSource'
    | 'automationName'
    | 'managedDelegationDeliveryId'
  >,
): InputRequestClassification {
  if (isInternalChatRequest(request)) return 'delegation';
  if (request.watcherFired !== undefined) return 'watcher';
  if (request.asyncQuestionId !== undefined) return 'answer';
  if (
    request.initiationSource === 'automation' &&
    request.automationName?.trim()
  )
    return 'automation';
  return 'ordinary';
}

function isGeneratedInputRequest(
  request: Parameters<typeof classifyInputRequest>[0],
): boolean {
  return classifyInputRequest(request) !== 'ordinary';
}

/**
 * CAN-10217: generated input that steers into the running turn or merges
 * with other queued watcher rows. A Bot trigger event never does: each
 * event waits as its own row and runs as its own turn.
 */
function steersAsGenerated(
  request: Parameters<typeof classifyInputRequest>[0],
): boolean {
  return (
    isGeneratedInputRequest(request) &&
    !(
      request.watcherFired !== undefined &&
      isBotTriggerWatcherKind(request.watcherFired.kind)
    )
  );
}

const STEER_RESTORE_INTENT = 'steer-restore:';
const STEER_REQUEUE_INTENT = 'steer-requeue:';
const TYPED_STEER_INTENT_MARK = 'typed:';

function isTypedSteerRestoreIntent(commandId: string | undefined): boolean {
  if (!commandId) return false;
  const isRestore =
    commandId.startsWith(STEER_RESTORE_INTENT) ||
    commandId.startsWith(STEER_REQUEUE_INTENT);
  if (!isRestore) return false;
  return commandId
    .slice(
      commandId.startsWith(STEER_RESTORE_INTENT)
        ? STEER_RESTORE_INTENT.length
        : STEER_REQUEUE_INTENT.length,
    )
    .startsWith(TYPED_STEER_INTENT_MARK);
}

function buildChatSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

class WatcherDeliveryHeldError extends Error {
  public readonly outcome = 'held';
  public constructor(public readonly reason: ChatWatcherHeldOutcome['reason']) {
    super('Watcher delivery is held.');
    this.name = 'WatcherDeliveryHeldError';
  }
}

interface TypedSteer {
  readonly steerTurnId: string;
  readonly stillAdmitted: () => boolean;
}

interface CodexTurnTerminalEvidence {
  turnUserMessageId?: string;
  outcome: 'completed' | 'failed' | 'interrupted';
  endedAtMs: number;
}

export interface CodexTurnEvidence {
  holdsTurn: boolean;
  terminal?: CodexTurnTerminalEvidence;
}

export interface ChatWaitOperation {
  phase(name: string, queueDepth?: number): void;
  claim(): void;
  finish(outcome: 'completed' | 'failed' | 'released'): void;
}

function noOpWaitOperation(): ChatWaitOperation {
  return { phase: () => {}, claim: () => {}, finish: () => {} };
}

type ChatQueueCommandResult = NonNullable<ChatMutationOptions['commandResult']>;

interface RestoreQueueInputOptions {
  ordinaryOnly?: boolean;
  waitForQueue?: boolean;
  allowUncertain?: true;
  continuation?: { attemptId: string; epoch: number };
  /** An undispatched workflow steer can restore its original queue entry. */
  steerRetry?: {
    attemptId: string;
    queuedMessageId: string;
    revision: number;
    precedingQueueIds?: readonly string[];
  };
  /** A remote sender's live pairing check, kept on the restored row (CAN-7947). */
  canCommit?: ChatPairingCheck;
  /** Another computer's row with no live check: back in the queue held (CAN-8517). */
  held?: true;
  /** The steer restore intent the row must still carry (CAN-8517). */
  intent?: string;
  /** Why the provider refused this typed steer (CAN-9857). */
  steerRefusal?: QueuedMessageSteerRefusal;
}

export type ChatQueueDispatchOptions = Pick<
  PersistedHostQueuedMessage,
  'requiredAccountProxyConnectionId'
> & {
  /** Host-only: explicit force of a confirmed funded credit hold. */
  creditRetryAttemptId?: string;
  /**
   * Host-only: a Run now command receipt. It commits with the send's
   * acceptance, never with the dequeue, so a dispatch that backs off leaves
   * no receipt and the same command id can run again.
   */
  acceptanceReceipt?: ChatQueueCommandResult;
  /**
   * Host-only: the dispatcher reports whether the provider received the
   * prompt, `true` once it did and `false` when it ended the send first.
   * Run now answers applied only for a send that was handed off.
   */
  reportHandoff?: (handedOff: boolean) => void;
  /** Host-only: whether a Stop cancelled this queued send (CAN-8630). */
  isStopped?: () => boolean;
  /**
   * Host-only: the request its caller queued, when the dispatch sends a
   * copy; the caller's options are keyed by that request (CAN-8798).
   */
  callerRequest?: ChatSendMessageRequest;
  /**
   * Host-only synchronous check run inside the commit boundary (for example an
   * automation rollback hold). Never persisted or treated as remote pairing.
   */
  beforeCommit?: ChatSendBeforeCommitCheck;
};

/**
 * A send's options at queue admission. `canCommit` is a remote sender's live
 * pairing check (CAN-7877): it stays on the row the send queues, in memory
 * only, and is never passed to the dispatcher.
 */
export type ChatQueueSubmitOptions = ChatQueueDispatchOptions & {
  canCommit?: ChatPairingCheck;
  /**
   * Host-only (CAN-8505): the send starts now or not at all. Until its
   * admission is final, every place that would leave it in the queue instead
   * refuses it with {@link ChatTurnBusyError} and keeps no row.
   */
  startNowOnly?: true;
};

/** A start-now-only send found the chat busy; nothing was queued (CAN-8505). */
export class ChatTurnBusyError extends Error {
  constructor() {
    super('This chat is busy with another turn.');
    this.name = 'ChatTurnBusyError';
  }
}

function withoutPairingCheck(
  options: ChatQueueSubmitOptions,
): ChatQueueDispatchOptions {
  if (!options.canCommit) return options;
  const { canCommit: _canCommit, ...dispatchOptions } = options;
  void _canCommit;
  return dispatchOptions;
}

/**
 * How one queue save takes its place in its chat's commit order (CAN-7877):
 * every save of a chat's queue commits in the order its snapshot was taken.
 */
export interface ChatQueuePersistenceWrite {
  /** Settles once the chat's previous queue save holds its commit position. */
  readonly after: Promise<void>;
  /** Called once this save holds its commit position. */
  readonly onQueued: () => void;
  /** A remote action's pairing check, run at the write boundary. */
  readonly beforePublish?: () => void;
}

const SETTLED: Promise<void> = Promise.resolve();

function pairingCheckBeforePublish(
  canCommit: ChatPairingCheck | undefined,
): (() => void) | undefined {
  return canCommit
    ? (): void => assertChatPairingAuthorized(canCommit)
    : undefined;
}

/** What a dequeued dispatch did with its row; Run now answers from it. */
type ChatQueueDispatchResult =
  | 'handed-off'
  | 'restored'
  | 'refused'
  | 'cancelled';

function assertValidQueueDispatchOptions(
  options: ChatQueueDispatchOptions,
): void {
  const pin = options.requiredAccountProxyConnectionId;
  if (pin !== undefined && (typeof pin !== 'string' || !pin.trim()))
    throw new Error('Queued continuation billing constraint is invalid.');
}

const QUEUE_PERSISTENCE_RETRY_MIN_MS = 500;
const QUEUE_PERSISTENCE_RETRY_MAX_MS = 5_000;
const QUEUE_COMMIT_FALLBACK_MAX_AUTOMATIC_RETRIES = 5;
const QUEUE_COMMIT_FALLBACK_MAX_RETRY_MS = 30_000;
const QUEUE_GATE_STALE_RECONCILE_MS = 5_000;
const QUEUE_DRAIN_RETRY_MS = 1_000;
const QUEUE_RESTORE_WAIT_RETRY_MS = 50;
const QUEUE_RESTORE_WAIT_MAX_MS = 30_000;
/** A restore found the queue held by another operation (CAN-8517). */
export const QUEUE_BUSY_MESSAGE = 'Another message operation is in progress';

type CommittedPluginSelections = Pick<
  ChatSendMessageRequest,
  'pluginSelections' | 'deferredToolsAllowed'
>;

type QueueGateSource =
  | 'adopted-provider-activity'
  | 'queued-dispatch'
  | 'immediate-dispatch'
  | 'stop-preparation'
  | 'revived-root';
type QueueDrainGuard =
  | 'provider-foreground'
  | 'host-gate'
  | 'reservation'
  | 'dispatch-in-flight'
  | 'recovery-in-flight'
  | 'edit-locked-head'
  | 'auth-pause'
  | 'backlog-wait-failed'
  | 'background-work'
  | 'turn-ownership';
type QueueDrainWakeEvent =
  | 'provider-terminal-or-session-activity'
  | 'gate-reconcile'
  | 'reservation-released'
  | 'dispatch-finalizer'
  | 'recovery-finalizer'
  | 'head-edit-unlocked'
  | 'authentication-resumed'
  | 'native-background-work-ended'
  | 'turn-ownership-admits';

function isTurnPreparationCancelled(
  preparation: { readonly cancelled: boolean } | undefined,
): boolean {
  return preparation?.cancelled === true;
}

export type ChatQueueTerminalStatus = 'complete' | 'error' | 'cancelled';
export type ChatQueueMutationResult =
  | 'applied'
  | 'not_found'
  | 'busy'
  | 'conflict';
export { QUEUE_ENTRY_REVISION_CONFLICT_REASON } from '../host/queue/receipt-reasons';
export interface ChatQueueEntryGuard {
  /** The revision the caller read; absent skips the check. */
  readonly entryRevision?: number;
  /** Check compatibility before the final save drain and synchronous row claim. */
  readonly beforeSteer?: () => Promise<void>;
  readonly legacyCodexEffort?: true;
  /** Pins the compatibility admission through Run now's interrupt and handoff. */
  readonly admitForce?: (
    request: ChatSendMessageRequest,
  ) => Promise<() => void>;
  /** Runs at the provider interrupt boundary, with no intervening await. */
  readonly beforeInterrupt?: () => void;
}

/** Ownership token for the queue side of an accepted provider-turn revival. */
export interface ChatQueueRevivalLease {
  readonly rootId: string;
  readonly epoch: number;
}

/** An admitted host dispatch; undefined capability means an unbound queue. */
export interface ChatDirectDispatchAdmission {
  readonly authorization: AuthorizedChatDispatch | undefined;
  /** Release D when the dispatch did not start; idempotent. */
  release(): void;
  /**
   * Report that the dispatcher resolved, so the prompt is with its session.
   * From here only a committed start, a terminal or that session's end settles
   * D. Call it before acting on a later abort; a no-op after `release`.
   */
  handedOff(): void;
}

interface InertRevivalLeaseEvidence {
  readonly key: string;
  entry?: ChatQueueEntry;
}

export type ChatQueuePersistenceMutation =
  | {
      type: 'agent-send-accepted';
      request: ChatSendMessageRequest;
      acceptance: AgentSendAcceptanceFacts;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'restore-input';
      request: ChatSendMessageRequest;
      rowId: string;
      steerAttemptId?: string;
      epoch: number;
      /** The steer restore intent the row must still carry (CAN-8517). */
      intent?: string;
      ordinaryOnly?: true;
      allowUncertain?: true;
      continuation?: { attemptId: string; epoch: number };
      /** Async question reopened because the user edited this answer. */
      restoredAsyncQuestionId?: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'edit';
      request: ChatSendMessageRequest;
      /** Only daemon custody records an edit's owner, even when unknown. */
      custody?: {
        entryId: string;
        owner: ChatTurnLaunchAttemptOwner | undefined;
      };
      /** Async question reopened when this queued answer became ordinary text. */
      restoredAsyncQuestionId?: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'cancel';
      request: ChatSendMessageRequest;
      lastErrorMessage?: string;
      /** The row is retired, but its prompt stays as a failed turn. */
      keepPromptAsFailed?: true;
      agentSendRefusalCode?: AgentSendRefusalCode;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /** Order-only commit: the complete queue order is the runtime patch. */
      type: 'move';
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'consume-restored-input';
      request: ChatSendMessageRequest;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'force';
      request: ChatSendMessageRequest;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /** Cancels a still-queued agent acceptance row; never touches the transcript. */
      type: 'settle-agent-input';
      request: ChatSendMessageRequest;
      reason: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      /**
       * The sends taken off the queue, in order, because the worktree setup
       * that held them ended `outcome`; their turns end that way in the
       * commit that removes them.
       */
      type: 'end-setup-held';
      requests: readonly ChatSendMessageRequest[];
      outcome: 'cancelled' | 'failed';
    };

/**
 * A remote controller's Run now authority over one queued row (CAN-9227):
 * the controller's pairing check, and whether the row was parked before the
 * first press, which it returns to if that authority goes void.
 */
interface RunNowGrant {
  readonly controllerCheck: ChatPairingCheck;
  readonly prePress: 'parked' | 'queued';
}

interface HostQueuedMessage extends PersistedHostQueuedMessage {
  ordinaryOnly?: boolean;
  /** Runtime-only: why this typed send asked to steer but waits (CAN-8967). */
  typedSteerBlockedReason?: ChatSteerBlockedReason;
  /**
   * Runtime-only: the refusal of this typed steer, shown while the turn it
   * named (`request.steerTurnId`) runs (CAN-9857).
   */
  steerRefusal?: QueuedMessageSteerRefusal;
  editLocked?: boolean;
  /** Runtime-only hold: retain the durable row, but do not stall later input. */
  watcherDeliveryHeld?: ChatWatcherHeldOutcome;
  /** A committed user edit prevents later watcher deliveries coalescing here. */
  watcherConsolidationBoundary?: boolean;
  /** Trusted source messages retained while adjacent watcher rows coalesce. */
  watcherParts?: QueuedWatcherPart[];
  /** Transient: Run now on a held row sends with the live session's settings. */
  liveSessionSettings?: true;
  /**
   * Transient: the provider accepted this prompt, then refused it for AI
   * Credits. Every later send of the row is a new attempt; no other row
   * gets one.
   */
  creditRefused?: true;
  /** Transient: what sending this row's saved request now would restart for. */
  restartHeldChanges?: readonly SettingsHeldChange[];
  /**
   * Transient: the pairing check of the remote send that queued this row,
   * unchanged by edits, moves and locks. Never saved or shown; a row restored
   * after a restart has none (CAN-7877).
   */
  canCommit?: ChatPairingCheck;
  /**
   * Transient: local source commit guard (for example an automation rollback
   * hold). Never saved, shown, or treated as remote pairing.
   */
  beforeCommit?: ChatSendBeforeCommitCheck;
  /**
   * Transient: the Run now grant a remote controller's press attached to this
   * row when its dequeue committed (CAN-9227). The row's next automatic send
   * is held to it. Never saved, shown or taken from a request.
   */
  runNowGrant?: RunNowGrant;
  /**
   * Host-only: read back from durable storage with #11341's remoteInput mark,
   * so no live pairing check exists for its sender. Never saved or shown.
   */
  heldRemote?: true;
  /**
   * Host-only: the remote controller session an edit hold belongs to, carried
   * by any copy of the row (CAN-8548). Never saved, shown or sent.
   */
  editLockOwner?: string;
}

interface QueuedWatcherPart {
  authority: 'watcher' | 'notice' | 'none';
  request: ChatSendMessageRequest;
  userMessageId: string;
  kind: string;
  text: string;
  hiddenContextText?: string;
}

interface ChatQueueEntry {
  /**
   * Rows another operation owns until its durable write commits. Hydration
   * leaves them alone. They are a pairing-checked send or restore, whose
   * commit adds the one live row with its sender's check (CAN-8526), and a
   * steered row between its splice and its claim's queue write (CAN-8498).
   */
  reservedRowIds?: Set<string>;
  /**
   * The reserved rows that are arriving: a guarded send or restore whose
   * durable save may have landed before its live row. A writer keeps such an
   * id where the durable queue already has it, and never adds one. A steered
   * row is leaving, and is never kept (CAN-8526).
   */
  arrivingRowIds?: Set<string>;
  /**
   * A steered row between its splice and its claim. Every queue save keeps it
   * where a refusal would put it back, so a restart before the claim recovers
   * it; the claim's own write removes it (CAN-8967).
   */
  steerPreclaimRow?: { message: HostQueuedMessage; index: number };
  /** Chat identity for activity-driven phase refreshes; never a request payload. */
  readonly target: ChatQueueTarget;
  operationEpoch?: number;
  /**
   * Accepted dispatches published as canonical D owners. Each holds admission
   * and wake from acquisition until its durable start, refusal, cancel or
   * terminal; provider idle and elapsed time never release one.
   */
  dispatchOwners?: Array<{
    readonly token: symbol;
    readonly operationEpoch: number;
    readonly userMessageId?: string;
    /** Retained after its dispatcher handed the prompt to a provider session. */
    readonly handedOff?: true;
    /** Started without a queue row, so nothing else gates or settles it. */
    readonly direct?: true;
  }>;
  /** A D with no message, held for the continuation its holder admits later. */
  directDispatchHold?: { readonly token: symbol; readonly holderId: string };
  /** The gate was adopted from canonical evidence, not from host runtime. */
  gateFromCanonical?: boolean;
  /** Untagged terminal releases (Stop/destroy) seen for this chat. */
  untaggedTerminals?: number;
  queue: HostQueuedMessage[];
  /** Dequeued user intent remains durable until its prompt transaction commits. */
  dispatching?: HostQueuedMessage;
  persistedInputIds: Set<string>;
  turnActive: boolean;
  dispatchInFlight: boolean;
  /** Serializes queue drains while asynchronous provider-event barriers settle. */
  drainInFlight?: boolean;
  /** A wake arrived while a serialized drain was awaiting its event barrier. */
  drainRequested?: true;
  recoveryInFlight: boolean;
  recoveryWait?: ChatWaitOperation;
  /**
   * Set with recoveryInFlight while a queue order commit persists. The order
   * change keeps every row's payload, so published Steer actions stay
   * available; steer() itself still refuses until the commit settles.
   */
  reorderInFlight?: boolean;
  /**
   * Cancels whose removal is still persisting. A failed cancel puts its row
   * back at the index it had, so moves wait until these settle.
   */
  cancelsInFlight?: number;
  /** Suppresses changed queue snapshots when concurrent persistence resolves out of order. */
  broadcastRevision?: number;
  /** Serialized public queue shape associated with broadcastRevision. */
  broadcastQueueSignature?: string;
  /** Current queue operation that owns an admission reservation, if any. */
  reservation?: ChatTurnReservation;
  /** Identity token for the current provider-turn recovery operation. */
  recoveryOwner?: symbol;
  /** Phase most recently published for the current queue snapshot. */
  lastPublishedTurnPhase?: ChatTurnPhase;
  /** Current durable broadcast is waiting before its event can be published. */
  broadcastPersistencePending?: boolean;
  /** A phase refresh arrived while durable queue state was being written. */
  pendingPhaseBroadcast?: boolean;
  pendingBroadcastRevision?: number;
  pendingBroadcastCount?: number;
  pendingBroadcastSucceeded?: boolean;
  /** Number of canonical queue writes that have not settled yet. */
  pendingQueuePersistenceCount?: number;
  /** Settles once the latest queue save holds its commit position. */
  commitTail?: Promise<void>;
  /**
   * Settles once the latest pairing-checked save has committed or been
   * refused. Saves asked for before then take their snapshot after it, so
   * they never save a refused change.
   */
  guardedSave?: Promise<void>;
  /** Deferred automatic watcher-steering loop state. */
  steeringEligibilityRevision?: number;
  steeringPending?: boolean;
  steeringTimer?: ReturnType<typeof setTimeout>;
  steeringInFlight?: boolean;
  /** Queue row an automatic steering attempt holds until it settles. */
  steeringRowId?: string;
  /** Prevents a durable claim from being projected as still waiting during races. */
  claimedQueueRowIds?: Set<string>;
  /** CAN-9908: a held delivery's save or cancel, by delivery id, until it settles. */
  hostDeliveryLocks?: Map<string, Set<Promise<void>>>;
  /** CAN-9908: held deliveries this process withdrew; a replay never requeues one. */
  retiredHostDeliveries?: Set<string>;
  /** By queue row id: the eligibility revision at which it was last refused. */
  steeringRefusalRevisions?: Map<string, number>;
  frozenForDeletion?: boolean;
  /** Stop settlements a deletion freeze paused; its rollback resumes them. */
  pausedStopSettlements?: Array<{
    request: ChatSendMessageRequest;
    turnSettled: boolean;
  }>;
  /** A Stop branch's saves a deletion freeze cut short; its rollback redoes them. */
  pausedStopSaves?: Array<{
    target: ChatSendMessageRequest;
    mutation?: ChatQueuePersistenceMutation;
  }>;
  /** A refused steer's restore found the queue held; retry once it frees (CAN-8517). */
  heldSteerRestores?: true;
  authenticationPause?: string;
  /**
   * Set while the chat's worktree Git setup runs. `turnUserMessageId` is the
   * turn the setup holds, which owns the gate meanwhile; once released for it
   * as `firstUserMessageId`, only that send dispatches.
   */
  worktreeSetupHold?: {
    turnUserMessageId?: string;
    firstUserMessageId?: string;
  };
  discardedForDeletion?: boolean;
  /** userMessageId of the currently dispatched turn, for stale-release checks. */
  activeTurnUserMessageId?: string;
  /** In-memory automation origin of the dispatched root, including between its terminal and revival. */
  automationInputId?: string;
  /** Root accepted by the current revival lease, if one is still current. */
  revivalLeaseRootId?: string;
  /** A current revival lease whose own tagged terminal released the gate. */
  revivalTerminalReleaseRootId?: string;
  /** Selection snapshot captured when the currently running turn was accepted. */
  activePluginSelections?: ChatTabPluginSelections;
  /** Whether that turn allows deferred tools; unknown counts as allowed (CAN-8830). */
  activeDeferredToolsAllowed?: boolean;
  /** The live session's last reported steer block reason (CAN-7356). */
  sessionSteerBlockedReason?: ChatSteerBlockedReason;
  /**
   * The reason the runtime acknowledged writing; unset until a write
   * succeeds, so a failed one is written again (CAN-7356).
   */
  shownSteerBlockedReason?: { readonly reason?: ChatSteerBlockedReason };
  /** Pending re-read of `sessionSteerBlockedReason` (CAN-7356). */
  steerBlockedReasonTimer?: ReturnType<typeof setTimeout>;
  activeGlobalPluginDefaultsRevision?: number;
  currentGlobalPluginDefaultsRevision?: number;
  drainTimer?: ReturnType<typeof setTimeout>;
  drainTimerDueAtMs?: number;
  heldRetryTimer?: ReturnType<typeof setTimeout>;
  heldRetryDelayMs?: number;
  /** A durably restored row waiting for a user or auth retry trigger. */
  externalRetryParked?: string;
  /** Counts each time a dispatch parks the queue for an explicit retry. */
  externalRetryParkGeneration?: number;
  /** A refused queued turn waits until owner-scoped funding is confirmed. */
  creditHold?: { funded: boolean; refresh?: Promise<void> };
  creditRetryCandidate?: HostQueuedMessage;
  /** Ephemeral native-work refusal; never restored from persisted queue state. */
  backgroundWorkHold?: Set<string>;
  /** Latest best-effort projection of persisted chat settings onto live work. */
  restartHeldByBackgroundWork?: true;
  queueGateSource?: QueueGateSource;
  queueGateArmedAtMs?: number;
  gateReconcileTimer?: ReturnType<typeof setTimeout>;
  gateReconcileTimerOwner?: symbol;
  gateReconcileOwner?: symbol;
  diagnosedDrainDeclines?: Set<QueueDrainGuard>;
}

interface RestartHoldRefreshState {
  revision: number;
}

export interface ChatQueueWorktreeDeletion {
  commit(): void;
  rollback(options?: ChatQueueWorktreeDeletionRollbackOptions): void;
}

export interface ChatQueueWorktreeDeletionRollbackOptions {
  /** Every provider session in the scope was removed before deletion failed. */
  sessionsDestroyed?: boolean;
}

export interface ChatQueueServiceDependencies {
  /** Daemon custody only. Resolve before reserving the row or taking a writer. */
  readonly ownerAtEdit?: (
    workspaceId: string,
  ) => Promise<ChatTurnLaunchAttemptOwner | undefined>;
  /** Read hosted funding for this work owner; never starts a turn. */
  readCreditFunding?(target: ChatQueueTarget): Promise<boolean>;
  checkWatcherIngress?(
    request: ChatSendMessageRequest,
  ): ReturnType<WatcherDeliveryIngressCheck>;
  steerGenerated?(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    queuedIds: () => string[],
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    /** Runs once the input-delivery ledger durably owns the input. */
    claimed?: () => void,
  ): Promise<GeneratedSteeringResult>;
  /**
   * The host steers typed sends (CAN-8967): desktop main always does since
   * CAN-10532 retired the Labs flag; a host without it queues them.
   */
  typedSteeringEnabled?(): boolean;
  /** Why the chat's live session can't steer now, when it can say (CAN-7356). */
  readSteerBlockedReason?(
    target: ChatQueueTarget,
  ): ChatSteerBlockedReason | undefined;
  /** Shows the session's current steer block reason in the composer (CAN-7356). */
  publishSteerBlockedReason?(target: ChatQueueTarget): Promise<void> | void;
  steerQueuedGenerated?(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    queuedIds: () => string[],
    canSteerNow: () => boolean,
    claimed: () => void,
  ): Promise<GeneratedSteeringResult>;
  /** Retries refused steers' restores that found the queue held (CAN-8517). */
  retryHeldSteerRestores?(target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }): Promise<void>;
  /** Releases a refused steer's restore marker once the queue's restore settles (CAN-8550). */
  releaseSteerRestoration?(
    target: { projectId: string; worktreeId: string; chatId: string },
    rowId: string,
  ): Promise<void>;
  dispatch(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    fromQueue: boolean,
    /** This admission's capability; the final dispatcher consumes it once. */
    authorization?: AuthorizedChatDispatch,
    options?: ChatQueueDispatchOptions,
  ): Promise<void | ChatDispatchOutcome>;
  /**
   * Register Stop ownership for a send the queue has accepted but not yet
   * handed to the provider. The same send's turn preparation, begun inside
   * `dispatch`, inherits a Stop that lands in between.
   */
  beginTurnPreparation?(
    target: ChatQueueTarget & { readonly userMessageId?: string },
  ): { readonly cancelled: boolean; finish(): void };
  /**
   * Interrupt the running turn. `beforeInterrupt` runs with no await before
   * the provider is interrupted; a remote Run now passes its controller's
   * pairing check (CAN-7877), and a throw leaves the turn running.
   */
  cancel(
    target: ChatQueueTarget,
    options?: { readonly beforeInterrupt?: () => void },
  ): Promise<void>;
  settleCancelledTurn(
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ): void | Promise<void>;
  /**
   * Record that a send with no queue row failed before any provider had it,
   * and why (CAN-9973). Resolves after the first save try; later ones run on
   * their own.
   */
  endUnsentTurn?(
    request: ChatSendMessageRequest,
    startedAt: number,
    reason: string,
  ): Promise<void>;
  /**
   * True when the provider session is already processing (or has internally
   * accepted) a turn that did not originate through this queue service, such
   * as a Claude background-task continuation waking an idle chat.
   */
  hasActiveProviderTurn(target: ChatQueueTarget): boolean;
  /**
   * A host-only delivery with no launch intent yet (CAN-9908 B3q): the queue
   * admits and keeps its row but never dispatches it (drain, immediate send,
   * Run now) or merges it; a steer may still deliver it. Read from the
   * request, so a row restored after a restart is held too. Absent, nothing
   * is held. A host submits one through its hydrated path (the daemon's
   * `submitHostDelivery`), so saved rows load ahead of it in durable order.
   */
  holdsHostDelivery?(request: ChatSendMessageRequest): boolean;
  /**
   * Whether a provider session for the chat is registered, being created or
   * prepared, or still tearing down (CAN-9948). An accepted prompt lives only
   * in the session that took it, so with none of these it can never start.
   * Absent, every accepted D keeps holding its gate.
   */
  hasLiveProviderSession?(target: ChatQueueTarget): boolean;
  /** Selection snapshot of the active provider session, if one exists. */
  getActiveProviderPluginSelections?(
    target: ChatQueueTarget,
  ): ChatTabPluginSelections | undefined;
  getActiveProviderPluginDefaultsRevision?(
    target: ChatQueueTarget,
  ): number | undefined;
  /** Whether the active provider session allows deferred tools (CAN-8830). */
  getActiveProviderDeferredToolsAllowed?(
    target: ChatQueueTarget,
  ): boolean | undefined;
  getCurrentPluginDefaultsRevision?(
    target: ChatQueueTarget,
  ): number | undefined;
  /** Settle received events before a new dispatch replaces their route. */
  drainProviderEvents?(target: ChatQueueTarget): Promise<void>;
  endDiscardedTurns?(
    target: ChatQueueTarget,
    requests: readonly ChatSendMessageRequest[],
  ): Promise<void>;
  /** True while a live Codex turn is paused for user input and can resume. */
  hasPendingProviderContinuation(target: ChatQueueTarget): boolean;
  /** Live child/delegation work that remains after its root provider turn ends. */
  hasBackgroundWork?(target: ChatQueueTarget): boolean;
  /** Native provider work that a session recycle would stop; excludes delegations. */
  hasNativeBackgroundWork?(target: ChatQueueTarget): boolean;
  /** Injectable seams for session-reuse protection and force-send projection. */
  decideTurnSessionReuse?(
    request: ChatSendMessageRequest,
    options?: { deferRecreateMarkers?: boolean },
  ): Promise<TurnSessionReuseDecision>;
  holdsForBackgroundWork?(
    target: ChatQueueTarget,
    decision: TurnSessionReuseDecision,
  ): boolean;
  /** The chat tab's committed plugins; undefined without a tab (CAN-8630). */
  readCommittedPluginSelections?(
    target: ChatQueueTarget,
  ): Promise<CommittedPluginSelections | undefined>;
  /** Persisted, user-editable tab options only; never transcript/generated metadata. */
  readPersistedTabOptions?(
    target: ChatQueueTarget,
  ): Promise<Partial<ChatSendMessageRequest>>;
  /** A tool approval or a question for this chat is waiting on the user. */
  hasPendingUserDecision?(target: ChatQueueTarget): boolean;
  persistRuntime(
    target: ChatQueueTarget,
    queuedMessageIds: readonly string[],
    turnActive: boolean,
    mutation?: ChatQueuePersistenceMutation,
    queuedMessages?: readonly PersistedHostQueuedMessage[],
    activeTurnUserMessageId?: string,
    inFlight?: PersistedHostQueuedMessage,
    write?: ChatQueuePersistenceWrite,
  ): void | Promise<void>;
  /** Whether the provider prompt has already committed to the transcript. */
  hasCommittedMessage?(
    target: ChatQueueTarget,
    userMessageId: string,
  ): Promise<boolean>;
  /** Whether the canonical chat runtime still has this tagged turn open. */
  isCanonicalTurnOpen?(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): Promise<boolean>;
  broadcast(event: ChatQueueUpdatedEvent): void;
  createId(): string;
  now(): number;
  schedule(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout>;
  /**
   * Canonical turn ownership. The process queue passes the aggregate; without
   * one, the provider inputs decide (isolated tests).
   */
  ownership?: ChatQueueOwnershipPort;
  /** Dispatch capabilities; defaults to the process registry. */
  authorization?: ChatDispatchAuthorizationPort;
  /** Whether a project uses global (not per-tab) plugin defaults. */
  chatSurfaceUsesGlobalPluginDefaults?(projectId: string): boolean;
  /** Whether a managed delegation delivery is still active (not yet settled). */
  isDelegationDeliveryActive?: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => boolean;
  /** Whether typed sends in the project's chats may steer (CAN-10287). */
  checkTypedSteerWorkspace?: (projectId: string) => boolean;
  /** Plugin selection equality, respecting MCP auth targets. */
  pluginSelectionsEqual?(
    a: ChatTabPluginSelections | undefined,
    b: ChatTabPluginSelections | undefined,
  ): boolean;
  /** Normalize plugin selections to a canonical form. */
  normalizePluginSelections?(
    selections: ChatTabPluginSelections | undefined,
  ): ChatTabPluginSelections | undefined;
  /** Why this chat scope is retired (read-only), or null if still active. */
  retiredChatScopeReason?(projectId: string, worktreeId: string): string | null;
  /** Whether an error is a RetiredChatScopeError. */
  isRetiredChatScopeError?(error: unknown): boolean;
  /** Whether an error is a turn auth preflight refusal. */
  isTurnAuthPreflightRefusal?(error: unknown): boolean;
  /** Whether this request requires a commit-boundary hold guard (never steered). */
  hasBeforeCommitGuard?(request: ChatSendMessageRequest): boolean;
  /** Reconstructs a commit-boundary hold guard for a recovered queued request. */
  resolveBeforeCommit?(
    request: ChatSendMessageRequest,
  ): Promise<ChatSendBeforeCommitCheck | undefined>;
  /** Whether an error is a model gateway refusal. */
  isModelGatewayRefusal?(error: unknown): boolean;
  /**
   * The message of a refusal because the host hasn't read its model harness
   * assignments (CAN-4706). The row is retired with it, its prompt kept as a
   * failed turn, never parked, so later rows don't wait behind it.
   */
  modelHarnessAssignmentsRefusalMessage?(error: unknown): string | undefined;
  /** Whether an error is an AgentSenderContextError. */
  isAgentSenderContextError?(error: unknown): boolean;
  /** Create an agent send acceptance receipt for the request, if applicable. */
  agentSendAcceptanceReceipt?(
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ): ChatQueueCommandResult | undefined;
  /** Report agent send accepted to the execution context; no-op when absent. */
  reportAgentSendAccepted?(
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ): void;
  /** Revalidate agent steering actor authorization; no-op when absent. */
  revalidateAgentSteeringActor?(
    actor: NonNullable<ChatQueueCommandResult['agentSteeringActor']>,
    targetProjectId: string,
    rowProvenance?: unknown,
  ): Promise<void>;
  /** Whether the workflow author lookup is unavailable; false when absent. */
  isWorkflowAuthorLookupUnavailable?(
    error: AgentSenderContextError,
    request: ChatSendMessageRequest,
  ): boolean;
  /** Whether the request is an automation run input. */
  isAutomationRunInput?(request: ChatSendMessageRequest): boolean;
  /** Whether an error means the background service is not running. */
  isBackgroundServiceNotRunning?(error: unknown): boolean;
  /**
   * Whether an error means the chat's settings are served by another host,
   * so main may not read them (CAN-10147): the row waits, never re-drains.
   */
  isTaskChatSettingsUnserved?(error: unknown): boolean;
  /** Whether an error means the chat scope is being deleted. */
  isChatScopeDeletingError?(error: unknown): boolean;
  /** Whether an error means a turn is held for background work. */
  isTurnHeldForBackgroundWorkError?(error: unknown): boolean;
  /** Revalidates the agent sender context for a request; no-op when absent. */
  revalidateAgentSenderRequest?: (
    request: ChatSendMessageRequest,
  ) => Promise<void>;
  /** Returns the readiness of an agent send target; 'ready' (proceed) when absent. */
  agentSendTargetReadiness?(
    request: ChatSendMessageRequest,
  ): Promise<'ready' | 'pending'>;
  /** Wraps a dispatch in agent sender authority; calls handoff() directly when absent. */
  withAgentSenderAuthority?<Result>(
    request: ChatSendMessageRequest,
    handoff: () => Result | Promise<Result>,
    validate?: (request: ChatSendMessageRequest) => Promise<void>,
  ): Promise<Result>;
  /** Record a session diagnostic; best-effort only. */
  recordSessionDiagnostic?(record: Record<string, unknown>): void;
  /** Start a chat wait operation for recovery/backlog tracking. */
  startChatWaitOperation?(opts: {
    name: string;
    scope: { projectId?: string; worktreeId?: string; chatId?: string };
    queueDepth: number;
    operationEpoch?: number;
    gateOwnerInputId?: string;
    gateAgeMs?: () => number;
    ownerTokenId?: string;
    bounded?: boolean;
    nativeTiming?: boolean;
    record?: (record: Record<string, unknown>) => void;
  }): ChatWaitOperation;
  /** Whether a chat request uses terminal-backed (TUI) interface mode. */
  isTerminalBackedChatMode?(request: ChatSendMessageRequest): boolean;
  /** Read Codex turn hold/terminal evidence for a session. */
  getCodexTurnEvidence?(sessionKey: string): CodexTurnEvidence;
  /** Mark a Codex terminal as observed so it isn't replayed. */
  observeCodexTurnTerminal?(
    sessionKey: string,
    turnUserMessageId?: string,
  ): void;
  /** Whether an error is an auto-model-routing apply error. */
  isAutoModelRoutingApplyError?(error: unknown): boolean;
  /** Whether an error is an auto-model-routing in-progress error. */
  isAutoModelRoutingInProgressError?(
    error: unknown,
  ): error is { retryAfterMs: number };
  /** Log a warning; no-op when absent. */
  logWarn?(message: string, ...args: unknown[]): void;
  /** Cancel a retained terminal agent input that will never be delivered. */
  withdrawRetainedTerminalAgentInput?(
    request: ChatSendMessageRequest,
  ): Promise<void>;
  /** Release a watcher's chat delivery authority (Electron-only). */
  releaseWatcherAuthority?(deliveryId: string): void | Promise<void>;
  /** Edit a retained terminal agent input (Electron-only). */
  editRetainedTerminalAgentInput?(
    request: Omit<ChatQueueEditRequest, 'remoteInput' | 'remoteSenderLabel'>,
    guard: ChatQueueEntryGuard | undefined,
    canCommit: ChatPairingCheck | undefined,
    remoteInput: boolean,
  ): Promise<ChatQueueMutationResult>;
  /** Cancel a retained terminal agent input (Electron-only). */
  cancelRetainedTerminalAgentInput?(
    target: ChatQueueTarget,
    entryId: string,
    guard: ChatQueueEntryGuard | undefined,
    canCommit: ChatPairingCheck | undefined,
  ): Promise<ChatQueueMutationResult>;
  /** Steer a queued input row through chat-state's input delivery (Electron-only). */
  steerQueued?(
    request: ChatSendMessageRequest,
    getQueuedIds: () => string[],
    receipt: ChatQueueCommandResult,
    claim: () => void,
    origin: ChatQueueOrigin,
    deliveryType: 'restore',
    pairingChecks: { actor?: ChatPairingCheck; row?: ChatPairingCheck },
    messageId: string,
    typed?:
      | { steerTurnId: string; stillAdmitted: () => boolean }
      | null
      | false,
  ): Promise<boolean | undefined>;
  /** Recover the host runtime for a chat target (Electron-only). */
  recoverHostRuntime?(target: ChatQueueTarget): Promise<void>;
  /** Whether a specific mutation has been committed (Electron-only). */
  hasMutation?(target: ChatQueueTarget, mutationId: string): Promise<boolean>;
}

/** The canonical ownership the queue reads and publishes its D owners into. */
export type ChatQueueOwnershipPort = Pick<
  ChatTurnOwnershipSource,
  | 'getSnapshot'
  | 'hydrate'
  | 'subscribe'
  | 'registerDispatchOwner'
  | 'removeDispatchOwner'
> & { isBound(): boolean };

/** Retry delay after a failed canonical ownership read; admission stays closed. */
const OWNERSHIP_HYDRATION_RETRY_MS = 1_000;

function chatQueueKey(target: ChatQueueTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

/** Requests carry more than identity; ownership is keyed by the bare scope. */
function chatTurnScope(target: ChatQueueTarget): ChatQueueTarget {
  return {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  };
}

function chatQueueRowKey(target: ChatQueueTarget, rowId: string): string {
  return `${chatQueueKey(target)}:${rowId}`;
}

/** The queue with `message` added where `insertQueuedMessage` puts it. */
function withQueuedMessage(
  queue: readonly HostQueuedMessage[],
  message: HostQueuedMessage,
  index = queue.length,
): HostQueuedMessage[] {
  const next = [...queue];
  next.splice(index, 0, message);
  return next.sort(
    (left, right) =>
      Number(isInternalChatRequest(left.request)) -
      Number(isInternalChatRequest(right.request)),
  );
}

function prioritizeQueue(entry: ChatQueueEntry): void {
  // Stable sorting keeps arrival order within both visible and internal rows.
  // Hidden delegation deliveries always wait behind every visible queued row.
  entry.queue.sort(
    (left, right) =>
      Number(isInternalChatRequest(left.request)) -
      Number(isInternalChatRequest(right.request)),
  );
}

/**
 * Delegation provenance must be host-issued and still live before admission,
 * and a delegate is a message's sender only on its own delivery.
 */
function validateDelegationDelivery(
  request: ChatSendMessageRequest,
  origin: ChatQueueOrigin,
  isDelegationDeliveryActive?: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => boolean,
): void {
  const deliveryId = request.managedDelegationDeliveryId;
  const noticeBatchId = request.delegationNoticeBatchId;
  const isDelegationNotice =
    request.watcherFired?.kind === DELEGATION_NOTICE_KIND;
  const hasNoticeBatchId = noticeBatchId !== undefined;
  const validNoticeBatchId =
    typeof noticeBatchId === 'string' &&
    noticeBatchId.length > 0 &&
    noticeBatchId === request.userMessageId &&
    origin !== 'portal' &&
    isDelegationNotice &&
    request.watcherDeliveryId === undefined &&
    request.managedDelegationDeliveryId === undefined &&
    request.internalRow === undefined;
  if (
    (deliveryId &&
      (origin === 'portal' ||
        deliveryId !== request.userMessageId ||
        !(isDelegationDeliveryActive?.(request, deliveryId) ?? true))) ||
    (request.agentSent !== undefined &&
      'kind' in request.agentSent &&
      request.agentSent.kind === 'managed_delegate' &&
      !deliveryId) ||
    (hasNoticeBatchId && !validNoticeBatchId) ||
    (isDelegationNotice && !validNoticeBatchId && !request.watcherDeliveryId)
  ) {
    throw new Error('Invalid delegation delivery');
  }
}

function hasTrackedWatcherDelivery(
  entry: ChatQueueEntry,
  request: ChatSendMessageRequest,
): boolean {
  if (!request.watcherFired) return false;
  const userMessageId = request.userMessageId;
  if (entry.activeTurnUserMessageId === userMessageId) return true;
  return entry.queue.some(
    (message) =>
      message.request.userMessageId === userMessageId ||
      message.request.consolidatedWatcherUserMessageIds?.includes(
        userMessageId,
      ) === true ||
      message.watcherParts?.some(
        (part) => part.userMessageId === userMessageId,
      ) === true,
  );
}

/** A row an agent here sent, which runs with its sender's authority. */
function agentSentRow(request: ChatSendMessageRequest): boolean {
  return (
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.hiddenContext?.kind === 'agent-sender-context'
  );
}

function watcherPartFromRequest(
  request: ChatSendMessageRequest,
): QueuedWatcherPart | undefined {
  if (
    !request.watcherFired ||
    request.agentSent ||
    request.agentSenderProvenance ||
    request.internalRow ||
    request.managedDelegationDeliveryId !== undefined ||
    request.asyncQuestionId !== undefined ||
    request.initiationSource === 'automation' ||
    request.automationName !== undefined ||
    classifyInputRequest(request) !== 'watcher' ||
    !steersAsGenerated(request)
  )
    return undefined;
  if (
    request.hiddenContext !== undefined &&
    request.hiddenContext.kind !== 'canopy-watcher-event'
  ) {
    return undefined;
  }
  return {
    authority:
      request.delegationNoticeBatchId !== undefined
        ? 'notice'
        : request.watcherDeliveryId !== undefined
          ? 'watcher'
          : 'none',
    request,
    userMessageId: request.userMessageId,
    kind: request.watcherFired.kind,
    text: request.text,
    ...(request.hiddenContext?.text
      ? { hiddenContextText: request.hiddenContext.text }
      : {}),
  };
}

function watcherVisibleSummary(part: QueuedWatcherPart): string {
  const lines = part.text.trim().split('\n');
  if (
    lines.length > 1 &&
    /(?:^|\s)watcher fired\.$/i.test(lines[0]?.trim() ?? '')
  ) {
    const summary = lines.slice(1).join('\n').trim();
    if (summary) return summary;
  }
  return part.text.trim() || part.kind;
}

function unwrapSystemInstruction(text: string): string {
  const trimmed = text.trim();
  const opening = '<system_instruction>';
  const closing = '</system_instruction>';
  if (trimmed.startsWith(opening) && trimmed.endsWith(closing)) {
    return trimmed.slice(opening.length, -closing.length).trim();
  }
  return trimmed;
}

function combinedWatcherHiddenContext(
  parts: readonly QueuedWatcherPart[],
): ChatSendMessageRequest['hiddenContext'] {
  const withContext = parts.filter(
    (part): part is QueuedWatcherPart & { hiddenContextText: string } =>
      Boolean(part.hiddenContextText?.trim()),
  );
  if (withContext.length === 0) return undefined;
  const contextCount = withContext.length;
  return {
    kind: 'canopy-watcher-event',
    text: [
      '<system_instruction>',
      `${contextCount} watcher event${contextCount === 1 ? '' : 's'} supplied hidden context while ${parts.length} watcher events fired and were consolidated into this queued message. The visible message summarizes every watcher; the entries below preserve hidden context only for events that supplied it. Respond to every watcher represented in the visible message and preserve each provided event's safety and follow-up instructions.`,
      '',
      `<watcher_messages count="${contextCount}">`,
      ...withContext.flatMap((part, index) => [
        `<watcher_message index="${index + 1}">`,
        unwrapSystemInstruction(part.hiddenContextText),
        '</watcher_message>',
      ]),
      '</watcher_messages>',
      '</system_instruction>',
    ].join('\n'),
  };
}

const WATCHER_IDENTITY_FIELDS = [
  'text',
  'watcherFired',
  'hiddenContext',
  'userMessageId',
  'clientUserMessageId',
  'watcherDeliveryId',
  'delegationNoticeBatchId',
  'consolidatedWatcherUserMessageIds',
  'watcherPartSnapshots',
] as const;

function watcherSharedFields(
  request: ChatSendMessageRequest,
): Partial<ChatSendMessageRequest> {
  const shared: Partial<ChatSendMessageRequest> = { ...request };
  for (const field of WATCHER_IDENTITY_FIELDS) delete shared[field];
  return shared;
}

/** Identity comes from the original part; shared settings remain current. */
function requestWithWatcherPartIdentity(
  current: ChatSendMessageRequest,
  original: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const request = { ...current };
  for (const field of WATCHER_IDENTITY_FIELDS) {
    if (field !== 'text' && field !== 'userMessageId') delete request[field];
  }
  return {
    ...request,
    userMessageId: original.userMessageId,
    text: original.text,
    watcherFired: original.watcherFired,
    ...(original.hiddenContext !== undefined
      ? { hiddenContext: original.hiddenContext }
      : {}),
    ...(original.clientUserMessageId !== undefined
      ? { clientUserMessageId: original.clientUserMessageId }
      : {}),
    ...(original.watcherDeliveryId !== undefined
      ? { watcherDeliveryId: original.watcherDeliveryId }
      : {}),
    ...(original.delegationNoticeBatchId !== undefined
      ? { delegationNoticeBatchId: original.delegationNoticeBatchId }
      : {}),
  };
}

/** A stale snapshot from an older writer must never be used to split a row. */
function watcherPartsForMessage(
  message: HostQueuedMessage,
): QueuedWatcherPart[] | undefined {
  if (message.watcherParts) return message.watcherParts;
  const request = message.request;
  const ids = request.consolidatedWatcherUserMessageIds;
  const snapshots = request.watcherPartSnapshots;
  if (
    ids &&
    snapshots &&
    snapshots.length > 0 &&
    isDeepStrictEqual(
      snapshots.map((part) => part.userMessageId),
      ids,
    )
  ) {
    const parts = snapshots.map((part) =>
      watcherPartFromRequest({
        ...request,
        text: part.text,
        watcherFired: { kind: part.kind },
        hiddenContext: part.hiddenContext,
        userMessageId: part.userMessageId,
        clientUserMessageId: part.clientUserMessageId,
        watcherDeliveryId: part.watcherDeliveryId,
        delegationNoticeBatchId: part.delegationNoticeBatchId,
        consolidatedWatcherUserMessageIds: undefined,
        watcherPartSnapshots: undefined,
      }),
    );
    if (
      parts.every((part): part is QueuedWatcherPart => part !== undefined) &&
      parts.filter((part) => part.authority === 'watcher').length <= 1 &&
      parts.find((part) => part.authority === 'watcher')?.request
        .watcherDeliveryId === request.watcherDeliveryId
    ) {
      return parts;
    }
  }
  const part = watcherPartFromRequest(request);
  return part ? [part] : undefined;
}

/**
 * The one test of a held remote row (CAN-7947): a row another computer
 * queued, read back from durable storage, has no live pairing check and its
 * sender can't be re-authorized from a later session. Every path that can
 * claim, send, steer or merge a queued row goes through this; the steer path
 * census lists them.
 */
function isHeldRemoteRow(message: HostQueuedMessage): boolean {
  return message.heldRemote === true;
}

/** The same held delivery once saved: an omitted and an undefined field match. */
export const sameDelivery = (
  saved: ChatSendMessageRequest,
  replay: ChatSendMessageRequest,
): boolean =>
  isDeepStrictEqual(
    JSON.parse(JSON.stringify(saved)),
    JSON.parse(JSON.stringify(replay)),
  );

/**
 * Holds a held delivery's id until its save or cancel settles (CAN-9908). A
 * save and a cancel may hold it at once; a replay waits for every holder.
 */
function lockHostDelivery(entry: ChatQueueEntry, id: string): () => void {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  const locks = (entry.hostDeliveryLocks ??= new Map<
    string,
    Set<Promise<void>>
  >());
  const holders = locks.get(id) ?? new Set<Promise<void>>();
  locks.set(id, holders.add(promise));
  return () => {
    holders.delete(promise);
    if (holders.size === 0 && locks.get(id) === holders) locks.delete(id);
    resolve();
  };
}

function mergeableWatcherParts(
  previous: HostQueuedMessage,
  next: HostQueuedMessage,
  steeringRowId: string | undefined,
  holdsHostDelivery: (request: ChatSendMessageRequest) => boolean,
): QueuedWatcherPart[] | undefined {
  if (
    [previous, next].some(
      (row) =>
        row.id === steeringRowId ||
        holdsHostDelivery(row.request) ||
        row.ordinaryOnly ||
        row.editLocked ||
        row.watcherDeliveryHeld ||
        row.watcherConsolidationBoundary ||
        // A remote send's row carries its own pairing check (CAN-7877): it
        // never merges, so no row ever mixes input under different checks.
        row.canCommit !== undefined ||
        row.runNowGrant !== undefined ||
        isHeldRemoteRow(row),
    ) ||
    previous.origin !== next.origin ||
    previous.requiredAccountProxyConnectionId !==
      next.requiredAccountProxyConnectionId ||
    previous.liveSessionSettings !== next.liveSessionSettings ||
    !isDeepStrictEqual(
      watcherSharedFields(previous.request),
      watcherSharedFields(next.request),
    )
  )
    return undefined;
  const left = watcherPartsForMessage(previous);
  const right = watcherPartsForMessage(next);
  if (!left || !right) return undefined;
  const parts = [...left, ...right];
  const opaque = parts.filter(
    (part) => part.request.consolidatedWatcherUserMessageIds !== undefined,
  );
  // An opaque authority-bearing row cannot prove its composition. An opaque
  // authority-free row behaves like a legacy no-id watcher, never a notice.
  if (opaque.some((part) => part.request.watcherDeliveryId !== undefined))
    return undefined;
  const watchers = parts.filter((part) => part.authority === 'watcher');
  if (
    watchers.length > 1 ||
    (watchers.length === 1 &&
      parts.some((part) => part.authority === 'none' || opaque.includes(part)))
  )
    return undefined;
  return parts;
}

function combinedWatcherRequest(
  request: ChatSendMessageRequest,
  parts: readonly QueuedWatcherPart[],
): ChatSendMessageRequest {
  const watcher = parts.find((part) => part.authority === 'watcher');
  const singleNotice =
    parts.length === 1 && parts[0]?.authority === 'notice'
      ? parts[0]
      : undefined;
  const combined = { ...request };
  // Never inherit a head's identity, including stale snapshots, by spreading it.
  for (const field of WATCHER_IDENTITY_FIELDS) {
    if (field !== 'text' && field !== 'userMessageId') delete combined[field];
  }
  const ids = Array.from(
    new Set(
      parts.flatMap(
        (part) =>
          part.request.consolidatedWatcherUserMessageIds ?? [
            part.userMessageId,
          ],
      ),
    ),
  );
  return {
    ...combined,
    userMessageId: watcher?.userMessageId ?? request.userMessageId,
    text: parts.map(watcherVisibleSummary).join('\n\n'),
    watcherFired: {
      kind: `Multiple watchers fired (${parts.length})`,
      combinedWatchers: parts.map(({ kind, text }) => ({ kind, text })),
    },
    hiddenContext: combinedWatcherHiddenContext(parts),
    consolidatedWatcherUserMessageIds: ids,
    ...(watcher
      ? { watcherDeliveryId: watcher.request.watcherDeliveryId }
      : {}),
    ...(singleNotice
      ? {
          delegationNoticeBatchId: singleNotice.request.delegationNoticeBatchId,
          clientUserMessageId: singleNotice.request.clientUserMessageId,
        }
      : {}),
    ...(parts.every(
      (part) => part.request.consolidatedWatcherUserMessageIds === undefined,
    )
      ? {
          watcherPartSnapshots: parts.map((part) => ({
            userMessageId: part.userMessageId,
            kind: part.kind,
            text: part.text,
            ...(part.request.hiddenContext
              ? { hiddenContext: part.request.hiddenContext }
              : {}),
            ...(part.request.clientUserMessageId !== undefined
              ? { clientUserMessageId: part.request.clientUserMessageId }
              : {}),
            ...(part.request.watcherDeliveryId !== undefined
              ? { watcherDeliveryId: part.request.watcherDeliveryId }
              : {}),
            ...(part.request.delegationNoticeBatchId !== undefined
              ? {
                  delegationNoticeBatchId: part.request.delegationNoticeBatchId,
                }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * Another computer is never shown an internal row (a delegation's delivery),
 * so its actions find none: they answer as for a missing row (CAN-8626).
 */
function hiddenFromPairedCaller(
  message: HostQueuedMessage | undefined,
  canCommit: ChatPairingCheck | undefined,
): boolean {
  return (
    canCommit !== undefined &&
    message !== undefined &&
    isInternalChatRequest(message.request)
  );
}

/**
 * A person's own Cowork, Code worktree or Bot send that asks to steer the
 * turn it names (CAN-8967, CAN-10286, CAN-10287, CAN-8542, CAN-10288).
 */
function isTypedSteerRequest(
  request: ChatSendMessageRequest,
  checkTypedSteerWorkspace?: (projectId: string) => boolean,
): boolean {
  return (
    request.sendWhileRunning === 'steer' &&
    isSteerTurnId(request.steerTurnId) &&
    !isGeneratedInputRequest(request) &&
    !isInternalChatRequest(request) &&
    (request.initiationSource === undefined ||
      request.initiationSource === 'user' ||
      request.initiationSource === 'portal') &&
    !request.agentSent &&
    !request.agentSenderProvenance &&
    request.hiddenContext?.kind !== 'agent-sender-context' &&
    !request.autoResume &&
    !request.resumesInterruptedTurn &&
    ((checkTypedSteerWorkspace?.(request.projectId) ?? false) ||
      isBotProjectId(request.projectId))
  );
}

function canSteerQueuedMessage(
  entry: ChatQueueEntry,
  message: HostQueuedMessage,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): boolean {
  return !(
    (entry.recoveryInFlight && entry.reorderInFlight !== true) ||
    entry.dispatchInFlight ||
    entry.creditHold !== undefined ||
    entry.worktreeSetupHold !== undefined ||
    entry.backgroundWorkHold?.has(message.id) === true ||
    message.ordinaryOnly === true ||
    isHeldRemoteRow(message) ||
    message.editLocked ||
    message.watcherParts ||
    isGeneratedInputRequest(message.request) ||
    message.requiredAccountProxyConnectionId !== undefined ||
    steerBlockedByCapabilityChange(entry, message, turnPhase, deps) ||
    // An ambient Slack message (CAN-9801) runs only as its own restricted
    // turn, never joined to another, and nothing joins a running one.
    isSlackAmbientMessageId(message.request.userMessageId) ||
    isSlackAmbientMessageId(entry.activeTurnUserMessageId) ||
    entry.frozenForDeletion
  );
}

/**
 * Whether the chat's provider session allows deferred tools: the registered
 * session's own setting, which a revived session keeps without a turn-settings
 * overlay, else the overlay's (CAN-8830).
 */

/**
 * The running turn can't take this row because settings changed: the row's
 * own (unknown or mismatched plugin snapshot), or the live session's, which
 * waits to apply new settings at its next turn and refuses every steer
 * (CAN-9876). The row's Steer is then disabled and says why.
 */
function steerBlockedByCapabilityChange(
  entry: ChatQueueEntry,
  message: HostQueuedMessage,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): boolean {
  return (
    turnPhase === 'foreground' &&
    (entry.activePluginSelections === undefined ||
      entry.sessionSteerBlockedReason === 'settings_change' ||
      knownSettingsMismatch(entry, message, deps))
  );
}

/**
 * The row's settings differ from the running turn's known plugin snapshot.
 * An unknown snapshot proves nothing, so it is not a settings change
 * (CAN-7356).
 */
function knownSettingsMismatch(
  entry: ChatQueueEntry,
  message: HostQueuedMessage,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): boolean {
  const normalizedSelections = deps?.normalizePluginSelections?.(
    message.request.pluginSelections,
  );
  return (
    entry.activePluginSelections !== undefined &&
    ((entry.activeGlobalPluginDefaultsRevision !== undefined &&
      entry.currentGlobalPluginDefaultsRevision !==
        entry.activeGlobalPluginDefaultsRevision) ||
      !(
        deps?.pluginSelectionsEqual?.(
          entry.activePluginSelections,
          normalizedSelections,
        ) ?? true
      ) ||
      // A row with deferred tools off never joins a turn that allows them;
      // unknown counts as allowed (CAN-8830).
      (message.request.deferredToolsAllowed === false &&
        entry.activeDeferredToolsAllowed !== false))
  );
}

/**
 * A typed send that can't steer because settings changed: its own (plugins,
 * tools) or the live session's (model, sign-in, routing). It waits for the
 * next turn, where the new settings apply (CAN-7356). Only the live
 * session's reason or a known mismatch says so; an unknown snapshot stays
 * `steer_unavailable`.
 */
function typedSteerSettingsChange(
  entry: ChatQueueEntry,
  message: HostQueuedMessage,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): boolean {
  return (
    entry.sessionSteerBlockedReason === 'settings_change' ||
    (turnPhase === 'foreground' && knownSettingsMismatch(entry, message, deps))
  );
}

function isStaleEntry(
  message: HostQueuedMessage,
  guard?: ChatQueueEntryGuard,
): boolean {
  return (
    guard?.entryRevision !== undefined &&
    (message.revision ?? 1) !== guard.entryRevision
  );
}

/**
 * Why a queued row waits, as live Remote Control session summaries carry it:
 * the reason and, on a held remote row, its sender's name (CAN-7947).
 */
export function queuedMessageWaitingFields(
  view: Pick<
    HostQueuedMessageView,
    'waitingReason' | 'heldRemoteSenderLabel' | 'steerRefusal'
  >,
): Pick<
  HostQueuedMessageView,
  'waitingReason' | 'heldRemoteSenderLabel' | 'steerRefusal'
> {
  return {
    ...(view.steerRefusal ? { steerRefusal: view.steerRefusal } : {}),
    ...(view.waitingReason !== undefined
      ? { waitingReason: view.waitingReason }
      : {}),
    ...(view.heldRemoteSenderLabel
      ? { heldRemoteSenderLabel: view.heldRemoteSenderLabel }
      : {}),
  };
}

/**
 * A refused typed steer says why only while the turn that refused it runs and
 * nothing else holds the row (CAN-9857). Checked here, at read time, so a
 * turn ending or a settings change needs no cleanup.
 */
function shownSteerRefusal(
  message: HostQueuedMessage,
  entry: ChatQueueEntry,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): boolean {
  return (
    message.steerRefusal !== undefined &&
    turnPhase === 'foreground' &&
    message.typedSteerBlockedReason === 'steer_unavailable' &&
    message.request.steerTurnId !== undefined &&
    message.request.steerTurnId === entry.activeTurnUserMessageId &&
    !typedSteerSettingsChange(entry, message, turnPhase, deps) &&
    entry.backgroundWorkHold?.has(message.id) !== true &&
    !isHeldRemoteRow(message)
  );
}

function queuedMessageView(
  message: HostQueuedMessage,
  entry: ChatQueueEntry,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    'pluginSelectionsEqual' | 'normalizePluginSelections'
  >,
): HostQueuedMessageView {
  const autoResume = readAutoResumeMetadata(message.request.autoResume);
  return {
    id: message.id,
    text: message.request.text,
    supersedesUserMessageId: message.request.userMessageId,
    ...(autoResume ? { autoResume } : {}),
    promptSource:
      autoResume ||
      message.request.watcherFired ||
      message.request.initiationSource === 'hook'
        ? 'automated'
        : 'human',
    ...(message.request.fileReferences
      ? { fileReferences: message.request.fileReferences }
      : {}),
    ...(message.request.attachmentPaths
      ? { attachmentPaths: message.request.attachmentPaths }
      : {}),
    ...(message.request.attachmentPromptContexts
      ? { attachmentPromptContexts: message.request.attachmentPromptContexts }
      : {}),
    ...(message.request.inputMode
      ? { inputMode: message.request.inputMode }
      : {}),
    origin: message.origin,
    enqueuedAtMs: message.enqueuedAtMs,
    revision: message.revision ?? 1,
    turnPhase,
    ...(entry.creditHold
      ? {
          retryable: true,
          ...(!entry.creditHold.funded
            ? { retryBlockedReason: 'insufficient_credits' as const }
            : {}),
        }
      : {}),
    ...(message.editLocked === true ? { editLocked: true } : {}),
    // Nothing behind a worktree setup hold may run before the turn it holds.
    ...(entry.worktreeSetupHold !== undefined
      ? { forceLocked: true as const }
      : {}),
    ...(turnPhase === 'foreground' && steersAsGenerated(message.request)
      ? { waitingReason: 'steer_unavailable' }
      : {}),
    ...(turnPhase === 'foreground' && message.typedSteerBlockedReason
      ? {
          waitingReason: typedSteerSettingsChange(
            entry,
            message,
            turnPhase,
            deps,
          )
            ? 'settings_change'
            : message.typedSteerBlockedReason,
        }
      : {}),
    ...(shownSteerRefusal(message, entry, turnPhase, deps)
      ? { steerRefusal: message.steerRefusal }
      : {}),
    ...(canSteerQueuedMessage(entry, message, turnPhase, deps)
      ? { canSteer: true }
      : {}),
    ...(entry.backgroundWorkHold?.has(message.id) === true
      ? {
          waitingReason: 'background_work',
          blockedByBackgroundWork: true,
        }
      : {}),
    ...(steerBlockedByCapabilityChange(entry, message, turnPhase, deps)
      ? { steerBlockedByCapabilityChange: true }
      : {}),
    // Sent from a paired computer before a restart: only a send from this
    // computer releases it (CAN-7947). The name is display-only.
    ...(isHeldRemoteRow(message)
      ? {
          waitingReason: 'remote_held' as const,
          ...(message.request.remoteSenderLabel
            ? { heldRemoteSenderLabel: message.request.remoteSenderLabel }
            : {}),
        }
      : {}),
    ...(message.restartHeldChanges
      ? { restartHeldChanges: message.restartHeldChanges }
      : {}),
    ...(message.request.agentSent
      ? { agentSent: message.request.agentSent }
      : {}),
    ...(message.request.watcherFired
      ? { watcherFired: message.request.watcherFired }
      : {}),
  };
}

function durableQueue(entry: ChatQueueEntry): readonly HostQueuedMessage[] {
  const held = entry.steerPreclaimRow;
  if (!held || entry.queue.includes(held.message)) return entry.queue;
  return [
    ...entry.queue.slice(0, held.index),
    held.message,
    ...entry.queue.slice(held.index),
  ];
}

function isEntryBeingDeleted(entry: ChatQueueEntry): boolean {
  return (
    entry.frozenForDeletion === true || entry.discardedForDeletion === true
  );
}

function hasOrdinarySteerFallback(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'fallback' in error &&
    error.fallback === 'ordinary'
  );
}

/**
 * Whether a dispatched request is an automation run's input: a native
 * automation's own send, or a pipeline step of an automation's run (or its
 * watcher follow-up). Reads host-owned origin fields only, never step
 * inputs. Main's queue and core-daemon's share it (CAN-9910 row 35).
 */
export function isAutomationRunInput(
  request: Pick<
    ChatSendMessageRequest,
    'userMessageId' | 'agentSenderProvenance' | 'nativeAutomationRunInputId'
  >,
): boolean {
  const provenance = request.agentSenderProvenance;
  return (
    (request.nativeAutomationRunInputId !== undefined &&
      request.nativeAutomationRunInputId === request.userMessageId) ||
    (provenance?.acceptedInputId === request.userMessageId &&
      provenance.sender.kind === 'pipeline' &&
      (provenance.sender.automationId !== undefined ||
        ('automationContinuation' in provenance &&
          provenance.automationContinuation === true)))
  );
}

export class ChatQueueService {
  private readonly entries = new Map<string, ChatQueueEntry>();
  /** Normal leases are valid only for the exact entry that issued them. */
  private readonly revivalLeaseEntries = new WeakMap<
    ChatQueueRevivalLease,
    ChatQueueEntry
  >();
  /** An accepted revival that had no entry yet, and can confirm one later. */
  private readonly pendingInertRevivalLeases = new Map<
    string,
    ChatQueueRevivalLease
  >();
  private readonly inertRevivalLeaseEvidence = new WeakMap<
    ChatQueueRevivalLease,
    InertRevivalLeaseEvidence
  >();
  private readonly committedMessageFallbackRetries = new Map<string, number>();
  private readonly editLockAttempts = new WeakMap<HostQueuedMessage, symbol>();
  private readonly editLockOwners = new WeakMap<HostQueuedMessage, string>();
  /** Remote hold saves in flight, by attempt; `closed` once its session ends. */
  private readonly holdSaves = new Map<
    symbol,
    { owner: string; closed?: true }
  >();
  /** Sessions that took holds and haven't ended (CAN-8548). */
  private readonly liveHoldOwners = new Set<string>();
  private readonly editLockSaves = new WeakMap<
    HostQueuedMessage,
    Promise<void>
  >();
  /**
   * A queued request's rewritten copies, each to the caller's own request:
   * the caller's host-only options are keyed by it (CAN-8798). A pending
   * save may still hold the earlier request, so it is never changed.
   */
  private readonly callerRequests = new WeakMap<
    ChatSendMessageRequest,
    ChatSendMessageRequest
  >();
  private readonly activeInputHydrations = new Map<string, number>();
  private readonly generatedSubmissions = new Map<string, Promise<void>>();
  /** Sends that start now or are refused, until admission is final (CAN-8505). */
  private readonly startNowOnlySubmissions =
    new WeakSet<ChatSendMessageRequest>();
  private readonly inputRestorations = new Map<string, Promise<void>>();
  private readonly restartHoldRefreshes = new Map<
    string,
    RestartHoldRefreshState
  >();
  private readonly ownershipHydrations = new Set<string>();
  private ownershipSubscription?: {
    readonly source: ChatQueueOwnershipPort;
    readonly dispose: () => void;
  };
  private startupDrainHeld = false;

  // A true private field, so the minified main bundle shortens every access.
  readonly #dependencies: ChatQueueServiceDependencies;

  public constructor(dependencies: ChatQueueServiceDependencies) {
    this.#dependencies = dependencies;
  }

  #warn(message: string, ...args: unknown[]): void {
    this.#dependencies.logWarn?.(message, ...args);
  }

  /** A host-only delivery: queued and kept, never dispatched (CAN-9908). */
  private readonly holdsHostDelivery = (
    request: ChatSendMessageRequest,
  ): boolean => this.#dependencies.holdsHostDelivery?.(request) === true;

  /** Queue an eligibility reread on the next turn of the configured scheduler. */
  public notifySteeringEligibility(sessionKey: string): void {
    const entry = this.entries.get(sessionKey);
    if (!entry) return;
    this.markSteeringEligibility(entry);
    this.scheduleSteerBlockedReasonRefresh(entry);
  }

  /**
   * Re-reads the session's steer block reason after the notifying change
   * settles, and shows a new one on waiting rows and in the composer
   * (CAN-7356). One read per burst of notifications.
   */
  private scheduleSteerBlockedReasonRefresh(entry: ChatQueueEntry): void {
    if (entry.steerBlockedReasonTimer) return;
    entry.steerBlockedReasonTimer = this.#dependencies.schedule(() => {
      delete entry.steerBlockedReasonTimer;
      if (this.entries.get(chatQueueKey(entry.target)) !== entry) return;
      // Every waiting row's Steer follows the session's reason.
      if (
        this.refreshSessionSteerBlockedReason(entry) &&
        entry.queue.length > 0
      )
        this.broadcastBestEffort(entry.target, entry, false);
      this.publishSessionSteerBlockedReason(entry);
    }, 0);
  }

  /**
   * Writes the session's reason to the runtime unless the runtime already
   * acknowledged it. A host that doesn't steer typed sends writes nothing
   * new and forgets the acknowledgement, because turn boundaries keep
   * replacing the runtime's capabilities meanwhile.
   */
  private publishSessionSteerBlockedReason(entry: ChatQueueEntry): void {
    if (this.#dependencies.typedSteeringEnabled?.() !== true) {
      delete entry.shownSteerBlockedReason;
      return;
    }
    const reason = entry.sessionSteerBlockedReason;
    if (
      entry.shownSteerBlockedReason &&
      entry.shownSteerBlockedReason.reason === reason
    )
      return;
    delete entry.shownSteerBlockedReason;
    void Promise.resolve()
      .then(() => this.#dependencies.publishSteerBlockedReason?.(entry.target))
      .then(() => {
        // A newer reason is written by the notification that brought it,
        // and a host that stopped steering meanwhile leaves nothing
        // acknowledged.
        if (
          entry.sessionSteerBlockedReason === reason &&
          this.#dependencies.typedSteeringEnabled?.() === true
        )
          entry.shownSteerBlockedReason = { reason };
      })
      .catch((error: unknown) => {
        this.#warn(
          '[chat-queue] Could not show a chat session steer block reason:',
          error,
        );
      });
  }

  /** Re-reads the session's steer block reason; true when it changed. */
  private refreshSessionSteerBlockedReason(entry: ChatQueueEntry): boolean {
    let reason: ChatSteerBlockedReason | undefined;
    try {
      reason = this.#dependencies.readSteerBlockedReason?.(entry.target);
    } catch {
      reason = undefined;
    }
    if (entry.sessionSteerBlockedReason === reason) return false;
    if (reason === undefined) delete entry.sessionSteerBlockedReason;
    else entry.sessionSteerBlockedReason = reason;
    return true;
  }

  private hasNativeBackgroundWork(target: ChatQueueTarget): boolean {
    try {
      return this.#dependencies.hasNativeBackgroundWork?.(target) ?? false;
    } catch {
      return false;
    }
  }

  private clearBackgroundWorkHold(
    entry: ChatQueueEntry,
    rowId?: string,
  ): boolean {
    const hold = entry.backgroundWorkHold;
    if (!hold || (rowId !== undefined && !hold.delete(rowId))) return false;
    if (rowId === undefined || hold.size === 0) delete entry.backgroundWorkHold;
    this.clearDrainDecline(entry, 'background-work');
    return true;
  }

  private nextDispatchableRowIndex(entry: ChatQueueEntry): number {
    return entry.queue.findIndex(
      (message) =>
        !message.watcherDeliveryHeld &&
        !isHeldRemoteRow(message) &&
        !this.holdsHostDelivery(message.request) &&
        !entry.backgroundWorkHold?.has(message.id),
    );
  }

  private clearExternalRetryPark(entry: ChatQueueEntry, rowId: string): void {
    if (entry.externalRetryParked === rowId) delete entry.externalRetryParked;
  }

  private isExternalRetryParkActive(entry: ChatQueueEntry): boolean {
    if (entry.externalRetryParked === undefined) return false;
    this.isBackgroundWorkHoldActive(entry.target, entry);
    // A refusal on a later row cannot park an earlier row once it is eligible.
    return (
      entry.queue[this.nextDispatchableRowIndex(entry)]?.id ===
      entry.externalRetryParked
    );
  }

  private isBackgroundWorkHoldActive(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    const hold = entry.backgroundWorkHold;
    if (!hold) return false;
    if (!this.hasNativeBackgroundWork(target)) {
      if (this.clearBackgroundWorkHold(entry))
        this.broadcastBestEffort(target, entry, false);
      return false;
    }
    for (const rowId of hold) {
      if (!entry.queue.some((message) => message.id === rowId))
        this.clearBackgroundWorkHold(entry, rowId);
    }
    // A refusal protects that row's session requirements, not the whole chat.
    // Later input still goes through the same admission and identity checks.
    return hold.size > 0 && this.nextDispatchableRowIndex(entry) < 0;
  }

  private markBackgroundWorkHold(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    rowId: string,
  ): boolean {
    if (
      !this.hasNativeBackgroundWork(target) ||
      !entry.queue.some((message) => message.id === rowId)
    ) {
      return false;
    }
    (entry.backgroundWorkHold ??= new Set()).add(rowId);
    this.clearExternalRetryPark(entry, rowId);
    if (this.nextDispatchableRowIndex(entry) < 0) {
      if (entry.drainTimer !== undefined) {
        clearTimeout(entry.drainTimer);
        delete entry.drainTimer;
      }
      delete entry.drainTimerDueAtMs;
    }
    this.broadcastBestEffort(target, entry, false);
    return true;
  }

  private markSteeringEligibility(entry: ChatQueueEntry): void {
    entry.steeringEligibilityRevision =
      (entry.steeringEligibilityRevision ?? 0) + 1;
    entry.steeringPending = true;
    this.schedulePendingGeneratedSteering(entry);
  }

  private schedulePendingGeneratedSteering(entry: ChatQueueEntry): void {
    if (
      entry.creditHold !== undefined ||
      entry.steeringPending !== true ||
      !entry.queue.some(
        (message) =>
          message.ordinaryOnly !== true &&
          message.beforeCommit === undefined &&
          this.#dependencies.hasBeforeCommitGuard?.(message.request) !== true &&
          !entry.backgroundWorkHold?.has(message.id) &&
          entry.externalRetryParked !== message.id &&
          steersAsGenerated(message.request),
      ) ||
      entry.steeringTimer ||
      entry.recoveryOwner ||
      entry.recoveryInFlight === true ||
      entry.dispatchInFlight === true ||
      entry.reservation !== undefined ||
      entry.steeringInFlight === true ||
      (entry.pendingQueuePersistenceCount ?? 0) > 0 ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      !this.#dependencies.steerQueuedGenerated ||
      this.entries.get(chatQueueKey(entry.target)) !== entry
    ) {
      return;
    }
    entry.steeringTimer = this.#dependencies.schedule(() => {
      delete entry.steeringTimer;
      void this.steerNextQueuedGenerated(entry).catch((error: unknown) => {
        this.#warn(
          '[chat-queue] Automatic watcher steering did not complete:',
          error,
        );
      });
    }, 0);
  }

  /** Queued watcher rows the provider has not refused since eligibility last changed. */
  private untriedQueuedGenerated(entry: ChatQueueEntry): HostQueuedMessage[] {
    const revision = entry.steeringEligibilityRevision ?? 0;
    const untried = entry.queue.filter((candidate) => {
      if (
        candidate.ordinaryOnly === true ||
        candidate.beforeCommit !== undefined ||
        this.#dependencies.hasBeforeCommitGuard?.(candidate.request) === true ||
        isHeldRemoteRow(candidate) ||
        candidate.watcherDeliveryHeld !== undefined ||
        entry.backgroundWorkHold?.has(candidate.id) === true ||
        entry.externalRetryParked === candidate.id ||
        !steersAsGenerated(candidate.request)
      )
        return false;
      const refusedAt = entry.steeringRefusalRevisions?.get(candidate.id);
      return refusedAt === undefined || revision > refusedAt;
    });
    const internalRows = entry.queue.filter((candidate) =>
      isInternalChatRequest(candidate.request),
    );
    if (internalRows.length === 0) return untried;

    // Generated visible rows retain their established watcher/automation
    // behavior. A visible row of any kind otherwise outranks hidden work.
    const visibleGenerated = untried.filter(
      (candidate) => !isInternalChatRequest(candidate.request),
    );
    if (visibleGenerated.length > 0) return visibleGenerated;
    if (
      entry.queue.some((candidate) => !isInternalChatRequest(candidate.request))
    )
      return [];

    // Only the oldest internal row may be automatically steered. A refusal,
    // settings mismatch, or missing capability holds every later delegation.
    const firstInternal = internalRows[0];
    return firstInternal && untried.includes(firstInternal)
      ? [firstInternal]
      : [];
  }

  private async steerNextQueuedGenerated(entry: ChatQueueEntry): Promise<void> {
    if (
      entry.steeringPending !== true ||
      entry.steeringInFlight === true ||
      entry.recoveryOwner ||
      this.entries.get(chatQueueKey(entry.target)) !== entry
    ) {
      return;
    }
    const untried = this.untriedQueuedGenerated(entry);
    if (untried.length === 0) {
      entry.steeringPending = false;
      return;
    }
    // A row the user is editing, or whose settings no longer match the running
    // session, does not hold the rows behind it.
    const message = untried.find((candidate) =>
      this.canStartQueuedGeneratedSteering(entry, candidate),
    );
    if (!message) return;

    const target = entry.target;
    const eligibilityRevision = entry.steeringEligibilityRevision ?? 0;
    const operationEpoch = entry.operationEpoch ?? 0;
    const originalIndex = entry.queue.indexOf(message);
    // The provider is handed the request the row holds now. A change to the
    // row while the attempt runs fails the guard, so a stale request is never
    // claimed in place of the row.
    const steeredRequest = message.request;
    const owner = Symbol('chat-queue-generated-steering');
    entry.recoveryOwner = owner;
    entry.recoveryInFlight = true;
    const wait = this.beginRecoveryWait(
      entry,
      'chat_queue.steer_queued_generated',
      owner,
    );
    entry.steeringInFlight = true;
    entry.steeringRowId = message.id;
    entry.steeringPending = false;
    let claimed = false;
    const canSteerNow = (): boolean =>
      this.canSteerQueuedGeneratedNow(
        target,
        entry,
        message,
        steeredRequest,
        owner,
        operationEpoch,
        claimed,
      );
    const queuedIds = (): string[] =>
      entry.queue
        .filter((candidate) => candidate.id !== message.id)
        .map((candidate) => candidate.id);
    const removeQueuedRow = (): boolean => {
      const index = entry.queue.findIndex(
        (candidate) => candidate.id === message.id,
      );
      if (index < 0) return false;
      entry.queue.splice(index, 1);
      entry.persistedInputIds.add(message.id);
      return true;
    };
    const onClaimed = (): void => {
      if (claimed) return;
      claimed = true;
      entry.claimedQueueRowIds ??= new Set<string>();
      entry.claimedQueueRowIds.add(message.id);
      if (!removeQueuedRow()) return;
      // The durable claim wrote this queue without the candidate. Write it
      // again from the live queue: a queue write computed before the claim
      // and applied after it would otherwise bring the claimed row back for
      // a reload to resend.
      this.broadcastBestEffort(target, entry);
    };
    const refuseUntilEligibilityChanges = (): void => {
      entry.steeringRefusalRevisions ??= new Map<string, number>();
      entry.steeringRefusalRevisions.set(message.id, eligibilityRevision);
    };

    let result: GeneratedSteeringResult | undefined;
    try {
      wait.phase('steer_generated');
      result = await this.#dependencies.steerQueuedGenerated?.(
        steeredRequest,
        message.origin,
        queuedIds,
        canSteerNow,
        onClaimed,
      );
      if (result?.status === 'handled') {
        this.releaseWatcherAuthority(steeredRequest);
        // A durable, already-owned delivery can be reported as handled without
        // a new claim callback. Retire its stale host projection only after
        // that result arrives, never before coordinator settlement.
        if (!claimed && removeQueuedRow()) {
          wait.phase('queue_persistence');
          const persistence = this.broadcast(target, entry);
          if (persistence) await persistence;
        }
      } else {
        refuseUntilEligibilityChanges();
        if (claimed && result?.status === 'requeue') {
          wait.phase('restore_refused_generated');
          await this.restoreRefusedGenerated(
            target,
            entry,
            message,
            originalIndex,
            result.rowId,
            result.epoch,
            result.continuation,
            owner,
            result.watcherDeliveryHeld,
          );
        }
      }
    } catch (error) {
      if (claimed) {
        // Settlement after a durable claim is ambiguous: provider I/O may
        // already have accepted this delivery. A rejected restore ends here
        // too. Either way delivery keeps the input, and it is never turned
        // back into resendable queue input.
        this.#warn(
          '[chat-queue] Watcher delivery settlement failed after its durable claim; retaining delivery ownership:',
          error,
        );
      } else {
        // Nothing was claimed, so the row is still queued. Leave it until
        // eligibility changes instead of trying it again in this pass.
        refuseUntilEligibilityChanges();
        throw error;
      }
    } finally {
      // Its refused steer's restore marker, held until this restore settled.
      void this.#dependencies
        .releaseSteerRestoration?.(target, steeredRequest.userMessageId)
        .catch(() => undefined);
      if (entry.recoveryOwner === owner) {
        delete entry.recoveryOwner;
        entry.recoveryInFlight = false;
      }
      this.finishRecoveryWait(entry, wait);
      entry.steeringInFlight = false;
      delete entry.steeringRowId;
      if (this.entries.get(chatQueueKey(target)) === entry) {
        if (this.getTurnPhase(target, entry) !== 'foreground')
          this.scheduleDrain(target, entry, 0);
        // One trigger covers every queued watcher row: go on to the rows this
        // pass has not tried yet.
        if (this.untriedQueuedGenerated(entry).length > 0)
          entry.steeringPending = true;
        this.schedulePendingGeneratedSteering(entry);
      }
    }
  }

  private canStartQueuedGeneratedSteering(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
  ): boolean {
    const target = entry.target;
    return (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.queue.includes(message) &&
      entry.creditHold === undefined &&
      message.ordinaryOnly !== true &&
      message.beforeCommit === undefined &&
      this.#dependencies.hasBeforeCommitGuard?.(message.request) !== true &&
      !isHeldRemoteRow(message) &&
      message.watcherDeliveryHeld === undefined &&
      !entry.backgroundWorkHold?.has(message.id) &&
      entry.externalRetryParked !== message.id &&
      message.requiredAccountProxyConnectionId === undefined &&
      steersAsGenerated(message.request) &&
      !this.isEffectivelyLocked(message) &&
      entry.dispatchInFlight !== true &&
      entry.recoveryInFlight !== true &&
      entry.reservation === undefined &&
      (entry.pendingQueuePersistenceCount ?? 0) === 0 &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true &&
      entry.authenticationPause === undefined &&
      // Only a running turn can take it. A gate or an accepted prompt alone
      // cannot, and retrying on every wake would loop for as long as it is held.
      this.readTurnActivity(target, entry).hasForegroundProviderWork &&
      !this.awaitsUserDecision(target) &&
      // An overflow row waits for the next turn instead of retrying this one.
      !isCurrentTurnBindingFull(target) &&
      !steerBlockedByCapabilityChange(
        entry,
        message,
        this.getTurnPhase(target, entry),
        this.#dependencies,
      )
    );
  }

  private canSteerQueuedGeneratedNow(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    steeredRequest: ChatSendMessageRequest,
    owner: symbol,
    operationEpoch: number,
    claimed: boolean,
  ): boolean {
    const queued = entry.queue.find((candidate) => candidate.id === message.id);
    // Before the claim the row is still queued and still holds the request the
    // provider is being handed. After it the queue no longer holds the row.
    const rowStateMatches = claimed
      ? queued === undefined
      : queued === message && message.request === steeredRequest;
    return (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.recoveryOwner === owner &&
      entry.recoveryInFlight === true &&
      entry.steeringInFlight === true &&
      entry.reservation === undefined &&
      (entry.operationEpoch ?? 0) === operationEpoch &&
      rowStateMatches &&
      // Until its claim commits, an internal row yields to any visible row
      // or older internal row that is now ahead of it.
      (claimed ||
        !isInternalChatRequest(message.request) ||
        entry.queue[0] === message) &&
      message.ordinaryOnly !== true &&
      !isHeldRemoteRow(message) &&
      message.watcherDeliveryHeld === undefined &&
      !entry.backgroundWorkHold?.has(message.id) &&
      entry.externalRetryParked !== message.id &&
      steersAsGenerated(message.request) &&
      !this.isEffectivelyLocked(message) &&
      entry.dispatchInFlight !== true &&
      (claimed || (entry.pendingQueuePersistenceCount ?? 0) === 0) &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true &&
      entry.authenticationPause === undefined &&
      this.getTurnPhase(target, entry) === 'foreground' &&
      !this.awaitsUserDecision(target) &&
      !steerBlockedByCapabilityChange(
        entry,
        message,
        this.getTurnPhase(target, entry),
        this.#dependencies,
      )
    );
  }

  /**
   * A turn blocked on a question or a tool approval reads steered input only
   * after the person answers, and steered input that is pending when the app
   * quits is left uncertain and never resent. Automatic steering therefore
   * leaves generated input queued for the next turn. The person's own Steer
   * is not gated here.
   */
  private awaitsUserDecision(target: ChatQueueTarget): boolean {
    return this.#dependencies.hasPendingUserDecision?.(target) === true;
  }

  /**
   * Put a watcher row back in the queue after the provider proved it refused
   * the delivery. The delivery ledger decides whether the input may be queued
   * again: it rejects this write once Stop or Interrupt has superseded the
   * delivery, and then the row is taken back out.
   */
  private async restoreRefusedGenerated(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    index: number,
    ledgerRowId: string,
    ledgerEpoch: number,
    continuation: { attemptId: string; epoch: number } | undefined,
    owner: symbol,
    watcherDeliveryHeld?: ChatWatcherHeldOutcome,
  ): Promise<void> {
    if (
      this.entries.get(chatQueueKey(target)) !== entry ||
      entry.recoveryOwner !== owner ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.queue.some((candidate) => candidate.id === message.id)
    ) {
      return;
    }
    if (watcherDeliveryHeld) {
      delete message.ordinaryOnly;
      message.watcherDeliveryHeld = watcherDeliveryHeld;
    } else message.ordinaryOnly = true;
    this.insertQueuedMessage(entry, message, index);
    try {
      const persistence = this.broadcast(target, entry, {
        type: 'restore-input',
        request: message.request,
        rowId: ledgerRowId,
        epoch: ledgerEpoch,
        ...(watcherDeliveryHeld ? {} : { ordinaryOnly: true }),
        ...(continuation ? { continuation } : {}),
      });
      if (persistence) await persistence;
    } catch (error) {
      const restoredIndex = entry.queue.findIndex(
        (candidate) => candidate.id === message.id,
      );
      if (restoredIndex >= 0) entry.queue.splice(restoredIndex, 1);
      this.broadcastBestEffort(target, entry);
      throw error;
    }
    entry.persistedInputIds.add(message.id);
    if (watcherDeliveryHeld) {
      // Restore the ledger claim with its epoch/attempt fence before splitting;
      // a failed or superseded restore must never publish innocent parts.
      this.splitHeldWatcherRow(message, entry);
      await this.persistRestoredQueueUntilDurable(target, entry);
      this.armHeldWatcherRetry(target, entry);
      this.markSteeringEligibility(entry);
    }
  }

  /**
   * `ownTurnUserMessageId` names the turn the calling operation armed the
   * host gate for, so its own gate does not read as another turn's.
   */
  private readTurnActivity(
    target: ChatQueueTarget,
    entry?: ChatQueueEntry,
    operationOwner?: symbol,
    ownTurnUserMessageId?: string,
    unknownBlocks = true,
  ): ReturnType<typeof readChatTurnPhase> {
    const canonical = this.readCanonicalOwnership(target, operationOwner);
    const activity = readChatTurnPhase(
      {
        hasActiveProviderTurn:
          canonical?.providerForeground ??
          this.#dependencies.hasActiveProviderTurn(target),
        hasPendingProviderContinuation:
          canonical === undefined &&
          this.#dependencies.hasPendingProviderContinuation(target),
        hasBackgroundWork:
          this.#dependencies.hasBackgroundWork?.(target) ?? false,
        hostGateArmed:
          entry?.turnActive === true &&
          (ownTurnUserMessageId === undefined ||
            entry.activeTurnUserMessageId !== ownTurnUserMessageId),
        ...(entry?.reservation ? { reservation: entry.reservation } : {}),
      },
      operationOwner,
    );
    // Another D/S owner or unknown ownership closes admission, but it is not
    // provider work: it must never adopt the host gate.
    return canonical !== undefined &&
      (canonical.hostOwned || (canonical.waiting && unknownBlocks)) &&
      activity.turnPhase !== 'foreground'
      ? {
          turnPhase: 'foreground',
          hasForegroundProviderWork: activity.hasForegroundProviderWork,
        }
      : activity;
  }

  private get ownership(): ChatQueueOwnershipPort | undefined {
    return this.#dependencies.ownership;
  }

  /**
   * What canonical ownership says about admission. Provider foreground is
   * receipt or committed `current` or unacknowledged lifecycle; host owners
   * are other D/S owners; unknown or loading knowledge waits and starts a read.
   * shortcut: with no state service bound there is no canonical state, so the
   * provider inputs decide (undefined); production always binds one.
   */
  private readCanonicalOwnership(
    target: ChatQueueTarget,
    callerToken: symbol | undefined,
  ):
    | { providerForeground: boolean; hostOwned: boolean; waiting: boolean }
    | undefined {
    const ownership = this.ownership;
    if (!ownership?.isBound()) return undefined;
    this.subscribeToOwnership(ownership);
    const scope = chatTurnScope(target);
    const verdict = evaluateTurnAdmission({
      ...ownership.getSnapshot(scope),
      ...(callerToken ? { callerToken } : {}),
    });
    if (verdict.kind === 'wait') {
      this.requestOwnershipHydration(scope);
      return { providerForeground: false, hostOwned: false, waiting: true };
    }
    const blockers = verdict.kind === 'blocked' ? verdict.blockers : [];
    return {
      providerForeground: blockers.some(
        (blocker) => blocker.kind !== 'dispatch' && blocker.kind !== 'stop',
      ),
      hostOwned: blockers.some(
        (blocker) => blocker.kind === 'dispatch' || blocker.kind === 'stop',
      ),
      waiting: false,
    };
  }

  /**
   * Follow canonical settlement: release a gate adopted from canonical
   * provider evidence once that evidence settles, and re-drain as soon as
   * ownership admits a queued row.
   */
  private subscribeToOwnership(ownership: ChatQueueOwnershipPort): void {
    if (this.ownershipSubscription?.source === ownership) return;
    this.ownershipSubscription?.dispose();
    const dispose = ownership.subscribe((snapshot) => {
      const entry = this.entries.get(chatQueueKey(snapshot.scope));
      if (!entry) return;
      const verdict = evaluateTurnAdmission(snapshot);
      const providerSettled =
        verdict.kind === 'allow' ||
        (verdict.kind === 'blocked' &&
          verdict.blockers.every(
            (blocker) => blocker.kind === 'dispatch' || blocker.kind === 'stop',
          ));
      if (
        providerSettled &&
        entry.turnActive &&
        entry.queueGateSource === 'adopted-provider-activity' &&
        entry.activeTurnUserMessageId === undefined
      ) {
        this.releaseTurnGate(entry);
        this.broadcastBestEffort(entry.target, entry);
      }
      if (entry.queue.length === 0) return;
      if (verdict.kind === 'allow') this.scheduleDrain(entry.target, entry, 0);
      // A drain that stood down on unknown ownership waits for this read.
      else if (verdict.kind === 'wait')
        this.requestOwnershipHydration(entry.target);
      // Retries no refused row: the eligibility revision is unchanged.
      else if (!providerSettled) this.schedulePendingGeneratedSteering(entry);
    });
    this.ownershipSubscription = { source: ownership, dispose };
  }

  private requestOwnershipHydration(scope: ChatQueueTarget): void {
    const ownership = this.ownership;
    const key = chatQueueKey(scope);
    if (!ownership || this.ownershipHydrations.has(key)) return;
    this.ownershipHydrations.add(key);
    void this.hydrateOwnership(scope).finally(() => {
      this.ownershipHydrations.delete(key);
      // A failed or superseded read stays unknown, so admission stays closed;
      // retry.
      const entry = this.entries.get(key);
      if (
        entry &&
        entry.queue.length > 0 &&
        this.needsOwnershipHydration(scope)
      )
        this.scheduleDrain(entry.target, entry, OWNERSHIP_HYDRATION_RETRY_MS);
    });
  }

  /** Whether an admission must first learn this chat's canonical ownership. */
  private needsOwnershipHydration(target: ChatQueueTarget): boolean {
    const ownership = this.ownership;
    return (
      ownership?.isBound() === true &&
      ownership.getSnapshot(chatTurnScope(target)).knowledge !== 'known'
    );
  }

  /** Learn canonical ownership before an admission decision; never throws. */
  private async hydrateOwnership(target: ChatQueueTarget): Promise<void> {
    try {
      await this.ownership?.hydrate(chatTurnScope(target));
    } catch {
      // Unknown knowledge keeps admission closed at the next read.
    }
  }

  /**
   * Ordinary admission for a host dispatch with no queue row (a direct
   * launcher, Resume, the standalone direct path; contracts §6): install its
   * D and issue its capability, or return undefined while admission is
   * blocked. The caller hands the capability to the final dispatcher, then
   * reports `handedOff`, or releases D when that dispatch does not start.
   */
  public async admitDirectDispatch(
    target: ChatQueueTarget,
    userMessageId: string,
    holderId?: string,
  ): Promise<ChatDirectDispatchAdmission | undefined> {
    if (this.needsOwnershipHydration(target))
      await this.hydrateOwnership(target);
    const ownership = this.ownership;
    const entry = this.getOrCreateEntry(target);
    // Only the continuation a hold was taken for passes it, so it does not
    // queue behind its own hold; every other dispatch stays blocked by it.
    const hold =
      holderId !== undefined && entry.directDispatchHold?.holderId === holderId
        ? entry.directDispatchHold
        : undefined;
    if (
      ownership?.isBound() &&
      evaluateTurnAdmission({
        ...ownership.getSnapshot(chatTurnScope(target)),
        ...(hold ? { callerToken: hold.token } : {}),
      }).kind !== 'allow'
    )
      return undefined;
    if (hold) this.releaseDirectDispatchHold(target, hold.holderId);
    const token = Symbol('chat-queue-direct-dispatch');
    const authorization = this.registerDispatchOwner(
      target,
      entry,
      token,
      userMessageId,
      undefined,
      true,
    );
    let released = false;
    return {
      authorization,
      release: (): void => {
        if (released) return;
        released = true;
        if (authorization)
          (
            this.#dependencies.authorization ?? getChatDispatchAuthorization()
          ).revoke(authorization);
        this.removeDispatchOwners(target, entry, { token });
      },
      handedOff: (): void => {
        if (released) return;
        this.markDispatchHandedOff(entry, token);
        this.gateHandedOffDispatch(target, entry);
        if (entry.queue.length === 0) return;
        this.broadcastBestEffort(target, entry, false);
        this.markSteeringEligibility(entry);
      },
    };
  }

  /**
   * Admission for a continuation whose predecessor may still be settling (its
   * end commits after the reload asks to continue): wait for canonical
   * ownership to admit it, or return undefined once `signal` aborts.
   */
  public async admitDirectDispatchWhenAllowed(
    target: ChatQueueTarget,
    userMessageId: string,
    signal: AbortSignal,
    holderId?: string,
  ): Promise<ChatDirectDispatchAdmission | undefined> {
    const key = chatQueueKey(target);
    while (!signal.aborted) {
      let stopWaiting: (() => void) | undefined;
      // Subscribe before checking, so a change between the two still wakes.
      const changed = new Promise<void>((resolve) => {
        const dispose = this.ownership?.subscribe((snapshot) => {
          if (chatQueueKey(snapshot.scope) === key) resolve();
        });
        const onAbort = (): void => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        stopWaiting = (): void => {
          dispose?.();
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
      });
      try {
        const admission = await this.admitDirectDispatch(
          target,
          userMessageId,
          holderId,
        );
        if (admission) {
          if (signal.aborted) {
            admission.release();
            return undefined;
          }
          return admission;
        }
        // A failed ownership read already resolved `changed`; retry it on a
        // delay rather than at once.
        if (this.needsOwnershipHydration(target))
          await this.delayUnlessAborted(OWNERSHIP_HYDRATION_RETRY_MS, signal);
        else await changed;
      } finally {
        stopWaiting?.();
      }
    }
    return undefined;
  }

  /** {@link runAdmittedDirectDispatch} for this queue. */
  public async runDirectDispatch(
    target: ChatQueueTarget,
    userMessageId: string,
    run: (
      authorization: AuthorizedChatDispatch | undefined,
    ) => Promise<boolean>,
  ): Promise<void> {
    const admission = await this.admitDirectDispatch(target, userMessageId);
    if (!admission) throw new Error('Another turn owns this chat.');
    let started = false;
    try {
      started = await run(admission.authorization);
    } finally {
      if (started) admission.handedOff();
      else admission.release();
    }
  }

  /**
   * Hold admission for a continuation its holder admits later (a
   * deferred-tools reload, from its interruption): a D with no message, so
   * the predecessor's end cannot admit another send first. Idempotent.
   */
  public holdDirectDispatch(target: ChatQueueTarget, holderId: string): void {
    const entry = this.getOrCreateEntry(target);
    const held = entry.directDispatchHold;
    // An untagged Stop releases every D, this hold included.
    if (
      held?.holderId === holderId &&
      entry.dispatchOwners?.some((owner) => owner.token === held.token)
    )
      return;
    if (held) this.releaseDirectDispatchHold(target, held.holderId);
    const token = Symbol('chat-queue-direct-dispatch-hold');
    entry.directDispatchHold = { token, holderId };
    this.registerDispatchOwner(target, entry, token, undefined);
  }

  public releaseDirectDispatchHold(
    target: ChatQueueTarget,
    holderId: string,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    const hold = entry?.directDispatchHold;
    if (!entry || hold?.holderId !== holderId) return;
    delete entry.directDispatchHold;
    this.removeDispatchOwners(target, entry, { token: hold.token });
  }

  private delayUnlessAborted(
    delayMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const onAbort = (): void => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      this.#dependencies.schedule(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
    });
  }

  /**
   * Publish an acquired dispatch as a canonical D owner (which also holds
   * wake) and issue its dispatch capability.
   */
  private registerDispatchOwner(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    token: symbol,
    userMessageId: string | undefined,
    /** A queued remote row's pairing check (CAN-7877), held to the commit. */
    canDispatch?: ChatPairingCheck,
    direct?: true,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): AuthorizedChatDispatch | undefined {
    const ownership = this.ownership;
    if (!ownership?.isBound()) return undefined;
    const scope = chatTurnScope(target);
    const record = ownership.registerDispatchOwner(scope, {
      token,
      ...(userMessageId ? { userMessageId } : {}),
    });
    entry.dispatchOwners = [
      ...(entry.dispatchOwners ?? []),
      {
        token,
        operationEpoch: record.operationEpoch,
        ...(userMessageId ? { userMessageId } : {}),
        ...(direct ? { direct } : {}),
      },
    ];
    if (!userMessageId) return undefined;
    return (
      this.#dependencies.authorization ?? getChatDispatchAuthorization()
    ).issue(
      scope,
      { ...record, kind: 'dispatch', userMessageId },
      canDispatch,
      beforeCommit,
    );
  }

  /**
   * Apply a dispatcher's explicit outcome. Acceptance keeps D for its start;
   * a refusal (already committed by the dispatcher) or a hand-back retires it.
   * Returns false when D must be released, 'held' when a durable launch
   * keeps it unsettled (D3); rethrows an undispatched failure.
   */
  private async applyDispatchOutcome(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    dispatchOwner: symbol,
    outcome: ChatDispatchOutcome,
    authorization: AuthorizedChatDispatch | undefined,
    handBack: (committedRowId?: string) => Promise<void>,
  ): Promise<boolean | 'held'> {
    const owner = entry.dispatchOwners?.find(
      (candidate) => candidate.token === dispatchOwner,
    );
    const action = getChatDispatchOutcomeAction(
      outcome,
      owner && { token: owner.token, operationEpoch: owner.operationEpoch },
    );
    if (action.kind === 'ignore-stale') return true;
    if (
      action.kind !== 'retain-accepted-start' &&
      action.kind !== 'retain-held' &&
      authorization
    )
      (
        this.#dependencies.authorization ?? getChatDispatchAuthorization()
      ).revoke(authorization);
    switch (action.kind) {
      case 'retain-accepted-start':
      case 'retain-for-reconciliation':
      case 'settle-captured-turn':
        return true;
      case 'retain-held':
        return 'held';
      case 'recover-undispatched':
        throw action.error;
      case 'durable-hand-back':
        // FIFO hand-back: the row returns first, durably, before D releases.
        this.releaseTurnGate(entry);
        await handBack(action.committedRowId);
        return false;
      case 'retire-after-refusal-commit':
        this.releaseTurnGate(entry);
        this.broadcastBestEffort(target, entry);
        return false;
    }
  }

  /** Release D owners: one token, one root's, or (untagged) every one. */
  private removeDispatchOwners(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    match: { token: symbol } | { userMessageId?: string },
  ): void {
    const owners = entry.dispatchOwners;
    if (!owners?.length) return;
    const released = owners.filter((owner) =>
      'token' in match
        ? owner.token === match.token
        : match.userMessageId === undefined ||
          owner.userMessageId === match.userMessageId,
    );
    if (released.length === 0) return;
    entry.dispatchOwners = owners.filter((owner) => !released.includes(owner));
    const scope = chatTurnScope(target);
    for (const owner of released)
      this.ownership?.removeDispatchOwner(
        scope,
        owner.token,
        owner.operationEpoch,
      );
  }

  private getTurnPhase(
    target: ChatQueueTarget,
    entry?: ChatQueueEntry,
    operationOwner?: symbol,
  ): ChatTurnPhase {
    return this.readTurnActivity(target, entry, operationOwner).turnPhase;
  }

  private armTurnGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    source: QueueGateSource,
    turnUserMessageId?: string,
    options: {
      preserveRevivalLease?: boolean;
      advanceOperationEpoch?: boolean;
    } = {},
  ): void {
    const pendingInertLease = this.pendingInertRevivalLeases.get(
      chatQueueKey(target),
    );
    // Adopting provider activity without a root is not a new owner; only a
    // gate armed for a different root supersedes a pending inert lease.
    if (
      pendingInertLease &&
      turnUserMessageId !== undefined &&
      pendingInertLease.rootId !== turnUserMessageId
    ) {
      this.pendingInertRevivalLeases.delete(chatQueueKey(target));
    }
    if (options.preserveRevivalLease !== true) {
      // A regular queue operation that changes the gate supersedes a revival
      // lease. Advance the existing operation epoch only when there was a
      // revival owner to invalidate, so unrelated recovery/steering captures
      // keep their established epoch behavior.
      if (
        options.advanceOperationEpoch ??
        entry.revivalLeaseRootId !== undefined
      ) {
        entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
      }
      delete entry.revivalLeaseRootId;
      delete entry.revivalTerminalReleaseRootId;
    }
    entry.turnActive = true;
    // Adopting activity without a root cannot prove a successor has started.
    // Only a confirmed revival can reuse the previous dispatch's origin.
    if (
      turnUserMessageId !== undefined &&
      (source !== 'revived-root' ||
        entry.automationInputId !== turnUserMessageId)
    ) {
      delete entry.automationInputId;
    }
    if (turnUserMessageId === undefined) {
      delete entry.activeTurnUserMessageId;
    } else {
      entry.activeTurnUserMessageId = turnUserMessageId;
    }
    entry.queueGateSource = source;
    // While bound, provider activity comes only from canonical ownership.
    if (source === 'adopted-provider-activity' && this.ownership?.isBound())
      entry.gateFromCanonical = true;
    else delete entry.gateFromCanonical;
    entry.queueGateArmedAtMs = this.#dependencies.now();
    // A new arm supersedes any async check captured for the previous gate.
    delete entry.gateReconcileOwner;
    this.scheduleStaleGateReconciliation(
      target,
      entry,
      QUEUE_GATE_STALE_RECONCILE_MS,
    );
  }

  private clearGateReconciliationTimer(entry: ChatQueueEntry): void {
    if (entry.gateReconcileTimer !== undefined) {
      clearTimeout(entry.gateReconcileTimer);
      delete entry.gateReconcileTimer;
    }
    delete entry.gateReconcileTimerOwner;
  }

  private releaseTurnGate(
    entry: ChatQueueEntry,
    {
      terminalRootId,
      preserveAutomationInput = false,
    }: { terminalRootId?: string; preserveAutomationInput?: boolean } = {},
  ): void {
    const key = chatQueueKey(entry.target);
    const pendingInertLease = this.pendingInertRevivalLeases.get(key);
    // An inert lease is superseded only when its own root's gate is released
    // by something other than that root's terminal (an untagged Stop, say).
    if (
      pendingInertLease &&
      entry.activeTurnUserMessageId === pendingInertLease.rootId &&
      terminalRootId !== pendingInertLease.rootId
    ) {
      this.pendingInertRevivalLeases.delete(key);
    }
    const releasedByOwnTerminal =
      terminalRootId !== undefined &&
      entry.revivalLeaseRootId === terminalRootId &&
      (entry.activeTurnUserMessageId === terminalRootId ||
        entry.revivalTerminalReleaseRootId === terminalRootId);
    if (releasedByOwnTerminal) {
      entry.revivalTerminalReleaseRootId = terminalRootId;
    } else {
      // Only an accepted revival owns this lease epoch. Normal terminal and
      // recovery releases do not perturb unrelated operation captures.
      if (entry.revivalLeaseRootId !== undefined) {
        entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
      }
      delete entry.revivalLeaseRootId;
      delete entry.revivalTerminalReleaseRootId;
    }
    entry.turnActive = false;
    if (!preserveAutomationInput) delete entry.automationInputId;
    delete entry.activeTurnUserMessageId;
    delete entry.gateFromCanonical;
    delete entry.queueGateSource;
    delete entry.queueGateArmedAtMs;
    delete entry.gateReconcileOwner;
    this.clearGateReconciliationTimer(entry);
    this.gateHandedOffDispatch(entry.target, entry);
  }

  /**
   * Arm the gate a handed-off direct prompt waits behind, so the stale-gate
   * check can end it once its session is gone (CAN-9965). Runs at the hand-off
   * and whenever a gate is released: a rolled-back revival, or another root's
   * gate. A release meant for this prompt removed its D first.
   */
  private gateHandedOffDispatch(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    if (
      entry.turnActive ||
      entry.discardedForDeletion === true ||
      this.entries.get(chatQueueKey(target)) !== entry
    )
      return;
    const owner = this.unstartedDirectOwner(target, entry);
    if (owner?.handedOff !== true || owner.userMessageId === undefined) return;
    const { automationInputId } = entry;
    this.armTurnGate(target, entry, 'immediate-dispatch', owner.userMessageId);
    // The same prompt keeps its origin: an unattended run stays one.
    if (automationInputId === owner.userMessageId)
      entry.automationInputId = automationInputId;
    this.readActiveProviderSettings(target, entry);
  }

  /** The settings the live session runs with, which steering compares. */
  private readActiveProviderSettings(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    entry.currentGlobalPluginDefaultsRevision =
      this.#dependencies.getCurrentPluginDefaultsRevision?.(target);
    entry.activePluginSelections =
      this.#dependencies.getActiveProviderPluginSelections?.(target) ??
      entry.activePluginSelections;
    // Never the stopped turn's: unknown counts as allowed (CAN-8830).
    entry.activeDeferredToolsAllowed =
      this.#dependencies.getActiveProviderDeferredToolsAllowed?.(target);
    entry.activeGlobalPluginDefaultsRevision =
      this.#dependencies.getActiveProviderPluginDefaultsRevision?.(target) ??
      entry.activeGlobalPluginDefaultsRevision;
  }

  /**
   * Release a gate without its turn's terminal, and its root's D with it. With
   * the gate gone only that terminal could retire the D, and a dead prompt has
   * none: the chat could never send again (CAN-9955).
   */
  private retireTurnGate(entry: ChatQueueEntry): void {
    const rootId = entry.activeTurnUserMessageId;
    if (rootId !== undefined)
      this.removeDispatchOwners(entry.target, entry, { userMessageId: rootId });
    this.releaseTurnGate(entry);
  }

  /** The D owners not yet bound to a turn. */
  private unstartedDispatchOwners(
    target: ChatQueueTarget,
  ): readonly TurnOwnershipRecord[] {
    const ownership = this.ownership;
    if (!ownership?.isBound()) return [];
    return ownership
      .getSnapshot(chatTurnScope(target))
      .dispatchOwners.filter((owner) => owner.reason === 'awaiting-start');
  }

  /** The direct D (of one root) that no committed turn names yet. */
  private unstartedDirectOwner(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    rootId?: string,
  ): NonNullable<ChatQueueEntry['dispatchOwners']>[number] | undefined {
    const direct = entry.dispatchOwners?.filter(
      (owner) =>
        owner.direct === true &&
        (rootId === undefined || owner.userMessageId === rootId),
    );
    if (!direct?.length) return undefined;
    const unstarted = this.unstartedDispatchOwners(target);
    return direct.find((owner) =>
      unstarted.some((record) => record.token === owner.token),
    );
  }

  /**
   * Whether a root without its terminal is settled as cancelled. A hook, GitHub
   * or rebase prompt shows no open turn until its first provider event, and
   * would otherwise end without a trace (CAN-9965).
   */
  private needsCancelledSettlement(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    rootId: string,
    canonicalTurnOpen: boolean,
  ): boolean {
    return (
      canonicalTurnOpen ||
      this.unstartedDirectOwner(target, entry, rootId) !== undefined
    );
  }

  /** Whether an accepted prompt could still start, so it keeps its gate. */
  private awaitsLiveDispatchStart(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    return (
      this.unstartedDispatchOwners(target).length > 0 &&
      this.holdsLiveDispatchOwner(target, entry)
    );
  }

  /**
   * Before Send now releases an idle gate, durably cancel a root that was
   * accepted and can no longer start. False keeps the gate, for its terminal or
   * the stale-gate check to release.
   */
  private async settleDeadRoot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const rootId = entry.activeTurnUserMessageId;
    if (
      rootId === undefined ||
      !this.unstartedDispatchOwners(target).some(
        (owner) => owner.userMessageId === rootId,
      )
    )
      return true;
    const stillDead = (): boolean =>
      isCurrent() &&
      entry.turnActive &&
      entry.activeTurnUserMessageId === rootId &&
      !this.awaitsLiveDispatchStart(target, entry) &&
      !this.readTurnActivity(target, entry).hasForegroundProviderWork;
    try {
      // A start or terminal already received decides before this does.
      await this.#dependencies.drainProviderEvents?.(target);
      if (!stillDead()) return false;
      const open =
        (await this.#dependencies.isCanonicalTurnOpen?.(target, rootId)) ??
        true;
      if (!stillDead()) return false;
      if (this.needsCancelledSettlement(target, entry, rootId, open))
        await this.#dependencies.settleCancelledTurn(target, rootId);
    } catch (error) {
      this.#warn(
        '[chat-queue] Could not settle an unstarted turn before forced dispatch:',
        error,
      );
      return false;
    }
    return stillDead();
  }

  private scheduleStaleGateReconciliation(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    delayMs: number,
  ): void {
    if (
      !entry.turnActive ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      this.entries.get(chatQueueKey(target)) !== entry
    ) {
      this.clearGateReconciliationTimer(entry);
      return;
    }
    this.clearGateReconciliationTimer(entry);
    const timerOwner = Symbol('chat-queue-stale-gate-timer');
    entry.gateReconcileTimerOwner = timerOwner;
    const timer = this.#dependencies.schedule(
      (): void => {
        if (entry.gateReconcileTimerOwner !== timerOwner) return;
        delete entry.gateReconcileTimer;
        delete entry.gateReconcileTimerOwner;
        if (
          this.entries.get(chatQueueKey(target)) !== entry ||
          entry.frozenForDeletion === true ||
          entry.discardedForDeletion === true
        ) {
          return;
        }
        void this.reconcileStaleTurnGate(target, entry);
      },
      Math.max(0, delayMs),
    );
    if (
      typeof timer === 'object' &&
      timer !== null &&
      'unref' in timer &&
      typeof timer.unref === 'function'
    ) {
      timer.unref();
    }
    entry.gateReconcileTimer = timer;
  }

  private hasStaleGateBlocker(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    reconcileOwner?: symbol,
  ): boolean {
    const sessionKey = buildChatSessionKey(
      target.projectId,
      target.worktreeId,
      target.chatId,
    );
    const evidence = this.#dependencies.getCodexTurnEvidence?.(sessionKey);
    return (
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      entry.dispatchInFlight ||
      (entry.recoveryInFlight &&
        (reconcileOwner === undefined ||
          entry.recoveryOwner !== reconcileOwner)) ||
      entry.reservation !== undefined ||
      // Provider idle and elapsed time never release an accepted, unstarted D;
      // only the end of the session that took its prompt does (CAN-9948).
      this.holdsLiveDispatchOwner(target, entry) ||
      this.#dependencies.hasPendingUserDecision?.(target) === true ||
      evidence?.holdsTurn === true ||
      evidence?.terminal !== undefined ||
      this.readTurnActivity(target, entry).hasForegroundProviderWork
    );
  }

  /**
   * A D blocks stale-gate release unless it is the gate root's own handed-off
   * prompt and no provider session remains that could ever start it.
   */
  private holdsLiveDispatchOwner(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    const held = this.ownership
      ?.getSnapshot(chatTurnScope(target))
      .dispatchOwners.map((owner) => owner.token);
    // A direct D that ownership let go of started: its turn decides from there,
    // so a lost terminal cannot hold the gate for the session's life.
    const owners = (entry.dispatchOwners ?? []).filter(
      (owner) => owner.direct !== true || held?.includes(owner.token) === true,
    );
    if (owners.length === 0) return false;
    const rootId = entry.activeTurnUserMessageId;
    if (
      rootId === undefined ||
      !this.#dependencies.hasLiveProviderSession ||
      owners.some(
        (owner) => owner.userMessageId !== rootId || owner.handedOff !== true,
      )
    )
      return true;
    try {
      return this.#dependencies.hasLiveProviderSession(target);
    } catch {
      // An unreadable session registry is not evidence the prompt died.
      return true;
    }
  }

  private markDispatchHandedOff(entry: ChatQueueEntry, token: symbol): void {
    entry.dispatchOwners = entry.dispatchOwners?.map((owner) =>
      owner.token === token ? { ...owner, handedOff: true } : owner,
    );
  }

  private async reconcileStaleTurnGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): Promise<void> {
    const key = chatQueueKey(target);
    const source = entry.queueGateSource;
    const armedAtMs = entry.queueGateArmedAtMs;
    if (!entry.turnActive || source === undefined || armedAtMs === undefined) {
      return;
    }
    if (this.entries.get(key) !== entry) return;

    const ageMs = Math.max(0, this.#dependencies.now() - armedAtMs);
    if (ageMs < QUEUE_GATE_STALE_RECONCILE_MS) {
      this.scheduleStaleGateReconciliation(
        target,
        entry,
        QUEUE_GATE_STALE_RECONCILE_MS - ageMs,
      );
      return;
    }

    if (entry.gateReconcileOwner !== undefined) {
      // Keep the one-shot alive while a prior check waits for its finite event
      // barrier. It will re-check after that owner settles without overlapping
      // another canonical settlement attempt.
      this.scheduleStaleGateReconciliation(
        target,
        entry,
        QUEUE_GATE_STALE_RECONCILE_MS,
      );
      return;
    }

    if (this.hasStaleGateBlocker(target, entry)) {
      this.scheduleStaleGateReconciliation(
        target,
        entry,
        QUEUE_GATE_STALE_RECONCILE_MS,
      );
      return;
    }

    const reconcileOwner = Symbol('chat-queue-stale-gate-reconcile');
    const operationEpoch = entry.operationEpoch ?? 0;
    const turnUserMessageId = entry.activeTurnUserMessageId;
    entry.gateReconcileOwner = reconcileOwner;
    const wait = this.beginRecoveryWait(
      entry,
      'chat_queue.stale_gate_reconcile',
      reconcileOwner,
      {
        claim: false,
        gateAgeMs: () => Math.max(0, this.#dependencies.now() - armedAtMs),
      },
    );
    const stillOwnsGateToken = (): boolean =>
      this.entries.get(key) === entry &&
      entry.turnActive &&
      (entry.operationEpoch ?? 0) === operationEpoch &&
      entry.activeTurnUserMessageId === turnUserMessageId &&
      entry.queueGateSource === source &&
      entry.queueGateArmedAtMs === armedAtMs &&
      entry.gateReconcileOwner === reconcileOwner;
    const stillOwnsGate = (): boolean =>
      stillOwnsGateToken() &&
      entry.recoveryOwner === reconcileOwner &&
      entry.recoveryInFlight === true;

    // Keep a one-shot pending if any awaited check proves inconclusive or the
    // event barrier is still settling. A successful release clears it.
    this.scheduleStaleGateReconciliation(
      target,
      entry,
      QUEUE_GATE_STALE_RECONCILE_MS,
    );

    try {
      try {
        // Do not release a gate or dispatch a replacement across events already
        // received for this chat. This dependency is a finite received-event
        // barrier; it deliberately has no timeout or bypass. The armed gate
        // holds dispatches back while it settles, so the recovery reservation
        // is claimed only after it: a real terminal in this backlog releases
        // the gate and ends the check without delaying the next send.
        wait.phase('provider_events');
        await this.#dependencies.drainProviderEvents?.(target);
      } catch (error) {
        if (stillOwnsGateToken()) {
          this.#warn(
            '[chat-queue] Could not settle provider events before stale gate reconciliation:',
            error,
          );
          const retryAtMs = this.#dependencies.now() + QUEUE_DRAIN_RETRY_MS;
          this.scheduleStaleGateReconciliation(
            target,
            entry,
            QUEUE_DRAIN_RETRY_MS,
          );
          if (entry.queue.length > 0) {
            this.recordDrainDecline(
              target,
              entry,
              'backlog-wait-failed',
              undefined,
              false,
              retryAtMs,
            );
          }
        }
        return;
      }
      // Revalidate after every await: an event can revive the same root (with
      // a new operation epoch), replace its owner, release the gate, or remove
      // this entry while the barrier is settling.
      if (!stillOwnsGateToken()) return;
      this.clearDrainDecline(entry, 'backlog-wait-failed');
      // Claim the per-chat recovery reservation used by Codex recovery and
      // queue mutations before canonical settlement; any in-flight reservation
      // blocks the check first. The gate token only invalidates this
      // reconciliation's result; the reservation keeps a competing recovery or
      // dispatch out while settlement is pending.
      if (this.hasStaleGateBlocker(target, entry)) return;
      entry.recoveryOwner = reconcileOwner;
      entry.recoveryInFlight = true;
      entry.recoveryWait = wait;
      wait.claim();

      if (turnUserMessageId !== undefined) {
        // An absent optional reader is not evidence that the canonical turn is
        // closed. Match Codex recovery: conservatively assume open and require
        // durable synthetic settlement before releasing a message-owned gate.
        let canonicalTurnOpen = true;
        if (this.#dependencies.isCanonicalTurnOpen) {
          try {
            wait.phase('canonical_turn');
            canonicalTurnOpen = await this.#dependencies.isCanonicalTurnOpen(
              target,
              turnUserMessageId,
            );
          } catch (error) {
            if (stillOwnsGate()) {
              this.#warn(
                '[chat-queue] Could not check canonical turn before stale gate reconciliation:',
                error,
              );
            }
            return;
          }
          if (!stillOwnsGate()) return;
          if (this.hasStaleGateBlocker(target, entry, reconcileOwner)) return;
        }
        if (
          this.needsCancelledSettlement(
            target,
            entry,
            turnUserMessageId,
            canonicalTurnOpen,
          )
        ) {
          try {
            // A message-owned canonical turn must be closed durably before its
            // host gate can be released. A rejected settlement leaves it gated.
            wait.phase('settle_cancelled_turn');
            await this.#dependencies.settleCancelledTurn(
              target,
              turnUserMessageId,
            );
          } catch (error) {
            if (stillOwnsGate()) {
              this.#warn(
                '[chat-queue] Could not durably settle canonical turn before stale gate release:',
                error,
              );
            }
            return;
          }
          if (!stillOwnsGate()) return;
          if (this.hasStaleGateBlocker(target, entry, reconcileOwner)) return;
        }
      }

      if (!stillOwnsGate()) return;
      if (this.hasStaleGateBlocker(target, entry, reconcileOwner)) return;
      const currentAgeMs = Math.max(0, this.#dependencies.now() - armedAtMs);
      if (currentAgeMs < QUEUE_GATE_STALE_RECONCILE_MS) return;

      // Past the blocker check, any D left is the root's own prompt whose
      // session ended; retire it after settlement, as its terminal would.
      this.retireTurnGate(entry);
      this.recordStaleGateRelease(
        target,
        source,
        turnUserMessageId,
        currentAgeMs,
      );
      this.broadcastBestEffort(target, entry);
      if (entry.queue.length > 0) this.scheduleDrain(target, entry, 0);
    } finally {
      if (entry.gateReconcileOwner === reconcileOwner) {
        delete entry.gateReconcileOwner;
      }
      // Revival invalidates the gate token/epoch but must not release this
      // reservation until its awaited operation unwinds. Clear only our owner.
      this.releaseRecoveryReservation(entry, reconcileOwner);
      wait.finish('released');
      if (
        this.entries.get(key) === entry &&
        entry.turnActive &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        entry.queueGateSource === source &&
        entry.queueGateArmedAtMs === armedAtMs &&
        !entry.gateReconcileTimer
      ) {
        this.scheduleStaleGateReconciliation(
          target,
          entry,
          QUEUE_GATE_STALE_RECONCILE_MS,
        );
      }
      if (
        this.entries.get(key) === entry &&
        !entry.turnActive &&
        !entry.dispatchInFlight &&
        !entry.recoveryInFlight &&
        entry.reservation === undefined &&
        entry.authenticationPause === undefined &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        entry.queue.length > 0 &&
        !entry.drainTimer
      ) {
        // A real terminal can release the gate during an awaited barrier or
        // settlement. Its drain may have stood down on this reservation.
        this.scheduleDrain(target, entry, 0);
      }
    }
  }

  private recordStaleGateRelease(
    target: ChatQueueTarget,
    source: QueueGateSource,
    turnUserMessageId: string | undefined,
    ageMs: number,
  ): void {
    const nowMs = this.#dependencies.now();
    try {
      this.#dependencies.recordSessionDiagnostic?.({
        version: 1,
        timestamp: new Date(nowMs).toISOString(),
        kind: 'chat_queue_gate_stale',
        sessionKey: buildChatSessionKey(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        providerType: 'unknown',
        queueGateSource: source,
        ...(turnUserMessageId !== undefined
          ? { queueGateOwnerId: turnUserMessageId }
          : {}),
        queueGateAgeMs: ageMs,
      });
    } catch {
      // Queue progress must not depend on optional observability storage.
    }
  }

  private foregroundDrainGuard(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): QueueDrainGuard | undefined {
    const activity = this.readTurnActivity(target, entry);
    if (activity.hasForegroundProviderWork) return 'provider-foreground';
    if (entry.reservation !== undefined) return 'reservation';
    if (entry.turnActive) return 'host-gate';
    // Canonical ownership blocks admission, or is not known yet. Taking the row
    // out now would only put it back; ownership wakes the drain once it admits.
    if (activity.turnPhase === 'foreground') return 'turn-ownership';
    return undefined;
  }

  private initialDrainGuard(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): QueueDrainGuard | undefined {
    if (entry.authenticationPause !== undefined) return 'auth-pause';
    if (entry.queue.length === 0) return undefined;
    if (this.isBackgroundWorkHoldActive(target, entry))
      return 'background-work';
    if (entry.dispatchInFlight) return 'dispatch-in-flight';
    if (entry.recoveryInFlight) return 'recovery-in-flight';
    return this.foregroundDrainGuard(target, entry);
  }

  private postBarrierDrainGuard(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): QueueDrainGuard | undefined {
    if (entry.authenticationPause !== undefined) return 'auth-pause';
    if (
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    ) {
      return undefined;
    }
    if (entry.queue.length === 0) return undefined;
    if (this.isBackgroundWorkHoldActive(target, entry))
      return 'background-work';
    if (entry.dispatchInFlight) return 'dispatch-in-flight';
    if (entry.recoveryInFlight) return 'recovery-in-flight';
    if (
      this.isEffectivelyLocked(
        entry.queue[this.nextDispatchableRowIndex(entry)],
      )
    )
      return 'edit-locked-head';
    return this.foregroundDrainGuard(target, entry);
  }

  private clearDrainDecline(
    entry: ChatQueueEntry,
    guard: QueueDrainGuard,
  ): void {
    entry.diagnosedDrainDeclines?.delete(guard);
    if (entry.diagnosedDrainDeclines?.size === 0) {
      delete entry.diagnosedDrainDeclines;
    }
  }

  private clearResolvedDrainDeclines(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    if (entry.queue.length === 0) {
      delete entry.diagnosedDrainDeclines;
      return;
    }
    if (entry.authenticationPause === undefined)
      this.clearDrainDecline(entry, 'auth-pause');
    if (!entry.dispatchInFlight)
      this.clearDrainDecline(entry, 'dispatch-in-flight');
    if (!entry.recoveryInFlight)
      this.clearDrainDecline(entry, 'recovery-in-flight');
    if (entry.reservation === undefined)
      this.clearDrainDecline(entry, 'reservation');
    if (!entry.turnActive) this.clearDrainDecline(entry, 'host-gate');
    if (this.foregroundDrainGuard(target, entry) !== 'turn-ownership')
      this.clearDrainDecline(entry, 'turn-ownership');
    if (!this.isBackgroundWorkHoldActive(target, entry))
      this.clearDrainDecline(entry, 'background-work');
    if (!this.readTurnActivity(target, entry).hasForegroundProviderWork)
      this.clearDrainDecline(entry, 'provider-foreground');
    if (
      !this.isEffectivelyLocked(
        entry.queue[this.nextDispatchableRowIndex(entry)],
      )
    )
      this.clearDrainDecline(entry, 'edit-locked-head');
  }

  private clearAllDrainDeclines(entry: ChatQueueEntry): void {
    delete entry.diagnosedDrainDeclines;
  }

  private wakeEventForDrainGuard(
    guard: QueueDrainGuard,
  ): QueueDrainWakeEvent | undefined {
    switch (guard) {
      case 'provider-foreground':
        return 'provider-terminal-or-session-activity';
      case 'host-gate':
        return 'gate-reconcile';
      case 'reservation':
        return 'reservation-released';
      case 'dispatch-in-flight':
        return 'dispatch-finalizer';
      case 'recovery-in-flight':
        return 'recovery-finalizer';
      case 'edit-locked-head':
        return 'head-edit-unlocked';
      case 'auth-pause':
        return 'authentication-resumed';
      case 'backlog-wait-failed':
        return undefined;
      case 'background-work':
        return 'native-background-work-ended';
      case 'turn-ownership':
        return 'turn-ownership-admits';
    }
  }

  private scheduleDrainRetry(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): number | undefined {
    if (
      entry.authenticationPause !== undefined ||
      this.isExternalRetryParkActive(entry) ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    ) {
      return undefined;
    }
    const retryAtMs = this.#dependencies.now() + QUEUE_DRAIN_RETRY_MS;
    if (
      entry.drainTimer &&
      entry.drainTimerDueAtMs !== undefined &&
      entry.drainTimerDueAtMs <= retryAtMs
    ) {
      return entry.drainTimerDueAtMs;
    }
    this.scheduleDrain(target, entry, QUEUE_DRAIN_RETRY_MS);
    return entry.drainTimerDueAtMs;
  }

  private recordDrainDecline(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    guard: QueueDrainGuard,
    wakeEvent?: QueueDrainWakeEvent,
    retry = false,
    retryAtMsOverride?: number,
  ): void {
    if (
      entry.queue.length === 0 ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    ) {
      return;
    }

    let retryAtMs = retryAtMsOverride;
    if (retry) retryAtMs = this.scheduleDrainRetry(target, entry);
    // Authentication can pause the chat while its event barrier is awaiting.
    // If that barrier rejects, the suppressed retry waits for auth resume.
    const effectiveWakeEvent =
      wakeEvent ??
      (retryAtMs === undefined && entry.authenticationPause !== undefined
        ? 'authentication-resumed'
        : undefined);

    const diagnosed = (entry.diagnosedDrainDeclines ??= new Set());
    if (diagnosed.has(guard)) return;
    diagnosed.add(guard);

    const nowMs = this.#dependencies.now();
    const blockingOwnerId =
      guard === 'turn-ownership'
        ? this.unstartedDispatchOwners(target)[0]?.userMessageId
        : undefined;
    const gateFields =
      entry.turnActive && entry.queueGateSource !== undefined
        ? {
            queueGateSource: entry.queueGateSource,
            ...(entry.activeTurnUserMessageId !== undefined
              ? { queueGateOwnerId: entry.activeTurnUserMessageId }
              : {}),
            ...(entry.queueGateArmedAtMs !== undefined
              ? {
                  queueGateAgeMs: Math.max(0, nowMs - entry.queueGateArmedAtMs),
                }
              : {}),
          }
        : blockingOwnerId !== undefined
          ? { queueGateOwnerId: blockingOwnerId }
          : {};
    try {
      this.#dependencies.recordSessionDiagnostic?.({
        version: 1,
        timestamp: new Date(nowMs).toISOString(),
        kind: 'chat_queue_drain_declined',
        sessionKey: buildChatSessionKey(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        providerType: 'unknown',
        ...gateFields,
        queueDrainGuard: guard,
        ...(retryAtMs !== undefined ? { queueDrainRetryAtMs: retryAtMs } : {}),
        ...(effectiveWakeEvent !== undefined
          ? { queueDrainWakeEvent: effectiveWakeEvent }
          : {}),
      });
    } catch {
      // Queue progress must not depend on optional observability storage.
    }
  }

  /**
   * Drop a host gate nothing owns: one armed from provider activity, with no
   * turn id, once the provider reports no foreground work. A gate armed for a
   * dispatched turn stays until that turn's terminal, Stop or Send now.
   */
  private releaseUnownedTurnGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    const sessionKey = buildChatSessionKey(
      target.projectId,
      target.worktreeId,
      target.chatId,
    );
    if (
      !entry.turnActive ||
      entry.activeTurnUserMessageId !== undefined ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      entry.reservation ||
      this.#dependencies.getCodexTurnEvidence?.(sessionKey).holdsTurn ||
      this.readTurnActivity(target, entry).hasForegroundProviderWork
    ) {
      return;
    }
    this.releaseTurnGate(entry);
    this.broadcastBestEffort(target, entry);
  }

  private queueSnapshot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    turnPhase = this.getTurnPhase(target, entry),
  ): ChatQueueUpdatedEvent {
    const waitingDelegationIds = entry.queue.flatMap((message) => {
      const admissionInFlight =
        (entry.dispatchInFlight || entry.reservation?.kind === 'dispatch') &&
        entry.activeTurnUserMessageId === message.request.userMessageId;
      if (
        !isInternalChatRequest(message.request) ||
        entry.dispatching?.id === message.id ||
        entry.steeringRowId === message.id ||
        entry.claimedQueueRowIds?.has(message.id) ||
        admissionInFlight
      ) {
        return [];
      }
      const delegationId = message.request.internalRow?.delegationId;
      return delegationId ? [delegationId] : [];
    });
    return {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      queue: entry.queue
        .filter((message) => !isInternalChatRequest(message.request))
        .map((message) =>
          queuedMessageView(
            this.withoutDeadHold(message),
            entry,
            turnPhase,
            this.#dependencies,
          ),
        ),
      waitingDelegationIds,
      ...(entry.restartHeldByBackgroundWork === true
        ? { restartHeldByBackgroundWork: true }
        : {}),
    };
  }

  private publishPhaseSnapshot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    turnPhase: ChatTurnPhase,
  ): void {
    if (entry.discardedForDeletion === true) return;
    this.#dependencies.broadcast(this.queueSnapshot(target, entry, turnPhase));
    this.recordPublishedTurnPhase(entry, turnPhase);
  }

  private recordPublishedTurnPhase(
    entry: ChatQueueEntry,
    turnPhase: ChatTurnPhase,
  ): void {
    const changed = entry.lastPublishedTurnPhase !== turnPhase;
    entry.lastPublishedTurnPhase = turnPhase;
    entry.pendingPhaseBroadcast = false;
    if (changed) {
      entry.steeringRefusalRevisions?.clear();
      this.markSteeringEligibility(entry);
    }
  }

  private finishBroadcastPersistence(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    revision: number,
    succeeded: boolean,
  ): void {
    if (
      entry.broadcastRevision !== revision ||
      entry.pendingBroadcastRevision !== revision ||
      (entry.pendingBroadcastCount ?? 0) === 0
    ) {
      return;
    }
    entry.pendingBroadcastCount = Math.max(
      0,
      (entry.pendingBroadcastCount ?? 0) - 1,
    );
    if (succeeded) {
      entry.pendingBroadcastSucceeded = true;
      entry.broadcastPersistencePending = false;
      entry.pendingPhaseBroadcast = false;
      if (entry.discardedForDeletion === true) return;
      const turnPhase = this.getTurnPhase(target, entry);
      this.#dependencies.broadcast(
        this.queueSnapshot(target, entry, turnPhase),
      );
      this.recordPublishedTurnPhase(entry, turnPhase);
      return;
    }
    if (entry.pendingBroadcastCount === 0) {
      entry.broadcastPersistencePending = false;
      entry.pendingPhaseBroadcast = false;
      entry.pendingBroadcastSucceeded = false;
    }
  }

  private finishQueuePersistence(entry: ChatQueueEntry): void {
    entry.pendingQueuePersistenceCount = Math.max(
      0,
      (entry.pendingQueuePersistenceCount ?? 0) - 1,
    );
    if (entry.pendingQueuePersistenceCount === 0) {
      delete entry.pendingQueuePersistenceCount;
      this.schedulePendingGeneratedSteering(entry);
    }
  }

  /** Retain consumed IDs only while a previously read worktree snapshot can hydrate. */
  public beginInputHydration(
    projectId: string,
    worktreeId: string,
  ): () => void {
    const scope = `${projectId}/${worktreeId}/`;
    this.activeInputHydrations.set(
      scope,
      (this.activeInputHydrations.get(scope) ?? 0) + 1,
    );
    return (): void => {
      const remaining = (this.activeInputHydrations.get(scope) ?? 1) - 1;
      if (remaining > 0) this.activeInputHydrations.set(scope, remaining);
      else {
        this.activeInputHydrations.delete(scope);
        this.entries.forEach((entry, key) => {
          if (key.startsWith(scope)) this.prunePersistedInputIds(entry);
        });
      }
    };
  }

  private prunePersistedInputIds(entry: ChatQueueEntry): void {
    const liveIds = new Set(entry.queue.map(({ id }) => id));
    // The durable queue keeps a dispatching row until its prompt commits, so
    // a snapshot read in that window must not hydrate it a second time.
    if (entry.dispatching) liveIds.add(entry.dispatching.id);
    entry.persistedInputIds.forEach((id) => {
      if (!liveIds.has(id)) entry.persistedInputIds.delete(id);
    });
  }

  private pruneInputIdsAfterPersistence(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    if (
      !this.activeInputHydrations.has(
        `${target.projectId}/${target.worktreeId}/`,
      )
    )
      this.prunePersistedInputIds(entry);
  }

  /** Refresh the derived Steer state after global or project plugin defaults change. */
  public refreshGlobalPluginDefaults(): void {
    for (const entry of Array.from(this.entries.values())) {
      const queued = entry.queue[0];
      if (!queued || entry.discardedForDeletion) continue;
      const revision = this.#dependencies.getCurrentPluginDefaultsRevision?.(
        queued.request,
      );
      if (revision === entry.currentGlobalPluginDefaultsRevision) continue;
      entry.currentGlobalPluginDefaultsRevision = revision;
      this.broadcastBestEffort(queued.request, entry, false);
      this.markSteeringEligibility(entry);
    }
  }

  /** Refresh transient phase fields for queued chats without writing durable state. */
  public refreshTurnPhases(): void {
    for (const entry of Array.from(this.entries.values())) {
      const { target } = entry;
      if (entry.discardedForDeletion || entry.queue.length === 0) {
        continue;
      }
      const turnPhase = this.getTurnPhase(target, entry);
      if (
        turnPhase === entry.lastPublishedTurnPhase &&
        entry.pendingPhaseBroadcast !== true
      ) {
        this.markSteeringEligibility(entry);
        continue;
      }
      if (entry.broadcastPersistencePending === true) {
        entry.pendingPhaseBroadcast = true;
        continue;
      }
      this.publishPhaseSnapshot(target, entry, turnPhase);
    }
  }

  /** Reconcile idle/removal activity and promptly retry queued chats. */
  public reconcileSessionActivity(): void {
    this.refreshTurnPhases();
    for (const entry of Array.from(this.entries.values())) {
      if (
        entry.discardedForDeletion === true ||
        (entry.turnActive !== true && entry.queue.length === 0)
      ) {
        continue;
      }
      if (entry.turnActive) {
        void this.reconcileStaleTurnGate(entry.target, entry);
      }
      if (
        entry.queue.length > 0 &&
        (!this.isExternalRetryParkActive(entry) ||
          this.#dependencies.retiredChatScopeReason?.(
            entry.target.projectId,
            entry.target.worktreeId,
          ) !== null) &&
        entry.drainTimer === undefined
      ) {
        void this.drain(entry.target, entry);
      }
    }
  }

  /**
   * The callback runs under the dispatch reservation after final admission,
   * before provider I/O. It is never retained on a durable queued request.
   */
  private releaseWatcherAuthority(request: ChatSendMessageRequest): void {
    if (!request.watcherDeliveryId) return;
    const deliveryId = request.watcherDeliveryId;
    void Promise.resolve(
      this.#dependencies.releaseWatcherAuthority?.(deliveryId),
    );
  }

  private resetHeldWatcherRetry(entry: ChatQueueEntry): void {
    if (entry.heldRetryTimer) clearTimeout(entry.heldRetryTimer);
    delete entry.heldRetryTimer;
    delete entry.heldRetryDelayMs;
  }

  private armHeldWatcherRetry(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    if (
      entry.heldRetryTimer ||
      entry.frozenForDeletion ||
      entry.discardedForDeletion ||
      !entry.queue.some((message) => message.watcherDeliveryHeld)
    )
      return;
    const delay = entry.heldRetryDelayMs ?? 5000;
    entry.heldRetryDelayMs = Math.min(delay * 2, 60000);
    entry.heldRetryTimer = this.#dependencies.schedule((): void => {
      delete entry.heldRetryTimer;
      for (const message of entry.queue) delete message.watcherDeliveryHeld;
      this.scheduleDrain(target, entry, 0);
    }, delay);
    entry.heldRetryTimer.unref?.();
  }

  private watcherDispatchSucceeded(
    request: ChatSendMessageRequest,
    entry: ChatQueueEntry,
  ): void {
    this.releaseWatcherAuthority(request);
    this.resetHeldWatcherRetry(entry);
    this.armHeldWatcherRetry(request, entry);
  }

  /** Access-change wakeup for main-accepted watcher inputs whose outbox may be ACKed. */
  public retryHeldWatcherDeliveries(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.resetHeldWatcherRetry(entry);
      const held = entry.queue.find((message) => message.watcherDeliveryHeld);
      if (!held) continue;
      for (const message of entry.queue) delete message.watcherDeliveryHeld;
      this.scheduleDrain(held.request, entry, 0);
    }
  }

  /**
   * Hold every queue drain until the core accepts turns (CAN-4112). Startup
   * recovery hydrates queued rows before the desktop runtime exists; edits,
   * cancels, moves and locks still apply, only drains wait.
   */
  public holdDrainsForStartup(): void {
    this.startupDrainHeld = true;
  }

  /** End the startup hold and drain every chat that has queued rows. Idempotent. */
  public releaseStartupDrainHold(): void {
    if (!this.startupDrainHeld) return;
    this.startupDrainHeld = false;
    this.reconcileSessionActivity();
  }

  /** Whether queue drains wait for startup to finish. */
  public isStartupDrainHeld(): boolean {
    return this.startupDrainHeld;
  }

  public async submit(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    options: ChatQueueSubmitOptions = {},
  ): Promise<void> {
    if (!options.startNowOnly)
      return this.submitAdmitted(
        request,
        origin,
        beforeImmediateDispatch,
        options,
      );
    // insertQueuedMessage, the only row writer, refuses this request until
    // dispatch's admission is final, so it is never left waiting in the queue.
    const { startNowOnly: _startNowOnly, ...submitOptions } = options;
    void _startNowOnly;
    this.startNowOnlySubmissions.add(request);
    try {
      return await this.submitAdmitted(
        request,
        origin,
        beforeImmediateDispatch,
        submitOptions,
      );
    } catch (error) {
      // Refused behind rows whose gates are all idle: restart their drain,
      // as a person's send would, so the chat isn't left busy.
      const entry = this.entries.get(chatQueueKey(request));
      if (
        error instanceof ChatTurnBusyError &&
        entry &&
        entry.queue.length > 0 &&
        this.getTurnPhase(request, entry) !== 'foreground' &&
        !entry.dispatchInFlight &&
        !entry.recoveryInFlight &&
        !entry.drainTimer
      )
        this.scheduleDrain(request, entry, 0);
      throw error;
    } finally {
      this.startNowOnlySubmissions.delete(request);
    }
  }

  private async submitAdmitted(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    options: ChatQueueSubmitOptions = {},
  ): Promise<void> {
    validateDelegationDelivery(
      request,
      origin,
      this.#dependencies.isDelegationDeliveryActive,
    );
    assertValidQueueDispatchOptions(options);
    if (request.watcherFired && request.watcherDeliveryId) {
      const check = await this.#dependencies.checkWatcherIngress?.(request);
      if (check && !check.allowed)
        throw new WatcherDeliveryHeldError(check.reason);
    }
    const key = chatQueueKey(request);
    const existingEntry = this.entries.get(key);
    // A held delivery never runs, so it is no retry of a parked row.
    if (existingEntry && !this.holdsHostDelivery(request))
      delete existingEntry.externalRetryParked;
    // A delegate's message steers on arrival like any generated row, but its
    // delegate waits on it under a short response budget: while another
    // generated row's provider handoff holds this chat, it queues as a hidden
    // internal row instead, and the pending loop delivers it in order. A
    // billing pin binds its continuation to its own turn, so it never steers.
    const internal = isInternalChatRequest(request);
    if (
      existingEntry?.creditHold !== undefined ||
      options.beforeCommit !== undefined ||
      this.#dependencies.hasBeforeCommitGuard?.(request) === true ||
      !steersAsGenerated(request) ||
      (internal && this.generatedSubmissions.has(key)) ||
      !this.#dependencies.steerGenerated ||
      options.requiredAccountProxyConnectionId
    )
      return this.submitNormally(
        request,
        origin,
        options,
        beforeImmediateDispatch,
      );
    const entry = this.getOrCreateEntry(request);
    let ledgerOwns: () => void = () => undefined;
    const claimed = new Promise<'claimed'>((resolve) => {
      ledgerOwns = (): void => resolve('claimed');
    });
    const run = async (): Promise<void> => {
      if (
        this.entries.get(key) !== entry ||
        entry.frozenForDeletion ||
        entry.discardedForDeletion
      )
        throw new Error('Chat is closing');
      if (hasTrackedWatcherDelivery(entry, request)) return;
      // Authority may change while another watcher or provider event commits.
      // Retain accepted input locally rather than steering stale source data.
      if (request.watcherDeliveryId) {
        const check = await this.#dependencies.checkWatcherIngress?.(request);
        if (check && !check.allowed) {
          await this.enqueueDurably(request, entry, {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            watcherDeliveryHeld: {
              outcome: check.outcome,
              reason: check.reason,
            },
          });
          this.armHeldWatcherRetry(request, entry);
          return;
        }
      }
      if (!this.canStartInitialGeneratedSteering(request, entry, origin)) {
        await this.submitNormally(
          request,
          origin,
          options,
          beforeImmediateDispatch,
        );
        return;
      }

      const operationEpoch = entry.operationEpoch ?? 0;
      const owner = Symbol('chat-queue-initial-generated-steering');
      entry.recoveryOwner = owner;
      entry.recoveryInFlight = true;
      const wait = this.beginRecoveryWait(
        entry,
        'chat_queue.steer_initial_generated',
        owner,
      );
      const canSteerNow = (): boolean =>
        this.canSteerInitialGeneratedNow(
          request,
          entry,
          origin,
          owner,
          operationEpoch,
        );
      let result: GeneratedSteeringResult | undefined;
      try {
        if (canSteerNow()) {
          wait.phase('steer_generated');
          result = await this.#dependencies.steerGenerated?.(
            request,
            origin,
            () => entry.queue.map((row) => row.id),
            true,
            canSteerNow,
            ledgerOwns,
          );
        }
        if (result?.status === 'handled') {
          // The input is steered or already in the delivery ledger.
          this.releaseWatcherAuthority(request);
          return;
        }
        if (result?.status === 'requeue') {
          wait.phase('restore_refused_generated');
          await this.restoreRefusedGenerated(
            request,
            entry,
            {
              id: result.rowId,
              request,
              origin,
              enqueuedAtMs: this.#dependencies.now(),
            },
            // Internal rows queued during this attempt arrived after it.
            internal ? 0 : entry.queue.length,
            result.rowId,
            result.epoch,
            result.continuation,
            owner,
          );
        }
      } finally {
        // Its refused steer's restore marker, held until this restore settled.
        void this.#dependencies
          .releaseSteerRestoration?.(request, request.userMessageId)
          .catch(() => undefined);
        if (entry.recoveryOwner === owner) {
          delete entry.recoveryOwner;
          entry.recoveryInFlight = false;
        }
        this.finishRecoveryWait(entry, wait);
        if (this.getTurnPhase(request, entry) !== 'foreground')
          this.scheduleDrain(request, entry, 0);
        this.schedulePendingGeneratedSteering(entry);
      }
      if (
        this.entries.get(key) !== entry ||
        entry.frozenForDeletion ||
        entry.discardedForDeletion
      )
        throw new Error('Chat is closing');
      if (result?.status === 'requeue') return;
      await this.submitNormally(
        request,
        origin,
        options,
        beforeImmediateDispatch,
        internal,
      );
    };
    // A delegate's message decides at once, so one that arrives after it
    // cannot reach the queue ahead of it.
    const submission = internal
      ? run()
      : (this.generatedSubmissions.get(key) ?? Promise.resolve())
          .catch(() => undefined)
          .then(run);
    this.generatedSubmissions.set(key, submission);
    const settled = submission
      .finally(() => {
        if (this.generatedSubmissions.get(key) === submission)
          this.generatedSubmissions.delete(key);
      })
      .then(() => 'settled' as const);
    if (!internal) {
      await settled;
      return;
    }
    // The delegate's call returns once the input-delivery ledger owns its
    // message. The provider handoff may take as long as the delegate's
    // response budget, and its outcome is the ledger's from here on.
    if ((await Promise.race([settled, claimed])) === 'claimed')
      void settled.catch((error: unknown) => {
        this.#warn(
          '[chat-queue] A delegate message steer failed after its durable claim:',
          error,
        );
      });
  }

  private canStartInitialGeneratedSteering(
    request: ChatSendMessageRequest,
    entry: ChatQueueEntry,
    origin: ChatQueueOrigin,
  ): boolean {
    if (
      this.entries.get(chatQueueKey(request)) !== entry ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.reservation !== undefined ||
      (entry.pendingQueuePersistenceCount ?? 0) > 0 ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      this.getTurnPhase(request, entry) !== 'foreground' ||
      this.awaitsUserDecision(request) ||
      hasTrackedWatcherDelivery(entry, request) ||
      isCurrentTurnBindingFull(request)
    ) {
      return false;
    }
    if (entry.queue.length > 0) return false;
    const currentRevision =
      this.#dependencies.getCurrentPluginDefaultsRevision?.(request);
    if (currentRevision !== undefined)
      entry.currentGlobalPluginDefaultsRevision = currentRevision;
    const message: HostQueuedMessage = {
      id: request.userMessageId,
      request,
      origin,
      enqueuedAtMs: this.#dependencies.now(),
    };
    return !steerBlockedByCapabilityChange(
      entry,
      message,
      this.getTurnPhase(request, entry),
      this.#dependencies,
    );
  }

  private canSteerInitialGeneratedNow(
    request: ChatSendMessageRequest,
    entry: ChatQueueEntry,
    origin: ChatQueueOrigin,
    owner: symbol,
    operationEpoch: number,
  ): boolean {
    return (
      this.entries.get(chatQueueKey(request)) === entry &&
      entry.recoveryOwner === owner &&
      entry.recoveryInFlight === true &&
      (entry.operationEpoch ?? 0) === operationEpoch &&
      entry.dispatchInFlight !== true &&
      entry.reservation === undefined &&
      (entry.pendingQueuePersistenceCount ?? 0) === 0 &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true &&
      entry.authenticationPause === undefined &&
      this.getTurnPhase(request, entry) === 'foreground' &&
      !this.awaitsUserDecision(request) &&
      !hasTrackedWatcherDelivery(entry, request) &&
      !steerBlockedByCapabilityChange(
        entry,
        { id: request.userMessageId, request, origin, enqueuedAtMs: 0 },
        this.getTurnPhase(request, entry),
        this.#dependencies,
      )
    );
  }

  /**
   * Whether a send during live native background work could be held. Auto
   * rows are routed only after admission, and a failed decision proves
   * nothing, so both take the queue where the adapter decides again.
   */
  private async mayHoldForBackgroundWork(
    request: ChatSendMessageRequest,
  ): Promise<boolean> {
    if (request.modelSelectionMode === 'auto') return true;
    try {
      const decision = await (this.#dependencies.decideTurnSessionReuse?.(
        request,
      ) ?? turnSessionReuse.decideTurnSessionReuse(request));
      return (
        this.#dependencies.holdsForBackgroundWork?.(request, decision) ??
        turnSessionReuse.holdsForBackgroundWork(request, decision)
      );
    } catch {
      return true;
    }
  }

  private async submitNormally(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    options: ChatQueueSubmitOptions,
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    /** Queue ahead of the internal rows that arrived during an arrival steer. */
    prepend = false,
  ): Promise<void> {
    if (
      request.agentSent ||
      request.agentSenderProvenance ||
      request.hiddenContext?.kind === 'agent-sender-context'
    )
      await this.#dependencies.revalidateAgentSenderRequest?.(request);
    const entry = this.getOrCreateEntry(request);
    if (
      request.agentSendSetup &&
      (await this.#dependencies.agentSendTargetReadiness?.(request)) ===
        'pending'
    ) {
      await this.enqueueDurably(request, entry, {
        id: this.#dependencies.createId(),
        request,
        origin,
        enqueuedAtMs: this.#dependencies.now(),
        ...options,
      });
      this.scheduleDrain(request, entry, 1000);
      return;
    }
    entry.currentGlobalPluginDefaultsRevision =
      this.#dependencies.getCurrentPluginDefaultsRevision?.(request);
    if (hasTrackedWatcherDelivery(entry, request)) return;
    // A host-only delivery is queued, never dispatched: it has no launch
    // intent until B5a, so the execution seam would refuse it as not_admitted
    // and the delivery would be lost. It waits for B5a's intent or a steer.
    // Accepted DEBT (CAN-9908 L2-R2): with its parent idle it stays held, not
    // dropped, and a later send may run ahead of it.
    if (this.holdsHostDelivery(request)) {
      const id = request.userMessageId;
      // It never starts now, so a start-now-only send keeps no row (submit
      // moves that option into startNowOnlySubmissions).
      if (this.startNowOnlySubmissions.has(request))
        throw new ChatTurnBusyError();
      assertChatPairingAuthorized(options.canCommit);
      // A replay waits for its delivery's save or cancel to settle, so it
      // never acknowledges a row that save then loses.
      for (
        let busy = entry.hostDeliveryLocks?.get(id);
        busy?.size;
        busy = entry.hostDeliveryLocks?.get(id)
      )
        await Promise.all(busy);
      if (this.isQueueEntryClosing(request, entry))
        throw new Error('Chat is closing');
      // Pairing may have moved while it waited.
      assertChatPairingAuthorized(options.canCommit);
      // Withdrawn, being steered or dispatched: never a second queue id.
      if (
        entry.retiredHostDeliveries?.has(id) ||
        entry.steerPreclaimRow?.message.request.userMessageId === id ||
        entry.dispatching?.request.userMessageId === id ||
        entry.queue.some(
          (row) =>
            row.request.userMessageId === id &&
            entry.reservedRowIds?.has(row.id) === true,
        )
      )
        throw new Error('This host-only delivery was already taken');
      // An exact replay adds no second row; a changed one is refused.
      const queued = entry.queue.find(
        (row) => row.request.userMessageId === id,
      );
      if (queued) {
        if (sameDelivery(queued.request, request)) return;
        throw new Error('Conflicting host-only delivery');
      }
      const release = lockHostDelivery(entry, id);
      try {
        await this.enqueueDurably(
          request,
          entry,
          {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          prepend,
        );
      } catch (error) {
        // Held until a rollback write settles: a replay's read taken before
        // it (another write may have saved the row) never hydrates it back.
        this.broadcastBestEffort(request, entry, true, release);
        throw error;
      }
      release();
      return;
    }
    // A send that could be held goes through the durable queue, where the
    // dispatch adapter makes the authoritative post-routing decision. One
    // that cannot keeps the direct path, so no queued row flashes (D3).
    // Generated rows retain their existing delivery/steering path.
    if (
      !isGeneratedInputRequest(request) &&
      this.hasNativeBackgroundWork(request) &&
      (await this.mayHoldForBackgroundWork(request))
    ) {
      await this.enqueueDurably(request, entry, {
        id: this.#dependencies.createId(),
        request,
        origin,
        enqueuedAtMs: this.#dependencies.now(),
        ...options,
      });
      this.scheduleDrain(request, entry, 0);
      return;
    }
    // Unknown ownership is settled under dispatch's reservation, so a cold
    // chat's first send does not detour through the queue.
    let activity = this.readTurnActivity(
      request,
      entry,
      undefined,
      undefined,
      false,
    );
    // A start-now-only send recovers a stale gate as any send does, without
    // a queue row, then starts now or is refused below (CAN-8505). The row
    // write it skips also waited for a pending checked save, so behind one
    // it skips the recovery: the queue branch waits for that save and then
    // refuses it.
    const startNowOnly = this.startNowOnlySubmissions.has(request);
    if (
      request.executionHarness === 'codex' &&
      (!startNowOnly || entry.guardedSave === undefined)
    ) {
      const turnUserMessageId = entry.activeTurnUserMessageId;
      const operationEpoch = entry.operationEpoch ?? 0;
      const recoveryOwner = Symbol('chat-queue-codex-recovery');
      let recovered = false;
      if (
        turnUserMessageId !== undefined &&
        this.canRecoverCodexGate(
          request,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          true,
        )
      ) {
        await this.recoverIdleCodexTurnGate(
          request,
          origin,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          options,
          startNowOnly,
        );
        if (!startNowOnly) {
          await this.drain(request, entry);
          return;
        }
        recovered = true;
      } else if (
        turnUserMessageId === undefined &&
        this.canReleaseIdleUnownedCodexGate(request, entry)
      ) {
        await this.enqueueOnIdleUnownedCodexGate(
          request,
          origin,
          entry,
          operationEpoch,
          recoveryOwner,
          options,
          startNowOnly,
        );
        if (!startNowOnly) return;
        recovered = true;
      }
      if (recovered) {
        if (this.entries.get(chatQueueKey(request)) !== entry)
          throw new ChatTurnBusyError();
        activity = this.readTurnActivity(
          request,
          entry,
          undefined,
          undefined,
          false,
        );
      }
    }
    // Provider sessions can resume without a new Canopy send (for example,
    // when Claude reports a completed background task). In that case the
    // session manager has already raised its active-turn state, but this
    // queue's gate is still idle because it did not dispatch the continuation.
    // Synchronize before deciding whether to dispatch so a renderer send made
    // during that continuation remains a visible host-owned queue row instead
    // of disappearing into the provider SDK's private pending-message queue.
    if (activity.hasForegroundProviderWork && !entry.turnActive) {
      this.armTurnGate(request, entry, 'adopted-provider-activity');
      entry.activePluginSelections =
        this.#dependencies.getActiveProviderPluginSelections?.(request);
      entry.activeDeferredToolsAllowed =
        this.#dependencies.getActiveProviderDeferredToolsAllowed?.(request);
      entry.activeGlobalPluginDefaultsRevision =
        this.#dependencies.getActiveProviderPluginDefaultsRevision?.(request);
    }
    const heldFirst =
      entry.worktreeSetupHold?.firstUserMessageId !== undefined &&
      entry.worktreeSetupHold.firstUserMessageId === request.userMessageId;
    if (heldFirst) {
      delete entry.worktreeSetupHold;
      if (entry.activeTurnUserMessageId === request.userMessageId) {
        entry.turnActive = false;
        delete entry.activeTurnUserMessageId;
      }
      if (
        entry.authenticationPause ||
        this.getTurnPhase(request, entry) === 'foreground' ||
        entry.dispatchInFlight ||
        entry.recoveryInFlight
      ) {
        await this.enqueueDurably(
          request,
          entry,
          {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          true,
        );
        if (
          this.getTurnPhase(request, entry) !== 'foreground' &&
          !entry.dispatchInFlight &&
          !entry.recoveryInFlight
        )
          this.scheduleDrain(request, entry, 0);
        return;
      }
      // The held turn takes the same admission and authorization as any send.
      await this.dispatch(
        request,
        origin,
        entry,
        false,
        options,
        beforeImmediateDispatch,
      );
      return;
    }
    if (
      entry.authenticationPause ||
      entry.creditHold !== undefined ||
      entry.worktreeSetupHold !== undefined ||
      activity.turnPhase === 'foreground' ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.queue.length > 0 ||
      // A remote send waiting on its checked save is not in the queue yet;
      // queue behind it (CAN-7877).
      entry.guardedSave !== undefined
    ) {
      const typed =
        isTypedSteerRequest(
          request,
          this.#dependencies.checkTypedSteerWorkspace,
        ) && this.#dependencies.typedSteeringEnabled?.() === true;
      if (typed) this.refreshSessionSteerBlockedReason(entry);
      const message: HostQueuedMessage = {
        id: this.#dependencies.createId(),
        request,
        origin,
        enqueuedAtMs: this.#dependencies.now(),
        ...options,
        // Shown until a steer takes the row; manual Steer still works.
        ...(typed ? { typedSteerBlockedReason: 'steer_unavailable' } : {}),
      };
      await this.enqueueDurably(request, entry, message, prepend);
      if (typed) this.steerTypedSendOnce(request, entry, message);
      // A restored row can leave the host queue non-empty while every runtime
      // gate is idle (for example after an auth-preflight refusal). A new send
      // is the user's explicit retry trigger: preserve FIFO by enqueueing it,
      // then restart the drain rather than leaving both rows stranded.
      if (
        this.getTurnPhase(request, entry) !== 'foreground' &&
        !entry.dispatchInFlight &&
        !entry.recoveryInFlight &&
        !entry.drainTimer
      ) {
        this.scheduleDrain(request, entry, 0);
      }
      return;
    }
    await this.dispatch(
      request,
      origin,
      entry,
      false,
      options,
      beforeImmediateDispatch,
    );
  }

  public async pauseForAuthentication(
    target: ChatQueueTarget,
    attemptId: string,
  ): Promise<void> {
    const entry = this.getOrCreateEntry(target);
    if (entry.authenticationPause === attemptId) return;
    entry.authenticationPause = attemptId;
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      delete entry.drainTimer;
    }
    const persistence = this.broadcast(target, entry);
    if (persistence) await persistence;
  }

  /** Release only the matching attempt. Its resumed turn will drain follow-ups. */
  public releaseAuthenticationPause(
    target: ChatQueueTarget,
    attemptId: string,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry?.authenticationPause === attemptId) {
      delete entry.authenticationPause;
      delete entry.externalRetryParked;
      this.broadcastBestEffort(target, entry);
      this.markSteeringEligibility(entry);
      if (
        entry.queue.length > 0 &&
        this.getTurnPhase(target, entry) !== 'foreground' &&
        !entry.dispatchInFlight &&
        !entry.recoveryInFlight
      ) {
        this.scheduleDrain(target, entry, 0);
      }
    }
  }

  /** Manual Stop retires even a pause restored without an in-memory attempt. */
  public releaseAuthenticationPauseForStop(
    target: ChatQueueTarget,
  ): string | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    const attemptId = entry?.authenticationPause;
    if (!entry || !attemptId) return undefined;
    delete entry.authenticationPause;
    delete entry.externalRetryParked;
    this.broadcastBestEffort(target, entry);
    this.markSteeringEligibility(entry);
    return attemptId;
  }

  /**
   * Holds the chat's sends while its worktree's Git setup runs: a send queues
   * instead of dispatching, and nothing drains, not even after a Stop, until
   * the hold is released. `turnUserMessageId`, the turn the setup holds,
   * owns the gate as the chat's active turn meanwhile.
   */
  public holdForWorktreeSetup(
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ): void {
    const entry = this.getOrCreateEntry(target);
    entry.worktreeSetupHold = {
      ...(entry.worktreeSetupHold?.turnUserMessageId !== undefined
        ? { turnUserMessageId: entry.worktreeSetupHold.turnUserMessageId }
        : {}),
      ...(turnUserMessageId !== undefined ? { turnUserMessageId } : {}),
    };
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      delete entry.drainTimer;
    }
    if (turnUserMessageId !== undefined && !entry.turnActive) {
      delete entry.automationInputId;
      entry.turnActive = true;
      entry.activeTurnUserMessageId = turnUserMessageId;
      this.broadcastBestEffort(target, entry);
    } else if (entry.queue.length > 0) {
      // Rows already queued project locked behind the hold.
      this.broadcastBestEffort(target, entry);
    }
  }

  /**
   * Releases the setup hold. With `firstUserMessageId`, the turn the setup
   * held, only that send may dispatch, ahead of the sends queued behind it;
   * the hold lifts when it is submitted. Otherwise the queue drains as usual.
   */
  public releaseWorktreeSetupHold(
    target: ChatQueueTarget,
    options: { firstUserMessageId?: string } = {},
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    const hold = entry?.worktreeSetupHold;
    if (!entry || !hold) return;
    if (options.firstUserMessageId !== undefined) {
      entry.worktreeSetupHold = {
        ...hold,
        firstUserMessageId: options.firstUserMessageId,
      };
      return;
    }
    delete entry.worktreeSetupHold;
    if (
      hold.turnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId === hold.turnUserMessageId &&
      !entry.dispatchInFlight
    ) {
      entry.turnActive = false;
      delete entry.activeTurnUserMessageId;
      this.broadcastBestEffort(target, entry);
    } else if (entry.queue.length > 0) {
      // Rows queued behind the hold project unlocked again.
      this.broadcastBestEffort(target, entry);
    }
    if (
      !entry.turnActive &&
      !entry.dispatchInFlight &&
      !entry.recoveryInFlight &&
      entry.queue.length > 0
    )
      this.scheduleDrain(target, entry, 0);
  }

  /**
   * Removes the sends queued behind a worktree setup that ended `outcome`,
   * in order, so their turns end that way without running. The commit that
   * removes them records their ends; if it fails they stay queued.
   */
  public async takeWorktreeSetupHeldSends(
    target: ChatQueueTarget,
    outcome: 'cancelled' | 'failed',
  ): Promise<ChatSendMessageRequest[]> {
    // The ended sends become transcript messages: take them once a pending
    // remote change has committed or been refused, so one that commits is
    // in them (CAN-7877).
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry?.worktreeSetupHold || entry.queue.length === 0) return [];
    const taken = entry.queue.splice(0);
    const requests = taken.map((message) => message.request);
    try {
      const persistence = this.broadcast(target, entry, {
        type: 'end-setup-held',
        requests,
        outcome,
      });
      if (persistence) await persistence;
    } catch (error) {
      entry.queue.unshift(...taken);
      this.broadcastBestEffort(target, entry);
      throw error;
    }
    return requests;
  }

  public onTurnTerminal(
    target: ChatQueueTarget,
    status: ChatQueueTerminalStatus,
    turnUserMessageId?: string,
    retryBlockedReason?: QueuedMessageRetryBlockedReason,
  ): void {
    this.#dependencies.observeCodexTurnTerminal?.(
      buildChatSessionKey(target.projectId, target.worktreeId, target.chatId),
      turnUserMessageId,
    );
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    // A root's own terminal settles its D even when the gate moved on. A
    // started D was already transferred at its durable start, and canonical
    // lifecycle holds until the end commits; an unstarted one is orphaned.
    // An untagged Stop/destroy release cannot outrun a newer D: Stop holds S.
    this.removeDispatchOwners(target, entry, {
      ...(turnUserMessageId ? { userMessageId: turnUserMessageId } : {}),
    });
    // A terminal notification tagged with a superseded turn's id must not
    // release the gate: after a cancel-release already drained the next
    // message, the old turn's late provider terminal would otherwise clear
    // turnActive mid-turn and overlap dispatches. Untagged releases (IPC
    // cancel/destroy paths) are deliberate and always accepted.
    if (
      turnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId !== turnUserMessageId
    ) {
      return;
    }
    if (retryBlockedReason === 'insufficient_credits') {
      entry.creditHold = { funded: false };
      const refused = entry.creditRetryCandidate;
      if (refused && refused.request.userMessageId === turnUserMessageId) {
        const queued = entry.queue.find((row) => row.id === refused.id);
        (queued ?? refused).creditRefused = true;
        if (!queued) this.insertQueuedMessage(entry, refused, 0);
      }
    }
    if (
      turnUserMessageId === undefined ||
      entry.creditRetryCandidate?.request.userMessageId === turnUserMessageId
    )
      delete entry.creditRetryCandidate;
    if (turnUserMessageId === undefined) {
      entry.untaggedTerminals = (entry.untaggedTerminals ?? 0) + 1;
    }
    if (
      turnUserMessageId === undefined ||
      (entry.reservation?.kind === 'dispatch' &&
        entry.activeTurnUserMessageId === turnUserMessageId)
    ) {
      delete entry.reservation;
    }
    if (
      turnUserMessageId === undefined ||
      entry.queue.some(
        (row) =>
          row.id === entry.externalRetryParked &&
          row.request.userMessageId === turnUserMessageId,
      )
    )
      delete entry.externalRetryParked;
    this.releaseTurnGate(entry, {
      ...(turnUserMessageId !== undefined
        ? { terminalRootId: turnUserMessageId }
        : {}),
      // A tagged release may be repeated or arrive after its gate is idle.
      // It cannot transfer origin, and only cancellation of that exact root
      // (or an untagged Stop/destroy) retires it.
      preserveAutomationInput:
        turnUserMessageId !== undefined &&
        (status !== 'cancelled' ||
          entry.automationInputId !== turnUserMessageId),
    });
    this.broadcastBestEffort(target, entry);
    this.scheduleDrain(target, entry, status === 'complete' ? 0 : 500);
    this.refreshRestartHold(target);
  }

  /**
   * Reacquire the host queue gate when provider output revives a turn that
   * had just emitted a terminal event. Returns false when another turn has
   * already acquired the gate, so stale continuation output can be dropped.
   */
  public onTurnRevived(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): boolean {
    return this.acceptTurnRevival(target, turnUserMessageId).accepted;
  }

  /**
   * Arbitrate and record a provider-turn revival. A missing queue entry keeps
   * the historical acceptance behavior and returns an inert lease that can
   * confirm only while no newer operation epoch or different active root has
   * appeared.
   */
  public acceptTurnRevival(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): { accepted: false } | { accepted: true; lease: ChatQueueRevivalLease } {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    if (!entry) {
      const lease: ChatQueueRevivalLease = {
        rootId: turnUserMessageId,
        epoch: -1,
      };
      this.pendingInertRevivalLeases.set(key, lease);
      this.inertRevivalLeaseEvidence.set(lease, { key });
      return {
        accepted: true,
        lease,
      };
    }
    if (
      entry.turnActive &&
      entry.activeTurnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId !== turnUserMessageId
    ) {
      return { accepted: false };
    }
    this.pendingInertRevivalLeases.delete(key);
    this.confirmTurnRevived(target, turnUserMessageId);
    const lease: ChatQueueRevivalLease = {
      rootId: turnUserMessageId,
      epoch: entry.operationEpoch ?? 0,
    };
    this.revivalLeaseEntries.set(lease, entry);
    return {
      accepted: true,
      lease,
    };
  }

  /**
   * Apply a turn-root acceptance that was already arbitrated by the provider
   * event router. This is deliberately not a second ownership decision: it
   * makes the accepted stamp durable against an old root's concurrent terminal
   * release while rejected stamps never call this path.
   */
  public confirmTurnRevived(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): void {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.pendingInertRevivalLeases.delete(key);
    // A new accepted revival supersedes any older lease, including a
    // same-root revival. Preserve the legacy one-step operation-epoch advance.
    entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
    this.applyConfirmedTurnRevival(target, entry, turnUserMessageId, false);
  }

  /**
   * Confirm only the revival represented by this lease. A normal lease can
   * survive a release only when its own tagged terminal caused that release;
   * untagged Stop and unrelated gate changes invalidate it.
   */
  public confirmTurnRevival(
    target: ChatQueueTarget,
    lease: ChatQueueRevivalLease,
  ): boolean {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    if (lease.epoch === -1) {
      const evidence = this.inertRevivalLeaseEvidence.get(lease);
      if (
        !evidence ||
        evidence.key !== key ||
        this.pendingInertRevivalLeases.get(key) !== lease
      ) {
        return false;
      }
      // An inert lease may bind to the first later entry, but never across an
      // entry replacement. Its pending marker is removed by deletion/reset.
      if (!entry) return true;
      if (evidence.entry && evidence.entry !== entry) return false;
      if ((entry.operationEpoch ?? 0) !== 0) return false;
      if (
        entry.revivalLeaseRootId !== undefined &&
        entry.revivalLeaseRootId !== lease.rootId
      ) {
        return false;
      }
      // Like acceptance, an active gate with no known root is adopted.
      if (
        entry.turnActive &&
        entry.activeTurnUserMessageId !== undefined &&
        entry.activeTurnUserMessageId !== lease.rootId
      ) {
        return false;
      }
      evidence.entry = entry;
      this.applyConfirmedTurnRevival(target, entry, lease.rootId, true);
      return true;
    }
    if (
      !entry ||
      this.revivalLeaseEntries.get(lease) !== entry ||
      (entry.operationEpoch ?? 0) !== lease.epoch ||
      entry.revivalLeaseRootId !== lease.rootId
    ) {
      return false;
    }
    const leaseStillOwnsGate =
      (entry.turnActive && entry.activeTurnUserMessageId === lease.rootId) ||
      (!entry.turnActive &&
        entry.revivalTerminalReleaseRootId === lease.rootId);
    if (!leaseStillOwnsGate) return false;

    this.applyConfirmedTurnRevival(target, entry, lease.rootId, true);
    return true;
  }

  /**
   * Roll back only the gate represented by this live lease. The scheduled
   * drain still passes through the queue's ordinary foreground, reservation,
   * event-barrier, deletion and parked-input guards.
   */
  public rollbackTurnRevival(
    target: ChatQueueTarget,
    lease: ChatQueueRevivalLease,
  ): boolean {
    if (lease.epoch === -1) return false;
    const entry = this.entries.get(chatQueueKey(target));
    if (
      !entry ||
      this.revivalLeaseEntries.get(lease) !== entry ||
      (entry.operationEpoch ?? 0) !== lease.epoch ||
      entry.revivalLeaseRootId !== lease.rootId ||
      entry.reservation !== undefined ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight
    ) {
      return false;
    }
    // A terminal may release a lease for a later confirm, but rollback only
    // reports success when it itself releases the currently-owned gate.
    if (!entry.turnActive || entry.activeTurnUserMessageId !== lease.rootId) {
      return false;
    }

    // The failed lease cannot confirm again. A fresh acceptance of the same
    // root can still use the origin established by the original dispatch.
    this.releaseTurnGate(entry, { preserveAutomationInput: true });
    this.broadcastBestEffort(target, entry);
    if (entry.queue.length > 0) this.scheduleDrain(target, entry, 0);
    return true;
  }

  private applyConfirmedTurnRevival(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    turnUserMessageId: string,
    preserveRevivalLease: boolean,
  ): void {
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      delete entry.drainTimer;
    }
    this.armTurnGate(target, entry, 'revived-root', turnUserMessageId, {
      preserveRevivalLease,
      // Legacy confirmation advanced once immediately before this helper.
      advanceOperationEpoch: false,
    });
    entry.revivalLeaseRootId = turnUserMessageId;
    delete entry.revivalTerminalReleaseRootId;
    this.readActiveProviderSettings(target, entry);
    this.broadcastBestEffort(target, entry);
    this.markSteeringEligibility(entry);
  }

  public async edit(
    request: ChatQueueEditRequest,
    commandResult?: ChatQueueCommandResult,
    attachmentMode: 'replace' | 'preserve' = 'replace',
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7877). */
    canCommit?: ChatPairingCheck,
    /** The acting remote controller's session (CAN-8548). */
    holdOwner?: string,
  ): Promise<ChatQueueMutationResult> {
    const { ownerAtEdit } = this.#dependencies;
    const custody = ownerAtEdit
      ? {
          entryId: request.entryId,
          owner: await ownerAtEdit(request.projectId).catch(() => undefined),
        }
      : undefined;
    for (
      let pending = this.pendingGuardedSave(request);
      pending;
      pending = this.pendingGuardedSave(request)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(request));
    const found = entry?.queue.find(
      (candidate) => candidate.id === request.entryId,
    );
    // Another computer's action finds no internal row (CAN-8626).
    const message = hiddenFromPairedCaller(found, canCommit)
      ? undefined
      : found;
    if (!entry || !message) {
      // Existing-channel terminal-local edits are canonical input policy, not IPC policy.
      // A terminal's retained input takes its origin in CAN-8335 PR B. The
      // host-only fields stay out of its untrusted request (CAN-8585).
      const {
        remoteInput: _remoteInput,
        remoteSenderLabel: _remoteSenderLabel,
        ...terminalRequest
      } = request;
      void _remoteInput;
      void _remoteSenderLabel;
      return (
        this.#dependencies.editRetainedTerminalAgentInput?.(
          terminalRequest,
          guard,
          canCommit,
          request.remoteInput === true,
        ) ?? Promise.resolve('not_found' as const)
      );
    }
    if (entry.recoveryInFlight) return 'busy';
    if (isStaleEntry(message, guard)) return 'conflict';
    assertChatPairingAuthorized(canCommit);
    // Another computer edits a held row only under its own session's hold,
    // never over someone else's unsaved edit (CAN-8548).
    if (
      canCommit &&
      this.isEffectivelyLocked(message) &&
      !this.holds(message, holdOwner)
    )
      return 'busy';
    // An automation's write grant stays with its row, so another computer's
    // text never runs under it (CAN-8585), and an agent's row keeps its
    // sender's authority, so it never carries another computer's text
    // (CAN-8824).
    if (
      request.remoteInput === true &&
      (carriesAutomationGrant(message.request.automationDispatch) ||
        agentSentRow(message.request))
    )
      throw remoteEditRefused();
    const restoredAsyncQuestionId = message.request.asyncQuestionId;
    const revision = (message.revision ?? 1) + 1;
    const applyEdit = (row: HostQueuedMessage): void => {
      // An edit is its own action on the row: no earlier Run now grant
      // carries over to the edited text (CAN-9227).
      delete row.runNowGrant;
      // Nor the old text's steer refusal: its next send decides afresh
      // (CAN-9857).
      delete row.steerRefusal;
      const {
        asyncQuestionId: _asyncQuestionId,
        remoteSenderLabel: priorSenderLabel,
        ...editableRequest
      } = row.request;
      void _asyncQuestionId;
      row.revision = revision;
      row.request = {
        ...editableRequest,
        text: request.text,
        ...(attachmentMode === 'replace'
          ? {
              fileReferences: request.fileReferences,
              attachmentPaths: request.attachmentPaths,
              attachmentPromptContexts: request.attachmentPromptContexts,
            }
          : {}),
        ...(request.inputMode ? { inputMode: request.inputMode } : {}),
        // Another computer's edit marks the row (CAN-8335); an edit never
        // unmarks one. It also names that computer, from this computer's
        // pairing record set at IPC entry, or no one: never the earlier
        // sender (CAN-7947).
        ...(request.remoteInput === true
          ? {
              remoteInput: true as const,
              ...(request.remoteSenderLabel
                ? { remoteSenderLabel: request.remoteSenderLabel }
                : {}),
            }
          : priorSenderLabel
            ? { remoteSenderLabel: priorSenderLabel }
            : {}),
      };
      delete row.watcherParts;
      delete row.request.watcherPartSnapshots;
      row.watcherConsolidationBoundary = true;
      delete row.editLocked;
      delete row.editLockOwner;
    };
    const editMutation = (
      edited: ChatSendMessageRequest,
    ): ChatQueuePersistenceMutation => ({
      type: 'edit',
      request: edited,
      ...(custody && { custody }),
      ...(restoredAsyncQuestionId ? { restoredAsyncQuestionId } : {}),
      ...(commandResult ? { commandResult } : {}),
    });
    // A steer or drain must never see edited text before its owner commits.
    if (canCommit || custody) {
      const edited: HostQueuedMessage = { ...message };
      applyEdit(edited);
      const persistence = this.commitGuarded(
        request,
        entry,
        entry.queue.map((candidate) =>
          candidate === message ? edited : candidate,
        ),
        editMutation(edited.request),
        canCommit,
        () => {
          const live = entry.queue.find(
            (candidate) => candidate.id === message.id,
          );
          if (live) applyEdit(live);
        },
      );
      if (persistence) await persistence;
    } else {
      const previousRequest = message.request;
      const previousWatcherParts = message.watcherParts;
      const previousWatcherConsolidationBoundary =
        message.watcherConsolidationBoundary;
      const previousRevision = message.revision;
      const previousRunNowGrant = message.runNowGrant;
      const previousSteerRefusal = message.steerRefusal;
      applyEdit(message);
      try {
        const persistence = this.broadcast(
          request,
          entry,
          editMutation(message.request),
        );
        if (persistence) await persistence;
      } catch (error) {
        // The edit never changes an ordinary row's plugin fields: keep them,
        // so a plugin change made while this save was pending stays. Generated
        // input takes no plugin change, so it gets its own back (CAN-8601).
        const {
          pluginSelections: _pluginSelections,
          deferredToolsAllowed: _deferredToolsAllowed,
          ...restored
        } = previousRequest;
        void _pluginSelections;
        void _deferredToolsAllowed;
        const { pluginSelections, deferredToolsAllowed } = message.request;
        message.request = isGeneratedInputRequest(previousRequest)
          ? previousRequest
          : {
              ...restored,
              ...(pluginSelections === undefined ? {} : { pluginSelections }),
              ...(deferredToolsAllowed === undefined
                ? {}
                : { deferredToolsAllowed }),
            };
        if (previousRevision === undefined) delete message.revision;
        else message.revision = previousRevision;
        // The edit never happened, so neither did its drop of the grant.
        if (previousRunNowGrant && message.runNowGrant === undefined)
          message.runNowGrant = previousRunNowGrant;
        if (previousSteerRefusal) message.steerRefusal = previousSteerRefusal;
        if (previousWatcherParts) message.watcherParts = previousWatcherParts;
        else delete message.watcherParts;
        if (previousWatcherConsolidationBoundary) {
          message.watcherConsolidationBoundary = true;
        } else {
          delete message.watcherConsolidationBoundary;
        }
        this.broadcastBestEffort(request, entry);
        throw error;
      }
    }
    this.committedMessageFallbackRetries.delete(
      chatQueueRowKey(request, message.id),
    );
    this.clearBackgroundWorkHold(entry, message.id);
    this.clearExternalRetryPark(entry, message.id);
    this.markSteeringEligibility(entry);
    if (
      this.getTurnPhase(request, entry) !== 'foreground' &&
      entry.queue[this.nextDispatchableRowIndex(entry)]?.id === message.id
    ) {
      void this.drain(request, entry);
    }
    // The edited request may carry different settings.
    this.refreshRestartHold(request);
    return 'applied';
  }

  /**
   * Places `entryId` before `beforeEntryId`, or at the tail when it is null.
   * The complete canonical order commits (with the command receipt) before it
   * is acknowledged or published; a failed commit restores the prior order.
   * Internal delegation deliveries are not part of the public queue, so they
   * can be neither moved nor used as an anchor.
   */
  public async move(
    target: ChatQueueTarget,
    entryId: string,
    beforeEntryId: string | null,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7877). */
    canCommit?: ChatPairingCheck,
  ): Promise<ChatQueueMutationResult> {
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(target));
    const isPublic = (message: HostQueuedMessage): boolean =>
      !message.request.managedDelegationDeliveryId;
    const message = entry?.queue.find(
      (candidate) => candidate.id === entryId && isPublic(candidate),
    );
    if (!entry || !message) return 'not_found';
    const anchor =
      beforeEntryId === null
        ? undefined
        : entry.queue.find(
            (candidate) =>
              candidate.id === beforeEntryId && isPublic(candidate),
          );
    if (beforeEntryId !== null && !anchor) return 'not_found';
    // Moving while an edit is open would shift the row under the editor, and
    // a dispatch or another queue operation owns the current order.
    if (
      entry.recoveryInFlight ||
      entry.dispatchInFlight ||
      (entry.cancelsInFlight ?? 0) > 0 ||
      entry.frozenForDeletion === true ||
      entry.queue.some((candidate) => this.isEffectivelyLocked(candidate))
    )
      return 'busy';
    if (isStaleEntry(message, guard)) return 'conflict';
    assertChatPairingAuthorized(canCommit);
    // By id, so a remote move made on commit still finds rows that were
    // replaced (plugin approval) while its save was pending.
    const reorder = (): void => {
      const moving = entry.queue.find(
        (candidate) => candidate.id === entryId && isPublic(candidate),
      );
      const before =
        beforeEntryId === null
          ? undefined
          : entry.queue.find(
              (candidate) =>
                candidate.id === beforeEntryId && isPublic(candidate),
            );
      if (!moving || (beforeEntryId !== null && !before) || before === moving)
        return;
      const reordered = entry.queue.filter((candidate) => candidate !== moving);
      const index = before ? reordered.indexOf(before) : reordered.length;
      reordered.splice(index, 0, moving);
      entry.queue = reordered;
      // A tail move must not put a visible row behind hidden deliveries.
      prioritizeQueue(entry);
    };
    const previousOrder = entry.queue.map((candidate) => candidate.id);
    if (!canCommit) reorder();
    const recoveryGuard = this.acquireRecoveryGuard(entry, 'chat_queue.move');
    entry.reorderInFlight = true;
    const wait = this.beginRecoveryWait(entry, 'chat_queue.move');
    try {
      wait.phase('queue_persistence');
      const mutation: ChatQueuePersistenceMutation = {
        type: 'move',
        ...(commandResult ? { commandResult } : {}),
      };
      const persistence = canCommit
        ? this.commitGuarded(
            target,
            entry,
            this.proposedQueue(entry, reorder),
            mutation,
            canCommit,
            reorder,
          )
        : this.broadcast(target, entry, mutation);
      if (persistence) await persistence;
      // A reorder is a user action on the queue, like an edit or cancel.
      delete entry.externalRetryParked;
    } catch (error) {
      // A remote move changed nothing before its save committed.
      if (!canCommit) {
        // Restore by id: rows can be replaced (plugin approval) or appended
        // while the commit is pending. Appended rows keep their tail order.
        const current = new Map(
          entry.queue.map((candidate) => [candidate.id, candidate]),
        );
        const known = new Set(previousOrder);
        entry.queue = [
          ...previousOrder.flatMap((id) => current.get(id) ?? []),
          ...entry.queue.filter((candidate) => !known.has(candidate.id)),
        ];
        prioritizeQueue(entry);
        this.broadcastBestEffort(target, entry);
      }
      throw error;
    } finally {
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      delete entry.reorderInFlight;
      // A new head changes what can steer and what drains next.
      this.markSteeringEligibility(entry);
      if (this.getTurnPhase(target, entry) !== 'foreground')
        void this.drain(target, entry);
    }
    return 'applied';
  }

  public async cancel(
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7877). */
    canCommit?: ChatPairingCheck,
    /**
     * A one-window controller's cancel acts only on a live queued row,
     * never a terminal's retained input (CAN-8532).
     */
    liveRowsOnly = false,
  ): Promise<ChatQueueMutationResult> {
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(target));
    const index =
      entry?.queue.findIndex((message) => message.id === entryId) ?? -1;
    if (!entry || index < 0) {
      if (liveRowsOnly) return 'not_found';
      return (
        this.#dependencies.cancelRetainedTerminalAgentInput?.(
          target,
          entryId,
          guard,
          canCommit,
        ) ?? Promise.resolve('not_found' as const)
      );
    }
    const queued = entry.queue[index];
    if (hiddenFromPairedCaller(queued, canCommit)) return 'not_found';
    if (entry.recoveryInFlight) return 'busy';
    if (queued && isStaleEntry(queued, guard)) return 'conflict';
    assertChatPairingAuthorized(canCommit);
    const message = queued;
    if (!message) return 'not_found';
    const remove = (): void => {
      const at = entry.queue.findIndex(
        (candidate) => candidate.id === message.id,
      );
      if (at >= 0) entry.queue.splice(at, 1);
    };
    if (!canCommit) entry.queue.splice(index, 1);
    entry.cancelsInFlight = (entry.cancelsInFlight ?? 0) + 1;
    // A held delivery's replay waits for this cancel, then finds it retired.
    const hostId = this.holdsHostDelivery(message.request)
      ? message.request.userMessageId
      : undefined;
    const releaseHost = hostId && lockHostDelivery(entry, hostId);
    try {
      const mutation: ChatQueuePersistenceMutation = {
        type: 'cancel',
        request: message.request,
        ...(commandResult ? { commandResult } : {}),
      };
      const persistence = canCommit
        ? this.commitGuarded(
            target,
            entry,
            this.proposedQueue(entry, remove),
            mutation,
            canCommit,
            remove,
          )
        : this.broadcast(target, entry, mutation);
      if (persistence) await persistence;
      if (hostId) (entry.retiredHostDeliveries ??= new Set()).add(hostId);
    } catch (error) {
      // A remote cancel leaves its row in the queue until its save commits.
      if (!canCommit) {
        const released = this.dropClosedHold(message);
        this.insertQueuedMessage(entry, message, index);
        this.broadcastBestEffort(target, entry);
        if (released) this.scheduleDrain(target, entry, 0);
      }
      throw error;
    } finally {
      entry.cancelsInFlight = (entry.cancelsInFlight ?? 1) - 1;
      if (releaseHost) releaseHost();
    }
    // A cancelled agent row may hold the input a refused send kept for its
    // retry (CAN-8931): withdraw it so it never stays sending.
    if (message.request.agentSenderProvenance)
      void this.#dependencies
        .withdrawRetainedTerminalAgentInput?.(message.request)
        .catch((error) =>
          this.#warn(
            "[chat-queue] Could not withdraw a cancelled row's terminal input:",
            error,
          ),
        );
    this.releaseWatcherAuthority(message.request);
    this.committedMessageFallbackRetries.delete(
      chatQueueRowKey(target, message.id),
    );
    this.clearBackgroundWorkHold(entry, message.id);
    if (entry.queue.length === 0) delete entry.creditHold;
    this.clearExternalRetryPark(entry, message.id);
    this.markSteeringEligibility(entry);
    if (this.getTurnPhase(target, entry) !== 'foreground')
      void this.drain(target, entry);
    return 'applied';
  }

  public async force(
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7877). */
    canCommit?: ChatPairingCheck,
    /**
     * Host-only: this force is a Run now pressed in this computer's window
     * (CAN-7947), the only force that may release a held row.
     */
    releaseHold?: true,
  ): Promise<ChatQueueMutationResult> {
    // Like the other queue actions, Run now starts from the queue a pending
    // pairing-checked save leaves (CAN-7877).
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    assertChatPairingAuthorized(canCommit);
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return 'not_found';
    const message = entry.queue.find((candidate) => candidate.id === entryId);
    if (!message || hiddenFromPairedCaller(message, canCommit))
      return 'not_found';
    // Nothing re-authorizes a held remote row (CAN-7947). Only a Run now
    // pressed here releases it, for the revision that person saw: a queue
    // drain, another computer's Run now, or a row changed since is busy. A
    // reconnect or re-pairing never releases it. The hold comes off only as
    // the row leaves for dispatch; every exit that doesn't dispatch it
    // leaves it held.
    const releasesHold = isHeldRemoteRow(message);
    if (
      releasesHold &&
      (canCommit !== undefined ||
        releaseHold !== true ||
        guard?.entryRevision === undefined ||
        isStaleEntry(message, guard))
    )
      return 'busy';
    // A row behind a worktree setup hold is locked from Run now
    // (`forceLocked`): its worktree has no checkout until setup ends.
    if (entry.worktreeSetupHold !== undefined) return 'busy';
    if (this.holdsHostDelivery(message.request)) return 'busy';
    if (entry.creditHold) {
      await this.refreshCreditHold(entry);
      if (this.entries.get(chatQueueKey(target)) !== entry) return 'not_found';
      if (!entry.creditHold?.funded) {
        this.scheduleDrain(target, entry, 5000);
        return 'busy';
      }
    }
    if (
      message.request.agentSent ||
      message.request.agentSenderProvenance ||
      message.request.hiddenContext?.kind === 'agent-sender-context'
    )
      await this.#dependencies.revalidateAgentSenderRequest?.(message.request);
    if (
      message.request.agentSendSetup &&
      (await this.#dependencies.agentSendTargetReadiness?.(message.request)) ===
        'pending'
    )
      return 'busy';
    // A pairing-checked save (a paired edit) that started during the awaits
    // above lands first, so the checks below, another operation's recovery
    // included, see the live queue and row, never one an edit is replacing.
    // Nothing awaits between them and taking recovery.
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    if (this.entries.get(chatQueueKey(target)) !== entry) return 'not_found';
    // A terminal notification can release turnActive before the provider
    // dispatch promise finishes unwinding. Leave the queued row intact until
    // the existing completion path can drain it instead of overlapping a
    // second dispatch (or a recovery operation) for the same chat.
    if (
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.reservation !== undefined
    )
      return 'busy';
    // The awaits above can let a cancel or edit remove the row; never cancel
    // the active turn for a forced row that no longer exists.
    if (!entry.queue.includes(message)) return 'not_found';
    // Nor for a controller unpaired during them (CAN-7877).
    assertChatPairingAuthorized(canCommit);
    // Another computer's Run now never sends a row someone is editing: a
    // remote hold names no owner yet (CAN-8548), so only this computer's own
    // Run now takes it out of the editor (CAN-8532).
    if (canCommit && this.isEffectivelyLocked(message)) return 'busy';
    // Nor does any Run now stop the turn for a row its own sender can no
    // longer send: dispatch would refuse it, leaving nothing in the turn's
    // place (CAN-8532).
    if (message.canCommit && !message.canCommit()) return 'busy';
    const key = chatQueueKey(target);
    const heldAtStart = entry.backgroundWorkHold?.has(message.id) === true;
    const creditHoldAtStart = entry.creditHold;
    const epoch = entry.operationEpoch ?? 0;
    const recoveryGuard = this.acquireRecoveryGuard(entry, 'chat_queue.force');
    const wait = this.beginRecoveryWait(entry, 'chat_queue.force');
    let releaseForceAdmission: (() => void) | undefined;
    try {
      if (guard?.admitForce)
        releaseForceAdmission = await guard.admitForce(message.request);
      if (this.entries.get(key) !== entry || !entry.queue.includes(message))
        return 'not_found';
      if (isStaleEntry(message, guard)) return 'conflict';
      // An accepted prompt that may still start keeps the chat, so this row
      // could not be sent. Answer before stopping or releasing anything.
      if (this.awaitsLiveDispatchStart(target, entry)) return 'busy';
      // Cancel a genuinely active provider turn BEFORE removing the row: if
      // cancel rejects, the queued message stays intact and the turn gate is
      // untouched, instead of the row being lost and turnActive wedged true.
      const activity = this.readTurnActivity(target, entry);
      // A turn this queue dispatched can sit idle in the provider while it
      // waits on an approval or a question. Interrupt stops that turn too.
      const pausedOnUserDecision =
        entry.turnActive &&
        this.#dependencies.hasPendingUserDecision?.(target) === true;
      if (activity.hasForegroundProviderWork || pausedOnUserDecision) {
        const interruptedTurnUserMessageId = entry.activeTurnUserMessageId;
        assertChatPairingAuthorized(canCommit);
        wait.phase('cancel_provider');
        // At Stop's commit point, both the controller and the row's own
        // sender must still be paired, or the turn keeps running (CAN-8532).
        const rowCheck = message.canCommit;
        await this.#dependencies.cancel(
          target,
          canCommit || rowCheck || guard?.beforeInterrupt
            ? {
                beforeInterrupt: (): void => {
                  guard?.beforeInterrupt?.();
                  assertChatPairingAuthorized(canCommit);
                  if (
                    rowCheck?.() === false ||
                    !entry.queue.includes(message) ||
                    isStaleEntry(message, guard)
                  )
                    throw classifyError(
                      new Error(
                        'The queued message changed. Refresh and try again.',
                      ),
                      'external.state_changed',
                    );
                },
              }
            : undefined,
        );
        if (
          this.entries.get(key) !== entry ||
          (entry.operationEpoch ?? 0) !== epoch ||
          entry.reservation !== undefined
        )
          return 'busy';
        try {
          wait.phase('settle_cancelled_turn');
          await this.#dependencies.settleCancelledTurn(
            target,
            interruptedTurnUserMessageId,
          );
        } catch (error) {
          // UI settlement is best-effort. Once provider cancellation succeeds,
          // a renderer notification failure must not wedge the host queue gate.
          this.#warn(
            '[chat-queue] Failed to settle cancelled turn before forced dispatch:',
            error,
          );
        }
        if (
          this.entries.get(key) !== entry ||
          (entry.operationEpoch ?? 0) !== epoch ||
          entry.reservation !== undefined
        )
          return 'busy';
        this.retireTurnGate(entry);
      } else {
        // A reservation is an admission owner, not provider work to cancel.
        // Leave the queue untouched until its owner releases or receives its
        // terminal rather than force-dispatching across that owner.
        if (entry.reservation) return 'busy';
        // Background agent streams can outlive their root turn. A stale host
        // gate must not sweep provider input and interrupt those agents.
        if (entry.turnActive) {
          const isCurrent = (): boolean =>
            this.entries.get(key) === entry &&
            (entry.operationEpoch ?? 0) === epoch &&
            entry.reservation === undefined &&
            entry.frozenForDeletion !== true;
          if (!(await this.settleDeadRoot(target, entry, isCurrent)))
            return 'busy';
          this.retireTurnGate(entry);
          this.broadcastBestEffort(target, entry);
        }
      }
      // Re-resolve after the await — a concurrent cancel/edit may have mutated
      // the queue while the turn cancellation was in flight.
      const index = entry.queue.findIndex(
        (candidate) => candidate.id === entryId,
      );
      if (index < 0) {
        // The row was removed concurrently; still drain the head we just freed.
        this.scheduleDrain(target, entry, 0);
        return 'not_found';
      }
      if (
        this.entries.get(key) !== entry ||
        (entry.operationEpoch ?? 0) !== epoch ||
        entry.reservation !== undefined
      ) {
        return 'busy';
      }
      assertChatPairingAuthorized(canCommit);
      // A remote Run now refused before its row is sent leaves the row as it
      // was: no live-session override, the same background-work hold and
      // retry count (CAN-7877).
      const rowKey = chatQueueRowKey(target, message.id);
      const liveSessionSettingsAtStart = message.liveSessionSettings;
      const fallbackRetriesAtStart =
        this.committedMessageFallbackRetries.get(rowKey);
      const requestBeforeForce = message.request;
      const undo = (): void => {
        message.request = requestBeforeForce;
        if (liveSessionSettingsAtStart === undefined)
          delete message.liveSessionSettings;
        else message.liveSessionSettings = liveSessionSettingsAtStart;
        if (heldAtStart) {
          entry.backgroundWorkHold ??= new Set();
          entry.backgroundWorkHold.add(message.id);
        }
        if (fallbackRetriesAtStart !== undefined)
          this.committedMessageFallbackRetries.set(
            rowKey,
            fallbackRetriesAtStart,
          );
      };
      // Run now on a held row sends it with the live session's settings. The
      // saved request keeps the user's settings for a later turn.
      if (heldAtStart && !isGeneratedInputRequest(message.request)) {
        message.liveSessionSettings = true;
      }
      this.clearBackgroundWorkHold(entry, message.id);
      this.committedMessageFallbackRetries.delete(rowKey);
      if (releasesHold) delete message.heldRemote;
      const earlierGrant = message.runNowGrant;
      const prePress =
        earlierGrant?.prePress ??
        (entry.externalRetryParked === message.id ? 'parked' : 'queued');
      if (guard?.legacyCodexEffort) {
        message.request = { ...message.request, legacyCodexEffort: true };
      }
      entry.queue.splice(index, 1);
      // A remote Run now clears its row's explicit-retry park only once its
      // dispatch returns, so a refusal leaves the park as a newer send left
      // it (CAN-7877).
      const parkGenerationAtDispatch = entry.externalRetryParkGeneration;
      if (!canCommit) this.clearExternalRetryPark(entry, message.id);
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      // Only the dispatch's own restore means nothing was sent. A row put
      // back later (a credit refusal after handoff) was still applied.
      let restoredByDispatch = false;
      let controllerRefused = false;
      let dispatched: ChatQueueDispatchResult;
      try {
        dispatched = await this.dispatchDequeued(
          message,
          entry,
          (): void => {
            restoredByDispatch = true;
            if (guard?.legacyCodexEffort) message.request = requestBeforeForce;
            if (releasesHold) message.heldRemote = true;
            if (this.dropClosedHold(message))
              this.scheduleDrain(target, entry, 0);
            this.insertQueuedMessage(entry, message, index);
          },
          { type: 'force', request: message.request },
          commandResult,
          canCommit
            ? {
                canCommit,
                undo: (): void => {
                  undo();
                  // A refused press leaves no grant of its own: the row keeps
                  // whatever grant it had before (CAN-9227).
                  if (earlierGrant) message.runNowGrant = earlierGrant;
                  else delete message.runNowGrant;
                },
              }
            : undefined,
          // A Run now's authority takes effect only once its dequeue commits
          // (CAN-9227): it replaces an earlier grant then, and this computer's
          // own Run now ends any.
          (): void => {
            if (canCommit)
              message.runNowGrant = { controllerCheck: canCommit, prePress };
            else delete message.runNowGrant;
          },
        );
      } catch (error) {
        controllerRefused = error instanceof ChatSendAuthorizationRevokedError;
        throw error;
      } finally {
        // Unless the controller refused or this dispatch parked the queue
        // again itself; a failure for another reason must not leave it parked.
        if (
          canCommit &&
          !controllerRefused &&
          entry.externalRetryParkGeneration === parkGenerationAtDispatch
        ) {
          this.clearExternalRetryPark(entry, message.id);
        }
      }
      if (entry.creditHold === creditHoldAtStart) delete entry.creditHold;
      this.markSteeringEligibility(entry);
      // A dispatch that backed off put the row back: nothing was sent and no
      // receipt was written, so answer busy rather than applied. A refused
      // dispatch (a Stop that invalidated it before handoff) retired the row.
      if (restoredByDispatch || dispatched === 'restored') return 'busy';
      // Applied only for a confirmed handoff: a refused or cancelled dispatch
      // retired the row without sending it.
      return dispatched === 'handed-off' ? 'applied' : 'not_found';
    } finally {
      releaseForceAdmission?.();
      if (releasesHold && entry.queue.includes(message))
        message.heldRemote = true;
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      if (this.getTurnPhase(target, entry) !== 'foreground')
        this.scheduleDrain(target, entry, 500);
      this.schedulePendingGeneratedSteering(entry);
    }
  }

  /**
   * Recompute whether the chat's current settings would restart its session
   * while native background work is live (`restartHeldByBackgroundWork`).
   * Settings setters call this after persisting a change.
   */
  public refreshRestartHold(target: ChatQueueTarget): void {
    const key = chatQueueKey(target);
    const existingEntry = this.entries.get(key);
    if (
      existingEntry?.frozenForDeletion === true ||
      existingEntry?.discardedForDeletion === true
    ) {
      return;
    }
    // A settings change can happen before a user has queued anything for this
    // chat. Still publish its derived composer flag on the first refresh.
    this.getOrCreateEntry(target);
    const existing = this.restartHoldRefreshes.get(key);
    if (existing) {
      existing.revision += 1;
      return;
    }
    const state: RestartHoldRefreshState = { revision: 1 };
    this.restartHoldRefreshes.set(key, state);
    void this.refreshRestartHoldUntilCurrent(target, key, state);
  }

  private async refreshRestartHoldUntilCurrent(
    target: ChatQueueTarget,
    key: string,
    state: RestartHoldRefreshState,
  ): Promise<void> {
    try {
      while (this.restartHoldRefreshes.get(key) === state) {
        const revision = state.revision;
        const entryAtStart = this.entries.get(key);
        if (
          !entryAtStart ||
          entryAtStart.frozenForDeletion === true ||
          entryAtStart.discardedForDeletion === true
        ) {
          return;
        }
        let restartHeld = false;
        // Each row dispatches its own saved request, so each is judged on it.
        const rowChanges = new Map<string, SettingsHeldChange[]>();
        try {
          if (this.hasNativeBackgroundWork(target)) {
            const persistedOptions =
              await (this.#dependencies.readPersistedTabOptions?.(target) ??
                Promise.resolve({}));
            const settingsRequest: ChatSendMessageRequest = {
              ...target,
              userMessageId: 'chat-queue-restart-hold-refresh',
              text: '',
              ...persistedOptions,
            };
            const decision = await (this.#dependencies.decideTurnSessionReuse?.(
              settingsRequest,
            ) ?? turnSessionReuse.decideTurnSessionReuse(settingsRequest));
            restartHeld =
              this.hasNativeBackgroundWork(target) &&
              (this.#dependencies.holdsForBackgroundWork?.(target, decision) ??
                turnSessionReuse.holdsForBackgroundWork(target, decision));
            // Mirrors dispatch: generated input runs on the live settings,
            // and a refused row whose Plan/proposal restrictions match the
            // live session runs on them too, so only a still-refused row waits.
            const decide = (
              request: ChatSendMessageRequest,
              options?: { deferRecreateMarkers?: boolean },
            ): Promise<TurnSessionReuseDecision> =>
              this.#dependencies.decideTurnSessionReuse?.(request, options) ??
              turnSessionReuse.decideTurnSessionReuse(request, options);
            for (const message of [...entryAtStart.queue]) {
              if (
                isInternalChatRequest(message.request) ||
                isGeneratedInputRequest(message.request)
              )
                continue;
              let rowDecision = await decide(message.request);
              if (
                (this.#dependencies.holdsForBackgroundWork?.(
                  target,
                  rowDecision,
                ) ??
                  turnSessionReuse.holdsForBackgroundWork(
                    target,
                    rowDecision,
                  )) &&
                turnSessionReuse.liveSettingsKeepRestrictions(message.request)
              )
                rowDecision = await decide(
                  turnSessionReuse.applyLiveSessionSettings({
                    ...message.request,
                    useLiveSessionSettings: true,
                  }),
                  { deferRecreateMarkers: true },
                );
              if (
                this.hasNativeBackgroundWork(target) &&
                (this.#dependencies.holdsForBackgroundWork?.(
                  target,
                  rowDecision,
                ) ??
                  turnSessionReuse.holdsForBackgroundWork(target, rowDecision))
              )
                rowChanges.set(
                  message.id,
                  turnSessionReuse.settingsHeldChanges(rowDecision),
                );
            }
          }
        } catch (error) {
          // This field is advisory only. Settings reads must never fail a send
          // or the queue if the target was deleted or the tab is unavailable.
          this.#warn(
            '[chat-queue] Could not refresh native background-work restart hold:',
            error,
          );
          restartHeld = false;
        }
        if (state.revision !== revision) continue;
        // Re-read after the awaits: deletion can start while settings load.
        if (
          this.entries.get(key) === entryAtStart &&
          !isEntryBeingDeleted(entryAtStart)
        ) {
          const previouslyHeld =
            entryAtStart.restartHeldByBackgroundWork === true;
          let changed = previouslyHeld !== restartHeld;
          if (restartHeld) entryAtStart.restartHeldByBackgroundWork = true;
          else delete entryAtStart.restartHeldByBackgroundWork;
          for (const message of entryAtStart.queue) {
            const next = rowChanges.get(message.id);
            if (message.restartHeldChanges?.join() === next?.join()) continue;
            changed = true;
            if (next) message.restartHeldChanges = next;
            else delete message.restartHeldChanges;
          }
          if (changed) this.broadcastBestEffort(target, entryAtStart, false);
        }
        return;
      }
    } catch (error) {
      // The refresh is deliberately best-effort and has no effect on dispatch.
      this.#warn(
        '[chat-queue] Could not refresh native background-work restart hold:',
        error,
      );
    } finally {
      if (this.restartHoldRefreshes.get(key) === state)
        this.restartHoldRefreshes.delete(key);
    }
  }

  /** Live native-task notifications are queue wakeups, not managed delegation events. */
  public onNativeBackgroundWorkChanged(sessionKey: string): void {
    for (const entry of Array.from(this.entries.values())) {
      const target = entry.target;
      if (
        buildChatSessionKey(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ) !== sessionKey
      ) {
        continue;
      }
      this.refreshRestartHold(target);
      if (!this.hasNativeBackgroundWork(target)) {
        if (this.clearBackgroundWorkHold(entry))
          this.broadcastBestEffort(target, entry, false);
      }
      if (
        entry.queue.length > 0 &&
        !this.isBackgroundWorkHoldActive(target, entry) &&
        !entry.dispatchInFlight &&
        !entry.recoveryInFlight &&
        this.getTurnPhase(target, entry) !== 'foreground'
      ) {
        this.scheduleDrain(target, entry, 0);
      }
    }
  }

  public invalidatePendingInputOperations(target: ChatQueueTarget): void {
    const key = chatQueueKey(target);
    const entry = this.getOrCreateEntry(target);
    entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
    delete entry.revivalLeaseRootId;
    delete entry.revivalTerminalReleaseRootId;
    // Invalidate dormant origin without lifting the guard on a live turn
    // while Stop or teardown is still in flight.
    if (entry.activeTurnUserMessageId !== entry.automationInputId)
      delete entry.automationInputId;
    this.pendingInertRevivalLeases.delete(key);
  }

  public releaseInputOwnership(target: ChatQueueTarget): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry) this.releaseUnownedTurnGate(target, entry);
    if (entry) this.markSteeringEligibility(entry);
    const retired =
      this.#dependencies.retiredChatScopeReason?.(
        target.projectId,
        target.worktreeId,
      ) !== null;
    if (
      !entry ||
      (!retired && this.getTurnPhase(target, entry) === 'foreground') ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      (!retired && entry.authenticationPause !== undefined) ||
      (!retired && entry.worktreeSetupHold !== undefined) ||
      entry.queue.length === 0 ||
      entry.drainTimer
    ) {
      return;
    }
    this.scheduleDrain(target, entry, 0);
  }

  public async steer(
    target: ChatQueueTarget,
    entryId: string,
    receipt: ChatQueueCommandResult & { commandAttempt?: number },
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7947). */
    canCommit?: ChatPairingCheck,
    /** An automatic steer of a typed send (CAN-8967). */
    typed?: TypedSteer,
  ): Promise<ChatQueueMutationResult> {
    // Like Run now, a steer starts from the queue a pending pairing-checked
    // save leaves, and is refused once its controller is unpaired.
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    assertChatPairingAuthorized(canCommit);
    const entry = this.entries.get(chatQueueKey(target));
    const index =
      entry?.queue.findIndex((message) => message.id === entryId) ?? -1;
    const message = entry?.queue[index];
    if (!entry || !message || hiddenFromPairedCaller(message, canCommit))
      return 'not_found';
    if (
      entry.recoveryInFlight ||
      !canSteerQueuedMessage(
        entry,
        this.withoutDeadHold(message),
        this.getTurnPhase(target, entry),
        this.#dependencies,
      )
    )
      return 'busy';
    const operationEpoch = entry.operationEpoch ?? 0;
    if (
      message.request.agentSendSetup &&
      (await this.#dependencies.agentSendTargetReadiness?.(message.request)) ===
        'pending'
    )
      return 'busy';
    await this.#dependencies.revalidateAgentSenderRequest?.(message.request);
    if (receipt.agentSteeringActor)
      await this.#dependencies.revalidateAgentSteeringActor?.(
        receipt.agentSteeringActor,
        target.projectId,
        message.request.agentSenderProvenance,
      );
    if (guard?.beforeSteer) await guard.beforeSteer();
    // An edit whose save started during the awaits above lands first, as for
    // Run now: the row is then claimed with no await in between (CAN-8532).
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    // The awaits above let a cancel or drain move rows; re-find by identity.
    const current = entry.queue.indexOf(message);
    if (this.entries.get(chatQueueKey(target)) !== entry || current < 0)
      return 'not_found';
    if (
      entry.recoveryInFlight ||
      !canSteerQueuedMessage(
        entry,
        this.withoutDeadHold(message),
        this.getTurnPhase(target, entry),
        this.#dependencies,
      )
    )
      return 'busy';
    if (isStaleEntry(message, guard)) return 'conflict';
    assertChatPairingAuthorized(canCommit);
    const recoveryGuard = this.acquireRecoveryGuard(
      entry,
      'chat_queue.steer_queued',
    );
    const wait = this.beginRecoveryWait(entry, 'chat_queue.steer_queued');
    entry.queue.splice(current, 1);
    // Its durable copy remains until the claim's queue write commits, or
    // until a refused steer puts the row back.
    entry.steerPreclaimRow = { message, index: current };
    (entry.reservedRowIds ??= new Set()).add(message.id);
    const releaseRow = (): void => {
      entry.reservedRowIds?.delete(message.id);
      // A state read that captured the old queue may still be hydrating; the
      // known id is pruned only after every overlapping read has ended.
      entry.persistedInputIds.add(message.id);
    };
    this.clearBackgroundWorkHold(entry, message.id);
    let claimed = false;
    let restoredDurably = false;
    let suppressDrain = false;
    try {
      // Lazy by design: chat-state constructs and calls this queue singleton,
      // so a static reverse import would create an initialization cycle. The
      // packaged Electron main build exercises this local import path.
      wait.phase('steer_queued_input');
      const steered = await this.#dependencies.steerQueued?.(
        guard?.legacyCodexEffort
          ? { ...message.request, legacyCodexEffort: true }
          : message.request,
        () => entry.queue.map((r) => r.id),
        {
          ...receipt,
          outcome: 'applied',
          entityId: target.chatId,
          ...(receipt.agentSteeringActor?.kind === 'pipeline'
            ? {
                queuedMessageId: entryId,
                queueRevision: message.revision ?? 1,
                precedingQueueIds: entry.queue
                  .slice(0, current)
                  .map((row) => row.id),
              }
            : {}),
        },
        () => {
          claimed = true;
          this.clearExternalRetryPark(entry, message.id);
          delete entry.steerPreclaimRow;
          // Durable ownership has moved to input delivery. Release the queue
          // operation before provider submission so a proven rejection can
          // restore this same row as ordinary queued input.
          this.releaseRecoveryGuard(entry, recoveryGuard);
          this.finishRecoveryWait(entry, wait);
          this.broadcastBestEffort(target, entry, true, releaseRow);
        },
        message.origin,
        'restore',
        // The controller steering now and the sender that queued the row:
        // either one unpaired stops the steer (CAN-7947).
        { actor: canCommit, row: message.canCommit },
        // The claim takes this queue copy; no later save brings it back.
        message.id,
        // Until the claim, nothing else may be queued; rows that arrive
        // after it queue behind a refused steer's restore at the head.
        typed && {
          steerTurnId: typed.steerTurnId,
          stillAdmitted: (): boolean =>
            typed.stillAdmitted() && (claimed || entry.queue.length === 0),
        },
      );
      const provenance = message.request.agentSenderProvenance;
      if (
        steered === false &&
        receipt.agentSteeringActor?.kind === 'pipeline' &&
        provenance &&
        'agentOrigin' in provenance &&
        provenance.agentOrigin
      )
        return 'busy';
      return 'applied';
    } catch (error) {
      if (!claimed) {
        delete entry.steerPreclaimRow;
        if (entry.discardedForDeletion !== true)
          this.insertQueuedMessage(entry, message, current);
        const epochUnchanged = (entry.operationEpoch ?? 0) === operationEpoch;
        const ordinaryFallback =
          hasOrdinarySteerFallback(error) &&
          epochUnchanged &&
          entry.frozenForDeletion !== true &&
          entry.discardedForDeletion !== true;
        if (!epochUnchanged) suppressDrain = true;
        try {
          if (entry.discardedForDeletion !== true) {
            wait.phase('restore_queue_persistence');
            const persistence = this.broadcast(target, entry);
            if (persistence) await persistence;
            restoredDurably = true;
          }
        } catch (persistenceError) {
          suppressDrain = true;
          if (ordinaryFallback) throw persistenceError;
          this.#warn(
            '[chat-queue] Could not durably restore queued input after Steer refusal:',
            persistenceError,
          );
        }
        if (ordinaryFallback) {
          if (
            (entry.operationEpoch ?? 0) !== operationEpoch ||
            entry.frozenForDeletion === true ||
            entry.discardedForDeletion === true
          ) {
            suppressDrain = true;
            return 'busy';
          }
          // Only an authorized fallback is an explicit retry. A controller
          // unpaired during the restore must leave the row parked (CAN-7947).
          assertChatPairingAuthorized(canCommit);
          this.clearExternalRetryPark(entry, message.id);
          return 'applied';
        }
        if (hasOrdinarySteerFallback(error)) {
          suppressDrain = true;
          return 'busy';
        }
      }
      throw error;
    } finally {
      if (entry.steerPreclaimRow?.message === message)
        delete entry.steerPreclaimRow;
      if (!claimed) releaseRow();
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      this.broadcastBestEffort(target, entry, restoredDurably);
      if (!suppressDrain && this.getTurnPhase(target, entry) !== 'foreground')
        this.scheduleDrain(target, entry, 0);
      this.schedulePendingGeneratedSteering(entry);
    }
  }

  /**
   * R1 (CAN-8967): a typed send that is the chat's only queued row, for the
   * running turn it names, is steered once, as if Steer were pressed. Anything
   * else leaves it queued with its reason. There is no automatic retry.
   */
  private steerTypedSendOnce(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
  ): void {
    const steerTurnId = message.request.steerTurnId;
    if (steerTurnId === undefined) return;
    const stillAdmitted = (): boolean =>
      this.entries.get(chatQueueKey(target)) === entry &&
      this.#dependencies.typedSteeringEnabled?.() === true &&
      entry.activeTurnUserMessageId === steerTurnId;
    const turnPhase = this.getTurnPhase(target, entry);
    if (
      !stillAdmitted() ||
      entry.queue.length !== 1 ||
      entry.queue[0] !== message ||
      !canSteerQueuedMessage(entry, message, turnPhase, this.#dependencies) ||
      // Changed settings apply on the next turn; never steer the old one.
      typedSteerSettingsChange(entry, message, turnPhase, this.#dependencies)
    )
      return;
    this.steer(
      target,
      message.id,
      { commandId: `typed-steer:${message.id}`, outcome: 'applied' },
      { entryRevision: message.revision ?? 1 },
      undefined,
      { steerTurnId, stillAdmitted },
    ).catch((error: unknown) => {
      this.#warn('[chat-queue] A typed send stays queued:', error);
    });
  }

  private isQueueEntryClosing(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    return (
      this.entries.get(chatQueueKey(target)) !== entry ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    );
  }

  public async restoreWithdrawnInput(
    request: ChatSendMessageRequest,
    rowId: string,
    receipt: ChatQueueCommandResult | undefined,
    epoch: number,
    origin: ChatQueueOrigin = 'desktop',
    restoredAsyncQuestionId?: string,
    options?: RestoreQueueInputOptions,
  ): Promise<void> {
    // Each restore by its own receipt or intent: a stale retry's restore never
    // decides a newer intent's (CAN-8517).
    const restorationKey = `${chatQueueKey(request)}:${rowId}:${receipt?.commandId ?? options?.intent ?? ''}`;
    const existing = this.inputRestorations.get(restorationKey);
    if (existing) {
      await existing;
      return;
    }
    const restoration = this.restoreWithdrawnInputOnce(
      request,
      rowId,
      receipt,
      epoch,
      origin,
      restoredAsyncQuestionId,
      options,
    );
    this.inputRestorations.set(restorationKey, restoration);
    try {
      await restoration;
    } finally {
      if (this.inputRestorations.get(restorationKey) === restoration) {
        this.inputRestorations.delete(restorationKey);
      }
    }
  }

  public async consumeRestoredInput(
    target: ChatQueueTarget,
    rowId: string,
  ): Promise<void> {
    const restorationPrefix = `${chatQueueKey(target)}:${rowId}:`;
    const matchingRestorations = Array.from(this.inputRestorations.entries())
      .filter(([key]) => key.startsWith(restorationPrefix))
      .map(([, restoration]) => restoration);
    await Promise.all(matchingRestorations);

    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    const index = entry.queue.findIndex((message) => message.id === rowId);
    if (index < 0) {
      entry.persistedInputIds.delete(rowId);
      return;
    }
    if (entry.recoveryInFlight || entry.dispatchInFlight) {
      throw new Error('Another message operation is in progress');
    }
    const [message] = entry.queue.splice(index, 1);
    if (!message) return;
    const recoveryGuard = this.acquireRecoveryGuard(
      entry,
      'chat_queue.consume_restored',
    );
    const wait = this.beginRecoveryWait(entry, 'chat_queue.consume_restored');
    try {
      wait.phase('queue_persistence');
      const persistence = this.broadcast(target, entry, {
        type: 'consume-restored-input',
        request: message.request,
      });
      if (persistence) await persistence;
      entry.persistedInputIds.delete(rowId);
      this.releaseWatcherAuthority(message.request);
      this.committedMessageFallbackRetries.delete(
        chatQueueRowKey(target, rowId),
      );
      this.clearBackgroundWorkHold(entry, rowId);
      this.clearExternalRetryPark(entry, rowId);
    } catch (error) {
      this.insertQueuedMessage(entry, message, index);
      throw error;
    } finally {
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      this.broadcastBestEffort(target, entry);
      this.schedulePendingGeneratedSteering(entry);
    }
  }

  private async restoreWithdrawnInputOnce(
    request: ChatSendMessageRequest,
    rowId: string,
    receipt: ChatQueueCommandResult | undefined,
    epoch: number,
    origin: ChatQueueOrigin,
    restoredAsyncQuestionId: string | undefined,
    options: RestoreQueueInputOptions | undefined,
  ): Promise<void> {
    const entry = this.getOrCreateEntry(request);
    if (entry.frozenForDeletion) throw new Error('Chat is closing');
    const queueId = options?.steerRetry?.queuedMessageId ?? rowId;
    if (entry.queue.some((message) => message.id === queueId)) return;
    const waitForQueue = options?.waitForQueue === true;
    const maxWaits = QUEUE_RESTORE_WAIT_MAX_MS / QUEUE_RESTORE_WAIT_RETRY_MS;
    let waits = 0;
    const wait = this.beginRecoveryWait(
      entry,
      'chat_queue.restore_withdrawn',
      undefined,
      { claim: false },
    );
    wait.phase('queue_wait');
    while (entry.recoveryInFlight || entry.dispatchInFlight) {
      if (!waitForQueue) {
        wait.finish('failed');
        throw new Error(QUEUE_BUSY_MESSAGE);
      }
      if (waits >= maxWaits) {
        wait.finish('failed');
        throw new Error(QUEUE_BUSY_MESSAGE);
      }
      if (this.isQueueEntryClosing(request, entry)) {
        wait.finish('failed');
        throw new Error('Chat is closing');
      }
      await new Promise<void>((resolve) => {
        this.#dependencies.schedule(resolve, QUEUE_RESTORE_WAIT_RETRY_MS);
      });
      waits += 1;
    }
    if (waitForQueue && this.isQueueEntryClosing(request, entry)) {
      wait.finish('failed');
      throw new Error('Chat is closing');
    }
    // Another restore of this row may have landed while this one waited.
    if (waits > 0 && entry.queue.some((message) => message.id === queueId)) {
      wait.finish('completed');
      return;
    }
    const recoveryGuard = this.acquireRecoveryGuard(
      entry,
      'chat_queue.restore_withdrawn',
    );
    entry.recoveryWait = wait;
    wait.claim();
    // A refused typed steer goes back to the head: only rows that arrived
    // after its claim can be in the queue (CAN-8967).
    const typedRestore =
      options?.intent !== undefined &&
      isTypedSteerRestoreIntent(options.intent);
    if (typedRestore) this.refreshSessionSteerBlockedReason(entry);
    const message: HostQueuedMessage = {
      id: queueId,
      request,
      origin,
      enqueuedAtMs: this.#dependencies.now(),
      ...(typedRestore
        ? { typedSteerBlockedReason: 'steer_unavailable' as const }
        : {}),
      // Only the refusal funnel passes a code (CAN-9857).
      ...(typedRestore && options?.steerRefusal
        ? { steerRefusal: options.steerRefusal }
        : {}),
      ...(options?.steerRetry ? { revision: options.steerRetry.revision } : {}),
      ...(options?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
      ...(options?.canCommit ? { canCommit: options.canCommit } : {}),
      ...(options?.held ? { heldRemote: true as const } : {}),
    };
    const canCommit = options?.canCommit ?? ((): boolean => true);
    const preceding = options?.steerRetry?.precedingQueueIds;
    const restoreIndex = (): number | undefined => {
      if (typedRestore) return 0;
      if (!preceding) return undefined;
      return entry.queue.reduce(
        (index, candidate, position) =>
          preceding.includes(candidate.id) ? position + 1 : index,
        0,
      );
    };
    // Every restored row joins the live queue only once its checked save
    // commits, so no other save can write it first: a remote sender's
    // (CAN-7947), a refused steer's (CAN-8517), and a local one the ledger
    // may still refuse (CAN-8968). Until then hydration leaves its durable
    // copy alone.
    (entry.reservedRowIds ??= new Set()).add(queueId);
    try {
      if (request.watcherFired && request.watcherDeliveryId) {
        wait.phase('watcher_ingress');
        const check = await this.#dependencies.checkWatcherIngress?.(request);
        if (check && !check.allowed) {
          message.watcherDeliveryHeld = {
            outcome: check.outcome,
            reason: check.reason,
          };
        }
      }
      wait.phase('queue_persistence');
      const restoreMutation: ChatQueuePersistenceMutation = {
        type: 'restore-input',
        rowId,
        ...(options?.steerRetry
          ? { steerAttemptId: options.steerRetry.attemptId }
          : {}),
        request,
        epoch,
        ...(options?.intent ? { intent: options.intent } : {}),
        ...(options?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
        ...(options?.allowUncertain === true ? { allowUncertain: true } : {}),
        ...(options?.continuation
          ? { continuation: options.continuation }
          : {}),
        ...(restoredAsyncQuestionId ? { restoredAsyncQuestionId } : {}),
        ...(receipt ? { commandResult: receipt } : {}),
      };
      while (entry.guardedSave) await entry.guardedSave;
      (entry.arrivingRowIds ??= new Set()).add(queueId);
      try {
        const persistence = this.commitGuarded(
          request,
          entry,
          withQueuedMessage(entry.queue, message, restoreIndex()),
          restoreMutation,
          canCommit,
          () => {
            // Exactly one live row: the restored one.
            entry.queue = entry.queue.filter((r) => r.id !== queueId);
            this.insertQueuedMessage(entry, message, restoreIndex());
          },
        );
        if (persistence) await persistence;
      } finally {
        entry.arrivingRowIds?.delete(queueId);
      }
    } catch (error) {
      entry.queue = entry.queue.filter((r) => r !== message);
      throw error;
    } finally {
      entry.reservedRowIds?.delete(queueId);
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      if (this.entries.get(chatQueueKey(request)) === entry) {
        this.broadcastBestEffort(request, entry, false);
        this.schedulePendingGeneratedSteering(entry);
      }
    }
    entry.persistedInputIds.add(queueId);
    if (message.watcherDeliveryHeld) {
      this.splitHeldWatcherRow(message, entry);
      await this.persistRestoredQueueUntilDurable(request, entry);
    }
    this.armHeldWatcherRetry(request, entry);
    if (this.getTurnPhase(request, entry) !== 'foreground')
      this.scheduleDrain(request, entry, 0);
    if (options?.ordinaryOnly !== true && steersAsGenerated(request))
      this.markSteeringEligibility(entry);
  }

  public hydratePersistedInput(
    request: ChatSendMessageRequest,
    rowId: string,
    origin: ChatQueueOrigin,
    enqueuedAtMs: number,
    authenticationAttemptId?: string,
    requiredAccountProxyConnectionId?: string,
    options?: {
      atHead?: boolean;
      ordinaryOnly?: boolean;
      creditRefused?: boolean;
      revision?: number;
    },
  ): void {
    assertValidQueueDispatchOptions({ requiredAccountProxyConnectionId });
    const entry = this.getOrCreateEntry(request);
    if (authenticationAttemptId)
      entry.authenticationPause = authenticationAttemptId;
    if (options?.creditRefused && !entry.creditHold)
      entry.creditHold = { funded: false };
    if (
      entry.persistedInputIds.has(rowId) ||
      entry.reservedRowIds?.has(rowId) === true ||
      entry.dispatching?.id === rowId ||
      entry.queue.some((message) => message.id === rowId) ||
      // A held delivery being cancelled, or withdrawn here, never comes back
      // from a read taken before that cancel committed (CAN-9908).
      (this.holdsHostDelivery(request) &&
        (entry.retiredHostDeliveries?.has(request.userMessageId) === true ||
          (entry.hostDeliveryLocks?.get(request.userMessageId)?.size ?? 0) > 0))
    )
      return;
    entry.persistedInputIds.add(rowId);
    // The saved refusal is per chat. Only a prompt it accepted needs a new
    // attempt, and a restored row that was never sent sends normally either
    // way, so mark each restored prompt but only one row of it: a replayed
    // copy must not also skip the accepted-prompt check and send it twice.
    const creditRefused =
      options?.creditRefused === true &&
      entry.dispatching?.request.userMessageId !== request.userMessageId &&
      !entry.queue.some(
        (message) => message.request.userMessageId === request.userMessageId,
      );
    // A row recovered mid-dispatch was already the head of the queue.
    this.insertQueuedMessage(
      entry,
      {
        id: rowId,
        request,
        origin,
        enqueuedAtMs,
        ...(options?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
        ...(creditRefused ? { creditRefused: true } : {}),
        ...(request.remoteInput === true ? { heldRemote: true } : {}),
        ...(requiredAccountProxyConnectionId !== undefined
          ? { requiredAccountProxyConnectionId }
          : {}),
        ...(options?.revision !== undefined &&
        Number.isSafeInteger(options.revision) &&
        options.revision > 1
          ? { revision: options.revision }
          : {}),
      },
      options?.atHead ? 0 : undefined,
    );
    if (options?.ordinaryOnly !== true && steersAsGenerated(request))
      this.markSteeringEligibility(entry);
  }

  public async setEditLock(
    target: ChatQueueTarget,
    entryId: string,
    locked: boolean,
    acquisitionId?: string,
    guard?: ChatQueueEntryGuard,
    /** The acting remote controller's pairing check (CAN-7877). */
    canCommit?: ChatPairingCheck,
    /** The acting remote controller's session (CAN-8548). */
    holdOwner?: string,
  ): Promise<ChatQueueMutationResult> {
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(target));
    const found = entry?.queue.find((candidate) => candidate.id === entryId);
    const message = hiddenFromPairedCaller(found, canCommit)
      ? undefined
      : found;
    if (!entry || !message) {
      if (locked)
        throw new Error('This message is no longer available to edit.');
      return 'applied';
    }
    if (
      !locked &&
      acquisitionId !== undefined &&
      this.editLockOwners.get(message) !== acquisitionId
    )
      return 'applied';
    // Another computer, or a closed session's release, releases only that
    // session's hold, checked against the live row (CAN-8548).
    if (
      !locked &&
      (canCommit !== undefined || holdOwner !== undefined) &&
      !this.holds(message, holdOwner)
    )
      return 'applied';
    if (entry.recoveryInFlight)
      throw new Error('Another message operation is in progress');
    if (locked && isStaleEntry(message, guard)) return 'conflict';
    // Another computer never starts editing a row whose save would be
    // refused, so no remote hold is left on it (CAN-8585).
    if (
      locked &&
      canCommit &&
      (carriesAutomationGrant(message.request.automationDispatch) ||
        agentSentRow(message.request))
    )
      throw remoteEditRefused();
    if (locked && this.isEffectivelyLocked(message)) {
      // Repeating a lock is safe for the acquisition that holds it (CAN-4112),
      // and from another computer only for the session that holds it (CAN-8548).
      const repeats = (): boolean =>
        acquisitionId !== undefined &&
        this.editLockOwners.get(message) === acquisitionId &&
        ((canCommit === undefined && holdOwner === undefined) ||
          this.holds(message, holdOwner));
      if (repeats()) {
        // A repeat answers only once the original acquisition is saved.
        await this.editLockSaves.get(message)?.catch(() => undefined);
        if (
          this.entries.get(chatQueueKey(target)) === entry &&
          entry.queue.includes(message) &&
          this.isEffectivelyLocked(message) &&
          repeats()
        )
          return 'applied';
      }
      throw new Error('This message is no longer available to edit.');
    }
    assertChatPairingAuthorized(canCommit);
    const attempt = Symbol(entryId);
    const applyLock = (row: HostQueuedMessage): (() => void) | undefined => {
      if (locked && acquisitionId !== undefined)
        this.editLockOwners.set(row, acquisitionId);
      else this.editLockOwners.delete(row);
      if (locked) this.editLockAttempts.set(row, attempt);
      else this.editLockAttempts.delete(row);
      if (locked && holdOwner !== undefined) {
        row.editLockOwner = holdOwner;
        this.liveHoldOwners.add(holdOwner);
      } else delete row.editLockOwner;
      if (locked) {
        row.editLocked = true;
        return undefined;
      }
      delete row.editLocked;
      return this.consolidateNextWatcherRow(entry, row);
    };
    const undoConsolidation = canCommit ? undefined : applyLock(message);
    if (locked && canCommit && holdOwner !== undefined)
      this.holdSaves.set(attempt, { owner: holdOwner });
    try {
      const persistence = canCommit
        ? this.commitGuarded(
            target,
            entry,
            // A lock saves the queue unchanged; an unlock saves the watcher
            // row it folds in.
            this.proposedQueue(entry, () => {
              if (locked) return;
              const unlocked: HostQueuedMessage = { ...message };
              delete unlocked.editLocked;
              entry.queue[entry.queue.indexOf(message)] = unlocked;
              this.consolidateNextWatcherRow(entry, unlocked);
            }),
            undefined,
            canCommit,
            () => {
              const live = entry.queue.find(
                (candidate) => candidate.id === entryId,
              );
              // A hold whose session ended during the save is never applied.
              if (live && this.holdSaves.get(attempt)?.closed !== true)
                applyLock(live);
            },
          )
        : this.broadcast(target, entry);
      if (locked && persistence) this.editLockSaves.set(message, persistence);
      if (persistence) await persistence;
    } catch (error) {
      // A remote lock or unlock changes nothing until its save commits.
      if (!canCommit) {
        if (locked && this.editLockAttempts.get(message) === attempt) {
          this.editLockAttempts.delete(message);
          this.editLockOwners.delete(message);
          delete message.editLockOwner;
          delete message.editLocked;
          // A drain that ran while this lock was pending skipped the head.
          if (
            this.entries.get(chatQueueKey(target)) === entry &&
            this.getTurnPhase(target, entry) !== 'foreground' &&
            entry.queue[this.nextDispatchableRowIndex(entry)] === message
          )
            this.scheduleDrain(target, entry, 0);
        }
        undoConsolidation?.();
        this.broadcastBestEffort(target, entry);
      }
      throw error;
    } finally {
      this.holdSaves.delete(attempt);
    }
    // Persistence can finish after removal, an edit, or cancellation. A
    // successful acquisition must still refer to a live, locked queue row. A
    // remote lock is applied on commit to the row live then, found by id.
    const lockedRow = canCommit
      ? entry.queue.find((candidate) => candidate.id === entryId)
      : message;
    if (
      locked &&
      (this.entries.get(chatQueueKey(target)) !== entry ||
        !lockedRow ||
        this.editLockAttempts.get(lockedRow) !== attempt ||
        !entry.queue.some(
          (candidate) => candidate.id === entryId && candidate.editLocked,
        ))
    ) {
      throw new Error('This message is no longer available to edit.');
    }
    if (
      !locked &&
      this.getTurnPhase(target, entry) !== 'foreground' &&
      entry.queue[this.nextDispatchableRowIndex(entry)]?.id === message.id
    ) {
      await this.drain(target, entry);
    }
    if (!locked) this.markSteeringEligibility(entry);
    return 'applied';
  }

  /**
   * Whether `acquisitionId` still holds `entryId`'s live edit lock, read
   * without changing it. A replayed acquisition answers success only while
   * this holds (CAN-4112); an unattributed acquisition never proves itself.
   */
  public holdsEditLock(
    target: ChatQueueTarget,
    entryId: string,
    acquisitionId: string | undefined,
  ): boolean {
    if (acquisitionId === undefined) return false;
    const message = this.entries
      .get(chatQueueKey(target))
      ?.queue.find((candidate) => candidate.id === entryId);
    return (
      message !== undefined &&
      this.isEffectivelyLocked(message) &&
      this.editLockOwners.get(message) === acquisitionId
    );
  }

  /** Whether a remote session holds `row` (CAN-8548). */
  private holds(
    row: HostQueuedMessage,
    holdOwner: string | undefined,
  ): boolean {
    return holdOwner !== undefined && row.editLockOwner === holdOwner;
  }

  /**
   * Releases every hold a remote controller's session took, once it ends or
   * its pairing goes, and sends a released row that's due (CAN-8548).
   */
  public async releaseRemoteHolds(holdOwner: string): Promise<void> {
    this.liveHoldOwners.delete(holdOwner);
    for (const save of this.holdSaves.values())
      if (save.owner === holdOwner) save.closed = true;
    // Every chat at once: one chat's queue write never delays another's.
    const releases: Promise<unknown>[] = [];
    for (const entry of Array.from(this.entries.values()))
      for (const row of Array.from(entry.queue))
        if (row.editLocked === true && this.holds(row, holdOwner))
          releases.push(
            this.setEditLock(
              entry.target,
              row.id,
              false,
              undefined,
              undefined,
              undefined,
              holdOwner,
            ).catch(() => {
              // A release that can't land now leaves a dead hold, which no
              // gate counts: show the row free and drain it (CAN-8548).
              this.broadcastBestEffort(entry.target, entry, false);
              this.scheduleDrain(entry.target, entry, 0);
            }),
          );
    await Promise.all(releases);
  }

  private consolidateNextWatcherRow(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
  ): (() => void) | undefined {
    const index = entry.queue.indexOf(message);
    const next = index >= 0 ? entry.queue[index + 1] : undefined;
    if (!next) return undefined;
    const combinedParts = mergeableWatcherParts(
      message,
      next,
      entry.steeringRowId,
      this.holdsHostDelivery,
    );
    if (!combinedParts) return undefined;

    const previousRequest = message.request;
    const previousParts = message.watcherParts;
    message.watcherParts = combinedParts;
    message.request = combinedWatcherRequest(message.request, combinedParts);
    entry.queue.splice(index + 1, 1);
    return (): void => {
      message.request = previousRequest;
      if (previousParts) message.watcherParts = previousParts;
      else delete message.watcherParts;
      entry.queue.splice(Math.min(index + 1, entry.queue.length), 0, next);
    };
  }

  /**
   * Keep host-owned queued sends aligned with a capability update. The
   * in-flight turn retains its immutable snapshot, while every prompt that
   * has not dispatched yet must use the newly approved selections.
   */
  /**
   * The plugins and deferred-tools setting a routed or live-settings turn was
   * sent with, for steering (CAN-8630, CAN-8830).
   */
  public notePluginSelectionsSent(
    target: ChatQueueTarget,
    userMessageId: string,
    /** `null`: unknown, so nothing steers into the turn. */
    pluginSelections: ChatSendMessageRequest['pluginSelections'] | null,
    deferredToolsAllowed: ChatSendMessageRequest['deferredToolsAllowed'],
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    // A dequeued turn, or an immediate one while it holds the gate.
    if (
      !entry ||
      (entry.dispatching?.request.userMessageId !== userMessageId &&
        entry.activeTurnUserMessageId !== userMessageId)
    )
      return;
    entry.activePluginSelections =
      pluginSelections === null
        ? undefined
        : this.#dependencies.normalizePluginSelections?.(pluginSelections);
    entry.activeDeferredToolsAllowed = deferredToolsAllowed;
  }

  /** A copy of `request` with `changes`, still naming its caller's request. */
  private rewriteRequest(
    request: ChatSendMessageRequest,
    changes: Partial<ChatSendMessageRequest>,
  ): ChatSendMessageRequest {
    const next = { ...request, ...changes };
    this.callerRequests.set(next, this.callerRequests.get(request) ?? request);
    return next;
  }

  public updateQueuedPluginSelections(
    target: ChatQueueTarget,
    pluginSelections: ChatSendMessageRequest['pluginSelections'],
    deferredToolsAllowed: ChatSendMessageRequest['deferredToolsAllowed'],
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    // A remote change joins the queue when its checked save commits
    // (CAN-7877): apply after that, so a row queued then gets the new
    // selections and rows keep their identity while a remote lock saves.
    const pending = entry.guardedSave;
    if (pending) {
      void pending.then(() => {
        if (this.entries.get(chatQueueKey(target)) === entry)
          this.updateQueuedPluginSelections(
            target,
            pluginSelections,
            deferredToolsAllowed,
          );
      });
      return;
    }
    // Rows in place: a row's edit-lock owner and saves are keyed by the row,
    // so a copy could never be unlocked by the acquisition that locked it.
    for (const message of entry.queue) {
      if (isGeneratedInputRequest(message.request)) continue;
      message.request = this.rewriteRequest(message.request, {
        pluginSelections,
        ...(typeof deferredToolsAllowed === 'boolean'
          ? { deferredToolsAllowed }
          : {}),
      });
    }
    this.clearBackgroundWorkHold(entry);
    this.broadcastBestEffort(target, entry);
    this.markSteeringEligibility(entry);
    if (this.getTurnPhase(target, entry) !== 'foreground')
      void this.drain(target, entry);
  }

  /**
   * BOTS-56: the worktrees of `projectId` that hold a queue entry, for a
   * caller that freezes each with {@link beginWorktreeDeletion}.
   */
  /**
   * Per chat, the guarded sends and restores whose live rows are still
   * arriving. Recovery keeps their ids where the durable queue has them
   * (CAN-8526).
   */
  public arrivingRowIds(
    projectId: string,
    worktreeId: string,
  ): Map<string, ReadonlySet<string>> {
    const arriving = new Map<string, ReadonlySet<string>>();
    for (const entry of this.entries.values()) {
      if (
        entry.target.projectId === projectId &&
        entry.target.worktreeId === worktreeId &&
        entry.arrivingRowIds?.size
      )
        arriving.set(entry.target.chatId, new Set(entry.arrivingRowIds));
    }
    return arriving;
  }

  /**
   * Per chat, the queue ids live reconciliation records, in order: the
   * listed rows and a steer's unclaimed row (CAN-8967). Internal rows stay
   * out, as in the displayed queue this replaces.
   */
  public reconciledQueueIds(
    projectId: string,
    worktreeId: string,
  ): Map<string, string[]> {
    const ids = new Map<string, string[]>();
    for (const entry of this.entries.values()) {
      if (
        entry.target.projectId !== projectId ||
        entry.target.worktreeId !== worktreeId
      )
        continue;
      const queue = durableQueue(entry);
      if (queue.length > 0)
        ids.set(
          entry.target.chatId,
          queue
            .filter((message) => !isInternalChatRequest(message.request))
            .map((message) => message.id),
        );
    }
    return ids;
  }

  public worktreeIdsWithEntries(projectId: string): string[] {
    const ids = new Set<string>();
    this.entries.forEach((entry) => {
      if (entry.target.projectId === projectId)
        ids.add(entry.target.worktreeId);
    });
    return [...ids];
  }

  /** The chats of one worktree this queue holds in memory; no storage read. */
  public chatIdsWithEntries(projectId: string, worktreeId: string): string[] {
    const ids: string[] = [];
    this.entries.forEach((entry) => {
      if (
        entry.target.projectId === projectId &&
        entry.target.worktreeId === worktreeId
      )
        ids.push(entry.target.chatId);
    });
    return ids;
  }

  /**
   * BOTS-56: messages still queued in `projectId` outside a deletion freeze,
   * that is, ones that could still be sent.
   */
  public countUnfrozenQueuedMessages(projectId: string): number {
    let count = 0;
    this.entries.forEach((entry) => {
      if (
        entry.target.projectId === projectId &&
        entry.frozenForDeletion !== true
      )
        count += entry.queue.length;
    });
    return count;
  }

  public beginWorktreeDeletion(
    projectId: string,
    worktreeId: string,
  ): ChatQueueWorktreeDeletion {
    const prefix = `${projectId}/${worktreeId}/`;
    const frozen: Array<{
      key: string;
      chatId: string;
      entry: ChatQueueEntry;
    }> = [];
    this.entries.forEach((entry, key) => {
      if (!key.startsWith(prefix)) return;
      entry.frozenForDeletion = true;
      this.resetHeldWatcherRetry(entry);
      delete entry.backgroundWorkHold;
      delete entry.restartHeldByBackgroundWork;
      if (entry.drainTimer) {
        clearTimeout(entry.drainTimer);
        delete entry.drainTimer;
      }
      if (entry.steeringTimer) {
        clearTimeout(entry.steeringTimer);
        delete entry.steeringTimer;
      }
      this.clearGateReconciliationTimer(entry);
      frozen.push({ key, chatId: key.slice(prefix.length), entry });
    });

    let settled = false;
    return {
      commit: (): void => {
        if (settled) return;
        settled = true;
        for (const { key, chatId, entry } of frozen) {
          if (this.entries.get(key) !== entry) continue;
          delete entry.frozenForDeletion;
          entry.discardedForDeletion = true;
          entry.queue.forEach((message) => {
            this.committedMessageFallbackRetries.delete(`${key}:${message.id}`);
            this.releaseWatcherAuthority(message.request);
          });
          const discarded = entry.queue.map((message) => message.request);
          entry.queue = [];
          delete entry.backgroundWorkHold;
          delete entry.restartHeldByBackgroundWork;
          this.clearGateReconciliationTimer(entry);
          this.pendingInertRevivalLeases.delete(key);
          this.entries.delete(key);
          if (discarded.length > 0) {
            void this.#dependencies
              .endDiscardedTurns?.({ projectId, worktreeId, chatId }, discarded)
              .catch((error: unknown) => {
                this.#warn(
                  '[chat-queue] Could not end the turns of discarded queued sends:',
                  error,
                );
              });
          }
        }
      },
      rollback: (options?: ChatQueueWorktreeDeletionRollbackOptions): void => {
        if (settled) return;
        settled = true;
        for (const { key, chatId, entry } of frozen) {
          if (this.entries.get(key) !== entry) continue;
          delete entry.frozenForDeletion;
          const paused = entry.pausedStopSettlements ?? [];
          delete entry.pausedStopSettlements;
          for (const { request, turnSettled } of paused)
            void this.settleCancelledHandoffUntilDurable(
              request,
              entry,
              request.userMessageId,
              turnSettled,
            );
          const saves = entry.pausedStopSaves ?? [];
          delete entry.pausedStopSaves;
          for (const { target: saved, mutation } of saves)
            void this.persistStopSaveUntilDurable(saved, entry, mutation);
          const target = { projectId, worktreeId, chatId };
          // Archiving a Bot reports every chat's sessions as destroyed once one
          // is. A prompt that may still start keeps its gate and D.
          const releasesGate =
            options?.sessionsDestroyed === true &&
            !this.awaitsLiveDispatchStart(target, entry);
          if (releasesGate) this.retireTurnGate(entry);
          if (options?.sessionsDestroyed === true) {
            // A destroyed session can no longer deliver the untagged terminal
            // a Stop reservation waits for.
            if (entry.reservation?.kind === 'stop') delete entry.reservation;
          }
          this.armHeldWatcherRetry(target, entry);
          this.retryHeldSteerRestoresWhenFree(entry);
          if (!releasesGate && entry.turnActive) {
            const armedAtMs =
              entry.queueGateArmedAtMs ?? this.#dependencies.now();
            const ageMs = Math.max(0, this.#dependencies.now() - armedAtMs);
            this.scheduleStaleGateReconciliation(
              target,
              entry,
              Math.max(0, QUEUE_GATE_STALE_RECONCILE_MS - ageMs),
            );
          }
          this.broadcastBestEffort(target, entry);
          this.markSteeringEligibility(entry);
          if (
            this.getTurnPhase(target, entry) !== 'foreground' &&
            !entry.dispatchInFlight &&
            !entry.recoveryInFlight &&
            entry.queue.length > 0
          ) {
            this.scheduleDrain(target, entry, 0);
          }
        }
      },
    };
  }

  /** Test-only: drop all per-chat state and pending drain timers. */
  public resetForTests(): void {
    this.entries.forEach((entry) => {
      if (entry.drainTimer) clearTimeout(entry.drainTimer);
      this.clearGateReconciliationTimer(entry);
      if (entry.steeringTimer) clearTimeout(entry.steeringTimer);
      this.resetHeldWatcherRetry(entry);
    });
    this.entries.clear();
    this.pendingInertRevivalLeases.clear();
    this.committedMessageFallbackRetries.clear();
    this.activeInputHydrations.clear();
    this.inputRestorations.clear();
    this.restartHoldRefreshes.clear();
    this.ownershipHydrations.clear();
    this.ownershipSubscription?.dispose();
    delete this.ownershipSubscription;
    this.startupDrainHeld = false;
  }

  /** Whether this message is the chat's dispatching turn or a queued row. */
  public holdsUserMessage(
    target: ChatQueueTarget,
    userMessageId: string,
  ): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return false;
    return (
      entry.activeTurnUserMessageId === userMessageId ||
      entry.queue.some(
        (message) => message.request.userMessageId === userMessageId,
      )
    );
  }

  /**
   * The user sends the chat queue has admitted (CAN-8555): every queued or
   * held row and the running turn it dispatched, internal deliveries left
   * out. A Stop that cancelled a send before its hand-off keeps the gate on
   * that send's id; it is a Stop reservation, not an admitted send.
   */
  public admittedUserMessageIds(target: ChatQueueTarget): ReadonlySet<string> {
    const entry = this.entries.get(chatQueueKey(target));
    const admitted = new Set<string>();
    if (!entry) return admitted;
    if (
      entry.activeTurnUserMessageId &&
      entry.queueGateSource !== 'stop-preparation' &&
      entry.reservation?.kind !== 'stop'
    )
      admitted.add(entry.activeTurnUserMessageId);
    for (const message of entry.queue)
      if (!isInternalChatRequest(message.request))
        admitted.add(message.request.userMessageId);
    return admitted;
  }

  /**
   * `admittedUserMessageIds` once the chat's saved queue rows are restored,
   * as after a restart (CAN-8555).
   */
  public async recoveredAdmittedUserMessageIds(
    target: ChatQueueTarget,
  ): Promise<ReadonlySet<string>> {
    // Keep the reverse dependency lazy, like persistence reconciliation.
    await this.#dependencies.recoverHostRuntime?.(target);
    return this.admittedUserMessageIds(target);
  }

  /**
   * Whether the chat admitted this send (CAN-8555): the queue holds it
   * (`admittedUserMessageIds`), or its transcript has the send's `:accepted`
   * receipt.
   */
  public async hasAdmittedUserMessage(
    target: ChatQueueTarget,
    userMessageId: string,
  ): Promise<boolean> {
    if (this.admittedUserMessageIds(target).has(userMessageId)) return true;
    return (
      this.#dependencies.hasMutation?.(
        target,
        `${target.chatId}:${userMessageId}:accepted`,
      ) ?? Promise.resolve(false)
    );
  }

  /** The queued send the chat is handing to its provider, if any. */
  public dispatchingUserMessageId(target: ChatQueueTarget): string | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    return entry?.dispatchInFlight ? entry.activeTurnUserMessageId : undefined;
  }

  /**
   * The user message id of the turn the chat is running: set when that turn
   * is dispatched, so a message queued behind it never changes it.
   */
  public runningTurnUserMessageId(target: ChatQueueTarget): string | undefined {
    return this.entries.get(chatQueueKey(target))?.activeTurnUserMessageId;
  }

  public runningAutomationTurn(target: ChatQueueTarget): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    return (
      entry?.automationInputId !== undefined &&
      entry.activeTurnUserMessageId === entry.automationInputId
    );
  }

  private dispatchWithAutomationOrigin(
    entry: ChatQueueEntry,
    request: ChatSendMessageRequest,
    dispatch: () => ReturnType<ChatQueueServiceDependencies['dispatch']>,
  ): ReturnType<ChatQueueServiceDependencies['dispatch']> {
    if (entry.activeTurnUserMessageId === request.userMessageId) {
      if (this.#dependencies.isAutomationRunInput?.(request))
        entry.automationInputId = request.userMessageId;
      else delete entry.automationInputId;
    }
    return dispatch();
  }

  /**
   * Host-runtime liveness only: provider sessions, host-owned gates and
   * reservations. Restart reconciliation reads this, so hydrated canonical
   * ownership cannot hide an orphaned turn from its settlement.
   */
  public isTurnActive(target: ChatQueueTarget): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    return (
      readChatTurnPhase({
        hasActiveProviderTurn: this.#dependencies.hasActiveProviderTurn(target),
        hasPendingProviderContinuation:
          this.#dependencies.hasPendingProviderContinuation(target),
        hasBackgroundWork:
          this.#dependencies.hasBackgroundWork?.(target) ?? false,
        hostGateArmed:
          entry?.turnActive === true && entry.gateFromCanonical !== true,
        ...(entry?.reservation ? { reservation: entry.reservation } : {}),
      }).turnPhase === 'foreground'
    );
  }

  /**
   * Whether a turn holds the chat's foreground, canonical ownership included
   * (CAN-9908): a turn launched without the queue counts, and unknown
   * ownership reads as held. Not for restart reconciliation (`isTurnActive`).
   */
  public hasForegroundOwner(target: ChatQueueTarget): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    return this.getTurnPhase(target, entry) === 'foreground';
  }

  /**
   * Whether nothing the chat admitted would go before this message (CAN-9908):
   * no dispatch in flight, reserved or owned, no reservation of any kind, no
   * reserved row (a steered row before its claim, a checked save), no pending
   * save or cancel, and no queued row, internal ones included, but its one
   * own row. It reads live rows only: ask after the chat's saved queue is
   * hydrated (the daemon's `withHostDeliveryChat`).
   */
  public hasNothingAhead(
    target: ChatQueueTarget,
    userMessageId: string,
  ): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return true;
    // Only one own row, live and unreserved, is exempt. Any reservation (its
    // own steer before the claim included), a pending save, cancel or checked
    // save may still move rows, so it answers no.
    const own = entry.queue.filter(
      (row) => row.request.userMessageId === userMessageId,
    );
    return !(
      entry.dispatchInFlight ||
      entry.dispatching !== undefined ||
      entry.reservation !== undefined ||
      (entry.dispatchOwners?.length ?? 0) > 0 ||
      (entry.pendingQueuePersistenceCount ?? 0) > 0 ||
      entry.steerPreclaimRow !== undefined ||
      (entry.reservedRowIds?.size ?? 0) > 0 ||
      (entry.cancelsInFlight ?? 0) > 0 ||
      entry.guardedSave !== undefined ||
      own.length > 1 ||
      entry.queue.some((row) => row !== own[0])
    );
  }

  /** Host-owned automatic messages can be withdrawn before native dispatch. */
  public async cancelUserMessages(
    target: ChatQueueTarget,
    userMessageIds: readonly string[],
  ): Promise<void> {
    const ids = new Set(userMessageIds);
    const entry = this.entries.get(chatQueueKey(target));
    const matches =
      entry?.queue.filter((message) =>
        ids.has(message.request.userMessageId),
      ) ?? [];
    for (const message of matches) await this.cancel(target, message.id);
  }

  /** Withdraw one queued send before it starts, reporting the queue's result. */
  public async withdrawQueuedUserMessage(
    target: ChatQueueTarget,
    userMessageId: string,
  ): Promise<ChatQueueMutationResult> {
    const queued = this.entries
      .get(chatQueueKey(target))
      ?.queue.find(
        (message) => message.request.userMessageId === userMessageId,
      );
    return queued ? this.cancel(target, queued.id) : 'not_found';
  }

  /**
   * Race-free pull of the current queue snapshots for a worktree's chats.
   * The renderer requests this during hydration (request/response), so a
   * reloaded renderer recovers the live queue even though the push-based
   * `chatQueueUpdated` broadcast can fire before its listener is attached.
   */
  public getWorktreeSnapshots(
    projectId: string,
    worktreeId: string,
  ): ChatQueueUpdatedEvent[] {
    const prefix = `${projectId}/${worktreeId}/`;
    const snapshots: ChatQueueUpdatedEvent[] = [];
    this.entries.forEach((entry, key) => {
      if (!key.startsWith(prefix)) return;
      if (entry.queue.length === 0) return;
      const chatId = key.slice(prefix.length);
      snapshots.push(
        this.queueSnapshot({ projectId, worktreeId, chatId }, entry),
      );
    });
    return snapshots;
  }

  private getOrCreateEntry(target: ChatQueueTarget): ChatQueueEntry {
    const key = chatQueueKey(target);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: ChatQueueEntry = {
      target: {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      },
      queue: [],
      persistedInputIds: new Set(),
      turnActive: false,
      dispatchInFlight: false,
      recoveryInFlight: false,
      currentGlobalPluginDefaultsRevision:
        this.#dependencies.getCurrentPluginDefaultsRevision?.(target),
    };
    this.entries.set(key, entry);
    return entry;
  }

  /**
   * Republishes funding for credit-held chats. The next drain releases a
   * funded hold and resends the held prompt as a new attempt, as Run now does.
   */
  public async refreshCreditHolds(): Promise<void> {
    await Promise.all(
      Array.from(this.entries.values()).map((entry) =>
        this.refreshCreditHold(entry),
      ),
    );
  }

  private async refreshCreditHold(entry: ChatQueueEntry): Promise<void> {
    const hold = entry.creditHold;
    if (
      !hold ||
      entry.queue.length === 0 ||
      entry.discardedForDeletion ||
      entry.frozenForDeletion
    )
      return;
    if (hold.refresh) return hold.refresh;
    hold.refresh = (async (): Promise<void> => {
      let funded = false;
      try {
        funded =
          (await this.#dependencies.readCreditFunding?.(entry.target)) === true;
      } catch {
        /* Unknown funding retains the hold. */
      }
      if (
        entry.creditHold !== hold ||
        this.entries.get(chatQueueKey(entry.target)) !== entry
      )
        return;
      if (hold.funded !== funded) {
        hold.funded = funded;
        this.broadcastBestEffort(entry.target, entry, false);
      }
    })();
    try {
      await hold.refresh;
    } finally {
      delete hold.refresh;
    }
  }

  private async drainRetiredScope(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    retiredReason: string,
  ): Promise<void> {
    if (entry.drainInFlight === true) {
      entry.drainRequested = true;
      return;
    }
    entry.drainInFlight = true;
    try {
      delete entry.authenticationPause;
      delete entry.creditHold;
      delete entry.externalRetryParked;
      if (
        entry.frozenForDeletion === true ||
        entry.discardedForDeletion === true ||
        entry.reservation !== undefined ||
        entry.dispatchInFlight ||
        entry.recoveryInFlight ||
        entry.queue.length === 0
      ) {
        return;
      }
      const guarded = entry.guardedSave;
      if (guarded) {
        void guarded.then(() => {
          if (this.entries.get(chatQueueKey(target)) === entry)
            this.scheduleDrain(target, entry, 0);
        });
        return;
      }
      this.clearAllDrainDeclines(entry);
      const [dequeued] = entry.queue.splice(0, 1);
      if (!dequeued) {
        this.broadcastBestEffort(target, entry);
        return;
      }
      const persisted = await this.persistRestoredQueueUntilDurable(
        dequeued.request,
        entry,
        {
          type: 'cancel',
          request: dequeued.request,
          lastErrorMessage: retiredReason,
        },
      );
      if (persisted) {
        this.releaseWatcherAuthority(dequeued.request);
        if (
          this.entries.get(chatQueueKey(target)) === entry &&
          entry.queue.length > 0
        ) {
          entry.drainRequested = true;
        }
      }
    } finally {
      const drainRequested = entry.drainRequested === true;
      delete entry.drainRequested;
      delete entry.drainInFlight;
      if (drainRequested && entry.queue.length > 0) {
        this.scheduleDrain(target, entry, 0);
      }
    }
  }

  private async drain(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): Promise<void> {
    // Startup recovery: drains wait for the core to accept (CAN-4112).
    if (this.startupDrainHeld) return;
    // A retired scope takes nothing new: cancel any restored rows before
    // authentication or credit holds can park or poll them.
    const retiredReason = this.#dependencies.retiredChatScopeReason?.(
      target.projectId,
      target.worktreeId,
    );
    if (retiredReason != null) {
      await this.drainRetiredScope(target, entry, retiredReason);
      return;
    }
    if (entry.creditHold) {
      await this.refreshCreditHold(entry);
      if (this.entries.get(chatQueueKey(target)) !== entry) return;
      if (entry.creditHold?.funded === true) {
        // Funding was confirmed for this work owner. Release only the credit
        // hold; all existing serialized dispatch/setup/turn gates still apply.
        delete entry.creditHold;
        this.broadcastBestEffort(target, entry, false);
      } else if (entry.creditHold) {
        if (entry.queue.length > 0) this.scheduleDrain(target, entry, 5000);
        return;
      }
    }
    // Releasing the setup hold schedules the drain again.
    if (entry.worktreeSetupHold !== undefined) return;
    if (this.isExternalRetryParkActive(entry)) return;
    if (entry.drainInFlight === true) {
      const inFlightGuard = this.initialDrainGuard(target, entry);
      if (inFlightGuard !== undefined) {
        this.recordDrainDecline(
          target,
          entry,
          inFlightGuard,
          this.wakeEventForDrainGuard(inFlightGuard),
          inFlightGuard === 'reservation' ||
            inFlightGuard === 'dispatch-in-flight' ||
            inFlightGuard === 'recovery-in-flight',
        );
      }
      entry.drainRequested = true;
      return;
    }
    entry.drainInFlight = true;
    try {
      this.clearResolvedDrainDeclines(target, entry);
      const initialGuard = this.initialDrainGuard(target, entry);
      if (initialGuard !== undefined) {
        this.recordDrainDecline(
          target,
          entry,
          initialGuard,
          this.wakeEventForDrainGuard(initialGuard),
          initialGuard === 'reservation' ||
            initialGuard === 'dispatch-in-flight' ||
            initialGuard === 'recovery-in-flight',
        );
        return;
      }
      if (entry.queue.length === 0) return;
      // Provider I/O can already be idle while its pickup/result events are
      // awaiting the durable reducer. Preserve that route until ingress settles.
      try {
        await this.#dependencies.drainProviderEvents?.(target);
        if (this.entries.get(chatQueueKey(target)) !== entry) return;
      } catch (error) {
        if (this.entries.get(chatQueueKey(target)) !== entry) return;
        this.#warn(
          '[chat-queue] Could not settle provider events before dispatch:',
          error,
        );
        this.recordDrainDecline(
          target,
          entry,
          'backlog-wait-failed',
          undefined,
          true,
        );
        return;
      }
      // A refusal committed inside the event barrier must fence this drain too.
      if (entry.creditHold || this.isExternalRetryParkActive(entry)) return;
      this.clearDrainDecline(entry, 'backlog-wait-failed');
      this.clearResolvedDrainDeclines(target, entry);
      const postBarrierGuard = this.postBarrierDrainGuard(target, entry);
      if (postBarrierGuard !== undefined) {
        this.recordDrainDecline(
          target,
          entry,
          postBarrierGuard,
          this.wakeEventForDrainGuard(postBarrierGuard),
          postBarrierGuard === 'reservation' ||
            postBarrierGuard === 'dispatch-in-flight' ||
            postBarrierGuard === 'recovery-in-flight',
        );
        return;
      }
      if (
        entry.frozenForDeletion === true ||
        entry.discardedForDeletion === true ||
        entry.queue.length === 0
      ) {
        this.clearAllDrainDeclines(entry);
        return;
      }
      if (entry.worktreeSetupHold !== undefined) return;
      // Held rows retain their order and durability without blocking input
      // that can safely run on the live session.
      const index = this.nextDispatchableRowIndex(entry);
      const message = entry.queue[index];
      if (!message) return;
      if (message.request.agentSendSetup) {
        try {
          await this.#dependencies.revalidateAgentSenderRequest?.(
            message.request,
          );
          if (
            (await this.#dependencies.agentSendTargetReadiness?.(
              message.request,
            )) === 'pending'
          ) {
            this.scheduleDrain(target, entry, 1000);
            return;
          }
        } catch {
          /* Dequeue persists typed cancellation for unavailable targets. */
        }
        if (
          entry.creditHold !== undefined ||
          this.isExternalRetryParkActive(entry) ||
          this.postBarrierDrainGuard(target, entry) !== undefined
        )
          return;
        if (
          this.nextDispatchableRowIndex(entry) !== index ||
          entry.queue[index] !== message
        ) {
          this.scheduleDrain(target, entry, 0);
          return;
        }
      }
      // The controller whose Run now grant holds this row has unpaired since
      // (CAN-9227): its grant is void and nothing is sent on its behalf. The
      // row returns to how it was before the press. A row whose own sender is
      // revoked too is cancelled below, unsent.
      const grant = message.runNowGrant;
      if (
        grant &&
        message.canCommit?.() !== false &&
        !grant.controllerCheck()
      ) {
        delete message.runNowGrant;
        if (grant.prePress === 'parked') {
          entry.externalRetryParked = message.id;
          entry.externalRetryParkGeneration =
            (entry.externalRetryParkGeneration ?? 0) + 1;
          this.broadcastBestEffort(target, entry);
          return;
        }
      }
      if (this.isEffectivelyLocked(message)) return;
      // A remote change reaches the queue only once its pairing-checked save
      // commits (CAN-7877): dequeue after that save settles, so a row it
      // edits, moves or cancels is not sent as it was.
      const guarded = entry.guardedSave;
      if (guarded) {
        void guarded.then(() => {
          if (this.entries.get(chatQueueKey(target)) === entry)
            this.scheduleDrain(target, entry, 0);
        });
        return;
      }
      // Passing the event barrier and dequeue guard is real queue progress; a
      // later independent blocker may now be diagnosed again.
      this.clearAllDrainDeclines(entry);
      // Rows ahead of a row taken past a background hold can be removed while
      // it dispatches, so a refusal restores it after the survivors of those
      // rows rather than at its old index, which could put it behind a later row.
      const rowIdsAhead = new Set(
        entry.queue.slice(0, index).map((row) => row.id),
      );
      const [dequeued] = entry.queue.splice(index, 1);
      if (!dequeued) {
        this.broadcastBestEffort(target, entry);
        return;
      }
      const runNowCheck = dequeued.runNowGrant?.controllerCheck;
      try {
        await this.dispatchDequeued(
          dequeued,
          entry,
          (): void => {
            let restoreIndex = 0;
            entry.queue.forEach((row, position) => {
              if (rowIdsAhead.has(row.id)) restoreIndex = position + 1;
            });
            this.insertQueuedMessage(entry, dequeued, restoreIndex);
          },
          undefined,
          undefined,
          // That controller's check holds through the handoff, as its Run now's did.
          runNowCheck
            ? { canCommit: runNowCheck, undo: (): void => undefined }
            : undefined,
        );
      } catch {
        // Dispatch failures already reset turnActive in dispatchDequeued();
        // swallow so fire-and-forget drain callers never reject unhandled.
      }
    } finally {
      const drainRequested = entry.drainRequested === true;
      delete entry.drainRequested;
      delete entry.drainInFlight;
      if (drainRequested && entry.queue.length > 0) {
        this.scheduleDrain(target, entry, 0);
      }
    }
  }

  /** Restore innocent parts in source order; only the original watcher is held. */
  private splitHeldWatcherRow(
    message: HostQueuedMessage,
    entry: ChatQueueEntry,
  ): void {
    const parts = watcherPartsForMessage(message);
    if (
      !parts ||
      parts.length < 2 ||
      parts.some(
        (part) => part.request.consolidatedWatcherUserMessageIds !== undefined,
      )
    )
      return;
    const watcher = parts.find((part) => part.authority === 'watcher');
    const index = entry.queue.indexOf(message);
    if (!watcher || index < 0) return;
    const currentRequest = message.request;
    message.request = requestWithWatcherPartIdentity(
      currentRequest,
      watcher.request,
    );
    delete message.watcherParts;
    const restored = parts.map((part): HostQueuedMessage => {
      if (part === watcher) return message;
      let id = this.#dependencies.createId();
      while (entry.persistedInputIds.has(id))
        id = this.#dependencies.createId();
      const row: HostQueuedMessage = {
        ...message,
        id,
        request: requestWithWatcherPartIdentity(currentRequest, part.request),
      };
      delete row.watcherDeliveryHeld;
      entry.persistedInputIds.add(row.id);
      return row;
    });
    entry.queue.splice(index, 1, ...restored);
  }

  /**
   * Atomically move a host-owned queued row into the active-turn state before
   * provider dispatch. If canonical persistence rejects, restore the row so a
   * transient journal failure cannot silently discard an undispatched prompt.
   */
  private async dispatchDequeued(
    message: HostQueuedMessage,
    entry: ChatQueueEntry,
    restore: () => void,
    mutation?: ChatQueuePersistenceMutation,
    acceptanceReceipt?: ChatQueueCommandResult,
    /**
     * A remote Run now (CAN-7877): the acting controller's pairing check, which
     * its dequeue save and its dispatch are held to, and what puts the row's
     * Run now changes back when that check refuses.
     */
    actor?: {
      readonly canCommit: ChatPairingCheck;
      readonly undo: () => void;
    },
    /** Run once the dequeue save has committed (a Run now's grant, CAN-9227). */
    onDequeueCommit?: () => void,
  ): Promise<ChatQueueDispatchResult> {
    if (entry.reservation) {
      restore();
      return 'restored';
    }
    // A retired scope (a legacy plan chat, or the legacy Pipeline Editor
    // scope of phase 01g3) takes nothing new: its queued row is cancelled
    // unsent, never written again as a dispatching row.
    const retiredReason = this.#dependencies.retiredChatScopeReason?.(
      message.request.projectId,
      message.request.worktreeId,
    );
    if (retiredReason != null) {
      const persisted = await this.persistRestoredQueueUntilDurable(
        message.request,
        entry,
        {
          type: 'cancel',
          request: message.request,
          lastErrorMessage: retiredReason,
        },
      );
      if (persisted) {
        this.releaseWatcherAuthority(message.request);
      }
      // Every other row there settles the same way, without waiting for an
      // unrelated wake.
      if (entry.queue.length > 0) this.scheduleDrain(message.request, entry, 0);
      return 'refused';
    }
    // Set when the acting controller's check refuses, so the refusal puts the
    // row back instead of retiring it: the row's own sender may still be
    // paired. The row's check runs first, so a row whose own sender is gone
    // is retired as in the drain.
    let actorRefused = false;
    const rowCheck = message.canCommit;
    const actorCheck: ChatPairingCheck | undefined = actor
      ? (): boolean => {
          // A row whose own sender is revoked is retired unsent below,
          // whatever the actor's state: no actor refusal puts it back (CAN-9227).
          if (rowCheck?.() === false) return false;
          if (actor.canCommit()) return true;
          actorRefused = true;
          return false;
        }
      : undefined;
    const canDispatch: ChatPairingCheck | undefined =
      rowCheck && actorCheck
        ? (): boolean => rowCheck() && actorCheck()
        : (rowCheck ?? actorCheck);
    let providerDispatchStarted = false;
    let dispatchSucceeded = false;
    // Set for known pre-provider refusals below, and read by `finally` so it
    // does not re-arm a drain the catch deliberately declined to schedule.
    let waitsForExternalRetryTrigger = false;
    const dispatchOwner = Symbol('chat-queue-dispatch');
    let handedOff = false;
    let handoffReported: boolean | undefined;
    const untaggedTerminalsAtStart = entry.untaggedTerminals ?? 0;
    entry.reservation = { kind: 'dispatch', owner: dispatchOwner };
    // The reservation keeps other dispatches out while watcher authority is
    // rechecked; a held row never arms the turn gate.
    if (message.request.watcherFired && message.request.watcherDeliveryId) {
      let check: Awaited<ReturnType<WatcherDeliveryIngressCheck>> | undefined;
      try {
        check = await this.#dependencies.checkWatcherIngress?.(message.request);
      } catch (error) {
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        restore();
        throw error;
      }
      if (check && !check.allowed) {
        message.watcherDeliveryHeld = {
          outcome: check.outcome,
          reason: check.reason,
        };
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        restore();
        this.splitHeldWatcherRow(message, entry);
        this.armHeldWatcherRetry(message.request, entry);
        await this.persistRestoredQueueUntilDurable(message.request, entry);
        // A held row never blocks the input behind it.
        if (entry.queue.some((queued) => !queued.watcherDeliveryHeld))
          this.scheduleDrain(message.request, entry, 0);
        return 'restored';
      }
      delete message.watcherDeliveryHeld;
    }
    let beforeCommit = message.beforeCommit;
    if (!beforeCommit && this.#dependencies.resolveBeforeCommit) {
      try {
        beforeCommit = await this.#dependencies.resolveBeforeCommit(
          message.request,
        );
      } catch (error) {
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        restore();
        throw error;
      }
    }
    this.armTurnGate(
      message.request,
      entry,
      'queued-dispatch',
      message.request.userMessageId,
    );
    entry.currentGlobalPluginDefaultsRevision =
      this.#dependencies.getCurrentPluginDefaultsRevision?.(message.request);
    entry.activePluginSelections =
      this.#dependencies.normalizePluginSelections?.(
        message.request.pluginSelections,
      );
    entry.activeDeferredToolsAllowed = message.request.deferredToolsAllowed;
    entry.activeGlobalPluginDefaultsRevision =
      entry.currentGlobalPluginDefaultsRevision;
    entry.dispatchInFlight = true;
    entry.dispatching = message;
    // Same Stop ownership as a direct send: it spans the durable dequeue.
    const preparation = this.#dependencies.beginTurnPreparation?.(
      message.request,
    );
    try {
      // Persist queue removal and active-turn acquisition together. There must
      // never be a durable idle state in which the queued row is already gone.
      // A remote Run now saves it under the acting controller's check, taken
      // once no other checked save is pending, so the snapshot keeps a row
      // whose remote enqueue committed meanwhile (CAN-7877).
      let persistence: void | Promise<void>;
      if (actor && actorCheck) {
        while (entry.guardedSave) await entry.guardedSave;
        persistence = this.commitGuarded(
          message.request,
          entry,
          [...entry.queue],
          mutation,
          actorCheck,
          () => undefined,
          beforeCommit,
        );
      } else {
        persistence = this.broadcast(
          message.request,
          entry,
          mutation,
          beforeCommit,
        );
      }
      if (persistence) await persistence;
      onDequeueCommit?.();
      if (
        entry.authenticationPause !== undefined ||
        entry.worktreeSetupHold !== undefined ||
        entry.frozenForDeletion === true
      ) {
        this.releaseTurnGate(entry);
        delete entry.dispatching;
        restore();
        // The row is already back in memory. A journal failure here must not
        // escape into the outer catch, whose pre-dispatch recovery would run
        // `restore()` a second time and duplicate the same queued prompt.
        this.broadcastBestEffort(message.request, entry);
        return 'restored';
      }
      if (entry.discardedForDeletion === true) {
        this.releaseWatcherAuthority(message.request);
        // The chat is being deleted: the row is gone and nothing was sent.
        return 'refused';
      }
      // This dispatch armed the gate for its own turn above; only another
      // turn's activity sends the row back.
      const activity = this.readTurnActivity(
        message.request,
        entry,
        dispatchOwner,
        message.request.userMessageId,
      );
      if (activity.turnPhase === 'foreground') {
        delete entry.dispatching;
        if (activity.hasForegroundProviderWork) {
          this.armTurnGate(message.request, entry, 'adopted-provider-activity');
          entry.activePluginSelections =
            this.#dependencies.getActiveProviderPluginSelections?.(
              message.request,
            );
          entry.activeDeferredToolsAllowed =
            this.#dependencies.getActiveProviderDeferredToolsAllowed?.(
              message.request,
            );
          entry.activeGlobalPluginDefaultsRevision =
            this.#dependencies.getActiveProviderPluginDefaultsRevision?.(
              message.request,
            );
        } else if (
          entry.activeTurnUserMessageId === message.request.userMessageId
        ) {
          this.releaseTurnGate(entry);
        }
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        restore();
        const guard = this.foregroundDrainGuard(message.request, entry);
        if (guard !== undefined)
          this.recordDrainDecline(
            message.request,
            entry,
            guard,
            this.wakeEventForDrainGuard(guard),
          );
        // As above, the row is back in memory: a journal failure must not
        // reach the outer catch and restore it a second time.
        this.broadcastBestEffort(message.request, entry);
        return 'restored';
      }
      if (
        message.request.agentSent ||
        message.request.agentSenderProvenance ||
        message.request.hiddenContext?.kind === 'agent-sender-context'
      )
        await this.#dependencies.revalidateAgentSenderRequest?.(
          message.request,
        );
      if (message.request.watcherFired && message.request.watcherDeliveryId)
        await this.assertWatcherIngress(message.request);
      // The chat's committed plugins, never the row's own: a lost rewrite, a
      // restart or a Run now ahead of the rewrite can leave a removed plugin
      // on the row (CAN-8630).
      const committed =
        isGeneratedInputRequest(message.request) ||
        // A turn's own authorized plugins, applied before it was queued.
        message.request.turnOverride?.pluginSelections !== undefined
          ? undefined
          : await this.#dependencies.readCommittedPluginSelections?.(
              message.request,
            );
      // A Stop during that read cancelled this send: settle it as stopped.
      if (isTurnPreparationCancelled(preparation))
        throw new Error('Stopped before the send reached the provider');
      // Published only once admitted, so a blocked dequeue never flaps wake.
      const authorization = this.registerDispatchOwner(
        message.request,
        entry,
        dispatchOwner,
        message.request.userMessageId,
        canDispatch,
        undefined,
        beforeCommit,
      );
      // The running turn's plugin snapshot follows what is sent.
      if (committed) {
        message.request = this.rewriteRequest(message.request, committed);
        entry.activePluginSelections =
          this.#dependencies.normalizePluginSelections?.(
            message.request.pluginSelections,
          );
        entry.activeDeferredToolsAllowed = message.request.deferredToolsAllowed;
      }
      entry.creditRetryCandidate = message;
      providerDispatchStarted = true;
      const dispatchRequest: ChatSendMessageRequest =
        message.liveSessionSettings === true
          ? { ...message.request, useLiveSessionSettings: true }
          : message.request;
      const callerRequest =
        this.callerRequests.get(message.request) ?? message.request;
      // The one place a credit-refused row gets its new-attempt key, for Run
      // now and for the drain that released the hold alike. The prompt was
      // accepted once, so without the key the send is taken as already done.
      // Only the refused row carries the marker, so no other row skips that
      // check.
      const dispatchOptions = {
        requiredAccountProxyConnectionId:
          message.requiredAccountProxyConnectionId,
        ...(message.creditRefused === true
          ? { creditRetryAttemptId: this.#dependencies.createId() }
          : {}),
        ...(acceptanceReceipt ? { acceptanceReceipt } : {}),
        ...(beforeCommit ? { beforeCommit } : {}),
        isStopped: (): boolean => isTurnPreparationCancelled(preparation),
        reportHandoff: (reported: boolean): void => {
          handoffReported = reported;
        },
        ...(callerRequest === dispatchRequest ? {} : { callerRequest }),
      };
      const dispatchNow = (): ReturnType<
        ChatQueueServiceDependencies['dispatch']
      > =>
        this.dispatchWithAutomationOrigin(entry, dispatchRequest, () =>
          this.#dependencies.dispatch(
            dispatchRequest,
            message.origin,
            true,
            authorization,
            dispatchOptions,
          ),
        );
      const outcome =
        message.request.agentSenderProvenance &&
        this.#dependencies.withAgentSenderAuthority !== undefined
          ? await this.#dependencies.withAgentSenderAuthority(
              message.request,
              dispatchNow,
              this.#dependencies.revalidateAgentSenderRequest,
            )
          : await dispatchNow();
      const applied =
        !outcome ||
        (await this.applyDispatchOutcome(
          message.request,
          entry,
          dispatchOwner,
          outcome,
          authorization,
          async (committedRowId): Promise<void> => {
            delete entry.dispatching;
            restore();
            // D3: a parker's row is durable already; nothing to write.
            if (committedRowId !== undefined) return;
            const persistence = this.broadcast(message.request, entry);
            if (persistence) await persistence;
          },
        ));
      handedOff = applied !== false;
      if (handedOff) this.markDispatchHandedOff(entry, dispatchOwner);
      // D3: held keeps D for the durable launch; no restore, no success.
      if (applied === 'held') return 'restored';
      // A refusal can follow a prompt this dispatch already committed: a
      // Stop invalidated the capability mid-preparation. Settle it as below.
      const refused = Boolean(outcome && outcome.kind === 'refused');
      if (!handedOff && !refused) return 'restored';
      const currentEntry = this.entries.get(chatQueueKey(message.request));
      if (
        isTurnPreparationCancelled(preparation) &&
        currentEntry === entry &&
        currentEntry.frozenForDeletion !== true &&
        currentEntry.discardedForDeletion !== true
      ) {
        if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart) {
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        }
        // As with the initial send, acceptance can finish after Stop commits.
        await this.settleCancelledHandoffUntilDurable(
          message.request,
          entry,
          message.request.userMessageId,
        );
        // Stop reached this send before it started; nothing will start it.
        this.removeDispatchOwners(message.request, entry, {
          token: dispatchOwner,
        });
      }
      // The refusal retired the row: nothing reached the provider.
      if (refused) return 'refused';
      dispatchSucceeded = true;
      this.watcherDispatchSucceeded(message.request, entry);
      this.clearExternalRetryPark(entry, message.id);
      this.committedMessageFallbackRetries.delete(
        chatQueueRowKey(message.request, message.id),
      );
      // A dispatch that ended the send before the provider had it, or one a
      // Stop cancelled during preparation without reporting a handoff, sent
      // nothing.
      return handoffReported === false ||
        (handoffReported === undefined &&
          isTurnPreparationCancelled(preparation))
        ? 'cancelled'
        : 'handed-off';
    } catch (error) {
      delete entry.dispatching;
      if (entry.reservation?.owner === dispatchOwner) {
        delete entry.reservation;
        this.releaseTurnGate(entry);
      } else if (entry.reservation?.kind !== 'stop') {
        this.releaseTurnGate(entry);
      }
      // The send-time auth preflight (CAN-1814) runs INSIDE
      // `dependencies.dispatch`, i.e. after `providerDispatchStarted` is
      // already true, so its refusal used to skip `restore()` entirely. The row
      // had been durably enqueued by `enqueueDurably` and was then durably
      // removed by the `broadcast(...)` above; `drain()`'s bare `catch {}`
      // swallowed the error and the user watched their typed follow-up vanish
      // with no card, no error, and no log (CAN-1814 review).
      //
      // The auth refusal and Auto model-application refusal are provably
      // PRE-dispatch: both run before `ensureChatForTrustedSend`, before the
      // user message is persisted, and before the session is created, so
      // nothing was sent and the row is safe to put back. They join
      // `isChatScopeDeletingError` for exactly that reason rather than widening
      // the flag itself —
      // `providerDispatchStarted` exists to stop a partially-sent prompt from
      // being re-sent, and it keeps that job for every other error.
      if (
        error instanceof WatcherDeliveryHeldError &&
        entry.discardedForDeletion !== true
      ) {
        message.watcherDeliveryHeld = {
          outcome: error.outcome,
          reason: error.reason,
        };
        restore();
        this.splitHeldWatcherRow(message, entry);
        this.armHeldWatcherRetry(message.request, entry);
        await this.persistRestoredQueueUntilDurable(message.request, entry);
        if (entry.queue.some((queued) => !queued.watcherDeliveryHeld))
          this.scheduleDrain(message.request, entry, 0);
        return 'restored';
      }
      if (
        this.#dependencies.isAgentSenderContextError?.(error) === true &&
        entry.discardedForDeletion !== true
      ) {
        const contextError = error as AgentSenderContextError;
        if (
          this.#dependencies.isWorkflowAuthorLookupUnavailable?.(
            contextError,
            message.request,
          )
        ) {
          restore();
          if (
            await this.persistRestoredQueueUntilDurable(message.request, entry)
          )
            this.scheduleDrainRetry(message.request, entry);
          return 'restored';
        }
        if (
          contextError.code === 'target_not_ready' &&
          message.request.agentSendSetup &&
          (await this.#dependencies.agentSendTargetReadiness?.(
            message.request,
          )) === 'pending'
        ) {
          restore();
          await this.persistRestoredQueueUntilDurable(message.request, entry);
          this.scheduleDrain(message.request, entry, 1000);
          return 'restored';
        }
        // Sender/target authorization refusals are permanent. Persist cancellation
        // before releasing the next row; never restore this row to the FIFO head.
        await this.persistRestoredQueueUntilDurable(message.request, entry, {
          type: 'cancel',
          request: message.request,
          agentSendRefusalCode: contextError.code,
          lastErrorMessage: contextError.message,
        });
        this.releaseWatcherAuthority(message.request);
        // A permanent sender or target refusal cancels the row unsent.
        return 'refused';
      }
      // A remote Run now whose controller was unpaired before the row was
      // sent (CAN-7877): the row is still good for its own sender, so it goes
      // back where it was, and the refusal reaches the controller.
      if (
        error instanceof ChatSendAuthorizationRevokedError &&
        actorRefused &&
        entry.discardedForDeletion !== true
      ) {
        actor?.undo();
        // A Stop came first: settle the send as stopped, which withdraws its
        // retained input, and still report the refusal (CAN-8931).
        if (isTurnPreparationCancelled(preparation)) {
          if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart)
            entry.reservation = {
              kind: 'stop',
              owner: Symbol('chat-queue-stop'),
            };
          await this.settleCancelledHandoffUntilDurable(
            message.request,
            entry,
            message.request.userMessageId,
          );
          // An agent's accepted input it ended unsent is settled too, so no
          // sender waits on it as pending (CAN-8900).
          if (message.request.agentSenderProvenance)
            await this.persistStopSaveUntilDurable(message.request, entry, {
              type: 'settle-agent-input',
              request: message.request,
              reason: 'Stopped before it was sent.',
            });
          this.removeDispatchOwners(message.request, entry, {
            token: dispatchOwner,
          });
          // And save the queue without the stopped row, so recovery can't
          // restore it.
          await this.persistStopSaveUntilDurable(message.request, entry);
          throw error;
        }
        restore();
        await this.persistRestoredQueueUntilDurable(message.request, entry);
        throw error;
      }
      // A remote row whose sender is no longer paired can never be sent
      // (CAN-7877): retire it rather than put it back at the head of the
      // queue, where it would only be refused again. A credit retry's prompt
      // was already accepted, so only its row is dropped; any other row is
      // cancelled unsent.
      if (
        error instanceof ChatSendAuthorizationRevokedError &&
        message.canCommit !== undefined &&
        entry.discardedForDeletion !== true
      ) {
        await this.persistRestoredQueueUntilDurable(
          message.request,
          entry,
          message.creditRefused === true
            ? undefined
            : {
                type: 'cancel',
                request: message.request,
                lastErrorMessage: error.message,
              },
        );
        this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      if (
        error instanceof ChatSendCommitRefusedError &&
        entry.discardedForDeletion !== true
      ) {
        await this.persistRestoredQueueUntilDurable(message.request, entry, {
          type: 'cancel',
          request: message.request,
          lastErrorMessage: error.message,
        });
        this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      // Delivery refused another computer's implementation (CAN-8775): retire
      // the row, keeping its prompt as a failed turn with the reason.
      if (
        error instanceof TerminalDeliveryRefusedError &&
        entry.discardedForDeletion !== true
      ) {
        return (await this.retireKeepingPrompt(
          message,
          entry,
          restore,
          error.message,
        ))
          ? 'refused'
          : 'restored';
      }
      // A replay of a send whose prompt was withdrawn can never be sent:
      // cancel it with its message rather than retry and park it.
      if (
        error instanceof ChatSendPromptWithdrawnError &&
        entry.discardedForDeletion !== true
      ) {
        await this.persistRestoredQueueUntilDurable(message.request, entry, {
          type: 'cancel',
          request: message.request,
          lastErrorMessage: error.message,
        });
        this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      const harnessAssignmentsRefusal =
        entry.discardedForDeletion === true
          ? undefined
          : this.#dependencies.modelHarnessAssignmentsRefusalMessage?.(error);
      // Refused before anything was saved (CAN-4706): retire the row at once,
      // so later sends to the chat are not held behind it, keeping its
      // prompt as a failed turn with the refusal for the user to resend
      // (CAN-10446).
      if (harnessAssignmentsRefusal !== undefined) {
        return (await this.retireKeepingPrompt(
          message,
          entry,
          restore,
          harnessAssignmentsRefusal,
        ))
          ? 'refused'
          : 'restored';
      }
      const refusedByAuthPreflight =
        this.#dependencies.isTurnAuthPreflightRefusal?.(error) ?? false;
      const autoModelApplyFailed =
        this.#dependencies.isAutoModelRoutingApplyError?.(error);
      const autoModelRoutingInProgress =
        this.#dependencies.isAutoModelRoutingInProgressError?.(error)
          ? error
          : undefined;
      const refusedByBackgroundWork =
        this.#dependencies.isTurnHeldForBackgroundWorkError?.(error) ?? false;
      const retiredChatScope =
        this.#dependencies.isRetiredChatScopeError?.(error) === true;
      // Refused before anything was saved (CAN-6701). The row is kept once and
      // parked with no retry loop; nothing re-drains it on its own, so it waits
      // for the user to edit or remove it, and later rows wait behind it.
      const refusedByGateway =
        this.#dependencies.isModelGatewayRefusal?.(error) ?? false;
      // CAN-6986: no background service admitted the turn; it waits the same way.
      const refusedByBackgroundService =
        this.#dependencies.isBackgroundServiceNotRunning?.(error);
      // CAN-10147: a daemon-served chat's settings are not main's to read.
      const refusedBySettingsHost =
        this.#dependencies.isTaskChatSettingsUnserved?.(error) === true;
      waitsForExternalRetryTrigger =
        refusedByAuthPreflight ||
        refusedByGateway ||
        autoModelApplyFailed ||
        refusedByBackgroundService ||
        refusedBySettingsHost ||
        refusedByBackgroundWork;
      // Stop cancelled this send before it reached the provider (CAN-8630).
      if (
        (autoModelRoutingInProgress !== undefined ||
          !providerDispatchStarted) &&
        isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true
      ) {
        // As after a hand-off: Stop's own terminal releases the gate.
        if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart)
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        await this.settleCancelledHandoffUntilDurable(
          message.request,
          entry,
          message.request.userMessageId,
        );
        // An agent's accepted input it ended unsent is settled too, so no
        // sender waits on it as pending (CAN-8900); a deletion freeze keeps
        // the save for its rollback.
        if (message.request.agentSenderProvenance)
          await this.persistStopSaveUntilDurable(message.request, entry, {
            type: 'settle-agent-input',
            request: message.request,
            reason: 'Stopped before it was sent.',
          });
        this.removeDispatchOwners(message.request, entry, {
          token: dispatchOwner,
        });
        return 'cancelled';
      }
      let shouldRestore =
        (!providerDispatchStarted ||
          waitsForExternalRetryTrigger ||
          autoModelRoutingInProgress !== undefined ||
          this.#dependencies.isChatScopeDeletingError?.(error)) &&
        entry.discardedForDeletion !== true;
      let restoredByCommittedMessageFallback = false;
      let keepsUnsentPrompt = false;
      // Every dispatcher reports its hand-off as it happens. From then on the
      // provider has the prompt, whatever its receipt says: it is neither
      // sent again nor recorded as unsent (CAN-9964).
      const providerHasPrompt = handoffReported === true;
      if (
        !shouldRestore &&
        !providerHasPrompt &&
        !retiredChatScope &&
        entry.discardedForDeletion !== true &&
        this.#dependencies.hasCommittedMessage
      ) {
        let promptCommitted = false;
        try {
          promptCommitted = await this.#dependencies.hasCommittedMessage(
            message.request,
            message.request.userMessageId,
          );
        } catch {
          // A failed transcript read cannot prove that the accepted prompt
          // committed, so retain it for recovery rather than dropping it.
        }
        if (!promptCommitted) {
          shouldRestore = true;
          restoredByCommittedMessageFallback = true;
        } else
          keepsUnsentPrompt =
            // A credit retry's prompt was accepted once, and its turn ended.
            message.creditRefused !== true &&
            (await this.committedPromptIsUnsent(message.request, preparation));
      }
      // A check failed after the prompt was saved and before it was sent
      // (CAN-9964): the chat shows a failed turn with the reason. Never sent
      // again here, since an error can't prove the provider has nothing.
      if (keepsUnsentPrompt) {
        this.committedMessageFallbackRetries.delete(
          chatQueueRowKey(message.request, message.id),
        );
        const retired = await this.retireKeepingPrompt(
          message,
          entry,
          restore,
          error instanceof Error ? error.message : String(error),
        );
        if (!retired) return 'restored';
        throw error;
      }
      let committedMessageFallbackRetryDelayMs: number | undefined;
      let committedMessageFallbackRetryCapped = false;
      if (restoredByCommittedMessageFallback) {
        const rowKey = chatQueueRowKey(message.request, message.id);
        const retriesScheduled =
          this.committedMessageFallbackRetries.get(rowKey) ?? 0;
        if (retriesScheduled >= QUEUE_COMMIT_FALLBACK_MAX_AUTOMATIC_RETRIES) {
          committedMessageFallbackRetryCapped = true;
          waitsForExternalRetryTrigger = true;
        } else {
          committedMessageFallbackRetryDelayMs = Math.min(
            500 * 2 ** retriesScheduled,
            QUEUE_COMMIT_FALLBACK_MAX_RETRY_MS,
          );
          this.committedMessageFallbackRetries.set(
            rowKey,
            retriesScheduled + 1,
          );
        }
      } else if (!shouldRestore) {
        // A committed prompt or a permanent refusal drops this row.
        this.committedMessageFallbackRetries.delete(
          chatQueueRowKey(message.request, message.id),
        );
      }
      if (shouldRestore) {
        restore();
        this.#warn(
          refusedByAuthPreflight
            ? '[chat-queue] Retaining queued message refused by the authentication preflight:'
            : refusedByGateway
              ? '[chat-queue] Retaining queued message refused by the organization gateway:'
              : refusedBySettingsHost
                ? '[chat-queue] Retaining queued message whose chat settings another host serves:'
                : refusedByBackgroundWork
                  ? '[chat-queue] Retaining queued message while native background work is live:'
                  : autoModelApplyFailed
                    ? '[chat-queue] Retaining queued Auto message after its routed model could not be applied:'
                    : autoModelRoutingInProgress
                      ? '[chat-queue] Retaining queued Auto message while its routing decision is still in progress:'
                      : !providerDispatchStarted
                        ? '[chat-queue] Retaining queued message after dispatch failed before provider start:'
                        : committedMessageFallbackRetryCapped
                          ? '[chat-queue] Retaining queued message after dispatch failed before prompt commit; waiting for a retry trigger:'
                          : '[chat-queue] Retaining queued message after dispatch failed before prompt commit:',
          error,
        );
      }
      if (!shouldRestore) this.releaseWatcherAuthority(message.request);
      if (entry.discardedForDeletion !== true) {
        const restorationPersisted = shouldRestore
          ? await this.persistRestoredQueueUntilDurable(message.request, entry)
          : false;
        if (!shouldRestore) {
          // The dropped row will never run; settle its agent acceptance row.
          if (message.request.agentSenderProvenance && !providerHasPrompt)
            await this.persistRestoredQueueUntilDurable(
              message.request,
              entry,
              {
                type: 'settle-agent-input',
                request: message.request,
                reason: error instanceof Error ? error.message : String(error),
              },
            );
          else this.broadcastBestEffort(message.request, entry);
        }
        if (restorationPersisted && refusedByBackgroundWork) {
          // A Run now that is still held (an account, owner or routing
          // change) goes back to waiting; the user can choose again.
          delete message.liveSessionSettings;
          const held = this.markBackgroundWorkHold(
            message.request,
            entry,
            message.id,
          );
          waitsForExternalRetryTrigger =
            held && this.nextDispatchableRowIndex(entry) < 0;
        }
        if (
          restorationPersisted &&
          waitsForExternalRetryTrigger &&
          !refusedByBackgroundWork
        ) {
          entry.externalRetryParked = message.id;
          entry.externalRetryParkGeneration =
            (entry.externalRetryParkGeneration ?? 0) + 1;
          if (entry.drainTimer !== undefined) {
            clearTimeout(entry.drainTimer);
            delete entry.drainTimer;
          }
          delete entry.drainTimerDueAtMs;
        }
        if (
          restorationPersisted &&
          refusedByBackgroundWork &&
          !waitsForExternalRetryTrigger
        ) {
          // Work ended during the refusal, or another row can run safely.
          // The next guarded dispatch skips rows still held by live work.
          this.scheduleDrain(message.request, entry, 0);
        }
        // Authentication and model-application refusals wait for an external
        // trigger because an immediate redrain would repeat the same failure.
        // Commit-probe fallback restores retry with bounded exponential delays,
        // then wait for an external trigger rather than retrying forever.
        // An active routing decision is different: the server supplies a
        // bounded retry delay and the same durable request ID replays safely.
        //
        // NOT on reconnect, despite the obvious guess. The OAuth settle
        // listener reaches the queue only via `resumeChatsAfterMcpOAuthSuccess`
        // -> `sendWorktreeChatMessage` -> `submit`, and that runs only for a
        // chat that has a `PendingAuthResume` — i.e. one whose turn this
        // failure actually stopped. A chat whose turn ended normally while the
        // credential lapsed keeps its refused row until the user acts. Visible
        // and user-actionable, so a stall rather than a loss (CAN-1814 review).
        if (
          restorationPersisted &&
          !waitsForExternalRetryTrigger &&
          !refusedByBackgroundWork
        ) {
          this.scheduleDrain(
            message.request,
            entry,
            autoModelRoutingInProgress
              ? autoModelRoutingInProgress.retryAfterMs
              : (committedMessageFallbackRetryDelayMs ?? 500),
          );
        }
      }
      throw error;
    } finally {
      delete entry.dispatching;
      if (entry.reservation?.owner === dispatchOwner) delete entry.reservation;
      // Only an accepted hand-off keeps its D; it then waits for its start.
      if (!handedOff)
        this.removeDispatchOwners(message.request, entry, {
          token: dispatchOwner,
        });
      preparation?.finish();
      entry.dispatchInFlight = false;
      this.retryHeldSteerRestoresWhenFree(entry);
      this.schedulePendingGeneratedSteering(entry);
      if (
        this.entries.get(chatQueueKey(message.request)) === entry &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true
      ) {
        this.broadcastBestEffort(message.request, entry, dispatchSucceeded);
      }
      if (
        (!waitsForExternalRetryTrigger ||
          !this.isExternalRetryParkActive(entry)) &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        this.getTurnPhase(message.request, entry) !== 'foreground' &&
        !entry.recoveryInFlight &&
        this.nextDispatchableRowIndex(entry) >= 0 &&
        !entry.drainTimer
      ) {
        this.scheduleDrain(message.request, entry, 0);
      }
      this.refreshRestartHold(message.request);
    }
  }

  /**
   * Whether a failed dispatch's committed prompt is kept as a failed turn
   * (CAN-9964), for a queued row and a direct send alike (CAN-9973). The
   * caller has ruled out a reported hand-off.
   */
  private async committedPromptIsUnsent(
    request: ChatSendMessageRequest,
    preparation: { readonly cancelled: boolean } | undefined,
  ): Promise<boolean> {
    return (
      // An agent's input settles its own failed end.
      !request.agentSenderProvenance &&
      (await this.knownUnaccepted(request)) &&
      // Stop settles the send it cancelled, during that read too.
      !isTurnPreparationCancelled(preparation)
    );
  }

  /** Whether a send has no `:accepted` receipt; false when that is unknown. */
  private async knownUnaccepted(
    request: ChatSendMessageRequest,
  ): Promise<boolean> {
    try {
      return (
        (await this.#dependencies.hasMutation?.(
          request,
          `${request.chatId}:${request.userMessageId}:accepted`,
        )) === false
      );
    } catch {
      return false;
    }
  }

  /**
   * Retire an unsent row and keep its prompt as a failed turn with `reason`.
   * False when the row went back to the queue instead, to be dispatched again.
   */
  private async retireKeepingPrompt(
    message: HostQueuedMessage,
    entry: ChatQueueEntry,
    restore: () => void,
    reason: string,
  ): Promise<boolean> {
    // Until the keep saves, the row stays durable as in flight: a queue
    // save in between must not drop it (the keep's own save retires it).
    entry.dispatching = message;
    const kept = await this.persistRestoredQueueUntilDurable(
      message.request,
      entry,
      {
        type: 'cancel',
        request: message.request,
        lastErrorMessage: reason,
        keepPromptAsFailed: true,
      },
      message.canCommit &&
        ((): void => {
          // A revoked sender's row retires unkept: no later save holds it.
          if (message.canCommit?.() === false && entry.dispatching === message)
            delete entry.dispatching;
          assertChatPairingAuthorized(message.canCommit);
        }),
    );
    // The keep didn't save (a chat deletion froze the queue, even if it
    // has rolled back since) and the chat lives: the row goes back, to be
    // dispatched again. A committed deletion has dropped the entry.
    const back =
      !kept && this.entries.get(chatQueueKey(message.request)) === entry;
    if (entry.dispatching === message) delete entry.dispatching;
    if (back) {
      restore();
      this.scheduleDrain(message.request, entry, 0);
      return false;
    }
    this.releaseWatcherAuthority(message.request);
    return true;
  }

  /** Keep a direct send's committed prompt as a failed turn (CAN-9973). */
  private async endUnsentDirectTurn(
    request: ChatSendMessageRequest,
    startedAt: number,
    reason: string,
    preparation: { readonly cancelled: boolean } | undefined,
  ): Promise<void> {
    try {
      if (
        (await this.#dependencies.hasCommittedMessage?.(
          request,
          request.userMessageId,
        )) &&
        (await this.committedPromptIsUnsent(request, preparation))
      )
        await this.#dependencies.endUnsentTurn?.(request, startedAt, reason);
    } catch (error) {
      // The sender still hears why its send failed.
      this.#warn('[chat-queue] Failed to record an unsent prompt:', error);
    }
  }

  private async settleCancelledHandoffUntilDurable(
    target: ChatSendMessageRequest,
    entry: ChatQueueEntry,
    turnUserMessageId: string,
    turnAlreadySettled = false,
  ): Promise<void> {
    let retryDelayMs = QUEUE_PERSISTENCE_RETRY_MIN_MS;
    let turnSettled = turnAlreadySettled;
    while (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true
    ) {
      try {
        if (!turnSettled) {
          await this.#dependencies.settleCancelledTurn(
            target,
            turnUserMessageId,
          );
          turnSettled = true;
        }
        // Every Stop exit lands here, so the stopped agent input never stays
        // sending; a failed withdraw retries below and never undoes the Stop.
        if (target.agentSenderProvenance)
          await this.#dependencies.withdrawRetainedTerminalAgentInput?.(target);
        return;
      } catch (error) {
        this.#warn(
          '[chat-queue] Retrying stopped handoff settlement before next dispatch:',
          error,
        );
        await new Promise<void>((resolve) => {
          this.#dependencies.schedule(resolve, retryDelayMs);
        });
        retryDelayMs = Math.min(
          retryDelayMs * 2,
          QUEUE_PERSISTENCE_RETRY_MAX_MS,
        );
      }
    }
    // A deletion freeze paused it: a rollback resumes it, a commit drops it.
    if (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.frozenForDeletion === true
    )
      (entry.pausedStopSettlements ??= []).push({
        request: { ...target, userMessageId: turnUserMessageId },
        turnSettled,
      });
  }

  /** A Stop branch's save; one a deletion freeze cuts short waits for its rollback. */
  private async persistStopSaveUntilDurable(
    target: ChatSendMessageRequest,
    entry: ChatQueueEntry,
    mutation?: ChatQueuePersistenceMutation,
  ): Promise<void> {
    while (
      !(await this.persistRestoredQueueUntilDurable(target, entry, mutation))
    ) {
      if (
        this.entries.get(chatQueueKey(target)) !== entry ||
        entry.discardedForDeletion === true
      )
        return;
      if (entry.frozenForDeletion === true) {
        (entry.pausedStopSaves ??= []).push({ target, mutation });
        return;
      }
      // A rollback ran between the save giving up and here, so nothing kept
      // it for that rollback: save again now (CAN-9164).
    }
  }

  private async persistRestoredQueueUntilDurable(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation?: ChatQueuePersistenceMutation,
    /** The sender's pairing check for a cancel that keeps its prompt. */
    keptPromptPairing?: () => void,
  ): Promise<boolean> {
    let retryDelayMs = QUEUE_PERSISTENCE_RETRY_MIN_MS;
    let save = mutation;
    let beforePublish = keptPromptPairing;
    while (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true
    ) {
      try {
        const persistence = this.broadcast(target, entry, save, beforePublish);
        if (persistence) await persistence;
        return true;
      } catch (error) {
        // A kept prompt is held to its sender's pairing (CAN-8775): once that
        // is gone, the row retires without writing the prompt.
        if (
          beforePublish &&
          save?.type === 'cancel' &&
          error instanceof ChatSendAuthorizationRevokedError
        ) {
          save = {
            type: 'cancel',
            request: save.request,
            ...(save.lastErrorMessage === undefined
              ? {}
              : { lastErrorMessage: save.lastErrorMessage }),
          };
          beforePublish = undefined;
          continue;
        }
        this.#warn(
          '[chat-queue] Retrying durable queued-input settlement:',
          error,
        );
        await new Promise<void>((resolve) => {
          this.#dependencies.schedule(resolve, retryDelayMs);
        });
        retryDelayMs = Math.min(
          retryDelayMs * 2,
          QUEUE_PERSISTENCE_RETRY_MAX_MS,
        );
      }
    }
    return false;
  }

  private scheduleDrain(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    delayMs: number,
  ): void {
    const retired =
      this.#dependencies.retiredChatScopeReason?.(
        target.projectId,
        target.worktreeId,
      ) !== null;
    if (
      (!retired &&
        (entry.authenticationPause !== undefined ||
          this.isExternalRetryParkActive(entry) ||
          entry.worktreeSetupHold !== undefined ||
          this.isBackgroundWorkHoldActive(target, entry))) ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    ) {
      return;
    }
    // Preserve delayed retry deadlines even while another drain is settling
    // provider events. If the deadline expires before that drain finishes,
    // `drain()` records the wake and the active drain's finalizer runs it once.
    // Immediate wakes, on the other hand, can be coalesced directly.
    if (entry.drainInFlight === true && delayMs <= 0) {
      entry.drainRequested = true;
      return;
    }
    if (entry.drainTimer) clearTimeout(entry.drainTimer);
    delete entry.drainTimer;
    entry.drainTimerDueAtMs = this.#dependencies.now() + Math.max(0, delayMs);
    entry.drainTimer = this.#dependencies.schedule((): void => {
      delete entry.drainTimer;
      delete entry.drainTimerDueAtMs;
      if (
        this.entries.get(chatQueueKey(target)) !== entry ||
        (!retired &&
          (this.isExternalRetryParkActive(entry) ||
            entry.authenticationPause !== undefined ||
            entry.worktreeSetupHold !== undefined ||
            this.isBackgroundWorkHoldActive(target, entry))) ||
        entry.frozenForDeletion === true ||
        entry.discardedForDeletion === true
      ) {
        return;
      }
      void this.drain(target, entry);
    }, delayMs);
  }

  /** Recheck after durable writes and other awaited preparation, at handoff. */
  private async assertWatcherIngress(
    request: ChatSendMessageRequest,
  ): Promise<void> {
    if (!request.watcherFired || !request.watcherDeliveryId) return;
    const check = await this.#dependencies.checkWatcherIngress?.(request);
    if (check && !check.allowed)
      throw new WatcherDeliveryHeldError(check.reason);
  }

  private async dispatch(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    entry: ChatQueueEntry,
    fromQueue: boolean,
    options: ChatQueueSubmitOptions = {},
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
  ): Promise<void> {
    // Unknown ownership is settled under the reservation below, so a cold
    // chat's first send does not detour through the queue.
    let activity = this.readTurnActivity(
      request,
      entry,
      undefined,
      undefined,
      false,
    );
    if (activity.turnPhase === 'foreground') {
      if (activity.hasForegroundProviderWork && !entry.turnActive) {
        this.armTurnGate(request, entry, 'adopted-provider-activity');
        entry.activePluginSelections =
          this.#dependencies.getActiveProviderPluginSelections?.(request);
        entry.activeDeferredToolsAllowed =
          this.#dependencies.getActiveProviderDeferredToolsAllowed?.(request);
        entry.activeGlobalPluginDefaultsRevision =
          this.#dependencies.getActiveProviderPluginDefaultsRevision?.(request);
      }
      await this.enqueueDurably(request, entry, {
        id: this.#dependencies.createId(),
        request,
        origin,
        enqueuedAtMs: this.#dependencies.now(),
        ...options,
      });
      return;
    }
    let acquiredTurn = false;
    let handedOff = false;
    let handoffReported: boolean | undefined;
    const startedAt = this.#dependencies.now();
    entry.dispatchInFlight = true;
    const dispatchOwner = Symbol('chat-queue-dispatch');
    entry.reservation = { kind: 'dispatch', owner: dispatchOwner };
    const untaggedTerminalsAtStart = entry.untaggedTerminals ?? 0;
    // Take Stop ownership before the first await; the session may not exist
    // yet, so a provider-level cancel alone would miss this send.
    const preparation = this.#dependencies.beginTurnPreparation?.(request);
    try {
      // An idle composer can submit before already-received provider events
      // finish committing. Reserve this submission's position without claiming
      // a turn: the old route must still be allowed to revive during the drain.
      await this.#dependencies.drainProviderEvents?.(request);
      if (this.entries.get(chatQueueKey(request)) !== entry) return;
      if (this.needsOwnershipHydration(request)) {
        await this.hydrateOwnership(request);
        if (this.entries.get(chatQueueKey(request)) !== entry) return;
      }
      if (isTurnPreparationCancelled(preparation)) {
        this.releaseWatcherAuthority(request);
        // Acceptance still owns the user-visible prompt. Stop prevented its
        // provider hand-off, not the durable transcript row.
        if (beforeImmediateDispatch)
          await beforeImmediateDispatch({
            cancelledBeforeDispatch: true,
            startsTurn: false,
          });
        // Stop cancelled this send before it claimed the turn. While that Stop
        // is still unwinding, hold the gate for it so no queued send starts
        // first; Stop's own untagged terminal then releases and drains. If the
        // terminal already ran, there is nothing left to wait for.
        if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart) {
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
          this.armTurnGate(
            request,
            entry,
            'stop-preparation',
            request.userMessageId,
          );
          this.broadcastBestEffort(request, entry);
        }
        return;
      }
      activity = this.readTurnActivity(request, entry, dispatchOwner);
      if (activity.turnPhase === 'foreground') {
        if (activity.hasForegroundProviderWork) {
          // An armed gate keeps its source, time and root (a revived root
          // stays tied to its own terminal); only an unarmed gate is adopted.
          if (!entry.turnActive) {
            this.armTurnGate(
              request,
              entry,
              'adopted-provider-activity',
              entry.activeTurnUserMessageId,
            );
          }
          entry.activePluginSelections =
            this.#dependencies.getActiveProviderPluginSelections?.(request);
          entry.activeDeferredToolsAllowed =
            this.#dependencies.getActiveProviderDeferredToolsAllowed?.(request);
          entry.activeGlobalPluginDefaultsRevision =
            this.#dependencies.getActiveProviderPluginDefaultsRevision?.(
              request,
            );
        }
        await this.enqueueDurably(
          request,
          entry,
          {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          true,
        );
        return;
      }
      if (
        request.agentSendSetup &&
        (await this.#dependencies.agentSendTargetReadiness?.(request)) ===
          'pending'
      ) {
        await this.enqueueDurably(request, entry, {
          id: this.#dependencies.createId(),
          request,
          origin,
          enqueuedAtMs: this.#dependencies.now(),
          ...options,
        });
        this.scheduleDrain(request, entry, 1000);
        return;
      }
      options.beforeCommit?.();
      acquiredTurn = true;
      this.armTurnGate(
        request,
        entry,
        'immediate-dispatch',
        request.userMessageId,
      );
      const authorization = this.registerDispatchOwner(
        request,
        entry,
        dispatchOwner,
        request.userMessageId,
        undefined,
        undefined,
        options.beforeCommit,
      );
      entry.currentGlobalPluginDefaultsRevision =
        this.#dependencies.getCurrentPluginDefaultsRevision?.(request);
      entry.activePluginSelections =
        this.#dependencies.normalizePluginSelections?.(
          request.pluginSelections,
        );
      entry.activeDeferredToolsAllowed = request.deferredToolsAllowed;
      entry.activeGlobalPluginDefaultsRevision =
        entry.currentGlobalPluginDefaultsRevision;
      const acceptance = this.acceptanceMutation(request, 'started');
      const persistence = this.broadcast(
        request,
        entry,
        acceptance,
        options.beforeCommit,
      );
      if (persistence) await persistence;
      if (acceptance)
        this.#dependencies.reportAgentSendAccepted?.(
          request,
          acceptance.acceptance,
        );
      if (
        entry.authenticationPause !== undefined ||
        entry.worktreeSetupHold !== undefined ||
        entry.frozenForDeletion === true
      ) {
        this.releaseTurnGate(entry);
        await this.enqueueDurably(
          request,
          entry,
          {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          true,
        );
        return;
      }
      if (entry.discardedForDeletion === true) {
        this.releaseWatcherAuthority(request);
        return;
      }
      // Recheck the sender and watcher authority before the prompt commits.
      if (
        request.agentSent ||
        request.agentSenderProvenance ||
        request.hiddenContext?.kind === 'agent-sender-context'
      )
        await this.#dependencies.revalidateAgentSenderRequest?.(request);
      if (request.watcherFired && request.watcherDeliveryId)
        await this.assertWatcherIngress(request);
      // A Stop after this claim is settled by that Stop's own gate release;
      // the hand-off below inherits the cancel. Releasing here would let a
      // queued send start before Stop finishes.
      // Admission is now final: live events, auth and deletion gates have
      // settled, and this dispatch owns the gate. Queued requests never run
      // this callback; their prompt event is their first transcript write.
      // A start-now-only send may write its prompt from here on, so a later
      // hand-back queues it as any send (CAN-8505).
      this.startNowOnlySubmissions.delete(request);
      if (beforeImmediateDispatch)
        await beforeImmediateDispatch({
          cancelledBeforeDispatch: false,
          startsTurn: true,
        });
      const dispatchNow = (): ReturnType<
        ChatQueueServiceDependencies['dispatch']
      > =>
        this.dispatchWithAutomationOrigin(entry, request, () =>
          this.#dependencies.dispatch(
            request,
            origin,
            fromQueue,
            authorization,
            // Stop reaches a terminal send's last check before it is typed.
            {
              ...withoutPairingCheck(options),
              isStopped: (): boolean => isTurnPreparationCancelled(preparation),
              reportHandoff: (reported: boolean): void => {
                handoffReported = reported;
                options.reportHandoff?.(reported);
              },
            },
          ),
        );
      const outcome =
        request.agentSenderProvenance &&
        this.#dependencies.withAgentSenderAuthority !== undefined
          ? await this.#dependencies.withAgentSenderAuthority(
              request,
              dispatchNow,
              this.#dependencies.revalidateAgentSenderRequest,
            )
          : await dispatchNow();
      const applied =
        !outcome ||
        (await this.applyDispatchOutcome(
          request,
          entry,
          dispatchOwner,
          outcome,
          authorization,
          async (committedRowId): Promise<void> => {
            this.insertQueuedMessage(
              entry,
              {
                id: committedRowId ?? this.#dependencies.createId(),
                request,
                origin,
                enqueuedAtMs: this.#dependencies.now(),
                ...options,
              },
              0,
            );
            // D3: a parker's row is durable already; nothing to write.
            if (committedRowId !== undefined) return;
            const persistence = this.broadcast(request, entry);
            if (persistence) await persistence;
          },
        ));
      handedOff = applied !== false;
      if (handedOff) this.markDispatchHandedOff(entry, dispatchOwner);
      // D3: held keeps D for the durable launch; no restore, no success.
      if (applied === 'held') return;
      // As in a dequeued dispatch: settle a prompt committed before refusal.
      const refused = Boolean(outcome && outcome.kind === 'refused');
      if (!handedOff && !refused) return;
      if (handedOff) this.watcherDispatchSucceeded(request, entry);
      if (
        entry.queue.some(
          (row) =>
            row.id === entry.externalRetryParked &&
            row.request.userMessageId === request.userMessageId,
        )
      )
        delete entry.externalRetryParked;
      const currentEntry = this.entries.get(chatQueueKey(request));
      if (
        isTurnPreparationCancelled(preparation) &&
        currentEntry === entry &&
        currentEntry.frozenForDeletion !== true &&
        currentEntry.discardedForDeletion !== true
      ) {
        if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart) {
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        }
        // Stop can commit before an in-flight acceptance write finishes.
        // Settle that late prefix while dispatch still owns the queue gate.
        await this.settleCancelledHandoffUntilDurable(
          request,
          entry,
          request.userMessageId,
        );
        // Stop reached this send before it started; nothing will start it.
        this.removeDispatchOwners(request, entry, { token: dispatchOwner });
      }
    } catch (error) {
      // A start-now-only send that would have waited (CAN-8505). It left no
      // row, and a claimed gate was already released where it was refused.
      if (error instanceof ChatTurnBusyError) {
        if (entry.discardedForDeletion !== true) {
          this.broadcastBestEffort(request, entry);
          this.scheduleDrain(request, entry, 500);
        }
        throw error;
      }
      if (
        error instanceof WatcherDeliveryHeldError &&
        entry.discardedForDeletion !== true
      ) {
        if (acquiredTurn && entry.reservation?.kind !== 'stop')
          this.releaseTurnGate(entry);
        await this.enqueueDurably(
          request,
          entry,
          {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            watcherDeliveryHeld: {
              outcome: error.outcome,
              reason: error.reason,
            },
          },
          true,
        );
        this.armHeldWatcherRetry(request, entry);
        return;
      }
      // Stop cancelled this send before it was typed (CAN-8826): settle it as
      // a dequeued one would be, untyped and not failed.
      if (
        this.#dependencies.isAutoModelRoutingInProgressError?.(error) &&
        isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true
      ) {
        if ((entry.untaggedTerminals ?? 0) === untaggedTerminalsAtStart)
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        await this.settleCancelledHandoffUntilDurable(
          request,
          entry,
          request.userMessageId,
        );
        this.removeDispatchOwners(request, entry, { token: dispatchOwner });
        return;
      }
      // Generated input skips submit's pre-dispatch hold check, so a direct
      // send can still be held here, before its turn starts: keep it queued
      // until the native work ends, as a drained row would be. A send Stop
      // cancelled during the reuse decision is not kept for a later retry.
      if (
        (this.#dependencies.isTurnHeldForBackgroundWorkError?.(error) ??
          false) &&
        !isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true
      ) {
        if (acquiredTurn && entry.reservation?.kind !== 'stop')
          this.releaseTurnGate(entry);
        const rowId = this.#dependencies.createId();
        await this.enqueueDurably(
          request,
          entry,
          {
            id: rowId,
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          true,
        );
        // Work ended after the guard: run one fresh guarded dispatch.
        if (!this.markBackgroundWorkHold(request, entry, rowId))
          this.scheduleDrain(request, entry, 0);
        return;
      }
      if (
        this.#dependencies.isAgentSenderContextError?.(error) === true &&
        acquiredTurn &&
        entry.discardedForDeletion !== true
      ) {
        const contextError = error as AgentSenderContextError;
        const retryAuthor =
          this.#dependencies.isWorkflowAuthorLookupUnavailable?.(
            contextError,
            request,
          ) === true;
        if (acquiredTurn && entry.reservation?.kind !== 'stop')
          this.releaseTurnGate(entry);
        if (
          (!isTurnPreparationCancelled(preparation) && retryAuthor) ||
          (contextError.code === 'target_not_ready' &&
            request.agentSendSetup &&
            (await this.#dependencies.agentSendTargetReadiness?.(request)) ===
              'pending')
        ) {
          await this.enqueueDurably(
            request,
            entry,
            {
              id: this.#dependencies.createId(),
              request,
              origin,
              enqueuedAtMs: this.#dependencies.now(),
              ...(retryAuthor ? options : {}),
            },
            retryAuthor,
          );
          if (retryAuthor) this.scheduleDrainRetry(request, entry);
          else this.scheduleDrain(request, entry, 1000);
          return;
        }
        await this.persistRestoredQueueUntilDurable(request, entry, {
          type: 'cancel',
          request,
          agentSendRefusalCode: contextError.code,
          lastErrorMessage: contextError.message,
        });
        return;
      }
      // Rows enqueued while this dispatch was in flight must not strand:
      // release the gate, publish the corrected state, and drain them.
      if (acquiredTurn && entry.reservation?.kind !== 'stop') {
        this.releaseTurnGate(entry);
      }
      if (entry.discardedForDeletion !== true) {
        const reason = error instanceof Error ? error.message : String(error);
        // From a reported hand-off on, the provider has the prompt: nothing
        // here records it as unsent (CAN-9964).
        const unsent = acquiredTurn && handoffReported !== true;
        if (unsent && request.agentSenderProvenance)
          await this.persistRestoredQueueUntilDurable(request, entry, {
            type: 'settle-agent-input',
            request,
            reason,
          });
        else {
          this.broadcastBestEffort(request, entry);
          // A caller that commits the prompt itself also ends it (CAN-9973).
          if (
            unsent &&
            !beforeImmediateDispatch &&
            this.#dependencies.isRetiredChatScopeError?.(error) !== true
          )
            await this.endUnsentDirectTurn(
              request,
              startedAt,
              reason,
              preparation,
            );
        }
        this.scheduleDrain(request, entry, 500);
      }
      throw error;
    } finally {
      if (entry.reservation?.owner === dispatchOwner) delete entry.reservation;
      // Only an accepted hand-off keeps its D; it then waits for its start.
      if (!handedOff)
        this.removeDispatchOwners(request, entry, { token: dispatchOwner });
      preparation?.finish();
      entry.dispatchInFlight = false;
      this.retryHeldSteerRestoresWhenFree(entry);
      this.schedulePendingGeneratedSteering(entry);
      // A different client can enqueue while the first send is handing off to
      // the provider. Publish the released gate so its Steer control does not
      // stay disabled until another queue mutation or a terminal event.
      if (
        this.entries.get(chatQueueKey(request)) === entry &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        entry.queue.length > 0
      ) {
        this.broadcastBestEffort(request, entry, false);
      }
      if (
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        this.getTurnPhase(request, entry) !== 'foreground' &&
        !entry.recoveryInFlight &&
        this.nextDispatchableRowIndex(entry) >= 0 &&
        !entry.drainTimer
      ) {
        this.scheduleDrain(request, entry, 0);
      }
      this.refreshRestartHold(request);
    }
  }

  private canRecoverCodexGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    turnUserMessageId: string,
    operationEpoch: number,
    recoveryOwner: symbol,
    canonicalTurnOpen: boolean,
  ): boolean {
    if (
      this.entries.get(chatQueueKey(target)) !== entry ||
      !entry.turnActive ||
      entry.activeTurnUserMessageId !== turnUserMessageId ||
      (entry.operationEpoch ?? 0) !== operationEpoch ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      (entry.recoveryInFlight && entry.recoveryOwner !== recoveryOwner) ||
      // A direct prompt that may still start is not a lost turn (CAN-9965).
      (this.unstartedDirectOwner(target, entry) !== undefined &&
        this.holdsLiveDispatchOwner(target, entry))
    ) {
      return false;
    }
    const sessionKey = buildChatSessionKey(
      target.projectId,
      target.worktreeId,
      target.chatId,
    );
    const evidence = this.#dependencies.getCodexTurnEvidence?.(sessionKey);
    return canRecoverCodexTurn({
      hostGateArmed: entry.turnActive,
      turnUserMessageId,
      hasActiveProviderTurn: this.#dependencies.hasActiveProviderTurn(target),
      hasPendingProviderContinuation:
        this.#dependencies.hasPendingProviderContinuation(target),
      hasPendingUserDecision:
        this.#dependencies.hasPendingUserDecision?.(target) === true,
      dispatchInFlight: entry.dispatchInFlight,
      hasRecoveryInFlight:
        entry.recoveryInFlight && entry.recoveryOwner !== recoveryOwner,
      hasReservation: entry.reservation !== undefined,
      holdsTurn: evidence?.holdsTurn === true,
      hasMatchingTerminal:
        evidence?.terminal?.turnUserMessageId === turnUserMessageId,
      canonicalTurnOpen,
    });
  }

  private canReleaseIdleUnownedCodexGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    return (
      entry.turnActive &&
      entry.activeTurnUserMessageId === undefined &&
      !entry.dispatchInFlight &&
      !entry.recoveryInFlight &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true &&
      entry.authenticationPause === undefined &&
      entry.reservation === undefined &&
      !this.#dependencies.hasActiveProviderTurn(target) &&
      !this.#dependencies.hasPendingProviderContinuation(target) &&
      this.#dependencies.hasPendingUserDecision?.(target) !== true &&
      !this.#dependencies.getCodexTurnEvidence?.(
        buildChatSessionKey(target.projectId, target.worktreeId, target.chatId),
      ).holdsTurn
    );
  }

  private ownsIdleUnownedCodexGate(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    operationEpoch: number,
    recoveryOwner: symbol,
  ): boolean {
    return (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.recoveryInFlight &&
      entry.recoveryOwner === recoveryOwner &&
      (entry.operationEpoch ?? 0) === operationEpoch &&
      entry.turnActive &&
      entry.activeTurnUserMessageId === undefined &&
      !entry.dispatchInFlight &&
      entry.frozenForDeletion !== true &&
      entry.discardedForDeletion !== true &&
      entry.authenticationPause === undefined &&
      entry.reservation === undefined &&
      !this.#dependencies.hasActiveProviderTurn(target) &&
      !this.#dependencies.hasPendingProviderContinuation(target) &&
      this.#dependencies.hasPendingUserDecision?.(target) !== true &&
      !this.#dependencies.getCodexTurnEvidence?.(
        buildChatSessionKey(target.projectId, target.worktreeId, target.chatId),
      ).holdsTurn
    );
  }

  /**
   * Takes the queue's recovery guard for one operation. Only the returned
   * owner releases it: an operation that let go early (Steer at its claim,
   * Run now before its dispatch) cannot later free a guard a newer operation
   * took meanwhile (CAN-8967).
   */
  private acquireRecoveryGuard(
    entry: ChatQueueEntry,
    operation: string,
  ): symbol {
    const owner = Symbol(operation);
    entry.recoveryOwner = owner;
    entry.recoveryInFlight = true;
    return owner;
  }

  /** Releases the recovery guard only while `owner` still holds it. */
  private releaseRecoveryGuard(entry: ChatQueueEntry, owner: symbol): void {
    if (entry.recoveryOwner !== owner) return;
    delete entry.recoveryOwner;
    entry.recoveryInFlight = false;
  }

  private releaseRecoveryReservation(
    entry: ChatQueueEntry,
    recoveryOwner: symbol,
  ): void {
    if (entry.recoveryOwner !== recoveryOwner) return;
    delete entry.recoveryOwner;
    entry.recoveryInFlight = false;
    this.finishRecoveryWait(entry);
    this.schedulePendingGeneratedSteering(entry);
  }

  private beginRecoveryWait(
    entry: ChatQueueEntry,
    operation: string,
    owner?: symbol,
    options?: { claim?: boolean; gateAgeMs?: () => number },
  ): ChatWaitOperation {
    const wait =
      this.#dependencies.startChatWaitOperation?.({
        name: operation,
        scope: entry.target,
        queueDepth: entry.queue.length,
        operationEpoch: entry.operationEpoch ?? 0,
        gateOwnerInputId: entry.activeTurnUserMessageId,
        ...(options?.gateAgeMs ? { gateAgeMs: options.gateAgeMs } : {}),
        ownerTokenId: owner
          ? `${owner.description ?? 'recovery'}-${randomUUID()}`
          : randomUUID(),
        bounded: true,
        record: (record): void => {
          this.#dependencies.recordSessionDiagnostic?.(record);
        },
      }) ?? noOpWaitOperation();
    if (options?.claim !== false) {
      entry.recoveryWait = wait;
      wait.claim();
    }
    return wait;
  }

  private finishRecoveryWait(
    entry: ChatQueueEntry,
    wait: ChatWaitOperation | undefined = entry.recoveryWait,
  ): void {
    wait?.finish('released');
    if (entry.recoveryWait === wait) delete entry.recoveryWait;
    this.retryHeldSteerRestoresWhenFree(entry);
  }

  /**
   * Once nothing holds the queue, retries the refused steers' restores that
   * found it held (CAN-8517). Deferred, so the operation ending finishes first.
   */
  private retryHeldSteerRestoresWhenFree(entry: ChatQueueEntry): void {
    if (!entry.heldSteerRestores) return;
    this.#dependencies.schedule(() => {
      if (!entry.heldSteerRestores) return;
      if (
        entry.recoveryInFlight ||
        entry.dispatchInFlight ||
        entry.recoveryWait ||
        entry.frozenForDeletion ||
        entry.discardedForDeletion
      )
        return;
      delete entry.heldSteerRestores;
      void this.#dependencies
        .retryHeldSteerRestores?.(entry.target)
        .catch((error: unknown) =>
          this.#warn('Failed to retry held steer restores', error),
        );
    }, 0);
  }

  /**
   * A refused steer's restore found the queue held (CAN-8517). `deferred`: a
   * deletion fence refused it, so the rollback or the next queue event retries.
   */
  noteHeldSteerRestore(target: ChatQueueTarget, deferred = false): void {
    const entry = this.getOrCreateEntry(target);
    entry.heldSteerRestores = true;
    if (!deferred) this.retryHeldSteerRestoresWhenFree(entry);
  }

  /**
   * Whether a row's edit hold counts: a local hold always, a remote one only
   * while its session is live, so a hold a session left can't hold a row
   * after it ends, whatever path put the row back (CAN-8548).
   */
  private isEffectivelyLocked(row: HostQueuedMessage | undefined): boolean {
    if (row?.editLocked !== true) return false;
    const owner = row.editLockOwner;
    return owner === undefined || this.liveHoldOwners.has(owner);
  }

  /** The row as the gates and views see it, a dead remote hold left out. */
  private withoutDeadHold(row: HostQueuedMessage): HostQueuedMessage {
    if (row.editLocked !== true || this.isEffectivelyLocked(row)) return row;
    const { editLocked: _dead, ...live } = row;
    void _dead;
    return live;
  }

  /** A row put back keeps a remote hold only while its session is live. */
  private dropClosedHold(row: HostQueuedMessage): boolean {
    const owner = row.editLockOwner;
    if (owner === undefined || this.liveHoldOwners.has(owner)) return false;
    delete row.editLocked;
    delete row.editLockOwner;
    return true;
  }

  private async enqueueOnIdleUnownedCodexGate(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    entry: ChatQueueEntry,
    operationEpoch: number,
    recoveryOwner: symbol,
    options: ChatQueueSubmitOptions,
    /** A start-now-only send writes no row (CAN-8505). */
    startNowOnly: boolean,
  ): Promise<void> {
    entry.recoveryInFlight = true;
    entry.recoveryOwner = recoveryOwner;
    const wait = this.beginRecoveryWait(
      entry,
      'chat_queue.recover_idle_unowned_codex_gate',
      recoveryOwner,
    );
    let canReleaseGate = false;
    try {
      if (!startNowOnly) {
        wait.phase('queue_persistence');
        await this.enqueueDurably(request, entry, {
          id: this.#dependencies.createId(),
          request,
          origin,
          enqueuedAtMs: this.#dependencies.now(),
          ...options,
        });
      }
      if (
        !this.ownsIdleUnownedCodexGate(
          request,
          entry,
          operationEpoch,
          recoveryOwner,
        )
      ) {
        return;
      }
      try {
        wait.phase('provider_events');
        await this.#dependencies.drainProviderEvents?.(request);
      } catch (error) {
        if (
          this.ownsIdleUnownedCodexGate(
            request,
            entry,
            operationEpoch,
            recoveryOwner,
          )
        ) {
          this.#warn(
            '[chat-queue] Could not settle provider events before releasing an idle Codex gate:',
            error,
          );
        }
        return;
      }
      canReleaseGate = this.ownsIdleUnownedCodexGate(
        request,
        entry,
        operationEpoch,
        recoveryOwner,
      );
    } finally {
      this.releaseRecoveryReservation(entry, recoveryOwner);
      if (
        this.entries.get(chatQueueKey(request)) === entry &&
        entry.frozenForDeletion !== true &&
        entry.discardedForDeletion !== true &&
        entry.authenticationPause === undefined &&
        !entry.dispatchInFlight &&
        this.getTurnPhase(request, entry) !== 'foreground' &&
        entry.queue.length > 0
      ) {
        // Terminal ingress can release this formerly idless gate while the
        // recovery reservation is held. A drain timer that ran in that window
        // stood down, so restart FIFO once this owner has fully unwound.
        this.scheduleDrain(request, entry, 0);
      }
    }
    if (!canReleaseGate || this.entries.get(chatQueueKey(request)) !== entry)
      return;
    this.releaseUnownedTurnGate(request, entry);
    if (this.getTurnPhase(request, entry) !== 'foreground')
      await this.drain(request, entry);
  }

  private async recoverIdleCodexTurnGate(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    entry: ChatQueueEntry,
    turnUserMessageId: string,
    operationEpoch: number,
    recoveryOwner: symbol,
    options: ChatQueueSubmitOptions,
    /** A start-now-only send writes no row (CAN-8505). */
    startNowOnly: boolean,
  ): Promise<void> {
    if (
      !this.canRecoverCodexGate(
        request,
        entry,
        turnUserMessageId,
        operationEpoch,
        recoveryOwner,
        true,
      )
    ) {
      return;
    }
    entry.recoveryInFlight = true;
    entry.recoveryOwner = recoveryOwner;
    const wait = this.beginRecoveryWait(
      entry,
      'chat_queue.recover_idle_codex_turn_gate',
      recoveryOwner,
    );
    try {
      if (!startNowOnly) {
        try {
          wait.phase('queue_persistence');
          await this.enqueueDurably(request, entry, {
            id: this.#dependencies.createId(),
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          });
        } catch (error) {
          const stillOwnsRecovery = this.canRecoverCodexGate(
            request,
            entry,
            turnUserMessageId,
            operationEpoch,
            recoveryOwner,
            true,
          );
          this.releaseRecoveryReservation(entry, recoveryOwner);
          if (
            !stillOwnsRecovery &&
            this.entries.get(chatQueueKey(request)) === entry &&
            entry.frozenForDeletion !== true &&
            entry.discardedForDeletion !== true &&
            entry.authenticationPause === undefined &&
            this.getTurnPhase(request, entry) !== 'foreground' &&
            entry.queue.length > 0
          ) {
            // A matching provider terminal can release the gate while durable
            // enqueue is pending. Its scheduled drain may have observed this
            // reservation and exited, so re-arm FIFO after our failed enqueue.
            this.scheduleDrain(request, entry, 0);
          }
          throw error;
        }
      }
      if (
        !this.canRecoverCodexGate(
          request,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          true,
        )
      ) {
        return;
      }

      try {
        wait.phase('provider_events');
        await this.#dependencies.drainProviderEvents?.(request);
      } catch (error) {
        if (
          this.canRecoverCodexGate(
            request,
            entry,
            turnUserMessageId,
            operationEpoch,
            recoveryOwner,
            true,
          )
        ) {
          this.#warn(
            '[chat-queue] Could not settle provider events before Codex recovery:',
            error,
          );
        }
        return;
      }
      if (
        !this.canRecoverCodexGate(
          request,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          true,
        )
      ) {
        return;
      }

      let canonicalTurnOpen = true;
      if (this.#dependencies.isCanonicalTurnOpen) {
        try {
          wait.phase('canonical_turn');
          canonicalTurnOpen = await this.#dependencies.isCanonicalTurnOpen(
            request,
            turnUserMessageId,
          );
        } catch (error) {
          if (
            !this.canRecoverCodexGate(
              request,
              entry,
              turnUserMessageId,
              operationEpoch,
              recoveryOwner,
              true,
            )
          ) {
            return;
          }
          this.#warn(
            '[chat-queue] Could not check canonical Codex turn state before recovery:',
            error,
          );
          return;
        }
      }
      if (
        !this.canRecoverCodexGate(
          request,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          canonicalTurnOpen,
        )
      ) {
        return;
      }

      try {
        wait.phase('settle_cancelled_turn');
        await this.#dependencies.settleCancelledTurn(
          request,
          turnUserMessageId,
        );
      } catch (error) {
        if (
          !this.canRecoverCodexGate(
            request,
            entry,
            turnUserMessageId,
            operationEpoch,
            recoveryOwner,
            canonicalTurnOpen,
          )
        ) {
          return;
        }
        // A synthetic terminal that failed to commit cannot release the queue
        // gate. A later real provider terminal remains responsible for FIFO.
        this.#warn(
          '[chat-queue] Failed to settle interrupted Codex turn before recovery dispatch:',
          error,
        );
        return;
      }
      if (
        !this.canRecoverCodexGate(
          request,
          entry,
          turnUserMessageId,
          operationEpoch,
          recoveryOwner,
          canonicalTurnOpen,
        )
      ) {
        return;
      }
      this.retireTurnGate(entry);
    } finally {
      this.releaseRecoveryReservation(entry, recoveryOwner);
    }
  }

  private acceptanceMutation(
    request: ChatSendMessageRequest,
    disposition: 'started' | 'queued',
    queuedMessageId?: string,
  ):
    | Extract<ChatQueuePersistenceMutation, { type: 'agent-send-accepted' }>
    | undefined {
    if (
      disposition === 'started' &&
      request.agentSent &&
      this.#dependencies.isTerminalBackedChatMode?.(request) === true
    )
      return undefined;
    const acceptance: AgentSendAcceptanceFacts = {
      acceptedInputId: request.userMessageId,
      disposition,
      acceptedAt: new Date(this.#dependencies.now()).toISOString(),
      ...(queuedMessageId ? { queuedMessageId } : {}),
    };
    const commandResult = this.#dependencies.agentSendAcceptanceReceipt?.(
      request,
      acceptance,
    );
    return commandResult
      ? { type: 'agent-send-accepted', request, acceptance, commandResult }
      : undefined;
  }

  private async enqueueDurably(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    prepend = false,
  ): Promise<void> {
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    ) {
      await pending;
      if (this.entries.get(chatQueueKey(target)) !== entry)
        throw new Error('Chat is closing');
    }
    const previous = entry.queue[entry.queue.length - 1];
    const combinedParts =
      !prepend && previous
        ? mergeableWatcherParts(
            previous,
            message,
            entry.steeringRowId,
            this.holdsHostDelivery,
          )
        : undefined;
    if (previous && combinedParts) {
      const previousRequest = previous.request;
      const previousParts = previous.watcherParts;
      previous.watcherParts = combinedParts;
      previous.request = combinedWatcherRequest(
        previous.request,
        combinedParts,
      );
      try {
        const persistence = this.broadcast(target, entry);
        if (persistence) await persistence;
      } catch (error) {
        previous.request = previousRequest;
        if (previousParts) previous.watcherParts = previousParts;
        else delete previous.watcherParts;
        this.broadcastBestEffort(target, entry);
        throw error;
      }
      this.markSteeringEligibility(entry);
      return;
    }
    // A remote send's row is saved only while its pairing holds, and joins
    // the live queue only once that save commits (CAN-7877). A local source
    // hold guard (`beforeCommit`) shares the same pre-publish gate without
    // setting remote-pairing flags on the row.
    const canCommit = message.canCommit;
    const beforeCommit = message.beforeCommit;
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    const guarded = canCommit !== undefined || beforeCommit !== undefined;
    const insert = (): void =>
      this.insertQueuedMessage(entry, message, undefined, prepend);
    if (!guarded) insert();
    // A snapshot loaded before dequeue/cancel can finish hydrating afterward.
    // Remember locally accepted IDs as well as recovered IDs so that stale
    // snapshot cannot reintroduce a row this live queue already consumed.
    entry.persistedInputIds.add(message.id);
    const acceptance = this.acceptanceMutation(
      message.request,
      'queued',
      message.id,
    );
    // A guarded row goes live only once its save commits. Hydration leaves
    // its durable copy to that commit meanwhile, even after a finished read
    // prunes the id (CAN-8526).
    if (guarded) {
      (entry.reservedRowIds ??= new Set()).add(message.id);
      (entry.arrivingRowIds ??= new Set()).add(message.id);
    }
    try {
      const persistence = guarded
        ? this.commitGuarded(
            target,
            entry,
            this.proposedQueue(entry, insert),
            acceptance,
            canCommit,
            insert,
            beforeCommit,
          )
        : this.broadcast(target, entry, acceptance);
      if (persistence) await persistence;
      if (acceptance)
        this.#dependencies.reportAgentSendAccepted?.(
          message.request,
          acceptance.acceptance,
        );
    } catch (error) {
      entry.persistedInputIds.delete(message.id);
      if (!guarded) {
        const index = entry.queue.findIndex(
          (candidate) => candidate.id === message.id,
        );
        if (index >= 0) entry.queue.splice(index, 1);
        this.broadcastBestEffort(target, entry);
      }
      throw error;
    } finally {
      if (guarded) {
        entry.reservedRowIds?.delete(message.id);
        entry.arrivingRowIds?.delete(message.id);
      }
    }
    if (message.ordinaryOnly !== true && steersAsGenerated(message.request))
      this.markSteeringEligibility(entry);
    this.refreshRestartHold(target);
  }

  private insertQueuedMessage(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    index?: number,
    prepend = false,
  ): void {
    // A start-now-only send never waits in the queue (CAN-8505).
    if (this.startNowOnlySubmissions.has(message.request))
      throw new ChatTurnBusyError();
    entry.claimedQueueRowIds?.delete(message.id);
    if (index !== undefined) {
      entry.queue.splice(Math.min(index, entry.queue.length), 0, message);
    } else if (prepend) {
      // The stable sort below keeps a prepended internal row behind every
      // visible row and ahead of the internal rows that arrived after it.
      entry.queue.unshift(message);
    } else {
      entry.queue.push(message);
    }
    prioritizeQueue(entry);
  }

  /**
   * The chat's pending pairing-checked save (CAN-7877). Queue actions, local
   * ones included, read and change the queue only once none is pending, so
   * they start from the queue that save leaves and keep their order behind
   * it. Callers re-read this in the same tick as their change and wait again
   * while one is pending: when several actions wait on one save, the first
   * to resume may start the next checked save, and the others must wait for
   * that one too. Nothing waits when no remote action is in flight.
   */
  private pendingGuardedSave(
    target: ChatQueueTarget,
  ): Promise<void> | undefined {
    return this.entries.get(chatQueueKey(target))?.guardedSave;
  }

  /**
   * Save the chat's queue through its single FIFO writer, then publish it
   * (CAN-7877). Saves commit in the order their snapshots are taken, so an
   * older queue never overwrites a newer one. While a pairing-checked save is
   * pending, a save asked for takes its snapshot once that one settles, so it
   * includes the change if it committed. Saves keep their batching and count.
   */
  private broadcast(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation?: ChatQueuePersistenceMutation,
    beforePublish?: () => void,
  ): void | Promise<void> {
    return entry.guardedSave
      ? this.saveAfterGuardedSaves(target, entry, mutation, beforePublish)
      : this.saveSnapshot(target, entry, mutation, beforePublish);
  }

  private async saveAfterGuardedSaves(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation: ChatQueuePersistenceMutation | undefined,
    beforePublish?: () => void,
  ): Promise<void> {
    entry.pendingQueuePersistenceCount =
      (entry.pendingQueuePersistenceCount ?? 0) + 1;
    try {
      while (entry.guardedSave) await entry.guardedSave;
      await this.saveSnapshot(target, entry, mutation, beforePublish);
    } finally {
      this.finishQueuePersistence(entry);
    }
  }

  /**
   * Save a remote action's change through the queue writer (CAN-7877). The
   * save is taken from `proposed`, a copy of the queue with the change made,
   * and checks the pairing at the write boundary. `apply` makes the change in
   * memory only once the save commits, before it settles. A refused or failed
   * save leaves memory as it was, so nothing ever reads a change the check
   * refuses. Callers must not change the live queue first.
   */
  private commitGuarded(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    proposed: HostQueuedMessage[],
    mutation: ChatQueuePersistenceMutation | undefined,
    canCommit: ChatPairingCheck | undefined,
    apply: () => void,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): void | Promise<void> {
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    entry.guardedSave = settled;
    void settled.then(() => {
      if (entry.guardedSave === settled) delete entry.guardedSave;
    });
    const committed = (): void => {
      apply();
      this.publishPhaseSnapshot(
        target,
        entry,
        this.getTurnPhase(target, entry),
      );
    };
    // The snapshot is taken synchronously, so no other code sees `proposed`.
    const live = entry.queue;
    entry.queue = proposed;
    const beforePublish =
      canCommit && beforeCommit
        ? (): void => {
            assertChatPairingAuthorized(canCommit);
            beforeCommit();
          }
        : (beforeCommit ?? pairingCheckBeforePublish(canCommit));
    let save: void | Promise<void>;
    try {
      save = this.saveSnapshot(
        target,
        entry,
        mutation,
        beforePublish,
        committed,
      );
    } catch (error) {
      settle();
      throw error;
    } finally {
      entry.queue = live;
    }
    if (!save) {
      committed();
      settle();
      return;
    }
    // Registered before the caller awaits `save`, so the caller's own
    // continuation runs before the actions waiting on this save resume.
    void save.then(settle, settle);
    return save;
  }

  /** The queue as `change` would leave it, built on a copy (CAN-7877). */
  private proposedQueue(
    entry: ChatQueueEntry,
    change: () => void,
  ): HostQueuedMessage[] {
    const live = entry.queue;
    entry.queue = [...live];
    try {
      change();
      return entry.queue;
    } finally {
      entry.queue = live;
    }
  }

  private saveSnapshot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation: ChatQueuePersistenceMutation | undefined,
    beforePublish?: () => void,
    /**
     * Makes this a pairing-checked save of a proposed queue: it runs once the
     * save commits, and publishes in place of the save's own publication.
     */
    onCommitted?: () => void,
  ): void | Promise<void> {
    let holdsPosition: () => void = () => undefined;
    const position = new Promise<void>((resolve) => {
      holdsPosition = resolve;
    });
    const write: ChatQueuePersistenceWrite = {
      after: entry.commitTail ?? SETTLED,
      onQueued: holdsPosition,
      ...(beforePublish ? { beforePublish } : {}),
    };
    if (onCommitted) {
      // A proposed queue leaves the published revision and its pending saves
      // alone, so a refusal publishes nothing and drops no other save's
      // publication (CAN-7877).
      entry.commitTail = position;
      let proposed: void | Promise<void>;
      try {
        proposed = this.persistSnapshot(target, entry, mutation, write);
      } catch (error) {
        holdsPosition();
        throw error;
      }
      if (!proposed || typeof proposed.then !== 'function') {
        holdsPosition();
        return;
      }
      entry.pendingQueuePersistenceCount =
        (entry.pendingQueuePersistenceCount ?? 0) + 1;
      return proposed.then(
        () => {
          holdsPosition();
          onCommitted();
          this.pruneInputIdsAfterPersistence(target, entry);
          this.finishQueuePersistence(entry);
        },
        (error: unknown) => {
          holdsPosition();
          this.finishQueuePersistence(entry);
          throw error;
        },
      );
    }
    const turnPhase = this.getTurnPhase(target, entry);
    const event = this.queueSnapshot(target, entry, turnPhase);
    const queueSignature = JSON.stringify({
      queue: event.queue,
      waitingDelegationIds: event.waitingDelegationIds,
    });
    let revision = entry.broadcastRevision ?? 0;
    if (entry.broadcastQueueSignature !== queueSignature) {
      revision += 1;
      entry.broadcastRevision = revision;
      entry.broadcastQueueSignature = queueSignature;
    }
    entry.commitTail = position;
    let persistence: void | Promise<void>;
    try {
      persistence = this.persistSnapshot(target, entry, mutation, write);
    } catch (error) {
      holdsPosition();
      throw error;
    }
    if (!persistence || typeof persistence.then !== 'function') {
      holdsPosition();
      entry.pendingBroadcastRevision = revision;
      entry.pendingBroadcastCount = 0;
      entry.pendingBroadcastSucceeded = false;
      entry.broadcastPersistencePending = false;
      entry.pendingPhaseBroadcast = false;
      this.#dependencies.broadcast(event);
      this.recordPublishedTurnPhase(entry, turnPhase);
      this.pruneInputIdsAfterPersistence(target, entry);
      return;
    }
    if (entry.pendingBroadcastRevision !== revision) {
      entry.pendingBroadcastRevision = revision;
      entry.pendingBroadcastCount = 0;
      entry.pendingBroadcastSucceeded = false;
    }
    entry.pendingBroadcastCount = (entry.pendingBroadcastCount ?? 0) + 1;
    entry.broadcastPersistencePending =
      entry.pendingBroadcastSucceeded !== true;
    entry.pendingQueuePersistenceCount =
      (entry.pendingQueuePersistenceCount ?? 0) + 1;
    return persistence.then(
      () => {
        holdsPosition();
        this.pruneInputIdsAfterPersistence(target, entry);
        this.finishBroadcastPersistence(target, entry, revision, true);
        this.finishQueuePersistence(entry);
      },
      (error: unknown) => {
        holdsPosition();
        this.finishBroadcastPersistence(target, entry, revision, false);
        this.finishQueuePersistence(entry);
        throw error;
      },
    );
  }

  /** The durable queue snapshot: ids, rows, a steer's unclaimed row and the in-flight row. */
  private persistSnapshot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation: ChatQueuePersistenceMutation | undefined,
    write: ChatQueuePersistenceWrite,
  ): void | Promise<void> {
    const queue = durableQueue(entry);
    return this.#dependencies.persistRuntime(
      target,
      queue.map((message) => message.id),
      entry.turnActive,
      mutation,
      queue.map(
        ({
          id,
          request,
          origin,
          enqueuedAtMs,
          requiredAccountProxyConnectionId,
          revision: rowRevision,
        }) => ({
          id,
          request,
          origin,
          enqueuedAtMs,
          ...(requiredAccountProxyConnectionId !== undefined
            ? { requiredAccountProxyConnectionId }
            : {}),
          ...(rowRevision !== undefined && rowRevision > 1
            ? { revision: rowRevision }
            : {}),
          ...(entry.authenticationPause
            ? { authenticationAttemptId: entry.authenticationPause }
            : {}),
        }),
      ),
      entry.activeTurnUserMessageId,
      entry.dispatching
        ? {
            id: entry.dispatching.id,
            request: entry.dispatching.request,
            origin: entry.dispatching.origin,
            enqueuedAtMs: entry.dispatching.enqueuedAtMs,
            ...(entry.dispatching.requiredAccountProxyConnectionId !== undefined
              ? {
                  requiredAccountProxyConnectionId:
                    entry.dispatching.requiredAccountProxyConnectionId,
                }
              : {}),
            ...(entry.dispatching.revision !== undefined &&
            entry.dispatching.revision > 1
              ? { revision: entry.dispatching.revision }
              : {}),
            ...(entry.authenticationPause
              ? { authenticationAttemptId: entry.authenticationPause }
              : {}),
          }
        : undefined,
      write,
    );
  }

  private broadcastBestEffort(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    persist = true,
    /** Called once the write settles, whether it commits or fails. */
    settled?: () => void,
  ): void {
    let pending: Promise<void> | undefined;
    try {
      if (!persist) {
        if (entry.broadcastPersistencePending === true) {
          entry.pendingPhaseBroadcast = true;
          return;
        }
        this.publishPhaseSnapshot(
          target,
          entry,
          this.getTurnPhase(target, entry),
        );
        return;
      }
      const persistence = this.broadcast(target, entry);
      if (persistence) {
        pending = persistence.catch((error: unknown) => {
          this.#warn(
            '[chat-queue] Refusing to broadcast queue state before canonical persistence:',
            error,
          );
        });
      }
    } catch (error) {
      this.#warn(
        '[chat-queue] Refusing to broadcast queue state before canonical persistence:',
        error,
      );
    }
    if (pending) void pending.then(settled);
    else settled?.();
  }
}
