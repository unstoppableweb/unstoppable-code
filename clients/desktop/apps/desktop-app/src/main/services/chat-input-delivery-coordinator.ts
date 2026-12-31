import {
  hasPersistentEffort,
  LegacyEffortRefusal,
} from '../remote-control/host/persistent-effort-compatibility';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { assertCoworkChatRootPresent } from '../lib/cowork-folder-guard';
import type {
  ChatWatcherHeldOutcome,
  WatcherDeliveryIngressCheck,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  assertChatPairingAuthorized,
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatSendAuthorizationRevokedError,
  handOffWithPairingCheck,
  type ChatPairingCheck,
} from './chat-dispatch-authorization';
import {
  revalidateAgentSenderRequest,
  revalidateAgentSteeringActor,
  isAgentSenderContextError,
  isWorkflowAuthorLookupUnavailable,
  workflowSteerPendingError,
  AgentSenderContextError,
  agentSendTargetReadiness,
} from '../agent-messaging/sender-context';
import { browserHandoffs } from '../browser/browser-handoffs';
import {
  capturePresentationTurn,
  presentationChatKey,
  recordPresentationTurn,
  resolvePresentationSource,
  resolveSendPresentationSource,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import {
  isHostOnlyInputRequest,
  inputSettingsKeyMatchesNonApproval,
  inputRequestMatchesNonApprovalSettings,
  inputRequestMatchesSettings,
  validOrdinaryContinuation,
} from '@canopy/desktop-shared/chat-input-delivery';
import { isInternalChatRequest } from '@canopy/desktop-shared/lib/internal-chat-row';
import { sessionApprovalWithinTurn } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import type {
  ChatInputDeliveryEvent,
  ChatInputDeliveryFailure,
  ChatInputAdmission,
  ChatInputRefusal,
  ChatInputRefusalCode,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import { isQueuedMessageSteerRefusal } from '@canopy/protocol/remote-control/shell';
import {
  chatInputDeliveryFailure,
  chatInputRefusal,
  isTypedSteerProvider,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type {
  ChatCommandEnvelope,
  ChatCommandResult,
  ChatCoreMutation,
  ChatSendMessageRequest,
  PersistedPendingQuestion,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { ChatMutationOptions, ChatScopeKey } from './chat-state-contracts';
import type { CanonicalChatState } from './chat-state-reducer';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';
import type {
  AgentSession,
  SteeringTarget,
} from '@canopy/core-runtime/node/agent/session';
import {
  claimDelegationDelivery,
  isDelegationDeliveryActive,
  releaseDelegationDelivery,
  retireDelegationDelivery,
} from '@canopy/core-runtime/node/agent/session';
import { buildSubmittedMessageText } from '../lib/chat-submitted-message';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  chatInputOrigin,
  recordChatInputDeliveryOutcome,
  unknownDeliveryOutcome,
  type ChatInputDeliveryOutcome,
} from '../lib/chat-input-delivery-diagnostics';
import { buildAutomationInfoMessage } from './automation-info-message';
import { reopenAsyncQuestionMutations } from './async-question-reopen';
import { isGeneratedInputRequest } from './chat-input-request-kind';
import { isChatScopeDeletingError } from './chat-scope-lifecycle';
import {
  readSteeringApproval,
  steeringTurnApproval,
  type SteeringApprovalRead,
} from '../lib/chat-turn-approval-authority';
import { resolveTurnPlanInstructions } from '../lib/active-plan-instruction';
import { resolveAgentAttachmentsDir } from '../lib/agent-attachments';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import type { ChatStateV2Repository } from './chat-state-v2-repository';
import { readDeliveryHistory } from './chat-input-delivery-history';
import {
  releaseTurnBindingSlot,
  reserveTurnBindingSlot,
} from './chat-turn-binding-slots';
import { watcherDeliveryAuthorityGeneration } from './watcher-delivery-authority';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import { recordBotChatSteeredInput } from '../bots/memory-session';
import {
  inputHistoryVerdict,
  inputSettingsKey,
  isInputLedger,
  isHistoryCandidate,
  isSteerRestoreIntent,
  observeInputDelivery,
  restoreInputLedger,
  resolveInputHistoryNotDelivered,
  STEER_REQUEUE_INTENT,
  STEER_RESTORE_INTENT,
  TYPED_STEER_INTENT_MARK,
  type ChatPickupVerdict,
  type InputDeliveryObservation,
  type InputHistoryVerdict,
  type InputLedger,
  type InputRow,
} from './chat-input-delivery-state';
import { resolveLiveShareQuoteContext } from '../live-share/quote-attachment';

type Target = ChatScopeKey & { chatId: string };
type InputAttempt = InputRow['attempts'][number];
type Receipt = {
  commandId: string;
  outcome: 'applied';
  entityId: string;
  agentSteeringActor?: Extract<
    ChatCommandEnvelope['command'],
    { type: 'chat.steer_queued_message' }
  >['agentSteeringActor'];
};

type SteerClaim = Receipt & {
  commandAttempt?: number;
  queuedMessageId?: string;
  queueRevision?: number;
  precedingQueueIds?: string[];
};
type CommandReceipt = NonNullable<ChatMutationOptions['commandResult']>;

/** A typed send's automatic steer into the turn it named (CAN-8967). */
export interface TypedSteer {
  readonly steerTurnId: string;
  /**
   * The queue's admission. The coordinator combines it with the turn match
   * and re-reads both inside the claim, at its publication and in the
   * provider's final pre-send callback (CAN-9617).
   */
  readonly stillAdmitted: () => boolean;
}
const TYPED_STEER_UNMATCHED =
  'The running turn no longer matches this message. It stays queued.';
const STEERING_EFFORT_MISMATCH =
  'The running turn uses a different effort. Use Queue to send this message with its saved effort.';

function isSameSteeringTarget(
  live: SteeringTarget | undefined,
  pinned: SteeringTarget | undefined,
): boolean {
  return (
    live !== undefined &&
    pinned !== undefined &&
    live.sessionId === pinned.sessionId &&
    live.turnId === pinned.turnId
  );
}

function steeringEffortMatches(
  session: AgentSession,
  provider: ChatSteeringCapabilities['provider'],
  request: ChatSendMessageRequest,
  rootUserMessageId: string | undefined,
  target: SteeringTarget | undefined,
): boolean {
  if (provider !== 'codex') return true;
  const persistent =
    (request.turnOverride?.modelConfig?.thinkingLevel ??
      request.modelConfig?.thinkingLevel ??
      request.thinkingLevel) === 'persistent';
  if (!session.getAppliedCodexThinkingLevel) return !persistent;
  if (
    rootUserMessageId === undefined ||
    !isSameSteeringTarget(session.getSteeringTarget?.(), target)
  )
    return false;
  const applied = session.getAppliedCodexThinkingLevel(rootUserMessageId);
  return (
    applied !== undefined &&
    (applied === 'persistent') === persistent &&
    !(persistent && request.legacyCodexEffort)
  );
}

type SteerRefusalReceipt = Pick<Receipt, 'commandId'> & {
  outcome: 'not_found';
  reason: string;
  workflowSteerRefusal: 'agent_origin_unavailable';
};

/** How a settled attempt is recorded: the outcome plus its refusal or failure. */
interface AttemptSettlement {
  row: InputRow;
  attempt: InputAttempt;
  outcome: ChatInputDeliveryOutcome;
  refusal?: ChatInputRefusal;
  failure?: ChatInputDeliveryFailure;
  /** Observation time for an uncertainty that set no `uncertainAt`. */
  uncertainAt?: number;
}

interface PendingSubmitSettlementFence {
  rowId: string;
  epoch: number;
  matched: boolean;
}

interface HistoryResolutionFence {
  rowId: string;
  currentAttemptId: string;
  epoch: number;
  matched: boolean;
  /** The pairing check of the remote action that triggered it (CAN-8712). */
  canCommit?: ChatPairingCheck;
}

interface HistoryReadResults {
  results: Map<string, 'found' | 'not-found' | 'unreadable'>;
  queried: number;
}

// Bounds the in-process de-duplication set; attempt ids are random, so the
// oldest entries belong to long-settled attempts.
const MAX_RECORDED_OUTCOMES = 4096;
const MAX_HISTORY_ATTEMPTS_PER_PASS = 50;
const PROCESS_STARTED_AT = Date.now();
/** How a queue intent's restore ended; 'held' means the queue retries it. */
type QueueRestore = 'restored' | 'revoked' | 'held';
/** A refused steer's restore the queue still owes: it can still deliver (CAN-8517). */
const heldSteerRestore = (row: InputRow | undefined): boolean =>
  row?.state === 'cancelled' &&
  row.queueIntent !== undefined &&
  isSteerRestoreIntent(row.queueIntent.commandId);

/**
 * An attempt whose row already reflects a settlement. A later pickup or
 * acknowledgement resolves the ledger but is not its first settlement.
 */
/**
 * The pairing checks a remote steer carries (CAN-7947): the controller that
 * steers now, and the remote sender that queued the row. Either one
 * unpaired stops the steer before the provider takes it.
 */
export interface SteerPairing {
  readonly actor?: ChatPairingCheck;
  readonly row?: ChatPairingCheck;
}

/**
 * Every place a refused steer goes back to the queue (CAN-7947). Each one
 * names itself and the row's sender check, so a new one can't drop the
 * check, and the steer path census lists it.
 */
export const STEER_RESTORE_SITES = [
  'watcher-held',
  'steering-actor',
  'workflow-author',
  'approval-mismatch',
  'pairing-revoked',
  'not-steerable',
  'provider-refusal',
  'late-settlement',
] as const;

export type SteerRestoreSite = (typeof STEER_RESTORE_SITES)[number];

interface SteerRestore {
  readonly site: SteerRestoreSite;
  /** The remote sender's check; `undefined` for this computer's own row. */
  readonly rowCanCommit: ChatPairingCheck | undefined;
  readonly lateSettlement?: boolean;
  /** A typed send's steer: a refusal restores it at the head (CAN-8967). */
  readonly typed?: boolean;
}

function steerPairingCheck(
  pairing: SteerPairing | undefined,
): ChatPairingCheck | undefined {
  const actor = pairing?.actor;
  const row = pairing?.row;
  if (actor && row) return (): boolean => actor() && row();
  return actor ?? row;
}

function attemptHasSettlementEvidence(attempt: InputAttempt): boolean {
  return (
    attempt.pickedUpAt !== undefined ||
    attempt.withdrawnAt !== undefined ||
    attempt.uncertainAt !== undefined
  );
}

function attemptWasSettled(row: InputRow, attempt: InputAttempt): boolean {
  return (
    attemptHasSettlementEvidence(attempt) ||
    (row.currentAttemptId === attempt.id &&
      (row.state === 'uncertain' ||
        row.state === 'cancelled' ||
        row.state === 'editing' ||
        row.state === 'queued'))
  );
}
type SessionLookup = (target: Target) => Promise<AgentSession | undefined>;

/** Whether a mutation leaves a chat with a different delivery ledger. */
function changesLedger(
  current: CanonicalChatState,
  mutation: ChatCoreMutation,
): boolean {
  if (mutation.type === 'tab.metadata_patched')
    return (
      mutation.patch.inputDelivery !== undefined &&
      mutation.patch.inputDelivery !==
        current.tabsFile.tabs.find((tab) => tab.id === mutation.tabId)
          ?.inputDelivery
    );
  if (mutation.type === 'archive.upserted')
    return (
      mutation.entry.tab.inputDelivery !==
      current.archivesFile.archived.find(
        (entry) => entry.tab.id === mutation.entry.tab.id,
      )?.tab.inputDelivery
    );
  return false;
}
type InputDeliveryRepository = Pick<
  ChatStateV2Repository,
  'getReceipt' | 'getRevision' | 'getState' | 'transactWith'
>;

interface OrdinaryInputContinuation {
  attemptId: string;
  epoch: number;
}

export type GeneratedSteeringResult =
  | { status: 'handled' | 'fallback' }
  | {
      status: 'requeue';
      rowId: string;
      epoch: number;
      continuation?: OrdinaryInputContinuation;
      /** Final watcher authorization refused this claimed attempt before provider I/O. */
      watcherDeliveryHeld?: ChatWatcherHeldOutcome;
    };

class RefusedSteerSettlementError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare public readonly cause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'RefusedSteerSettlementError';
    this.cause = cause;
  }
}

class SteeringEligibilityLostError extends Error {
  constructor() {
    super('Steering is no longer eligible for the current queue operation');
    this.name = 'SteeringEligibilityLostError';
  }
}

/**
 * A delivery row's request with the text the user chose. Changed text is no
 * longer the async question's answer: like a queue edit, the request drops
 * its answer link so pickup writes ordinary text, and the question opens
 * again.
 */
function requestWithText(
  payload: ChatSendMessageRequest,
  text: string,
): { request: ChatSendMessageRequest; reopenedQuestionId?: string } {
  const { asyncQuestionId, ...ordinary } = payload;
  if (asyncQuestionId === undefined || text === payload.text)
    return { request: { ...payload, text } };
  return {
    request: { ...ordinary, text },
    reopenedQuestionId: asyncQuestionId,
  };
}

export class OrdinarySteerFallbackError extends Error {
  public readonly fallback = 'ordinary' as const;

  constructor() {
    super('Steering is unavailable for the current session');
    this.name = 'OrdinarySteerFallbackError';
  }
}

function materializePickedUpMessage(
  row: InputRow,
  pickedUpAttempt: InputRow['attempts'][number] | undefined,
  event: ChatInputDeliveryEvent,
  answeredQuestion?: PersistedPendingQuestion,
): PersistedChatTab['messages'][number] {
  const payload = pickedUpAttempt?.payloadSnapshot ?? row.payload;
  const startsTurn =
    event.startsTurn === true && event.turnRootAccepted !== false;
  return {
    id: row.id,
    role: 'user',
    userMessageSource: payload.agentSent
      ? 'agent'
      : payload.watcherFired
        ? 'watcher'
        : 'human',
    ...(payload.agentSent ? { agentSent: payload.agentSent } : {}),
    timestamp: pickedUpAttempt?.pickedUpAt ?? row.createdAt,
    // A delegate's message is hidden only while it waits. Once picked up it
    // shows, and every surface draws it as its request under its trusted
    // sender.
    ...(row.payload.watcherFired
      ? { watcherFired: row.payload.watcherFired }
      : {}),
    ...(row.payload.agentSent ? { agentSent: row.payload.agentSent } : {}),
    ...(payload.remoteInput === true || row.payload.remoteInput === true
      ? { remoteInput: true }
      : {}),
    blocks: [
      ...(payload.fileReferences?.length
        ? [
            {
              type: 'file_references' as const,
              references: payload.fileReferences,
            },
          ]
        : []),
      {
        type: 'text',
        text: pickedUpAttempt?.displayText ?? row.text,
        ...(answeredQuestion?.answers
          ? {
              asyncQuestionAnswer: {
                requestId: answeredQuestion.requestId,
                startsTurn,
                answers: answeredQuestion.answers,
              },
            }
          : {}),
        steering: {
          startsTurn,
          rootUserMessageId: pickedUpAttempt?.rootUserMessageId,
        },
      },
    ],
    ...(payload.attachmentPaths
      ? { attachmentPaths: payload.attachmentPaths }
      : {}),
    ...(payload.attachmentPromptContexts
      ? { attachmentPromptContexts: payload.attachmentPromptContexts }
      : {}),
    ...(payload.inputMode ? { inputMode: payload.inputMode } : {}),
  };
}

interface DelegationDeliveryOwnership {
  readonly deliveryId: string;
  isActive(): boolean;
  claim(): boolean;
  release(): void;
  retire(): void;
}

function delegationDeliveryOwnership(
  request: ChatSendMessageRequest,
): DelegationDeliveryOwnership | undefined {
  const deliveryId = request.managedDelegationDeliveryId;
  if (!isInternalChatRequest(request) || deliveryId === undefined)
    return undefined;
  const target: Target = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  return {
    deliveryId,
    isActive: () => isDelegationDeliveryActive(target, deliveryId),
    claim: () => claimDelegationDelivery(target, deliveryId),
    release: () => releaseDelegationDelivery(target, deliveryId),
    retire: () => retireDelegationDelivery(target, deliveryId),
  };
}

function requestContainsDeliveryId(
  request: ChatSendMessageRequest,
  deliveryIds: ReadonlySet<string>,
): boolean {
  return (
    deliveryIds.has(request.userMessageId) ||
    (request.consolidatedWatcherUserMessageIds ?? []).some((id) =>
      deliveryIds.has(id),
    )
  );
}

export type InputPickupObserver = (
  target: Target,
  row: InputRow,
  event: ChatInputDeliveryEvent,
) => Promise<void>;

function hasCommittedStartingPickupProof(
  state: CanonicalChatState,
  target: Target,
  event: ChatInputDeliveryEvent,
  expectedEpoch: number,
): boolean {
  if (
    event.phase !== 'picked-up' ||
    event.startsTurn !== true ||
    event.turnRootAccepted === false ||
    typeof event.userMessageId !== 'string'
  )
    return false;
  const liveTab = state.tabsFile.tabs.find(
    (candidate) => candidate.id === target.chatId,
  );
  const tab =
    liveTab ??
    state.archivesFile.archived.find((entry) => entry.tab.id === target.chatId)
      ?.tab;
  if (!tab || tab.kind === 'file' || !isInputLedger(tab.inputDelivery))
    return false;
  if (tab.inputDelivery.epoch !== expectedEpoch) return false;
  const row = tab.inputDelivery.rows.find(
    (candidate) => candidate.id === event.userMessageId,
  );
  if (!row || row.id !== event.userMessageId) return false;
  if (row.currentAttemptId !== event.attemptId) return false;
  const attempt = row.attempts.find(
    (candidate) =>
      candidate.id === event.attemptId &&
      candidate.generation === event.generation &&
      candidate.provider === event.provider,
  );
  if (
    !attempt ||
    attempt.pickedUpAt === undefined ||
    attempt.rootUserMessageId !== event.userMessageId ||
    attempt.turnOutcome !== undefined ||
    attempt.turnSettledAt !== undefined
  )
    return false;
  // Canonical runtime follows the turn's start, which can commit after the
  // pickup; the committed ledger alone proves it.
  return true;
}

function withoutContinuation(row: InputRow): InputRow {
  const { ordinaryContinuation: _continuation, ...rest } = row;
  void _continuation;
  return rest;
}

export class ChatInputDeliveryCoordinator {
  private readonly handoffsByAttempt = new Map<string, string[]>();
  private readonly suspended = new Map<string, number>();
  private readonly activeActions = new Set<string>();
  private readonly queueRestorations = new Map<string, Promise<QueueRestore>>();
  /** Rows a refused steer is handing back to the queue right now (CAN-8550). */
  private readonly steerRestorations = new Set<string>();
  /**
   * A remote Queue's pairing check, held until its row goes back, so every
   * path that restores it (the action, a withdrawal observation, a later
   * acknowledgment) re-checks the sender (CAN-8457).
   */
  private readonly queueIntentChecks = new Map<string, ChatPairingCheck>();
  /** A workflow steer's command, by attempt, for its refusal (CAN-8517). */
  private readonly workflowSteerCommands = new Map<string, string>();
  /** Steer restore intents this process made under its own authority (CAN-8517). */
  private readonly localSteerRestores = new Set<string>();
  private readonly historyResolutionRuns = new Map<
    string,
    { rerun: boolean }
  >();
  private readonly historyResolutionCursors = new Map<string, number>();
  /**
   * Attempts whose outcome this process recorded. Best effort only: a crash
   * between a commit and its record, or a restart, can lose or repeat one.
   */
  private readonly recordedOutcomes = new Set<string>();
  /** History findings are later evidence, not the attempt's first settlement. */
  private readonly recordedHistoryOutcomes = new Set<string>();
  constructor(
    private readonly repository: InputDeliveryRepository,
    private readonly sessionFor: SessionLookup,
    private readonly authorize: (
      target: ChatScopeKey & { tab: PersistedChatTab },
    ) => Promise<void>,
    private readonly onPickup: InputPickupObserver,
    private readonly resolveCwd: (
      target: Target,
    ) => Promise<string | undefined> = (): Promise<string | undefined> =>
      Promise.resolve(undefined),
    private readonly checkWatcherIngress: (
      request: ChatSendMessageRequest,
    ) => ReturnType<WatcherDeliveryIngressCheck>,
  ) {}

  private key(target: Target): string {
    return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
  }

  /** Records an attempt's first settlement; call only after it committed. */
  private recordOutcome(target: Target, settlement: AttemptSettlement): void {
    const { row, attempt } = settlement;
    // Every settlement passes here; a withdrawal before pickup frees the slot.
    if (settlement.outcome === 'withdrawn')
      releaseTurnBindingSlot(target, row.id);
    if (this.recordedOutcomes.has(attempt.id)) return;
    this.recordedOutcomes.add(attempt.id);
    if (this.recordedOutcomes.size > MAX_RECORDED_OUTCOMES) {
      const oldest = this.recordedOutcomes.values().next();
      if (!oldest.done) this.recordedOutcomes.delete(oldest.value);
    }
    recordChatInputDeliveryOutcome({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      provider: attempt.provider,
      attemptId: attempt.id,
      generation: attempt.generation,
      origin: chatInputOrigin(attempt.payloadSnapshot ?? row.payload),
      outcome: settlement.outcome,
      createdAt: attempt.createdAt,
      admittedAt: attempt.admittedAt,
      pickedUpAt: attempt.pickedUpAt,
      withdrawnAt: attempt.withdrawnAt,
      completedAt: attempt.completedAt,
      uncertainAt: settlement.uncertainAt ?? attempt.uncertainAt,
      refusal: settlement.refusal,
      failure: settlement.failure,
    });
  }

  private recordRowOutcome(
    target: Target,
    row: InputRow,
    attemptId: string,
    outcome: ChatInputDeliveryOutcome,
    detail: Pick<AttemptSettlement, 'refusal' | 'failure' | 'uncertainAt'>,
  ): void {
    const attempt = row.attempts.find(
      (candidate) => candidate.id === attemptId,
    );
    if (attempt)
      this.recordOutcome(target, { row, attempt, outcome, ...detail });
  }

  private recordHistoryOutcome(
    target: Target,
    row: InputRow,
    attemptId: string,
    outcome: 'history-delivered' | 'history-not-delivered',
  ): void {
    const attempt = row.attempts.find(
      (candidate) => candidate.id === attemptId,
    );
    if (!attempt || this.recordedHistoryOutcomes.has(attemptId)) return;
    this.recordedHistoryOutcomes.add(attemptId);
    if (this.recordedHistoryOutcomes.size > MAX_RECORDED_OUTCOMES) {
      const oldest = this.recordedHistoryOutcomes.values().next();
      if (!oldest.done) this.recordedHistoryOutcomes.delete(oldest.value);
    }
    recordChatInputDeliveryOutcome({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      provider: attempt.provider,
      attemptId: attempt.id,
      generation: attempt.generation,
      origin: chatInputOrigin(attempt.payloadSnapshot ?? row.payload),
      outcome,
      createdAt: attempt.createdAt,
      admittedAt: attempt.admittedAt,
      pickedUpAt: attempt.pickedUpAt,
      withdrawnAt: attempt.withdrawnAt,
      completedAt: attempt.completedAt,
      uncertainAt: attempt.uncertainAt,
    });
  }

  private async restoreQueueContinuation(
    target: Target,
    row: InputRow,
    epoch: number,
    /** The acting remote controller's pairing check (CAN-8457). */
    canCommit?: ChatPairingCheck,
    /** The refusal that sent a typed steer back, only from its funnel (CAN-9857). */
    steerRefusal?: ChatInputRefusalCode,
  ): Promise<QueueRestore> {
    const queueIntent = row.queueIntent;
    if (!queueIntent) return 'restored';
    const restorationKey = `${this.key(target)}:${row.id}:${queueIntent.commandId}`;
    const check = canCommit ?? this.queueIntentChecks.get(restorationKey);
    const existing = this.queueRestorations.get(restorationKey);
    if (existing) return await existing;
    const restoration = (async (): Promise<QueueRestore> => {
      const currentLedger = (await this.tab(target)).inputDelivery;
      if (!isInputLedger(currentLedger) || currentLedger.epoch !== epoch) {
        throw new Error('Stop or Interrupt superseded this message action');
      }
      const currentRow = currentLedger.rows.find(
        (candidate) => candidate.id === row.id,
      );
      if (currentRow?.state === 'queued' && !currentRow.queueIntent)
        return 'restored';
      if (
        currentRow?.state !== 'cancelled' ||
        currentRow.queueIntent?.commandId !== queueIntent.commandId
      ) {
        throw new Error('The input is no longer available to queue');
      }
      // Lazy by design: the queue service constructs this coordinator, so a
      // static reverse import would create an initialization cycle. The
      // packaged Electron main build exercises this local import path.
      const { getChatQueueService, QUEUE_BUSY_MESSAGE } =
        await import('./chat-queue-service');
      const queue = getChatQueueService();
      const restored = {
        commandId: queueIntent.commandId,
        outcome: 'applied' as const,
        entityId: currentRow.id,
      };
      const { payload, id, origin } = currentRow;
      const steer = isSteerRestoreIntent(queueIntent.commandId);
      const unchecked =
        !check &&
        !this.localSteerRestores.has(restorationKey) &&
        (queueIntent.remote ?? payload.remoteInput === true);
      // Its sender's check did not survive a restart, or now refuses it: a
      // Queue stays here as not sent, for Resend or Delete on this computer.
      // A refused steer goes back held, for a person to send (CAN-8517).
      if (unchecked && !steer) {
        await this.settleRevokedQueueIntent(target, id, queueIntent.commandId);
        return 'revoked';
      }
      const continuation = currentRow.ordinaryContinuation;
      try {
        await queue.restoreWithdrawnInput(
          payload,
          id,
          steer ? undefined : restored,
          epoch,
          origin,
          undefined,
          {
            ...(check ? { canCommit: check } : {}),
            ...(steer
              ? {
                  // A steer restore runs after its claim released the queue.
                  waitForQueue: true,
                  intent: queueIntent.commandId,
                  ...(unchecked ? { held: true as const } : {}),
                  ...(continuation ? { continuation } : {}),
                  ...(isQueuedMessageSteerRefusal(steerRefusal)
                    ? { steerRefusal }
                    : {}),
                  ...(continuation ||
                  queueIntent.commandId.startsWith(STEER_REQUEUE_INTENT)
                    ? { ordinaryOnly: true }
                    : {}),
                }
              : {}),
          },
        );
      } catch (error) {
        // Held past the wait, or refused while its worktree may be deleted:
        // the intent stays, and the queue retries it once it frees (CAN-8517).
        // A deletion fence can outlast any queue hold, so its refusal waits
        // for the rollback or the next queue event instead of retrying now.
        const deleting =
          isChatScopeDeletingError(error) ||
          // The repository's fence throws it untyped; remove with CAN-8736.
          (error instanceof Error &&
            error.message === 'Chat scope is being deleted');
        if (
          steer &&
          error instanceof Error &&
          (error.message === QUEUE_BUSY_MESSAGE ||
            error.message === 'Chat is closing' ||
            deleting)
        ) {
          queue.noteHeldSteerRestore(target, deleting);
          return 'held';
        }
        if (!(error instanceof ChatSendAuthorizationRevokedError)) throw error;
        await this.settleRevokedQueueIntent(target, id, queueIntent.commandId);
        return 'revoked';
      }
      return 'restored';
    })();
    this.queueRestorations.set(restorationKey, restoration);
    try {
      return await restoration;
    } finally {
      if (this.queueRestorations.get(restorationKey) === restoration) {
        this.queueRestorations.delete(restorationKey);
      }
      await this.releaseQueueCheckIfSettled(
        target,
        row.id,
        queueIntent.commandId,
      );
    }
  }

  /**
   * The only release of a remote Queue's stored check: once its intent is
   * gone from the row (committed, cleared or settled), never before, so a
   * retry after a busy queue still re-checks the sender (CAN-8457).
   */
  private async releaseQueueCheckIfSettled(
    target: Target,
    rowId: string,
    commandId: string,
  ): Promise<void> {
    const key = `${this.key(target)}:${rowId}:${commandId}`;
    if (!this.queueIntentChecks.has(key) && !this.localSteerRestores.has(key))
      return;
    const ledger = (await this.tab(target)).inputDelivery;
    const row = isInputLedger(ledger)
      ? ledger.rows.find((candidate) => candidate.id === rowId)
      : undefined;
    if (row?.queueIntent?.commandId !== commandId) {
      this.queueIntentChecks.delete(key);
      this.localSteerRestores.delete(key);
    }
  }

  /** True while this process holds the sender check for a remote Queue intent. */
  hasQueueCheck(target: Target, rowId: string, commandId: string): boolean {
    return this.queueIntentChecks.has(
      `${this.key(target)}:${rowId}:${commandId}`,
    );
  }

  /** True while this process holds that check and it still passes. */
  holdsLiveQueueCheck(
    target: Target,
    rowId: string,
    commandId: string,
  ): boolean {
    return (
      this.queueIntentChecks.get(
        `${this.key(target)}:${rowId}:${commandId}`,
      )?.() === true
    );
  }

  /**
   * A remote Queue intent with no live check (a restart) or one its check
   * refuses: the intent goes and the row stays here as not sent, for Resend
   * or Delete on this computer (CAN-8457).
   */
  async settleRevokedQueueIntent(
    target: Target,
    rowId: string,
    commandId: string,
  ): Promise<void> {
    await this.update(target, (ledger) => ({
      ...ledger,
      rows: ledger.rows.map((candidate) =>
        candidate.id === rowId &&
        candidate.queueIntent?.commandId === commandId &&
        (!isSteerRestoreIntent(commandId) ||
          commandId.endsWith(`:${candidate.currentAttemptId}`))
          ? {
              ...withoutContinuation(candidate),
              revision: candidate.revision + 1,
              state:
                candidate.state === 'cancelling'
                  ? 'cancelled'
                  : candidate.state,
              queueIntent: undefined,
              reason: CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
            }
          : candidate,
      ),
    }));
    await this.releaseQueueCheckIfSettled(target, rowId, commandId);
  }

  /** Starts best-effort history reconciliation without adding latency to state reads. */
  scheduleHistoryResolution(target: Target): void {
    const key = this.key(target);
    const running = this.historyResolutionRuns.get(key);
    if (running) {
      running.rerun = true;
      return;
    }

    const state = { rerun: false };
    this.historyResolutionRuns.set(key, state);
    void (async (): Promise<void> => {
      do {
        state.rerun = false;
        try {
          await this.resolveHistoryPass(target);
        } catch {
          logMainProcessWarn(
            `[chat-input-delivery] Provider history reconciliation failed for ${target.projectId}/${target.worktreeId}/${target.chatId}.`,
          );
        }
      } while (state.rerun);
      if (this.historyResolutionRuns.get(key) === state)
        this.historyResolutionRuns.delete(key);
    })();
  }

  private async readHistoryResults(
    target: Target,
    row: InputRow,
    tab: PersistedChatTab,
    cwd: string | undefined,
    limit: number,
  ): Promise<HistoryReadResults> {
    const results = new Map<string, 'found' | 'not-found' | 'unreadable'>();
    let queried = 0;
    for (const attempt of row.attempts) {
      if (queried >= limit) break;
      if (
        !attempt.target ||
        (attempt.provider === 'claude' && cwd === undefined)
      )
        continue;
      queried += 1;
      try {
        results.set(
          attempt.id,
          await readDeliveryHistory({
            provider: attempt.provider,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            tab,
            target: attempt.target,
            attemptId: attempt.id,
            rowId: row.id,
            rowAttemptCount: row.attempts.length,
            cwd: cwd ?? '',
            previousRun: attempt.createdAt < PROCESS_STARTED_AT,
          }),
        );
      } catch {
        results.set(attempt.id, 'unreadable');
        logMainProcessWarn(
          `[chat-input-delivery] Provider history lookup failed for ${target.projectId}/${target.worktreeId}/${target.chatId}/${attempt.id}.`,
        );
      }
    }
    return { results, queried };
  }

  private async historySnapshotMatches(
    target: Target,
    row: InputRow,
    epoch: number,
    currentAttemptId: string,
  ): Promise<boolean> {
    const tab = await this.tabIncludingArchived(target);
    return (
      isInputLedger(tab.inputDelivery) &&
      tab.inputDelivery.epoch === epoch &&
      tab.inputDelivery.rows.some(
        (candidate) =>
          candidate.id === row.id &&
          candidate.currentAttemptId === currentAttemptId,
      )
    );
  }

  private async resolveHistoryPickup(
    target: Target,
    row: InputRow,
    attempt: InputAttempt,
    epoch: number,
    currentAttemptId: string,
    canCommit?: ChatPairingCheck,
  ): Promise<boolean> {
    if (attempt.pickedUpAt !== undefined)
      return this.historySnapshotMatches(target, row, epoch, currentAttemptId);

    const fence: HistoryResolutionFence = {
      rowId: row.id,
      currentAttemptId,
      epoch,
      matched: false,
      ...(canCommit ? { canCommit } : {}),
    };
    await this.observeWithResult(
      target,
      {
        type: 'canopy_input_delivery',
        provider: attempt.provider,
        generation: attempt.generation,
        attemptId: attempt.id,
        phase: 'picked-up',
      },
      undefined,
      fence,
    );
    return fence.matched;
  }

  private async resolveHistoryPass(target: Target): Promise<void> {
    const tab = await this.tabIncludingArchived(target);
    const ledger = tab.inputDelivery;
    // Cheap superset check before the capability and worktree lookups.
    if (
      !isInputLedger(ledger) ||
      !ledger.rows.some((row) => isHistoryCandidate(row))
    )
      return;
    const epoch = ledger.epoch;
    const capabilities = await this.capabilities(target).catch(() => undefined);
    const liveGeneration = capabilities?.generation;
    const cwd = await this.resolveCwd(target);
    let remaining = MAX_HISTORY_ATTEMPTS_PER_PASS;
    const key = this.key(target);
    const startIndex =
      (this.historyResolutionCursors.get(key) ?? 0) % ledger.rows.length;

    for (let offset = 0; offset < ledger.rows.length; offset += 1) {
      if (remaining <= 0) break;
      const rowIndex = (startIndex + offset) % ledger.rows.length;
      const row = ledger.rows[rowIndex];
      if (!row) continue;
      const currentAttemptId = row.currentAttemptId;
      if (!isHistoryCandidate(row, liveGeneration) || !currentAttemptId)
        continue;
      const { results, queried } = await this.readHistoryResults(
        target,
        row,
        tab,
        cwd,
        remaining,
      );
      remaining -= queried;
      if (remaining <= 0)
        this.historyResolutionCursors.set(
          key,
          (rowIndex + 1) % ledger.rows.length,
        );
      const verdict: InputHistoryVerdict = inputHistoryVerdict(row, results);
      if (verdict.kind === 'unreadable') continue;

      if (verdict.kind === 'found') {
        let matched = true;
        for (const attempt of row.attempts) {
          if (
            attempt.pickedUpAt === undefined &&
            results.get(attempt.id) === 'found' &&
            !(await this.resolveHistoryPickup(
              target,
              row,
              attempt,
              epoch,
              currentAttemptId,
            ))
          ) {
            matched = false;
            break;
          }
        }
        if (
          matched &&
          !(await this.historySnapshotMatches(
            target,
            row,
            epoch,
            currentAttemptId,
          ))
        )
          matched = false;
        if (!matched) continue;
        for (const attempt of row.attempts) {
          if (results.get(attempt.id) === 'found')
            this.recordHistoryOutcome(
              target,
              row,
              attempt.id,
              'history-delivered',
            );
        }
        continue;
      }

      const notDelivered: { row?: InputRow } = {};
      await this.update(target, (current) => {
        const next = resolveInputHistoryNotDelivered(
          current,
          row.id,
          currentAttemptId,
          epoch,
          Date.now(),
          liveGeneration,
        );
        if (next !== current)
          notDelivered.row = next.rows.find(
            (candidate) => candidate.id === row.id,
          );
        return next;
      });
      const resolved = notDelivered.row;
      if (!resolved) continue;

      for (const attempt of row.attempts) {
        if (results.get(attempt.id) === 'not-found')
          this.recordHistoryOutcome(
            target,
            row,
            attempt.id,
            'history-not-delivered',
          );
      }
      if (isGeneratedInputRequest(resolved.payload)) {
        const { getChatQueueService } = await import('./chat-queue-service');
        await getChatQueueService().restoreWithdrawnInput(
          resolved.payload,
          resolved.id,
          undefined,
          epoch,
          resolved.origin ?? 'desktop',
          undefined,
          {
            ordinaryOnly: true,
            waitForQueue: true,
            continuation: { attemptId: currentAttemptId, epoch },
          },
        );
      }
    }
  }

  private async checkHistoryBeforeResend(
    target: Target,
    row: InputRow,
    tab: PersistedChatTab,
    epoch: number,
    canCommit?: ChatPairingCheck,
  ): Promise<boolean> {
    const capabilities = await this.capabilities(target).catch(() => undefined);
    const liveGeneration = capabilities?.generation;
    const currentAttemptId = row.currentAttemptId;
    if (!isHistoryCandidate(row, liveGeneration) || !currentAttemptId)
      return false;
    let cwd: string | undefined;
    try {
      cwd = await this.resolveCwd(target);
    } catch {
      logMainProcessWarn(
        `[chat-input-delivery] Provider history working directory lookup failed for ${target.projectId}/${target.worktreeId}/${target.chatId}.`,
      );
      return false;
    }
    const { results } = await this.readHistoryResults(
      target,
      row,
      tab,
      cwd,
      MAX_HISTORY_ATTEMPTS_PER_PASS,
    );
    const verdict = inputHistoryVerdict(row, results);
    if (verdict.kind === 'not-found') {
      for (const attempt of row.attempts) {
        if (results.get(attempt.id) === 'not-found')
          this.recordHistoryOutcome(
            target,
            row,
            attempt.id,
            'history-not-delivered',
          );
      }
      return false;
    }
    if (verdict.kind !== 'found') return false;

    let matched = true;
    for (const attempt of row.attempts) {
      if (
        attempt.pickedUpAt === undefined &&
        results.get(attempt.id) === 'found' &&
        !(await this.resolveHistoryPickup(
          target,
          row,
          attempt,
          epoch,
          currentAttemptId,
          canCommit,
        ))
      ) {
        matched = false;
        break;
      }
    }
    if (
      matched &&
      !(await this.historySnapshotMatches(target, row, epoch, currentAttemptId))
    )
      matched = false;
    if (matched) {
      for (const attempt of row.attempts) {
        if (results.get(attempt.id) === 'found')
          this.recordHistoryOutcome(
            target,
            row,
            attempt.id,
            'history-delivered',
          );
      }
    }
    // Any positive result suppresses a retry, even when a concurrent change
    // made this read stale and therefore prevented its ledger commit.
    return true;
  }

  isSuspended(target: Target): boolean {
    return (this.suspended.get(this.key(target)) ?? 0) > 0;
  }

  private async tab(target: Target): Promise<PersistedChatTab> {
    const state = await this.repository.getState(target);
    const tab = state.tabsFile.tabs.find(
      (candidate) =>
        candidate.id === target.chatId && candidate.kind !== 'file',
    );
    if (!tab) throw new Error('Chat is no longer available');
    return tab;
  }

  /**
   * The chat's tab, read after what deciding a steer into it needs
   * (`readSteeringApproval`), so a later approval change shows in the read's
   * revisions.
   */
  private async tabForSteering(
    request: ChatSendMessageRequest,
  ): Promise<{ tab: PersistedChatTab; read: SteeringApprovalRead }> {
    const read = await readSteeringApproval(request, await this.tab(request));
    return { tab: await this.tab(request), read };
  }

  /**
   * Whether `request` may steer into `session`: its other settings match the
   * chat's, and the session applies no more approval authority than the
   * request's own turn would start with (CAN-4821).
   */
  private steerable(
    request: ChatSendMessageRequest,
    tab: PersistedChatTab,
    session: AgentSession,
    read: SteeringApprovalRead,
  ): boolean {
    const turn = steeringTurnApproval(request, tab, read);
    return (
      turn !== undefined &&
      inputRequestMatchesSettings(
        request,
        tab,
        turn,
        session.getAppliedApprovalMode?.(),
        session.getAppliedApprovalRules?.(),
      )
    );
  }

  private async tabIncludingArchived(
    target: Target,
  ): Promise<PersistedChatTab> {
    const state = await this.repository.getState(target);
    const liveTab = state.tabsFile.tabs.find(
      (candidate) =>
        candidate.id === target.chatId && candidate.kind !== 'file',
    );
    const tab =
      liveTab ??
      state.archivesFile.archived.find(
        (entry) => entry.tab.id === target.chatId,
      )?.tab;
    if (!tab) throw new Error('Chat is no longer available');
    return tab;
  }

  private async attemptIsDurable(
    target: Target,
    rowId: string,
    attemptId: string,
  ): Promise<boolean | undefined> {
    try {
      const tab = await this.tabIncludingArchived(target);
      return (
        isInputLedger(tab.inputDelivery) &&
        tab.inputDelivery.rows.some(
          (row) =>
            row.id === rowId &&
            row.attempts.some((attempt) => attempt.id === attemptId),
        )
      );
    } catch {
      return undefined;
    }
  }

  private async update(
    target: Target,
    change: (
      ledger: InputLedger,
      tab: PersistedChatTab,
      rootUserMessageId: string | undefined,
    ) => InputLedger,
    receipt?: CommandReceipt,
    extra:
      | ChatCoreMutation[]
      | ((current: CanonicalChatState) => ChatCoreMutation[]) = [],
    beforePublish?: () => void,
    mutationId?: string,
  ): Promise<void> {
    await this.transactLedger(
      target,
      (current) => {
        const extraMutations =
          typeof extra === 'function' ? extra(current) : extra;
        const liveTab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
        const archived = liveTab
          ? undefined
          : current.archivesFile.archived.find(
              (entry) => entry.tab.id === target.chatId,
            );
        const tab = liveTab ?? archived?.tab;
        if (!tab) throw new Error('Chat is no longer available');
        if (
          tab.inputDelivery !== undefined &&
          !isInputLedger(tab.inputDelivery)
        )
          throw new Error(
            'This message history requires a newer application version',
          );
        const ledger = tab.inputDelivery ?? { version: 1, epoch: 0, rows: [] };
        const next = change(
          ledger,
          tab,
          current.runtimeByChatId[target.chatId]?.activeTurn?.userMessageId,
        );
        if (next === ledger && !receipt && extraMutations.length === 0)
          return [];
        if (archived)
          return [
            {
              type: 'archive.upserted',
              entry: { ...archived, tab: { ...tab, inputDelivery: next } },
            },
          ];
        return [
          {
            type: 'tab.metadata_patched',
            tabId: target.chatId,
            patch: { inputDelivery: next },
          },
          ...extraMutations,
        ];
      },
      {
        source: receipt ? 'renderer-command' : 'provider',
        mutationId:
          mutationId ??
          (receipt?.outcome === 'not_found'
            ? `${receipt.commandId}:steer-author-unavailable`
            : (receipt?.commandId ?? randomUUID())),
        ...(receipt ? { commandResult: receipt } : {}),
        chatIds: [target.chatId],
        ...(beforePublish ? { beforePublish } : {}),
      },
    );
  }

  /**
   * Every write to a chat's delivery ledger. Remote controllers read delivery
   * rows from the session snapshot, which nothing else stales for a change to
   * the ledger alone, so a commit that changes it stales the snapshot
   * (CAN-8909).
   */
  private async transactLedger(
    ...[scope, build, options]: Parameters<
      InputDeliveryRepository['transactWith']
    >
  ): ReturnType<InputDeliveryRepository['transactWith']> {
    let changed = false;
    const commit = await this.repository.transactWith(
      scope,
      (current, revision, context) => {
        const note = (mutations: ChatCoreMutation[]): ChatCoreMutation[] => {
          changed = mutations.some((m) => changesLedger(current, m));
          return mutations;
        };
        const mutations = build(current, revision, context);
        return mutations instanceof Promise
          ? mutations.then(note)
          : note(mutations);
      },
      options,
    );
    if (changed)
      requestDesktopSessionSnapshotInvalidation('chat.input-delivery');
    return commit;
  }

  private async prepare(
    request: ChatSendMessageRequest,
    session?: AgentSession,
    /** Only checking the input: its text is discarded, so nothing is resolved. */
    validateOnly = false,
  ): Promise<string> {
    if (
      request.agentSent ||
      request.agentSenderProvenance ||
      request.hiddenContext?.kind === 'agent-sender-context'
    )
      await revalidateAgentSenderRequest(request);
    if (
      request.agentSendSetup &&
      (await agentSendTargetReadiness(request)) === 'pending'
    )
      throw new AgentSenderContextError(
        'target_not_ready',
        'The target task is still being set up.',
      );
    await assertCoworkChatRootPresent(request.projectId, request.worktreeId);
    const attachmentBaseDir = resolveAgentAttachmentsDir(
      request.projectId,
      request.worktreeId,
    );
    // A custom Bot's attachments sit in its own home (CAN-7410).
    await guardBotEntry(request.projectId, [attachmentBaseDir]);
    // A steered input bypasses the dispatch funnel, so it resolves the active
    // plan captured with it here. Resolution never throws.
    const text = buildSubmittedMessageText({
      ...request,
      pendingSystemInstructions: await resolveTurnPlanInstructions({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        userMessageId: request.userMessageId,
        activePlan: request.activePlan,
        pendingSystemInstructions: request.pendingSystemInstructions,
        // No pairing check reaches here, so a steer never writes plan.md.
        canWrite: () => false,
      }),
      attachmentBaseDir,
      cwd: session?.getSteeringWorkingDirectory?.(),
    });
    // Assets are never silently omitted or replaced with a path that no longer exists.
    await Promise.all(
      (request.attachmentPaths ?? []).map((path) => access(path)),
    );
    // An owner's attached live share message resolves here as at a turn's
    // start (CAN-10119): a steer must never drop it silently.
    const hidden = [
      request.hiddenContext?.text,
      validateOnly
        ? undefined
        : (await resolveLiveShareQuoteContext(request))?.text,
    ].filter((part): part is string => part !== undefined && part.length > 0);
    return hidden.length > 0 ? `${hidden.join('\n\n')}\n\n${text}` : text;
  }

  /**
   * Steers a host-generated input (a fired watcher, an answer, a named
   * automation send or a delegate's message to its root chat) on arrival.
   * Watcher retries share the durable delivery identity, including cancelled
   * inputs. `onClaimed` runs once the ledger durably owns the input.
   */
  async steerGenerated(
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    allowSteering: boolean,
    canSteerNow: () => boolean = () => allowSteering,
    onClaimed?: () => void,
  ): Promise<GeneratedSteeringResult> {
    const isSteeringEligible = (): boolean => allowSteering && canSteerNow();
    const tab = await this.tab(request);
    if (tab.inputDelivery?.rows.some((row) => row.id === request.userMessageId))
      return { status: 'handled' };
    if (!isSteeringEligible()) return { status: 'fallback' };
    const session = await this.sessionFor(request);
    if (
      !isSteeringEligible() ||
      !session?.getSteeringCapabilities?.().steer ||
      !session.submitSteeringInput ||
      session.isDisposed?.()
    )
      return { status: 'fallback' };
    const steering = await this.tabForSteering(request);
    if (!this.steerable(request, steering.tab, session, steering.read))
      return { status: 'fallback' };
    const epoch = tab.inputDelivery?.epoch ?? 0;
    let claimed = false;
    let sent: boolean;
    try {
      sent = await this.steerQueuedInternal(
        request,
        queuedIds,
        {
          commandId: `watcher-steer-${request.userMessageId}`,
          outcome: 'applied',
          entityId: request.chatId,
        },
        () => {
          claimed = true;
          onClaimed?.();
        },
        origin,
        'requeue',
        isSteeringEligible,
        true,
      );
    } catch (error) {
      if (error instanceof RefusedSteerSettlementError) throw error;
      if (error instanceof SteeringEligibilityLostError && !claimed)
        return { status: 'fallback' };
      // A durable attempt is never retried as a full turn after ambiguous I/O.
      // Before admission, a turn ending during preparation can safely fall back.
      const latest = await this.tab(request);
      if (
        latest.inputDelivery?.rows.some(
          (row) => row.id === request.userMessageId,
        )
      )
        return { status: 'handled' };
      if (
        !claimed &&
        !this.isSuspended(request) &&
        (latest.inputDelivery?.epoch ?? 0) === epoch &&
        (!isSteeringEligible() || !session.getSteeringCapabilities?.().steer)
      )
        return { status: 'fallback' };
      throw error;
    }
    const latest = await this.tab(request);
    const deliveryOwner = delegationDeliveryOwnership(request);
    if (!sent && deliveryOwner && !deliveryOwner.isActive())
      return { status: 'handled' };
    if (
      !sent &&
      !this.isSuspended(request) &&
      latest.inputDelivery?.epoch === epoch &&
      isInputLedger(latest.inputDelivery)
    ) {
      const row = latest.inputDelivery.rows.find(
        (candidate) =>
          candidate.id === request.userMessageId &&
          candidate.state === 'cancelled',
      );
      const continuation = row
        ? validOrdinaryContinuation(latest.inputDelivery, row)
        : undefined;
      if (row && (continuation || row.ordinaryContinuation === undefined))
        return {
          status: 'requeue',
          rowId: request.userMessageId,
          epoch,
          ...(continuation ? { continuation } : {}),
        };
    }
    return { status: 'handled' };
  }

  /**
   * Steer a watcher delivery already owned by the host queue. The caller's
   * synchronous guard retains queue ownership until the durable claim; after
   * `claimed` it may validate the claimed operation instead of queue presence.
   */
  async steerQueuedGenerated(
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    canSteerNow: () => boolean,
    claimed: () => void,
  ): Promise<GeneratedSteeringResult> {
    const deliveryOwner = delegationDeliveryOwnership(request);
    const tab = await this.tab(request);
    const existing = tab.inputDelivery?.rows.find(
      (row) => row.id === request.userMessageId,
    );
    // A cancelled or editing row was never delivered and its queue row is
    // still the only copy of the input, so the queue keeps it. Every other
    // state means delivery already owns the input.
    if (existing?.state === 'cancelled' || existing?.state === 'editing')
      return { status: 'fallback' };
    if (existing && existing.state !== 'queued') return { status: 'handled' };
    if (this.isSuspended(request) || !canSteerNow())
      return { status: 'fallback' };
    const session = await this.sessionFor(request);
    if (
      !canSteerNow() ||
      !session?.submitSteeringInput ||
      !session.getSteeringCapabilities?.().steer ||
      session.isDisposed?.()
    )
      return { status: 'fallback' };
    // The session applies no more approval authority than the delivery's own
    // turn would start with (CAN-4821).
    const steering = await this.tabForSteering(request);
    if (!this.steerable(request, steering.tab, session, steering.read))
      return { status: 'fallback' };

    const epoch = tab.inputDelivery?.epoch ?? 0;
    let didClaim = false;
    let watcherDeliveryHeld: ChatWatcherHeldOutcome | undefined;
    let sent: boolean;
    try {
      sent = await this.steerQueuedInternal(
        request,
        queuedIds,
        {
          commandId: `watcher-queued-steer-${randomUUID()}`,
          outcome: 'applied',
          entityId: request.chatId,
        },
        () => {
          didClaim = true;
          claimed();
        },
        origin,
        'requeue',
        canSteerNow,
        true,
        (held): void => {
          watcherDeliveryHeld = held;
        },
      );
    } catch (error) {
      if (error instanceof RefusedSteerSettlementError) throw error;
      if (error instanceof SteeringEligibilityLostError && !didClaim)
        return { status: 'fallback' };
      if (!didClaim && error instanceof OrdinarySteerFallbackError)
        return { status: 'fallback' };
      throw error;
    }

    const latest = await this.tab(request);
    if (!sent && deliveryOwner && !deliveryOwner.isActive())
      return { status: 'handled' };
    if (
      !sent &&
      !this.isSuspended(request) &&
      latest.inputDelivery?.epoch === epoch &&
      isInputLedger(latest.inputDelivery)
    ) {
      const row = latest.inputDelivery.rows.find(
        (candidate) =>
          candidate.id === request.userMessageId &&
          candidate.state === 'cancelled',
      );
      const continuation = row
        ? validOrdinaryContinuation(latest.inputDelivery, row)
        : undefined;
      if (row && (continuation || row.ordinaryContinuation === undefined))
        return {
          status: 'requeue',
          rowId: request.userMessageId,
          epoch,
          ...(continuation ? { continuation } : {}),
          ...(watcherDeliveryHeld ? { watcherDeliveryHeld } : {}),
        };
    }
    return { status: 'handled' };
  }

  /** Returns false only when this attempt was definitively never sent. */
  async steerQueued(
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    receipt: SteerClaim,
    claimed: () => void,
    origin: 'desktop' | 'portal' = 'desktop',
    ordinaryFallback: 'restore' | 'requeue' = 'restore',
    pairing?: SteerPairing,
    /** The host queue row this steer takes; its claim owns that copy. */
    takenQueueId?: string,
    /** A typed send's automatic steer (CAN-8967, CAN-9617). */
    typed?: TypedSteer,
  ): Promise<boolean> {
    return this.steerQueuedInternal(
      request,
      queuedIds,
      receipt,
      claimed,
      origin,
      ordinaryFallback,
      () => true,
      false,
      undefined,
      pairing,
      takenQueueId,
      typed,
    );
  }

  private async steerQueuedInternal(
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    claim: SteerClaim,
    claimed: () => void,
    origin: 'desktop' | 'portal',
    ordinaryFallback: 'restore' | 'requeue',
    canSteerNow: () => boolean,
    checkLiveEligibility: boolean,
    onWatcherHeld?: (held: ChatWatcherHeldOutcome) => void,
    pairing?: SteerPairing,
    takenQueueId?: string,
    typed?: TypedSteer,
  ): Promise<boolean> {
    const {
      commandAttempt = 0,
      queuedMessageId,
      queueRevision = 1,
      precedingQueueIds,
      ...receipt
    } = claim;
    const provenance = request.agentSenderProvenance;
    const workflowSteer =
      queuedMessageId !== undefined &&
      provenance !== undefined &&
      'agentOrigin' in provenance &&
      provenance.agentOrigin !== undefined;
    const mutationId = commandAttempt
      ? `${receipt.commandId}:retry-${commandAttempt}`
      : receipt.commandId;
    const canCommit = steerPairingCheck(pairing);
    assertChatPairingAuthorized(canCommit);
    const handoffsAtSend = browserHandoffs.captureOrigin({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatTabId: request.chatId,
    });
    const deliveryOwner = delegationDeliveryOwnership(request);
    const assertEligible = (): void => {
      if (!canSteerNow() || (deliveryOwner && !deliveryOwner.isActive()))
        throw new SteeringEligibilityLostError();
    };
    if (this.isSuspended(request)) {
      if (checkLiveEligibility) throw new SteeringEligibilityLostError();
      else throw new Error('The chat is stopping or interrupting');
    }
    assertEligible();
    const { tab, read } = await this.tabForSteering(request);
    assertEligible();
    const workOwner = await resolveAiCreditsScopeOwner({
      kind: 'work',
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    });
    assertEligible();
    const modelBlocked = await isModelBlockedByStoredPolicy(
      request.model ?? tab.model,
      workOwner,
    );
    assertEligible();
    if (modelBlocked) {
      if (checkLiveEligibility) throw new SteeringEligibilityLostError();
      throw new Error('This model is blocked by your organization policy.');
    }
    await this.authorize({ ...request, tab });
    assertEligible();
    const session = await this.sessionFor(request);
    assertEligible();
    const caps = session?.getSteeringCapabilities?.();
    if (
      !session?.submitSteeringInput ||
      !caps ||
      session.isDisposed?.() ||
      (checkLiveEligibility && !caps.steer)
    ) {
      if (checkLiveEligibility) throw new SteeringEligibilityLostError();
      throw new Error('Steering is unavailable for the current session');
    }
    if (!inputRequestMatchesNonApprovalSettings(request, tab)) {
      if (checkLiveEligibility) throw new SteeringEligibilityLostError();
      throw new Error(
        'The queued message uses different settings. Keep it queued to send with those settings.',
      );
    }
    if (!caps.steer) {
      if (checkLiveEligibility) throw new SteeringEligibilityLostError();
      throw new OrdinarySteerFallbackError();
    }
    const liveTarget = session.getSteeringTarget?.();
    if (!typed && caps.provider === 'codex') {
      const { runtimeByChatId } = await this.repository.getState(request);
      if (
        !steeringEffortMatches(
          session,
          caps.provider,
          request,
          runtimeByChatId[request.chatId]?.activeTurn?.userMessageId,
          liveTarget,
        )
      ) {
        if (checkLiveEligibility) throw new SteeringEligibilityLostError();
        throw new Error(STEERING_EFFORT_MISMATCH);
      }
    }
    // A typed steer joins only the Claude or Codex turn whose settings its
    // check read; that native turn is pinned as the steer target (CAN-8967,
    // CAN-10286).
    const typedAdmission =
      typed && isTypedSteerProvider(caps.provider)
        ? await agentSessionRuntime().typedSteerMatchesTurn(
            session,
            caps.provider,
            typed.steerTurnId,
            request,
          )
        : undefined;
    const typedTarget = typedAdmission?.target;
    // The one typed admission: the follow-up still matches the pinned turn and
    // the queue still admits it. The claim, its publication and Codex's final
    // pre-send callback all read this, so no condition is checked at only some
    // of them (CAN-9617).
    const admittedTyped: TypedSteer | undefined = typed && {
      steerTurnId: typed.steerTurnId,
      stillAdmitted: () =>
        typedAdmission?.stillMatches() === true && typed.stillAdmitted(),
    };
    if (admittedTyped && (!typedTarget || !admittedTyped.stillAdmitted()))
      throw new Error(TYPED_STEER_UNMATCHED);
    // A refused approval check still transfers the input to ordinary delivery.
    const steeringRead = this.steerable(request, tab, session, read)
      ? read
      : undefined;
    const settingsKey = inputSettingsKey(tab);
    const initialEpoch = tab.inputDelivery?.epoch ?? 0;
    // A picked-up async answer preserves its exact provider payload. Ordinary
    // and manually steered inputs still receive their captured instructions,
    // plan context and attachment prompt.
    const text =
      checkLiveEligibility && request.asyncQuestionId
        ? request.text
        : await this.prepare(request, session);
    assertEligible();
    const attemptId = randomUUID();
    if (workflowSteer)
      this.workflowSteerCommands.set(attemptId, receipt.commandId);
    const workflowReceipt: CommandReceipt | undefined =
      workflowSteer && queuedMessageId !== undefined
        ? {
            ...receipt,
            messageId: request.userMessageId,
            outcome: 'rejected',
            workflowSteerPending: true,
            retryAttempt: commandAttempt + 1,
            workflowSteerRestore: {
              attemptId,
              epoch: initialEpoch,
              queuedMessageId,
              queueRevision,
              precedingQueueIds,
            },
          }
        : undefined;
    const now = Date.now();
    const steeringTarget: SteeringTarget | undefined =
      typedTarget ?? liveTarget;
    let epoch = 0;
    let claimedRootUserMessageId: string | undefined;
    let claimCapabilities = caps;
    const assertEffort = (): void => {
      if (
        !steeringEffortMatches(
          session,
          claimCapabilities.provider,
          request,
          claimedRootUserMessageId,
          steeringTarget,
        )
      ) {
        if (checkLiveEligibility) throw new SteeringEligibilityLostError();
        throw new Error(STEERING_EFFORT_MISMATCH);
      }
    };
    let hostClaimed = false;
    if (deliveryOwner) {
      assertEligible();
      hostClaimed = deliveryOwner.claim();
      if (!hostClaimed) throw new SteeringEligibilityLostError();
    }
    try {
      await this.transactLedger(
        request,
        (current) => {
          const liveCapabilities = checkLiveEligibility
            ? session.getSteeringCapabilities?.()
            : claimCapabilities;
          if (
            checkLiveEligibility &&
            (!canSteerNow() ||
              !liveCapabilities?.steer ||
              !session.submitSteeringInput ||
              session.isDisposed?.())
          )
            throw new SteeringEligibilityLostError();
          if (deliveryOwner && !deliveryOwner.isActive())
            throw new SteeringEligibilityLostError();
          const latest = current.tabsFile.tabs.find(
            (t) => t.id === request.chatId,
          );
          if (
            !latest ||
            !inputSettingsKeyMatchesNonApproval(latest, settingsKey) ||
            this.isSuspended(request) ||
            session.isDisposed?.()
          )
            throw new Error(
              'Chat settings or execution changed. The message remains queued.',
            );
          if (
            request.legacyCodexEffort &&
            (hasPersistentEffort(latest) ||
              hasPersistentEffort(request) ||
              hasPersistentEffort(request.turnOverride))
          )
            throw new LegacyEffortRefusal();
          if (
            latest.inputDelivery !== undefined &&
            !isInputLedger(latest.inputDelivery)
          )
            throw new Error('Unsupported message history version');
          const ledger = latest.inputDelivery ?? {
            version: 1 as const,
            epoch: 0,
            rows: [],
          };
          if (ledger.epoch !== initialEpoch)
            throw new Error(
              'Stop or Interrupt superseded the steering request',
            );
          // Still the named turn and the native turn its check read, with no
          // other input in flight (CAN-8967).
          if (
            admittedTyped &&
            (!isSameSteeringTarget(
              session.getSteeringTarget?.(),
              typedTarget,
            ) ||
              current.runtimeByChatId[request.chatId]?.activeTurn
                ?.userMessageId !== admittedTyped.steerTurnId ||
              ledger.rows.some(
                (row) =>
                  row.id !== request.userMessageId &&
                  (row.queueIntent !== undefined ||
                    row.state === 'sending' ||
                    row.state === 'pending' ||
                    row.state === 'cancelling'),
              ) ||
              !admittedTyped.stillAdmitted())
          )
            throw new Error(TYPED_STEER_UNMATCHED);
          if (
            ledger.rows.some(
              (row) =>
                row.id === request.userMessageId && row.state !== 'queued',
            )
          )
            throw new Error('This message already has a delivery attempt');
          epoch = ledger.epoch;
          // The attempt records the capabilities read inside the claim. Submit
          // refuses it if the session's provider or generation has moved on.
          if (checkLiveEligibility && liveCapabilities)
            claimCapabilities = liveCapabilities;
          claimedRootUserMessageId =
            current.runtimeByChatId[request.chatId]?.activeTurn?.userMessageId;
          assertEffort();
          const previous = ledger.rows.find(
            (row) => row.id === request.userMessageId,
          );
          const row: InputRow = {
            id: request.userMessageId,
            revision: (previous?.revision ?? 0) + 1,
            createdAt: previous?.createdAt ?? now,
            state: 'sending',
            text: request.text,
            payload: request,
            settingsKey,
            origin,
            currentAttemptId: attemptId,
            attempts: [
              ...(previous?.attempts ?? []),
              {
                id: attemptId,
                generation: claimCapabilities.generation,
                provider: claimCapabilities.provider,
                createdAt: now,
                submittedText: text,
                displayText: request.text,
                payloadSnapshot: structuredClone(request),
                ...(steeringTarget ? { target: steeringTarget } : {}),
                rootUserMessageId: claimedRootUserMessageId,
                ...(takenQueueId ? { queueId: takenQueueId } : {}),
              },
            ],
          };
          const currentRuntime = current.runtimeByChatId[request.chatId];
          const deliveryIds: ReadonlySet<string> | undefined =
            checkLiveEligibility
              ? new Set<string>([
                  request.userMessageId,
                  ...(request.consolidatedWatcherUserMessageIds ?? []),
                ])
              : undefined;
          // The claim owns the queue copy it took: it leaves the durable
          // queue in this transaction (CAN-8967).
          const queuedMessagesToRemove = new Set<string>(
            takenQueueId ? [takenQueueId] : [],
          );
          const queuedMessages = currentRuntime?.queuedMessages?.filter(
            (queuedMessage) => {
              if (queuedMessage.id === takenQueueId) return false;
              const matchesClaimedDelivery =
                deliveryIds !== undefined &&
                requestContainsDeliveryId(queuedMessage.request, deliveryIds);
              if (matchesClaimedDelivery) {
                queuedMessagesToRemove.add(queuedMessage.id);
                queuedMessagesToRemove.add(queuedMessage.request.userMessageId);
                for (const id of queuedMessage.request
                  .consolidatedWatcherUserMessageIds ?? []) {
                  queuedMessagesToRemove.add(id);
                }
              }
              return !matchesClaimedDelivery;
            },
          );
          deliveryIds?.forEach((id) => queuedMessagesToRemove.add(id));
          return [
            {
              type: 'tab.metadata_patched',
              tabId: request.chatId,
              patch: {
                inputDelivery: {
                  ...ledger,
                  rows: [...ledger.rows.filter((r) => r.id !== row.id), row],
                },
              },
            },
            {
              type: 'runtime.patched',
              chatId: request.chatId,
              runtime: {
                ...(current.runtimeByChatId[request.chatId] ?? {
                  status: 'streaming',
                }),
                queuedMessageIds: queuedIds().filter(
                  (id) => !queuedMessagesToRemove.has(id),
                ),
                ...(currentRuntime?.queuedMessages && queuedMessages
                  ? { queuedMessages }
                  : {}),
              },
            },
          ];
        },
        {
          source: 'renderer-command',
          mutationId,
          commandResult: workflowReceipt ?? receipt,
          chatIds: [request.chatId],
          beforePublish: () => {
            // Unpaired before the claim: the queue keeps the row (CAN-7947).
            assertChatPairingAuthorized(canCommit);
            if (checkLiveEligibility && !canSteerNow())
              throw new SteeringEligibilityLostError();
            if (deliveryOwner && !deliveryOwner.isActive())
              throw new SteeringEligibilityLostError();
            // The checks above ran while the transaction was built; its write
            // was awaited since. A send queued or a turn adopted meanwhile
            // refuses the claim here, so the row stays queued (CAN-9617).
            if (admittedTyped && !admittedTyped.stillAdmitted())
              throw new Error(TYPED_STEER_UNMATCHED);
            assertEffort();
          },
        },
      );
    } catch (error) {
      if (deliveryOwner && hostClaimed) {
        const durable = await this.attemptIsDurable(
          request,
          request.userMessageId,
          attemptId,
        );
        if (durable === false) {
          deliveryOwner.release();
        } else {
          deliveryOwner.retire();
          try {
            claimed();
          } catch {
            // Retiring is the fail-closed boundary if queue cleanup also fails.
          }
        }
      }
      throw error;
    }
    try {
      claimed(); // The queue may restore on failure only before this durable boundary.
    } catch (error) {
      deliveryOwner?.retire();
      throw error;
    }
    try {
      const submitted = await this.submit(
        request,
        session,
        request.userMessageId,
        attemptId,
        epoch,
        text,
        steeringRead,
        ordinaryFallback,
        canSteerNow,
        checkLiveEligibility,
        deliveryOwner,
        claim,
        handoffsAtSend,
        onWatcherHeld,
        pairing,
        workflowReceipt,
        admittedTyped,
      );
      if (workflowSteer) {
        const row = submitted
          ? undefined
          : (await this.tab(request)).inputDelivery?.rows.find(
              (candidate) => candidate.id === request.userMessageId,
            );
        // The held restore can still deliver it, as an ordinary turn: its
        // replay settles it, from a receipt that says it was refused.
        if (heldSteerRestore(row)) throw workflowSteerPendingError();
        const settledReceipt: CommandReceipt = submitted
          ? receipt
          : {
              ...receipt,
              outcome: row?.state === 'queued' ? 'rejected' : 'not_found',
            };
        await this.update(
          request,
          (ledger) => ledger,
          settledReceipt,
          [],
          undefined,
          `${mutationId}:steer-settled`,
        );
        if (settledReceipt.outcome === 'not_found')
          throw new AgentSenderContextError(
            'not_found',
            'The queued input was no longer available to steer.',
          );
      }
      return submitted;
    } catch (error) {
      deliveryOwner?.retire();
      if (workflowSteer && !isAgentSenderContextError(error))
        throw workflowSteerPendingError();
      throw error;
    } finally {
      this.workflowSteerCommands.delete(attemptId);
    }
  }

  private async submit(
    target: Target,
    session: AgentSession,
    rowId: string,
    attemptId: string,
    epoch: number,
    text: string,
    read: SteeringApprovalRead | undefined,
    ordinaryFallback: 'restore' | 'requeue' = 'restore',
    canSteerNow: () => boolean = () => true,
    checkLiveEligibility = false,
    deliveryOwner?: DelegationDeliveryOwnership,
    claim?: SteerClaim,
    capturedHandoffs?: string[],
    onWatcherHeld?: (held: ChatWatcherHeldOutcome) => void,
    pairing?: SteerPairing,
    workflowReceipt?: CommandReceipt,
    typed?: TypedSteer,
  ): Promise<boolean> {
    const canCommit = steerPairingCheck(pairing);
    const presentationOrigin = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatTabId: target.chatId,
    };
    const handoffsAtSend =
      capturedHandoffs ?? browserHandoffs.captureOrigin(presentationOrigin);
    let tab = await this.tab(target);
    let row = tab.inputDelivery?.rows.find(
      (candidate) => candidate.id === rowId,
    );
    const markNeverSentAndRelease = async (
      reason: string,
      refusal: ChatInputRefusal | undefined,
      receipt?: SteerRefusalReceipt,
    ): Promise<void> => {
      // Every refusal of a typed steer returns its row to the queue head while
      // its attempt and epoch still hold; the restore checks both (CAN-8967).
      if (typed) {
        let restored: boolean;
        try {
          restored = await this.restoreRejectedAsOrdinary(
            target,
            rowId,
            attemptId,
            epoch,
            reason,
            ordinaryFallback,
            refusal,
            { site: 'not-steerable', rowCanCommit: pairing?.row, typed: true },
          );
        } catch (error) {
          deliveryOwner?.retire();
          throw new RefusedSteerSettlementError(error);
        }
        if (restored) {
          deliveryOwner?.release();
          return;
        }
      }
      try {
        await this.markNeverSent(
          target,
          rowId,
          attemptId,
          undefined,
          reason,
          refusal,
          receipt,
        );
      } catch (error) {
        deliveryOwner?.retire();
        throw error;
      }
      deliveryOwner?.release();
    };
    const settleUnavailableAuthor = (
      commandId: string,
      message: string,
    ): Promise<void> =>
      markNeverSentAndRelease(
        'agent_send:agent_origin_unavailable',
        undefined,
        {
          commandId,
          outcome: 'not_found',
          reason: message,
          workflowSteerRefusal: 'agent_origin_unavailable',
        },
      );
    const notSteerable = chatInputRefusal('session-not-steerable');
    // Preparation, durable admission and the final snapshot can all outlive
    // watcher authority. Revalidate at the last awaited provider boundary.
    if (row?.payload.watcherFired && row.payload.watcherDeliveryId) {
      const authority = watcherDeliveryAuthorityGeneration();
      const check = await this.checkWatcherIngress(row.payload);
      if (check.allowed) {
        // Stop or a settings change can land during authorization.
        tab = await this.tab(target);
        row = tab.inputDelivery?.rows.find(
          (candidate) => candidate.id === rowId,
        );
      }
      // An access, account or owner change during authorization or the
      // re-read makes the decision stale. Hold so the queue reauthorizes.
      const heldReason = !check.allowed
        ? check.reason
        : watcherDeliveryAuthorityGeneration() !== authority
          ? 'runtime_unavailable'
          : undefined;
      if (heldReason) {
        try {
          const restored = await this.restoreRejectedAsOrdinary(
            target,
            rowId,
            attemptId,
            epoch,
            heldReason,
            ordinaryFallback,
            undefined,
            {
              site: 'watcher-held',
              rowCanCommit: pairing?.row,
              typed: typed !== undefined,
            },
          );
          if (!restored)
            await this.markNeverSent(
              target,
              rowId,
              attemptId,
              undefined,
              heldReason,
              undefined,
            );
        } catch (error) {
          deliveryOwner?.retire();
          throw new RefusedSteerSettlementError(error);
        }
        deliveryOwner?.release();
        onWatcherHeld?.({ outcome: 'held', reason: heldReason });
        return false;
      }
    }
    // The steering agent may have lost access while delivery was prepared.
    const steeringActor = claim?.agentSteeringActor;
    if (steeringActor) {
      const authority = watcherDeliveryAuthorityGeneration();
      let allowed = true;
      try {
        await revalidateAgentSteeringActor(
          steeringActor,
          target.projectId,
          row?.payload.agentSenderProvenance,
        );
        tab = await this.tab(target);
        row = tab.inputDelivery?.rows.find(
          (candidate) => candidate.id === rowId,
        );
      } catch (error) {
        if (!isAgentSenderContextError(error)) throw error;
        allowed = false;
      }
      if (!allowed || watcherDeliveryAuthorityGeneration() !== authority) {
        try {
          const restored = await this.restoreRejectedAsOrdinary(
            target,
            rowId,
            attemptId,
            epoch,
            'agent_send:not_found',
            ordinaryFallback,
            undefined,
            {
              site: 'steering-actor',
              rowCanCommit: pairing?.row,
              typed: typed !== undefined,
            },
          );
          if (!restored)
            await this.markNeverSent(
              target,
              rowId,
              attemptId,
              undefined,
              'agent_send:not_found',
              undefined,
            );
        } catch (error) {
          deliveryOwner?.retire();
          throw new RefusedSteerSettlementError(error);
        }
        deliveryOwner?.release();
        // Report the refusal to the steering caller rather than a steer.
        throw new AgentSenderContextError(
          'not_found',
          'The target chat is not available.',
        );
      }
    }
    if (row?.payload.agentSenderProvenance) {
      const claimedRow = row;
      const payload = row.payload;
      try {
        const authority = watcherDeliveryAuthorityGeneration();
        await revalidateAgentSenderRequest(payload);
        tab = await this.tab(target);
        row = tab.inputDelivery?.rows.find(
          (candidate) => candidate.id === rowId,
        );
        if (watcherDeliveryAuthorityGeneration() !== authority)
          throw new AgentSenderContextError(
            'owner_context_unavailable',
            'Agent send authority changed during delivery.',
          );
      } catch (error) {
        if (!isAgentSenderContextError(error)) throw error;
        const reason = `agent_send:${error.code}`;
        if (
          claim?.agentSteeringActor?.kind === 'pipeline' &&
          error.code === 'agent_origin_unavailable'
        ) {
          await settleUnavailableAuthor(claim.commandId, error.message);
          throw error;
        }
        if (isWorkflowAuthorLookupUnavailable(error, payload)) {
          if (workflowReceipt) {
            try {
              await this.restoreWorkflowSteer(
                target,
                { ...workflowReceipt, reason: error.message },
                pairing?.row,
              );
            } catch (settlementError) {
              deliveryOwner?.retire();
              throw new RefusedSteerSettlementError(settlementError);
            }
            this.recordRowOutcome(
              target,
              claimedRow,
              attemptId,
              'rejected-requeued',
              {},
            );
            deliveryOwner?.release();
            throw error;
          }
          try {
            if (
              await this.restoreRejectedAsOrdinary(
                target,
                rowId,
                attemptId,
                epoch,
                reason,
                ordinaryFallback,
                undefined,
                {
                  site: 'workflow-author',
                  rowCanCommit: pairing?.row,
                  typed: typed !== undefined,
                },
              )
            ) {
              deliveryOwner?.release();
              return false;
            }
          } catch (settlementError) {
            deliveryOwner?.retire();
            throw new RefusedSteerSettlementError(settlementError);
          }
        }
        await markNeverSentAndRelease(reason, undefined);
        return false;
      }
    }
    if (
      this.isSuspended(target) ||
      !isInputLedger(tab.inputDelivery) ||
      tab.inputDelivery.epoch !== epoch ||
      !session.submitSteeringInput
    ) {
      await markNeverSentAndRelease(
        'Submission was superseded by Stop or Interrupt',
        chatInputRefusal('handoff-interrupted'),
      );
      return false;
    }
    const caps = session.getSteeringCapabilities?.();
    row = tab.inputDelivery.rows.find((candidate) => candidate.id === rowId);
    const attempt = row?.attempts.find(
      (candidate) => candidate.id === attemptId,
    );
    if (
      !caps ||
      session.isDisposed?.() ||
      !row ||
      !inputSettingsKeyMatchesNonApproval(tab, row.settingsKey) ||
      row.currentAttemptId !== attemptId ||
      !attempt
    ) {
      await markNeverSentAndRelease(
        'The active session no longer accepts steering',
        notSteerable,
      );
      return false;
    }
    // The session may have applied a looser mode or gained a grant, or the
    // chat's authority narrowed, while the message was being prepared; the
    // message then gets its own turn (CAN-4821). Recomputed from this tab and
    // the read made before the steer, which it refuses once stale. Reuses the
    // refusal above, so no new row copy is shown.
    const turn = read && steeringTurnApproval(row.payload, tab, read);
    if (
      turn === undefined ||
      !sessionApprovalWithinTurn(
        session.getAppliedApprovalMode?.(),
        session.getAppliedApprovalRules?.(),
        turn,
        tab.sessionApprovalRules ?? [],
      )
    ) {
      const reason = 'The active session no longer accepts steering';
      try {
        const restored = await this.restoreRejectedAsOrdinary(
          target,
          rowId,
          attemptId,
          epoch,
          reason,
          ordinaryFallback,
          notSteerable,
          {
            site: 'approval-mismatch',
            rowCanCommit: pairing?.row,
            typed: typed !== undefined,
          },
        );
        if (restored) {
          deliveryOwner?.release();
          return false;
        }
      } catch (error) {
        deliveryOwner?.retire();
        throw new RefusedSteerSettlementError(error);
      }
      await markNeverSentAndRelease(reason, notSteerable);
      return false;
    }
    // Unpaired after the claim, at the final check or at the handoff: the
    // input goes back to the queue under its own sender's check, or is never
    // sent once that sender is unpaired too (CAN-7947).
    const settleRevokedSteer = async (): Promise<false> => {
      const refusal = chatInputRefusal('handoff-interrupted');
      try {
        const restored = await this.restoreRejectedAsOrdinary(
          target,
          rowId,
          attemptId,
          epoch,
          CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
          ordinaryFallback,
          refusal,
          {
            site: 'pairing-revoked',
            rowCanCommit: pairing?.row,
            typed: typed !== undefined,
          },
        );
        if (restored) {
          deliveryOwner?.release();
          return false;
        }
      } catch (error) {
        deliveryOwner?.retire();
        throw new RefusedSteerSettlementError(error);
      }
      await markNeverSentAndRelease(
        CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
        refusal,
      );
      return false;
    };
    if (canCommit && !canCommit()) return settleRevokedSteer();
    // Pin Codex's applied effort through the final pre-send callback, along
    // with the workflow, pairing and typed steer fences.
    const effortRequest = attempt.payloadSnapshot ?? row.payload;
    const effortStillMatches = (): boolean =>
      steeringEffortMatches(
        session,
        caps.provider,
        effortRequest,
        attempt.rootUserMessageId,
        attempt.target,
      );
    const needsTurnFence = Boolean(
      workflowReceipt ||
      canCommit ||
      typed ||
      (caps.provider === 'codex' &&
        session.getAppliedCodexThinkingLevel !== undefined),
    );
    const handoff =
      needsTurnFence && attempt.rootUserMessageId !== undefined
        ? {
            expectedTurnId: attempt.rootUserMessageId,
            canHandoff: (): boolean =>
              (canCommit?.() ?? true) &&
              (typed?.stillAdmitted() ?? true) &&
              effortStillMatches(),
          }
        : undefined;
    const effortMatches = effortStillMatches();
    const steerable =
      (!needsTurnFence || handoff !== undefined) &&
      effortMatches &&
      caps.steer &&
      attempt.generation === caps.generation &&
      attempt.provider === caps.provider &&
      (!checkLiveEligibility || canSteerNow()) &&
      (!deliveryOwner || deliveryOwner.isActive());
    // A turn binds at most 64 distinct inputs (contracts §9.7): take this
    // input's slot before the provider sees it, or leave it for the next turn.
    if (!steerable || !reserveTurnBindingSlot(target, rowId)) {
      const [reason, refusal] = steerable
        ? [
            'The active turn has no binding slot left',
            chatInputRefusal('not-steerable'),
          ]
        : [
            effortMatches
              ? 'The active session no longer accepts steering'
              : STEERING_EFFORT_MISMATCH,
            notSteerable,
          ];
      try {
        const restored = await this.restoreRejectedAsOrdinary(
          target,
          rowId,
          attemptId,
          epoch,
          reason,
          ordinaryFallback,
          refusal,
          {
            site: 'not-steerable',
            rowCanCommit: pairing?.row,
            typed: typed !== undefined,
          },
        );
        if (restored) {
          deliveryOwner?.release();
          return false;
        }
      } catch (error) {
        deliveryOwner?.retire();
        throw new RefusedSteerSettlementError(error);
      }
      await markNeverSentAndRelease(reason, refusal);
      return false;
    }
    if (workflowReceipt) {
      const authority = watcherDeliveryAuthorityGeneration();
      const checkClaim = (
        ledger: InputLedger | undefined,
        currentTab: PersistedChatTab,
        rootUserMessageId: string | undefined,
      ): void => {
        const current = ledger?.rows.find(
          (candidate) => candidate.id === rowId,
        );
        if (
          ledger?.epoch !== epoch ||
          rootUserMessageId !== attempt.rootUserMessageId ||
          current?.state !== 'sending' ||
          current.currentAttemptId !== attemptId ||
          !inputSettingsKeyMatchesNonApproval(currentTab, current.settingsKey)
        )
          throw workflowSteerPendingError();
        const currentTurn =
          read && steeringTurnApproval(current.payload, currentTab, read);
        if (
          !currentTurn ||
          !sessionApprovalWithinTurn(
            session.getAppliedApprovalMode?.(),
            session.getAppliedApprovalRules?.(),
            currentTurn,
            currentTab.sessionApprovalRules ?? [],
          )
        )
          throw workflowSteerPendingError();
      };
      const checkHandoff = (): void => {
        const current = session.getSteeringCapabilities?.();
        assertChatPairingAuthorized(canCommit);
        if (
          this.isSuspended(target) ||
          watcherDeliveryAuthorityGeneration() !== authority ||
          !current?.steer ||
          current.generation !== caps.generation ||
          current.provider !== caps.provider ||
          session.isDisposed?.() ||
          !effortStillMatches()
        )
          throw workflowSteerPendingError();
      };
      try {
        const {
          workflowSteerRestore: restore,
          retryAttempt: _retry,
          ...handoffReceipt
        } = workflowReceipt;
        void _retry;
        if (!restore) throw workflowSteerPendingError();
        // Once the provider might receive this input, replay can no longer
        // prove that it is safe to put back in the queue.
        await this.update(
          target,
          (ledger, currentTab, rootUserMessageId) => {
            checkClaim(ledger, currentTab, rootUserMessageId);
            return ledger;
          },
          {
            ...handoffReceipt,
            workflowSteerAttempt: {
              attemptId,
              epoch,
              queuedMessageId: restore.queuedMessageId,
            },
          },
          [],
          checkHandoff,
          `${workflowReceipt.commandId}:steer-handoff-${attemptId}`,
        );
        // The author chat can be archived while the handoff receipt is written.
        await revalidateAgentSenderRequest(row.payload);
        const marked = await this.repository.getState(target);
        const markedTab = marked.tabsFile.tabs.find(
          (candidate) =>
            candidate.id === target.chatId && candidate.kind !== 'file',
        );
        if (!markedTab) throw workflowSteerPendingError();
        checkClaim(
          markedTab.inputDelivery,
          markedTab,
          marked.runtimeByChatId[target.chatId]?.activeTurn?.userMessageId,
        );
        checkHandoff();
      } catch (error) {
        releaseTurnBindingSlot(target, rowId);
        if (
          isAgentSenderContextError(error) &&
          error.code === 'agent_origin_unavailable'
        ) {
          await settleUnavailableAuthor(
            workflowReceipt.commandId,
            error.message,
          ).catch(async (settlementError: unknown) => {
            await this.abortWorkflowSteerHandoff(
              target,
              workflowReceipt,
              pairing?.row,
            );
            throw settlementError;
          });
          throw error;
        }
        await this.abortWorkflowSteerHandoff(
          target,
          workflowReceipt,
          pairing?.row,
        );
        throw error;
      }
    }
    // No await between final epoch/capability check and provider handoff.
    let result: Awaited<
      ReturnType<NonNullable<AgentSession['submitSteeringInput']>>
    >;
    if (handoffsAtSend.length)
      this.handoffsByAttempt.set(attemptId, handoffsAtSend);
    // A Bot chat's running turn keeps its memory admission only while every
    // input it answers is the person's own (BOTS-25 phase 02c, R8-D02);
    // recorded before the provider can act on this input.
    recordBotChatSteeredInput({
      ...(attempt.payloadSnapshot ?? row.payload),
      origin: row.origin,
    });
    const submit = session.submitSteeringInput.bind(session);
    let invoked = false;
    try {
      result = await handOffWithPairingCheck(canCommit, () => {
        invoked = true;
        return submit(text, attemptId, rowId, attempt.target, handoff);
      });
    } catch (error) {
      if (
        error instanceof ChatSendAuthorizationRevokedError &&
        (!workflowReceipt || !invoked)
      ) {
        // Refused before the provider saw it, so it was never sent.
        releaseTurnBindingSlot(target, rowId);
        if (workflowReceipt) {
          await this.abortWorkflowSteerHandoff(
            target,
            workflowReceipt,
            pairing?.row,
          );
          throw workflowSteerPendingError();
        }
        return settleRevokedSteer();
      }
      // The error is not kept: its message can quote the submitted input.
      deliveryOwner?.retire();
      await this.observe(target, {
        type: 'canopy_input_delivery',
        provider: caps.provider,
        generation: caps.generation,
        attemptId,
        phase: 'unknown',
        failure: chatInputDeliveryFailure('handoff-error'),
      });
      return true;
    }

    if (result.kind === 'rejected') {
      // A proven refusal frees the slot; an uncertain outcome keeps it.
      releaseTurnBindingSlot(target, rowId);
      this.handoffsByAttempt.delete(attemptId);
      // Codex's pre-write pairing guard refuses with an interrupted handoff
      // and an ordinary fallback: settle that as revoked (CAN-8518). Every
      // other refusal keeps its own cause and fallback.
      if (
        result.fallback === 'ordinary' &&
        result.refusal?.code === 'handoff-interrupted' &&
        canCommit &&
        !canCommit()
      )
        return settleRevokedSteer();
      try {
        if (result.fallback === 'ordinary') {
          const restored = await this.restoreRejectedAsOrdinary(
            target,
            rowId,
            attemptId,
            epoch,
            result.reason,
            ordinaryFallback,
            result.refusal,
            {
              site: 'provider-refusal',
              rowCanCommit: pairing?.row,
              typed: typed !== undefined,
            },
          );
          if (restored) {
            deliveryOwner?.release();
            return false;
          }
        }
        await this.markNeverSent(
          target,
          rowId,
          attemptId,
          undefined,
          result.reason,
          result.refusal,
        );
        deliveryOwner?.release();
        return false;
      } catch (error) {
        deliveryOwner?.retire();
        throw new RefusedSteerSettlementError(error);
      }
    }

    if (result.kind === 'pending') {
      const settlement = result.settlement?.then(
        (admission) => ({ settled: true as const, admission }),
        () => ({ settled: false as const }),
      );
      // The provider holds the input but has not confirmed it yet. The row
      // reads as sending without counterfeit admission evidence; the
      // attempt stays correlated, so a later event settles it.
      await this.markAwaitingConfirmation(target, rowId, attemptId, epoch);
      if (settlement) {
        void settlement
          .then((resolution) => {
            if (!resolution.settled) {
              logMainProcessWarn(
                '[chat-input-delivery] Late steering settlement could not be applied.',
              );
              return;
            }
            if (resolution.admission.attemptId === attemptId) {
              if (resolution.admission.kind === 'accepted')
                this.settleAcceptedSteerHandoffs(
                  target,
                  row,
                  attemptId,
                  handoffsAtSend,
                );
              else if (resolution.admission.kind === 'rejected')
                this.handoffsByAttempt.delete(attemptId);
            }
            return this.applyLateSubmitSettlement(
              target,
              caps,
              rowId,
              attemptId,
              epoch,
              ordinaryFallback,
              resolution.admission,
              deliveryOwner,
              pairing?.row,
              typed !== undefined,
            );
          })
          .catch(() => {
            logMainProcessWarn(
              '[chat-input-delivery] Late steering settlement could not be applied.',
            );
          });
      }
      return true;
    }

    if (result.kind === 'accepted')
      this.settleAcceptedSteerHandoffs(target, row, attemptId, handoffsAtSend);
    if (result.kind === 'unknown') deliveryOwner?.retire();

    await this.observe(
      target,
      result.kind === 'accepted'
        ? {
            type: 'canopy_input_delivery',
            provider: caps.provider,
            generation: caps.generation,
            attemptId,
            phase: 'accepted',
          }
        : {
            type: 'canopy_input_delivery',
            provider: caps.provider,
            generation: caps.generation,
            attemptId,
            phase: 'unknown',
            ...(result.failure ? { failure: result.failure } : {}),
          },
    );
    return true;
  }

  /**
   * An accepted steer answers the browser handoffs pinned when it was sent:
   * a person's reply releases them, and an automation or hook turn records
   * its presentation source instead.
   */
  private settleAcceptedSteerHandoffs(
    target: Target,
    row: InputRow | undefined,
    attemptId: string,
    handoffsAtSend: readonly string[],
  ): void {
    this.handoffsByAttempt.delete(attemptId);
    if (!row) return;
    const presentationOrigin = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatTabId: target.chatId,
    };
    // A steer joins a turn that is already running; it never relabels it
    // from its own markers, so a watcher steered into the person's turn
    // leaves that turn theirs (CAN-10531 records only turn starts).
    const source = resolvePresentationSource(
      row.payload,
      row.origin === 'portal' ? 'portal' : 'user',
    );
    if (source === 'user' || source === 'portal') {
      for (const id of handoffsAtSend) browserHandoffs.release(id);
    } else if (source === 'automation' || source === 'hook') {
      const active = capturePresentationTurn(presentationOrigin);
      recordPresentationTurn(
        presentationChatKey(presentationOrigin),
        active?.turnId ?? row.id,
        source,
      );
    }
  }

  private async applyLateSubmitSettlement(
    target: Target,
    capabilities: ChatSteeringCapabilities,
    rowId: string,
    attemptId: string,
    epoch: number,
    ordinaryFallback: 'restore' | 'requeue',
    result: ChatInputAdmission,
    deliveryOwner?: DelegationDeliveryOwnership,
    /** A remote row's sender check, re-attached if the row goes back (CAN-7947). */
    rowCanCommit?: ChatPairingCheck,
    typed = false,
  ): Promise<void> {
    if (result.attemptId !== attemptId) return;

    if (result.kind === 'rejected') {
      releaseTurnBindingSlot(target, rowId);
      try {
        if (result.fallback === 'ordinary') {
          const restored = await this.restoreRejectedAsOrdinary(
            target,
            rowId,
            attemptId,
            epoch,
            result.reason,
            ordinaryFallback,
            result.refusal,
            {
              site: 'late-settlement',
              rowCanCommit,
              lateSettlement: true,
              typed,
            },
          );
          if (restored) {
            deliveryOwner?.release();
            return;
          }
        }
        const markedNeverSent = await this.markNeverSent(
          target,
          rowId,
          attemptId,
          epoch,
          result.reason,
          result.refusal,
        );
        if (markedNeverSent) deliveryOwner?.release();
        else deliveryOwner?.retire();
      } catch (error) {
        deliveryOwner?.retire();
        throw error;
      }
      return;
    }

    const fence: PendingSubmitSettlementFence = {
      rowId,
      epoch,
      matched: false,
    };
    if (result.kind === 'unknown') deliveryOwner?.retire();
    try {
      await this.observeWithResult(
        target,
        result.kind === 'accepted'
          ? {
              type: 'canopy_input_delivery',
              provider: capabilities.provider,
              generation: capabilities.generation,
              attemptId,
              phase: 'accepted',
            }
          : {
              type: 'canopy_input_delivery',
              provider: capabilities.provider,
              generation: capabilities.generation,
              attemptId,
              phase: 'unknown',
              ...(result.failure ? { failure: result.failure } : {}),
            },
        fence,
      );
      if (!fence.matched) deliveryOwner?.retire();
    } catch (error) {
      deliveryOwner?.retire();
      throw error;
    }
  }

  private async markAwaitingConfirmation(
    target: Target,
    rowId: string,
    attemptId: string,
    epoch: number,
  ): Promise<void> {
    await this.update(target, (ledger) =>
      ledger.epoch === epoch &&
      !this.isSuspended(target) &&
      ledger.rows.some(
        (row) =>
          row.id === rowId &&
          row.currentAttemptId === attemptId &&
          row.state === 'sending',
      )
        ? {
            ...ledger,
            rows: ledger.rows.map((row) =>
              row.id === rowId
                ? { ...row, revision: row.revision + 1, state: 'pending' }
                : row,
            ),
          }
        : ledger,
    );
  }

  private async restoreRejectedAsOrdinary(
    target: Target,
    rowId: string,
    attemptId: string,
    epoch: number,
    reason: string,
    ordinaryFallback: 'restore' | 'requeue',
    refusal: ChatInputRefusal | undefined,
    restore: SteerRestore,
  ): Promise<boolean> {
    const restoringKey = `${this.key(target)}:${rowId}`;
    this.steerRestorations.add(restoringKey);
    try {
      return await this.restoreRejectedAsOrdinaryOnce(
        target,
        rowId,
        attemptId,
        epoch,
        reason,
        ordinaryFallback,
        refusal,
        restore,
      );
    } finally {
      // On 'requeue' the queue restores the row itself, after this returns:
      // it releases the marker once that restore settles. A late settlement
      // restores it here instead, so it releases here too (CAN-8550).
      if (ordinaryFallback === 'restore' || restore.lateSettlement === true)
        this.releaseSteerRestoration(target, rowId);
    }
  }

  /**
   * The only release of a refused steer's restore marker: by this method on
   * 'restore', and by the queue once its own restore of a 'requeue' row
   * settles, on every path (CAN-8550).
   */
  releaseSteerRestoration(target: Target, rowId: string): void {
    this.steerRestorations.delete(`${this.key(target)}:${rowId}`);
  }

  /**
   * True while a refused steer is handing this row back, so recovery leaves
   * its continuation to that restore (CAN-8550).
   */
  isRestoringSteer(target: Target, rowId: string): boolean {
    return this.steerRestorations.has(`${this.key(target)}:${rowId}`);
  }

  /**
   * A remote row recovery found with a continuation goes back only under its
   * sender's live check, which recovery doesn't have. It stays here as not
   * sent, for Resend or Delete on this computer (CAN-8550).
   */
  async settleUncheckedContinuation(
    target: Target,
    rowId: string,
    continuation: { attemptId: string; epoch: number },
  ): Promise<void> {
    await this.update(target, (ledger) => ({
      ...ledger,
      rows: ledger.rows.map((candidate) => {
        if (
          candidate.id !== rowId ||
          candidate.state !== 'cancelled' ||
          candidate.ordinaryContinuation?.attemptId !==
            continuation.attemptId ||
          candidate.ordinaryContinuation.epoch !== continuation.epoch ||
          // Stale since recovery read it (a Stop moved the epoch): leave it.
          validOrdinaryContinuation(ledger, candidate) === undefined
        )
          return candidate;
        const { ordinaryContinuation: _settled, ...rest } = candidate;
        void _settled;
        return {
          ...rest,
          revision: candidate.revision + 1,
          reason: CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
        };
      }),
    }));
  }

  private async restoreRejectedAsOrdinaryOnce(
    target: Target,
    rowId: string,
    attemptId: string,
    epoch: number,
    reason: string,
    ordinaryFallback: 'restore' | 'requeue',
    refusal: ChatInputRefusal | undefined,
    { rowCanCommit, lateSettlement = false, typed = false }: SteerRestore,
  ): Promise<boolean> {
    if (rowCanCommit && !rowCanCommit()) return false;
    // This method restores the row on 'restore' and on a late settlement. Its
    // intent stays on the row until that restore lands (CAN-8517). A typed
    // steer's intent is marked, so it returns to the head, and a late one
    // returns ordinary-only (CAN-8967).
    const mark = typed ? TYPED_STEER_INTENT_MARK : '';
    const commandId =
      ordinaryFallback === 'restore' && !(typed && lateSettlement)
        ? `${STEER_RESTORE_INTENT}${mark}${attemptId}`
        : lateSettlement
          ? `${STEER_REQUEUE_INTENT}${mark}${attemptId}`
          : undefined;
    const intentKey = `${this.key(target)}:${rowId}:${commandId}`;
    // A workflow steer's refusal is recorded with the cancellation and its
    // restore intent, so no restart can separate them.
    const workflowCommandId = this.workflowSteerCommands.get(attemptId);
    this.workflowSteerCommands.delete(attemptId);
    const pending = workflowCommandId
      ? await this.repository.getReceipt(target, workflowCommandId)
      : undefined;
    const refused = pending?.workflowSteerPending
      ? { ...pending, workflowSteerRefused: true as const }
      : undefined;
    if (commandId && rowCanCommit)
      this.queueIntentChecks.set(intentKey, rowCanCommit);
    else if (commandId) this.localSteerRestores.add(intentKey);
    const fallback: { row?: InputRow } = {};
    await this.update(
      target,
      (ledger, tab) => {
        fallback.row = undefined;
        const row = ledger.rows.find((candidate) => candidate.id === rowId);
        if (
          !row ||
          ledger.epoch !== epoch ||
          this.isSuspended(target) ||
          // Ordinary delivery re-reads approval authority when its turn starts,
          // so a message narrower than the chat still goes that way. A typed
          // send keeps its own settings and goes back either way (CAN-8967).
          (!typed && !inputRequestMatchesNonApprovalSettings(row.payload, tab))
        ) {
          return ledger;
        }
        if (
          row.currentAttemptId !== attemptId ||
          !['sending', 'pending'].includes(row.state)
        ) {
          return ledger;
        }
        const {
          ordinaryContinuation: _previousContinuation,
          ...rowWithoutContinuation
        } = row;
        void _previousContinuation;
        const cancelled: InputRow = {
          ...rowWithoutContinuation,
          revision: row.revision + 1,
          state: 'cancelled',
          reason: `${reason.replace(/\.$/, '')}. Falling back to ordinary delivery.`,
          ...(isGeneratedInputRequest(row.payload)
            ? { ordinaryContinuation: { attemptId, epoch: ledger.epoch } }
            : {}),
          ...(commandId
            ? {
                queueIntent: {
                  commandId,
                  epoch: ledger.epoch,
                  remote:
                    rowCanCommit !== undefined ||
                    row.payload.remoteInput === true,
                },
              }
            : {}),
        };
        fallback.row = cancelled;
        return {
          ...ledger,
          rows: ledger.rows.map((candidate) =>
            candidate.id === rowId ? cancelled : candidate,
          ),
        };
      },
      refused,
      [],
      undefined,
      // Its own mutation id: the workflow's command id already committed.
      refused ? `${refused.commandId}:steer-refused-${attemptId}` : undefined,
    );
    const cancelled = fallback.row;
    if (!cancelled) {
      this.queueIntentChecks.delete(intentKey);
      this.localSteerRestores.delete(intentKey);
      return false;
    }
    // On a plain 'requeue', the caller hands the row back to its queue.
    let restored: QueueRestore = 'restored';
    try {
      if (cancelled.queueIntent)
        restored = await this.restoreQueueContinuation(
          target,
          cancelled,
          epoch,
          rowCanCommit,
          // Late settlements return ordinary-only, without a steer reason.
          typed && !lateSettlement ? refusal?.code : undefined,
        );
    } catch (error) {
      if (cancelled.queueIntent)
        await this.dropSteerIntent(
          target,
          rowId,
          cancelled.queueIntent.commandId,
        );
      this.recordRowOutcome(target, cancelled, attemptId, 'rejected-final', {
        refusal,
      });
      throw error;
    }
    // Its sender was unpaired while the restore waited: never sent, and the
    // row says so instead of the fallback it didn't get.
    this.recordRowOutcome(
      target,
      cancelled,
      attemptId,
      restored === 'revoked' ? 'rejected-final' : 'rejected-requeued',
      { refusal },
    );
    return restored !== 'revoked';
  }

  /**
   * A refused steer's restore that failed for good: its intent and
   * continuation go, so no retry or recovery sends it later (CAN-8517).
   */
  private async dropSteerIntent(
    target: Target,
    rowId: string,
    commandId: string,
  ): Promise<void> {
    await this.update(target, (ledger) => ({
      ...ledger,
      rows: ledger.rows.map((candidate) =>
        candidate.id === rowId && candidate.queueIntent?.commandId === commandId
          ? {
              ...withoutContinuation(candidate),
              revision: candidate.revision + 1,
              queueIntent: undefined,
            }
          : candidate,
      ),
    }));
    await this.releaseQueueCheckIfSettled(target, rowId, commandId);
  }

  /**
   * Retries refused steers' restores that found the queue held, or that a
   * restart interrupted, in this epoch (CAN-8517).
   */
  async retryHeldSteerRestores(target: Target): Promise<void> {
    const ledger = (await this.tab(target)).inputDelivery;
    if (!isInputLedger(ledger)) return;
    for (const row of ledger.rows) {
      const intent = row.queueIntent;
      if (
        row.state !== 'cancelled' ||
        !intent ||
        !isSteerRestoreIntent(intent.commandId) ||
        intent.epoch !== ledger.epoch
      )
        continue;
      let restored: QueueRestore;
      try {
        restored = await this.restoreQueueContinuation(
          target,
          row,
          ledger.epoch,
        );
      } catch (error) {
        // Superseded (sent, edited or stopped meanwhile): the rest still go.
        logMainProcessWarn('Skipped a refused steer restore', error);
        await this.dropSteerIntent(target, row.id, intent.commandId);
        continue;
      }
      // Held again: the queue retries the rest once it frees.
      if (restored === 'held') return;
    }
  }

  private async abortWorkflowSteerHandoff(
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ): Promise<void> {
    const intent = receipt.workflowSteerRestore;
    if (!intent) throw workflowSteerPendingError();
    // Persist proof of the abort before the separate queue write. A replay can
    // restore the input if that write fails or the app closes in between.
    await this.update(
      target,
      (ledger) => ledger,
      receipt,
      [],
      undefined,
      `${receipt.commandId}:steer-abort-${intent.attemptId}`,
    );
    await this.restoreWorkflowSteer(target, receipt, canCommit);
  }

  async restoreWorkflowSteer(
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ): Promise<'applied' | 'rejected' | 'not_found' | void> {
    const intent = receipt.workflowSteerRestore;
    if (!intent || !receipt.messageId) throw workflowSteerPendingError();
    const { inputDelivery: ledger } = await this.tab(target);
    const row = ledger?.rows.find(
      (candidate) => candidate.id === receipt.messageId,
    );
    if (
      ledger?.epoch !== intent.epoch ||
      row?.currentAttemptId !== intent.attemptId
    ) {
      const reason = 'The queued input was no longer available to steer.';
      await this.update(
        target,
        (current) => {
          if (current.epoch === intent.epoch) return current;
          return {
            ...current,
            rows: current.rows.map((candidate) =>
              candidate.id === receipt.messageId &&
              candidate.currentAttemptId === intent.attemptId &&
              (candidate.state === 'sending' || candidate.state === 'uncertain')
                ? {
                    ...candidate,
                    state: 'cancelled',
                    revision: candidate.revision + 1,
                    reason,
                  }
                : candidate,
            ),
          };
        },
        { commandId: receipt.commandId, outcome: 'not_found', reason },
        [],
        undefined,
        `${receipt.commandId}:steer-restore-superseded-${intent.attemptId}`,
      );
      throw new AgentSenderContextError('not_found', reason);
    }
    if (heldSteerRestore(row)) throw workflowSteerPendingError();
    if (
      row.state === 'queued' ||
      row.state === 'picked-up' ||
      row.state === 'editing' ||
      (row.state === 'cancelled' && !row.ordinaryContinuation)
    )
      return this.settlePendingWorkflowSteer(target, receipt);
    const { getChatQueueService } = await import('./chat-queue-service');
    for (let attempt = 0; ; attempt++) {
      try {
        await getChatQueueService().restoreWithdrawnInput(
          row.payload,
          row.id,
          {
            commandId: receipt.commandId,
            outcome: 'rejected',
            reason: receipt.reason,
            retryAttempt: receipt.retryAttempt,
          },
          intent.epoch,
          row.origin,
          undefined,
          {
            waitForQueue: true,
            steerRetry: {
              attemptId: intent.attemptId,
              queuedMessageId: intent.queuedMessageId,
              revision: intent.queueRevision,
              precedingQueueIds: intent.precedingQueueIds,
            },
            ...(canCommit ? { canCommit } : {}),
          },
        );
        return;
      } catch (error) {
        if (
          attempt >= 2 ||
          error instanceof ChatSendAuthorizationRevokedError ||
          this.isSuspended(target)
        )
          throw workflowSteerPendingError();
      }
    }
  }

  async settlePendingWorkflowSteer(
    target: Target,
    receipt: CommandReceipt,
  ): Promise<'applied' | 'rejected' | 'not_found'> {
    const { inputDelivery: ledger } = await this.tab(target);
    const row = ledger?.rows.find(
      (candidate) => candidate.id === receipt.messageId,
    );
    const intent = receipt.workflowSteerRestore ?? receipt.workflowSteerAttempt;
    const currentAttempt =
      intent &&
      ledger?.epoch === intent.epoch &&
      row?.currentAttemptId === intent.attemptId
        ? row
        : undefined;
    if (heldSteerRestore(currentAttempt)) throw workflowSteerPendingError();
    const outcome =
      !currentAttempt ||
      currentAttempt.state === 'cancelled' ||
      currentAttempt.state === 'editing'
        ? 'not_found'
        : currentAttempt.state === 'queued'
          ? 'rejected'
          : currentAttempt.state === 'picked-up'
            ? receipt.workflowSteerRefused
              ? 'rejected'
              : 'applied'
            : undefined;
    if (!outcome) throw workflowSteerPendingError();
    await this.update(
      target,
      (current) => {
        const latest = current.rows.find(
          (candidate) => candidate.id === receipt.messageId,
        );
        if (
          current.epoch !== (ledger?.epoch ?? 0) ||
          latest?.currentAttemptId !== row?.currentAttemptId ||
          latest?.state !== row?.state
        )
          throw workflowSteerPendingError();
        return current;
      },
      {
        commandId: receipt.commandId,
        entityId: target.chatId,
        outcome,
        agentSteeringActor: receipt.agentSteeringActor,
      },
      [],
      undefined,
      `${receipt.commandId}:steer-recovered-${intent?.attemptId ?? 'unverified'}`,
    );
    return outcome;
  }

  private async markNeverSent(
    target: Target,
    rowId: string,
    attemptId: string,
    epoch: number | undefined,
    reason: string,
    refusal: ChatInputRefusal | undefined,
    receipt?: SteerRefusalReceipt,
  ): Promise<boolean> {
    this.handoffsByAttempt.delete(attemptId);
    const settled: { row?: InputRow } = {};
    await this.update(
      target,
      (ledger) => {
        settled.row = undefined;
        if (
          epoch !== undefined &&
          (ledger.epoch !== epoch || this.isSuspended(target))
        )
          return ledger;
        return {
          ...ledger,
          rows: ledger.rows.map((row) => {
            if (
              row.id !== rowId ||
              row.currentAttemptId !== attemptId ||
              !['sending', 'pending'].includes(row.state)
            )
              return row;
            const cancelled: InputRow = {
              ...row,
              revision: row.revision + 1,
              state: 'cancelled',
              reason,
            };
            settled.row = cancelled;
            return cancelled;
          }),
        };
      },
      receipt,
    );
    if (settled.row)
      this.recordRowOutcome(target, settled.row, attemptId, 'rejected-final', {
        refusal,
      });
    return settled.row !== undefined;
  }

  async observe(
    target: Target,
    event: ChatInputDeliveryEvent,
  ): Promise<boolean> {
    return (await this.observeWithResult(target, event)).observed;
  }

  async observeWithResult(
    target: Target,
    event: ChatInputDeliveryEvent,
    settlementFence?: PendingSubmitSettlementFence,
    historyFence?: HistoryResolutionFence,
  ): Promise<InputDeliveryObservation> {
    let matched = false;
    let wroteFreshRuntimeRoot = false;
    const pickup: { row?: InputRow } = {};
    const pickupQuestion: { question?: PersistedPendingQuestion } = {};
    const restoredQueuePickup: { rowId?: string } = {};
    const queueContinuation: { row?: InputRow; epoch?: number } = {};
    const settlement: { value?: AttemptSettlement } = {};
    const rootEpoch = event.startsTurn
      ? (await this.tabIncludingArchived(target)).inputDelivery?.epoch
      : undefined;
    // Only the owning session's live generation can vouch for a late
    // acknowledgement, so it is read before the transaction. A failed lookup
    // leaves uncertainty in place.
    const live = event.startsTurn
      ? await this.capabilities(target)
      : await this.capabilities(target).catch(() => undefined);
    const liveGeneration =
      live?.provider === event.provider ? live.generation : undefined;
    let committedEvent = event;
    const historyPairing = historyFence?.canCommit;
    const commit = await this.transactLedger(
      target,
      (current) => {
        settlement.value = undefined;
        if (historyFence) historyFence.matched = false;
        const liveTab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
        const archived = liveTab
          ? undefined
          : current.archivesFile.archived.find(
              (entry) => entry.tab.id === target.chatId,
            );
        const tab = liveTab ?? archived?.tab;
        if (!tab || !isInputLedger(tab.inputDelivery)) return [];
        const acceptsRoot =
          event.startsTurn === true &&
          event.turnRootAccepted !== false &&
          rootEpoch === tab.inputDelivery.epoch &&
          !this.isSuspended(target);
        const effectiveEvent =
          event.startsTurn === true && !acceptsRoot
            ? { ...event, turnRootAccepted: false }
            : event;
        committedEvent = effectiveEvent;
        const previousRow = tab.inputDelivery.rows.find((candidate) =>
          candidate.attempts.some(
            (attempt) =>
              attempt.id === event.attemptId &&
              attempt.generation === event.generation &&
              attempt.provider === event.provider,
          ),
        );
        const previousAttempt = previousRow?.attempts.find(
          (attempt) =>
            attempt.id === event.attemptId &&
            attempt.generation === event.generation &&
            attempt.provider === event.provider,
        );
        if (historyFence) {
          historyFence.matched =
            tab.inputDelivery.epoch === historyFence.epoch &&
            !this.isSuspended(target) &&
            previousRow?.id === historyFence.rowId &&
            previousRow.currentAttemptId === historyFence.currentAttemptId;
          if (!historyFence.matched) return [];
        }
        if (settlementFence) {
          settlementFence.matched =
            tab.inputDelivery.epoch === settlementFence.epoch &&
            !this.isSuspended(target) &&
            previousRow?.id === settlementFence.rowId &&
            previousRow.currentAttemptId === event.attemptId &&
            previousRow.state === 'pending';
          if (!settlementFence.matched) return [];
        }
        const next = observeInputDelivery(
          tab.inputDelivery,
          effectiveEvent,
          Date.now(),
          liveGeneration,
        );
        const row = next.rows.find((candidate) =>
          candidate.attempts.some(
            (attempt) =>
              attempt.id === event.attemptId &&
              attempt.generation === event.generation &&
              attempt.provider === event.provider,
          ),
        );
        const pickedUpAttempt = row?.attempts.find(
          (attempt) => attempt.id === event.attemptId,
        );
        matched =
          pickedUpAttempt?.pickedUpAt !== undefined &&
          event.phase === 'picked-up';
        if (matched && row) {
          pickup.row = row;
          const pickupPayload = pickedUpAttempt?.payloadSnapshot ?? row.payload;
          const asyncQuestionId = pickupPayload.asyncQuestionId;
          const question = asyncQuestionId
            ? current.tabsFile.pendingQuestions?.find(
                (candidate) =>
                  candidate.chatId === target.chatId &&
                  candidate.requestId === asyncQuestionId &&
                  candidate.delivery === 'async' &&
                  candidate.answeredAt !== undefined &&
                  candidate.answers !== undefined,
              )
            : undefined;
          if (question) pickupQuestion.question = question;
        }
        if (
          matched &&
          (pickedUpAttempt?.withdrawnAt !== undefined || historyFence) &&
          row
        ) {
          restoredQueuePickup.rowId = row.id;
        }
        if (
          !archived &&
          event.phase === 'withdrawn' &&
          row?.state === 'cancelled' &&
          row.queueIntent
        ) {
          queueContinuation.row = row;
          queueContinuation.epoch = row.queueIntent.epoch ?? next.epoch;
        }
        if (next === tab.inputDelivery) return [];
        if (
          row &&
          previousRow &&
          previousAttempt &&
          pickedUpAttempt &&
          !attemptWasSettled(previousRow, previousAttempt)
        ) {
          if (
            event.phase === 'picked-up' &&
            pickedUpAttempt.pickedUpAt !== undefined
          ) {
            settlement.value = {
              row,
              attempt: pickedUpAttempt,
              outcome: 'picked-up',
            };
          } else if (
            event.phase === 'withdrawn' &&
            pickedUpAttempt.withdrawnAt !== undefined
          ) {
            settlement.value = {
              row,
              attempt: pickedUpAttempt,
              outcome: 'withdrawn',
            };
          } else if (
            event.phase === 'unknown' &&
            pickedUpAttempt.uncertainAt !== undefined
          ) {
            settlement.value = {
              row,
              attempt: pickedUpAttempt,
              ...unknownDeliveryOutcome(event.failure),
            };
          }
        }
        const pickedUpPayload =
          pickedUpAttempt?.payloadSnapshot ?? row?.payload;
        const existingPickedUpMessage = row
          ? tab.messages.find((message) => message.id === row.id)
          : undefined;
        const shouldMaterialize =
          matched && row !== undefined && !existingPickedUpMessage;
        const shouldUpdateRecognizedAnswer =
          matched &&
          row !== undefined &&
          existingPickedUpMessage !== undefined &&
          pickupQuestion.question !== undefined;
        const shouldWritePickedUpMessage =
          shouldMaterialize || shouldUpdateRecognizedAnswer;
        const automationInfoMessage =
          shouldMaterialize && row && pickedUpPayload
            ? buildAutomationInfoMessage(
                pickedUpPayload,
                row.id,
                tab.messages,
                row.createdAt,
              )
            : null;
        const shouldAddAutomationInfoMessage =
          automationInfoMessage !== null &&
          !tab.messages.some(
            (message) => message.id === automationInfoMessage.id,
          );
        const consumed = pickedUpPayload?.pendingSystemInstructions ?? [];
        const remaining = tab.pendingSystemInstructions?.filter(
          (instruction) =>
            !consumed.some(
              (sent) =>
                sent.id === instruction.id && sent.text === instruction.text,
            ),
        );
        const shouldConsumeInstructions =
          matched &&
          remaining !== undefined &&
          remaining.length !== tab.pendingSystemInstructions?.length;
        if (archived) {
          const messages =
            shouldWritePickedUpMessage && row
              ? existingPickedUpMessage
                ? tab.messages.map((message) =>
                    message.id === row.id
                      ? materializePickedUpMessage(
                          row,
                          pickedUpAttempt,
                          effectiveEvent,
                          pickupQuestion.question,
                        )
                      : message,
                  )
                : [
                    ...tab.messages,
                    ...(shouldAddAutomationInfoMessage && automationInfoMessage
                      ? [automationInfoMessage]
                      : []),
                    materializePickedUpMessage(
                      row,
                      pickedUpAttempt,
                      effectiveEvent,
                      pickupQuestion.question,
                    ),
                  ]
              : tab.messages;
          const archivedTab = {
            ...tab,
            inputDelivery: next,
            messages,
            ...(shouldConsumeInstructions
              ? { pendingSystemInstructions: remaining }
              : {}),
          };
          return [
            {
              type: 'archive.upserted',
              entry: {
                ...archived,
                tab: archivedTab,
                turnCount: messages.filter((message) => message.role === 'user')
                  .length,
              },
            },
          ];
        }
        const mutations: ChatCoreMutation[] = [
          {
            type: 'tab.metadata_patched',
            tabId: target.chatId,
            patch: { inputDelivery: next },
          },
        ];
        if (shouldWritePickedUpMessage && row) {
          if (shouldConsumeInstructions) {
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: target.chatId,
              patch: { pendingSystemInstructions: remaining },
            });
          }
          if (shouldAddAutomationInfoMessage && automationInfoMessage) {
            mutations.push({
              type: 'message.upserted',
              chatId: target.chatId,
              message: automationInfoMessage,
            });
          }
          mutations.push({
            type: 'message.upserted',
            chatId: target.chatId,
            message: materializePickedUpMessage(
              row,
              pickedUpAttempt,
              effectiveEvent,
              pickupQuestion.question,
            ),
          });
          if (shouldMaterialize && acceptsRoot) {
            // Canonical turn state owns the root timer row and runtime.
            wroteFreshRuntimeRoot =
              acceptsRoot &&
              event.phase === 'picked-up' &&
              event.startsTurn === true &&
              event.turnRootAccepted !== false &&
              event.userMessageId === row.id &&
              previousRow?.id === row.id &&
              previousRow?.currentAttemptId === event.attemptId &&
              previousAttempt?.pickedUpAt === undefined &&
              previousAttempt?.turnOutcome === undefined &&
              previousAttempt?.turnSettledAt === undefined;
          }
        }
        return mutations;
      },
      {
        source: 'provider',
        mutationId: `input:${event.generation}:${event.attemptId}:${event.phase}`,
        chatIds: [target.chatId],
        // A remote resend's history reconciliation holds to its pairing.
        ...(historyPairing
          ? {
              beforePublish: (): void =>
                assertChatPairingAuthorized(historyPairing),
            }
          : {}),
      },
    );
    if (commit.applied && settlement.value)
      this.recordOutcome(target, settlement.value);
    if (commit.applied && matched && pickup.row) {
      // The provider has the request now. Its delivery id leaves the root's
      // admitted set, so nothing can replay it and the set stays bounded.
      delegationDeliveryOwnership(pickup.row.payload)?.retire();
      const source = resolveSendPresentationSource(
        target.projectId,
        pickup.row.payload,
        pickup.row.origin === 'portal' ? 'portal' : 'user',
      );
      const handoffsAtSend = this.handoffsByAttempt.get(event.attemptId) ?? [];
      this.handoffsByAttempt.delete(event.attemptId);
      if (source === 'user' || source === 'portal') {
        for (const id of handoffsAtSend) browserHandoffs.release(id);
      }
      if (
        committedEvent.startsTurn &&
        committedEvent.turnRootAccepted !== false
      ) {
        recordPresentationTurn(
          presentationChatKey({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            chatTabId: target.chatId,
          }),
          pickup.row.id,
          source,
        );
      }
      await this.onPickup(target, pickup.row, committedEvent);
    }
    if (commit.applied && restoredQueuePickup.rowId) {
      const { getChatQueueService } = await import('./chat-queue-service');
      await getChatQueueService().consumeRestoredInput(
        target,
        restoredQueuePickup.rowId,
      );
    }
    if (queueContinuation.row && queueContinuation.epoch !== undefined) {
      await this.restoreQueueContinuation(
        target,
        queueContinuation.row,
        queueContinuation.epoch,
      );
    }
    const observed = commit.applied && matched;
    const isStartingPickup =
      event.phase === 'picked-up' && event.startsTurn === true;
    let pickupVerdict: ChatPickupVerdict | undefined;
    if (isStartingPickup) {
      const proofEpoch = rootEpoch;
      const hasCommittedProof =
        proofEpoch !== undefined &&
        hasCommittedStartingPickupProof(
          commit.state,
          target,
          event,
          proofEpoch,
        );
      const routingAccepted = event.turnRootAccepted !== false;
      const notSuspended = !this.isSuspended(target);
      if (
        commit.applied &&
        wroteFreshRuntimeRoot &&
        hasCommittedProof &&
        routingAccepted &&
        notSuspended
      ) {
        pickupVerdict = 'accepted';
      } else if (
        // Acceptance epochs are not persisted on attempts. Restrict repeat
        // proof to epoch zero: a ledger-only Stop can advance the epoch while
        // leaving the old active root intact, so a later repeat in a nonzero
        // epoch is indistinguishable from that stale root. Rejecting it also
        // means an ambiguous commit retry at nonzero epoch cannot be proven.
        proofEpoch === 0 &&
        hasCommittedStartingPickupProof(commit.state, target, event, 0) &&
        routingAccepted &&
        notSuspended
      ) {
        pickupVerdict = 'already-accepted';
      } else {
        pickupVerdict = 'rejected';
      }
    }
    return {
      observed,
      ...(pickupVerdict !== undefined ? { pickup: pickupVerdict } : {}),
    };
  }

  async capabilities(
    target: Target,
  ): Promise<ChatSteeringCapabilities | undefined> {
    const session = await this.sessionFor(target);
    return session && !session.isDisposed?.()
      ? session.getSteeringCapabilities?.()
      : undefined;
  }

  /**
   * `observed` is the ledger the caller already read. When restoring it would
   * change nothing, no transaction runs: a row added since carries the live
   * generation, and one that went stale since is recovered on the next read.
   */
  async recover(target: Target, observed?: InputLedger): Promise<void> {
    const session = await this.sessionFor(target);
    const liveGeneration =
      session && !session.isDisposed?.()
        ? session.getSteeringCapabilities?.().generation
        : undefined;
    if (observed && restoreInputLedger(observed, liveGeneration) === observed)
      return;
    const settled: { rows: InputRow[]; at: number } = { rows: [], at: 0 };
    await this.update(target, (ledger) => {
      const next = restoreInputLedger(ledger, liveGeneration);
      settled.at = Date.now();
      settled.rows = next.rows.filter(
        (row, index) => row !== ledger.rows[index],
      );
      return next;
    });
    for (const row of settled.rows) {
      const attempt = row.attempts.find(
        (candidate) => candidate.id === row.currentAttemptId,
      );
      // Recovery only touches sending, pending and cancelling rows, so the
      // attempt's own evidence tells whether it settled before the restart.
      if (!attempt || attemptHasSettlementEvidence(attempt)) continue;
      this.recordOutcome(target, {
        row,
        attempt,
        outcome: 'unknown-restart',
        failure: chatInputDeliveryFailure('host-restart'),
        uncertainAt: settled.at,
      });
    }
  }

  async stop(
    target: Target,
    operation: () => Promise<void>,
    /**
     * Checked when Stop's ledger update publishes; a throw commits no ledger
     * change (a remote Run now's pairing check, CAN-7877). `operation` still
     * runs and decides itself whether to interrupt.
     */
    beforePublish?: () => void,
  ): Promise<void> {
    const key = this.key(target);
    this.suspended.set(key, (this.suspended.get(key) ?? 0) + 1);
    try {
      try {
        // Provider cleanup must still run if the session disappears while
        // Stop is taking ownership of the delivery ledger.
        const capabilities = await this.capabilities(target).catch(
          () => undefined,
        );
        const stopped: {
          settlements: AttemptSettlement[];
        } = { settlements: [] };
        await this.update(
          target,
          (ledger) => {
            stopped.settlements = [];
            const now = Date.now();
            return {
              ...ledger,
              epoch: ledger.epoch + 1,
              rows: ledger.rows.map((row) => {
                const attempt = row.attempts.find(
                  (candidate) => candidate.id === row.currentAttemptId,
                );
                // A pending row without admission evidence was handed over
                // unconfirmed, so the provider may hold it just the same.
                if (
                  row.state === 'pending' &&
                  capabilities?.withdraw === false &&
                  attempt !== undefined &&
                  attempt.pickedUpAt === undefined
                ) {
                  const uncertain: InputRow = {
                    ...row,
                    revision: row.revision + 1,
                    state: 'uncertain',
                    reason:
                      'The turn was stopped before pickup could be confirmed. This message will not be resent automatically.',
                  };
                  if (!attemptWasSettled(row, attempt))
                    stopped.settlements.push({
                      row: uncertain,
                      attempt,
                      outcome: 'unknown-restart',
                      failure: chatInputDeliveryFailure('stopped'),
                      uncertainAt: now,
                    });
                  return uncertain;
                }
                if (
                  row.queueIntent &&
                  isSteerRestoreIntent(row.queueIntent.commandId)
                )
                  // A refused steer's restore goes with the epoch (CAN-8517).
                  return {
                    ...row,
                    revision: row.revision + 1,
                    queueIntent: undefined,
                  };
                return row.state === 'editing'
                  ? {
                      ...row,
                      revision: row.revision + 1,
                      state: 'cancelled',
                      editResubmits: false,
                      // Stop ends the editor's session too (CAN-8815).
                      editToken: undefined,
                    }
                  : row;
              }),
            };
          },
          undefined,
          [],
          beforePublish,
        );
        for (const settlement of stopped.settlements)
          this.recordOutcome(target, settlement);
      } finally {
        await operation();
      }
    } finally {
      const remaining = (this.suspended.get(key) ?? 1) - 1;
      if (remaining) this.suspended.set(key, remaining);
      else this.suspended.delete(key);
    }
  }

  async action(
    envelope: ChatCommandEnvelope,
    /** The acting remote controller's pairing check (CAN-8457). */
    canCommit?: ChatPairingCheck,
    /** Set by a remote controller: the input it re-queues or resends is #11341's remote input. */
    remoteInput?: boolean,
    legacyCodexEffort?: boolean,
  ): Promise<ChatCommandResult> {
    const command = envelope.command;
    if (command.type !== 'chat.input_delivery_action')
      throw new Error('Invalid delivery action');
    // A remote controller's action writes, re-steers or re-queues the input
    // only while its pairing holds: checked here, at every ledger commit,
    // at the steering handoff, and on any row it puts back (CAN-8457).
    assertChatPairingAuthorized(canCommit);
    const pairingAtCommit = canCommit
      ? (): void => assertChatPairingAuthorized(canCommit)
      : undefined;
    const markRemote = (
      request: ChatSendMessageRequest,
    ): ChatSendMessageRequest =>
      remoteInput === true
        ? {
            ...request,
            remoteInput: true,
          }
        : request;
    const markDispatch = (
      request: ChatSendMessageRequest,
    ): ChatSendMessageRequest =>
      legacyCodexEffort
        ? { ...markRemote(request), legacyCodexEffort: true }
        : markRemote(request);
    const assertLegacyEffort = (tab: PersistedChatTab, row: InputRow): void => {
      if (
        legacyCodexEffort &&
        (command.action === 'queue' ||
          command.action === 'resend' ||
          command.action === 'resend-original' ||
          (command.action === 'save' && row.editResubmits)) &&
        (hasPersistentEffort(tab) ||
          hasPersistentEffort(row.payload) ||
          hasPersistentEffort(row.payload.turnOverride))
      )
        throw new LegacyEffortRefusal();
    };
    const target = {
      projectId: envelope.projectId,
      worktreeId: envelope.worktreeId,
      chatId: command.chatId,
    };
    const actionKey = `${this.key(target)}:${command.rowId}`;
    if (this.activeActions.has(actionKey) || this.isSuspended(target))
      throw classifyError(
        new Error('Another message action is in progress'),
        'external.message_action_in_progress',
      );
    this.activeActions.add(actionKey);
    // A Queue retried under a new command also settles the earlier one's check.
    let priorQueueCommandId: string | undefined;
    try {
      const tab = await this.tab(target);
      const ledger = tab.inputDelivery;
      if (!isInputLedger(ledger))
        throw new Error('Message history is unavailable');
      let row = ledger.rows.find((r) => r.id === command.rowId);
      const resumesInterruptedQueue =
        command.action === 'queue' &&
        row?.state === 'cancelled' &&
        row.queueIntent?.commandId === envelope.commandId;
      if (
        !row ||
        (row.revision !== command.rowRevision && !resumesInterruptedQueue)
      )
        throw classifyError(
          new Error(
            'The message changed. Review its current status before trying again.',
          ),
          'external.message_changed',
        );
      assertLegacyEffort(tab, row);
      // A write from an editor another Edit has since reopened, or that has
      // closed since (CAN-8815). Untokened writes, this computer's own
      // included, behave as before.
      if (
        command.editToken !== undefined &&
        (command.action === 'save-draft' ||
          command.action === 'save' ||
          command.action === 'close-editor') &&
        (row.state !== 'editing' || row.editToken !== command.editToken)
      )
        throw classifyError(
          new Error(
            'The message changed. Review its current status before trying again.',
          ),
          'external.message_changed',
        );
      if (row.dismissedAt !== undefined)
        throw classifyError(
          new Error(
            'This action is unavailable for the current message status',
          ),
          'external.state_changed',
        );
      const epoch = ledger.epoch;
      priorQueueCommandId = row.queueIntent?.commandId;
      let actionRevision = row.revision;
      if (
        row.payload.projectId !== target.projectId ||
        row.payload.worktreeId !== target.worktreeId ||
        row.payload.chatId !== target.chatId ||
        row.payload.userMessageId !== row.id
      )
        throw new Error('This message belongs to another chat');
      // Another computer never resends, edits, re-queues or writes a draft
      // into a message an agent, automation or watcher here sent, or one
      // carrying this computer's hidden context: it would run again with this
      // computer's trust (CAN-8710). It may still dismiss or cancel one.
      if (
        canCommit &&
        command.action !== 'dismiss' &&
        command.action !== 'cancel' &&
        isHostOnlyInputRequest(row.payload)
      )
        throw classifyError(
          new Error('Change this message on the computer running the chat.'),
          'input.remote_delivery_change_refused',
        );
      // Another computer never edits a message on its way to the provider:
      // editing would withdraw it, which only this computer may do (CAN-8532).
      if (canCommit && command.action === 'edit' && row.state === 'pending')
        throw classifyError(
          new Error('Change this message on the computer running the chat.'),
          'external.state_changed',
        );
      const session =
        command.action === 'dismiss'
          ? undefined
          : await this.sessionFor(target);
      const receipt: Receipt = {
        commandId: envelope.commandId,
        outcome: 'applied',
        entityId: command.rowId,
      };
      let receiptCommitted = false;
      const replace = async (
        change: (
          r: InputRow,
          rootUserMessageId: string | undefined,
        ) => InputRow,
        commandReceipt?: Receipt,
        reopenedQuestionId?: string,
        assertReplayStillSteerable?: () => void,
      ): Promise<void> => {
        await this.update(
          target,
          (current, currentTab, rootUserMessageId) => {
            if (current.epoch !== epoch || this.isSuspended(target))
              throw classifyError(
                new Error('Stop or Interrupt superseded this message action'),
                'external.state_changed',
              );
            const currentRow = current.rows.find((r) => r.id === command.rowId);
            if (!currentRow || currentRow.revision !== actionRevision)
              throw classifyError(
                new Error(
                  'The message changed before this action could complete',
                ),
                'external.message_changed',
              );
            assertLegacyEffort(currentTab, currentRow);
            actionRevision++;
            return {
              ...current,
              rows: current.rows.map((r) =>
                r.id === command.rowId
                  ? {
                      ...change(r, rootUserMessageId),
                      revision: r.revision + 1,
                    }
                  : r,
              ),
            };
          },
          commandReceipt,
          reopenedQuestionId
            ? (state): ChatCoreMutation[] =>
                reopenAsyncQuestionMutations(
                  state.tabsFile.pendingQuestions,
                  target.chatId,
                  reopenedQuestionId,
                )
            : [],
          assertReplayStillSteerable
            ? (): void => {
                pairingAtCommit?.();
                assertReplayStillSteerable();
              }
            : pairingAtCommit,
        );
      };
      if (
        command.action === 'resend' &&
        row.state === 'uncertain' &&
        (await this.checkHistoryBeforeResend(
          target,
          row,
          tab,
          epoch,
          canCommit,
        ))
      ) {
        // Nor does it answer applied for a controller unpaired meanwhile.
        assertChatPairingAuthorized(canCommit);
        return {
          commandId: envelope.commandId,
          revision: await this.repository.getRevision(target),
          outcome: 'applied',
          entityId: command.rowId,
        };
      }
      if (
        command.action === 'dismiss' &&
        (row.state === 'uncertain' ||
          // A cancelled row still owing its queue restore is not settled yet.
          (row.state === 'cancelled' &&
            row.queueIntent === undefined &&
            validOrdinaryContinuation(ledger, row) === undefined))
      ) {
        await replace((r) => ({ ...r, dismissedAt: Date.now() }), receipt);
      } else if (
        ['cancel', 'queue', 'edit'].includes(command.action) &&
        (row.state === 'pending' ||
          (command.action === 'queue' && row.state === 'cancelling'))
      ) {
        const attempt = row.attempts.find(
          (a) => a.id === row?.currentAttemptId,
        );
        const caps = session?.getSteeringCapabilities?.();
        // A pending row always has its attempt; only a session that ended,
        // froze or restarted since the attempt is a state change.
        if (!attempt)
          throw new Error('This session cannot safely withdraw the message');
        if (
          !session?.withdrawSteeringInput ||
          !caps?.withdraw ||
          caps.generation !== attempt.generation
        )
          throw classifyError(
            new Error('This session cannot safely withdraw the message'),
            'external.state_changed',
          );
        const claimedPending = row.state === 'pending';
        const pendingPayload = row.payload;
        if (row.state === 'pending') {
          // Edit commits its receipt with the checked switch to editing, so
          // a refused edit never replays as applied (CAN-8457).
          const commitBeforeWithdrawal = command.action === 'cancel';
          if (command.action === 'queue' && canCommit)
            this.queueIntentChecks.set(
              `${this.key(target)}:${command.rowId}:${envelope.commandId}`,
              canCommit,
            );
          await replace(
            (r) => ({
              ...r,
              state: 'cancelling',
              ...(command.action === 'queue'
                ? {
                    payload: markDispatch(r.payload),
                    queueIntent: {
                      commandId: envelope.commandId,
                      epoch,
                      remote: canCommit !== undefined,
                    },
                  }
                : {}),
            }),
            commitBeforeWithdrawal ? receipt : undefined,
          );
          receiptCommitted = commitBeforeWithdrawal;
        }
        if (command.action !== 'cancel') {
          try {
            assertChatPairingAuthorized(canCommit);
            if (
              command.action === 'queue' &&
              legacyCodexEffort &&
              (hasPersistentEffort(attempt.payloadSnapshot) ||
                hasPersistentEffort(attempt.payloadSnapshot?.turnOverride) ||
                (attempt.provider === 'codex' &&
                  attempt.rootUserMessageId !== undefined &&
                  session.getAppliedCodexThinkingLevel?.(
                    attempt.rootUserMessageId,
                  ) === 'persistent'))
            ) {
              throw new LegacyEffortRefusal();
            }
          } catch (error) {
            // Admission lost after the claim: nothing is withdrawn, and the input
            // stays pending as it was (CAN-8457).
            if (claimedPending)
              await this.update(target, (current) => ({
                ...current,
                rows: current.rows.map((candidate) =>
                  candidate.id === command.rowId &&
                  candidate.state === 'cancelling' &&
                  candidate.currentAttemptId === attempt.id
                    ? {
                        ...candidate,
                        revision: candidate.revision + 1,
                        state: 'pending',
                        payload: pendingPayload,
                        queueIntent: undefined,
                      }
                    : candidate,
                ),
              }));
            throw error;
          }
        }
        const outcome = await session.withdrawSteeringInput(attempt.id);
        if (outcome.kind !== 'withdrawn') {
          await this.observe(target, {
            type: 'canopy_input_delivery',
            provider: attempt.provider,
            generation: attempt.generation,
            attemptId: attempt.id,
            phase: outcome.kind === 'picked-up' ? 'picked-up' : 'unknown',
          });
          if (!receiptCommitted) {
            const observed = (await this.tab(target)).inputDelivery?.rows.find(
              (candidate) => candidate.id === command.rowId,
            );
            if (observed) actionRevision = observed.revision;
            const dropIntent = (current: InputLedger): InputLedger => ({
              ...current,
              rows: current.rows.map((candidate) =>
                candidate.id === command.rowId
                  ? {
                      ...candidate,
                      revision: candidate.revision + 1,
                      queueIntent: undefined,
                    }
                  : candidate,
              ),
            });
            try {
              await this.update(
                target,
                dropIntent,
                receipt,
                [],
                pairingAtCommit,
              );
            } catch (error) {
              // Unpaired meanwhile: the intent still goes, so no later
              // acknowledgment re-queues the row (CAN-8457).
              await this.update(target, dropIntent);
              throw error;
            }
          }
          return {
            commandId: envelope.commandId,
            revision: await this.repository.getRevision(target),
            outcome: 'applied',
          };
        }
        await this.observe(target, {
          type: 'canopy_input_delivery',
          provider: attempt.provider,
          generation: attempt.generation,
          attemptId: attempt.id,
          phase: 'withdrawn',
        });
        if (command.action === 'queue') {
          const observedLedger = (await this.tab(target)).inputDelivery;
          const observedRow = isInputLedger(observedLedger)
            ? observedLedger.rows.find(
                (candidate) => candidate.id === command.rowId,
              )
            : undefined;
          if (observedRow?.state === 'cancelled' && observedRow.queueIntent) {
            await this.restoreQueueContinuation(
              target,
              observedRow,
              observedRow.queueIntent.epoch ?? observedLedger?.epoch ?? epoch,
              canCommit,
            );
          }
        }
        // Lazy by design: the queue service constructs this coordinator, so a
        // static reverse import would create an initialization cycle. The
        // packaged Electron main build exercises this local import path.
        const { getChatQueueService } = await import('./chat-queue-service');
        getChatQueueService().releaseInputOwnership(target);
        const current = (await this.tab(target)).inputDelivery;
        row = current?.rows.find((r) => r.id === command.rowId);
        if (row) actionRevision = row.revision;
        if (command.action === 'queue' && row?.state === 'queued')
          receiptCommitted = true;
        else if (!row || row.state !== 'cancelled')
          throw classifyError(
            new Error('Withdrawal was superseded by provider pickup'),
            'external.state_changed',
          );
        if (command.action === 'edit') {
          await replace(
            (r) => ({
              ...r,
              state: 'editing',
              draft: r.text,
              editResubmits: true,
              // The opening Edit's session; an untokened one clears it.
              editToken: command.editToken,
            }),
            receiptCommitted ? undefined : receipt,
          );
          receiptCommitted = true;
        }
      } else if (command.action === 'edit' && row.state === 'cancelled') {
        await replace(
          (r) => ({
            ...r,
            state: 'editing',
            draft: r.draft ?? r.text,
            editResubmits: false,
            editToken: command.editToken,
            // The edit takes the row from a refused steer's restore (CAN-8517).
            ...(r.queueIntent && isSteerRestoreIntent(r.queueIntent.commandId)
              ? { queueIntent: undefined }
              : {}),
          }),
          receipt,
        );
      } else if (command.action === 'close-editor' && row.state === 'editing') {
        await replace(
          (r) => ({
            ...r,
            state: 'cancelled',
            draft: command.text ?? r.draft,
            // Another computer's draft stays its input on a later resend or
            // queue from here (CAN-8532).
            payload: markRemote(r.payload),
            editResubmits: false,
            editToken: undefined,
          }),
          receipt,
        );
      } else if (command.action === 'save-draft' && row.state === 'editing') {
        await replace(
          (r) => ({
            ...r,
            draft: command.text ?? r.draft,
            payload: markRemote(r.payload),
          }),
          receipt,
        );
      } else if (
        command.action === 'save' &&
        row.state === 'editing' &&
        !row.editResubmits
      ) {
        const saved = requestWithText(
          row.payload,
          command.text ?? row.draft ?? row.text,
        );
        await replace(
          (r) => ({
            ...r,
            state: 'cancelled',
            text: saved.request.text,
            // Another computer's text stays its input on a later resend
            // from here (CAN-8712).
            payload: markRemote(saved.request),
            draft: undefined,
            editToken: undefined,
          }),
          receipt,
          saved.reopenedQuestionId,
        );
      } else if (
        !(
          ['resend', 'resend-original', 'save', 'queue'].includes(
            command.action,
          ) &&
          (['cancelled', 'editing'].includes(row.state) ||
            (command.action === 'resend' && row.state === 'uncertain'))
        )
      ) {
        throw classifyError(
          new Error(
            'This action is unavailable for the current message status',
          ),
          'external.state_changed',
        );
      }
      if (command.action === 'queue' && !receiptCommitted) {
        assertLegacyEffort(await this.tab(target), row);
        const queued = requestWithText(row.payload, row.draft ?? row.text);
        const queuedRequest = markDispatch(queued.request);
        await this.prepare(queuedRequest, session, true);
        // Host queue insertion is handled through its canonical persistence hook.
        // Keep the reverse queue import lazy to avoid the coordinator/queue
        // initialization cycle; the packaged Electron main build covers it.
        const { getChatQueueService } = await import('./chat-queue-service');
        await getChatQueueService().restoreWithdrawnInput(
          queuedRequest,
          command.rowId,
          receiptCommitted ? undefined : receipt,
          epoch,
          row.origin,
          queued.reopenedQuestionId,
          ...(canCommit ? ([{ canCommit }] as const) : []),
        );
      } else if (
        command.action === 'resend' ||
        command.action === 'resend-original' ||
        (command.action === 'save' && row.editResubmits)
      ) {
        const latest = await this.tab(target);
        if (!inputSettingsKeyMatchesNonApproval(latest, row.settingsKey))
          throw classifyError(
            new Error(
              'Chat settings changed. The message is retained; use Queue to send it with its saved settings.',
            ),
            'external.state_changed',
          );
        const resent = requestWithText(
          row.payload,
          command.action === 'resend-original'
            ? row.text
            : (command.text ?? row.draft ?? row.text),
        );
        const request = markDispatch(resent.request);
        const workOwner = await resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        });
        if (
          await isModelBlockedByStoredPolicy(
            request.model ?? latest.model,
            workOwner,
          )
        )
          throw new Error('This model is blocked by your organization policy.');
        await this.authorize({ ...target, tab: latest });
        let text: string;
        try {
          text = await this.prepare(request, session);
        } catch (error) {
          if (!isAgentSenderContextError(error)) throw error;
          return {
            commandId: envelope.commandId,
            revision: await this.repository.getRevision(target),
            outcome: 'rejected',
            reason: error.message,
          };
        }
        const steeringRead = await readSteeringApproval(request, latest);
        const approvalRefused =
          session !== undefined &&
          !this.steerable(request, latest, session, steeringRead);
        if (
          approvalRefused ||
          !session?.getSteeringCapabilities?.().steer ||
          session.isDisposed?.()
        ) {
          const runtime = (await this.repository.getState(target))
            .runtimeByChatId[target.chatId];
          if (
            !approvalRefused &&
            runtime &&
            ['starting', 'streaming', 'awaiting_input', 'completing'].includes(
              runtime.status,
            )
          )
            throw classifyError(
              new Error(
                'The active session cannot accept this message. Use Queue.',
              ),
              'external.state_changed',
            );
          // Queue ownership transfer and drain use the same atomic persistence
          // path as Move to queued, including when the chat is already idle.
          // Keep the reverse queue import lazy to avoid the coordinator/queue
          // initialization cycle; the packaged Electron main build covers it.
          const { getChatQueueService } = await import('./chat-queue-service');
          await getChatQueueService().restoreWithdrawnInput(
            request,
            command.rowId,
            receipt,
            epoch,
            row.origin,
            resent.reopenedQuestionId,
            command.action === 'resend' && row.state === 'uncertain'
              ? { allowUncertain: true, ...(canCommit ? { canCommit } : {}) }
              : canCommit
                ? { canCommit }
                : undefined,
          );
        } else {
          const caps = session.getSteeringCapabilities();
          const attemptId = randomUUID();
          const steeringTarget: SteeringTarget | undefined =
            session.getSteeringTarget?.();
          let claimedRootUserMessageId: string | undefined;
          const assertEffort = (): void => {
            if (
              !steeringEffortMatches(
                session,
                caps.provider,
                request,
                claimedRootUserMessageId,
                steeringTarget,
              )
            )
              throw classifyError(
                new Error(STEERING_EFFORT_MISMATCH),
                'external.state_changed',
              );
          };
          await replace(
            (r, rootUserMessageId) => {
              claimedRootUserMessageId = rootUserMessageId;
              assertEffort();
              return {
                ...r,
                state: 'sending',
                text: request.text,
                payload: request,
                draft: undefined,
                queueIntent: undefined,
                currentAttemptId: attemptId,
                attempts: [
                  ...r.attempts,
                  {
                    id: attemptId,
                    generation: caps.generation,
                    provider: caps.provider,
                    createdAt: Date.now(),
                    submittedText: text,
                    displayText: request.text,
                    payloadSnapshot: structuredClone(request),
                    ...(steeringTarget ? { target: steeringTarget } : {}),
                    rootUserMessageId,
                  },
                ],
              };
            },
            receipt,
            resent.reopenedQuestionId,
            caps.provider === 'codex' ? assertEffort : undefined,
          );
          await this.submit(
            target,
            session,
            command.rowId,
            attemptId,
            epoch,
            text,
            steeringRead,
            'restore',
            () => true,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            // The controller resending is also this input's sender: a
            // refused handoff goes back only under its check (CAN-8457).
            canCommit ? { actor: canCommit, row: canCommit } : undefined,
          );
        }
      }
      return {
        commandId: envelope.commandId,
        revision: await this.repository.getRevision(target),
        outcome: 'applied',
        entityId: command.rowId,
      };
    } finally {
      this.activeActions.delete(actionKey);
      if (command.action === 'queue')
        for (const commandId of new Set([
          envelope.commandId,
          priorQueueCommandId,
        ]))
          if (commandId !== undefined)
            await this.releaseQueueCheckIfSettled(
              target,
              command.rowId,
              commandId,
            ).catch(() => undefined);
    }
  }
}
