import { isExternalAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { CanopyOperationError } from '@canopy/core-runtime';
import { randomUUID } from 'node:crypto';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import {
  attachMainHostedControls,
  type MainHostedControls,
  type MainHostedRaise,
} from './chat-turn-main-hosted-controls';
import type { ChatStateTransactionContext } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import {
  recordUnacceptedTurnEnds,
  unsentPromptErrorRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import {
  persistedInterruptedSettlementTime,
  selectInterruptedSettlementTime,
} from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import {
  buildTabMetadataPatch,
  closeEndedTurnChildTools,
  hasPlaceholderChatTitle,
  initialChatTitle,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import { deliveredInstructions } from '@canopy/core-runtime/node/chat/state/lib/continuation-handoff';
import {
  succeedByAcceptedMessage,
  withInterruptedTurn,
} from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isInputLedger,
  restoreInputLedger,
  type InputLedger,
  type InputRow,
  UNCONFIRMED_INPUT_REASON,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatTurnPausedDurationMs,
  closeHostChatTurn,
  hostedTurnTimerMutations,
  openHostChatTurn,
} from '@canopy/core-runtime/node/chat/state/services/chat-turn-effects';
import {
  CoreChatTurnLaunchIntentSchema,
  MAIN_HOSTED_OFFER_ANSWER_MS,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchOpening,
  type CoreChatTurnLaunchReceipt,
  type CoreChatTurnLaunchWake,
  type PairedSender,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import {
  ChatTurnLaunchAttemptsView,
  chatTurnPromptAcceptedKey,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import {
  applyTrustedEventMetadata,
  createDaemonChatTurnFrameWriter,
  isTurnNotHeldError,
  type DaemonChatTurnFrameWriter,
  type DaemonChatTurnFrameRun,
} from './chat-turn-frame-writer';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { claudeMoveOf, type ClaudeTurnRun } from './chat-turn-claude-session';
import { inputDeliveryChange } from './chat-input-delivery-commit';
import type { DaemonChatTurnDiff } from './chat-turn-diffs';
import {
  messageRanBefore,
  type DaemonChatForeground,
} from './chat-turn-handoff';
import {
  deviceProjectStatus,
  pairingAdmits,
  type DeviceStartChecks,
  type RemotePairingStatus,
} from './chat-turn-remote-pairing';
import {
  remainingInstructions,
  storedInstructions,
  type PendingInstruction,
} from './chat-host-pending-instructions';
import {
  compareChatStorage,
  endWithUnrunAnswer,
  queuedPromptMutations,
  rowUnderOwnIdMutations,
  unmatchedRowForAttempt,
} from './chat-host-queue';
import { reopenAutoArchivedChat } from './chat-host-archive';
import { turnAutoArchiveMutations } from './chat-turn-auto-archive';
import {
  chatTurnEndStatus,
  emptiedTurn,
  incompleteAnswerNote,
  incompleteRunEndMutations,
} from './chat-turn-end-status';
import {
  recordCutOffTurn,
  type DaemonInterruptedChats,
} from './chat-host-reconcile';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';
import type {
  DaemonChatTurnAttempts,
  DaemonChatTurnLaunchResult,
  DaemonChatTurnRun,
  DaemonChatTurnRunEnd,
} from './chat-turn-launch';
import {
  createMainClaimRegistry,
  type MainClaimRegistry,
} from './chat-turn-main-claim-registry';
import {
  carriedAttemptFields,
  isVoiceHandoff,
} from './chat-turn-attempt-fields';
import { hostAttachmentsOf } from './chat-host-attachments';
import { stagedOriginsOf, stagedSenderOf } from './chat-turn-launch-features';
import { asAsyncAnswer, settleAsyncQuestion } from './chat-async-answer';
import type { DaemonChatPlanApprovals } from './chat-plan-approvals';
import {
  forgetPlanSend,
  fullWindowPlanStartHolds,
  implementationBlocked,
  pairedPlanStartHolds,
  pairedPlanStartRestore,
  planStartedSince,
  planSendPatches,
  rememberPlanSend,
  supersededPlanExitPatch,
  unstartedPlanSendMutations,
  type HeldPlanRecord,
  type PlanSendRestore,
} from './chat-plan-review';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { launchApprovalMode } from './chat-turn-launch-builder';
import { stoppedRootRows } from './chat-turn-stored-end';
import {
  checkDaemonChatWake,
  daemonChatWakeEndMutations,
  daemonChatWakeNamespace,
  daemonChatWakeOpenMutations,
  daemonChatWakeOutcome,
  daemonChatWakeTimerEndMutations,
  daemonChatWakeRecord,
  type DaemonChatWakeRefusal,
} from './chat-turn-wake';

export type MainHostedOfferNeverReason = NonNullable<
  Extract<
    Awaited<ReturnType<MainHostedRaise>>,
    { status: 'chatTurn.mainHosted.offer' }
  >['reason']
>;

export type MainHostedOfferAnswer =
  | 'unseen'
  | 'seen'
  | 'wait'
  | 'never'
  | { readonly never: MainHostedOfferNeverReason };

export type MainHostedOffer = Extract<
  Parameters<MainHostedRaise>[0],
  { kind: 'chatTurn.mainHosted.offer' }
>;

export interface MainHostedTurnKey {
  readonly scope: DaemonChatTurnRun['scope'];
  readonly chatId: string;
  readonly turnRunId: string;
}

export interface HeldMainHostedTurn extends DaemonChatTurnRun {
  readonly messageId: string;
  readonly peerSessionId: string;
  readonly writerRun: DaemonChatTurnFrameRun;
  readonly wake?: true;
}

export interface MainHostedWakeAsk {
  readonly scope: MainHostedTurnKey['scope'];
  readonly chatId: string;
  readonly messageId: string;
  readonly receipt: CoreChatTurnLaunchReceipt;
  readonly wake: CoreChatTurnLaunchWake;
  readonly launchRequestId: string;
  readonly peerSessionId: string;
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly approvalDefault?: string;
  readonly starting: () => boolean;
  readonly onLate?: () => void;
  readonly onReleased?: (attemptRef: string) => void;
  readonly onLetGo?: () => void;
}

interface WakeSettings {
  readonly approvalMode: CoreChatTurnLaunchIntent['approval']['mode'];
  readonly planMode: boolean;
}

type OpenWake = WakeSettings & {
  readonly held: ChatTurnLaunchAttemptRecord;
  readonly turnRunId: string;
};

export type MainHostedWakeHold =
  | OpenWake
  | { readonly refused: DaemonChatWakeRefusal };

export interface PromptAcceptance {
  readonly key: string;
  readonly startDeferred?: boolean;
  readonly stored?: Promise<boolean>;
  readonly codexThreadId?: string;
}

export interface PromptAccepted {
  readonly outcome: 'applied';
  readonly newChatStartedAt?: string;
}

export interface PromptNotHandedOver {
  readonly promptNotHandedOver?: true;
  readonly turnHandedNothingOver?: true;
}

export type MainHostedOutcome = ChatTurnRunOutcome | 'abandoned' | 'withdrawn';

export type MainHostedHistoryAsk = Omit<
  Extract<
    Parameters<MainHostedRaise>[0],
    { kind: 'chatTurn.mainHosted.history' }
  >,
  'kind'
>;
export type MainHostedHistoryAnswer = Extract<
  Awaited<ReturnType<MainHostedRaise>>,
  { status: 'chatTurn.mainHosted.history' }
>['attempts'];

export interface DaemonChatMainHosted {
  readonly writer: DaemonChatTurnFrameWriter;
  readonly offersServed: boolean;
  hold(input: MainHostedClaim): Promise<HoldResult>;
  holdWake(ask: MainHostedWakeAsk): Promise<MainHostedWakeHold>;
  stagedSent(
    target: MainHostedTurnKey['scope'] & { readonly chatId: string },
    attemptRef: string,
    bridge: VoiceBridgeIdentity | undefined,
  ): void;
  endStaged(
    inScope: (scope: MainHostedTurnKey['scope']) => boolean,
    refusedOnly?: boolean,
  ): Promise<void>;
  recover(
    repository: Pick<
      ChatStateV2Repository,
      'getTurnLaunchAttempts' | 'hasMessage' | 'transactWith'
    >,
    scope: MainHostedTurnKey['scope'],
    limits?: {
      readonly isOwnAttempt?: (attemptRef: string) => boolean;
      readonly only?: ReadonlySet<string>;
      readonly onUnsettled?: (
        chatId: string,
        error: unknown,
        undecided: boolean,
      ) => void;
      readonly giveUp?: ReadonlySet<string>;
    },
  ): Promise<void>;
  recordCutOff(
    this: void,
    scope: MainHostedTurnKey['scope'],
    state: State,
    record: ChatTurnLaunchAttemptRecord | undefined,
    ending: readonly Mutation[],
  ): Promise<void>;
  forDisclosure(
    scope: MainHostedTurnKey['scope'],
    chatId: string,
    messageId: string,
    peer: string,
  ): HeldMainHostedTurn | 'ended' | undefined;
  settled(key: MainHostedTurnKey, peerSessionId: string): boolean;
  closeEndedChildTools(
    key: MainHostedTurnKey,
    peerSessionId: string,
    record: {
      readonly messageId: string;
      readonly mutationId: string;
      readonly parentToolUseIds: readonly string[];
    },
    signal: AbortSignal,
  ): Promise<'applied' | 'not-applied' | 'conflict' | undefined>;
  promptStart(
    run: HeldMainHostedTurn,
    deadlineAt?: string,
  ): Promise<'read' | 'skipped'>;
  daemonOwns(chat: Pick<MainHostedTurnKey, 'scope' | 'chatId'>): boolean;
  held(
    key: MainHostedTurnKey,
    peerSessionId: string | undefined,
    purpose?: 'end',
  ): HeldMainHostedTurn | undefined;
  holdsRun(turnRunId: string): boolean;
  runningIn(
    chat: Pick<MainHostedTurnKey, 'scope' | 'chatId'>,
    peerSessionId: string,
  ): HeldMainHostedTurn | undefined;
  onRunEnding(listener: (turnRunId: string) => void): () => void;
  controls(turnRunId: string): MainHostedControls | undefined;
  readonly claims: MainClaimRegistry<DaemonChatTurnLaunchResult>;
  offer(request: MainHostedOffer): Promise<MainHostedOfferAnswer>;
  readHistory(
    request: MainHostedHistoryAsk,
  ): Promise<MainHostedHistoryAnswer | undefined>;
  noteHistoryRead(attemptId: string, read: boolean): void;
  onLeasesChanged(listener: () => void): () => void;
  onMainLost(listener: () => void): () => void;
  leaseLive(peerSessionId: string): boolean;
  onWaitingRow(
    listener: (target: MainHostedTurnKey['scope'] & { chatId: string }) => void,
  ): () => void;
  ending(turnRunId: string): Promise<unknown> | undefined;
  stopAsked(turnRunId: string): void;
  fullWindowPaired?(bridge: VoiceBridgeIdentity): Promise<boolean>;
  deviceProjects?(deviceId: string): Promise<readonly string[] | undefined>;
  outsideAgentRefusal?: DeviceStartChecks['outsideAgentRefusal'];
  remotePaired(bridge: VoiceBridgeIdentity): Promise<boolean>;
  devicePaired(
    bridge: VoiceBridgeIdentity,
    projectId: string,
  ): Promise<boolean>;
  pairingStatus(bridge: VoiceBridgeIdentity): Promise<RemotePairingStatus>;
  endRefused(
    repository: Pick<ChatStateV2Repository, 'transactWith'>,
    scope: MainHostedTurnKey['scope'],
    record: ChatTurnLaunchAttemptRecord,
    admit: (end: () => Promise<void>) => Promise<void>,
  ): Promise<void>;
  endUnsavedRefusal(
    scope: MainHostedTurnKey['scope'],
    record: ChatTurnLaunchAttemptRecord,
  ): void;
  settleMainHosted(
    run: HeldMainHostedTurn,
    outcome: MainHostedOutcome,
    restart?: boolean,
    known?: PromptNotHandedOver,
  ): Promise<DaemonChatTurnRunEnd>;
  scopeRemoved(
    scope: MainHostedTurnKey['scope'] & { readonly storageDirectory?: string },
  ): void;
  acceptPrompt(
    run: HeldMainHostedTurn,
    by: PromptAcceptance,
  ): Promise<PromptAccepted | undefined>;
  acceptedBefore(
    key: MainHostedTurnKey,
    messageId: string,
    frameKey: string,
    signal: AbortSignal,
  ): Promise<PromptAccepted | undefined>;
  commitPause(
    target: Pick<MainHostedTurnKey, 'scope' | 'chatId'>,
    turnId: string | undefined,
    commit: (turnId: string | undefined) => Promise<Turn | undefined>,
    signal?: AbortSignal,
  ): Promise<'committed' | 'turn_not_held'>;
  leaseEnded(peerSessionId: string): void;
  leasesChanged(): void;
  stopRetries(): void;
  clientLeasesChanged(): void;
  mainLost(): void;
  shutdown(): Promise<void>;
}

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Turn = Parameters<DaemonChatTurnOwnership['publish']>[1];
const MAIN_HOSTED_HISTORY_ANSWER_MS = 15_000;
const HISTORY_READS_KEPT = 4_096;
const IDLE: Turn = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

interface MainHostedClaim extends DaemonChatTurnRun {
  readonly onReleased?: (attemptRef: string) => void;
  readonly peerSessionId: string;
  readonly messageId: string;
  readonly opening?: CoreChatTurnLaunchOpening;
  readonly remoteBridge?: VoiceBridgeIdentity;
  readonly sender?: ReturnType<typeof stagedSenderOf>['sender'];
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly writtenByPerson?: true;
  readonly pairedSender?: PairedSender;
  readonly releasedHere?: true;
  readonly queueEntryId?: string;
  readonly voiceHandoff?: true;
  readonly continuesAutomated?: true;
  readonly startsFresh?: boolean;
  readonly asyncAnswer?: ChatTurnLaunchAttemptRecord['asyncAnswer'];
  readonly planImplementation?: ChatTurnLaunchAttemptRecord['planImplementation'];
  readonly planLinksBefore?: readonly string[];
  readonly planFromFullWindow?: true;
}

type HoldResult =
  | ChatTurnLaunchAttemptRecord
  | 'host_unavailable'
  | 'foreground_held'
  | 'pairing_revoked';

interface MainHostedOptions {
  readonly controls?: {
    readonly getTurns: () => Pick<CoreChatTurnRuns, 'attach'> | undefined;
    readonly raise: MainHostedRaise;
  };
  readonly ownership: DaemonChatTurnOwnership;
  readonly foreground: DaemonChatForeground;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly settleRun: DaemonChatTurnAttempts['settleRun'];
  readonly interruptedChats?: DaemonInterruptedChats;
  readonly checkRemotePairing: (
    bridge: VoiceBridgeIdentity,
  ) => Promise<boolean>;
  readonly pairingStatus?: (
    bridge: VoiceBridgeIdentity,
  ) => Promise<RemotePairingStatus>;
  readonly devicePaired?: (bridge: VoiceBridgeIdentity) => Promise<boolean>;
  readonly fullWindowPaired?: (bridge: VoiceBridgeIdentity) => Promise<boolean>;
  readonly deviceProjects?: DaemonChatMainHosted['deviceProjects'];
  readonly outsideAgentRefusal?: DaemonChatMainHosted['outsideAgentRefusal'];
  readonly leaseActive: (id: string) => boolean;
  readonly whilePlanApproved?: DaemonChatPlanApprovals['whileApproved'];
  readonly stagedGraceMs?: number;
  readonly stagedRetryMs?: number;
  readonly toolsNamespace: string;
  readonly offersServed?: boolean;
  readonly onError?: (error: unknown, context: string) => void;
}

function matches(run: MainHostedTurnKey, key: MainHostedTurnKey): boolean {
  return (
    run.turnRunId === key.turnRunId &&
    run.chatId === key.chatId &&
    run.scope.projectId === key.scope.projectId &&
    run.scope.worktreeId === key.scope.worktreeId
  );
}

class OpeningRefused extends Error {
  constructor(readonly reason: 'pairing_revoked' | 'host_unavailable') {
    super(reason);
  }
}

type ChatTab = Parameters<typeof applyTrustedEventMetadata>[0];

function withoutEndedCreditRefusals(
  tab: ChatTab & {
    readonly aiCreditsRefusedInputs?: readonly {
      readonly userMessageId: string;
      readonly detectedAt: number;
    }[];
  },
  messageId: string,
  startedAt: number,
): ChatTab {
  const refusal = tab.aiCreditsNoBillingSource;
  const inputs = tab.aiCreditsRefusedInputs ?? [];
  const kept = inputs.filter(
    (input) =>
      input.userMessageId !== messageId || startedAt <= input.detectedAt,
  );
  return {
    ...tab,
    ...(refusal &&
      startedAt > refusal.detectedAt && {
        aiCreditsNoBillingSource: undefined,
      }),
    ...(kept.length < inputs.length && {
      aiCreditsRefusedInputs: kept.length > 0 ? kept : undefined,
    }),
  };
}

export function startsStoredChat(
  tab: State['tabsFile']['tabs'][number],
  messageId: string,
  staged = false,
): boolean {
  if (tab.newChatStartedWatcherFiredAt !== undefined) return false;
  if (tab.newChatStartedWatcherPending) return true;
  if ((tab.transcript?.committedMessageCount ?? 0) > tab.messages.length)
    return false;
  const first = tab.messages.find(
    (m) =>
      m.role === 'user' &&
      !m.hidden &&
      m.parentBlockId === undefined &&
      m.parentToolUseId === undefined,
  );
  return first ? first.id === messageId : staged;
}

function remoteMarkOf(
  remoteBridge: VoiceBridgeIdentity | undefined,
  agentSent: Parameters<typeof isExternalAgentSent>[0] | undefined,
): { readonly remoteInput?: true } {
  return remoteBridge || (agentSent && isExternalAgentSent(agentSent))
    ? { remoteInput: true }
    : {};
}

export function stagedOpeningPrompt(
  staged: NonNullable<CoreChatTurnLaunchOpening['stagedPrompt']>,
  claim: Pick<
    MainHostedClaim,
    | 'messageId'
    | 'remoteBridge'
    | 'sender'
    | 'botModeOrigins'
    | 'writtenByPerson'
  >,
  now: number,
): ReturnType<typeof buildUserMessage> {
  const { hostAttachments, ...prompt } = staged;
  return buildUserMessage(
    {
      ...prompt,
      ...hostAttachmentsOf(hostAttachments),
      userMessageId: claim.messageId,
      ...remoteMarkOf(claim.remoteBridge, claim.sender?.agentSent),
      ...claim.sender,
      botModeOrigins: claim.botModeOrigins,
      writtenByPerson: claim.writtenByPerson,
    },
    now,
  );
}

function openingMutations(
  state: State,
  claim: MainHostedClaim,
  now: number,
  planRecord?: HeldPlanRecord,
): Mutation[] {
  const { chatId, messageId, opening } = claim;
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  if (!tab || tab.kind === 'file' || tab.readOnly)
    throw new OpeningRefused('host_unavailable');
  const staged = opening?.stagedPrompt;
  const existing = tab.messages.find((m) => m.id === messageId);
  const queued =
    !staged && claim.queueEntryId !== undefined
      ? queuedPromptMutations(
          state,
          claim.scope,
          {
            chatId,
            messageId,
            queueEntryId: claim.queueEntryId,
            ...(claim.voiceHandoff && { voiceHandoff: claim.voiceHandoff }),
            ...(claim.continuesAutomated && {
              continuesAutomated: claim.continuesAutomated,
            }),
          },
          'launch',
        )
      : [];
  const queuedPrompt = queued.filter(
    (m) => m.type === 'message.upserted' && m.chatId === chatId,
  );
  const dequeued = queued.find(
    (m): m is Extract<Mutation, { type: 'runtime.patched' }> =>
      m.type === 'runtime.patched' && m.chatId === chatId,
  );
  if (
    staged
      ? existing !== undefined
      : existing
        ? existing.role !== 'user'
        : queuedPrompt.length !== 1 || !dequeued
  )
    throw new OpeningRefused('host_unavailable');
  const prefix: Mutation[] = [...queuedPrompt];
  const banner = opening?.automationStartBanner;
  if (banner) {
    const id = messageId + '-automation-info';
    if (tab.messages.some((m) => m.id === id))
      throw new OpeningRefused('host_unavailable');
    prefix.push({
      type: 'message.upserted',
      chatId,
      message: {
        id,
        role: 'system',
        timestamp: now,
        blocks: [
          {
            type: 'automation_info',
            timestamp: now,
            ...(banner.activityName && { activityName: banner.activityName }),
          },
        ],
      },
    });
  }
  const answer = claim.asyncAnswer;
  const settled =
    answer &&
    settleAsyncQuestion(state.tabsFile.pendingQuestions, claim, answer, now);
  if (typeof settled === 'string' || (answer && !staged))
    throw new OpeningRefused('host_unavailable');
  if (staged) {
    const prompt = stagedOpeningPrompt(staged, claim, now);
    prefix.push(
      {
        type: 'message.upserted',
        chatId,
        message: answer ? asAsyncAnswer(prompt, answer) : prompt,
      },
      ...(settled ?? []),
    );
  }
  const plan = claim.planImplementation;
  if (
    plan &&
    (!staged ||
      !claim.remoteBridge ||
      !(claim.planFromFullWindow
        ? fullWindowPlanStartHolds(state, tab, messageId, plan, planRecord)
        : pairedPlanStartHolds(tab, messageId, plan)) ||
      planStartedSince(state, tab, plan, claim.planLinksBefore) ||
      implementationBlocked(state, tab, plan))
  )
    throw new OpeningRefused('host_unavailable');
  if (plan)
    prefix.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        ...planSendPatches(
          tab,
          messageId,
          undefined,
          plan,
          claim.planFromFullWindow ? planRecord?.source : tab.trackedPlanSource,
        ).patch,
        ...(claim.planFromFullWindow && supersededPlanExitPatch(tab)),
      },
    });
  for (const id of opening?.constituentUserMessageIds ?? [])
    if (
      tab.messages.some(
        (m) => m.id === id && (m.role !== 'user' || !m.watcherFired),
      )
    )
      throw new OpeningRefused('host_unavailable');
  const starts = startsStoredChat(tab, messageId, !!staged);
  const runtime = dequeued?.runtime ?? state.runtimeByChatId[chatId];
  return [
    ...prefix,
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        ...(starts &&
          opening?.claimsChatStart !== false && {
            newChatStartedWatcherPending: true,
          }),
        ...(opening?.automationLineage && {
          executionContext: opening.automationLineage.executionContext,
        }),
        ...(opening?.modelOverride && { model: opening.modelOverride }),
        ...(claim.startsFresh && { sdkSessionId: null }),
        ...(opening?.instructionsSnapshot !== undefined && {
          globalInstructionsSnapshot: opening.instructionsSnapshot,
        }),
        ...(staged &&
          !opening?.title &&
          !tab.messages.length &&
          hasPlaceholderChatTitle(tab.title) && {
            title: initialChatTitle(staged.text),
            automaticTitleState:
              tab.automaticTitleState === 'closed' ? 'closed' : 'pending',
          }),
        ...(opening?.title && { title: opening.title }),
      },
    },
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        queuedMessageIds: runtime?.queuedMessageIds ?? [],
        status: 'starting',
        activeTurn: { userMessageId: messageId, startedAt: now },
        turn: openHostChatTurn(runtime, {
          id: claim.turnRunId,
          userMessageId: messageId,
          startedAtMs: now,
        }),
        lastActivityAt: now,
        error: undefined,
      },
    },
  ];
}

function settleTurnInput(
  stored: unknown,
  rootUserMessageId: string,
): InputLedger | undefined {
  if (!isInputLedger(stored)) return undefined;
  const settled = restoreInputLedger({
    ...stored,
    rows: stored.rows.filter((row) =>
      row.attempts.some(
        (attempt) =>
          attempt.id === row.currentAttemptId &&
          attempt.rootUserMessageId === rootUserMessageId,
      ),
    ),
  });
  const byId = new Map(settled.rows.map((row) => [row.id, row]));
  const rows = stored.rows.map((row) => byId.get(row.id) ?? row);
  return rows.some((row, index) => row !== stored.rows[index])
    ? { ...stored, rows }
    : undefined;
}

function spendsStart(
  tab: ChatTab,
  opening: MainHostedClaim['opening'],
): boolean {
  return (
    (opening?.claimsChatStart ?? true) === true &&
    tab.newChatStartedWatcherPending === true &&
    tab.newChatStartedWatcherFiredAt === undefined
  );
}

function promptAcceptedMutations(
  tab: ChatTab,
  entry: Pick<Entry, 'run' | 'opening' | 'openedAt' | 'instructions'>,
  startsAt: string | undefined,
): Mutation[] {
  const { run, opening, openedAt, instructions } = entry;
  const accepted = [
    ...(opening?.constituentUserMessageIds ?? []),
    run.messageId,
  ].reduce(
    (next, id) =>
      applyTrustedEventMetadata(
        next,
        {
          type: 'canopy_user_prompt_accepted',
          canopy_turn_user_message_id: id,
        },
        openedAt,
      ),
    tab,
  );
  const remaining = remainingInstructions(tab, instructions);
  const continued = deliveredInstructions(tab, instructions)?.forkedFrom;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        ...buildTabMetadataPatch(tab, {
          ...withoutEndedCreditRefusals(accepted, run.messageId, openedAt),
          interruptedTurns: succeedByAcceptedMessage(tab, run.messageId).turns,
        }),
        ...(remaining && {
          pendingSystemInstructions: remaining.length > 0 ? remaining : null,
        }),
        ...(continued && { forkedFrom: continued }),
        ...(startsAt !== undefined && {
          newChatStartedWatcherPending: null,
          newChatStartedWatcherFiredAt: startsAt,
        }),
      },
    },
  ];
}

export function requeueClaimedRow(
  view: ChatTurnLaunchAttemptsView,
  current: ChatTurnLaunchAttemptRecord,
  state: State,
  storedIntent: ChatTurnLaunchAttemptRecord['intent'] = current.intent,
): boolean {
  if (current.agentSent && !current.agentSend) return false;
  if (!waitsAgain(view, current, state)) return false;
  const requeuedAs = randomUUID();
  view.put({
    ...current,
    state: 'stopped',
    reason: 'host_unavailable',
    requeuedAs,
  });
  view.put({
    attemptRef: requeuedAs,
    admissionGeneration: view.nextGeneration(),
    chatId: current.chatId,
    messageId: current.messageId,
    eventNamespace: current.eventNamespace,
    state: 'admitted',
    queueEntryId: current.queueEntryId,
    queuedBehindHost: 'electron_main',
    ...(current.queueRowEdited && { queueRowEdited: true as const }),
    ...carriedAttemptFields(current),
    ...(storedIntent && { intent: storedIntent }),
  });
  return true;
}

export function releaseClaimedRow(
  view: ChatTurnLaunchAttemptsView,
  current: ChatTurnLaunchAttemptRecord,
  state: State,
  storedIntent: ChatTurnLaunchAttemptRecord['intent'],
): boolean {
  if (!waitsAgain(view, current, state)) return false;
  const {
    claim: _lost,
    reason: _reason,
    intent: _claimed,
    ...unclaimed
  } = current;
  void _lost;
  void _reason;
  void _claimed;
  view.put({
    ...unclaimed,
    ...(storedIntent && { intent: storedIntent }),
    state: 'admitted',
  });
  return true;
}

function agentRowKeptMutations(
  state: State,
  scope: MainHostedClaim['scope'],
  current: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  const { agentSent } = current;
  if (!agentSent || current.agentSend) return [];
  return queuedPromptMutations(state, scope, current, 'launch').map(
    (mutation): Mutation =>
      mutation.type === 'message.upserted'
        ? {
            ...mutation,
            message: {
              ...mutation.message,
              ...remoteMarkOf(current.remoteBridge, agentSent),
              agentSent,
            },
          }
        : mutation,
  );
}

class UndecidedAgentRowError extends Error {}

const AGENT_MESSAGE_NOT_SENT = "A message from another agent couldn't be sent.";
const agentNoticeId = (messageId: string): string => `${messageId}-not-sent`;

function unmatchedAgentRowMutations(
  state: State,
  scope: MainHostedClaim['scope'],
  current: ChatTurnLaunchAttemptRecord,
  row: NonNullable<ReturnType<typeof unmatchedRowForAttempt>>,
): Mutation[] {
  const { chatId, messageId } = current;
  const runtime = state.runtimeByChatId[chatId];
  if (!runtime) return [];
  const withRows = (
    queuedMessages: typeof runtime.queuedMessages,
  ): typeof runtime => ({ ...runtime, queuedMessages });
  if (namesMessage(row, scope, current)) {
    const here = {
      ...row,
      request: { ...row.request, worktreeId: scope.worktreeId },
    };
    return agentRowKeptMutations(
      {
        ...state,
        runtimeByChatId: {
          ...state.runtimeByChatId,
          [chatId]: withRows(
            runtime.queuedMessages?.map((each) => (each === row ? here : each)),
          ),
        },
      },
      scope,
      current,
    );
  }
  const notice: Mutation = {
    type: 'message.upserted',
    chatId,
    message: {
      id: agentNoticeId(messageId),
      role: 'system',
      timestamp: Date.now(),
      blocks: [{ type: 'text', text: AGENT_MESSAGE_NOT_SENT }],
    },
  };
  if (row.request.projectId !== scope.projectId) return [notice];
  const queuedMessageIds = runtime.queuedMessageIds.filter(
    (id) => id !== row.id,
  );
  return [
    notice,
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...withRows(runtime.queuedMessages?.filter(({ id }) => id !== row.id)),
        queuedMessageIds,
        status:
          runtime.status === 'queued' && !queuedMessageIds.length
            ? 'idle'
            : runtime.status,
      },
    },
  ];
}

function namesMessage(
  { request }: NonNullable<ReturnType<typeof unmatchedRowForAttempt>>,
  { projectId }: MainHostedClaim['scope'],
  { chatId, messageId }: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    request.projectId === projectId &&
    request.chatId === chatId &&
    request.userMessageId === messageId
  );
}

function withoutMessagesOf(state: State, chatId: string): State {
  return {
    ...state,
    tabsFile: {
      ...state.tabsFile,
      tabs: state.tabsFile.tabs.map((tab) =>
        tab.id === chatId ? { ...tab, messages: [] } : tab,
      ),
    },
  };
}

function withRuntimeOf(state: State, changes: readonly Mutation[]): State {
  const runtimeByChatId = { ...state.runtimeByChatId };
  for (const change of changes)
    if (change.type === 'runtime.patched')
      runtimeByChatId[change.chatId] = change.runtime;
  return { ...state, runtimeByChatId };
}

const MAIN_RECONNECT_GRACE_MS = 10_000;

interface StagedSent {
  readonly scope: MainHostedTurnKey['scope'];
  readonly chatId: string;
  readonly bridge?: VoiceBridgeIdentity;
  readonly revoked?: true;
  readonly cutOff?: string;
  readonly refused?: true;
  readonly agent?: VoiceBridgeIdentity;
  readonly mainGone?: true;
}

class PairingUnconfirmedError extends Error {}

export function agentPairingOf(
  sender: Pick<ChatTurnLaunchAttemptRecord, 'agentSent'> | undefined,
): VoiceBridgeIdentity | undefined {
  const agent = sender?.agentSent;
  return agent && isExternalAgentSent(agent)
    ? {
        controllerDeviceId: agent.connectionId,
        bridgeId: 1,
        ownerInstance: agent.connectionId,
      }
    : undefined;
}

const PROMPT_NOT_RUN = "This message didn't run. Send it again.";

function promptNotRun(
  state: State,
  tx: ChatStateTransactionContext,
  record: ChatTurnLaunchAttemptRecord,
): { readonly inChat: boolean; readonly mutations: Mutation[] } {
  const { chatId, messageId, stagedText } = record;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (stagedText === undefined || !tab || tab.kind === 'file' || tab.readOnly)
    return { inChat: false, mutations: [] };
  if (tab.messages.some(({ id }) => id === messageId))
    return { inChat: true, mutations: [] };
  if (tx.hasRemovedMessage(messageId)) return { inChat: false, mutations: [] };
  const now = Date.now();
  const mutations: Mutation[] = [
    {
      type: 'message.upserted',
      chatId,
      message: buildUserMessage(
        {
          text: stagedText,
          userMessageId: messageId,
          ...remoteMarkOf(record.remoteBridge, record.agentSent),
          ...stagedSenderOf(record).sender,
          ...stagedOriginsOf(record),
        },
        now,
      ),
    },
    unsentPromptErrorRow(chatId, messageId, PROMPT_NOT_RUN, now),
    ...recordUnacceptedTurnEnds(
      tab,
      undefined,
      [
        {
          userMessageId: messageId,
          startedAt: now,
          outcome: 'failed',
          reason: '',
        },
      ],
      now,
    ).mutations,
    ...unopenedInputMutations(state, chatId, messageId, now),
  ];
  return { inChat: true, mutations };
}

function endsUnopened(
  record: ChatTurnLaunchAttemptRecord | undefined,
): record is ChatTurnLaunchAttemptRecord {
  return record?.stagedText !== undefined || record?.asyncAnswer !== undefined;
}

function withoutStoredRow(
  state: State,
  { chatId, queueEntryId }: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  const runtime = state.runtimeByChatId[chatId];
  if (
    !runtime ||
    queueEntryId === undefined ||
    !(
      runtime.queuedMessageIds.includes(queueEntryId) ||
      runtime.queuedMessages?.some(({ id }) => id === queueEntryId)
    )
  )
    return [];
  const queuedMessageIds = runtime.queuedMessageIds.filter(
    (id) => id !== queueEntryId,
  );
  return [
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        ...(runtime.status === 'queued' &&
          queuedMessageIds.length === 0 && { status: 'idle' as const }),
        queuedMessageIds,
        ...(runtime.queuedMessages && {
          queuedMessages: runtime.queuedMessages.filter(
            ({ id }) => id !== queueEntryId,
          ),
        }),
      },
    },
  ];
}

async function retireStagedPrompt(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: MainHostedTurnKey['scope'],
  attemptRef: string,
  chatId: string,
  {
    unpaired = false,
    cutOff,
    stored,
    onRead,
    preparePublish,
  }: {
    unpaired?: boolean;
    cutOff?: string;
    preparePublish?: () => Promise<void>;
    stored?: boolean;
    onRead?: () => void;
  } = {},
): Promise<boolean> {
  let opened = false;
  await repository.transactWith(
    scope,
    (state, _revision, tx) => {
      opened = false;
      onRead?.();
      const view = tx.turnLaunchAttempts;
      const record = view?.find(attemptRef);
      if (
        view &&
        (record?.state === 'accepted' || record?.state === 'ended') &&
        cutOff !== undefined &&
        record.claim?.host === 'electron_main' &&
        record.claim.turnRunId === cutOff
      ) {
        const holder = state.runtimeByChatId[chatId]?.turn?.current;
        opened = holder === undefined || holder.id === cutOff;
        const newest = view.forMessage(chatId, record.messageId);
        const unqueued =
          newest?.attemptRef !== attemptRef &&
          newest?.queueEntryId === record.queueEntryId
            ? []
            : withoutStoredRow(state, record);
        if (record.state === 'ended') return unqueued;
        view.put({ ...record, state: 'ended', outcome: 'interrupted' });
        return [
          ...unqueued,
          ...mainHostedEndMutations(
            withRuntimeOf(state, unqueued),
            record,
            'interrupted',
            true,
          ),
        ];
      }
      if (
        !view ||
        !endsUnopened(record) ||
        (record.state === 'admitted'
          ? record.claim !== undefined
          : record.state !== 'claimed' ||
            cutOff === undefined ||
            record.claim?.turnRunId !== cutOff)
      )
        return [];
      if (unpaired) {
        view.put({ ...record, state: 'stopped', reason: 'pairing_revoked' });
        return [];
      }
      const { inChat, mutations } =
        stored === true
          ? { inChat: record.stagedText !== undefined, mutations: [] }
          : promptNotRun(
              stored === undefined ? state : withoutMessagesOf(state, chatId),
              tx,
              record,
            );
      view.put({
        ...record,
        state: 'rejected',
        reason: 'host_unavailable',
        ...(inChat && { promptWritten: true as const }),
      });
      return mutations;
    },
    {
      source: 'renderer-command',
      mutationId: `turn-staged-retire:${attemptRef}:${randomUUID()}`,
      chatIds: stored === undefined ? [chatId] : [],
      ...(preparePublish && { preparePublish }),
    },
  );
  return opened;
}

function waitsAgain(
  view: ChatTurnLaunchAttemptsView,
  current: ChatTurnLaunchAttemptRecord,
  state: State,
): boolean {
  return !(
    current.state !== 'claimed' ||
    current.claim?.host !== 'electron_main' ||
    current.queueEntryId === undefined ||
    !current.queuedBehindHost ||
    current.stagedTextDigest !== undefined ||
    view.forMessage(current.chatId, current.messageId)?.attemptRef !==
      current.attemptRef ||
    !state.runtimeByChatId[current.chatId]?.queuedMessages?.some(
      ({ id }) => id === current.queueEntryId,
    )
  );
}

function settleUnprovenAgentInput(
  ledger: unknown,
  messageIds: readonly string[],
  notHandedOver: boolean,
  now: number,
): InputLedger | undefined {
  if (!isInputLedger(ledger)) return undefined;
  const settle = (row: InputRow): InputRow =>
    notHandedOver
      ? {
          ...row,
          revision: row.revision + 1,
          state: 'cancelled',
          reason: 'The turn ended before the agent had this message.',
          attempts: row.attempts.map((attempt) =>
            attempt.pickedUpAt === undefined
              ? {
                  ...attempt,
                  withdrawnAt: attempt.withdrawnAt ?? now,
                  turnOutcome: 'cancelled',
                  turnSettledAt: now,
                }
              : attempt,
          ),
        }
      : {
          ...row,
          revision: row.revision + 1,
          state: 'uncertain',
          reason: UNCONFIRMED_INPUT_REASON,
        };
  const rows = ledger.rows.map((row) =>
    row.state === 'queued' &&
    messageIds.includes(row.id) &&
    row.payload.agentSenderProvenance !== undefined
      ? settle(row)
      : row,
  );
  return rows.some((row, index) => row !== ledger.rows[index])
    ? { ...ledger, rows }
    : undefined;
}

export function unopenedInputMutations(
  state: State,
  chatId: string,
  messageId: string,
  now: number,
): Mutation[] {
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  const inputDelivery =
    tab && tab.kind !== 'file'
      ? settleUnprovenAgentInput(tab.inputDelivery, [messageId], true, now)
      : undefined;
  return inputDelivery
    ? [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { inputDelivery },
        },
      ]
    : [];
}

type LateSteer = InputLedger['rows'][number]['attempts'][number] & {
  readonly spoken: boolean;
};

function lateSteerOf(
  tab: ChatTab,
  messageId: string,
  ended: ChatTurnLaunchAttemptRecord,
): LateSteer | undefined {
  const row = isInputLedger(tab.inputDelivery)
    ? tab.inputDelivery.rows.find(({ id }) => id === messageId)
    : undefined;
  const attempt = row?.attempts.find(({ id }) => id === row.currentAttemptId);
  return row &&
    attempt?.provider === 'claude' &&
    attempt.rootUserMessageId === ended.messageId
    ? { ...attempt, spoken: row.payload.inputMode === 'voice' }
    : undefined;
}

function lateSteerRecord(
  view: ChatTurnLaunchAttemptsView,
  ask: MainHostedWakeAsk,
  ended: ChatTurnLaunchAttemptRecord,
  intent: ChatTurnLaunchAttemptRecord['intent'],
): Omit<ChatTurnLaunchAttemptRecord, 'revision'> | undefined {
  const { chatId, messageId, attemptRef, launchRequestId, turnRunId } = ask;
  const sent = view.forMessage(chatId, messageId);
  if (sent && (sent.state !== 'stopped' || sent.claim)) return undefined;
  return {
    ...(sent && carriedAttemptFields(sent)),
    attemptRef,
    admissionGeneration: view.nextGeneration(),
    chatId,
    messageId,
    eventNamespace: 'initial',
    state: 'accepted',
    ...(intent && { intent }),
    claim: {
      host: 'electron_main',
      launchRequestId,
      intentDigest: ended.claim?.intentDigest ?? 'late-steer',
      turnRunId,
    },
    promptAcceptedKey: launchRequestId,
  };
}

function wakeSettings(
  ended: ChatTurnLaunchAttemptRecord,
  tab: ChatTab,
  approvalDefault: string | undefined,
  spoken = false,
): WakeSettings & { readonly intent?: CoreChatTurnLaunchIntent } {
  const ran = CoreChatTurnLaunchIntentSchema.safeParse(ended.intent);
  if (!ran.success)
    return { approvalMode: 'ask', planMode: tab.planMode === true };
  const { approval, inputMode, mode } = ran.data;
  const voice =
    spoken ||
    inputMode === 'voice' ||
    tab.messages.some(
      (message) =>
        message.id === ended.messageId && message.inputMode === 'voice',
    ) ||
    isVoiceHandoff(tab.messages, ended.messageId, ended);
  const approvalMode = voice
    ? 'ask'
    : launchApprovalMode(approval.mode, tab.approvalMode ?? approvalDefault);
  const planMode = tab.planMode ?? mode?.planMode === true;
  return {
    approvalMode,
    planMode,
    intent: {
      ...ran.data,
      approval: { ...approval, mode: approvalMode },
      mode: { codexProposalMode: mode?.codexProposalMode ?? null, planMode },
    },
  };
}

function mainHostedWakeEndMutations(
  state: State,
  record: ChatTurnLaunchAttemptRecord,
  reported: ChatTurnRunOutcome,
  incomplete: boolean,
  endedAt: number,
): Mutation[] {
  const { chatId, messageId, claim } = record;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const runtime = state.runtimeByChatId[chatId];
  if (!tab || !claim || !runtime?.turn?.current) return [];
  const { turnRunId } = claim;
  if (runtime.turn.current.id !== turnRunId) return [];
  const outcome = daemonChatWakeOutcome(record, reported, incomplete);
  const turn = closeHostChatTurn(runtime, turnRunId, outcome, endedAt);
  const paused = turn.lastEnded ? chatTurnPausedDurationMs(turn.lastEnded) : 0;
  const inputDelivery = settleTurnInput(tab.inputDelivery, messageId);
  return [
    ...(inputDelivery
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: { inputDelivery },
          },
        ]
      : []),
    ...daemonChatWakeTimerEndMutations(
      state,
      chatId,
      turnRunId,
      endedAt,
      outcome,
    ).map((mutation) =>
      paused === 0 || mutation.type !== 'message.upserted'
        ? mutation
        : {
            ...mutation,
            message: {
              ...mutation.message,
              blocks: mutation.message.blocks.map((block) =>
                block.type === 'turn_timer'
                  ? { ...block, accumulatedPausedDurationMs: paused }
                  : block,
              ),
            },
          },
    ),
    ...incompleteRunEndMutations(
      daemonChatWakeEndMutations(state, chatId, messageId, outcome, endedAt),
      state,
      {
        chatId,
        messageId,
        turnRunId,
        outcome: reported,
        incomplete: reported === 'completed' && outcome === 'failed',
        wake: true,
      },
      endedAt,
    ).map((mutation) =>
      mutation.type === 'runtime.patched'
        ? {
            ...mutation,
            runtime: {
              ...mutation.runtime,
              steeringCapabilities: undefined,
              turn,
            },
          }
        : mutation,
    ),
  ];
}

export function mainHostedEndMutations(
  state: State,
  record: ChatTurnLaunchAttemptRecord & PromptNotHandedOver,
  outcome: ChatTurnRunOutcome,
  restart = false,
  incomplete = false,
  withdrawal?: ChatTurnLaunchAttemptsView,
  deliveryProved = false,
): Mutation[] {
  const { chatId, messageId } = record;
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  if (!tab || tab.kind === 'file') return [];
  const runtime = state.runtimeByChatId[chatId];
  const current = runtime?.turn?.current;
  const stored =
    current !== undefined && current.id === record.claim?.turnRunId;
  const recorded = tab.turnEnds?.[messageId]?.endedAt;
  const endedAt =
    recorded !== undefined && stored && recorded >= current.startedAtMs
      ? recorded
      : restart && stored
        ? Math.max(
            current.startedAtMs,
            tab.messages.length === 0
              ? selectInterruptedSettlementTime({
                  detectedAt: Date.now(),
                  startedAt: current.startedAtMs,
                  activity: [],
                  runtimeActivityAt: runtime?.lastActivityAt,
                  runtimeBelongsToTurn:
                    runtime?.activeTurn?.userMessageId === messageId,
                })
              : persistedInterruptedSettlementTime(
                  tab.messages,
                  Date.now(),
                  runtime,
                ),
          )
        : Date.now();
  if (record.wake)
    return mainHostedWakeEndMutations(
      state,
      record,
      outcome,
      incomplete,
      endedAt,
    );
  const emptied = emptiedTurn(runtime, messageId, outcome);
  const mutations: Mutation[] = [];
  const failed = emptied ? 'failed' : outcome;
  const unaccepted =
    !deliveryProved &&
    record.promptAcceptedKey === undefined &&
    tab.lastAcceptedUserMessageId !== messageId &&
    (failed === 'failed' || failed === 'cancelled')
      ? recordUnacceptedTurnEnds(
          tab,
          undefined,
          [
            {
              userMessageId: messageId,
              startedAt: stored ? current.startedAtMs : endedAt,
              outcome: failed,
              reason: '',
            },
          ],
          endedAt,
        ).mutations
      : undefined;
  if (unaccepted)
    mutations.push(
      ...unaccepted,
      ...(record.remoteBridge && (failed === 'failed' || failed === 'cancelled')
        ? unstartedPlanSendMutations(tab, messageId, failed)
        : []),
    );
  else if (!tab.turnEnds?.[messageId])
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch:
        outcome === 'interrupted'
          ? {
              interruptedTurns: withInterruptedTurn(
                tab.interruptedTurns,
                messageId,
              ),
            }
          : {
              turnEnds: withTurnEnd(
                tab.turnEnds,
                messageId,
                emptied ? 'failed' : outcome,
                endedAt,
                tab.lastAcceptedUserMessageId,
              ),
            },
    });
  const settled = settleTurnInput(tab.inputDelivery, messageId);
  const inputDelivery =
    (record.promptAcceptedKey === undefined
      ? settleUnprovenAgentInput(
          settled ?? tab.inputDelivery,
          [messageId, ...(record.combinedMessageIds ?? [])],
          record.promptNotHandedOver === true,
          endedAt,
        )
      : undefined) ?? settled;
  if (inputDelivery)
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { inputDelivery },
    });
  const live =
    runtime?.activeTurn?.userMessageId === messageId &&
    ['starting', 'streaming', 'completing', 'awaiting_input'].includes(
      runtime.status,
    );
  const closed = stored
    ? closeHostChatTurn(runtime, current.id, outcome, endedAt)
    : undefined;
  if (!unaccepted && closed?.lastEnded?.id === current?.id)
    mutations.push(
      ...hostedTurnTimerMutations(chatId, tab.messages, closed?.lastEnded),
    );
  const partial = incomplete && outcome === 'completed';
  if (partial && record.claim)
    mutations.push(
      incompleteAnswerNote(chatId, messageId, record.claim.turnRunId, endedAt),
    );
  const status =
    runtime && live
      ? chatTurnEndStatus(runtime, messageId, outcome, restart)
      : undefined;
  if (runtime && (stored || (live && !current)))
    mutations.push({
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        ...(status && {
          status: partial && status === 'completed' ? 'failed' : status,
        }),
        ...(runtime.activeTurn?.userMessageId === messageId && {
          activeTurn: undefined,
          steeringCapabilities: undefined,
        }),
        ...(closed && { turn: closed }),
      },
    });
  return withdrawal && record.promptNotHandedOver === true
    ? endWithUnrunAnswer(state, withdrawal, record, mutations)
    : mutations;
}

export async function waitForMainHostedEnd<T>(
  ending: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let rejectWait: (error: Error) => void = () => undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectWait = reject;
  });
  const unavailable = (): void =>
    rejectWait(
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The chat turn is still being saved.',
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      }),
    );
  const timer = setTimeout(unavailable, 2_000);
  timer.unref();
  if (signal?.aborted) unavailable();
  else signal?.addEventListener('abort', unavailable, { once: true });
  try {
    return await Promise.race([ending, deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', unavailable);
  }
}

const STOP_RELAY_LIMIT_MS = 15_000;

interface Entry {
  controls?: MainHostedControls;
  readonly run: HeldMainHostedTurn & {
    admissionGeneration: number;
    scopeRemoved?: true;
    promptNotHandedOver?: true;
    transcriptIncomplete?: true;
    deliveryProved?: true;
    stopAsked?: true;
  };
  readonly opening?: MainHostedClaim['opening'];
  readonly openedAt: number;
  readonly wakeOf?: {
    readonly namespace: string;
    readonly providerTurnId: string;
    answer?: OpenWake;
  };
  instructions: readonly PendingInstruction[];
  startsAt?: string;
  accepted?: { readonly key: string; readonly newChatStartedAt?: string };
  readonly release: () => void;
  readonly opened: Promise<void>;
  readonly diff?: DaemonChatTurnDiff;
  handedNothingOver?: true;
  stopAskedAt?: number;
  changes?: ReturnType<DaemonChatTurnDiff['end']>;
  ready: boolean;
  outcome?: MainHostedOutcome;
  ending?: Promise<DaemonChatTurnRunEnd>;
  wake?: () => void;
}

type TurnChanges = NonNullable<Awaited<ReturnType<DaemonChatTurnDiff['end']>>>;

function saveChanges(
  changes: TurnChanges,
  { scope, chatId, messageId, turnRunId }: HeldMainHostedTurn,
  { getRepository, onError }: MainHostedOptions,
): Promise<void> {
  return changes.store(async (diff) => {
    const repository = getRepository();
    if (!repository) throw new Error('The chat host has stopped.');
    let unsaved = false;
    await repository.transactWith(
      scope,
      (state, _revision, tx) => {
        unsaved = false;
        if (tx.hasRemovedMessage(messageId)) return [];
        const open = state.tabsFile.tabs.find(({ id }) => id === chatId);
        const archived = open
          ? undefined
          : state.archivesFile.archived.find(
              ({ tab }) => tab.id === chatId && tab.autoArchive === true,
            );
        const tab = open ?? archived?.tab;
        if (!tab) unsaved = true;
        if (!tab || tab.kind === 'file') return [];
        const { files, totalInsertions, totalDeletions, capturedAt, treeRefs } =
          diff;
        const next = applyTrustedEventMetadata(
          tab,
          {
            type: 'turn_diff',
            userMessageId: messageId,
            files,
            totalInsertions,
            totalDeletions,
            capturedAt,
            treeRefs,
          },
          Date.now(),
        );
        return archived
          ? [{ type: 'archive.upserted', entry: { ...archived, tab: next } }]
          : [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: buildTabMetadataPatch(tab, next),
              },
            ];
      },
      {
        source: 'provider',
        mutationId: `${chatId}:${messageId}:turn-diff:main-${turnRunId}`,
        chatIds: [chatId],
      },
    );
    if (unsaved)
      onError?.(
        new Error(
          "A hosted turn's changed files were not saved: its chat is no longer open.",
        ),
        'main-hosted:turn-diff-unsaved',
      );
  });
}

export function createDaemonChatMainHosted(
  options: MainHostedOptions,
): DaemonChatMainHosted {
  const claims = createMainClaimRegistry<DaemonChatTurnLaunchResult>();
  const leaseListeners = new Set<() => void>();
  const lostListeners = new Set<() => void>();
  const endingListeners = new Set<(turnRunId: string) => void>();
  let losses = 0;
  const staged = new Map<string, StagedSent>();
  const takenHere = new Set<string>();
  const retiring = new Set<Promise<void>>();
  let waiting: { timer: NodeJS.Timeout; refs: ReadonlySet<string> } | undefined;
  const waitForLaunch = (refs: ReadonlySet<string>): void => {
    if (waiting) clearTimeout(waiting.timer);
    const timer = setTimeout(() => {
      waiting = undefined;
      retireStaged([...refs]);
    }, options.stagedGraceMs ?? MAIN_RECONNECT_GRACE_MS);
    timer.unref();
    waiting = { timer, refs };
  };
  const freeChat = (
    chat: MainHostedTurnKey['scope'] & { readonly chatId: string },
    turnRunId: string,
  ): void => {
    const current = ownership.state?.(chat)?.current;
    if (current && current.id !== turnRunId) return;
    ownership.publish(
      chat,
      { ...IDLE, endedTurnIds: [turnRunId] },
      { committed: true },
    );
    for (const listener of [...waitingListeners])
      try {
        listener(chat);
      } catch (error) {
        options.onError?.(error, 'main-hosted:waiting-row');
      }
  };
  const retireStaged = (attemptRefs: readonly string[]): void => {
    const repository = options.getRepository();
    if (closing || !repository) return;
    for (const attemptRef of attemptRefs) {
      const target = staged.get(attemptRef);
      if (target?.refused) {
        staged.set(attemptRef, { ...target, mainGone: true });
        continue;
      }
      if (!staged.delete(attemptRef) || !target) continue;
      const { scope, chatId, cutOff } = target;
      const asked = target.bridge ?? target.agent;
      let revoked = target.revoked === true;
      const retire = async (): Promise<void> => {
        if (!revoked && asked !== undefined)
          revoked = (await pairingStatus(asked)) === 'revoked';
        const shows = !revoked;
        const end = (): Promise<boolean> =>
          retireStagedPrompt(repository, scope, attemptRef, chatId, {
            unpaired: revoked,
            cutOff,
            ...(asked &&
              !revoked && {
                preparePublish: async (): Promise<void> => {
                  if ((await pairingStatus(asked)) !== 'revoked') return;
                  revoked = true;
                  throw new PairingUnconfirmedError(
                    'The device was unpaired before its message was saved.',
                  );
                },
              }),
          });
        const opened = await end().catch((error: unknown) => {
          if (shows && revoked) return end();
          throw error;
        });
        if (opened && cutOff !== undefined)
          freeChat({ ...scope, chatId }, cutOff);
      };
      const ended: Promise<void> = retire().catch((error: unknown) => {
        staged.set(attemptRef, {
          ...target,
          ...(revoked && { revoked: true as const }),
        });
        setTimeout(
          () => retireStaged([attemptRef]),
          options.stagedRetryMs ?? MAIN_RECONNECT_GRACE_MS,
        ).unref();
        options.onError?.(error, 'main-hosted:staged');
      });
      retiring.add(ended);
      void ended.then(() => retiring.delete(ended));
    }
  };
  const retireRefused = async (
    repository: Pick<ChatStateV2Repository, 'transactWith'>,
    attemptRef: string,
    { scope, chatId, bridge, agent, cutOff }: StagedSent,
  ): Promise<void> => {
    const asked = bridge ?? agent;
    const confirmed = async (): Promise<boolean> => {
      if (!asked) return true;
      if (staged.get(attemptRef)?.revoked) return false;
      const status = await pairingStatus(asked);
      const sent = staged.get(attemptRef);
      if (status === 'revoked') {
        if (sent) staged.set(attemptRef, { ...sent, revoked: true });
        return false;
      }
      if (
        status === 'paired' ||
        !bridge ||
        (status === 'other_run' && takenHere.has(attemptRef)) ||
        sent?.mainGone
      )
        return true;
      throw new PairingUnconfirmedError(
        'Whether the device is still paired is not known.',
      );
    };
    const shown = await confirmed();
    await retireStagedPrompt(repository, scope, attemptRef, chatId, {
      unpaired: !shown,
      cutOff,
      ...(asked &&
        shown && {
          preparePublish: async (): Promise<void> => {
            if (!(await confirmed()))
              throw new PairingUnconfirmedError(
                'The device was unpaired before its message was saved.',
              );
          },
        }),
    });
    staged.delete(attemptRef);
    takenHere.delete(attemptRef);
  };
  const notify = (listeners: ReadonlySet<() => void>): void => {
    for (const listener of [...listeners])
      try {
        listener();
      } catch (error) {
        options.onError?.(error, 'main-hosted:lease-listener');
      }
  };
  const waitingListeners = new Set<
    (target: MainHostedTurnKey['scope'] & { chatId: string }) => void
  >();
  const { ownership, foreground } = options;
  const remotePaired = (bridge: VoiceBridgeIdentity): Promise<boolean> =>
    options.checkRemotePairing(bridge).catch(() => false);
  const pairingStatus = async (
    bridge: VoiceBridgeIdentity,
  ): Promise<RemotePairingStatus> => {
    if (options.pairingStatus)
      return options.pairingStatus(bridge).catch(() => 'unknown' as const);
    return (await remotePaired(bridge)) ? 'paired' : 'unknown';
  };
  let closing = false;
  const live = new Map<string, Entry>();
  const finished = new Map<
    string,
    MainHostedTurnKey & {
      readonly peerSessionId: string;
      readonly messageId: string;
      readonly records: Map<string, string>;
    }
  >();
  const historyReads = new Set<string>();
  const offersServed = options.offersServed === true;
  const writer = createDaemonChatTurnFrameWriter({
    offersServed,
    getRepository: options.getRepository,
    ownership,
    toolsNamespace: options.toolsNamespace,
    onError: options.onError,
    holder: ({ scope, chatId }) => {
      const current = ownership.state?.({ ...scope, chatId })?.current;
      if (!current) return undefined;
      const run = live.get(current.id)?.run;
      if (!run || !matches(run, { scope, chatId, turnRunId: current.id }))
        return { kind: 'daemon' };
      return {
        kind: 'peer',
        peerKey: run.peerSessionId,
        turnRunId: current.id,
        messageId: run.wake ? undefined : run.messageId,
      };
    },
  });
  const unopenedWakes = new Set<Entry['run']>();
  const stopRetries = (): void => {
    closing = true;
    unopenedWakes.clear();
    for (const entry of live.values()) {
      entry.diff?.cancel();
      entry.wake?.();
    }
  };
  const scopeGone = (run: Entry['run']): boolean => {
    if (run.scopeRemoved) return true;
    try {
      return options.getRepository()?.isAbsentScope(run.scope) === true;
    } catch {
      return false;
    }
  };
  const saveEnd = async (
    entry: Entry,
    result: MainHostedOutcome,
    restart: boolean,
  ): Promise<DaemonChatTurnRunEnd> => {
    const reason =
      result === 'abandoned' ||
      (result === 'withdrawn' && !entry.run.deliveryProved)
        ? result
        : undefined;
    const outcome =
      result === 'abandoned'
        ? 'failed'
        : result === 'withdrawn'
          ? 'cancelled'
          : result;
    let delay = 100;
    for (;;) {
      try {
        if (entry.run.scopeRemoved) return 'not_found';
        return await options.settleRun(entry.run, outcome, reason, restart);
      } catch (error) {
        if (scopeGone(entry.run)) return 'not_found';
        if (closing) throw error;
        try {
          options.onError?.(error, 'main-hosted:retry-end');
        } catch {}
        if (closing) throw error;
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            clearTimeout(timer);
            entry.wake = undefined;
            resolve();
          };
          const timer = setTimeout(wake, delay);
          timer.unref();
          entry.wake = wake;
        });
        delay = Math.min(delay * 2, 5000);
      }
    }
  };
  const settleMainHosted = (
    run: HeldMainHostedTurn,
    result: MainHostedOutcome,
    restart = false,
    known: PromptNotHandedOver = {},
  ): Promise<DaemonChatTurnRunEnd> => {
    const entry = live.get(run.turnRunId);
    if (!entry || entry.run !== run || !entry.ready)
      return Promise.resolve('not_found');
    if (entry.ending) return entry.ending;
    if (
      performance.now() - (entry.stopAskedAt ?? -Infinity) <=
      STOP_RELAY_LIMIT_MS
    )
      entry.run.stopAsked = true;
    if (entry.outcome === undefined && !entry.wakeOf) {
      if (known.promptNotHandedOver) entry.run.promptNotHandedOver = true;
      if (known.turnHandedNothingOver) entry.handedNothingOver = true;
    }
    const first = (entry.outcome ??= result);
    for (const listener of [...endingListeners])
      try {
        listener(run.turnRunId);
      } catch (error) {
        options.onError?.(error, 'main-hosted:run-ending');
      }
    let letGo: (() => void) | undefined;
    const finish = async (): Promise<DaemonChatTurnRunEnd> => {
      if (entry.diff) letGo = foreground.holdTurnDiff?.();
      entry.controls?.detach();
      await run.writerRun.drain();
      if (run.writerRun.incomplete()) entry.run.transcriptIncomplete = true;
      if (entry.accepted || entry.run.deliveryProved) {
        entry.run.promptNotHandedOver = undefined;
        entry.handedNothingOver = undefined;
      }
      if (entry.accepted) entry.run.deliveryProved = undefined;
      const drained = letGo;
      letGo = undefined;
      if (entry.run.promptNotHandedOver) entry.diff?.forget();
      else if (entry.handedNothingOver) entry.diff?.cancel();
      else if (entry.diff) {
        letGo = foreground.holdTurnDiff?.();
        if (foreground.holdTurnDiff && !letGo) entry.diff.cancel();
        else {
          const at = performance.now();
          entry.changes ??= entry.diff.end(
            first === 'cancelled' ? at - (entry.stopAskedAt ?? at) : undefined,
          );
        }
      }
      drained?.();
      const changes = await entry.changes;
      const answer = await saveEnd(entry, first, restart);
      live.delete(run.turnRunId);
      finished.set(run.turnRunId, {
        messageId: run.messageId,
        scope: run.scope,
        chatId: run.chatId,
        turnRunId: run.turnRunId,
        peerSessionId: run.peerSessionId,
        records: new Map(),
      });
      if (finished.size > 4096) {
        const first = finished.keys().next().value;
        if (first !== undefined) finished.delete(first);
      }
      entry.release();
      const end = answer === 'ended' ? first : 'failed';
      const creditRefused = run.writerRun.creditRefused?.() === true;
      ownership.publish(
        { ...run.scope, chatId: run.chatId },
        { ...IDLE, endedTurnIds: [run.turnRunId] },
        {
          committed: true,
          ...(end === 'completed' && !creditRefused && { outcome: end }),
          ...(creditRefused &&
            !entry.controls?.queueBound() && { creditRefused: true }),
        },
      );
      if (creditRefused) entry.controls?.ended(end, true);
      else entry.controls?.ended(end);
      if (changes && !entry.run.scopeRemoved) {
        const saved = letGo;
        letGo = undefined;
        void saveChanges(changes, run, options).finally(saved);
      }
      return answer;
    };
    entry.ending = runWorkflowScopeHostWork([run.scope], finish)
      .catch((error: unknown) => {
        entry.controls?.failedEnd();
        entry.ending = undefined;
        throw error;
      })
      .finally(() => letGo?.());
    return entry.ending;
  };
  const attachControls = (
    turnRunId: string,
    peerSessionId: string,
  ): MainHostedControls | null | undefined => {
    if (!options.controls) return undefined;
    const turns = options.controls.getTurns();
    return (
      (turns &&
        attachMainHostedControls(turns, turnRunId, options.controls.raise, () =>
          options.leaseActive(peerSessionId),
        )) ??
      null
    );
  };
  const endUnopenedWake = async (run: Entry['run']): Promise<void> => {
    unopenedWakes.add(run);
    try {
      const end = await options.settleRun(run, 'interrupted');
      unopenedWakes.delete(run);
      if (end === 'ended')
        freeChat({ ...run.scope, chatId: run.chatId }, run.turnRunId);
    } catch (error) {
      if (closing || scopeGone(run)) {
        unopenedWakes.delete(run);
        return;
      }
      setTimeout(() => {
        if (closing || scopeGone(run)) unopenedWakes.delete(run);
        else void endUnopenedWake(run);
      }, options.stagedRetryMs ?? MAIN_RECONNECT_GRACE_MS).unref();
      options.onError?.(error, 'main-hosted:wake-unopened');
    }
  };
  const interrupt = (entry: Entry): void => {
    void settleMainHosted(entry.run, 'interrupted').catch((error: unknown) =>
      options.onError?.(error, 'main-hosted:interrupt'),
    );
  };
  const recordCutOff: DaemonChatMainHosted['recordCutOff'] = (
    scope,
    state,
    record,
    ending,
  ) => recordCutOffTurn(options, scope, state, record, ending);
  const dropGoneClaims = (): void =>
    claims.dropPeers((peer) => !options.leaseActive(peer));
  const interruptGoneLeases = (): void => {
    for (const entry of live.values())
      if (
        entry.ready &&
        !entry.ending &&
        !options.leaseActive(entry.run.peerSessionId)
      )
        interrupt(entry);
  };
  return {
    writer,
    offersServed,
    recordCutOff,
    promptStart: async (run, deadlineAt) => {
      const entry = live.get(run.turnRunId);
      const running = (): boolean =>
        !!entry && entry.outcome === undefined && !entry.ending;
      if (!entry?.diff || entry.run !== run || !running()) return 'skipped';
      const cutoff =
        deadlineAt === undefined ? Infinity : Date.parse(deadlineAt);
      return (await entry.diff.begin(() => running() && Date.now() < cutoff))
        ? 'read'
        : 'skipped';
    },
    held: (key, peer, purpose) => {
      const entry = live.get(key.turnRunId);
      return entry?.ready &&
        (purpose === 'end' || entry.outcome === undefined) &&
        entry.run.peerSessionId === peer &&
        matches(entry.run, key)
        ? entry.run
        : undefined;
    },
    forDisclosure(scope, chatId, messageId, peer) {
      const current = ownership.state?.({ ...scope, chatId })?.current;
      if (current) {
        const key = { scope, chatId, turnRunId: current.id };
        const run = this.held(key, peer);
        if (run?.messageId === messageId && options.leaseActive(peer))
          return run;
        const entry = live.get(current.id);
        if (
          entry?.ending &&
          entry.run.peerSessionId === peer &&
          entry.run.messageId === messageId &&
          matches(entry.run, key)
        )
          return 'ended';
      }
      for (const end of finished.values()) {
        if (
          end.peerSessionId === peer &&
          end.messageId === messageId &&
          matches(end, { scope, chatId, turnRunId: end.turnRunId })
        )
          return 'ended';
      }
      return undefined;
    },
    settled: (key, peer) => {
      const end = finished.get(key.turnRunId);
      return (
        end !== undefined && end.peerSessionId === peer && matches(end, key)
      );
    },
    closeEndedChildTools: async (key, peer, record, signal) => {
      const { messageId, mutationId, parentToolUseIds } = record;
      const entry = live.get(key.turnRunId);
      if (
        entry?.ending &&
        entry.run.peerSessionId === peer &&
        matches(entry.run, key)
      )
        await waitForMainHostedEnd(
          entry.ending.catch(() => undefined),
          signal,
        );
      const end = finished.get(key.turnRunId);
      const held = (): boolean =>
        !closing &&
        end?.peerSessionId === peer &&
        end.messageId === messageId &&
        matches(end, key) &&
        options.leaseActive(peer);
      const repository = options.getRepository();
      if (!end || !repository || !held()) return undefined;
      const named = JSON.stringify([...parentToolUseIds].sort());
      const taken = end.records.get(mutationId);
      if (taken !== undefined && taken !== named) return 'conflict';
      let lost = false;
      try {
        const commit = await repository.transactWith(
          key.scope,
          (state, _revision, tx) => {
            const tab = state.tabsFile.tabs.find((t) => t.id === key.chatId);
            const newest = tx.turnLaunchAttempts?.forMessage(
              key.chatId,
              messageId,
            );
            if (
              !tab ||
              tab.kind === 'file' ||
              tab.readOnly ||
              (newest &&
                newest.claim?.turnRunId !== key.turnRunId &&
                !tx.turnLaunchAttempts?.forRun(key.chatId, key.turnRunId)?.wake)
            )
              return [];
            return closeEndedTurnChildTools(
              tab.messages,
              messageId,
              parentToolUseIds,
              { now: Date.now(), createMessageId: randomUUID },
            ).map((message) => ({
              type: 'message.upserted' as const,
              chatId: key.chatId,
              message,
            }));
          },
          {
            source: 'provider',
            mutationId,
            chatIds: [key.chatId],
            fullTranscript: true,
            beforePublish: () => {
              if (held()) return;
              lost = true;
              throw new Error('The finished turn is no longer held.');
            },
          },
        );
        if (
          !commit.applied &&
          !(await repository.hasMutation(key.scope, mutationId))
        )
          return 'not-applied';
      } catch (error) {
        if (lost) return undefined;
        throw error;
      }
      end.records.set(mutationId, named);
      if (end.records.size > 256) {
        const first = end.records.keys().next().value;
        if (first !== undefined) end.records.delete(first);
      }
      return 'applied';
    },
    daemonOwns: ({ scope, chatId }) => {
      const turn = ownership.state?.({ ...scope, chatId })?.current;
      return !!turn && !live.has(turn.id);
    },
    holdsRun: (id) => live.has(id),
    fullWindowPaired: (bridge) =>
      options.fullWindowPaired?.(bridge).catch(() => false) ??
      Promise.resolve(false),
    ...(options.deviceProjects && { deviceProjects: options.deviceProjects }),
    ...(options.outsideAgentRefusal && {
      outsideAgentRefusal: options.outsideAgentRefusal,
    }),
    runningIn({ scope, chatId }, peer) {
      const current = ownership.state?.({ ...scope, chatId })?.current;
      return current && options.leaseActive(peer)
        ? this.held({ scope, chatId, turnRunId: current.id }, peer)
        : undefined;
    },
    onRunEnding: (listener) => {
      endingListeners.add(listener);
      return () => {
        endingListeners.delete(listener);
      };
    },
    remotePaired,
    devicePaired: async (bridge, projectId) =>
      (await deviceProjectStatus(options, bridge, projectId)) === 'paired' &&
      (await (options.devicePaired ?? options.checkRemotePairing)(bridge).catch(
        () => false,
      )),
    pairingStatus,
    ending: (id) => live.get(id)?.ending,
    stopAsked: (id) => {
      const entry = live.get(id);
      if (!entry) return;
      const at = performance.now();
      if (at - (entry.stopAskedAt ?? -Infinity) > STOP_RELAY_LIMIT_MS)
        entry.stopAskedAt = at;
      if (entry.ending) entry.diff?.cancel();
    },
    claims,
    offer: async (request) => {
      if (!offersServed) return 'never';
      const raise = options.controls?.raise;
      if (!raise || closing) return 'unseen';
      const before = losses;
      try {
        const answer = await raise(
          request,
          AbortSignal.timeout(MAIN_HOSTED_OFFER_ANSWER_MS),
        );
        if (losses !== before) return 'unseen';
        if (
          answer.status !== 'chatTurn.mainHosted.offer' ||
          answer.offerId !== request.offerId
        )
          return 'unseen';
        if (answer.declined === 'never' && answer.reason)
          return { never: answer.reason };
        return answer.declined ?? 'seen';
      } catch {
        return 'unseen';
      }
    },
    readHistory: async (request) => {
      const raise = options.controls?.raise;
      if (!raise || closing) return undefined;
      try {
        const answer = await raise(
          { kind: 'chatTurn.mainHosted.history', ...request },
          AbortSignal.timeout(MAIN_HOSTED_HISTORY_ANSWER_MS),
        );
        return answer.status === 'chatTurn.mainHosted.history' &&
          answer.messageId === request.messageId
          ? answer.attempts
          : undefined;
      } catch {
        return undefined;
      }
    },
    noteHistoryRead: (attemptId, read) => {
      historyReads.delete(attemptId);
      if (!read) return;
      historyReads.add(attemptId);
      if (historyReads.size <= HISTORY_READS_KEPT) return;
      const [oldest] = historyReads;
      if (oldest !== undefined) historyReads.delete(oldest);
    },
    leaseLive: (peerSessionId) => options.leaseActive(peerSessionId),
    onWaitingRow: (listener) => {
      waitingListeners.add(listener);
      return () => {
        waitingListeners.delete(listener);
      };
    },
    onMainLost: (listener) => {
      lostListeners.add(listener);
      return () => {
        lostListeners.delete(listener);
      };
    },
    onLeasesChanged: (listener) => {
      leaseListeners.add(listener);
      return () => {
        leaseListeners.delete(listener);
      };
    },
    controls: (id) => {
      const entry = live.get(id);
      return entry?.ready &&
        !entry.ending &&
        options.leaseActive(entry.run.peerSessionId)
        ? entry.controls
        : undefined;
    },
    settleMainHosted,
    scopeRemoved: (scope) => {
      const removed = (run: Entry['run']): boolean =>
        scope.storageDirectory !== undefined
          ? run.writerRun.storageDirectory === scope.storageDirectory
          : run.scope.projectId === scope.projectId &&
            run.scope.worktreeId === scope.worktreeId;
      for (const run of unopenedWakes)
        if (removed(run)) run.scopeRemoved = true;
      for (const entry of live.values()) {
        const { run } = entry;
        if (!removed(run)) continue;
        run.scopeRemoved = true;
        if (entry.ending) entry.wake?.();
        else interrupt(entry);
      }
    },
    acceptPrompt: async (run, by) => {
      const { key, startDeferred, stored, codexThreadId } = by;
      const entry = live.get(run.turnRunId);
      const repository = options.getRepository();
      if (!repository || entry?.run !== run) return undefined;
      const answer = (): PromptAccepted | undefined =>
        entry.accepted && {
          outcome: 'applied',
          ...(entry.accepted.key === key &&
            entry.accepted.newChatStartedAt !== undefined && {
              newChatStartedAt: entry.accepted.newChatStartedAt,
            }),
        };
      if (entry.accepted) return answer();
      const mutationId = chatTurnPromptAcceptedKey(run.turnRunId);
      const chat = (state: State): ChatTab | undefined =>
        state.tabsFile.tabs.find(
          ({ id, kind }) => id === run.chatId && kind !== 'file',
        );
      try {
        return await run.writerRun.ordered(async () => {
          if (stored && !(await stored)) return undefined;
          if (entry.accepted) return answer();
          const startsAt = (entry.startsAt ??= new Date().toISOString());
          if (stored && codexThreadId === undefined)
            entry.run.deliveryProved = true;
          let checkedThread = false;
          const writing = repository.transactWith(
            run.scope,
            (state, _revision, tx) => {
              const tab = chat(state);
              checkedThread = true;
              if (
                !tab ||
                (codexThreadId !== undefined &&
                  tab.sdkSessionId !== codexThreadId)
              )
                return [];
              if (stored) entry.run.deliveryProved = true;
              const starts = !startDeferred && spendsStart(tab, entry.opening);
              const record = tx.turnLaunchAttempts?.find(run.attemptRef);
              if (record?.claim?.turnRunId === run.turnRunId)
                tx.turnLaunchAttempts?.put({
                  ...record,
                  promptAcceptedKey: key,
                  ...(starts && { newChatStartedAt: Date.parse(startsAt) }),
                });
              return promptAcceptedMutations(
                tab,
                entry,
                starts ? startsAt : undefined,
              );
            },
            {
              source: 'provider',
              mutationId,
              chatIds: [run.chatId],
              ...(entry.opening?.runNowReceipt && {
                commandResult: entry.opening.runNowReceipt,
              }),
            },
          );
          const commit = await writing.catch(async (error: unknown) => {
            if (stored && codexThreadId !== undefined && !checkedThread) {
              const read = (): Promise<State> =>
                repository.getState(run.scope, { chatIds: [run.chatId] });
              const state = await read().catch(read);
              if (chat(state)?.sdkSessionId === codexThreadId)
                entry.run.deliveryProved = true;
            }
            throw error;
          });
          if (
            !commit.applied &&
            !(await repository.hasMutation(run.scope, mutationId))
          )
            return undefined;
          entry.accepted = {
            key,
            ...(chat(commit.state)?.newChatStartedWatcherFiredAt ===
              startsAt && { newChatStartedAt: startsAt }),
          };
          forgetPlanSend(run.messageId);
          return answer();
        });
      } catch (error) {
        if (isTurnNotHeldError(error)) return undefined;
        options.onError?.(error, 'main-hosted:accept-prompt');
        throw error;
      }
    },
    acceptedBefore: async (
      { scope, chatId, turnRunId },
      messageId,
      key,
      signal,
    ) => {
      const ending = live.get(turnRunId)?.ending;
      if (ending)
        await waitForMainHostedEnd(
          ending.catch(() => undefined),
          signal,
        );
      const repository = options.getRepository();
      if (closing || !repository) return undefined;
      const record = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      )
        .toLedger()
        .records.find(
          ({ claim, chatId: chat, messageId: message }) =>
            claim?.host === 'electron_main' &&
            claim.turnRunId === turnRunId &&
            chat === chatId &&
            message === messageId,
        );
      if (record?.state !== 'ended' || record.promptAcceptedKey !== key)
        return undefined;
      return {
        outcome: 'applied',
        ...(record.newChatStartedAt !== undefined && {
          newChatStartedAt: new Date(record.newChatStartedAt).toISOString(),
        }),
      };
    },
    commitPause: async ({ scope, chatId }, turnId, commit, signal) => {
      const hosting = (): Entry | undefined =>
        [...live.values()].find(({ run }) =>
          matches(run, { scope, chatId, turnRunId: run.turnRunId }),
        );
      await hosting()?.opened;
      const entry = hosting();
      if (!entry) {
        await commit(turnId);
        return 'committed';
      }
      const { turnRunId, writerRun } = entry.run;
      if (turnId !== undefined && turnId !== turnRunId) return 'turn_not_held';
      const target = { ...scope, chatId };
      try {
        await writerRun.ordered(async () => {
          const turn = await commit(turnRunId);
          const receipt = ownership.state?.(target);
          if (turn?.current && receipt?.current?.id === turnRunId)
            ownership.publish(
              target,
              {
                ...receipt,
                decisionPending: turn.decisionPending,
                current: turn.current,
              },
              { committed: true },
            );
        });
      } catch (error) {
        if (!entry.ending) throw error;
        const ended = await waitForMainHostedEnd(
          entry.ending.then(
            () => true,
            () => false,
          ),
          signal,
        );
        if (!ended) throw error;
        await commit(turnRunId);
      }
      return 'committed';
    },
    leasesChanged: () => {
      if (waiting) waitForLaunch(waiting.refs);
      dropGoneClaims();
      notify(leaseListeners);
      interruptGoneLeases();
    },
    clientLeasesChanged: () => {
      dropGoneClaims();
      interruptGoneLeases();
    },
    mainLost: () => {
      losses += 1;
      takenHere.clear();
      notify(lostListeners);
      if (staged.size > 0) waitForLaunch(new Set(staged.keys()));
    },
    stopRetries,
    shutdown: async () => {
      stopRetries();
      const ends = await Promise.allSettled(
        [...live.values()]
          .filter((entry) => entry.ready)
          .map((entry) => settleMainHosted(entry.run, 'interrupted', true)),
      );
      for (const end of ends)
        if (end.status === 'rejected')
          options.onError?.(end.reason, 'main-hosted:shutdown');
    },
    leaseEnded: (peer) => {
      claims.dropPeers((candidate) => candidate === peer);
      for (const entry of live.values())
        if (entry.ready && !entry.ending && entry.run.peerSessionId === peer)
          interrupt(entry);
    },
    endRefused: async (repository, scope, record, admit) => {
      const { attemptRef, chatId, remoteBridge: bridge, claim } = record;
      const agent = agentPairingOf(record);
      const known = {
        ...(agent && { agent }),
        ...(claim && { cutOff: claim.turnRunId }),
      };
      const taken = staged.get(attemptRef);
      if (taken) staged.set(attemptRef, { ...taken, ...known, refused: true });
      await admit(() =>
        retireRefused(repository, attemptRef, {
          scope,
          chatId,
          ...(bridge && { bridge }),
          ...known,
        }),
      );
    },
    endUnsavedRefusal: ({ projectId, worktreeId }, record) => {
      const { attemptRef, chatId, remoteBridge: bridge, claim } = record;
      if (!claim) return;
      const agent = agentPairingOf(record);
      staged.set(attemptRef, {
        scope: { projectId, worktreeId },
        chatId,
        ...(bridge && { bridge }),
        ...(agent && { agent }),
        cutOff: claim.turnRunId,
      });
      retireStaged([attemptRef]);
    },
    stagedSent: ({ projectId, worktreeId, chatId }, attemptRef, bridge) => {
      if (bridge) takenHere.add(attemptRef);
      staged.set(attemptRef, {
        scope: { projectId, worktreeId },
        chatId,
        ...(bridge && { bridge }),
      });
    },
    endStaged: async (inScope, refusedOnly = false) => {
      const here = [...staged].filter(([, { scope }]) => inScope(scope));
      if (!refusedOnly)
        retireStaged(
          here.flatMap(([attemptRef, { refused }]) =>
            refused ? [] : [attemptRef],
          ),
        );
      const repository = options.getRepository();
      await Promise.all([
        ...(refusedOnly ? [] : retiring),
        ...here.map(async ([attemptRef, target]) => {
          if (!target.refused || closing || !repository) return;
          const end = (): Promise<void> =>
            retireRefused(repository, attemptRef, target);
          await end()
            .catch((error: unknown) => {
              if (staged.get(attemptRef)?.revoked) return end();
              throw error;
            })
            .catch((error: unknown) =>
              options.onError?.(error, 'main-hosted:staged'),
            );
        }),
      ]);
    },
    hold: async (claim) => {
      const {
        scope,
        chatId,
        messageId,
        attemptRef,
        turnRunId,
        peerSessionId,
        opening,
        onReleased,
      } = claim;
      staged.delete(attemptRef);
      const repository = options.getRepository();
      if (closing || !repository || !options.leaseActive(peerSessionId))
        return 'host_unavailable';
      if (live.has(turnRunId)) return 'host_unavailable';
      const reservation = foreground.bindMain?.({ scope, chatId }, turnRunId);
      if (!reservation) return 'host_unavailable';
      if (!reservation.ok)
        return reservation.blocker ? 'foreground_held' : 'host_unavailable';
      const now = Date.now();
      let accepted: ChatTurnLaunchAttemptRecord | undefined;
      let diff: DaemonChatTurnDiff | undefined;
      let published = false;
      let planRestore: PlanSendRestore | undefined;
      let markOpened = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        markOpened = resolve;
      });
      try {
        const claude = await movedClaudeRun(repository, {
          scope,
          chatId,
          attemptRef,
          turnRunId,
        });
        let controls: MainHostedControls | undefined;
        diff = foreground.turnDiffs?.open({
          scope,
          chatId,
          messageId,
          ranBefore: await messageRanBefore(
            repository,
            { scope, chatId, messageId },
            attemptRef,
          ),
          startOnWord: true,
        });
        const writerRun = writer.open({
          scope,
          chatId,
          messageId,
          turnRunId,
          peerSessionId,
          providerId: 'main',
          steering: async () =>
            controls?.canSteer() ? controls.refresh() : undefined,
          ...(claude && { claude }),
        });
        const entry: Entry = {
          run: {
            scope,
            chatId,
            messageId,
            attemptRef,
            turnRunId,
            peerSessionId,
            admissionGeneration: claim.admissionGeneration,
            writerRun,
          },
          opening,
          openedAt: now,
          instructions: [],
          release: (): void => {
            reservation.release();
            onReleased?.(attemptRef);
          },
          opened,
          ...(diff && { diff }),
          ready: false,
        };
        const attached = attachControls(turnRunId, peerSessionId);
        if (attached === null) return 'host_unavailable';
        entry.controls = controls = attached;
        live.set(turnRunId, entry);
        const plan = claim.planImplementation;
        let planRecord: HeldPlanRecord | undefined;
        const transact: ChatStateV2Repository['transactWith'] = async (
          ...args
        ) => {
          if (!plan) return repository.transactWith(...args);
          const guarded = await options.whilePlanApproved?.(
            {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
              planId: plan.planId,
              revisionNumber: plan.revisionNumber,
            },
            (source, outsideChats) => {
              planRecord = { source, outsideChats };
              return repository.transactWith(...args);
            },
          );
          if (!guarded?.accepted) throw new OpeningRefused('host_unavailable');
          return guarded.result;
        };
        const agent = opening?.stagedPrompt && agentPairingOf(claim.sender);
        await transact(
          scope,
          (state, _revision, tx) => {
            const view = tx.turnLaunchAttempts;
            const record = view?.find(attemptRef);
            if (
              !view ||
              record?.state !== 'claimed' ||
              record.claim?.host !== 'electron_main' ||
              record.claim.turnRunId !== turnRunId
            )
              throw new OpeningRefused('host_unavailable');
            if (
              view.forMessage(chatId, messageId)?.attemptRef !== attemptRef ||
              tx.hasRemovedMessage(messageId) ||
              (opening?.automationStartBanner &&
                tx.hasRemovedMessage(messageId + '-automation-info')) ||
              opening?.constituentUserMessageIds?.some(
                (id) => tx.hasRemovedMessage(id) || view.forMessage(chatId, id),
              )
            )
              throw new OpeningRefused('host_unavailable');
            const changes = openingMutations(state, claim, now, planRecord);
            const before = state.tabsFile.tabs.find(({ id }) => id === chatId);
            planRestore =
              plan && before
                ? pairedPlanStartRestore(
                    before,
                    plan,
                    claim.planFromFullWindow
                      ? planRecord?.source
                      : before.trackedPlanSource,
                  )
                : undefined;
            entry.instructions = storedInstructions(
              state.tabsFile.tabs.find(({ id }) => id === chatId),
              opening?.consumedSystemInstructionIds,
            );
            const combinedMessageIds = opening?.constituentUserMessageIds;
            const priorRemoteTurnLatch =
              record.priorRemoteTurnLatch ??
              state.tabsFile.tabs.find(({ id }) => id === chatId)
                ?.remoteTurnLatch;
            accepted = view.put({
              ...record,
              state: 'accepted',
              ...(priorRemoteTurnLatch !== undefined && {
                priorRemoteTurnLatch,
              }),
              ...(combinedMessageIds && { combinedMessageIds }),
            });
            return [
              ...changes,
              ...turnAutoArchiveMutations(state, view, accepted),
            ];
          },
          {
            source: 'renderer-command',
            mutationId: chatId + ':' + messageId + ':accepted',
            additionalMutationIds: opening?.constituentUserMessageIds?.map(
              (id) => chatId + ':' + id + ':accepted',
            ),
            messageAnchor: {
              messageId,
              ...(opening?.automationStartBanner && {
                fallbackMessageId: messageId + '-automation-info',
              }),
            },
            chatIds: [chatId],
            ...((claim.remoteBridge || claim.pairedSender || agent) && {
              preparePublish: async (): Promise<void> => {
                const sender = claim.pairedSender ?? claim.remoteBridge;
                if (!sender) {
                  if (agent && (await pairingStatus(agent)) === 'revoked')
                    throw new OpeningRefused('pairing_revoked');
                  return;
                }
                const { controllerDeviceId, bridgeId, ownerInstance } = sender;
                const bridge = { controllerDeviceId, bridgeId, ownerInstance };
                const status = await pairingStatus(bridge);
                if (status === 'revoked')
                  throw new OpeningRefused('pairing_revoked');
                if (!pairingAdmits(status, claim.releasedHere))
                  throw new OpeningRefused('host_unavailable');
                if (
                  claim.planFromFullWindow &&
                  !(await options.fullWindowPaired?.(bridge).catch(() => false))
                )
                  throw new OpeningRefused('host_unavailable');
              },
            }),
            beforePublish: () => {
              if (closing || !options.leaseActive(peerSessionId))
                throw new OpeningRefused('host_unavailable');
            },
          },
        );
        if (!accepted) return 'host_unavailable';
        published = true;
        takenHere.delete(attemptRef);
        if (planRestore) rememberPlanSend(messageId, planRestore);
        diff?.accept();
        writerRun.accept();
        entry.ready = true;
        ownership.publish(
          { ...scope, chatId },
          {
            ...IDLE,
            phase: 'foreground',
            current: {
              id: turnRunId,
              origin: 'user',
              userMessageId: messageId,
              inputIds: [messageId],
              startedAtMs: now,
              pauses: [],
            },
          },
          { committed: true },
        );
        if (closing || !options.leaseActive(peerSessionId)) interrupt(entry);
        return accepted;
      } catch (error) {
        if (published) {
          const entry = live.get(turnRunId);
          if (entry) interrupt(entry);
        }
        if (error instanceof OpeningRefused) return error.reason;
        if (!published) {
          staged.set(attemptRef, {
            scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
            chatId,
            ...(claim.remoteBridge && { bridge: claim.remoteBridge }),
            cutOff: turnRunId,
          });
          retireStaged([attemptRef]);
        }
        throw error;
      } finally {
        if (!published) {
          diff?.cancel();
          live.get(turnRunId)?.controls?.detach();
          live.delete(turnRunId);
          reservation.release();
        }
        markOpened();
      }
    },
    holdWake: async (ask) => {
      const { scope, chatId, messageId, receipt, peerSessionId } = ask;
      const { attemptRef, turnRunId } = ask;
      const { afterTurnRunId, providerTurnId, cause } = ask.wake;
      const chat = { ...scope, chatId };
      const repository = options.getRepository();
      if (closing || !repository || !options.leaseActive(peerSessionId))
        return { refused: 'host_unavailable' };
      if (!(await ownership.known(chat)))
        return { refused: 'host_unavailable' };
      const namespace = daemonChatWakeNamespace(afterTurnRunId, providerTurnId);
      for (;;) {
        const twin = [...live.values()].find(
          ({ run, wakeOf }) =>
            wakeOf?.namespace === namespace &&
            run.peerSessionId === peerSessionId &&
            matches(run, { scope, chatId, turnRunId: run.turnRunId }),
        );
        if (!twin) break;
        await twin.opened;
        if (live.get(twin.run.turnRunId) !== twin) continue;
        return twin.outcome === undefined && twin.wakeOf?.answer
          ? twin.wakeOf.answer
          : { refused: 'wake_not_after_turn' };
      }
      const after = { scope, chatId, turnRunId: afterTurnRunId };
      const running = live.get(afterTurnRunId);
      if (running)
        return {
          refused:
            running.run.peerSessionId === peerSessionId &&
            matches(running.run, after) &&
            running.wakeOf?.providerTurnId !== providerTurnId
              ? 'wake_stop_settling'
              : 'wake_not_after_turn',
        };
      const last = finished.get(afterTurnRunId);
      if (last?.peerSessionId !== peerSessionId || !matches(last, after))
        return { refused: 'wake_not_after_turn' };
      const late = last.messageId !== messageId;
      if (late) ask.onLate?.();
      if (ask.starting()) return { refused: 'wake_busy' };
      const reservation = foreground.bindMain?.({ scope, chatId }, turnRunId);
      if (!reservation?.ok)
        return {
          refused: reservation?.blocker ? 'wake_busy' : 'host_unavailable',
        };
      let startedAtMs = Date.now();
      let entry: Entry | undefined;
      let diff: DaemonChatTurnDiff | undefined;
      let published = false;
      let markOpened = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        markOpened = resolve;
      });
      try {
        const controls = attachControls(turnRunId, peerSessionId);
        if (controls === null) return { refused: 'host_unavailable' };
        if (late)
          diff = foreground.turnDiffs?.open({
            scope,
            chatId,
            messageId,
            ranBefore: false,
          });
        const wakeOf: NonNullable<Entry['wakeOf']> = {
          namespace,
          providerTurnId,
        };
        const own: Entry = {
          run: {
            scope,
            chatId,
            messageId,
            attemptRef,
            turnRunId,
            peerSessionId,
            admissionGeneration: 0,
            ...(!late && { wake: true as const }),
            writerRun: writer.open({
              scope,
              chatId,
              messageId,
              turnRunId,
              peerSessionId,
              providerId: 'main',
              ...(!late && { wake: true as const }),
              steering: async () =>
                controls?.canSteer() ? controls.refresh() : undefined,
            }),
          },
          ...(controls && { controls }),
          ...(diff && { diff }),
          wakeOf,
          openedAt: startedAtMs,
          instructions: [],
          release: (): void => {
            reservation.release();
            ask.onReleased?.(attemptRef);
          },
          opened,
          ready: false,
        };
        entry = own;
        live.set(turnRunId, own);
        let refused: DaemonChatWakeRefusal = 'host_unavailable';
        let held: OpenWake | undefined;
        await repository.transactWith(
          scope,
          (stored, _revision, tx) => {
            held = undefined;
            startedAtMs = Date.now();
            const view = tx.turnLaunchAttempts;
            if (!view) return [];
            const reopened = reopenAutoArchivedChat(stored, chatId, {
              id: turnRunId,
              startedAtMs,
            });
            const state = reopened?.state ?? stored;
            const request = {
              scope,
              chatId,
              afterTurnRunId,
              providerTurnId,
              ...(cause && { cause }),
              host: 'electron_main' as const,
            };
            const check = checkDaemonChatWake(state, view, request, false);
            const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
            if (check.kind !== 'open' || !tab) {
              refused =
                check.kind === 'refused' ? check.reason : 'wake_not_after_turn';
              return [];
            }
            const { ended } = check;
            if (
              ended.attemptRef !== receipt.attemptRef ||
              ended.admissionGeneration !== receipt.admissionGeneration ||
              ended.messageId !== last.messageId ||
              tx.hasRemovedMessage(messageId)
            ) {
              refused = 'wake_not_after_turn';
              return [];
            }
            const runtime = state.runtimeByChatId[chatId];
            if (runtime?.turn?.current) {
              refused = 'wake_busy';
              return [];
            }
            const steer = late ? lateSteerOf(tab, messageId, ended) : undefined;
            const picked =
              steer &&
              inputDeliveryChange(
                state,
                chatId,
                ended.messageId,
                {
                  type: 'canopy_input_delivery',
                  provider: steer.provider,
                  generation: steer.generation,
                  attemptId: steer.id,
                  phase: 'picked-up',
                  startsTurn: true,
                  userMessageId: messageId,
                },
                startedAtMs,
                historyReads.has(steer.id),
              );
            const { intent, ...settings } = wakeSettings(
              ended,
              tab,
              ask.approvalDefault,
              steer?.spoken,
            );
            const next = late
              ? picked?.startsTurn && picked.matched
                ? lateSteerRecord(view, ask, ended, intent)
                : undefined
              : daemonChatWakeRecord(
                  view,
                  request,
                  ended,
                  attemptRef,
                  turnRunId,
                  { launchRequestId: ask.launchRequestId, intent },
                );
            if (!next) {
              refused = 'wake_not_after_turn';
              return [];
            }
            const record = view.put(next);
            own.run.admissionGeneration = record.admissionGeneration;
            held = { held: record, turnRunId, ...settings };
            return [
              ...(reopened?.mutations ?? []),
              ...stoppedRootRows(state, ended),
              ...(picked?.mutations ?? []),
              ...(late
                ? promptAcceptedMutations(
                    tab,
                    { ...own, openedAt: startedAtMs },
                    undefined,
                  )
                : []),
              ...daemonChatWakeOpenMutations(
                state,
                chatId,
                messageId,
                turnRunId,
                late ? undefined : cause,
                startedAtMs,
              )
                .filter(({ type }) => !late || type !== 'message.upserted')
                .map((mutation) =>
                  mutation.type === 'runtime.patched'
                    ? {
                        ...mutation,
                        runtime: {
                          ...mutation.runtime,
                          turn: openHostChatTurn(runtime, {
                            id: turnRunId,
                            startedAtMs,
                            ...(late
                              ? { userMessageId: messageId }
                              : cause && { spawnedBy: cause }),
                          }),
                        },
                      }
                    : mutation,
                ),
              ...turnAutoArchiveMutations(state, view, record),
            ];
          },
          {
            source: 'renderer-command',
            mutationId: `wake-open:${attemptRef}`,
            fullTranscript: true,
            chatIds: [chatId],
            ...(late && {
              preparePublish: async (): Promise<void> => {
                const sender =
                  held?.held.pairedSender ?? held?.held.remoteBridge;
                if (!sender) return;
                const { controllerDeviceId, bridgeId, ownerInstance } = sender;
                const bridge = { controllerDeviceId, bridgeId, ownerInstance };
                if ((await pairingStatus(bridge)) === 'revoked')
                  throw new OpeningRefused('pairing_revoked');
              },
            }),
            beforePublish: () => {
              if (held && (closing || !options.leaseActive(peerSessionId)))
                throw new OpeningRefused('host_unavailable');
            },
          },
        );
        if (!held) return { refused };
        published = true;
        wakeOf.answer = held;
        if (late) own.accepted = { key: ask.launchRequestId };
        diff?.accept();
        own.run.writerRun.accept();
        own.ready = true;
        ownership.publish(
          chat,
          {
            ...IDLE,
            phase: 'foreground',
            current: {
              id: turnRunId,
              ...(late
                ? {
                    origin: 'user' as const,
                    userMessageId: messageId,
                    inputIds: [messageId],
                  }
                : {
                    origin: 'autonomous' as const,
                    ...(cause && { spawnedBy: cause }),
                  }),
              startedAtMs,
              pauses: [],
            },
          },
          { committed: true },
        );
        if (closing || !options.leaseActive(peerSessionId)) interrupt(own);
        await diff?.started;
        return held;
      } catch (error) {
        if (error instanceof OpeningRefused)
          return { refused: 'host_unavailable' };
        options.onError?.(error, 'main-hosted:wake-open');
        if (entry && published) interrupt(entry);
        else if (entry) await endUnopenedWake(entry.run);
        return { refused: 'host_unavailable' };
      } finally {
        if (!published) {
          diff?.cancel();
          entry?.controls?.detach();
          live.delete(turnRunId);
          reservation.release();
          ask.onLetGo?.();
        }
        markOpened();
      }
    },
    recover: async (
      repository,
      scope,
      { isOwnAttempt, only, onUnsettled, giveUp } = {},
    ) => {
      const records = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      ).toLedger().records;
      const paired = new Map<string, StagedSent>();
      const leaves = (record: ChatTurnLaunchAttemptRecord): boolean =>
        (only !== undefined && !only.has(record.chatId)) ||
        isOwnAttempt?.(record.attemptRef) === true;
      const settle = async (
        record: ChatTurnLaunchAttemptRecord,
        write: (onRead: () => void, stored?: boolean) => Promise<unknown>,
      ): Promise<void> => {
        const { chatId, messageId, state, stagedText, agentSent, agentSend } =
          record;
        let read = false;
        const onRead = (): void => {
          read = true;
        };
        try {
          await write(onRead).catch(async (error: unknown) => {
            if (read || !giveUp?.has(chatId)) throw error;
            const agentRow = agentSent !== undefined && !agentSend;
            const keepsText =
              state !== 'accepted' && (stagedText !== undefined || agentRow);
            return write(
              onRead,
              !keepsText ||
                (await repository
                  .hasMessage(scope, chatId, messageId)
                  .catch((failure: unknown) => {
                    if (agentRow && stagedText === undefined) return false;
                    throw failure;
                  })),
            );
          });
        } catch (error) {
          if (!onUnsettled) throw error;
          onUnsettled(
            chatId,
            error,
            !read || error instanceof UndecidedAgentRowError,
          );
        }
      };
      for (const record of records) {
        if (leaves(record)) continue;
        const { remoteBridge: bridge, claim } = record;
        if (bridge && record.stagedText !== undefined) {
          const cutOff =
            record.state === 'claimed' ? claim?.turnRunId : undefined;
          if (
            !staged.has(record.attemptRef) &&
            (cutOff === undefined || !live.has(cutOff))
          )
            paired.set(record.attemptRef, {
              scope,
              chatId: record.chatId,
              bridge,
              ...(cutOff !== undefined && { cutOff }),
            });
          continue;
        }
        if (
          record.state === 'admitted' &&
          endsUnopened(record) &&
          !staged.has(record.attemptRef)
        ) {
          await settle(record, (onRead, stored) =>
            retireStagedPrompt(
              repository,
              scope,
              record.attemptRef,
              record.chatId,
              { onRead, stored },
            ),
          );
          continue;
        }
        if (
          record.claim?.host !== 'electron_main' ||
          (record.state !== 'accepted' && record.state !== 'claimed') ||
          live.has(record.claim.turnRunId)
        )
          continue;
        const id = record.claim.turnRunId;
        const { chatId, messageId } = record;
        const inChat =
          record.state === 'claimed' &&
          record.queueEntryId !== undefined &&
          record.agentSent &&
          !record.agentSend
            ? await repository
                .hasMessage(scope, chatId, messageId)
                .catch(() => undefined)
            : false;
        let dropped: string | undefined;
        const ending = (
          state: State,
          tx: ChatStateTransactionContext,
          loaded: boolean,
        ): Mutation[] => {
          const view = tx.turnLaunchAttempts;
          const current = view?.find(record.attemptRef);
          if (
            !view ||
            !current ||
            current.claim?.turnRunId !== id ||
            live.has(id) ||
            current.state !== record.state
          )
            return [];
          if (requeueClaimedRow(view, current, state))
            return rowUnderOwnIdMutations(state, chatId, current.queueEntryId);
          if (current.state === 'claimed') {
            const agentRow =
              current.agentSent &&
              !current.agentSend &&
              !current.stagedTextDigest
                ? state.runtimeByChatId[chatId]?.queuedMessages?.find(
                    ({ id: rowId }) => rowId === current.queueEntryId,
                  )
                : undefined;
            const unmatched =
              agentRow && unmatchedRowForAttempt(state, scope, current);
            const holdsText =
              agentRow !== undefined && namesMessage(agentRow, scope, current);
            const known =
              inChat ??
              (state.tabsFile.tabs
                .find(({ id: tabId }) => tabId === chatId)
                ?.messages.some((message) => message.id === messageId)
                ? true
                : undefined);
            if (holdsText && !giveUp?.has(chatId)) {
              if (
                unmatched &&
                compareChatStorage(unmatched.request, scope) === 'unresolved'
              )
                throw new UndecidedAgentRowError(
                  "The folder of an agent's queued message does not resolve.",
                );
              if (known === undefined)
                throw new UndecidedAgentRowError(
                  "Whether the chat has an agent's queued message is not known.",
                );
            }
            const shownAs =
              holdsText && known === undefined
                ? agentNoticeId(messageId)
                : messageId;
            dropped =
              agentRow && !holdsText
                ? agentRow.request.projectId !== scope.projectId
                  ? 'other_workspace'
                  : agentRow.request.chatId !== chatId
                    ? 'other_chat'
                    : 'other_message'
                : undefined;
            const unrun = promptNotRun(state, tx, current);
            view.put({
              ...current,
              state: 'rejected',
              reason: 'host_unavailable',
              ...(current.stagedTextDigest &&
                unrun.inChat && { promptWritten: true as const }),
            });
            if (current.stagedTextDigest) return unrun.mutations;
            const kept = (
              unmatched
                ? unmatchedAgentRowMutations(state, scope, current, unmatched)
                : agentRowKeptMutations(state, scope, current)
            )
              .filter(
                (mutation) =>
                  !known ||
                  mutation.type !== 'message.upserted' ||
                  mutation.message.id !== messageId,
              )
              .map((mutation): Mutation =>
                mutation.type === 'message.upserted' &&
                mutation.message.id === messageId
                  ? {
                      ...mutation,
                      message: { ...mutation.message, id: shownAs },
                    }
                  : mutation,
              );
            return [
              ...kept,
              ...mainHostedEndMutations(
                withRuntimeOf(state, kept),
                { ...current, messageId: shownAs, promptNotHandedOver: true },
                'failed',
                false,
                false,
                loaded ? view : undefined,
              ),
            ];
          }
          view.put({ ...current, state: 'ended', outcome: 'interrupted' });
          return mainHostedEndMutations(state, current, 'interrupted', true);
        };
        await settle(record, async (onRead, stored) => {
          await repository.transactWith(
            scope,
            async (state, _revision, tx) => {
              onRead();
              dropped = undefined;
              const mutations =
                stored === undefined
                  ? ending(state, tx, true)
                  : ending(withoutMessagesOf(state, chatId), tx, false).filter(
                      (mutation) =>
                        mutation.type !== 'message.upserted' ||
                        (!stored && mutation.message.id === messageId) ||
                        mutation.message.id === agentNoticeId(messageId),
                    );
              await recordCutOff(
                scope,
                state,
                tx.turnLaunchAttempts?.find(record.attemptRef),
                mutations,
              );
              return mutations;
            },
            {
              source: 'renderer-command',
              mutationId: 'turn-recover:' + id,
              chatIds: stored === undefined ? [chatId] : [],
            },
          );
          if (dropped)
            options.onError?.(
              new Error(
                `An agent's message was not shown (${dropped}): chat ${chatId}, message ${messageId}, attempt ${record.attemptRef}.`,
              ),
              'main-hosted:agent-text-dropped',
            );
        });
      }
      for (const [attemptRef, sent] of paired) staged.set(attemptRef, sent);
      retireStaged([...paired.keys()]);
      const waiting = new Set<string>();
      for (const record of new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      ).toLedger().records)
        if (
          (!only || only.has(record.chatId)) &&
          record.state === 'admitted' &&
          record.queuedBehindHost &&
          record.queueEntryId !== undefined
        )
          waiting.add(record.chatId);
      for (const chatId of waiting)
        for (const listener of [...waitingListeners])
          try {
            listener({ ...scope, chatId });
          } catch (error) {
            options.onError?.(error, 'main-hosted:waiting-row');
          }
    },
  };
}

export interface MainHostedLeases {
  holder(leaseId: string): string | null;
  onChange(listener: () => void): () => void;
}

export function mainHostedLeaseActive(
  leases: () => MainHostedLeases | null,
): (leaseId: string) => boolean {
  return (leaseId) => (leases()?.holder(leaseId) ?? null) !== null;
}

export function watchMainHostedLeases(
  leases: MainHostedLeases,
  target: () => Pick<DaemonChatMainHosted, 'clientLeasesChanged'> | undefined,
): () => void {
  return leases.onChange(() => target()?.clientLeasesChanged());
}

export interface MainHostedOwnerEvents {
  onOwnerSubscribed(listener: () => void): () => void;
  onOwnerLost(listener: () => void): () => void;
}

export function watchMainHostedOwner(
  owner: MainHostedOwnerEvents,
  target: () =>
    | Pick<DaemonChatMainHosted, 'leasesChanged' | 'mainLost'>
    | undefined,
): () => void {
  const offs = [
    owner.onOwnerLost(() => target()?.mainLost()),
    owner.onOwnerSubscribed(() => target()?.leasesChanged()),
  ];
  return () => offs.forEach((stop) => stop());
}

export async function movedClaudeRun(
  repository: ChatStateV2Repository,
  run: {
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly chatId: string;
    readonly attemptRef: string;
    readonly turnRunId: string;
  },
): Promise<Omit<ClaudeTurnRun, 'chatId' | 'turnRunId'> | undefined> {
  try {
    const [state, attempts] = await Promise.all([
      repository.getState(run.scope, { chatIds: [run.chatId] }),
      repository.getTurnLaunchAttempts(run.scope),
    ]);
    const found = state.tabsFile.tabs.find(({ id }) => id === run.chatId);
    const tab = found && found.kind !== 'file' ? found : undefined;
    const record = new ChatTurnLaunchAttemptsView(attempts, 0).find(
      run.attemptRef,
    );
    if (!tab || record?.claim?.turnRunId !== run.turnRunId) return undefined;
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
    const move = intent.success
      ? claudeMoveOf(intent.data.defaultRoute, tab)
      : undefined;
    return move
      ? {
          attemptRef: run.attemptRef,
          stored: {
            sessionId: tab.sdkSessionId ?? null,
            fork: tab.claudeForkSessionOnNextSend === true,
            move,
          },
        }
      : undefined;
  } catch {
    return undefined;
  }
}
