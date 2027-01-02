import {
  classifyTurnSource,
  isDirectChatTurn,
} from '@canopy/agent-transcript/chat-state/input-request-kind';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { DELEGATION_NOTICE_KIND } from '@canopy/protocol/delegation';
import { isBotTriggerWatcherKind } from '@canopy/protocol/bots/bot-triggers';
import {
  isSteerTurnId,
  queuedMessageStallAllowsStartNow,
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
import type { ChatStateV2Repository } from '../state/services/chat-state-v2-repository';
import type { ChatTurnLaunchAttemptOwner } from '../storage/chat-turn-launch-attempts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as turnSessionReuse from '../host/turn-edges/turn-session-reuse';
import type { TurnSessionReuseDecision } from '../host/turn-edges/turn-session-reuse';
import type {
  ChatTurnPhase,
  QueuedMessageQueueStall,
  QueuedMessageRetryBlockedReason,
  QueuedMessageStallReason,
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
  confirmChatPairing,
  type ChatDispatchAuthorizationPort,
  type ChatDispatchOutcome,
  type ChatPairingCheck,
  type ChatSendBeforeCommitCheck,
} from './chat-dispatch-authorization';

export function isPersonalQueueInput(request: ChatSendMessageRequest): boolean {
  return isDirectChatTurn(request) && classifyTurnSource(request) === 'person';
}

export function isSentByPerson(request: ChatSendMessageRequest): boolean {
  return classifyTurnSource(request) === 'person';
}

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

function completedCodexGateTurn(
  evidence: CodexTurnEvidence | undefined,
  entry: { readonly activeTurnUserMessageId?: string },
): CodexTurnTerminalEvidence | undefined {
  const terminal = evidence?.terminal;
  return evidence?.holdsTurn !== true &&
    terminal?.outcome === 'completed' &&
    terminal.turnUserMessageId !== undefined &&
    terminal.turnUserMessageId === entry.activeTurnUserMessageId
    ? terminal
    : undefined;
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
  steerRetry?: {
    attemptId: string;
    queuedMessageId: string;
    revision: number;
    precedingQueueIds?: readonly string[];
  };
  canCommit?: ChatPairingCheck;
  held?: true;
  intent?: string;
  steerRefusal?: QueuedMessageSteerRefusal;
  rowRevision?: number;
}

export type RemotePairingDecision =
  | 'paired'
  | 'revoked'
  | 'unavailable'
  | 'unknown_connection';
export type QueueLaunchWait =
  | 'desktop_app'
  | 'pairing_unavailable'
  | 'policy_unavailable'
  | 'approval_unavailable'
  | 'settings_variables'
  | 'gateway_settings'
  | 'model_needed'
  | 'terminal_view'
  | 'terminal_turn'
  | 'plan_mode'
  | 'sign_in_check'
  | 'worktree_setup'
  | 'turn_limit'
  | 'voice_approval';

export type ChatQueueDispatchOptions = Pick<
  PersistedHostQueuedMessage,
  'requiredAccountProxyConnectionId'
> & {
  waitForLaunch?: (reason: QueueLaunchWait, leastMs?: number) => void;
  checkRemotePairing?: () => Promise<boolean>;
  creditRetryAttemptId?: string;
  acceptanceReceipt?: ChatQueueCommandResult;
  reportHandoff?: (handedOff: boolean) => void;
  mayClaim?: SenderClaimCheck;
  runNow?: true;
  isStopped?: () => boolean;
  callerRequest?: ChatSendMessageRequest;
  beforeCommit?: ChatSendBeforeCommitCheck;
};

export type ChatQueueSubmitOptions = Omit<
  ChatQueueDispatchOptions,
  'checkRemotePairing'
> & {
  canCommit?: ChatPairingCheck;
  startNowOnly?: true;
};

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

export interface ChatQueuePersistenceWrite {
  readonly editLease?: true;
  readonly onStoppedRestore?: () => void;
  readonly after: Promise<void>;
  readonly onQueued: () => void;
  readonly beforePublish?: () => void;
  readonly preparePublish?: () => Promise<void>;
  readonly movedMessages?: readonly MovedQueueMessage[];
}

export interface MovedQueueMessage {
  readonly userMessageId: string;
  readonly fromRowId: string;
  readonly toRowId: string;
}

export type SenderClaimCheck = (
  current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
) => Promise<boolean>;

export type SenderSelection =
  | { readonly rowId: string; readonly mayClaim?: SenderClaimCheck }
  | { readonly retry: boolean; readonly heldByChat?: true };

type DispatchRestore = {
  type: 'dispatch-restore';
  mutation:
    | Extract<ChatQueuePersistenceMutation, { type: 'return-prompt' }>
    | undefined;
  stopped: () => void;
};
type QueueSave = ChatQueuePersistenceMutation | 'edit-lease' | DispatchRestore;
type RestartPlace = {
  readonly signal: AbortSignal;
  begin(): void;
  restoring(): void;
};
type SenderRetry = (drain: (place: RestartPlace) => Promise<void>) => void;

const SETTLED: Promise<void> = Promise.resolve();

function pairingCheckBeforePublish(
  canCommit: ChatPairingCheck | undefined,
): (() => void) | undefined {
  return canCommit
    ? (): void => assertChatPairingAuthorized(canCommit)
    : undefined;
}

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
const MEMORY_RELEASE_STAGGER_MS = 2_000;
const QUEUE_RESTORE_WAIT_RETRY_MS = 50;
const QUEUE_STALL_CHECK_MS = 5_000;
const QUEUE_STALL_NOTICE_MS = 30_000;
const QUEUE_RESTORE_WAIT_MAX_MS = 30_000;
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

class StoppedBeforeDispatch extends Error {}

interface QueuePreparation {
  readonly cancelled: boolean;
  handedOff?: boolean;
  waitForWithdrawal?: () => Promise<void>;
  finish(): void;
}

const STOP_WRITE_TIMEOUT_MS = 15_000;
const EDIT_LAUNCH_WAIT_MS = 10_000;
function stopWriteFailure(): Error {
  return new Error(
    "Couldn't save the cancellation. Try stopping the message again.",
  );
}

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
export type ChatQueueSteerResult = ChatQueueMutationResult | 'requeued';
export {
  QUEUE_ENTRY_REVISION_CONFLICT_REASON,
  STEER_REQUEUED_REASON,
} from '../host/queue/receipt-reasons';
export interface ChatQueueEntryGuard {
  readonly beforeEdit?: ChatSendBeforeCommitCheck;
  readonly entryRevision?: number;
  readonly beforeSteer?: () => Promise<void>;
  readonly prioritizeOnRestore?: (error: unknown) => boolean;
  readonly legacyCodexEffort?: true;
  readonly admitForce?: (
    request: ChatSendMessageRequest,
  ) => Promise<() => void>;
  readonly beforeInterrupt?: () => void;
  readonly confirmInterrupt?: () => Promise<void>;
  readonly pressStands?: () => boolean;
}

export interface ChatQueueRevivalLease {
  readonly rootId: string;
  readonly epoch: number;
}

export interface ChatDirectDispatchAdmission {
  readonly authorization: AuthorizedChatDispatch | undefined;
  release(): void;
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
      intent?: string;
      ordinaryOnly?: true;
      allowUncertain?: true;
      continuation?: { attemptId: string; epoch: number };
      restoredAsyncQuestionId?: string;
      rowRevision?: number;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'edit';
      request: ChatSendMessageRequest;
      custody?: {
        entryId: string;
        owner: ChatTurnLaunchAttemptOwner | undefined;
      };
      restoredAsyncQuestionId?: string;
      billing?: ChatQueueEditRequest['billing'];
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'cancel';
      request: ChatSendMessageRequest;
      lastErrorMessage?: string;
      keepPromptAsFailed?: true;
      revokedPhoneRowId?: string;
      agentSendRefusalCode?: AgentSendRefusalCode;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'move';
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'return-prompt';
      request: ChatSendMessageRequest;
      commandResult?: never;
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
      type: 'settle-agent-input';
      request: ChatSendMessageRequest;
      reason: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'end-setup-held';
      requests: readonly ChatSendMessageRequest[];
      outcome: 'cancelled' | 'failed';
    };

interface RunNowGrant {
  readonly controllerCheck: ChatPairingCheck;
  readonly prePress: 'parked' | 'queued';
}

interface HostQueuedMessage extends PersistedHostQueuedMessage {
  stopped?: true;
  ordinaryOnly?: boolean;
  typedSteerBlockedReason?: ChatSteerBlockedReason;
  steerRefusal?: QueuedMessageSteerRefusal;
  editLocked?: boolean;
  watcherDeliveryHeld?: ChatWatcherHeldOutcome;
  watcherConsolidationBoundary?: boolean;
  watcherParts?: QueuedWatcherPart[];
  movedFrom?: readonly Omit<MovedQueueMessage, 'toRowId'>[];
  liveSessionSettings?: true;
  creditRefused?: true;
  restartHeldChanges?: readonly SettingsHeldChange[];
  canCommit?: ChatPairingCheck;
  beforeCommit?: ChatSendBeforeCommitCheck;
  runNowGrant?: RunNowGrant;
  heldRemote?: true;
  launchWait?: { reason: QueueLaunchWait };
  payerRefused?: true;
  launchRetryMs?: number;
  checkRemotePairing?: () => Promise<RemotePairingDecision>;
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

interface RowLaunch {
  readonly row: HostQueuedMessage;
  readonly ended: Promise<void>;
  readonly end: () => void;
}

interface ChatQueueEntry {
  reservedRowIds?: Set<string>;
  arrivingRowIds?: Set<string>;
  steerPreclaimRow?: { message: HostQueuedMessage; index: number };
  readonly target: ChatQueueTarget;
  operationEpoch?: number;
  dispatchOwners?: Array<{
    readonly token: symbol;
    readonly operationEpoch: number;
    readonly userMessageId?: string;
    readonly handedOff?: true;
    readonly direct?: true;
    readonly priorCodexEndMs?: number;
  }>;
  directDispatchHold?: { readonly token: symbol; readonly holderId: string };
  gateFromCanonical?: boolean;
  stopReleases?: number;
  withdrawalWaiters?: Set<(error?: Error) => void>;
  queue: HostQueuedMessage[];
  dispatching?: HostQueuedMessage;
  wokenWhileDispatching?: Set<QueueLaunchWait>;
  rowLaunches?: Map<string, RowLaunch>;
  rowsLeaving?: Set<HostQueuedMessage>;
  persistedInputIds: Set<string>;
  turnActive: boolean;
  dispatchInFlight: boolean;
  drainInFlight?: boolean;
  drainRequested?: true;
  recoveryInFlight: boolean;
  recoveryWaiters?: Set<() => void>;
  recoveryWait?: ChatWaitOperation;
  reorderInFlight?: boolean;
  cancelsInFlight?: number;
  broadcastRevision?: number;
  broadcastQueueSignature?: string;
  reservation?: ChatTurnReservation;
  recoveryOwner?: symbol;
  forceSettlement?: { rootId: string; completed: boolean };
  lastPublishedTurnPhase?: ChatTurnPhase;
  broadcastPersistencePending?: boolean;
  pendingPhaseBroadcast?: boolean;
  pendingBroadcastRevision?: number;
  pendingBroadcastCount?: number;
  pendingBroadcastSucceeded?: boolean;
  pendingQueuePersistenceCount?: number;
  commitTail?: Promise<void>;
  guardedSave?: Promise<void>;
  steeringEligibilityRevision?: number;
  steeringPending?: boolean;
  steeringTimer?: ReturnType<typeof setTimeout>;
  steeringInFlight?: boolean;
  steeringRowId?: string;
  claimedQueueRowIds?: Set<string>;
  hostDeliveryLocks?: Map<string, Set<Promise<void>>>;
  retiredHostDeliveries?: Set<string>;
  steeringRefusalRevisions?: Map<string, number>;
  frozenForDeletion?: boolean;
  pausedStopSettlements?: Array<{
    request: ChatSendMessageRequest;
    turnSettled: boolean;
  }>;
  pausedStopSaves?: Array<{
    target: ChatSendMessageRequest;
    mutation?: ChatQueuePersistenceMutation;
  }>;
  heldSteerRestores?: true;
  authenticationPause?: string;
  releasingAuthenticationPause?: { readonly attemptId: string };
  endedAuthenticationPauses?: Set<string>;
  worktreeSetupHold?: {
    turnUserMessageId?: string;
    firstUserMessageId?: string;
  };
  discardedForDeletion?: boolean;
  activeTurnUserMessageId?: string;
  automationInputId?: string;
  revivalLeaseRootId?: string;
  revivalTerminalReleaseRootId?: string;
  activePluginSelections?: ChatTabPluginSelections;
  activeDeferredToolsAllowed?: boolean;
  sessionSteerBlockedReason?: ChatSteerBlockedReason;
  shownSteerBlockedReason?: { readonly reason?: ChatSteerBlockedReason };
  steerBlockedReasonTimer?: ReturnType<typeof setTimeout>;
  activeGlobalPluginDefaultsRevision?: number;
  currentGlobalPluginDefaultsRevision?: number;
  drainTimer?: ReturnType<typeof setTimeout>;
  drainTimerDueAtMs?: number;
  heldRetryTimer?: ReturnType<typeof setTimeout>;
  heldRetryDelayMs?: number;
  externalRetryParked?: string;
  senderHold?: {
    id: string;
    delayMs: number;
    retry?: SenderRetry;
    heldByChat?: true;
  };
  externalRetryParkGeneration?: number;
  creditHold?: { funded: boolean; refresh?: Promise<void> };
  creditRefusals?: number;
  creditHoldFreedAt?: number;
  creditHoldFreedBy?: Set<string>;
  creditHoldFreedInBackground?: true;
  personStops?: number;
  creditRetryCandidate?: HostQueuedMessage;
  backgroundWorkHold?: Set<string>;
  desktopAppWait?: Set<string>;
  restartHeldByBackgroundWork?: true;
  queueGateSource?: QueueGateSource;
  queueGateArmedAtMs?: number;
  gateReconcileTimer?: ReturnType<typeof setTimeout>;
  gateReconcileTimerOwner?: symbol;
  gateReconcileOwner?: symbol;
  diagnosedDrainDeclines?: Set<QueueDrainGuard>;
  stallCheckTimer?: ReturnType<typeof setTimeout>;
  stallCheckTimerOwner?: symbol;
  stalledSinceMs?: number;
  queueStall?: QueuedMessageQueueStall;
  recordedStallReason?: QueuedMessageStallReason;
}

interface RestartHoldRefreshState {
  revision: number;
}

export interface ChatQueueWorktreeDeletion {
  commit(): void;
  rollback(options?: ChatQueueWorktreeDeletionRollbackOptions): void;
}

export interface ChatQueueWorktreeDeletionRollbackOptions {
  sessionsDestroyed?: boolean;
}

export interface ChatQueueMemoryHoldPort {
  isHeld(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface ChatQueueServiceDependencies {
  readonly memoryHold?: ChatQueueMemoryHoldPort;
  readonly ownerAtEdit?: (
    workspaceId: string,
    chat: ChatQueueTarget,
  ) => Promise<ChatTurnLaunchAttemptOwner | undefined>;
  readCreditFunding?(target: ChatQueueTarget): Promise<boolean>;
  readonly pressReleasesCreditHold?: true;
  checkWatcherIngress?(
    request: ChatSendMessageRequest,
  ): ReturnType<WatcherDeliveryIngressCheck>;
  steerGenerated?(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    queuedIds: () => string[],
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    claimed?: () => void,
  ): Promise<GeneratedSteeringResult>;
  typedSteeringEnabled?(): boolean;
  readSteerBlockedReason?(
    target: ChatQueueTarget,
  ): ChatSteerBlockedReason | undefined;
  publishSteerBlockedReason?(target: ChatQueueTarget): Promise<void> | void;
  steerQueuedGenerated?(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    queuedIds: () => string[],
    canSteerNow: () => boolean,
    claimed: () => void,
  ): Promise<GeneratedSteeringResult>;
  retryHeldSteerRestores?(target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }): Promise<void>;
  releaseSteerRestoration?(
    target: { projectId: string; worktreeId: string; chatId: string },
    rowId: string,
  ): Promise<void>;
  dispatch(
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    fromQueue: boolean,
    authorization?: AuthorizedChatDispatch,
    options?: ChatQueueDispatchOptions,
  ): Promise<void | ChatDispatchOutcome>;
  beginTurnPreparation?(
    target: ChatQueueTarget & { readonly userMessageId?: string },
  ): QueuePreparation;
  cancel(
    target: ChatQueueTarget,
    options?: {
      readonly beforeInterrupt?: () => void;
      readonly confirmInterrupt?: () => Promise<void>;
    },
  ): Promise<void>;
  settleCancelledTurn(
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ): void | Promise<void>;
  endUnsentTurn?(
    request: ChatSendMessageRequest,
    startedAt: number,
    reason: string,
  ): Promise<void>;
  hasActiveProviderTurn(target: ChatQueueTarget): boolean;
  holdsHostDelivery?(request: ChatSendMessageRequest): boolean;
  readonly holdQueuedReply?: () => () => void;
  drainHoldMs?(
    target: ChatQueueTarget,
  ): Promise<number | 'stopped' | undefined>;
  readonly offersServed?: boolean;
  isRefusedRow?(rowId: string): boolean;
  onSenderHold?(target: ChatQueueTarget): SenderRetry | undefined;
  onDequeue?(target: ChatQueueTarget): (() => void) | undefined;
  onDrain?(target: ChatQueueTarget): (() => void) | undefined;
  onNoDispatch?(target: ChatQueueTarget): void;
  onRowsChanged?(): void;
  selectAfterSenderHold?(
    target: ChatQueueTarget,
    rows: readonly PersistedHostQueuedMessage[],
  ): Promise<SenderSelection | undefined> | undefined;
  hasLiveProviderSession?(target: ChatQueueTarget): boolean;
  getActiveProviderPluginSelections?(
    target: ChatQueueTarget,
  ): ChatTabPluginSelections | undefined;
  getActiveProviderPluginDefaultsRevision?(
    target: ChatQueueTarget,
  ): number | undefined;
  getActiveProviderDeferredToolsAllowed?(
    target: ChatQueueTarget,
  ): boolean | undefined;
  getCurrentPluginDefaultsRevision?(
    target: ChatQueueTarget,
  ): number | undefined;
  drainProviderEvents?(target: ChatQueueTarget): Promise<void>;
  endDiscardedTurns?(
    target: ChatQueueTarget,
    requests: readonly ChatSendMessageRequest[],
  ): Promise<void>;
  hasPendingProviderContinuation(target: ChatQueueTarget): boolean;
  hasBackgroundWork?(target: ChatQueueTarget): boolean;
  hasNativeBackgroundWork?(target: ChatQueueTarget): boolean;
  decideTurnSessionReuse?(
    request: ChatSendMessageRequest,
    options?: { deferRecreateMarkers?: boolean },
  ): Promise<TurnSessionReuseDecision>;
  holdsForBackgroundWork?(
    target: ChatQueueTarget,
    decision: TurnSessionReuseDecision,
  ): boolean;
  readCommittedPluginSelections?(
    target: ChatQueueTarget,
  ): Promise<CommittedPluginSelections | undefined>;
  readPersistedTabOptions?(
    target: ChatQueueTarget,
  ): Promise<Partial<ChatSendMessageRequest>>;
  hasPendingUserDecision?(target: ChatQueueTarget): boolean;
  pendingUserDecisionKind?(
    target: ChatQueueTarget,
  ): 'question' | 'approval' | undefined;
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
  hasCommittedMessage?(
    target: ChatQueueTarget,
    userMessageId: string,
  ): Promise<boolean>;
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
  ownership?: ChatQueueOwnershipPort;
  authorization?: ChatDispatchAuthorizationPort;
  chatSurfaceUsesGlobalPluginDefaults?(projectId: string): boolean;
  isDelegationDeliveryActive?: (
    target: ChatQueueTarget,
    deliveryId: string,
  ) => boolean;
  checkTypedSteerWorkspace?: (projectId: string) => boolean;
  pluginSelectionsEqual?(
    a: ChatTabPluginSelections | undefined,
    b: ChatTabPluginSelections | undefined,
  ): boolean;
  normalizePluginSelections?(
    selections: ChatTabPluginSelections | undefined,
  ): ChatTabPluginSelections | undefined;
  retiredChatScopeReason?(projectId: string, worktreeId: string): string | null;
  isRetiredChatScopeError?(error: unknown): boolean;
  isTurnAuthPreflightRefusal?(error: unknown): boolean;
  hasBeforeCommitGuard?(request: ChatSendMessageRequest): boolean;
  resolveBeforeCommit?(
    request: ChatSendMessageRequest,
  ): Promise<ChatSendBeforeCommitCheck | undefined>;
  isModelGatewayRefusal?(error: unknown): boolean;
  isPayerRefusal?(error: unknown): boolean;
  modelHarnessAssignmentsRefusalMessage?(error: unknown): string | undefined;
  isAgentSenderContextError?(error: unknown): boolean;
  agentSendAcceptanceReceipt?(
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ): ChatQueueCommandResult | undefined;
  reportAgentSendAccepted?(
    request: ChatSendMessageRequest,
    acceptance: AgentSendAcceptanceFacts,
  ): void;
  revalidateAgentSteeringActor?(
    actor: NonNullable<ChatQueueCommandResult['agentSteeringActor']>,
    targetProjectId: string,
    rowProvenance?: unknown,
  ): Promise<void>;
  isWorkflowAuthorLookupUnavailable?(
    error: AgentSenderContextError,
    request: ChatSendMessageRequest,
  ): boolean;
  isAutomationRunInput?(request: ChatSendMessageRequest): boolean;
  isBackgroundServiceNotRunning?(error: unknown): boolean;
  onExternalRetryParked?(request: ChatSendMessageRequest, rowId: string): void;
  onStoppedRestore?(rowId: string, revision: number): void;
  isLiveRemoteRow?(rowId: string): boolean;
  isTaskChatSettingsUnserved?(error: unknown): boolean;
  isChatSessionLost?(error: unknown): boolean;
  isChatScopeDeletingError?(error: unknown): boolean;
  isTurnHeldForBackgroundWorkError?(error: unknown): boolean;
  revalidateAgentSenderRequest?: (
    request: ChatSendMessageRequest,
  ) => Promise<void>;
  agentSendTargetReadiness?(
    request: ChatSendMessageRequest,
  ): Promise<'ready' | 'pending'>;
  withAgentSenderAuthority?<Result>(
    request: ChatSendMessageRequest,
    handoff: () => Result | Promise<Result>,
    validate?: (request: ChatSendMessageRequest) => Promise<void>,
  ): Promise<Result>;
  recordSessionDiagnostic?(record: Record<string, unknown>): void;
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
  isTerminalBackedChatMode?(request: ChatSendMessageRequest): boolean;
  getCodexTurnEvidence?(sessionKey: string): CodexTurnEvidence;
  observeCodexTurnTerminal?(
    sessionKey: string,
    turnUserMessageId?: string,
  ): void;
  logWarn?(message: string, ...args: unknown[]): void;
  withdrawRetainedTerminalAgentInput?(
    request: ChatSendMessageRequest,
  ): Promise<void>;
  releaseWatcherAuthority?(deliveryId: string): void | Promise<void>;
  editRetainedTerminalAgentInput?(
    request: Omit<
      ChatQueueEditRequest,
      'remoteInput' | 'remoteSenderLabel' | 'billing'
    >,
    guard: ChatQueueEntryGuard | undefined,
    canCommit: ChatPairingCheck | undefined,
    remoteInput: boolean,
  ): Promise<ChatQueueMutationResult>;
  cancelRetainedTerminalAgentInput?(
    target: ChatQueueTarget,
    entryId: string,
    guard: ChatQueueEntryGuard | undefined,
    canCommit: ChatPairingCheck | undefined,
  ): Promise<ChatQueueMutationResult>;
  steerQueued?(
    request: ChatSendMessageRequest,
    getQueuedIds: () => string[],
    receipt: ChatQueueCommandResult,
    claim: () => void,
    origin: ChatQueueOrigin,
    deliveryType: 'restore',
    pairingChecks: {
      actor?: ChatPairingCheck;
      row?: ChatPairingCheck;
      held?: true;
    },
    messageId: string,
    typed?:
      | { steerTurnId: string; stillAdmitted: () => boolean }
      | null
      | false,
  ): Promise<boolean | undefined>;
  recoverHostRuntime?(target: ChatQueueTarget): Promise<void>;
  hasMutation?(target: ChatQueueTarget, mutationId: string): Promise<boolean>;
}

export type ChatQueueOwnershipPort = Pick<
  ChatTurnOwnershipSource,
  | 'getSnapshot'
  | 'hydrate'
  | 'subscribe'
  | 'registerDispatchOwner'
  | 'removeDispatchOwner'
> & { isBound(): boolean };

const OWNERSHIP_HYDRATION_RETRY_MS = 1_000;

function chatQueueKey(target: ChatQueueTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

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

function hasProviderBlocker(
  verdict: ReturnType<typeof evaluateTurnAdmission>,
): boolean {
  return (
    verdict.kind === 'blocked' &&
    verdict.blockers.some(
      (blocker) => blocker.kind !== 'dispatch' && blocker.kind !== 'stop',
    )
  );
}

function captureRestoreIndex(
  entry: ChatQueueEntry,
  index: number,
): () => number {
  const ahead = new Set(entry.queue.slice(0, index).map((row) => row.id));
  return () =>
    entry.queue.reduce(
      (position, row, i) => (ahead.has(row.id) ? i + 1 : position),
      0,
    );
}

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
  entry.queue.sort(
    (left, right) =>
      Number(isInternalChatRequest(left.request)) -
      Number(isInternalChatRequest(right.request)),
  );
}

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

function isHeldRemoteRow(message: HostQueuedMessage): boolean {
  return message.heldRemote === true;
}

export const sameDelivery = (
  saved: ChatSendMessageRequest,
  replay: ChatSendMessageRequest,
): boolean =>
  isDeepStrictEqual(
    JSON.parse(JSON.stringify(saved)),
    JSON.parse(JSON.stringify(replay)),
  );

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
        row.canCommit !== undefined ||
        row.checkRemotePairing !== undefined ||
        row.runNowGrant !== undefined ||
        row.request.remoteInput === true ||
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
    message.launchWait !== undefined ||
    message.checkRemotePairing !== undefined ||
    message.ordinaryOnly === true ||
    isHeldRemoteRow(message) ||
    message.editLocked ||
    message.watcherParts ||
    isGeneratedInputRequest(message.request) ||
    message.requiredAccountProxyConnectionId !== undefined ||
    steerBlockedByCapabilityChange(entry, message, turnPhase, deps) ||
    isSlackAmbientMessageId(message.request.userMessageId) ||
    isSlackAmbientMessageId(entry.activeTurnUserMessageId) ||
    entry.frozenForDeletion
  );
}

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
      (message.request.deferredToolsAllowed === false &&
        entry.activeDeferredToolsAllowed !== false))
  );
}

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

export function queuedMessageWaitingFields(
  view: Pick<
    HostQueuedMessageView,
    'waitingReason' | 'heldRemoteSenderLabel' | 'steerRefusal' | 'queueStall'
  >,
): Pick<
  HostQueuedMessageView,
  'waitingReason' | 'heldRemoteSenderLabel' | 'steerRefusal' | 'queueStall'
> {
  return {
    ...(view.queueStall ? { queueStall: view.queueStall } : {}),
    ...(view.steerRefusal ? { steerRefusal: view.steerRefusal } : {}),
    ...(view.waitingReason !== undefined
      ? { waitingReason: view.waitingReason }
      : {}),
    ...(view.heldRemoteSenderLabel
      ? { heldRemoteSenderLabel: view.heldRemoteSenderLabel }
      : {}),
  };
}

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

interface MemoryHeldRows {
  readonly rowIds: ReadonlySet<string>;
  readonly oldestRowId: string;
}

function queuedMessageView(
  message: HostQueuedMessage,
  entry: ChatQueueEntry,
  turnPhase: ChatTurnPhase,
  deps?: Pick<
    ChatQueueServiceDependencies,
    | 'pluginSelectionsEqual'
    | 'normalizePluginSelections'
    | 'pressReleasesCreditHold'
  >,
  memoryHeld?: MemoryHeldRows,
): HostQueuedMessageView {
  const heldForMemory = memoryHeld?.rowIds.has(message.id) === true;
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
          ...(deps?.pressReleasesCreditHold && !message.launchWait
            ? { heldUntilRetry: true as const }
            : {}),
        }
      : {}),
    ...(message.editLocked === true ? { editLocked: true } : {}),
    ...(entry.worktreeSetupHold !== undefined ||
    (heldForMemory && memoryHeld?.oldestRowId !== message.id)
      ? { forceLocked: true as const }
      : {}),
    ...(heldForMemory ? { waitingReason: 'memory' as const } : {}),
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
    ...(turnPhase !== 'foreground' &&
    (entry.desktopAppWait?.has(message.id) === true ||
      (entry.senderHold?.id === message.id &&
        entry.senderHold.heldByChat !== true))
      ? { waitingReason: 'desktop_app' as const }
      : {}),
    ...(message.payerRefused === true
      ? { waitingReason: 'billing_check' as const }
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
    ...(isHeldRemoteRow(message)
      ? {
          waitingReason: 'remote_held' as const,
          ...(message.request.remoteSenderLabel
            ? { heldRemoteSenderLabel: message.request.remoteSenderLabel }
            : {}),
        }
      : {}),
    ...(message.launchWait && {
      waitingReason: message.launchWait.reason,
      forceLocked: true as const,
    }),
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

function noteMovedMessages(
  row: HostQueuedMessage,
  source: Pick<HostQueuedMessage, 'id' | 'request' | 'movedFrom'>,
): void {
  const noted = [...(row.movedFrom ?? []), ...(source.movedFrom ?? [])];
  const {
    userMessageId: rowMessageId,
    consolidatedWatcherUserMessageIds = [],
  } = row.request;
  row.movedFrom = Array.from(
    new Set([rowMessageId, ...consolidatedWatcherUserMessageIds]),
  ).flatMap((userMessageId) => {
    const rowIds = new Set(
      noted
        .filter((move) => move.userMessageId === userMessageId)
        .map(({ fromRowId }) => fromRowId),
    );
    const { request } = source;
    if (
      request.userMessageId === userMessageId ||
      request.consolidatedWatcherUserMessageIds?.includes(userMessageId)
    )
      rowIds.add(source.id);
    rowIds.delete(row.id);
    return Array.from(rowIds, (fromRowId) => ({ userMessageId, fromRowId }));
  });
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

export function returnedPlace(
  before: readonly string[],
  id: string,
  queued: readonly string[],
): number {
  const place = before.indexOf(id);
  const behind = queued.findIndex((other) => before.indexOf(other) > place);
  if (behind >= 0) return behind;
  return (
    queued.reduce(
      (last, other, index) => (before.includes(other) ? index : last),
      -1,
    ) + 1
  );
}

function returnedToQueue(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'returnedToQueue' in error &&
    error.returnedToQueue === true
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
  private readonly revivalLeaseEntries = new WeakMap<
    ChatQueueRevivalLease,
    ChatQueueEntry
  >();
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
  private readonly holdSaves = new Map<
    symbol,
    { owner: string; closed?: true }
  >();
  private readonly liveHoldOwners = new Set<string>();
  private readonly editLockSaves = new WeakMap<
    HostQueuedMessage,
    Promise<void>
  >();
  private readonly callerRequests = new WeakMap<
    ChatSendMessageRequest,
    ChatSendMessageRequest
  >();
  private readonly activeInputHydrations = new Map<string, number>();
  private readonly generatedSubmissions = new Map<string, Promise<void>>();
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
  private memoryReleaseAwaitingStartup = false;

  readonly #dependencies: ChatQueueServiceDependencies;

  readonly #memoryHoldUnsubscribe: (() => void) | undefined;

  public constructor(dependencies: ChatQueueServiceDependencies) {
    this.#dependencies = dependencies;
    this.#memoryHoldUnsubscribe = dependencies.memoryHold?.subscribe(() =>
      this.onMemoryHoldChanged(),
    );
  }

  public dispose(): void {
    this.#memoryHoldUnsubscribe?.();
  }

  public queueCounts(): { chats: number; queuedMessages: number } {
    let queuedMessages = 0;
    for (const entry of this.entries.values())
      queuedMessages += entry.queue.length;
    return { chats: this.entries.size, queuedMessages };
  }

  #warn(message: string, ...args: unknown[]): void {
    this.#dependencies.logWarn?.(message, ...args);
  }

  private readonly holdsHostDelivery = (
    request: ChatSendMessageRequest,
  ): boolean => this.#dependencies.holdsHostDelivery?.(request) === true;

  public notifySteeringEligibility(sessionKey: string): void {
    const entry = this.entries.get(sessionKey);
    if (!entry) return;
    this.markSteeringEligibility(entry);
    this.scheduleSteerBlockedReasonRefresh(entry);
  }

  private scheduleSteerBlockedReasonRefresh(entry: ChatQueueEntry): void {
    if (entry.steerBlockedReasonTimer) return;
    entry.steerBlockedReasonTimer = this.#dependencies.schedule(() => {
      delete entry.steerBlockedReasonTimer;
      if (this.entries.get(chatQueueKey(entry.target)) !== entry) return;
      if (
        this.refreshSessionSteerBlockedReason(entry) &&
        entry.queue.length > 0
      )
        this.broadcastBestEffort(entry.target, entry, false);
      this.publishSessionSteerBlockedReason(entry);
    }, 0);
  }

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

  private dispatchable(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
  ): boolean {
    return (
      !message.watcherDeliveryHeld &&
      !isHeldRemoteRow(message) &&
      !this.holdsHostDelivery(message.request) &&
      !entry.backgroundWorkHold?.has(message.id) &&
      message.launchWait?.reason !== 'voice_approval' &&
      message.launchWait?.reason !== 'approval_unavailable'
    );
  }

  private nextDispatchableRowIndex(entry: ChatQueueEntry): number {
    const index = entry.queue.findIndex((message) =>
      this.dispatchable(entry, message),
    );
    return entry.queue[index]?.launchWait ? -1 : index;
  }

  private letsPass(head: HostQueuedMessage | undefined): boolean {
    return (
      this.#dependencies.offersServed === true ||
      (head !== undefined &&
        this.#dependencies.isRefusedRow?.(head.id) !== false)
    );
  }

  private claimCheckOver(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    passed: readonly HostQueuedMessage[],
    revisions: readonly (number | undefined)[],
    check: SenderClaimCheck,
  ): SenderClaimCheck {
    return async (current) => {
      if (!(await check(current))) return false;
      if (this.entries.get(chatQueueKey(target)) !== entry) return false;
      if (passed.length > 0 && !this.letsPass(passed[0])) return false;
      const first = this.nextDispatchableRowIndex(entry);
      return passed.every(
        (row, at) =>
          entry.queue[first + at] === row &&
          row.revision === revisions[at] &&
          this.dispatchable(entry, row) &&
          !this.isEffectivelyLocked(row),
      );
    };
  }

  private onlyAfterEdit(entry: ChatQueueEntry, id: string): string | undefined {
    return this.#dependencies.offersServed === true ||
      entry.queue[this.nextDispatchableRowIndex(entry)]?.id === id
      ? undefined
      : id;
  }

  private mayDrainAfterEdit(entry: ChatQueueEntry, id: string): boolean {
    const head = entry.queue[this.nextDispatchableRowIndex(entry)];
    if (head?.id === id) return true;
    const mayPass =
      this.#dependencies.selectAfterSenderHold !== undefined &&
      (this.#dependencies.offersServed === true ||
        (head !== undefined &&
          this.#dependencies.isRefusedRow?.(head.id) === true));
    return mayPass && entry.queue.some((row) => row.id === id);
  }

  private clearExternalRetryPark(entry: ChatQueueEntry, rowId: string): void {
    if (entry.externalRetryParked === rowId) delete entry.externalRetryParked;
  }

  private isExternalRetryParkActive(entry: ChatQueueEntry): boolean {
    if (entry.externalRetryParked === undefined) return false;
    this.isBackgroundWorkHoldActive(entry.target, entry);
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

    const visibleGenerated = untried.filter(
      (candidate) => !isInternalChatRequest(candidate.request),
    );
    if (visibleGenerated.length > 0) return visibleGenerated;
    if (
      entry.queue.some((candidate) => !isInternalChatRequest(candidate.request))
    )
      return [];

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
    const message = untried.find((candidate) =>
      this.canStartQueuedGeneratedSteering(entry, candidate),
    );
    if (!message) return;

    const target = entry.target;
    const eligibilityRevision = entry.steeringEligibilityRevision ?? 0;
    const operationEpoch = entry.operationEpoch ?? 0;
    const originalIndex = entry.queue.indexOf(message);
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
        this.#warn(
          '[chat-queue] Watcher delivery settlement failed after its durable claim; retaining delivery ownership:',
          error,
        );
      } else {
        refuseUntilEligibilityChanges();
        throw error;
      }
    } finally {
      void this.#dependencies
        .releaseSteerRestoration?.(target, steeredRequest.userMessageId)
        .catch(() => undefined);
      this.releaseRecoveryGuard(entry, owner);
      this.finishRecoveryWait(entry, wait);
      entry.steeringInFlight = false;
      delete entry.steeringRowId;
      if (this.entries.get(chatQueueKey(target)) === entry) {
        if (this.getTurnPhase(target, entry) !== 'foreground')
          this.scheduleDrain(target, entry, 0);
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
      this.readTurnActivity(target, entry).hasForegroundProviderWork &&
      !this.awaitsUserDecision(target) &&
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

  private awaitsUserDecision(target: ChatQueueTarget): boolean {
    return this.#dependencies.hasPendingUserDecision?.(target) === true;
  }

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
      this.splitHeldWatcherRow(message, entry);
      await this.persistRestoredQueueUntilDurable(target, entry);
      this.armHeldWatcherRetry(target, entry);
      this.markSteeringEligibility(entry);
    }
  }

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
      providerForeground: hasProviderBlocker(verdict),
      hostOwned: blockers.some(
        (blocker) => blocker.kind === 'dispatch' || blocker.kind === 'stop',
      ),
      waiting: false,
    };
  }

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
      else if (verdict.kind === 'wait')
        this.requestOwnershipHydration(entry.target);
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
      const entry = this.entries.get(key);
      if (
        entry &&
        entry.queue.length > 0 &&
        this.needsOwnershipHydration(scope)
      )
        this.scheduleDrain(entry.target, entry, OWNERSHIP_HYDRATION_RETRY_MS);
    });
  }

  private needsOwnershipHydration(target: ChatQueueTarget): boolean {
    const ownership = this.ownership;
    return (
      ownership?.isBound() === true &&
      ownership.getSnapshot(chatTurnScope(target)).knowledge !== 'known'
    );
  }

  private async hydrateOwnership(target: ChatQueueTarget): Promise<void> {
    try {
      await this.ownership?.hydrate(chatTurnScope(target));
    } catch {}
  }

  public async admitDirectDispatch(
    target: ChatQueueTarget,
    userMessageId: string,
    holderId?: string,
  ): Promise<ChatDirectDispatchAdmission | undefined> {
    if (this.needsOwnershipHydration(target))
      await this.hydrateOwnership(target);
    const ownership = this.ownership;
    const entry = this.getOrCreateEntry(target);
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

  public async admitDirectDispatchWhenAllowed(
    target: ChatQueueTarget,
    userMessageId: string,
    signal: AbortSignal,
    holderId?: string,
  ): Promise<ChatDirectDispatchAdmission | undefined> {
    const key = chatQueueKey(target);
    while (!signal.aborted) {
      let stopWaiting: (() => void) | undefined;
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
        if (this.needsOwnershipHydration(target))
          await this.delayUnlessAborted(OWNERSHIP_HYDRATION_RETRY_MS, signal);
        else await changed;
      } finally {
        stopWaiting?.();
      }
    }
    return undefined;
  }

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

  public holdDirectDispatch(target: ChatQueueTarget, holderId: string): void {
    const entry = this.getOrCreateEntry(target);
    const held = entry.directDispatchHold;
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

  private registerDispatchOwner(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    token: symbol,
    userMessageId: string | undefined,
    canDispatch?: ChatPairingCheck,
    direct?: true,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): AuthorizedChatDispatch | undefined {
    const ownership = this.ownership;
    if (!ownership?.isBound()) return undefined;
    const scope = chatTurnScope(target);
    const priorEnd = direct
      ? this.codexTurnEvidence(target)?.terminal
      : undefined;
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
        ...(priorEnd?.outcome === 'completed' &&
        priorEnd.turnUserMessageId === userMessageId
          ? { priorCodexEndMs: priorEnd.endedAtMs }
          : {}),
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

  private async applyDispatchOutcome(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    dispatchOwner: symbol,
    outcome: ChatDispatchOutcome,
    authorization: AuthorizedChatDispatch | undefined,
    handBack: (committedRowId?: string, rowUnsaved?: true) => Promise<void>,
  ): Promise<boolean | 'held'> {
    const owner = entry.dispatchOwners?.find(
      (candidate) => candidate.token === dispatchOwner,
    );
    const action = getChatDispatchOutcomeAction(
      outcome,
      owner ?? (authorization && outcome.kind === 'refused' ? null : undefined),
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
        this.releaseTurnGate(entry);
        await handBack(action.committedRowId, action.rowUnsaved);
        return false;
      case 'retire-after-refusal-commit':
        this.releaseTurnGate(entry);
        this.broadcastBestEffort(target, entry);
        return false;
    }
  }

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
    if (
      pendingInertLease &&
      turnUserMessageId !== undefined &&
      pendingInertLease.rootId !== turnUserMessageId
    ) {
      this.pendingInertRevivalLeases.delete(chatQueueKey(target));
    }
    if (options.preserveRevivalLease !== true) {
      if (
        options.advanceOperationEpoch ??
        entry.revivalLeaseRootId !== undefined
      ) {
        entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
      }
      delete entry.revivalLeaseRootId;
      delete entry.revivalTerminalReleaseRootId;
    }
    delete entry.forceSettlement;
    entry.turnActive = true;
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
    if (source === 'adopted-provider-activity' && this.ownership?.isBound())
      entry.gateFromCanonical = true;
    else delete entry.gateFromCanonical;
    entry.queueGateArmedAtMs = this.#dependencies.now();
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
    if (automationInputId === owner.userMessageId)
      entry.automationInputId = automationInputId;
    this.readActiveProviderSettings(target, entry);
  }

  private readActiveProviderSettings(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    entry.currentGlobalPluginDefaultsRevision =
      this.#dependencies.getCurrentPluginDefaultsRevision?.(target);
    entry.activePluginSelections =
      this.#dependencies.getActiveProviderPluginSelections?.(target) ??
      entry.activePluginSelections;
    entry.activeDeferredToolsAllowed =
      this.#dependencies.getActiveProviderDeferredToolsAllowed?.(target);
    entry.activeGlobalPluginDefaultsRevision =
      this.#dependencies.getActiveProviderPluginDefaultsRevision?.(target) ??
      entry.activeGlobalPluginDefaultsRevision;
  }

  private retireTurnGate(entry: ChatQueueEntry): void {
    const rootId = entry.activeTurnUserMessageId;
    if (rootId !== undefined)
      this.removeDispatchOwners(entry.target, entry, { userMessageId: rootId });
    this.releaseTurnGate(entry);
  }

  private retireTurnGateForForce(entry: ChatQueueEntry): number {
    this.retireTurnGate(entry);
    return entry.operationEpoch ?? 0;
  }

  private unstartedDispatchOwners(
    target: ChatQueueTarget,
  ): readonly TurnOwnershipRecord[] {
    const ownership = this.ownership;
    if (!ownership?.isBound()) return [];
    return ownership
      .getSnapshot(chatTurnScope(target))
      .dispatchOwners.filter((owner) => owner.reason === 'awaiting-start');
  }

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

  private awaitsLiveDispatchStart(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): boolean {
    return (
      this.unstartedDispatchOwners(target).length > 0 &&
      this.holdsLiveDispatchOwner(target, entry)
    );
  }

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
    const evidence = this.codexTurnEvidence(target);
    const completed = completedCodexGateTurn(evidence, entry);
    return (
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      entry.authenticationPause !== undefined ||
      entry.dispatchInFlight ||
      (entry.recoveryInFlight &&
        (reconcileOwner === undefined ||
          entry.recoveryOwner !== reconcileOwner)) ||
      entry.reservation !== undefined ||
      this.holdsLiveDispatchOwner(target, entry, completed) ||
      this.#dependencies.hasPendingUserDecision?.(target) === true ||
      evidence?.holdsTurn === true ||
      (evidence?.terminal !== undefined && completed === undefined) ||
      this.readTurnActivity(target, entry).hasForegroundProviderWork
    );
  }

  private codexTurnEvidence(
    target: ChatQueueTarget,
  ): CodexTurnEvidence | undefined {
    return this.#dependencies.getCodexTurnEvidence?.(
      buildChatSessionKey(target.projectId, target.worktreeId, target.chatId),
    );
  }

  private holdsLiveDispatchOwner(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    completed?: CodexTurnTerminalEvidence,
  ): boolean {
    const held = this.ownership
      ?.getSnapshot(chatTurnScope(target))
      .dispatchOwners.map((owner) => owner.token);
    const owners = (entry.dispatchOwners ?? []).filter(
      (owner) =>
        (owner.direct !== true || held?.includes(owner.token) === true) &&
        (completed === undefined ||
          owner.userMessageId !== completed.turnUserMessageId ||
          owner.priorCodexEndMs === completed.endedAtMs),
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

    this.scheduleStaleGateReconciliation(
      target,
      entry,
      QUEUE_GATE_STALE_RECONCILE_MS,
    );

    try {
      try {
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
      if (!stillOwnsGateToken()) return;
      this.clearDrainDecline(entry, 'backlog-wait-failed');
      if (this.hasStaleGateBlocker(target, entry)) return;
      entry.recoveryOwner = reconcileOwner;
      entry.recoveryInFlight = true;
      entry.recoveryWait = wait;
      wait.claim();

      if (turnUserMessageId !== undefined) {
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

      this.retireTurnGate(entry);
      if (turnUserMessageId !== undefined) {
        this.#dependencies.observeCodexTurnTerminal?.(
          buildChatSessionKey(
            target.projectId,
            target.worktreeId,
            target.chatId,
          ),
          turnUserMessageId,
        );
      }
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
    } catch {}
  }

  private foregroundDrainGuard(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): QueueDrainGuard | undefined {
    const activity = this.readTurnActivity(target, entry);
    if (activity.hasForegroundProviderWork) return 'provider-foreground';
    if (entry.reservation !== undefined) return 'reservation';
    if (entry.turnActive) return 'host-gate';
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

  private armStallCheck(target: ChatQueueTarget, entry: ChatQueueEntry): void {
    if (
      entry.stallCheckTimer !== undefined ||
      entry.queue.length === 0 ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true ||
      this.entries.get(chatQueueKey(target)) !== entry
    )
      return;
    const timerOwner = Symbol('chat-queue-stall-check');
    entry.stallCheckTimerOwner = timerOwner;
    const timer = this.#dependencies.schedule((): void => {
      if (entry.stallCheckTimerOwner !== timerOwner) return;
      delete entry.stallCheckTimer;
      delete entry.stallCheckTimerOwner;
      this.checkStall(target, entry);
    }, QUEUE_STALL_CHECK_MS);
    if (
      typeof timer === 'object' &&
      timer !== null &&
      'unref' in timer &&
      typeof timer.unref === 'function'
    ) {
      timer.unref();
    }
    entry.stallCheckTimer = timer;
  }

  private clearStallCheckTimer(entry: ChatQueueEntry): void {
    if (entry.stallCheckTimer !== undefined) {
      clearTimeout(entry.stallCheckTimer);
      delete entry.stallCheckTimer;
    }
    delete entry.stallCheckTimerOwner;
  }

  private checkStall(target: ChatQueueTarget, entry: ChatQueueEntry): void {
    if (
      this.entries.get(chatQueueKey(target)) !== entry ||
      entry.frozenForDeletion === true ||
      entry.discardedForDeletion === true
    )
      return;
    if (entry.queue.length === 0) {
      this.showQueueStall(target, entry, undefined);
      return;
    }
    const guard = this.postBarrierDrainGuard(target, entry);
    if (guard === undefined) {
      this.showQueueStall(target, entry, undefined);
      if (this.nextDispatchableRowIndex(entry) < 0 || this.isMemoryHeld())
        return;
      if (!this.startupDrainHeld) this.scheduleDrain(target, entry, 0);
      this.armStallCheck(target, entry);
      return;
    }
    const reason = this.stallReason(target, entry, guard);
    if (reason === undefined) {
      this.showQueueStall(target, entry, undefined);
    } else {
      const nowMs = this.#dependencies.now();
      entry.stalledSinceMs ??= nowMs;
      if (nowMs - entry.stalledSinceMs >= QUEUE_STALL_NOTICE_MS)
        this.showQueueStall(target, entry, reason, guard);
    }
    this.armStallCheck(target, entry);
  }

  private stallReason(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    guard: QueueDrainGuard,
  ): QueuedMessageStallReason | undefined {
    if (
      guard === 'provider-foreground' ||
      guard === 'background-work' ||
      guard === 'backlog-wait-failed'
    )
      return undefined;
    const evidence = this.codexTurnEvidence(target);
    if (evidence?.holdsTurn === true) return undefined;
    const decision =
      this.#dependencies.pendingUserDecisionKind?.(target) ??
      (this.awaitsUserDecision(target) ? 'question' : undefined);
    if (decision !== undefined) return decision;
    if (guard === 'auth-pause') return 'login_required';
    if (this.unstartedDispatchOwners(target).length > 0)
      return 'dispatch_starting';
    switch (guard) {
      case 'reservation':
      case 'dispatch-in-flight':
      case 'recovery-in-flight':
        return 'dispatch_starting';
      case 'edit-locked-head':
        return 'editing';
      case 'turn-ownership':
        return 'turn_saving';
      case 'host-gate': {
        const terminal = evidence?.terminal;
        return terminal !== undefined &&
          terminal.outcome !== 'completed' &&
          terminal.turnUserMessageId !== undefined &&
          terminal.turnUserMessageId === entry.activeTurnUserMessageId
          ? 'turn_failed'
          : 'turn_not_released';
      }
      default: {
        const unhandled: never = guard;
        return unhandled;
      }
    }
  }

  private showQueueStall(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    reason: QueuedMessageStallReason | undefined,
    guard?: QueueDrainGuard,
  ): void {
    if (reason === undefined) {
      delete entry.stalledSinceMs;
      delete entry.recordedStallReason;
      if (entry.queueStall === undefined) return;
      delete entry.queueStall;
      this.broadcastBestEffort(target, entry);
      return;
    }
    const canStartNow = queuedMessageStallAllowsStartNow(reason);
    if (
      entry.queueStall?.reason !== reason ||
      (entry.queueStall.canStartNow === true) !== canStartNow
    ) {
      entry.queueStall = { reason, ...(canStartNow ? { canStartNow } : {}) };
      this.broadcastBestEffort(target, entry);
    }
    if (entry.recordedStallReason === reason) return;
    entry.recordedStallReason = reason;
    const nowMs = this.#dependencies.now();
    try {
      this.#dependencies.recordSessionDiagnostic?.({
        version: 1,
        timestamp: new Date(nowMs).toISOString(),
        kind: 'chat_queue_stalled',
        sessionKey: buildChatSessionKey(
          target.projectId,
          target.worktreeId,
          target.chatId,
        ),
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        providerType: 'unknown',
        ...(entry.turnActive && entry.queueGateSource !== undefined
          ? { queueGateSource: entry.queueGateSource }
          : {}),
        ...(entry.activeTurnUserMessageId !== undefined
          ? { queueGateOwnerId: entry.activeTurnUserMessageId }
          : {}),
        ...(guard !== undefined ? { queueDrainGuard: guard } : {}),
        queueStallReason: reason,
        pendingMessageCount: entry.queue.length,
        ...(entry.stalledSinceMs !== undefined
          ? { queueStalledMs: Math.max(0, nowMs - entry.stalledSinceMs) }
          : {}),
      });
    } catch {}
  }

  private endQueueStall(entry: ChatQueueEntry): void {
    delete entry.queueStall;
    delete entry.stalledSinceMs;
    delete entry.recordedStallReason;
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

    this.armStallCheck(target, entry);
    let retryAtMs = retryAtMsOverride;
    if (retry) retryAtMs = this.scheduleDrainRetry(target, entry);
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
    } catch {}
  }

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

  private queueStallRow(
    entry: ChatQueueEntry,
    visibleQueue: readonly HostQueuedMessage[],
  ):
    | {
        readonly message: HostQueuedMessage;
        readonly stall: QueuedMessageQueueStall;
      }
    | undefined {
    const stall = entry.queueStall;
    if (stall === undefined) return undefined;
    const next = entry.queue[this.nextDispatchableRowIndex(entry)];
    if (next !== undefined && visibleQueue.includes(next))
      return { message: next, stall };
    const first = visibleQueue[0];
    return first === undefined
      ? undefined
      : { message: first, stall: { reason: stall.reason } };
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
    const memoryHeld = this.memoryHeldRows(entry, turnPhase);
    const visibleQueue = entry.queue.filter(
      (message) => !isInternalChatRequest(message.request),
    );
    const stallRow = this.queueStallRow(entry, visibleQueue);
    return {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      queue: visibleQueue.map((message) => {
        const view = queuedMessageView(
          this.withoutDeadHold(message),
          entry,
          turnPhase,
          this.#dependencies,
          memoryHeld,
        );
        if (stallRow?.message !== message) return view;
        const creditHeld =
          view.retryable === true || view.retryBlockedReason !== undefined;
        return {
          ...view,
          queueStall: creditHeld
            ? { reason: stallRow.stall.reason }
            : stallRow.stall,
        };
      }),
      waitingDelegationIds,
      ...(entry.restartHeldByBackgroundWork === true
        ? { restartHeldByBackgroundWork: true }
        : {}),
    };
  }

  private isMemoryHeld(): boolean {
    return this.#dependencies.memoryHold?.isHeld() === true;
  }

  private memoryHeldRows(
    entry: ChatQueueEntry,
    turnPhase: ChatTurnPhase,
  ): MemoryHeldRows | undefined {
    return this.isMemoryHeld()
      ? this.memoryHoldableRows(entry, turnPhase)
      : undefined;
  }

  private memoryHoldableRows(
    entry: ChatQueueEntry,
    turnPhase: ChatTurnPhase,
  ): MemoryHeldRows | undefined {
    if (
      turnPhase === 'foreground' ||
      entry.creditHold !== undefined ||
      entry.worktreeSetupHold !== undefined ||
      entry.authenticationPause !== undefined
    )
      return undefined;
    const rowIds = new Set<string>();
    let oldestRowId: string | undefined;
    for (const message of entry.queue) {
      if (
        isInternalChatRequest(message.request) ||
        message.runNowGrant !== undefined ||
        entry.backgroundWorkHold?.has(message.id) === true ||
        isHeldRemoteRow(message) ||
        this.holdsHostDelivery(message.request)
      )
        continue;
      rowIds.add(message.id);
      oldestRowId ??= message.id;
    }
    return oldestRowId === undefined ? undefined : { rowIds, oldestRowId };
  }

  private onMemoryHoldChanged(): void {
    const withRows = [...this.entries.values()].filter(
      (entry) => entry.queue.length > 0,
    );
    for (const entry of withRows)
      this.broadcastBestEffort(entry.target, entry, false);
    this.memoryReleaseAwaitingStartup =
      !this.isMemoryHeld() && this.startupDrainHeld;
    if (this.isMemoryHeld() || this.startupDrainHeld) return;
    const waiting: Array<{ entry: ChatQueueEntry; heldSinceMs: number }> = [];
    const internalWaiting: Array<{
      entry: ChatQueueEntry;
      heldSinceMs: number;
    }> = [];
    const unheld: ChatQueueEntry[] = [];
    for (const entry of withRows) {
      const turnPhase = this.getTurnPhase(entry.target, entry);
      if (
        turnPhase === 'foreground' ||
        entry.creditHold !== undefined ||
        entry.worktreeSetupHold !== undefined ||
        entry.authenticationPause !== undefined
      )
        continue;
      const oldestId = this.memoryHoldableRows(entry, turnPhase)?.oldestRowId;
      const oldest = entry.queue.find((message) => message.id === oldestId);
      const internal =
        oldest === undefined
          ? entry.queue.find(
              (message) =>
                isInternalChatRequest(message.request) &&
                message.runNowGrant === undefined &&
                entry.backgroundWorkHold?.has(message.id) !== true &&
                !isHeldRemoteRow(message) &&
                !this.holdsHostDelivery(message.request),
            )
          : undefined;
      if (oldest !== undefined)
        waiting.push({ entry, heldSinceMs: oldest.enqueuedAtMs ?? 0 });
      else if (internal !== undefined)
        internalWaiting.push({
          entry,
          heldSinceMs: internal.enqueuedAtMs ?? 0,
        });
      else unheld.push(entry);
    }
    waiting.sort((a, b) => a.heldSinceMs - b.heldSinceMs);
    internalWaiting.sort((a, b) => a.heldSinceMs - b.heldSinceMs);
    const now = this.#dependencies.now();
    for (const entry of unheld) {
      if (entry.drainTimer !== undefined) continue;
      this.scheduleDrain(entry.target, entry, 0);
    }
    for (const [index, { entry }] of [
      ...waiting,
      ...internalWaiting,
    ].entries()) {
      const delayMs = index * MEMORY_RELEASE_STAGGER_MS;
      if (
        entry.drainTimer !== undefined &&
        entry.drainTimerDueAtMs !== undefined &&
        entry.drainTimerDueAtMs <= now + delayMs
      )
        continue;
      this.scheduleDrain(entry.target, entry, delayMs);
    }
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
    if (entry.dispatching) liveIds.add(entry.dispatching.id);
    entry.persistedInputIds.forEach((id) => {
      if (!liveIds.has(id)) entry.persistedInputIds.delete(id);
    });
    entry.desktopAppWait?.forEach((id) => {
      if (!liveIds.has(id) && entry.steerPreclaimRow?.message.id !== id)
        entry.desktopAppWait?.delete(id);
    });
    if (entry.desktopAppWait?.size === 0) delete entry.desktopAppWait;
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

  public wakeQueuedMessages(target: ChatQueueTarget): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry && entry.queue.length > 0) this.scheduleDrain(target, entry, 0);
  }

  public holdsMessage(target: ChatQueueTarget, messageId: string): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return false;
    return [
      ...entry.queue,
      ...[...(entry.rowLaunches?.values() ?? [])].map(({ row }) => row),
      ...(entry.rowsLeaving ?? []),
      ...(entry.steerPreclaimRow ? [entry.steerPreclaimRow.message] : []),
    ].some(({ request }) => request.userMessageId === messageId);
  }

  private keepUntilSaved(
    entry: ChatQueueEntry,
    rows: readonly HostQueuedMessage[],
  ): () => void {
    const leaving = (entry.rowsLeaving ??= new Set());
    for (const row of rows) leaving.add(row);
    return () => {
      for (const row of rows) leaving.delete(row);
      this.#dependencies.onRowsChanged?.();
    };
  }

  private wakeReturnedRows(
    entry: ChatQueueEntry,
    rows: readonly HostQueuedMessage[],
  ): void {
    for (const row of rows) {
      delete row.launchWait;
      this.clearExternalRetryPark(entry, row.id);
    }
    this.scheduleDrain(entry.target, entry, 0);
  }

  public holdsRowForMemory(target: ChatQueueTarget, rowId: string): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return false;
    return (
      this.memoryHeldRows(
        entry,
        this.getTurnPhase(entry.target, entry),
      )?.rowIds.has(rowId) === true
    );
  }

  public wakePastBackgroundWork(target: ChatQueueTarget, rowId: string): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (
      entry?.backgroundWorkHold &&
      entry.queue[this.nextDispatchableRowIndex(entry)]?.id === rowId
    )
      this.scheduleDrain(target, entry, 0);
  }

  public holdForBackgroundWork(
    target: ChatQueueTarget,
    rowId: string,
  ): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    return (
      entry !== undefined && this.markBackgroundWorkHold(target, entry, rowId)
    );
  }

  public releaseBackgroundWorkHold(
    target: ChatQueueTarget,
    rowId: string,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry && this.clearBackgroundWorkHold(entry, rowId))
      this.broadcastBestEffort(target, entry, false);
  }

  public parkedRetry(target: ChatQueueTarget): () => void {
    const entry = this.entries.get(chatQueueKey(target));
    const generation = entry?.externalRetryParkGeneration;
    return () => {
      if (
        entry &&
        entry === this.entries.get(chatQueueKey(target)) &&
        entry.externalRetryParkGeneration === generation
      )
        this.retryParkedMessages(target);
    };
  }

  public rowRevision(
    target: ChatQueueTarget,
    rowId: string,
  ): number | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry || entry.discardedForDeletion) return undefined;
    const message = entry.queue.find(({ id }) => id === rowId);
    return message && (message.revision ?? 1);
  }

  public retryParkedRow(target: ChatQueueTarget, rowId: string): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    this.clearExternalRetryPark(entry, rowId);
    this.wakeQueuedMessages(target);
  }

  public retryParkedMessages(target: ChatQueueTarget): void {
    delete this.entries.get(chatQueueKey(target))?.externalRetryParked;
  }

  public heldRemoteRowIds(target: ChatQueueTarget): ReadonlySet<string> {
    const entry = this.entries.get(chatQueueKey(target));
    return new Set(
      (entry?.queue ?? []).filter(isHeldRemoteRow).map(({ id }) => id),
    );
  }

  public holdRemoteRow(target: ChatQueueTarget, rowId: string): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    const message = entry?.queue.find(({ id }) => id === rowId);
    if (!entry || !message) return false;
    message.heldRemote = true;
    this.clearExternalRetryPark(entry, rowId);
    this.scheduleDrain(target, entry, 0);
    return true;
  }

  public releaseRemoteRow(target: ChatQueueTarget, rowId: string): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    const message = entry?.queue.find(({ id }) => id === rowId);
    if (!entry || !message || message.heldRemote !== true) return false;
    delete message.heldRemote;
    delete entry.creditHoldFreedInBackground;
    if (entry.creditHold) this.freeCreditHold(target, entry);
    else this.scheduleDrain(target, entry, 0);
    return true;
  }

  public showDesktopAppWait(
    target: ChatQueueTarget,
    rowId: string,
    waiting: boolean,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry || (entry.desktopAppWait?.has(rowId) === true) === waiting)
      return;
    if (waiting) (entry.desktopAppWait ??= new Set()).add(rowId);
    else entry.desktopAppWait?.delete(rowId);
    if (entry.desktopAppWait?.size === 0) delete entry.desktopAppWait;
    this.broadcastBestEffort(target, entry, false);
  }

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

  public holdDrainsForStartup(): void {
    this.startupDrainHeld = true;
  }

  public releaseStartupDrainHold(): void {
    if (!this.startupDrainHeld) return;
    this.startupDrainHeld = false;
    if (this.memoryReleaseAwaitingStartup) this.onMemoryHoldChanged();
    this.reconcileSessionActivity();
  }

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
    if (existingEntry && !this.holdsHostDelivery(request))
      delete existingEntry.externalRetryParked;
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
            internal ? 0 : entry.queue.length,
            result.rowId,
            result.epoch,
            result.continuation,
            owner,
          );
        }
      } finally {
        void this.#dependencies
          .releaseSteerRestoration?.(request, request.userMessageId)
          .catch(() => undefined);
        this.releaseRecoveryGuard(entry, owner);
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

  private async mayHoldForBackgroundWork(
    request: ChatSendMessageRequest,
  ): Promise<boolean> {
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
    if (this.holdsHostDelivery(request)) {
      const id = request.userMessageId;
      if (this.startNowOnlySubmissions.has(request))
        throw new ChatTurnBusyError();
      assertChatPairingAuthorized(options.canCommit);
      for (
        let busy = entry.hostDeliveryLocks?.get(id);
        busy?.size;
        busy = entry.hostDeliveryLocks?.get(id)
      )
        await Promise.all(busy);
      if (this.isQueueEntryClosing(request, entry))
        throw new Error('Chat is closing');
      assertChatPairingAuthorized(options.canCommit);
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
        this.broadcastBestEffort(request, entry, true, release);
        throw error;
      }
      release();
      return;
    }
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
    let activity = this.readTurnActivity(
      request,
      entry,
      undefined,
      undefined,
      false,
    );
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
        this.isMemoryHeld() ||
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
      this.isMemoryHeld() ||
      activity.turnPhase === 'foreground' ||
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.queue.length > 0 ||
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
        ...(typed ? { typedSteerBlockedReason: 'steer_unavailable' } : {}),
      };
      await this.enqueueDurably(request, entry, message, prepend);
      if (typed) this.steerTypedSendOnce(request, entry, message);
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
    if (
      entry.authenticationPause === attemptId &&
      !entry.releasingAuthenticationPause
    )
      return;
    delete entry.releasingAuthenticationPause;
    if (
      entry.authenticationPause !== undefined &&
      entry.authenticationPause !== attemptId
    )
      this.noteAuthenticationPauseEnded(entry, entry.authenticationPause);
    entry.endedAuthenticationPauses?.delete(attemptId);
    entry.authenticationPause = attemptId;
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      delete entry.drainTimer;
    }
    const persistence = this.broadcast(target, entry);
    if (persistence) await persistence;
  }

  public authenticationPauseOf(
    target: ChatQueueTarget,
    saved?: string,
  ): string | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry?.authenticationPause !== undefined)
      return entry.authenticationPause;
    return saved !== undefined &&
      entry?.endedAuthenticationPauses?.has(saved) !== true
      ? saved
      : undefined;
  }

  public savedAuthenticationPauseOf(
    target: ChatQueueTarget,
    saved?: string,
  ): string | undefined {
    const pause = this.authenticationPauseOf(target, saved);
    const releasing = this.entries.get(
      chatQueueKey(target),
    )?.releasingAuthenticationPause;
    return pause === releasing?.attemptId ? undefined : pause;
  }

  private noteAuthenticationPauseEnded(
    entry: ChatQueueEntry,
    attemptId: string,
  ): void {
    (entry.endedAuthenticationPauses ??= new Set()).add(attemptId);
  }

  public releaseAuthenticationPause(
    target: ChatQueueTarget,
    attemptId: string,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry?.authenticationPause === attemptId) {
      delete entry.authenticationPause;
      this.noteAuthenticationPauseEnded(entry, attemptId);
      delete entry.externalRetryParked;
      this.broadcastBestEffort(target, entry);
      this.markSteeringEligibility(entry);
      this.drainAfterAuthenticationPause(target, entry);
    }
  }

  public forgetAuthenticationPause(target: ChatQueueTarget): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (entry?.authenticationPause === undefined) return;
    this.noteAuthenticationPauseEnded(entry, entry.authenticationPause);
    delete entry.authenticationPause;
  }

  private drainAfterAuthenticationPause(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
  ): void {
    if (
      entry.queue.length > 0 &&
      this.getTurnPhase(target, entry) !== 'foreground' &&
      !entry.dispatchInFlight &&
      !entry.recoveryInFlight
    ) {
      this.scheduleDrain(target, entry, 0);
    }
  }

  public async endAuthenticationPause(
    target: ChatQueueTarget,
    attemptId?: string,
  ): Promise<string | undefined> {
    const entry = this.entries.get(chatQueueKey(target));
    const held = entry?.authenticationPause;
    if (!entry || held === undefined) return undefined;
    if (attemptId !== undefined && attemptId !== held) return undefined;
    const releasing = { attemptId: held };
    entry.releasingAuthenticationPause = releasing;
    try {
      await this.broadcast(target, entry);
    } catch (error) {
      if (entry.releasingAuthenticationPause === releasing)
        delete entry.releasingAuthenticationPause;
      throw error;
    }
    if (entry.releasingAuthenticationPause !== releasing) return held;
    delete entry.releasingAuthenticationPause;
    if (entry.authenticationPause === held) delete entry.authenticationPause;
    this.noteAuthenticationPauseEnded(entry, held);
    this.publishPhaseSnapshot(target, entry, this.getTurnPhase(target, entry));
    delete entry.externalRetryParked;
    this.markSteeringEligibility(entry);
    this.drainAfterAuthenticationPause(target, entry);
    return held;
  }

  public releaseAuthenticationPauseForStop(
    target: ChatQueueTarget,
  ): string | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    const attemptId = entry?.authenticationPause;
    if (!entry || !attemptId) return undefined;
    delete entry.authenticationPause;
    this.noteAuthenticationPauseEnded(entry, attemptId);
    delete entry.externalRetryParked;
    this.broadcastBestEffort(target, entry);
    this.markSteeringEligibility(entry);
    return attemptId;
  }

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
      this.broadcastBestEffort(target, entry);
    }
  }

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

  public async takeWorktreeSetupHeldSends(
    target: ChatQueueTarget,
    outcome: 'cancelled' | 'failed',
  ): Promise<ChatSendMessageRequest[]> {
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry?.worktreeSetupHold || entry.queue.length === 0) return [];
    const taken = entry.queue.splice(0);
    const saved = this.keepUntilSaved(entry, taken);
    const requests = taken.map((message) => message.request);
    try {
      const persistence = this.broadcast(target, entry, {
        type: 'end-setup-held',
        requests,
        outcome,
      });
      if (persistence) await persistence;
    } catch (error) {
      entry.queue.unshift(...taken.filter((row) => !row.stopped));
      this.wakeReturnedRows(entry, taken);
      this.broadcastBestEffort(target, entry);
      throw error;
    } finally {
      saved();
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
    this.removeDispatchOwners(target, entry, {
      ...(turnUserMessageId ? { userMessageId: turnUserMessageId } : {}),
    });
    if (
      turnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId !== undefined &&
      entry.activeTurnUserMessageId !== turnUserMessageId
    ) {
      return;
    }
    const refused = retryBlockedReason === 'insufficient_credits';
    if (refused) entry.creditRefusals = (entry.creditRefusals ?? 0) + 1;
    if (this.#dependencies.pressReleasesCreditHold) {
      if (refused && entry.queue.length > 0)
        entry.creditHold = { funded: false };
      else if (status === 'complete') {
        delete entry.creditHold;
        delete entry.creditHoldFreedInBackground;
      }
    } else if (refused) {
      entry.creditHold = { funded: false };
      const candidate = entry.creditRetryCandidate;
      if (candidate && candidate.request.userMessageId === turnUserMessageId) {
        const queued = entry.queue.find((row) => row.id === candidate.id);
        (queued ?? candidate).creditRefused = true;
        if (!queued) this.insertQueuedMessage(entry, candidate, 0);
      }
    }
    if (
      turnUserMessageId === undefined ||
      entry.creditRetryCandidate?.request.userMessageId === turnUserMessageId
    )
      delete entry.creditRetryCandidate;
    if (turnUserMessageId === undefined) {
      entry.stopReleases = (entry.stopReleases ?? 0) + 1;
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
    if (entry.forceSettlement) {
      if (turnUserMessageId === undefined)
        entry.forceSettlement.completed = false;
      else if (
        status === 'complete' &&
        entry.forceSettlement.rootId === turnUserMessageId &&
        entry.activeTurnUserMessageId === turnUserMessageId
      )
        entry.forceSettlement.completed = true;
    }
    this.releaseTurnGate(entry, {
      ...(turnUserMessageId !== undefined
        ? { terminalRootId: turnUserMessageId }
        : {}),
      preserveAutomationInput:
        turnUserMessageId !== undefined &&
        (status !== 'cancelled' ||
          entry.automationInputId !== turnUserMessageId),
    });
    this.broadcastBestEffort(
      target,
      entry,
      true,
      undefined,
      undefined,
      status === 'cancelled' && entry.withdrawalWaiters?.size
        ? (): void => this.finishWithdrawal(entry, stopWriteFailure())
        : undefined,
    );
    this.scheduleDrain(target, entry, status === 'complete' ? 0 : 500);
    this.refreshRestartHold(target);
  }

  public onTurnRevived(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): boolean {
    return this.acceptTurnRevival(target, turnUserMessageId).accepted;
  }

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

  public confirmTurnRevived(
    target: ChatQueueTarget,
    turnUserMessageId: string,
  ): void {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.pendingInertRevivalLeases.delete(key);
    entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
    this.applyConfirmedTurnRevival(target, entry, turnUserMessageId, false);
  }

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
      if (!entry) return true;
      if (evidence.entry && evidence.entry !== entry) return false;
      if ((entry.operationEpoch ?? 0) !== 0) return false;
      if (
        entry.revivalLeaseRootId !== undefined &&
        entry.revivalLeaseRootId !== lease.rootId
      ) {
        return false;
      }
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
    if (!entry.turnActive || entry.activeTurnUserMessageId !== lease.rootId) {
      return false;
    }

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
    canCommit?: ChatPairingCheck,
    holdOwner?: string,
  ): Promise<ChatQueueMutationResult> {
    const { ownerAtEdit } = this.#dependencies;
    const deadline = Date.now() + EDIT_LAUNCH_WAIT_MS;
    let custody:
      | { entryId: string; owner: ChatTurnLaunchAttemptOwner | undefined }
      | undefined;
    let launch: RowLaunch | undefined;
    do {
      if (launch && !(await this.waitForRowLaunch(request, launch, deadline))) {
        assertChatPairingAuthorized(canCommit);
        return 'busy';
      }
      custody = ownerAtEdit
        ? {
            entryId: request.entryId,
            owner: await ownerAtEdit(request.projectId, request).catch(
              () => undefined,
            ),
          }
        : undefined;
      for (
        let pending = this.pendingGuardedSave(request);
        pending;
        pending = this.pendingGuardedSave(request)
      )
        await pending;
      launch = this.visibleRowLaunch(request, request.entryId, canCommit);
    } while (launch);
    const entry = this.entries.get(chatQueueKey(request));
    const found = entry?.queue.find(
      (candidate) => candidate.id === request.entryId,
    );
    const message = hiddenFromPairedCaller(found, canCommit)
      ? undefined
      : found;
    if (!entry || !message) {
      const {
        remoteInput: _remoteInput,
        remoteSenderLabel: _remoteSenderLabel,
        billing: _billing,
        ...terminalRequest
      } = request;
      void _remoteInput;
      void _remoteSenderLabel;
      void _billing;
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
    if (
      canCommit &&
      this.isEffectivelyLocked(message) &&
      !this.holds(message, holdOwner)
    )
      return 'busy';
    if (
      request.remoteInput === true &&
      (carriesAutomationGrant(message.request.automationDispatch) ||
        agentSentRow(message.request))
    )
      throw remoteEditRefused();
    const restoredAsyncQuestionId = message.request.asyncQuestionId;
    const revision = (message.revision ?? 1) + 1;
    const applyEdit = (row: HostQueuedMessage): void => {
      delete row.runNowGrant;
      delete row.steerRefusal;
      delete row.payerRefused;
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
        ...(request.inputMode &&
        (editableRequest.remoteInput !== true || request.inputMode === 'voice')
          ? { inputMode: request.inputMode }
          : {}),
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
      ...(request.billing &&
        request.remoteInput !== true && { billing: request.billing }),
      ...(commandResult ? { commandResult } : {}),
    });
    if (canCommit || custody || guard?.beforeEdit) {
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
        guard?.beforeEdit,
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
      const previousPayerRefused = message.payerRefused;
      applyEdit(message);
      try {
        const persistence = this.broadcast(
          request,
          entry,
          editMutation(message.request),
        );
        if (persistence) await persistence;
      } catch (error) {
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
        if (previousRunNowGrant && message.runNowGrant === undefined)
          message.runNowGrant = previousRunNowGrant;
        if (previousSteerRefusal) message.steerRefusal = previousSteerRefusal;
        if (previousPayerRefused) message.payerRefused = true;
        if (previousWatcherParts) message.watcherParts = previousWatcherParts;
        else delete message.watcherParts;
        if (previousWatcherConsolidationBoundary) {
          message.watcherConsolidationBoundary = true;
        } else {
          delete message.watcherConsolidationBoundary;
        }
        this.broadcastBestEffort(request, entry, true, undefined, 'edit-lease');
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
      this.mayDrainAfterEdit(entry, message.id)
    ) {
      void this.drain(
        request,
        entry,
        undefined,
        this.onlyAfterEdit(entry, message.id),
      );
    }
    this.refreshRestartHold(request);
    return 'applied';
  }

  public async move(
    target: ChatQueueTarget,
    entryId: string,
    beforeEntryId: string | null,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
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
      delete entry.externalRetryParked;
    } catch (error) {
      if (!canCommit) {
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
    canCommit?: ChatPairingCheck,
    liveRowsOnly = false,
  ): Promise<ChatQueueMutationResult> {
    const key = chatQueueKey(target);
    const original = this.entries.get(key);
    const originalRow = liveRowsOnly
      ? original?.queue.find((row) => row.id === entryId)
      : undefined;
    while (original?.guardedSave) {
      if (liveRowsOnly)
        await this.waitForRecovery(original, original.guardedSave);
      else await original.guardedSave;
      if (this.entries.get(key) !== original) return 'not_found';
    }
    const entry = this.entries.get(key);
    if (liveRowsOnly && (!originalRow || !entry?.queue.includes(originalRow)))
      return 'not_found';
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
    const saved = this.keepUntilSaved(entry, [message]);
    if (!canCommit) entry.queue.splice(index, 1);
    entry.cancelsInFlight = (entry.cancelsInFlight ?? 0) + 1;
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
      if (!canCommit && !message.stopped) {
        this.dropClosedHold(message);
        this.insertQueuedMessage(entry, message, index);
        this.wakeReturnedRows(entry, [message]);
        this.broadcastBestEffort(target, entry);
      }
      throw error;
    } finally {
      saved();
      entry.cancelsInFlight = (entry.cancelsInFlight ?? 1) - 1;
      if (releaseHost) releaseHost();
    }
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
    if (entry.queue.length === 0) {
      delete entry.creditHold;
      delete entry.creditHoldFreedInBackground;
    }
    this.clearExternalRetryPark(entry, message.id);
    this.markSteeringEligibility(entry);
    if (this.getTurnPhase(target, entry) !== 'foreground')
      void this.drain(target, entry);
    return 'applied';
  }

  private forceInterruptTarget(target: ChatQueueTarget): string | boolean {
    const ownership = this.ownership;
    if (!ownership?.isBound())
      return this.readTurnActivity(target).hasForegroundProviderWork;
    const snapshot = ownership.getSnapshot(chatTurnScope(target));
    const turn =
      snapshot.receipt?.state.current ?? snapshot.committed?.state.current;
    return turn?.id ?? hasProviderBlocker(evaluateTurnAdmission(snapshot));
  }

  public async force(
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    releaseHold?: true,
  ): Promise<ChatQueueMutationResult> {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    let epoch = entry?.operationEpoch ?? 0;
    const gateRootAtStart = entry?.activeTurnUserMessageId;
    const gateWasActive = entry?.turnActive;
    const stopReleases = entry?.stopReleases;
    const interruptTarget = entry && this.forceInterruptTarget(target);
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    assertChatPairingAuthorized(canCommit);
    if (!entry || this.entries.get(key) !== entry) return 'not_found';
    const message = entry.queue.find((candidate) => candidate.id === entryId);
    if (!message || hiddenFromPairedCaller(message, canCommit))
      return 'not_found';
    if (message.launchWait) return 'busy';
    const releasesHold = isHeldRemoteRow(message);
    if (
      releasesHold &&
      (canCommit !== undefined ||
        releaseHold !== true ||
        guard?.entryRevision === undefined ||
        isStaleEntry(message, guard))
    )
      return 'busy';
    if (entry.worktreeSetupHold !== undefined) return 'busy';
    if (this.isMemoryHeld()) {
      const memoryHeld = this.memoryHeldRows(
        entry,
        this.getTurnPhase(target, entry),
      );
      if (
        memoryHeld?.rowIds.has(message.id) === true &&
        memoryHeld.oldestRowId !== message.id
      )
        return 'busy';
    }
    if (this.holdsHostDelivery(message.request)) return 'busy';
    if (entry.creditHold && !this.#dependencies.pressReleasesCreditHold) {
      await this.refreshCreditHold(entry);
      if (this.entries.get(key) !== entry) return 'not_found';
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
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
    if (this.entries.get(key) !== entry) return 'not_found';
    if (
      entry.dispatchInFlight ||
      entry.recoveryInFlight ||
      entry.reservation !== undefined
    )
      return 'busy';
    if (!entry.queue.includes(message)) return 'not_found';
    assertChatPairingAuthorized(canCommit);
    if (canCommit && this.isEffectivelyLocked(message)) return 'busy';
    if (message.canCommit && !message.canCommit()) return 'busy';
    const heldAtStart = entry.backgroundWorkHold?.has(message.id) === true;
    const creditHoldAtStart = entry.creditHold;
    delete entry.creditHoldFreedInBackground;
    const recoveryGuard = this.acquireRecoveryGuard(entry, 'chat_queue.force');
    const wait = this.beginRecoveryWait(entry, 'chat_queue.force');
    const ownsPress = (): boolean =>
      this.entries.get(key) === entry &&
      (entry.operationEpoch ?? 0) === epoch &&
      entry.recoveryOwner === recoveryGuard &&
      entry.stopReleases === stopReleases &&
      entry.reservation === undefined &&
      !entry.dispatchInFlight &&
      !isEntryBeingDeleted(entry) &&
      entry.worktreeSetupHold === undefined &&
      entry.authenticationPause === undefined;
    const sameGate = (): boolean =>
      entry.activeTurnUserMessageId === gateRootAtStart &&
      (entry.turnActive === gateWasActive ||
        (!gateWasActive &&
          entry.queueGateSource === 'adopted-provider-activity' &&
          typeof interruptTarget === 'string' &&
          this.forceInterruptTarget(target) === interruptTarget));
    const sameInterruptTarget = (): boolean =>
      sameGate() && this.forceInterruptTarget(target) === interruptTarget;
    let releaseForceAdmission: (() => void) | undefined;
    try {
      if (guard?.admitForce)
        releaseForceAdmission = await guard.admitForce(message.request);
      const stopsReply = (): boolean =>
        this.readTurnActivity(target, entry).hasForegroundProviderWork ||
        (entry.turnActive &&
          this.#dependencies.hasPendingUserDecision?.(target) === true);
      const phone = message.checkRemotePairing;
      const checkedPhone = phone && stopsReply();
      const pairing: RemotePairingDecision = checkedPhone
        ? await phone().catch((error): RemotePairingDecision => {
            this.#warn(
              '[chat-queue] Unable to check pairing before interrupting',
              error,
            );
            return 'unavailable';
          })
        : 'paired';
      if (this.entries.get(key) !== entry || !entry.queue.includes(message))
        return 'not_found';
      if ((entry.operationEpoch ?? 0) !== epoch) return 'busy';
      if (guard?.pressStands?.() === false) return 'busy';
      if (isStaleEntry(message, guard)) return 'conflict';
      if (!ownsPress() || (entry.turnActive && !sameGate())) return 'busy';
      if (this.awaitsLiveDispatchStart(target, entry)) return 'busy';
      assertChatPairingAuthorized(canCommit);
      if (message.checkRemotePairing !== phone) return 'busy';
      if (pairing !== 'paired')
        return await this.keepReplyOverUnpairedRow(entry, message, pairing);
      const needsInterrupt = stopsReply();
      if (needsInterrupt && phone && !checkedPhone) return 'busy';
      let interrupted = false;
      if (needsInterrupt) {
        if (!sameInterruptTarget()) return 'busy';
        assertChatPairingAuthorized(canCommit);
        wait.phase('cancel_provider');
        const rowCheck = message.canCommit;
        const turnChanged = new ChatTurnBusyError();
        try {
          await this.#dependencies.cancel(target, {
            ...((canCommit?.confirm || guard?.confirmInterrupt) && {
              confirmInterrupt: async (): Promise<void> => {
                await guard?.confirmInterrupt?.();
                await confirmChatPairing(canCommit);
              },
            }),
            beforeInterrupt: (): void => {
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
              if (
                !ownsPress() ||
                !sameInterruptTarget() ||
                this.awaitsLiveDispatchStart(target, entry)
              )
                throw turnChanged;
              guard?.beforeInterrupt?.();
            },
          });
          interrupted = true;
        } catch (error) {
          if (error !== turnChanged) throw error;
          if (
            !ownsPress() ||
            this.readTurnActivity(target, entry).hasForegroundProviderWork ||
            this.awaitsLiveDispatchStart(target, entry)
          )
            return 'busy';
          if (entry.turnActive ? !sameGate() : this.hasForegroundOwner(target))
            return 'busy';
        }
      }
      if (interrupted) {
        const adoptedInterruptedTurn = (): boolean =>
          !gateWasActive &&
          entry.activeTurnUserMessageId === undefined &&
          entry.queueGateSource === 'adopted-provider-activity' &&
          this.getTurnPhase(target) !== 'foreground';
        const canSettle = (): boolean =>
          this.entries.get(key) === entry &&
          (entry.operationEpoch ?? 0) === epoch &&
          entry.reservation === undefined &&
          (!entry.turnActive || sameGate() || adoptedInterruptedTurn());
        if (!canSettle()) return 'busy';
        try {
          wait.phase('settle_cancelled_turn');
          await this.#dependencies.settleCancelledTurn(target, gateRootAtStart);
        } catch (error) {
          this.#warn(
            '[chat-queue] Failed to settle cancelled turn before forced dispatch:',
            error,
          );
        }
        if (!canSettle()) return 'busy';
        epoch = this.retireTurnGateForForce(entry);
      } else if (entry.turnActive) {
        const isCurrent = (): boolean =>
          ownsPress() &&
          sameGate() &&
          !this.readTurnActivity(target, entry).hasForegroundProviderWork &&
          !this.awaitsLiveDispatchStart(target, entry);
        if (gateRootAtStart !== undefined)
          entry.forceSettlement = { rootId: gateRootAtStart, completed: false };
        try {
          const settled = await this.settleDeadRoot(target, entry, isCurrent);
          if (entry.turnActive) {
            if (!settled || !isCurrent()) return 'busy';
            epoch = this.retireTurnGateForForce(entry);
            this.broadcastBestEffort(target, entry);
          } else if (
            !ownsPress() ||
            (!needsInterrupt && !entry.forceSettlement?.completed) ||
            this.hasForegroundOwner(target)
          )
            return 'busy';
        } finally {
          delete entry.forceSettlement;
        }
      }
      const index = entry.queue.findIndex(
        (candidate) => candidate.id === entryId,
      );
      if (index < 0) {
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
      if (
        entry.creditHold &&
        entry.creditHold !== creditHoldAtStart &&
        !entry.creditHold.funded
      )
        return 'busy';
      assertChatPairingAuthorized(canCommit);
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
      const restoreIndex = captureRestoreIndex(entry, index);
      entry.queue.splice(index, 1);
      const parkGenerationAtDispatch = entry.externalRetryParkGeneration;
      if (!canCommit) this.clearExternalRetryPark(entry, message.id);
      this.releaseRecoveryGuard(entry, recoveryGuard);
      this.finishRecoveryWait(entry, wait);
      let restoredByDispatch = false;
      let controllerRefused = false;
      let dispatched: ChatQueueDispatchResult;
      const launch = this.beginRowLaunch(entry, message);
      try {
        dispatched = await this.dispatchDequeued(
          message,
          entry,
          (error?: unknown): void => {
            restoredByDispatch = true;
            if (guard?.legacyCodexEffort) message.request = requestBeforeForce;
            if (releasesHold) message.heldRemote = true;
            if (this.dropClosedHold(message))
              this.scheduleDrain(target, entry, 0);
            this.insertQueuedMessage(
              entry,
              message,
              guard?.prioritizeOnRestore?.(error) ? 0 : restoreIndex(),
            );
          },
          { type: 'force', request: message.request },
          commandResult,
          canCommit
            ? {
                canCommit,
                undo: (): void => {
                  undo();
                  if (earlierGrant) message.runNowGrant = earlierGrant;
                  else delete message.runNowGrant;
                },
              }
            : undefined,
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
        launch.end();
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
      if (restoredByDispatch || dispatched === 'restored') return 'busy';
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

  private holdForRunNow(message: HostQueuedMessage): void {
    message.heldRemote = true;
    delete message.checkRemotePairing;
    delete message.launchWait;
    delete message.launchRetryMs;
  }

  private async endRevokedRow(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    lastErrorMessage: string,
  ): Promise<void> {
    await this.persistStopSaveUntilDurable(
      message.request,
      entry,
      message.creditRefused === true
        ? undefined
        : {
            type: 'cancel',
            request: message.request,
            ...(message.checkRemotePairing && {
              revokedPhoneRowId: message.id,
            }),
            lastErrorMessage,
          },
    );
    this.releaseWatcherAuthority(message.request);
  }

  private async keepReplyOverUnpairedRow(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    pairing: Exclude<RemotePairingDecision, 'paired'>,
  ): Promise<ChatQueueMutationResult> {
    if (pairing === 'unavailable') return 'busy';
    if (pairing === 'unknown_connection') {
      this.holdForRunNow(message);
      await this.persistRestoredQueueUntilDurable(entry.target, entry);
      return 'busy';
    }
    entry.queue.splice(entry.queue.indexOf(message), 1);
    this.clearBackgroundWorkHold(entry, message.id);
    this.clearExternalRetryPark(entry, message.id);
    this.committedMessageFallbackRetries.delete(
      chatQueueRowKey(entry.target, message.id),
    );
    await this.endRevokedRow(
      entry,
      message,
      new ChatSendAuthorizationRevokedError().message,
    );
    this.markSteeringEligibility(entry);
    return 'not_found';
  }

  public creditHoldRelease(
    target: ChatQueueTarget,
    userMessageId: string,
    fromPerson: boolean,
  ): () => void {
    const key = chatQueueKey(target);
    const refusals = this.entries.get(key)?.creditRefusals;
    return () => {
      const entry = this.entries.get(key);
      if (!entry || entry.creditRefusals !== refusals) return;
      if (fromPerson && entry.creditHoldFreedInBackground) {
        delete entry.creditHoldFreedInBackground;
        this.scheduleDrain(target, entry, 0);
      }
      if (!entry.creditHold || entry.creditHoldFreedBy?.has(userMessageId))
        return;
      if (!fromPerson) {
        if (this.personWaitsNext(entry)) return;
        if (entry.queue.some(({ request }) => isSentByPerson(request)))
          entry.creditHoldFreedInBackground = true;
      }
      (entry.creditHoldFreedBy ??= new Set()).add(userMessageId);
      this.freeCreditHold(target, entry);
    };
  }

  private personWaitsNext(entry: ChatQueueEntry): boolean {
    const next = entry.queue[this.nextDispatchableRowIndex(entry)];
    return next
      ? isSentByPerson(next.request)
      : entry.queue.some(({ request }) => isSentByPerson(request));
  }

  public noteDirectTurnCompleted(target: ChatQueueTarget): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    delete entry.creditHoldFreedInBackground;
    if (entry.creditHold) this.freeCreditHold(target, entry);
  }

  public noteDirectTurnRefused(target: ChatQueueTarget): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return;
    entry.creditRefusals = (entry.creditRefusals ?? 0) + 1;
    if (entry.queue.length === 0) return;
    entry.creditHold = { funded: false };
    this.broadcastBestEffort(target, entry, false);
  }

  private freeCreditHold(target: ChatQueueTarget, entry: ChatQueueEntry): void {
    delete entry.creditHold;
    entry.creditHoldFreedAt = entry.creditRefusals ?? 0;
    this.scheduleDrain(target, entry, 0);
  }

  public watchPress(target: ChatQueueTarget): () => boolean {
    const key = chatQueueKey(target);
    const pressed = this.entries.get(key);
    const refusals = pressed?.creditRefusals;
    const stops = pressed?.personStops;
    return () => {
      const entry = this.entries.get(key);
      return entry?.creditRefusals === refusals && entry?.personStops === stops;
    };
  }

  public refreshRestartHold(target: ChatQueueTarget): void {
    const key = chatQueueKey(target);
    const existingEntry = this.entries.get(key);
    if (
      existingEntry?.frozenForDeletion === true ||
      existingEntry?.discardedForDeletion === true
    ) {
      return;
    }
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
          this.#warn(
            '[chat-queue] Could not refresh native background-work restart hold:',
            error,
          );
          restartHeld = false;
        }
        if (state.revision !== revision) continue;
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
      this.#warn(
        '[chat-queue] Could not refresh native background-work restart hold:',
        error,
      );
    } finally {
      if (this.restartHoldRefreshes.get(key) === state)
        this.restartHoldRefreshes.delete(key);
    }
  }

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

  public notePersonStop(target: ChatQueueTarget, userMessageId?: string): void {
    const entry = this.entries.get(chatQueueKey(target));
    const running = entry?.activeTurnUserMessageId;
    if (!entry) return;
    if (
      userMessageId !== undefined &&
      running !== undefined &&
      running !== userMessageId
    )
      return;
    entry.personStops = (entry.personStops ?? 0) + 1;
    this.invalidatePendingInputOperations(target);
  }

  public invalidatePendingInputOperations(target: ChatQueueTarget): void {
    const key = chatQueueKey(target);
    const entry = this.getOrCreateEntry(target);
    entry.operationEpoch = (entry.operationEpoch ?? 0) + 1;
    delete entry.revivalLeaseRootId;
    delete entry.revivalTerminalReleaseRootId;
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
    canCommit?: ChatPairingCheck,
    typed?: TypedSteer,
  ): Promise<ChatQueueSteerResult> {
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
    for (
      let pending = this.pendingGuardedSave(target);
      pending;
      pending = this.pendingGuardedSave(target)
    )
      await pending;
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
    const before = entry.queue.map(({ id }) => id);
    entry.queue.splice(current, 1);
    entry.steerPreclaimRow = { message, index: current };
    (entry.reservedRowIds ??= new Set()).add(message.id);
    const releaseRow = (): void => {
      entry.reservedRowIds?.delete(message.id);
      entry.persistedInputIds.add(message.id);
    };
    this.clearBackgroundWorkHold(entry, message.id);
    let claimed = false;
    let restoredDurably = false;
    let suppressDrain = false;
    try {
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
          this.releaseRecoveryGuard(entry, recoveryGuard);
          this.finishRecoveryWait(entry, wait);
          this.broadcastBestEffort(target, entry, true, releaseRow);
        },
        message.origin,
        'restore',
        {
          actor: canCommit,
          row: message.canCommit,
          ...(isHeldRemoteRow(message) && { held: true as const }),
        },
        message.id,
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
          assertChatPairingAuthorized(canCommit);
          this.clearExternalRetryPark(entry, message.id);
          return receipt.agentSteeringActor ? 'requeued' : 'applied';
        }
        if (hasOrdinarySteerFallback(error)) {
          suppressDrain = true;
          return 'busy';
        }
      } else if (
        returnedToQueue(error) &&
        this.entries.get(chatQueueKey(target)) === entry &&
        entry.discardedForDeletion !== true &&
        !entry.queue.includes(message)
      ) {
        const place = returnedPlace(
          before,
          message.id,
          entry.queue.map(({ id }) => id),
        );
        this.insertQueuedMessage(entry, message, place);
        restoredDurably = true;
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
        ...(options?.rowRevision !== undefined
          ? { rowRevision: options.rowRevision }
          : {}),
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
      ahead?: ReadonlySet<string>;
      ordinaryOnly?: boolean;
      creditRefused?: boolean;
      revision?: number;
    },
  ): void {
    assertValidQueueDispatchOptions({ requiredAccountProxyConnectionId });
    const entry = this.getOrCreateEntry(request);
    const pause = this.authenticationPauseOf(request, authenticationAttemptId);
    if (pause !== undefined) entry.authenticationPause = pause;
    if (
      options?.creditRefused &&
      !entry.creditHold &&
      entry.creditHoldFreedAt !== (entry.creditRefusals ?? 0)
    )
      entry.creditHold = { funded: false };
    if (
      entry.persistedInputIds.has(rowId) ||
      entry.reservedRowIds?.has(rowId) === true ||
      entry.dispatching?.id === rowId ||
      entry.queue.some((message) => message.id === rowId) ||
      (this.holdsHostDelivery(request) &&
        (entry.retiredHostDeliveries?.has(request.userMessageId) === true ||
          (entry.hostDeliveryLocks?.get(request.userMessageId)?.size ?? 0) > 0))
    )
      return;
    entry.persistedInputIds.add(rowId);
    const creditRefused =
      options?.creditRefused === true &&
      entry.dispatching?.request.userMessageId !== request.userMessageId &&
      !entry.queue.some(
        (message) => message.request.userMessageId === request.userMessageId,
      );
    const firstBehind = options?.ahead
      ? entry.queue.findIndex((message) => options.ahead?.has(message.id))
      : -1;
    this.insertQueuedMessage(
      entry,
      {
        id: rowId,
        request,
        origin,
        enqueuedAtMs,
        ...(options?.ordinaryOnly === true ? { ordinaryOnly: true } : {}),
        ...(creditRefused ? { creditRefused: true } : {}),
        ...(request.remoteInput === true &&
        this.#dependencies.isLiveRemoteRow?.(rowId) !== true
          ? { heldRemote: true }
          : {}),
        ...(requiredAccountProxyConnectionId !== undefined
          ? { requiredAccountProxyConnectionId }
          : {}),
        ...(options?.revision !== undefined &&
        Number.isSafeInteger(options.revision) &&
        options.revision > 1
          ? { revision: options.revision }
          : {}),
      },
      options?.atHead ? 0 : firstBehind < 0 ? undefined : firstBehind,
    );
    if (options?.ordinaryOnly !== true && steersAsGenerated(request))
      this.markSteeringEligibility(entry);
    if (authenticationAttemptId && entry.authenticationPause === undefined)
      this.drainAfterAuthenticationPause(request, entry);
  }

  private waitForLaunch(
    entry: ChatQueueEntry,
    message: HostQueuedMessage,
    reason: QueueLaunchWait,
    leastMs = 0,
  ): void {
    if (entry.wokenWhileDispatching?.has(reason)) {
      delete message.launchRetryMs;
      this.scheduleDrain(entry.target, entry, 0);
      return;
    }
    const wait = { reason };
    message.launchWait = wait;
    message.launchRetryMs = Math.max(
      leastMs,
      Math.min((message.launchRetryMs ?? 250) * 2, 30_000),
    );
    this.#dependencies.schedule(() => {
      const waiting = entry.queue.find((row) => row.launchWait === wait);
      if (!waiting || this.entries.get(chatQueueKey(entry.target)) !== entry)
        return;
      delete waiting.launchWait;
      this.scheduleDrain(entry.target, entry, 0);
    }, message.launchRetryMs);
  }

  public wakeLaunchWaits(
    reason: QueueLaunchWait,
    target?: ChatQueueTarget,
  ): void {
    for (const entry of this.entries.values()) {
      if (target && chatQueueKey(entry.target) !== chatQueueKey(target))
        continue;
      const { dispatching } = entry;
      if (dispatching) (entry.wokenWhileDispatching ??= new Set()).add(reason);
      for (const row of dispatching
        ? [dispatching, ...entry.queue]
        : entry.queue) {
        if (row.launchWait?.reason !== reason) continue;
        delete row.launchWait;
        delete row.launchRetryMs;
        this.scheduleDrain(entry.target, entry, 0);
      }
    }
  }

  public bindRemotePairing(
    target: ChatQueueTarget,
    rowId: string,
    messageId: string,
    check: () => Promise<RemotePairingDecision>,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    const message = entry?.queue.find(
      (row) => row.id === rowId && row.request.userMessageId === messageId,
    );
    if (!entry || !message?.heldRemote || !message.request.remoteInput) return;
    message.checkRemotePairing = check;
    delete message.heldRemote;
    this.scheduleDrain(target, entry, 0);
  }

  public async setEditLock(
    target: ChatQueueTarget,
    entryId: string,
    locked: boolean,
    acquisitionId?: string,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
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
    if (
      !locked &&
      (canCommit !== undefined || holdOwner !== undefined) &&
      !this.holds(message, holdOwner)
    )
      return 'applied';
    if (entry.recoveryInFlight)
      throw new Error('Another message operation is in progress');
    if (locked && isStaleEntry(message, guard)) return 'conflict';
    if (
      locked &&
      canCommit &&
      (carriesAutomationGrant(message.request.automationDispatch) ||
        agentSentRow(message.request))
    )
      throw remoteEditRefused();
    if (locked && this.isEffectivelyLocked(message)) {
      const repeats = (): boolean =>
        acquisitionId !== undefined &&
        this.editLockOwners.get(message) === acquisitionId &&
        ((canCommit === undefined && holdOwner === undefined) ||
          this.holds(message, holdOwner));
      if (repeats()) {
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
            this.proposedQueue(entry, () => {
              if (locked) return;
              const unlocked: HostQueuedMessage = { ...message };
              delete unlocked.editLocked;
              entry.queue[entry.queue.indexOf(message)] = unlocked;
              this.consolidateNextWatcherRow(entry, unlocked);
            }),
            'edit-lease',
            canCommit,
            () => {
              const live = entry.queue.find(
                (candidate) => candidate.id === entryId,
              );
              if (live && this.holdSaves.get(attempt)?.closed !== true)
                applyLock(live);
            },
          )
        : this.broadcast(target, entry, 'edit-lease');
      if (locked && persistence) this.editLockSaves.set(message, persistence);
      if (persistence) await persistence;
    } catch (error) {
      if (!canCommit) {
        if (locked && this.editLockAttempts.get(message) === attempt) {
          this.editLockAttempts.delete(message);
          this.editLockOwners.delete(message);
          delete message.editLockOwner;
          delete message.editLocked;
          if (
            this.entries.get(chatQueueKey(target)) === entry &&
            this.getTurnPhase(target, entry) !== 'foreground' &&
            entry.queue.includes(message) &&
            this.mayDrainAfterEdit(entry, message.id)
          ) {
            const only = this.onlyAfterEdit(entry, message.id);
            if (only === undefined) this.scheduleDrain(target, entry, 0);
            else void this.drain(target, entry, undefined, only);
          }
        }
        undoConsolidation?.();
        this.broadcastBestEffort(target, entry, true, undefined, 'edit-lease');
      }
      throw error;
    } finally {
      this.holdSaves.delete(attempt);
    }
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
      this.mayDrainAfterEdit(entry, message.id)
    ) {
      await this.drain(
        target,
        entry,
        undefined,
        this.onlyAfterEdit(entry, message.id),
      );
    }
    if (!locked) this.markSteeringEligibility(entry);
    return 'applied';
  }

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

  private holds(
    row: HostQueuedMessage,
    holdOwner: string | undefined,
  ): boolean {
    return holdOwner !== undefined && row.editLockOwner === holdOwner;
  }

  public async releaseRemoteHolds(holdOwner: string): Promise<void> {
    this.liveHoldOwners.delete(holdOwner);
    for (const save of this.holdSaves.values())
      if (save.owner === holdOwner) save.closed = true;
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
    const previousMoves = message.movedFrom;
    message.watcherParts = combinedParts;
    message.request = combinedWatcherRequest(message.request, combinedParts);
    noteMovedMessages(message, next);
    entry.queue.splice(index + 1, 1);
    return (): void => {
      noteMovedMessages(next, message);
      if (previousMoves) message.movedFrom = previousMoves;
      else delete message.movedFrom;
      message.request = previousRequest;
      if (previousParts) message.watcherParts = previousParts;
      else delete message.watcherParts;
      entry.queue.splice(Math.min(index + 1, entry.queue.length), 0, next);
    };
  }

  public notePluginSelectionsSent(
    target: ChatQueueTarget,
    userMessageId: string,
    pluginSelections: ChatSendMessageRequest['pluginSelections'] | null,
    deferredToolsAllowed: ChatSendMessageRequest['deferredToolsAllowed'],
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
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
      this.wakeRecoveryWaiters(entry);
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
      this.clearStallCheckTimer(entry);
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
          this.wakeRecoveryWaiters(entry);
          this.finishWithdrawal(entry);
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
        this.#dependencies.onRowsChanged?.();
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
          const releasesGate =
            options?.sessionsDestroyed === true &&
            !this.awaitsLiveDispatchStart(target, entry);
          if (releasesGate) this.retireTurnGate(entry);
          if (options?.sessionsDestroyed === true) {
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

  public resetForTests(): void {
    this.entries.forEach((entry) => {
      this.wakeRecoveryWaiters(entry);
      this.finishWithdrawal(entry, stopWriteFailure());
      if (entry.drainTimer) clearTimeout(entry.drainTimer);
      this.clearGateReconciliationTimer(entry);
      this.clearStallCheckTimer(entry);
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
    this.memoryReleaseAwaitingStartup = false;
  }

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

  public async recoveredAdmittedUserMessageIds(
    target: ChatQueueTarget,
  ): Promise<ReadonlySet<string>> {
    await this.#dependencies.recoverHostRuntime?.(target);
    return this.admittedUserMessageIds(target);
  }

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

  public releaseCancelledPreparation(
    target: ChatQueueTarget,
    userMessageId: string,
  ): void {
    const entry = this.entries.get(chatQueueKey(target));
    if (
      !entry?.dispatchInFlight ||
      entry.activeTurnUserMessageId !== userMessageId
    )
      return;
    entry.stopReleases = (entry.stopReleases ?? 0) + 1;
    if (entry.dispatching?.request.userMessageId === userMessageId)
      delete entry.dispatching;
    this.onTurnTerminal(target, 'cancelled', userMessageId);
  }

  public dispatchingUserMessageId(target: ChatQueueTarget): string | undefined {
    const entry = this.entries.get(chatQueueKey(target));
    return entry?.dispatchInFlight ? entry.activeTurnUserMessageId : undefined;
  }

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

  private markAutomationInput(
    entry: ChatQueueEntry,
    request: ChatSendMessageRequest,
  ): void {
    if (entry.activeTurnUserMessageId !== request.userMessageId) return;
    if (this.#dependencies.isAutomationRunInput?.(request))
      entry.automationInputId = request.userMessageId;
    else delete entry.automationInputId;
  }

  private dispatchWithAutomationOrigin(
    entry: ChatQueueEntry,
    request: ChatSendMessageRequest,
    dispatch: () => ReturnType<ChatQueueServiceDependencies['dispatch']>,
  ): ReturnType<ChatQueueServiceDependencies['dispatch']> {
    this.markAutomationInput(entry, request);
    return dispatch();
  }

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

  public hasForegroundOwner(target: ChatQueueTarget): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    return this.getTurnPhase(target, entry) === 'foreground';
  }

  public hasNothingAhead(
    target: ChatQueueTarget,
    userMessageId: string,
  ): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return true;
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

  public isNextToStart(
    target: ChatQueueTarget,
    userMessageId: string,
  ): boolean {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return false;
    if (entry.dispatchInFlight)
      return entry.activeTurnUserMessageId === userMessageId;
    return (
      this.foregroundDrainGuard(target, entry) === undefined &&
      entry.queue[this.nextDispatchableRowIndex(entry)]?.request
        .userMessageId === userMessageId
    );
  }

  public forgetStoppedRow(target: ChatQueueTarget, entryId: string): void {
    const entry = this.entries.get(chatQueueKey(target));
    const index = entry?.queue.findIndex(({ id }) => id === entryId) ?? -1;
    if (!entry || index < 0) return;
    const [message] = entry.queue.splice(index, 1);
    if (!message) return;
    this.releaseWatcherAuthority(message.request);
    this.committedMessageFallbackRetries.delete(
      chatQueueRowKey(target, message.id),
    );
    this.clearBackgroundWorkHold(entry, message.id);
    if (entry.queue.length === 0) {
      delete entry.creditHold;
      delete entry.creditHoldFreedInBackground;
    }
    this.clearExternalRetryPark(entry, message.id);
    this.markSteeringEligibility(entry);
    this.broadcastBestEffort(target, entry, true, undefined, 'edit-lease');
    if (this.getTurnPhase(target, entry) !== 'foreground')
      void this.drain(target, entry);
  }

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

  public async withdrawQueuedUserMessage(
    target: ChatQueueTarget,
    userMessageId: string,
  ): Promise<ChatQueueMutationResult> {
    const key = chatQueueKey(target);
    const entry = this.entries.get(key);
    const queued = entry?.queue.find(
      (message) => message.request.userMessageId === userMessageId,
    );
    if (!entry || !queued) return 'not_found';
    const deadline = Date.now() + STOP_WRITE_TIMEOUT_MS;
    while (
      this.entries.get(key) === entry &&
      entry.queue.includes(queued) &&
      queued.request.userMessageId === userMessageId
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw stopWriteFailure();
      const cancellation = this.cancel(
        target,
        queued.id,
        undefined,
        undefined,
        undefined,
        true,
      );
      const result = await new Promise<ChatQueueMutationResult>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(stopWriteFailure()), remaining);
          void cancellation.then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (error: unknown) => {
              clearTimeout(timer);
              reject(error instanceof Error ? error : stopWriteFailure());
            },
          );
        },
      );
      if (result !== 'busy') return result;
      if (this.entries.get(key) !== entry) return 'not_found';
      if (entry.recoveryInFlight)
        await this.waitForRecovery(entry, undefined, deadline);
    }
    return 'not_found';
  }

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
    if (this.ownership?.isBound()) this.subscribeToOwnership(this.ownership);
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
      } catch {}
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
    place?: RestartPlace,
    onlyRow?: string,
    retryHold?: ChatQueueEntry['senderHold'],
  ): Promise<void> {
    if (onlyRow !== undefined && entry.drainInFlight === true) return;
    if (this.startupDrainHeld) return;
    const retiredReason = this.#dependencies.retiredChatScopeReason?.(
      target.projectId,
      target.worktreeId,
    );
    if (retiredReason != null) {
      await this.drainRetiredScope(target, entry, retiredReason);
      return;
    }
    if (entry.creditHold) {
      if (this.#dependencies.pressReleasesCreditHold) return;
      await this.refreshCreditHold(entry);
      if (this.entries.get(chatQueueKey(target)) !== entry) return;
      if (entry.creditHold?.funded === true) {
        delete entry.creditHold;
        this.broadcastBestEffort(target, entry, false);
      } else if (entry.creditHold) {
        if (entry.queue.length > 0) this.scheduleDrain(target, entry, 5000);
        return;
      }
    }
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
    let releasePreparation: (() => void) | undefined;
    let checked: (() => void) | undefined;
    try {
      checked = this.#dependencies.onDrain?.(target);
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
      if (entry.queue.length === 0) {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      const holdMs =
        this.#dependencies.drainHoldMs &&
        (await this.#dependencies.drainHoldMs(target));
      if (holdMs === 'stopped') {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      if (holdMs !== undefined) {
        if (
          onlyRow === undefined &&
          !place?.signal.aborted &&
          this.entries.get(chatQueueKey(target)) === entry &&
          (!retryHold || entry.senderHold === retryHold)
        )
          this.scheduleDrain(target, entry, holdMs, retryHold);
        return;
      }
      if (
        this.#dependencies.holdQueuedReply &&
        this.nextDispatchableRowIndex(entry) >= 0
      )
        releasePreparation = this.#dependencies.holdQueuedReply();
      const start = this.#dependencies.selectAfterSenderHold
        ? this.nextDispatchableRowIndex(entry)
        : -1;
      const before = start >= 0 ? entry.queue.slice(start) : undefined;
      const revisions = before?.map(({ revision }) => revision) ?? [];
      const selection =
        before && this.#dependencies.selectAfterSenderHold?.(target, before);
      let selected = selection && (await selection);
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
      if (before && selected && 'rowId' in selected) {
        selected = await this.#dependencies.selectAfterSenderHold?.(
          target,
          before,
        );
        if (this.entries.get(chatQueueKey(target)) !== entry) return;
      }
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
      const first = this.nextDispatchableRowIndex(entry);
      if (
        this.#dependencies.selectAfterSenderHold &&
        (first !== start ||
          (before &&
            (before.length !== entry.queue.length - first ||
              before.some(
                (row, i) =>
                  row !== entry.queue[first + i] ||
                  row.revision !== revisions[i],
              ))))
      ) {
        if (onlyRow === undefined) this.scheduleDrain(target, entry, 0);
        return;
      }
      if (place?.signal.aborted) return;
      const previous = entry.senderHold;
      const head = entry.queue[first];
      if (
        entry.creditHoldFreedInBackground &&
        selected &&
        'rowId' in selected &&
        selected.rowId !== head?.id
      )
        selected = { retry: this.#dependencies.offersServed === true };
      if (selected && 'retry' in selected) {
        if (!selected.retry || !head) {
          delete entry.senderHold;
          this.#dependencies.onNoDispatch?.(target);
          return;
        }
        const delay = previous?.id === head.id ? previous.delayMs : 1000;
        entry.senderHold = {
          id: head.id,
          delayMs: Math.min(delay * 2, 30_000),
          ...(selected.heldByChat && { heldByChat: true as const }),
        };
        if (
          previous?.id !== head.id ||
          previous.heldByChat !== selected.heldByChat
        )
          this.broadcastBestEffort(target, entry, false);
        const hold = entry.senderHold;
        this.scheduleDrain(target, entry, delay, hold);
        if (entry.drainTimer !== undefined) {
          const retry =
            this.#dependencies.onSenderHold?.(target) ??
            (previous?.id === head.id ? previous.retry : undefined);
          if (retry) hold.retry = retry;
        }
        return;
      }
      const index =
        selected === undefined
          ? first
          : entry.queue.findIndex(({ id }) => id === selected.rowId);
      const message = entry.queue[index];
      if (!message) {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      if (this.isMemoryHeld() && message.runNowGrant === undefined) {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      if (onlyRow !== undefined && message.id !== onlyRow) {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      if (
        selected &&
        (index < first ||
          (index > first && !this.letsPass(head)) ||
          entry.queue
            .slice(first, index + 1)
            .some(
              (row) =>
                !this.dispatchable(entry, row) ||
                row.launchWait !== undefined ||
                this.isEffectivelyLocked(row) ||
                entry.externalRetryParked === row.id,
            ))
      ) {
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
      if (
        entry.creditHoldFreedInBackground &&
        isSentByPerson(message.request)
      ) {
        entry.creditHold = { funded: false };
        this.broadcastBestEffort(target, entry, false);
        this.#dependencies.onNoDispatch?.(target);
        return;
      }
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
            if (onlyRow === undefined) this.scheduleDrain(target, entry, 1000);
            return;
          }
        } catch {}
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
          if (onlyRow === undefined) this.scheduleDrain(target, entry, 0);
          return;
        }
      }
      const grantCheck = message.runNowGrant?.controllerCheck;
      if (grantCheck?.confirm) {
        await grantCheck.confirm();
        if (
          this.entries.get(chatQueueKey(target)) !== entry ||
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
        if (this.isMemoryHeld()) {
          this.broadcastBestEffort(target, entry);
          return;
        }
      }
      if (this.isEffectivelyLocked(message)) return;
      const guarded = entry.guardedSave;
      if (guarded) {
        if (onlyRow !== undefined) return;
        void guarded.then(() => {
          if (this.entries.get(chatQueueKey(target)) === entry)
            this.scheduleDrain(target, entry, 0);
        });
        return;
      }
      if (place?.signal.aborted) return;
      place?.begin();
      delete entry.senderHold;
      this.clearAllDrainDeclines(entry);
      const restoreIndex = captureRestoreIndex(entry, index);
      const mayClaim =
        selected && 'rowId' in selected && selected.mayClaim
          ? this.claimCheckOver(
              target,
              entry,
              entry.queue.slice(first, index),
              revisions,
              selected.mayClaim,
            )
          : undefined;
      const [dequeued] = entry.queue.splice(index, 1);
      if (!dequeued) {
        this.broadcastBestEffort(target, entry);
        return;
      }
      const runNowCheck = dequeued.runNowGrant?.controllerCheck;
      const over = place ? undefined : this.#dependencies.onDequeue?.(target);
      const launch = this.beginRowLaunch(entry, dequeued);
      try {
        await this.dispatchDequeued(
          dequeued,
          entry,
          (): void => {
            if (place) place.restoring();
            else over?.();
            this.insertQueuedMessage(entry, dequeued, restoreIndex());
          },
          undefined,
          undefined,
          runNowCheck
            ? { canCommit: runNowCheck, undo: (): void => undefined }
            : undefined,
          undefined,
          mayClaim,
        );
      } catch {
      } finally {
        launch.end();
        over?.();
      }
    } finally {
      try {
        const drainRequested = entry.drainRequested === true;
        delete entry.drainRequested;
        delete entry.drainInFlight;
        if (drainRequested) {
          if (entry.queue.length > 0) this.scheduleDrain(target, entry, 0);
          else this.#dependencies.onNoDispatch?.(target);
        }
      } finally {
        releasePreparation?.();
        checked?.();
      }
    }
  }

  private beginRowLaunch(
    entry: ChatQueueEntry,
    row: HostQueuedMessage,
  ): RowLaunch {
    let settle: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const launches = (entry.rowLaunches ??= new Map<string, RowLaunch>());
    const launch: RowLaunch = {
      row,
      ended,
      end: () => {
        if (launches.get(row.id) === launch) launches.delete(row.id);
        settle();
        this.#dependencies.onRowsChanged?.();
      },
    };
    launches.set(row.id, launch);
    return launch;
  }

  private visibleRowLaunch(
    target: ChatQueueTarget,
    entryId: string,
    canCommit: ChatPairingCheck | undefined,
  ): RowLaunch | undefined {
    const launch = this.entries
      .get(chatQueueKey(target))
      ?.rowLaunches?.get(entryId);
    return hiddenFromPairedCaller(launch?.row, canCommit) ? undefined : launch;
  }

  private async waitForRowLaunch(
    target: ChatQueueTarget,
    launch: RowLaunch,
    deadline: number,
  ): Promise<boolean> {
    const entry = this.entries.get(chatQueueKey(target));
    if (!entry) return true;
    if (entry.frozenForDeletion === true || Date.now() >= deadline)
      return false;
    await this.waitForRecovery(entry, launch.ended, deadline).catch(
      () => undefined,
    );
    return true;
  }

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
    const merged = { ...message };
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
      delete row.movedFrom;
      noteMovedMessages(row, merged);
      entry.persistedInputIds.add(row.id);
      return row;
    });
    noteMovedMessages(message, merged);
    entry.queue.splice(index, 1, ...restored);
  }

  private async dispatchDequeued(
    message: HostQueuedMessage,
    entry: ChatQueueEntry,
    restoreRow: (error?: unknown) => void,
    mutation?: ChatQueuePersistenceMutation,
    acceptanceReceipt?: ChatQueueCommandResult,
    actor?: {
      readonly canCommit: ChatPairingCheck;
      readonly undo: () => void;
    },
    onDequeueCommit?: () => void,
    mayClaim?: SenderClaimCheck,
  ): Promise<ChatQueueDispatchResult> {
    let returned = false;
    const restore = (error?: unknown): void => {
      restoreRow(error);
      returned = true;
    };
    if (entry.reservation) {
      restore();
      return 'restored';
    }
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
      if (entry.queue.length > 0) this.scheduleDrain(message.request, entry, 0);
      return 'refused';
    }
    let actorRefused = false;
    const rowCheck = message.canCommit;
    const actorCheck: ChatPairingCheck | undefined = actor
      ? Object.assign(
          (): boolean => {
            if (rowCheck?.() === false) return false;
            if (actor.canCommit()) return true;
            actorRefused = true;
            return false;
          },
          actor.canCommit.confirm && { confirm: actor.canCommit.confirm },
        )
      : undefined;
    const canDispatch: ChatPairingCheck | undefined =
      rowCheck && actorCheck
        ? (): boolean => rowCheck() && actorCheck()
        : (rowCheck ?? actorCheck);
    let providerDispatchStarted = false;
    let dispatchSucceeded = false;
    let stoppedRestore = false;
    let waitsForExternalRetryTrigger = false;
    const dispatchOwner = Symbol('chat-queue-dispatch');
    let handedOff = false;
    let handoffReported: boolean | undefined;
    const stopReleasesAtStart = entry.stopReleases ?? 0;
    this.endQueueStall(entry);
    entry.reservation = { kind: 'dispatch', owner: dispatchOwner };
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
    this.markAutomationInput(entry, message.request);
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
    delete entry.wokenWhileDispatching;
    const preparation = this.#dependencies.beginTurnPreparation?.(
      message.request,
    );
    this.trackWithdrawal(entry, preparation, message.request, () => true);
    try {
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
      if (this.entries.get(chatQueueKey(message.request)) !== entry) {
        this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      if (isTurnPreparationCancelled(preparation))
        throw new Error('Stopped during queue removal');
      if (
        entry.authenticationPause !== undefined ||
        entry.worktreeSetupHold !== undefined ||
        entry.frozenForDeletion === true
      ) {
        this.releaseTurnGate(entry);
        delete entry.dispatching;
        restore();
        this.broadcastBestEffort(message.request, entry);
        return 'restored';
      }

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
      const committed =
        isGeneratedInputRequest(message.request) ||
        message.request.turnOverride?.pluginSelections !== undefined
          ? undefined
          : await this.#dependencies.readCommittedPluginSelections?.(
              message.request,
            );
      const phone = message.checkRemotePairing;
      const pairing: { decision?: RemotePairingDecision } = {};
      const checkPairing = async (): Promise<boolean> => {
        if (!phone) return true;
        if (pairing.decision && pairing.decision !== 'paired') return false;
        pairing.decision = await phone().catch(() => 'unavailable' as const);
        return pairing.decision === 'paired';
      };
      const settlePairing = (): void => {
        if (pairing.decision === 'revoked')
          throw new ChatSendAuthorizationRevokedError();
        if (pairing.decision === 'unknown_connection')
          this.holdForRunNow(message);
        else if (pairing.decision === 'unavailable')
          this.waitForLaunch(entry, message, 'pairing_unavailable');
      };
      if (
        phone &&
        !(await checkPairing()) &&
        !isTurnPreparationCancelled(preparation)
      ) {
        settlePairing();
        this.releaseTurnGate(entry);
        delete entry.dispatching;
        restore();
        await this.persistRestoredQueueUntilDurable(message.request, entry);
        return 'restored';
      }
      if (isTurnPreparationCancelled(preparation))
        throw new Error('Stopped before the send reached the provider');
      const authorization = this.registerDispatchOwner(
        message.request,
        entry,
        dispatchOwner,
        message.request.userMessageId,
        canDispatch,
        undefined,
        beforeCommit,
      );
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
      const dispatchOptions = {
        waitForLaunch: (reason: QueueLaunchWait, leastMs?: number): void =>
          this.waitForLaunch(entry, message, reason, leastMs),
        ...(phone && { checkRemotePairing: checkPairing }),
        requiredAccountProxyConnectionId:
          message.requiredAccountProxyConnectionId,
        ...(message.creditRefused === true
          ? { creditRetryAttemptId: this.#dependencies.createId() }
          : {}),
        ...(acceptanceReceipt ? { acceptanceReceipt } : {}),
        ...(beforeCommit ? { beforeCommit } : {}),
        isStopped: (): boolean => isTurnPreparationCancelled(preparation),
        ...(mayClaim && { mayClaim }),
        ...(mutation?.type === 'force' && { runNow: true as const }),
        reportHandoff: (reported: boolean): void => {
          handoffReported = reported;
          if (preparation && reported) preparation.handedOff = true;
          if (reported) entry.rowLaunches?.get(message.id)?.end();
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
      if (
        outcome &&
        outcome.kind === 'parked' &&
        isTurnPreparationCancelled(preparation)
      )
        throw new Error('Stopped before queue hand-back');
      const applied =
        !outcome ||
        (await this.applyDispatchOutcome(
          message.request,
          entry,
          dispatchOwner,
          outcome,
          authorization,
          async (committedRowId, rowUnsaved): Promise<void> => {
            delete entry.dispatching;
            delete message.payerRefused;
            settlePairing();
            restore();
            if (committedRowId !== undefined && !rowUnsaved) return;
            const persistence = this.broadcast(message.request, entry);
            if (persistence) await persistence;
          },
        ));
      handedOff = applied !== false;
      if (handedOff) this.markDispatchHandedOff(entry, dispatchOwner);
      if (applied === 'held') return 'restored';
      const refused = Boolean(outcome && outcome.kind === 'refused');
      if (!handedOff && !refused) return 'restored';
      const currentEntry = this.entries.get(chatQueueKey(message.request));
      if (
        isTurnPreparationCancelled(preparation) &&
        currentEntry === entry &&
        currentEntry.frozenForDeletion !== true &&
        currentEntry.discardedForDeletion !== true
      ) {
        if ((entry.stopReleases ?? 0) === stopReleasesAtStart) {
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        }
        await this.settleCancelledHandoffUntilDurable(
          message.request,
          entry,
          message.request.userMessageId,
        );
        this.removeDispatchOwners(message.request, entry, {
          token: dispatchOwner,
        });
      }
      if (refused) return 'refused';
      dispatchSucceeded = true;
      this.watcherDispatchSucceeded(message.request, entry);
      this.clearExternalRetryPark(entry, message.id);
      this.committedMessageFallbackRetries.delete(
        chatQueueRowKey(message.request, message.id),
      );
      return handoffReported === false ||
        (handoffReported === undefined &&
          isTurnPreparationCancelled(preparation))
        ? 'cancelled'
        : 'handed-off';
    } catch (error) {
      delete entry.dispatching;
      if (entry.reservation?.owner === dispatchOwner) {
        delete entry.reservation;
        if (
          entry.queueGateSource === 'queued-dispatch' &&
          entry.activeTurnUserMessageId === message.request.userMessageId
        )
          this.releaseTurnGate(entry);
      }
      if (this.entries.get(chatQueueKey(message.request)) !== entry) {
        if (!returned && handoffReported !== true)
          this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      if (
        handoffReported !== true &&
        isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true
      ) {
        returned = false;
        this.retireStoppedRow(entry, message);
        const revoked =
          error instanceof ChatSendAuthorizationRevokedError && actorRefused;
        if (revoked) actor?.undo();
        await this.settleStoppedDispatch(
          message.request,
          entry,
          dispatchOwner,
          stopReleasesAtStart,
        );
        if (revoked) throw error;
        return 'cancelled';
      }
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
          if (isTurnPreparationCancelled(preparation)) {
            await this.settleStoppedDispatch(
              message.request,
              entry,
              dispatchOwner,
              stopReleasesAtStart,
            );
            return 'cancelled';
          }
          restore();
          await this.persistRestoredQueueUntilDurable(message.request, entry);
          this.scheduleDrain(message.request, entry, 1000);
          return 'restored';
        }
        await this.persistRestoredQueueUntilDurable(message.request, entry, {
          type: 'cancel',
          request: message.request,
          agentSendRefusalCode: contextError.code,
          lastErrorMessage: contextError.message,
        });
        this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      if (
        error instanceof ChatSendAuthorizationRevokedError &&
        actorRefused &&
        entry.discardedForDeletion !== true
      ) {
        actor?.undo();
        restore();
        await this.persistRestoredQueueUntilDurable(message.request, entry);
        throw error;
      }
      if (
        error instanceof ChatSendAuthorizationRevokedError &&
        (message.canCommit !== undefined ||
          message.checkRemotePairing !== undefined) &&
        entry.discardedForDeletion !== true
      ) {
        await this.endRevokedRow(entry, message, error.message);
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
      const refusedByBackgroundWork =
        handoffReported !== true &&
        this.#dependencies.isTurnHeldForBackgroundWorkError?.(error) === true;
      const retiredChatScope =
        this.#dependencies.isRetiredChatScopeError?.(error) === true;
      const refusedByGateway =
        this.#dependencies.isModelGatewayRefusal?.(error) ?? false;
      const refusedByBackgroundService =
        this.#dependencies.isBackgroundServiceNotRunning?.(error);
      const refusedBySettingsHost =
        this.#dependencies.isTaskChatSettingsUnserved?.(error) === true;
      const refusedByLostSession =
        this.#dependencies.isChatSessionLost?.(error) === true;
      waitsForExternalRetryTrigger =
        refusedByLostSession ||
        refusedByAuthPreflight ||
        refusedByGateway ||
        refusedByBackgroundService ||
        refusedBySettingsHost ||
        refusedByBackgroundWork;
      let shouldRestore =
        (!providerDispatchStarted ||
          waitsForExternalRetryTrigger ||
          this.#dependencies.isChatScopeDeletingError?.(error)) &&
        entry.discardedForDeletion !== true;
      let restoredByCommittedMessageFallback = false;
      let keepsUnsentPrompt = false;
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
        } catch {}
        if (!promptCommitted) {
          shouldRestore = true;
          restoredByCommittedMessageFallback = true;
        } else
          keepsUnsentPrompt =
            message.creditRefused !== true &&
            (await this.committedPromptIsUnsent(message.request, preparation));
      }
      if (this.entries.get(chatQueueKey(message.request)) !== entry) {
        if (!providerHasPrompt) this.releaseWatcherAuthority(message.request);
        return 'refused';
      }
      if (!providerHasPrompt && isTurnPreparationCancelled(preparation)) {
        await this.settleStoppedDispatch(
          message.request,
          entry,
          dispatchOwner,
          stopReleasesAtStart,
        );
        return 'cancelled';
      }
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
        this.committedMessageFallbackRetries.delete(
          chatQueueRowKey(message.request, message.id),
        );
      }
      if (this.#dependencies.isPayerRefusal?.(error) === true)
        message.payerRefused = true;
      else delete message.payerRefused;
      if (shouldRestore) {
        restore(error);
        this.#warn(
          refusedByAuthPreflight
            ? '[chat-queue] Retaining queued message refused by the authentication preflight:'
            : refusedByGateway
              ? '[chat-queue] Retaining queued message refused by the organization gateway:'
              : refusedBySettingsHost
                ? '[chat-queue] Retaining queued message whose chat settings another host serves:'
                : refusedByBackgroundWork
                  ? '[chat-queue] Retaining queued message while native background work is live:'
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
        const returnPrompt =
          refusedByBackgroundWork &&
          !canDispatch &&
          !message.creditRefused &&
          !message.request.agentSenderProvenance
            ? { type: 'return-prompt' as const, request: message.request }
            : undefined;
        const restoredRevision = message.revision ?? 1;
        const restorationPersisted = shouldRestore
          ? await this.persistRestoredQueueUntilDurable(
              message.request,
              entry,
              mutation?.type === 'force'
                ? returnPrompt
                : {
                    type: 'dispatch-restore',
                    mutation: returnPrompt,
                    stopped: (): void => {
                      stoppedRestore = true;
                    },
                  },
            )
          : false;
        if (stoppedRestore) {
          this.#dependencies.onStoppedRestore?.(message.id, restoredRevision);
          return 'restored';
        }
        if (!shouldRestore) {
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
          try {
            this.#dependencies.onExternalRetryParked?.(
              message.request,
              message.id,
            );
          } catch (parkError) {
            this.#warn('[chat-queue] A park listener failed:', parkError);
          }
        }
        if (
          restorationPersisted &&
          refusedByBackgroundWork &&
          !waitsForExternalRetryTrigger
        ) {
          this.scheduleDrain(message.request, entry, 0);
        }
        if (
          restorationPersisted &&
          !waitsForExternalRetryTrigger &&
          !refusedByBackgroundWork
        ) {
          this.scheduleDrain(
            message.request,
            entry,
            committedMessageFallbackRetryDelayMs ?? 500,
          );
        }
      }
      throw error;
    } finally {
      delete entry.dispatching;
      let finalized = false;
      try {
        if (
          this.entries.get(chatQueueKey(message.request)) === entry &&
          !handedOff &&
          handoffReported !== true &&
          isTurnPreparationCancelled(preparation)
        ) {
          if (returned) {
            this.retireStoppedRow(entry, message);
            await this.settleStoppedDispatch(
              message.request,
              entry,
              dispatchOwner,
              stopReleasesAtStart,
            );
          }
        }
        if (entry.withdrawalWaiters?.size)
          await this.persistStopSaveUntilDurable(message.request, entry);
        finalized = true;
      } finally {
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        if (!handedOff)
          this.removeDispatchOwners(message.request, entry, {
            token: dispatchOwner,
          });
        this.finishWithdrawal(
          entry,
          !finalized || entry.frozenForDeletion
            ? stopWriteFailure()
            : undefined,
        );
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
          !stoppedRestore &&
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
  }

  private async committedPromptIsUnsent(
    request: ChatSendMessageRequest,
    preparation: { readonly cancelled: boolean } | undefined,
  ): Promise<boolean> {
    return (
      !request.agentSenderProvenance &&
      (await this.knownUnaccepted(request)) &&
      !isTurnPreparationCancelled(preparation)
    );
  }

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

  private async retireKeepingPrompt(
    message: HostQueuedMessage,
    entry: ChatQueueEntry,
    restore: () => void,
    reason: string,
  ): Promise<boolean> {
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
          if (message.canCommit?.() === false && entry.dispatching === message)
            delete entry.dispatching;
          assertChatPairingAuthorized(message.canCommit);
        }),
    );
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
      this.#warn('[chat-queue] Failed to record an unsent prompt:', error);
    }
  }

  private trackWithdrawal(
    entry: ChatQueueEntry,
    preparation: QueuePreparation | undefined,
    request: ChatSendMessageRequest,
    needsWrite: () => boolean,
  ): void {
    if (!preparation) return;
    const releases = entry.stopReleases ?? 0;
    preparation.waitForWithdrawal = (): Promise<void> => {
      if (!needsWrite()) return Promise.resolve();
      const waiters = (entry.withdrawalWaiters ??= new Set());
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: Error): void => {
          clearTimeout(timer);
          waiters.delete(finish);
          if (!error) {
            resolve();
            return;
          }
          if (
            (entry.stopReleases ?? 0) === releases &&
            this.entries.get(chatQueueKey(request)) === entry
          ) {
            if (entry.reservation?.kind === 'stop') delete entry.reservation;
            if (entry.activeTurnUserMessageId === request.userMessageId)
              this.releaseCancelledPreparation(request, request.userMessageId);
            else entry.stopReleases = releases + 1;
          }
          reject(error);
        };
        const timer = setTimeout(
          () => finish(stopWriteFailure()),
          STOP_WRITE_TIMEOUT_MS,
        );
        waiters.add(finish);
      });
    };
  }

  private finishWithdrawal(entry: ChatQueueEntry, error?: Error): void {
    for (const finish of entry.withdrawalWaiters ?? []) finish(error);
    delete entry.withdrawalWaiters;
  }

  private retireStoppedRow(
    entry: ChatQueueEntry,
    row: HostQueuedMessage,
  ): void {
    row.stopped = true;
    const index = entry.queue.findIndex((candidate) => candidate.id === row.id);
    if (index >= 0) entry.queue.splice(index, 1);
    this.clearBackgroundWorkHold(entry, row.id);
    this.clearExternalRetryPark(entry, row.id);
  }

  private async settleStoppedDispatch(
    request: ChatSendMessageRequest,
    entry: ChatQueueEntry,
    dispatchOwner: symbol,
    stopReleasesAtStart: number,
  ): Promise<void> {
    if (
      entry.discardedForDeletion ||
      this.entries.get(chatQueueKey(request)) !== entry
    )
      return;
    if (
      (entry.turnActive || entry.withdrawalWaiters?.size) &&
      (entry.stopReleases ?? 0) === stopReleasesAtStart &&
      (!entry.reservation || entry.reservation.owner === dispatchOwner) &&
      (!entry.turnActive ||
        entry.activeTurnUserMessageId === request.userMessageId)
    )
      entry.reservation = { kind: 'stop', owner: Symbol('chat-queue-stop') };
    await this.settleCancelledHandoffUntilDurable(
      request,
      entry,
      request.userMessageId,
    );
    this.removeDispatchOwners(request, entry, { token: dispatchOwner });
    this.releaseWatcherAuthority(request);
    await this.persistStopSaveUntilDurable(
      request,
      entry,
      request.agentSenderProvenance
        ? {
            type: 'settle-agent-input',
            request,
            reason: 'Stopped before it was sent.',
          }
        : undefined,
    );
    this.finishWithdrawal(
      entry,
      entry.frozenForDeletion ? stopWriteFailure() : undefined,
    );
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
        if (target.agentSenderProvenance)
          await this.#dependencies.withdrawRetainedTerminalAgentInput?.(target);
        return;
      } catch (error) {
        this.finishWithdrawal(entry, stopWriteFailure());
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
    if (
      this.entries.get(chatQueueKey(target)) === entry &&
      entry.frozenForDeletion === true
    )
      (entry.pausedStopSettlements ??= []).push({
        request: { ...target, userMessageId: turnUserMessageId },
        turnSettled,
      });
  }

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
    }
  }

  private async persistRestoredQueueUntilDurable(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation?: ChatQueuePersistenceMutation | DispatchRestore,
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
        this.finishWithdrawal(entry, stopWriteFailure());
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
    hold?: ChatQueueEntry['senderHold'],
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
      if (hold?.retry) {
        hold.retry(async (place) => {
          if (
            this.entries.get(chatQueueKey(target)) === entry &&
            entry.senderHold === hold &&
            entry.drainTimer === undefined
          )
            await this.drain(target, entry, place, undefined, hold);
        });
      } else void this.drain(target, entry);
    }, delayMs);
  }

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
    const stopReleasesAtStart = entry.stopReleases ?? 0;
    const preparation = this.#dependencies.beginTurnPreparation?.(request);
    let returned: HostQueuedMessage | undefined;
    const handBack = async (
      row: HostQueuedMessage,
      prepend = false,
      returnPrompt = false,
    ): Promise<void> => {
      returned = row;
      try {
        await this.enqueueDurably(
          request,
          entry,
          row,
          prepend,
          returnPrompt,
          preparation,
        );
      } catch (error) {
        returned = undefined;
        this.finishWithdrawal(entry, stopWriteFailure());
        throw error;
      }
    };
    let promptPending = beforeImmediateDispatch !== undefined;
    this.trackWithdrawal(
      entry,
      preparation,
      request,
      () => promptPending || returned !== undefined,
    );
    const commitPrompt = async (
      cancelledBeforeDispatch: boolean,
    ): Promise<void> => {
      if (!beforeImmediateDispatch || !promptPending) return;
      try {
        await beforeImmediateDispatch({
          cancelledBeforeDispatch,
          startsTurn: !cancelledBeforeDispatch,
        });
      } catch (error) {
        this.finishWithdrawal(entry, stopWriteFailure());
        throw error;
      }
      promptPending = false;
    };
    try {
      await this.#dependencies.drainProviderEvents?.(request);
      if (this.entries.get(chatQueueKey(request)) !== entry) return;
      if (this.needsOwnershipHydration(request)) {
        await this.hydrateOwnership(request);
        if (this.entries.get(chatQueueKey(request)) !== entry) return;
      }
      if (isTurnPreparationCancelled(preparation)) {
        this.releaseWatcherAuthority(request);
        await commitPrompt(true);
        if ((entry.stopReleases ?? 0) === stopReleasesAtStart) {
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
        await handBack(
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
        if (isTurnPreparationCancelled(preparation)) {
          await commitPrompt(true);
          throw new StoppedBeforeDispatch('Stopped during target setup');
        }
        await handBack({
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
      if (this.entries.get(chatQueueKey(request)) !== entry) {
        this.releaseWatcherAuthority(request);
        return;
      }
      if (isTurnPreparationCancelled(preparation)) {
        await commitPrompt(true);
        throw new StoppedBeforeDispatch('Stopped during send acceptance');
      }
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
        await handBack(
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
        request.agentSent ||
        request.agentSenderProvenance ||
        request.hiddenContext?.kind === 'agent-sender-context'
      )
        await this.#dependencies.revalidateAgentSenderRequest?.(request);
      if (request.watcherFired && request.watcherDeliveryId)
        await this.assertWatcherIngress(request);
      if (isTurnPreparationCancelled(preparation)) {
        await commitPrompt(true);
        throw new StoppedBeforeDispatch(
          'Stopped before the send reached the provider',
        );
      }
      this.startNowOnlySubmissions.delete(request);
      if (beforeImmediateDispatch) await commitPrompt(false);
      if (isTurnPreparationCancelled(preparation))
        throw new StoppedBeforeDispatch('Stopped while committing the prompt');
      const dispatchNow = (): ReturnType<
        ChatQueueServiceDependencies['dispatch']
      > =>
        this.dispatchWithAutomationOrigin(entry, request, () =>
          this.#dependencies.dispatch(
            request,
            origin,
            fromQueue,
            authorization,
            {
              ...withoutPairingCheck(options),
              isStopped: (): boolean => isTurnPreparationCancelled(preparation),
              reportHandoff: (reported: boolean): void => {
                handoffReported = reported;
                if (preparation && reported) preparation.handedOff = true;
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
      if (
        outcome &&
        outcome.kind === 'parked' &&
        isTurnPreparationCancelled(preparation)
      )
        throw new StoppedBeforeDispatch('Stopped before queue hand-back');
      const applied =
        !outcome ||
        (await this.applyDispatchOutcome(
          request,
          entry,
          dispatchOwner,
          outcome,
          authorization,
          async (committedRowId): Promise<void> => {
            returned = {
              id: committedRowId ?? this.#dependencies.createId(),
              request,
              origin,
              enqueuedAtMs: this.#dependencies.now(),
              ...options,
            };
            this.insertQueuedMessage(entry, returned, 0);
            if (committedRowId !== undefined) return;
            const persistence = this.broadcast(request, entry);
            if (persistence) await persistence;
          },
        ));
      handedOff = applied !== false;
      if (handedOff) this.markDispatchHandedOff(entry, dispatchOwner);
      if (applied === 'held') return;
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
        if ((entry.stopReleases ?? 0) === stopReleasesAtStart) {
          entry.reservation = {
            kind: 'stop',
            owner: Symbol('chat-queue-stop'),
          };
        }
        await this.settleCancelledHandoffUntilDurable(
          request,
          entry,
          request.userMessageId,
        );
        this.removeDispatchOwners(request, entry, { token: dispatchOwner });
      }
    } catch (error) {
      if (this.entries.get(chatQueueKey(request)) !== entry) {
        if (!returned && handoffReported !== true)
          this.releaseWatcherAuthority(request);
        throw error;
      }
      if (
        handoffReported !== true &&
        isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true &&
        (error instanceof StoppedBeforeDispatch ||
          (!promptPending &&
            this.#dependencies.isTurnHeldForBackgroundWorkError?.(error)))
      ) {
        if (returned) this.retireStoppedRow(entry, returned);
        returned = undefined;
        await this.settleStoppedDispatch(
          request,
          entry,
          dispatchOwner,
          stopReleasesAtStart,
        );
        return;
      }
      if (isTurnPreparationCancelled(preparation))
        this.finishWithdrawal(entry, stopWriteFailure());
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
        await handBack(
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
      const heldBeforeHandoff =
        handoffReported !== true &&
        this.#dependencies.isTurnHeldForBackgroundWorkError?.(error) === true;
      if (
        heldBeforeHandoff &&
        !isTurnPreparationCancelled(preparation) &&
        entry.discardedForDeletion !== true
      ) {
        if (acquiredTurn && entry.reservation?.kind !== 'stop')
          this.releaseTurnGate(entry);
        const rowId = this.#dependencies.createId();
        await handBack(
          {
            id: rowId,
            request,
            origin,
            enqueuedAtMs: this.#dependencies.now(),
            ...options,
          },
          true,
          !options.canCommit && !request.agentSenderProvenance,
        );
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
          if (isTurnPreparationCancelled(preparation)) {
            await this.settleStoppedDispatch(
              request,
              entry,
              dispatchOwner,
              stopReleasesAtStart,
            );
            return;
          }
          await handBack(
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
      if (acquiredTurn && entry.reservation?.kind !== 'stop') {
        this.releaseTurnGate(entry);
      }
      if (entry.discardedForDeletion !== true) {
        const reason = error instanceof Error ? error.message : String(error);
        const unsent = acquiredTurn && handoffReported !== true;
        if (unsent && request.agentSenderProvenance)
          await this.persistRestoredQueueUntilDurable(request, entry, {
            type: 'settle-agent-input',
            request,
            reason,
          });
        else {
          this.broadcastBestEffort(request, entry);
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
      let finalized = false;
      try {
        if (
          this.entries.get(chatQueueKey(request)) === entry &&
          !handedOff &&
          handoffReported !== true &&
          isTurnPreparationCancelled(preparation)
        ) {
          if (returned) {
            this.retireStoppedRow(entry, returned);
            await commitPrompt(true);
            await this.settleStoppedDispatch(
              request,
              entry,
              dispatchOwner,
              stopReleasesAtStart,
            );
          }
        }
        finalized = true;
      } finally {
        if (entry.reservation?.owner === dispatchOwner)
          delete entry.reservation;
        if (!handedOff)
          this.removeDispatchOwners(request, entry, { token: dispatchOwner });
        this.finishWithdrawal(
          entry,
          !finalized || entry.frozenForDeletion
            ? stopWriteFailure()
            : undefined,
        );
        preparation?.finish();
        entry.dispatchInFlight = false;
        this.retryHeldSteerRestoresWhenFree(entry);
        this.schedulePendingGeneratedSteering(entry);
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

  private acquireRecoveryGuard(
    entry: ChatQueueEntry,
    operation: string,
  ): symbol {
    const owner = Symbol(operation);
    entry.recoveryOwner = owner;
    entry.recoveryInFlight = true;
    return owner;
  }

  private releaseRecoveryGuard(entry: ChatQueueEntry, owner: symbol): void {
    if (entry.recoveryOwner !== owner) return;
    delete entry.recoveryOwner;
    entry.recoveryInFlight = false;
    this.wakeRecoveryWaiters(entry);
  }

  private wakeRecoveryWaiters(entry: ChatQueueEntry): void {
    for (const wake of entry.recoveryWaiters ?? []) wake();
    delete entry.recoveryWaiters;
  }

  private waitForRecovery(
    entry: ChatQueueEntry,
    save?: Promise<void>,
    deadline = Date.now() + STOP_WRITE_TIMEOUT_MS,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiters = (entry.recoveryWaiters ??= new Set());
      const wake = (): void => {
        waiters.delete(wake);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          waiters.delete(wake);
          reject(stopWriteFailure());
        },
        Math.max(0, deadline - Date.now()),
      );
      waiters.add(wake);
      if (save) void save.then(wake, wake);
    });
  }

  private releaseRecoveryReservation(
    entry: ChatQueueEntry,
    recoveryOwner: symbol,
  ): void {
    if (entry.recoveryOwner !== recoveryOwner) return;
    this.releaseRecoveryGuard(entry, recoveryOwner);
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

  private isEffectivelyLocked(row: HostQueuedMessage | undefined): boolean {
    if (row?.editLocked !== true) return false;
    const owner = row.editLockOwner;
    return owner === undefined || this.liveHoldOwners.has(owner);
  }

  private withoutDeadHold(row: HostQueuedMessage): HostQueuedMessage {
    if (row.editLocked !== true || this.isEffectivelyLocked(row)) return row;
    const { editLocked: _dead, ...live } = row;
    void _dead;
    return live;
  }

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
    returnPrompt = false,
    preparation?: { readonly cancelled: boolean },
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
    if (isTurnPreparationCancelled(preparation)) return;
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
    const canCommit = message.canCommit;
    const beforeCommit = message.beforeCommit;
    assertChatPairingAuthorized(canCommit);
    beforeCommit?.();
    const guarded = canCommit !== undefined || beforeCommit !== undefined;
    const insert = (): void =>
      this.insertQueuedMessage(entry, message, undefined, prepend);
    if (!guarded) insert();
    entry.persistedInputIds.add(message.id);
    const acceptance = this.acceptanceMutation(
      message.request,
      'queued',
      message.id,
    );
    const mutation: ChatQueuePersistenceMutation | undefined =
      acceptance ??
      (returnPrompt
        ? { type: 'return-prompt', request: message.request }
        : undefined);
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
            mutation,
            canCommit,
            () => {
              if (!isTurnPreparationCancelled(preparation)) insert();
            },
            preparation
              ? (): void => {
                  beforeCommit?.();
                  if (isTurnPreparationCancelled(preparation))
                    throw new StoppedBeforeDispatch(
                      'Stopped before publishing a queued send',
                    );
                }
              : beforeCommit,
          )
        : this.broadcast(target, entry, mutation);
      if (persistence) await persistence;
      if (acceptance)
        this.#dependencies.reportAgentSendAccepted?.(
          message.request,
          acceptance.acceptance,
        );
    } catch (error) {
      entry.persistedInputIds.delete(message.id);
      if (error instanceof StoppedBeforeDispatch) return;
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
    if (this.startNowOnlySubmissions.has(message.request))
      throw new ChatTurnBusyError();
    entry.claimedQueueRowIds?.delete(message.id);
    if (index !== undefined) {
      entry.queue.splice(Math.min(index, entry.queue.length), 0, message);
    } else if (prepend) {
      entry.queue.unshift(message);
    } else {
      entry.queue.push(message);
    }
    prioritizeQueue(entry);
  }

  private pendingGuardedSave(
    target: ChatQueueTarget,
  ): Promise<void> | undefined {
    return this.entries.get(chatQueueKey(target))?.guardedSave;
  }

  private broadcast(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation?: QueueSave,
    beforePublish?: () => void,
  ): void | Promise<void> {
    return entry.guardedSave
      ? this.saveAfterGuardedSaves(target, entry, mutation, beforePublish)
      : this.saveSnapshot(target, entry, mutation, beforePublish);
  }

  private async saveAfterGuardedSaves(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation: QueueSave | undefined,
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

  private commitGuarded(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    proposed: HostQueuedMessage[],
    mutation: QueueSave | undefined,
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
        canCommit?.confirm &&
          ((): Promise<void> => confirmChatPairing(canCommit)),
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
    void save.then(settle, settle);
    return save;
  }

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
    save: QueueSave | undefined,
    beforePublish?: () => void,
    onCommitted?: () => void,
    preparePublish?: () => Promise<void>,
  ): void | Promise<void> {
    const mutation =
      save === 'edit-lease'
        ? undefined
        : save?.type === 'dispatch-restore'
          ? save.mutation
          : save;
    let holdsPosition: () => void = () => undefined;
    const position = new Promise<void>((resolve) => {
      holdsPosition = resolve;
    });
    const write: ChatQueuePersistenceWrite = {
      ...(save === 'edit-lease' && { editLease: true as const }),
      ...(save !== 'edit-lease' &&
        save?.type === 'dispatch-restore' && {
          onStoppedRestore: save.stopped,
        }),
      after: entry.commitTail ?? SETTLED,
      onQueued: holdsPosition,
      ...(beforePublish ? { beforePublish } : {}),
      ...(preparePublish ? { preparePublish } : {}),
    };
    if (onCommitted) {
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

  private persistSnapshot(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    mutation: ChatQueuePersistenceMutation | undefined,
    write: ChatQueuePersistenceWrite,
  ): void | Promise<void> {
    const queue = durableQueue(entry);
    const authenticationPause = this.savedAuthenticationPauseOf(target);
    const movedMessages = [
      ...queue,
      ...(entry.dispatching ? [entry.dispatching] : []),
    ].flatMap(({ id, movedFrom = [] }) =>
      movedFrom.map((move) => ({ ...move, toRowId: id })),
    );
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
          ...(authenticationPause
            ? { authenticationAttemptId: authenticationPause }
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
            ...(authenticationPause
              ? { authenticationAttemptId: authenticationPause }
              : {}),
          }
        : undefined,
      movedMessages.length > 0 ? { ...write, movedMessages } : write,
    );
  }

  private broadcastBestEffort(
    target: ChatQueueTarget,
    entry: ChatQueueEntry,
    persist = true,
    settled?: () => void,
    lease?: 'edit-lease',
    failed?: () => void,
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
      const persistence = this.broadcast(target, entry, lease);
      if (persistence) {
        pending = persistence.catch((error: unknown) => {
          failed?.();
          this.#warn(
            '[chat-queue] Refusing to broadcast queue state before canonical persistence:',
            error,
          );
        });
      }
    } catch (error) {
      failed?.();
      this.#warn(
        '[chat-queue] Refusing to broadcast queue state before canonical persistence:',
        error,
      );
    }
    if (pending) void pending.then(settled);
    else settled?.();
  }
}
