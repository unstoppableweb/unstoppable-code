import {
  modelOfAnotherAgentRefusal,
  turnPreparationRefusal,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  canopyScopedCall,
  canopyScopedRefusal,
  requireCanopyScopedCall,
} from '@canopy/core-runtime/node';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import {
  ChatScopePathEscapeError,
  validateChatScopeIds,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isPersonalQueueInput } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  buildUserMessage,
  sentAsWrittenByPerson,
  textDigest,
} from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { sentByPerson } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { turnTookRemoteInput } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  automaticResumeNote,
  unsentPromptErrorRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import {
  ChatStateRepositoryLoadError,
  ChatStateRevisionConflictError,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  IdentifierValidationError,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  BOT_MODE_ORIGINS_FLOOR,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import {
  CORE_CHAT_MESSAGE_SEND_WRITTEN_BY_PERSON_REVISION,
  CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION,
  chatSendCommandId,
  CoreChatAgentSendAcceptanceSchema,
  CORE_CHAT_ANSWER_MESSAGE_PREFIX,
  CORE_CHAT_FOLLOW_UP_ENDED,
  CoreChatTurnLaunchReceiptSchema,
  CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
  CORE_CHAT_RESUME_AGENT_REMOVED_MESSAGE,
  CORE_CHAT_RESUME_AGENT_UNCONFIRMED_MESSAGE,
  CORE_CHAT_RESUME_NOT_HERE_MESSAGE,
  CORE_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_APPROVAL_MODES,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatSendSupersedeParams,
  type CoreChatSendSupersedeResult,
  CORE_CHAT_RESUME_BUSY_REASON,
  resumesAfterSignIn,
} from '@canopy/protocol/canopy-core';
import { UNKNOWN_TURN_END, type UnstartedTurnEnd } from './chat-unstarted-turn';
import {
  assertAgentScheduleSaved,
  type DaemonSavedScheduleReader,
} from './chat-automation-agent-schedule';
import {
  assertAutomationRunMaySend,
  assertAutomationRunMayWait,
  assertAutomationDispatchServed,
  assertBotChatTakesAutomation,
  automationDispatchOf,
  automationGrantsOf,
  automationInitiation,
  automationRunMutations,
  automationRunRowFacts,
  botAutomationOwner,
  sendsAutomation,
  withAutomationContext,
} from './chat-automation-run-send';
import {
  directCodexMessage,
  hasPersonsCodexWork,
  wouldEndPersonsCodexWork,
} from './chat-codex-left-work';
import {
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
  type DaemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
import {
  daemonSessionReuseFor,
  type DaemonSessionReuseSource,
} from './chat-turn-session-reuse';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  CHAT_SEND_KEY_REUSED_REASON,
  CHAT_SEND_NOT_SAVED_REASON,
  CHAT_SEND_STEERED_REASON,
  parseChatAgentSentInfo,
  type ChatAgentSentInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { HOSTED_AGENT_SEND_UNQUEUED_REFUSAL } from '@canopy/protocol/remote-control/channels';
import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isCoworkRoot } from './chat-turn-instructions';
import { isCoworkTurnLeft } from './cowork-turn-left-in-app';
import {
  assertScheduledSender,
  assertScheduledSendStands,
  isScheduledSend,
  scheduledRunOf,
} from './chat-scheduled-send';
import { voiceSendGuard } from './voice-send';
import {
  followUpBillingShown,
  followUpBillingUnserved,
  type DaemonTurnBillingBlock,
  type DaemonTurnBillingWait,
} from './chat-follow-up-billing';
import {
  defaultAgentUnserved,
  REASON_ANSWER_AGENT_UNSERVED,
  workerRunsAnswer,
} from './chat-host-answer-agent';
import { asyncAnswerRefusal } from './chat-host-question-refusals';
import {
  asAsyncAnswer,
  ledgerTakesAnswer,
  settleAsyncQuestion,
  type AsyncAnswer,
} from './chat-async-answer';
import {
  assertHostAttachmentPaths,
  assertHostAttachmentsReadable,
  hostAttachmentsDigest,
  hostAttachmentsOf,
} from './chat-host-attachments';
import {
  awaitsCheckout,
  chatCheckoutState,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  owedInstructions,
  storedInstructions,
} from './chat-host-pending-instructions';
import { steerRow } from './chat-host-steer';
import { lacksOllamaAgent } from './chat-ollama-agent';
import {
  coworkSendStaysInApp,
  keepQueuedCoworkPlan,
  queuedMainReason,
} from './chat-turn-dispatch-match';
import { chooseLaunchModel } from './chat-turn-model-default';
import { agentPairingOf } from './chat-turn-main-hosted';
import {
  DEVICE_BOT_BUSY,
  DEVICE_START_BUSY,
  DEVICE_START_PROJECT_REFUSED,
  DEVICE_START_UNCONFIRMED,
  deviceBotRefusal,
  deviceProjectStatus,
  deviceStartRefusal,
  outsideAgentRefusal,
  resumedAgentsRefusal,
  type DeviceBotRefusal,
} from './chat-turn-remote-pairing';
import type {
  DaemonChatPlanApprovals,
  ReviewedPlan,
} from './chat-plan-approvals';
import {
  approvalMatches,
  fullWindowPlanStartHolds,
  implementationBlocked,
  implementationRunning,
  pairedPlanStartHolds,
  planLinksOf,
  PLAN_SEND_REASONS,
  planSendPatches,
  REASON_PLAN_ALREADY_STARTED,
  REASON_PLAN_REVIEW_CHANGED,
  REASON_PLAN_TARGET_BUSY,
  REASON_SAVED_PLAN_CHANGED,
  rememberPlanSend,
  supersededPlanExitPatch,
  unstartedPlanSendMutations,
  type HeldPlanRecord,
  type PlanSendPatches,
} from './chat-plan-review';
import {
  assertWorkflowMessageFiles,
  assertWorkflowTurnsOpen,
  isWorkflowAssistantProject,
} from './chat-host-workflow-scopes';
import {
  ChatTurnLaunchAttemptsSaturatedError,
  ChatTurnLaunchAttemptsView,
  DAEMON_CHAT_AGENT_SEND_GRANT,
  isChatTurnAgentSend,
  isChatScopeWriterLockError,
  isEmptyStarterTab,
  limitsRules,
  retiredChatScopeReason,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  holdsAgentRows,
  provenAgentSendOf,
  stagedSenderOf,
  refuseUnservedSendFeatures,
  senderOnlyOf,
  WAITING_AGENT_ROWS_PER_TASK,
  waitingAgentRows,
  withoutAgentSendSetup,
  type ProvenAgentSend,
} from './chat-turn-launch-features';
import {
  type ClearStaleRetries,
  type DaemonChatCommandFingerprints,
  formatAsyncAnswers,
  isHostDelivery,
  runsAfterQueuedRow,
  underOwnWorktreeId,
  wrapChatModuleWithSharedCommandFingerprints,
  REASON_QUESTION_SHARED,
} from './chat-host-queue';
import {
  assertDerivedChatStorageConfined,
  DerivedChatStorageConfinementTransientError,
  unservedScope,
  unwrapCauseChain,
} from './chat-host-reads';
import { chatStorageRefusalIn } from './chat-storage-refusals';
import type { DaemonChatBotGate } from './chat-bot-archive-state';
import type { DaemonChatTurnPlaces } from './chat-turn-places';
import {
  DaemonRepositoryPortRefusalError,
  getExecutionHarnessForModel,
  getProviderForModel,
} from './chat-repository-port';
import { daemonModelPin, isOllamaModel } from './preference-model-facts';
import {
  deviceStartOf,
  pairedOpeningBridge,
  pairedRequestBinding,
  retryPairedOpening,
} from './chat-host-paired-retry';
import {
  REASON_NOT_RESENDABLE,
  resendWithdrawnMessage,
  whileChatFree,
} from './chat-host-resend';
import {
  SCOPED_CALLER_FAMILIES,
  sentByScopedCaller,
} from './scoped-caller-families';
import { latestRootMessageId } from './chat-host-reconcile';
import { isRequestHeldToItsBots } from './bots-turn-origins';
import { coworkRowGetsSecrets, rowGetsServerValues } from './cowork-turn-gaps';
import { isVoiceHandoff } from './chat-turn-attempt-fields';
import {
  isAutomationsMessage,
  queuedMessageStarter,
  requestStarter,
  retryKeepsNoRecord,
  startNoticeId,
  turnStartOf,
} from './chat-turn-starter';
import {
  heldApprovalMode,
  heldSessionRules,
  isWiderThan,
  readMessagesBehind,
  unacceptedAgentsBehind,
  strictestHeldMode,
  strictestHeldRules,
  withMessages,
  type HeldApprovalMode,
} from './chat-turn-held-approval';
import {
  pinnedConnectionOf,
  pinnedResumeQueueUnserved,
  resumeAccountUnnamed,
  runsOnlyHere,
} from './chat-turn-pinned-connection';
import { runsLocalModel } from './chat-turn-provider';
import {
  approvalNarrowed,
  assertNotWiderThanChat,
  chatTurnAttemptStored,
  chatTurnLaunchRefused,
  checkoutUnfinished,
  RefusedBeforeSaveError,
  launchingDrain,
  queuesBehindMain,
  latestUserMessageId,
  readChatTurnLaunchReceipt,
  retryStillOwnsChat,
  type DaemonChatRetryProof,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnAttemptsOptions,
  type DaemonChatTurnLaunchReceipt,
} from './chat-turn-launch';
import {
  assertSendLiveShareQuote,
  type DaemonLiveShareQuotes,
} from './chat-live-share-quotes';
import {
  DaemonWorkspacePathTransientError,
  DaemonWorkspaceScopeUnservedError,
} from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
} from './chat-workspace-port-s2';

export const DAEMON_CHAT_MESSAGING_OPERATIONS = [
  'core.chat.message.send',
  'core.chat.send.supersede',
] as const;

export const DAEMON_CHAT_MESSAGING_MODULE = 'core.daemon.chat-messaging';

export { DAEMON_CHAT_AGENT_SEND_GRANT };

export const DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON =
  'This core cannot start agent turns yet.';

const TURN_NOT_STARTED_REASON = 'The agent turn could not be started.';
const BOT_REFUSED_CODE = 'core.chat.message.invalidState';
const AGENT_SEND_WIDER_MESSAGE =
  "This message asked for more access than its chat allows, so it wasn't sent.";
const AGENT_SEND_MODE_UNREAD_MESSAGE =
  "The chat's access setting couldn't be read, so this message wasn't sent.";
export const REASON_CHAT_CHANGED =
  'The chat changed since this command read it.';
export const REASON_NOT_SAVED = CHAT_SEND_NOT_SAVED_REASON;
export const REASON_READ_ONLY = 'This chat is read-only.';
export const REASON_KEY_REUSED = CHAT_SEND_KEY_REUSED_REASON;

const MAX_TEXT_LENGTH = 512 * 1024;

const MESSAGING_WRITE_NAMESPACES = [
  'chat_storage_v2',
  'chat_storage_manifests',
] as const;

const UNFINISHED_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const MAX_BOUND_COMMAND_KEYS = 4_096;
const TITLE_MAX_LENGTH = 40;

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
export type DaemonChatSendResult = SendResult;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ChatRuntime = ChatState['runtimeByChatId'][string];

function firstBotMessageRoute(
  tab: PersistedTab,
  params: SendParams,
):
  | Pick<PersistedTab, 'model' | 'providerType' | 'executionHarness'>
  | undefined {
  const intent = params.launchIntent;
  const model = intent?.model.selectedModelId;
  if (
    !model ||
    !isBotProjectId(params.scope.workspaceId) ||
    !isEmptyStarterTab(tab) ||
    (tab.modelExplicitlyChosen && !tab.model) ||
    (tab.executionHarnessExplicitlyChosen && !tab.executionHarness) ||
    (tab.model !== undefined && tab.model !== model)
  )
    return undefined;
  const named = intent?.harness;
  const providerType =
    named?.providerType ??
    (isOllamaModel(model) ? 'ollama' : named?.executionHarness) ??
    (params.mainHosted
      ? (daemonModelPin(model)?.harness ?? getProviderForModel(model))
      : undefined);
  const executionHarness =
    named?.executionHarness ??
    (providerType === 'ollama'
      ? getExecutionHarnessForModel(model)
      : providerType);
  if (
    !providerType ||
    !executionHarness ||
    (tab.providerType !== undefined && tab.providerType !== providerType) ||
    (tab.executionHarness !== undefined &&
      tab.executionHarness !== executionHarness) ||
    (tab.model && tab.providerType && tab.executionHarness)
  )
    return undefined;
  return {
    ...(tab.model === undefined && { model }),
    ...(tab.providerType === undefined && { providerType }),
    ...(tab.executionHarness === undefined && { executionHarness }),
  };
}

function onlyDelegationDeliveriesWait(runtime: ChatRuntime): boolean {
  const rows = runtime.queuedMessages;
  if (
    runtime.activeTurn ||
    runtime.turn?.current ||
    !rows?.length ||
    rows.length !== runtime.queuedMessageIds.length ||
    !rows.every((row) => !row.dispatching && isHostDelivery(row.request))
  )
    return false;
  const ids = new Set(rows.map(({ id }) => id));
  return runtime.queuedMessageIds.every((id) => ids.has(id));
}

type InputLedgerRow = NonNullable<
  Extract<PersistedTab['inputDelivery'], { rows: unknown }>
>['rows'][number];
type RetainedRequest = InputLedgerRow['payload'];

interface AsyncQuestionAnswer extends AsyncAnswer {
  readonly expectedRevision?: number;
  queued?: boolean;
  readonly admitted?: (attemptRef: string) => void;
  readonly maySave?: () => Promise<void>;
}

export type DaemonChatAsyncAnswerSend = (request: {
  readonly leaseId?: string;
  readonly admitted?: (attemptRef: string) => void;
  readonly maySave?: () => Promise<void>;
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly questionId: string;
  readonly answers: AsyncQuestionAnswer['answers'];
  readonly expectedRevision?: number;
  readonly commandId: string;
  readonly launchIntent: NonNullable<SendParams['launchIntent']>;
  readonly pairedSender?: NonNullable<SendParams['pairedSender']>;
  readonly mainHosted?: true;
  readonly agentSent?: ExternalAgentSender;
  readonly agentStartsHere?: true;
}) => Promise<{
  readonly result: SendResult;
  readonly queued?: boolean;
}>;

export const PAIRED_ANSWER_CHECK_DEADLINE_MS = 2_000;

const REASON_ANSWER_BUSY =
  "This chat can't take the answer now. Answer again in a moment.";
const REASON_ANSWER_LEDGER_FULL =
  'Too many messages are waiting to start in this workspace, so the answer was not sent. Answer again in a moment.';
const REASON_ANSWER_SIGN_IN =
  'This chat is waiting for a sign-in, so the answer was not sent. Answer again after it.';
const REASON_BOT_ANSWER_BUSY =
  "This Bot can't take the answer now. Answer again when nothing else runs or waits in this chat.";
export const REASON_PAIRED_ANSWER_REVOKED =
  'The paired session no longer authorizes this answer.';
export const REASON_PAIRED_ANSWER_UNCHECKED =
  'This computer could not check the paired session.';

type MainHostedPairing = Pick<
  NonNullable<DaemonChatTurnAttempts['mainHosted']>,
  'pairingStatus'
>;

export async function assertPairedAnswerMayCommit(
  mainHosted: MainHostedPairing | undefined,
  sender: NonNullable<SendParams['pairedSender']>,
  deadlineMs: number = PAIRED_ANSWER_CHECK_DEADLINE_MS,
): Promise<void> {
  const { senderLabel: _label, ...bridge } = sender;
  void _label;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status: string;
  try {
    status = mainHosted
      ? await Promise.race([
          mainHosted.pairingStatus(bridge),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), deadlineMs);
          }),
        ])
      : 'unknown';
  } catch {
    status = 'unknown';
  } finally {
    clearTimeout(timer);
  }
  if (status === 'paired') return;
  throw status === 'revoked' || status === 'other_run'
    ? asyncAnswerRefusal('pairing_revoked', REASON_PAIRED_ANSWER_REVOKED)
    : asyncAnswerRefusal('pairing_unchecked', REASON_PAIRED_ANSWER_UNCHECKED);
}

export function asyncAnswerMessageId(commandId: string): string {
  return `${CORE_CHAT_ANSWER_MESSAGE_PREFIX}${commandId}`;
}

export interface DaemonChatMessagingModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly memoryHeld?: () => boolean;
  readonly turnPlaces?: Pick<DaemonChatTurnPlaces, 'isFull' | 'reserve'>;
  readonly endUnstarted?: (
    scope: ScopeKey,
    message: { readonly chatId: string; readonly messageId: string },
  ) => Promise<UnstartedTurnEnd>;
  readonly getTurns: () => CoreChatTurnRuns | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly turnAttempts?: DaemonChatTurnAttempts;
  readonly botGate?: DaemonChatBotGate;
  readonly steerQueuedSend?: (
    target: ScopeKey & { readonly chatId: string },
    rowId: string,
    expected: string,
  ) => Promise<void>;
  readonly noteLiveRemoteRow?: (rowId: string) => void;
  readonly clearStaleRetries?: ClearStaleRetries;
  readonly loadQueue?: (
    target: ScopeKey & { readonly chatId: string },
  ) => Promise<void>;
  readonly keptSessions?: () => DaemonSessionReuseSource &
    Pick<DaemonClaudeKeptSessions, 'planLiveRun'>;
  readonly admitQueued?: (
    scope: ScopeKey,
    row: NonNullable<NonNullable<ChatRuntime>['queuedMessages']>[number],
    behindStart: boolean,
    workRuns?: () => boolean,
    mainClaims?: boolean,
  ) => Promise<void>;
  readonly noteUnqueuedSend?: (
    target: ScopeKey & { readonly chatId: string },
    messageId: string,
    fromPerson: boolean,
  ) => void;
  readonly authenticationPauseOf?: (
    target: ScopeKey & { readonly chatId: string },
    saved?: string,
  ) => string | undefined;
  readonly admittedUserMessageIds?: (
    target: ScopeKey & { readonly chatId: string },
  ) => ReadonlySet<string> | undefined;
  readonly commandFingerprints?: DaemonChatCommandFingerprints;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly planApprovals?: DaemonChatPlanApprovals;
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  readonly savedSchedule?: DaemonSavedScheduleReader;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly holdUserSends?: (module: RuntimeModule) => RuntimeModule;
  readonly bindInternalSend?: (send: DaemonChatInternalSend) => void;
  readonly bindAsyncAnswerSend?: (send: DaemonChatAsyncAnswerSend) => void;
}

function refusedBeforeSave(
  { payload }: CanopyOperationError,
  message = payload.message,
  planSaved = false,
): CanopyOperationError {
  return new RefusedBeforeSaveError({
    ...payload,
    message,
    code: planSaved ? payload.code : undefined,
  });
}

const resumeNarrowed = (approvalMode: string): CanopyOperationError =>
  refusedBeforeSave(approvalNarrowed(approvalMode));

const senderRefused = (
  { reason, shown }: DeviceBotRefusal,
  planSaved?: boolean,
): CanopyOperationError =>
  refusedBeforeSave(chatTurnLaunchRefused(reason), shown, planSaved);

const resumedAgentRefused = ({
  reason,
}: DeviceBotRefusal): CanopyOperationError =>
  senderRefused({
    reason,
    shown:
      reason === 'pairing_revoked'
        ? CORE_CHAT_RESUME_AGENT_REMOVED_MESSAGE
        : CORE_CHAT_RESUME_AGENT_UNCONFIRMED_MESSAGE,
  });

const deviceUnconfirmed = (): CanopyOperationError =>
  senderRefused({ reason: 'pairing_revoked', shown: DEVICE_START_UNCONFIRMED });

function assertAgentSendNotWider(
  saved: string | undefined,
  intent: SendParams['launchIntent'],
): void {
  try {
    assertNotWiderThanChat(saved, intent);
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    throw refusedBeforeSave(
      error,
      Reflect.get(Object(error.payload.details), 'reason') ===
        'approval_widened'
        ? AGENT_SEND_WIDER_MESSAGE
        : AGENT_SEND_MODE_UNREAD_MESSAGE,
    );
  }
}

function admittedSinceChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED,
    message: 'The chat queue admitted other sends since they were read.',
    retry: { kind: 'never' },
  });
}

function unavailable(
  reason: string,
  message: string,
  details: Record<string, string | string[]> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

const deviceBotRefused = ({
  reason,
  shown,
}: DeviceBotRefusal): CanopyOperationError => unavailable(reason, shown);

const deviceBusy = (inProject: boolean): CanopyOperationError =>
  unavailable('chat_busy', inProject ? DEVICE_START_BUSY : DEVICE_BOT_BUSY);

function invalid(message: string): CanopyOperationError {
  return canopyInvalidArgumentError(message);
}

function agentSendQueueUnserved(): CanopyOperationError {
  return unavailable(
    'agent_send_queue_unserved',
    HOSTED_AGENT_SEND_UNQUEUED_REFUSAL,
  );
}

const REASON_AGENT_SEND_SIGN_IN =
  'This chat is paused until someone signs in on this computer. Nothing was sent.';

const REASON_CHAT_LIMIT =
  'This computer is running the maximum number of active chats. Nothing was sent. Send your message when one finishes.';

const chatLimitRefusal = (
  reason: 'agent_send_queue_unserved' | 'chat_busy' | 'scoped_send_chat_busy',
): CanopyOperationError =>
  unavailable(reason, REASON_CHAT_LIMIT, { limit: 'active_chats' });

function scopedSendBusy(): CanopyOperationError {
  return unavailable(
    'scoped_send_chat_busy',
    'This chat is busy. Send the message when it is idle.',
  );
}

function resumeChatBusy(): CanopyOperationError {
  return unavailable(
    CORE_CHAT_RESUME_BUSY_REASON,
    'This chat is busy. Resume it when it is idle.',
  );
}

function scopedUnlaunchedLimit(): CanopyOperationError {
  return unavailable(
    'scoped_unlaunched_limit',
    'Launch or stop a message you already sent before you send another.',
  );
}

function scopedLaunchAttemptsFull(): CanopyOperationError {
  return unavailable(
    'scoped_launch_attempts_full',
    'Too many messages of this worktree are running or waiting. Send the message when some of them are done.',
  );
}

function agentSenderUnverifiable(): CanopyOperationError {
  return unavailable(
    'agent_sender_unverifiable',
    'An agent-sent message is accepted only from the desktop app that checks its sender.',
  );
}

function delegateRequestQueueUnserved(): CanopyOperationError {
  return unavailable(
    'delegate_request_queue_unserved',
    "A delegate's request to a chat whose turn is running is not queued by this core yet.",
  );
}

function hostSendUntrusted(): CanopyOperationError {
  return unavailable(
    'host_send_untrusted',
    'Only the desktop app can send this message on its own behalf.',
  );
}

const PLAN_SEND_FIELDS = [
  'trackedPlanImplementation',
  'planReviewApproval',
] as const satisfies readonly (keyof SendParams)[];

function namedPlanFields(
  params: unknown,
): readonly (typeof PLAN_SEND_FIELDS)[number][] {
  return typeof params === 'object' && params !== null
    ? PLAN_SEND_FIELDS.filter(
        (field) => Reflect.get(params, field) !== undefined,
      )
    : [];
}

function planSenderUnverifiable(): CanopyOperationError {
  return unavailable(
    'plan_sender_unverifiable',
    'A plan is approved only by a person in the desktop app.',
  );
}

function startsPairedPlan(
  params: SendParams,
  { interfaceKind, grants }: CanopyHandlerContext['caller'],
): boolean {
  return (
    params.trackedPlanImplementation !== undefined &&
    params.planReviewApproval === undefined &&
    pairedOpeningBridge(params) !== undefined &&
    params.steerTurnId === undefined &&
    params.mainHosted === undefined &&
    interfaceKind === 'desktop' &&
    grants.includes('core.chat.ingest') &&
    grants.includes('core.chat.write')
  );
}

class SavedPlanChangedError extends Error {}

type HostSend = NonNullable<SendParams['hostSend']>;

function mayNameSendOrigins(caller: CanopyHandlerContext['caller']): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes('core.chat.ingest') &&
    caller.grants.includes('core.chat.write')
  );
}

function namesOnlyAttachedFiles(files: unknown): boolean {
  const list = (name: string): readonly unknown[] | undefined => {
    const value: unknown = Reflect.get(Object(files) as object, name) ?? [];
    return Array.isArray(value) ? value : undefined;
  };
  const attached = list('attachmentPaths');
  return (
    attached !== undefined &&
    list('fileReferences')?.length === 0 &&
    list('attachmentPromptContexts')?.every((context) =>
      attached.includes(
        Reflect.get(Object(context) as object, 'attachmentPath'),
      ),
    ) === true
  );
}

function assertHostAttachmentsTrusted(
  params: object,
  grants: CanopyHandlerContext['caller']['grants'],
): void {
  const field = (name: string, of: object = params): unknown =>
    Reflect.get(of, name);
  if (field('hostAttachments') === undefined) return;
  const hostSend = Object(field('hostSend')) as object;
  if (
    !grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT) ||
    (field('remoteBridge') !== undefined &&
      (field('sendWhileRunning') === undefined
        ? field('steerTurnId') !== undefined
        : !namesOnlyAttachedFiles(field('hostAttachments')))) ||
    (field('pairedSender') !== undefined &&
      !namesOnlyAttachedFiles(field('hostAttachments'))) ||
    (field('stagePrompt') !== undefined &&
      (field('remoteBridge') !== undefined ||
        field('pairedSender') !== undefined ||
        field('hostSend') !== undefined ||
        field('sendWhileRunning') !== undefined ||
        field('steerTurnId') !== undefined)) ||
    field('agentSend') !== undefined ||
    field('agentSent', hostSend) !== undefined ||
    field('managedDelegationDeliveryId', hostSend) !== undefined
  )
    throw hostSendUntrusted();
}

function storedOrigins(...values: readonly unknown[]): {
  readonly botModeOrigins?: StoredBotModeOrigins;
} {
  const botModeOrigins = unionStoredBotModeOrigins(...values);
  return botModeOrigins === undefined ? {} : { botModeOrigins };
}

export function sendBotModeOrigins(
  params: Pick<
    SendParams,
    'agentSend' | 'botModeOrigins' | 'launchIntent' | 'scope'
  >,
  ...more: readonly unknown[]
): { readonly botModeOrigins?: StoredBotModeOrigins } {
  const proven = provenAgentSendOf(params);
  const unrecorded =
    proven !== undefined && proven.provenance.botModeOrigins === undefined;
  if (
    (params.botModeOrigins !== undefined &&
      (senderOnlyOf(params) || unrecorded)) ||
    (unrecorded &&
      proven.automationDispatch !== undefined &&
      isCoworkRoot(params.scope.workspaceId, params.launchIntent?.cwdRootId))
  )
    return { botModeOrigins: BOT_MODE_ORIGINS_FLOOR };
  return storedOrigins(
    params.botModeOrigins,
    proven?.provenance.botModeOrigins,
    ...more,
  );
}

function mainAsksPastAsk({
  mainHosted,
  mainClaims,
  launchIntent,
}: SendParams): boolean {
  return (
    (mainHosted === true || mainClaims === true) &&
    launchIntent !== undefined &&
    launchIntent.approval.mode !== WORKER_AGENT_APPROVAL_MODES[0]
  );
}

function resumesVoiceHandoff(
  messages: PersistedTab['messages'],
  resumed: string,
  chatId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
): boolean {
  return [
    resumed,
    turnStartOf(messages, resumed),
    latestRootMessageId(messages),
  ].some(
    (id) =>
      id !== undefined &&
      isVoiceHandoff(messages, id, view?.forMessage(chatId, id)),
  );
}

function resumedMessageIds(
  tab: PersistedTab,
  { hostSend }: SendParams,
  known = tab.messages,
): readonly string[] {
  if (!(hostSend?.autoResume || hostSend?.resumesInterruptedTurn)) return [];
  const named = hostSend.autoResume?.resumesUserMessageId;
  const resumed = named ?? latestUserMessageId(tab.messages);
  const ids = new Set([
    resumed,
    resumed && turnStartOf(known, resumed),
    named === undefined ? latestRootMessageId(tab.messages) : undefined,
  ]);
  return [...ids].filter((id) => id !== undefined);
}

function resumeHeldMode(
  tab: PersistedTab,
  params: SendParams,
  view: ChatTurnLaunchAttemptsView | undefined,
): HeldApprovalMode | undefined {
  return strictestHeldMode(
    resumedMessageIds(tab, params).map((id) => heldApprovalMode(tab, id, view)),
  );
}

function hostSendPromptFacts(hostSend: HostSend | undefined): {
  readonly autoResume?: HostSend['autoResume'];
  readonly agentSent?: HostSend['agentSent'];
  readonly watcherFired?: HostSend['watcherFired'];
  readonly initiationSource?: 'automation' | 'hook';
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly remoteInput?: true;
} {
  if (!hostSend) return {};
  return {
    ...storedOrigins(hostSend.botModeOrigins),
    ...(hostSend.autoResume && { autoResume: hostSend.autoResume }),
    ...(hostSend.agentSent && { agentSent: hostSend.agentSent }),
    ...(hostSend.watcherFired && { watcherFired: hostSend.watcherFired }),
    ...(hostSend.initiationSource && {
      initiationSource: hostSend.initiationSource,
    }),
    ...(hostSend.remoteInput && { remoteInput: true as const }),
  };
}

function hostSendQueueFacts(hostSend: HostSend | undefined): {
  readonly resumesInterruptedTurn?: true;
  readonly hiddenContext?: HostSend['hiddenContext'];
  readonly internalRow?: HostSend['internalRow'];
  readonly managedDelegationDeliveryId?: string;
} {
  if (!hostSend) return {};
  return {
    ...(hostSend.resumesInterruptedTurn && { resumesInterruptedTurn: true }),
    ...(hostSend.hiddenContext && { hiddenContext: hostSend.hiddenContext }),
    ...(hostSend.internalRow && { internalRow: hostSend.internalRow }),
    ...(hostSend.managedDelegationDeliveryId !== undefined && {
      managedDelegationDeliveryId: hostSend.managedDelegationDeliveryId,
    }),
  };
}

type AgentSend = ProvenAgentSend;

function pendingSenderFacts({
  hiddenContext,
  provenance,
}: AgentSend): NonNullable<StoredReceipt['agentSend']> {
  return { hiddenContext, provenance };
}

function readAgentSent(
  agentSend: AgentSend,
  messageId: string,
): ChatAgentSentInfo {
  const agentSent = parseChatAgentSentInfo(agentSend.agentSent);
  if (
    !agentSent ||
    !isChatTurnAgentSend(pendingSenderFacts(agentSend), messageId) ||
    stableStringify(agentSent.sender) !==
      stableStringify(agentSend.provenance.sender)
  )
    throw invalid(
      'An agent send must name the sender its provenance accepted.',
    );
  return agentSent;
}

function readId(value: string, label: string): string {
  try {
    validateId(value, label);
  } catch {
    throw invalid(`Invalid ${label}.`);
  }
  return value;
}

function assertWorkflowSendServed(
  params: SendParams,
  fromCaller: boolean,
): void {
  if (
    isWorkflowAssistantProject(params.scope.workspaceId) &&
    (!fromCaller ||
      params.remoteBridge !== undefined ||
      params.pairedSender !== undefined ||
      params.origin !== undefined ||
      params.agentSend !== undefined ||
      params.hostSend !== undefined)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the workflow editor sends to its assistant.',
      retry: { kind: 'never' },
    });
}

function translateMessagingStorageError(
  error: unknown,
): CanopyOperationError | null {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) return candidate;
    if (
      candidate instanceof DaemonWorkspaceScopeUnservedError ||
      candidate instanceof DaemonWorkspaceS2ScopeUnservedError
    ) {
      return unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonRepositoryPortRefusalError) {
      if (candidate.code === 'invalid_project_id') {
        return invalid('Invalid chat workspace identifier.');
      }
      return unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonWorkspaceWorktreeUnknownError) {
      if (candidate.code === 'invalid_worktree_id') {
        return invalid('Invalid chat worktree identifier.');
      }
      return new CanopyOperationError(
        candidate.code === 'worktree_unknown'
          ? {
              kind: 'not_found',
              message: 'Chat worktree scope was not found.',
              retry: { kind: 'never' },
            }
          : {
              kind: 'failed_precondition',
              message: 'Workspace worktree registry is unreadable.',
              retry: { kind: 'never' },
            },
        error,
      );
    }
    if (
      candidate instanceof DaemonWorkspacePathTransientError ||
      candidate instanceof DerivedChatStorageConfinementTransientError
    ) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage is temporarily unavailable.',
          retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
        },
        error,
      );
    }
    if (
      candidate instanceof IdentifierValidationError ||
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DaemonWorkspacePathConfinementError ||
      (candidate instanceof Error &&
        candidate.message === 'W5 record workspace ID is invalid')
    ) {
      return invalid('Invalid chat scope identifier.');
    }
    if (candidate instanceof StorageWriteRefusedError) {
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message: 'Chat storage writes are refused for this host.',
          details: { reason: candidate.reason },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isChatScopeWriterLockError(candidate)) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage writer lock is unavailable.',
          details: { reason: candidate.code },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof ChatStateRepositoryLoadError &&
      !chatStorageRefusalIn(candidate)
    ) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Chat storage could not be loaded.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  }
  return null;
}

export function initialChatTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const title = firstLine ?? 'New chat';
  return (
    title.slice(0, TITLE_MAX_LENGTH) +
    (title.length > TITLE_MAX_LENGTH ? '...' : '')
  );
}

function hasPlaceholderChatTitle(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === '' || normalized === 'new chat';
}

function retainedTerminalRequest(
  tab: PersistedTab,
  userMessageId: string,
): RetainedRequest | undefined {
  if (!isInputLedger(tab.inputDelivery)) return undefined;
  const row = tab.inputDelivery.rows.find(
    (candidate) => candidate.id === userMessageId,
  );
  if (!row) return undefined;
  const attempt = row.attempts.find(
    (candidate) =>
      candidate.id === row.currentAttemptId &&
      candidate.generation === 'managed-terminal' &&
      candidate.withdrawnAt === undefined,
  );
  const request = attempt ? row.payload : undefined;
  if (!request || request.userMessageId !== row.id || request.chatId !== tab.id)
    return undefined;
  if (request.nativeAutomationRunInputId === request.userMessageId)
    return request;
  if (
    request.agentSent &&
    request.agentSenderProvenance?.acceptedInputId === row.id &&
    request.hiddenContext?.kind === 'agent-sender-context'
  )
    return request;
  return undefined;
}

function knownWatcherNotice(
  { hostSend, messageId }: Pick<SendParams, 'hostSend' | 'messageId'>,
  ledger: unknown,
): boolean {
  return (
    hostSend?.feature === 'watcher-delivery' &&
    isInputLedger(ledger) &&
    ledger.rows.some(
      ({ id, state, payload }) =>
        id === messageId &&
        state !== 'queued' &&
        payload.watcherFired !== undefined,
    )
  );
}

function carriesAgentSenderMetadata(request: RetainedRequest): boolean {
  return (
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.hiddenContext !== undefined ||
    request.agentSendSetup !== undefined
  );
}

function dispatchUnattachedTurn(getTurns: () => CoreChatTurnRuns | undefined): {
  launch(request: {
    readonly scope: ScopeKey;
    readonly chatId: string;
    readonly messageId: string;
    readonly tab: PersistedTab;
    readonly context: CanopyHandlerContext;
  }): Promise<string | null>;
} {
  return {
    launch: async ({ scope, chatId, messageId, tab, context }) => {
      const turns = getTurns();
      if (!turns) return TURN_NOT_STARTED_REASON;
      const principal = context.caller.principalId;
      const run = await turns.begin(
        {
          params: {
            turnRunId: randomUUID(),
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
            },
            turnId: messageId,
            eventNamespace: 'initial',
            providerId: tab.providerType ?? 'unresolved',
            model: tab.model ?? null,
            materializationId: null,
          },
          origin: { kind: 'client', sourceId: principal },
          owner: { kind: 'principal', id: principal },
          transcript: () => Promise.resolve(),
        },
        { signal: context.signal, cancelledBy: principal },
      );
      const settled = await run.settled;
      if (settled.status === 'completed') return null;
      if (
        settled.status === 'failed' &&
        settled.error.code === 'worker.agent.runLaunchUnavailable'
      )
        return DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON;
      return TURN_NOT_STARTED_REASON;
    },
  };
}

export function failedSendMutations(
  tab: PersistedTab,
  runtime: ChatRuntime | undefined,
  messageId: string,
  reason: string,
  timestamp: number,
  foregroundHeld = false,
): ChatMutation[] {
  const ended: ChatMutation[] = [
    {
      type: 'message.upserted',
      chatId: tab.id,
      afterMessageId: messageId,
      message: {
        id: `${messageId}-turn-timer`,
        role: 'system',
        timestamp,
        blocks: [
          { type: 'turn_timer', startedAt: timestamp, completedAt: timestamp },
        ],
      },
    },
    {
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: {
        unacceptedTurnEnds: {
          ...tab.unacceptedTurnEnds,
          [messageId]: 'failed',
        },
        turnEnds: withTurnEnd(
          tab.turnEnds,
          messageId,
          'failed',
          timestamp,
          tab.trackedPlanImplementation?.userMessageId ??
            tab.lastAcceptedUserMessageId,
        ),
      },
    },
  ];
  if (foregroundHeld) return ended;
  return [
    ...ended,
    {
      type: 'runtime.patched',
      chatId: tab.id,
      runtime: {
        status: 'failed',
        queuedMessageIds: runtime?.queuedMessageIds ?? [],
        ...(runtime?.queuedMessages
          ? { queuedMessages: runtime.queuedMessages }
          : {}),
        ...(runtime?.turn !== undefined ? { turn: runtime.turn } : {}),
        activeTurn: { userMessageId: messageId, startedAt: timestamp },
        lastActivityAt: timestamp,
        error: {
          code: 'provider_error',
          message: reason,
          retryable: true,
          occurredAt: new Date(timestamp).toISOString(),
        },
      },
    },
  ];
}

export function createDaemonChatTurnEnd(
  now: () => number = Date.now,
): DaemonChatTurnAttemptsOptions['endTurn'] {
  return (current, chatId, messageId, outcome, foregroundHeld, shown) => {
    const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab) {
      const entry =
        outcome === 'cancelled'
          ? current.archivesFile.archived.find(
              ({ tab: { id } }) => id === chatId,
            )
          : undefined;
      return entry
        ? [
            {
              type: 'archive.upserted',
              entry: {
                ...entry,
                tab: {
                  ...entry.tab,
                  unacceptedTurnEnds: {
                    ...entry.tab.unacceptedTurnEnds,
                    [messageId]: 'cancelled',
                  },
                },
              },
            },
          ]
        : [];
    }
    const plan = unstartedPlanSendMutations(tab, messageId, outcome);
    const endedAt = now();
    const reason =
      shown !== undefined
        ? [
            unsentPromptErrorRow(
              chatId,
              messageId,
              shown,
              endedAt,
              messageId,
              automaticResumeNote(
                tab,
                current.runtimeByChatId[chatId],
                messageId,
              ),
            ),
          ]
        : [];
    if (outcome === 'cancelled')
      return [
        ...reason,
        {
          type: 'tab.metadata_patched',
          tabId: tab.id,
          patch: {
            unacceptedTurnEnds: {
              ...tab.unacceptedTurnEnds,
              [messageId]: 'cancelled',
            },
          },
        },
        ...plan,
      ];
    return [
      ...reason,
      ...failedSendMutations(
        tab,
        current.runtimeByChatId[chatId],
        messageId,
        shown ?? DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON,
        endedAt,
        foregroundHeld,
      ),
      ...plan,
    ];
  };
}

const PORTABLE_REASONS: ReadonlySet<string> = new Set([
  DAEMON_CHAT_TURN_LAUNCH_UNAVAILABLE_REASON,
  TURN_NOT_STARTED_REASON,
  REASON_CHAT_CHANGED,
  REASON_NOT_SAVED,
  REASON_READ_ONLY,
  REASON_KEY_REUSED,
  ...PLAN_SEND_REASONS,
]);

type StoredReceipt = NonNullable<
  Awaited<ReturnType<ChatStateV2Repository['getReceipt']>>
>;

function namesItsOwnSender(
  params: SendParams,
  context: CanopyHandlerContext,
): boolean {
  const billing = params.launchIntent?.billing;
  if (billing?.from !== 'no_composer') return true;
  switch (billing.sender) {
    case 'voice':
      return voiceSendGuard(context) !== undefined;
    case 'github-hook':
      return params.initiationSource === 'hook';
    case 'agent-message':
      return provenAgentSendOf(params) !== undefined;
    default:
      return params.hostSend?.feature === billing.sender;
  }
}

function sendRequestFingerprint(params: SendParams, legacy = false): string {
  const {
    _meta: _ignored,
    launchIntent: _intent,
    expectedTurnRunId: _run,
    pendingSystemInstructionIds: _instructions,
    mainClaims: _claims,
    mayQueueAgentSend: _mayQueue,
    ...sent
  } = params;
  const canonical = withoutAgentSendSetup(sent);
  void _ignored;
  void _intent;
  void _run;
  void _instructions;
  void _claims;
  void _mayQueue;
  return createHash('sha256')
    .update(
      stableStringify([
        'core.chat.message.send',
        legacy ? canonical : pairedRequestBinding(canonical),
      ]) ?? 'null',
    )
    .digest('hex');
}

function isSendReceiptFor(
  stored: StoredReceipt,
  params: SendParams,
  fingerprint: string,
): boolean {
  return (
    (stored.sendRequestFingerprint === fingerprint ||
      (pairedOpeningBridge(params) !== undefined &&
        stored.sendRequestFingerprint ===
          sendRequestFingerprint(params, true))) &&
    stored.createRequestFingerprint === undefined &&
    stored.queueRequestFingerprint === undefined &&
    stored.lifecycleRequestFingerprint === undefined &&
    stored.portalSend === undefined &&
    stored.messageId === params.messageId &&
    (stored.entityId === undefined || stored.entityId === params.chatId)
  );
}

interface CommandBinding {
  readonly fingerprint: string;
  readonly bridge?: string;
  holders: number;
  inFlight?: Promise<SendResult>;
  settled?: SendResult;
}

export type DaemonChatInternalSend = (request: {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly messageId: string;
  readonly commandId: string;
  readonly text: string;
  readonly hostAttachments?: NonNullable<SendParams['hostAttachments']>;
  readonly retry: DaemonChatRetryProof;
}) => Promise<SendResult>;

export function createDaemonChatMessagingModule(
  options: DaemonChatMessagingModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const launchPort = dispatchUnattachedTurn(options.getTurns);
  const bindings = new Map<string, CommandBinding>();
  const superseded = new Set<string>();
  const superseding = new Map<string, Promise<unknown>>();

  const requireDaemonWriter = (): void => {
    for (const namespace of MESSAGING_WRITE_NAMESPACES) {
      if (
        !evaluateStorageWrite(namespace, 'daemon', options.ownership).allowed
      ) {
        throw unavailable(
          'ownership',
          'The daemon does not write chat storage under the current ownership rows.',
          { namespace },
        );
      }
    }
  };

  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat messaging host is not ready.',
        retry: { kind: 'never' },
      });
    }
    return repository;
  };

  const confine = async (scope: ScopeKey): Promise<void> => {
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw invalid('Invalid chat scope identifier.');
    }
    assertWorkflowTurnsOpen(scope);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      throw (
        translateMessagingStorageError(error) ??
        new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'Chat storage is temporarily unavailable.',
            retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
          },
          error,
        )
      );
    }
  };

  const receipt = (
    params: SendParams,
    revision: number,
    outcome: SendResult['outcome'],
    details: Partial<
      Pick<
        SendResult,
        | 'reason'
        | 'entityId'
        | 'messageId'
        | 'turnDispatch'
        | 'launchReceipt'
        | 'queued'
        | 'agentSendAcceptance'
      >
    > = {},
  ): SendResult => ({
    commandId: params.commandId,
    revision,
    outcome,
    ...details,
  });

  const admittedSinceHolds = (
    params: SendParams,
    target: ScopeKey & { readonly chatId: string },
  ): boolean => {
    if (!params.admittedSince) return true;
    const admitted = options.admittedUserMessageIds?.(target);
    const wanted = new Set(params.admittedSince.userMessageIds);
    return (
      admitted !== undefined &&
      admitted.size === wanted.size &&
      Array.from(wanted).every((id) => admitted.has(id))
    );
  };

  const refuseUnserved = (params: SendParams): void => {
    if (params.revision !== undefined)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Desktop chats do not serve this revision.',
        details: { unsupported: ['revision'], reason: 'unserved' },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    const cloud = (
      ['attachments', 'model', 'modelConfig', 'fileReferences'] as const
    ).filter((field) => params[field] !== undefined);
    if (cloud.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: cloud },
      );
    const hookLaunch =
      params.origin !== undefined &&
      params.initiationSource === 'hook' &&
      params.hostAttachments?.attachmentPaths === undefined &&
      params.hostAttachments?.attachmentPromptContexts === undefined;
    const personal = (
      ['hostAttachments', 'pendingSystemInstructionIds'] as const
    ).filter(
      (field) =>
        params[field] !== undefined &&
        !(hookLaunch && field === 'hostAttachments'),
    );
    if (
      personal.length > 0 &&
      (params.origin ||
        params.agentSend ||
        params.hostSend?.agentSent ||
        params.hostSend?.managedDelegationDeliveryId !== undefined)
    )
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: personal },
      );
    if (params.origin) return;
    const mainOnly = [
      ...(options.planApprovals && options.turnAttempts
        ? []
        : namedPlanFields(params)),
      ...(params.steerTurnId !== undefined ? ['steerTurnId'] : []),
    ];
    if (
      mainOnly.length === 1 &&
      mainOnly[0] === 'steerTurnId' &&
      params.sendWhileRunning === 'steer' &&
      options.turnAttempts
    )
      mainOnly.pop();
    if (mainOnly.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: mainOnly },
      );
    const agentUnserved = (['turnOverride', 'setup'] as const)
      .filter(
        (field) =>
          provenAgentSendOf(params)?.[field] !== undefined &&
          !(field === 'setup' && params.mayQueueAgentSend),
      )
      .map((field) => `agentSend.${field}`);
    if (agentUnserved.length > 0)
      throw unavailable(
        'unserved',
        'These send fields are not available on this core.',
        { unsupported: agentUnserved },
      );
  };

  const commandKey = ({
    scope,
    commandId,
  }: Pick<CoreChatSendSupersedeParams, 'scope' | 'commandId'>): string =>
    JSON.stringify([scope.workspaceId, scope.worktreeId, commandId]);

  const once = async (
    params: SendParams,
    fingerprint: string,
    start: () => Promise<SendResult>,
  ): Promise<SendResult> => {
    const key = commandKey(params);
    if (superseded.has(key))
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This send was given up. Send the message as a new one.',
        retry: { kind: 'never' },
      });
    let binding = bindings.get(key);
    if (binding && binding.fingerprint !== fingerprint) {
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    }
    const replay = (outcome: SendResult): SendResult =>
      outcome.outcome === 'applied'
        ? { ...outcome, outcome: 'already_applied' }
        : outcome;
    if (binding?.settled) return replay(binding.settled);
    const bridge = pairedOpeningBridge(params);
    const bridgeKey =
      bridge && stableStringify([bridge, params.pairedFullWindow === true]);
    if (binding?.inFlight && binding.bridge !== bridgeKey) {
      await binding.inFlight.catch(() => undefined);
      return once(params, fingerprint, start);
    }
    if (binding?.inFlight) return replay(await binding.inFlight);
    if (binding && binding.bridge !== bridgeKey) binding = undefined;
    bindings.delete(key);
    binding ??= {
      fingerprint,
      holders: 0,
      ...(bridgeKey && { bridge: bridgeKey }),
    };
    binding.holders += 1;
    bindings.set(key, binding);
    for (const oldest of bindings.keys()) {
      if (bindings.size <= MAX_BOUND_COMMAND_KEYS) break;
      bindings.delete(oldest);
    }
    const held = binding;
    const release = (): void => {
      held.holders -= 1;
      if (held.holders === 0 && bindings.get(key) === held) {
        bindings.delete(key);
      }
    };
    const attempt = start();
    held.inFlight = attempt;
    try {
      const outcome = await attempt;
      if (
        outcome.outcome === 'conflict' ||
        (outcome.outcome === 'rejected' &&
          outcome.reason === REASON_NOT_SAVED) ||
        pairedOpeningBridge(params) !== undefined
      )
        release();
      else held.settled = outcome;
      return outcome;
    } catch (error) {
      release();
      throw error;
    } finally {
      if (held.inFlight === attempt) delete held.inFlight;
    }
  };

  const onlyModeOfResume = async (
    params: SendParams,
  ): Promise<HeldApprovalMode | undefined> => {
    const { hostSend, chatId } = params;
    const asked = params.launchIntent?.approval.mode;
    if (
      !(hostSend?.autoResume || hostSend?.resumesInterruptedTurn) ||
      asked === WORKER_AGENT_APPROVAL_MODES[0]
    )
      return undefined;
    const scope = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    if (retiredChatScopeReason(scope.projectId, scope.worktreeId) !== null)
      return undefined;
    try {
      await confine(scope);
      const repository = requireRepository();
      const named = hostSend.autoResume?.resumesUserMessageId;
      const { tabsFile } = await repository.getState(scope, {
        chatIds: [chatId],
        ...(named !== undefined && { messageAnchor: { messageId: named } }),
      });
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab) return undefined;
      const view = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      );
      const resumed = named ?? latestUserMessageId(tab.messages);
      if (
        resumed !== undefined &&
        mainAsksPastAsk(params) &&
        resumesVoiceHandoff(tab.messages, resumed, chatId, view)
      )
        return WORKER_AGENT_APPROVAL_MODES[0];
      const behind = await readMessagesBehind(
        repository,
        scope,
        tab,
        resumedMessageIds(tab, params),
      );
      const held = resumeHeldMode(withMessages(tab, behind), params, view);
      return held !== undefined && isWiderThan(asked, held) ? held : undefined;
    } catch {
      return undefined;
    }
  };

  const withoutSteeredLaunch = async (
    params: SendParams,
    sent: SendResult,
  ): Promise<SendResult> => {
    const scope = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    if (
      provenAgentSendOf(params) ||
      sent.outcome !== 'already_applied' ||
      retiredChatScopeReason(scope.projectId, scope.worktreeId) !== null
    )
      return sent;
    await confine(scope);
    const { tabsFile, archivesFile } = await requireRepository()
      .getState(scope, { chatIds: [] })
      .catch((error: unknown) => {
        throw translateMessagingStorageError(error) ?? error;
      });
    const row = steerRow(
      [...tabsFile.tabs, ...archivesFile.archived.map(({ tab }) => tab)].find(
        ({ id }) => id === params.chatId,
      )?.inputDelivery,
      params.messageId,
    );
    if (!row) return sent;
    const { launchReceipt: _spent, ...steered } = sent;
    void _spent;
    if (row.state === 'cancelled') return steered;
    if (row.state !== 'pending' && row.state !== 'picked-up')
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'A steer has not confirmed this message yet.',
        retry: { kind: 'never' },
      });
    return { ...steered, reason: CHAT_SEND_STEERED_REASON };
  };

  const replayDurable = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams,
    fingerprint: string,
  ): Promise<SendResult | undefined> => {
    const stored = await repository.getReceipt(scope, params.commandId);
    if (!stored) return undefined;
    if (!isSendReceiptFor(stored, params, fingerprint))
      return receipt(params, await repository.getRevision(scope), 'conflict', {
        reason: REASON_KEY_REUSED,
      });
    if (stored.retryAttempt !== undefined) return undefined;
    const reason =
      stored.reason !== undefined && PORTABLE_REASONS.has(stored.reason)
        ? stored.reason
        : stored.outcome === 'conflict'
          ? REASON_CHAT_CHANGED
          : stored.outcome === 'rejected'
            ? REASON_NOT_SAVED
            : undefined;
    const applied = stored.outcome === 'applied';
    let launchReceipt: DaemonChatTurnLaunchReceipt | undefined;
    let queued = false;
    const provenSend = provenAgentSendOf(params);
    if (provenSend) {
      const launch = CoreChatTurnLaunchReceiptSchema.safeParse(
        stored.launchReceipt,
      );
      const acceptance = CoreChatAgentSendAcceptanceSchema.safeParse(
        stored.agentSendAcceptance,
      );
      if (
        !applied ||
        !launch.success ||
        !acceptance.success ||
        acceptance.data.acceptedInputId !== params.messageId ||
        (acceptance.data.disposition === 'queued') !==
          (acceptance.data.queuedMessageId !== undefined) ||
        stored.reason !== undefined ||
        !isChatTurnAgentSend(stored.agentSend, params.messageId) ||
        stableStringify(stored.agentSend) !==
          stableStringify(pendingSenderFacts(provenSend))
      )
        return receipt(params, stored.revision, 'conflict', {
          reason: REASON_KEY_REUSED,
        });
      launchReceipt = launch.data;
      queued = acceptance.data.disposition === 'queued';
    } else if (applied && reason === undefined && options.turnAttempts) {
      launchReceipt = await readChatTurnLaunchReceipt(
        repository,
        scope,
        params.chatId,
        params.messageId,
      );
    }
    return receipt(
      params,
      stored.revision,
      applied ? 'already_applied' : stored.outcome,
      {
        ...(launchReceipt && { launchReceipt }),
        ...(queued && { queued }),
        ...(provenSend &&
          stored.agentSendAcceptance && {
            agentSendAcceptance: stored.agentSendAcceptance,
          }),
        ...(stored.entityId !== undefined && { entityId: stored.entityId }),
        ...(stored.messageId !== undefined && { messageId: stored.messageId }),
        ...(reason !== undefined && { reason }),
        ...(applied && reason !== undefined && { turnDispatch: 'failed' }),
      },
    );
  };

  const commitTerminalInitialPrompt = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams & {
      origin: NonNullable<SendParams['origin']>;
    },
    fingerprint: string,
  ): Promise<SendResult> => {
    const turnTimerMessageId = params.origin.turnTimerMessageId;
    const snapshot = await repository.getState(scope, {
      chatIds: [params.chatId],
    });
    const snapshotTab = snapshot.tabsFile.tabs.find(
      (tab) => tab.id === params.chatId,
    );
    const trusted = snapshotTab
      ? retainedTerminalRequest(snapshotTab, params.messageId)
      : undefined;
    if (trusted && carriesAgentSenderMetadata(trusted))
      throw unavailable(
        'agent_sender_unverifiable',
        'An agent-sent terminal prompt is checked against its sender only by the desktop app.',
      );
    const files = hostAttachmentsOf(params.hostAttachments);
    if (files) await assertHostAttachmentPaths(options.fileRoots, scope, files);
    const timestamp = now();
    const title = initialChatTitle(params.text);
    let precommit: 'not_found' | 'already_applied' | 'rejected' | undefined;
    const commit = await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!tab || tab.kind === 'file') {
          precommit = 'not_found';
          return [];
        }
        if (tab.readOnly) {
          precommit = 'rejected';
          return [];
        }
        if (tab.messages.some(({ id }) => id === params.messageId)) {
          precommit = 'already_applied';
          return [];
        }
        if (
          transaction.hasRemovedMessage(params.messageId) ||
          (turnTimerMessageId !== undefined &&
            transaction.hasRemovedMessage(turnTimerMessageId))
        ) {
          precommit = 'not_found';
          return [];
        }
        const mutations: ChatMutation[] = [];
        if (
          tab.messages.length === 0 &&
          hasPlaceholderChatTitle(tab.title) &&
          tab.title !== title
        ) {
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: {
              title,
              automaticTitleState:
                tab.automaticTitleState === 'closed' ? 'closed' : 'pending',
            },
          });
        }
        mutations.push({
          type: 'message.upserted',
          chatId: tab.id,
          message: buildUserMessage(
            trusted ?? {
              userMessageId: params.messageId,
              text: params.text,
              ...files,
              ...(params.initiationSource && {
                initiationSource: params.initiationSource,
              }),
            },
            timestamp,
          ),
        });
        if (turnTimerMessageId !== undefined)
          mutations.push({
            type: 'message.upserted',
            chatId: tab.id,
            message: {
              id: turnTimerMessageId,
              role: 'system',
              timestamp,
              blocks: [
                { type: 'turn_timer', startedAt: timestamp, completedAt: null },
              ],
            },
          });
        return mutations;
      },
      {
        source: 'terminal',
        mutationId: params.commandId,
        commandResult: {
          commandId: params.commandId,
          outcome: 'applied',
          entityId: params.chatId,
          messageId: params.messageId,
          sendRequestFingerprint: fingerprint,
        },
        chatIds: [params.chatId],
      },
    );
    const ids = { entityId: params.chatId, messageId: params.messageId };
    if (precommit === 'rejected')
      return receipt(params, commit.revision, 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    if (precommit) return receipt(params, commit.revision, precommit, ids);
    if (!commit.applied) {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
    }
    return receipt(
      params,
      commit.revision,
      commit.applied ? 'applied' : 'already_applied',
      ids,
    );
  };

  const saveStopped = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams,
    fingerprint: string,
  ): Promise<SendResult> => {
    const ids = { entityId: params.chatId, messageId: params.messageId };
    const { chatId, messageId } = params;
    const messageAnchor = { messageId };
    const holds = (
      state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    ): boolean => {
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      return (
        tab?.messages.some(({ id }) => id === messageId) === true ||
        steerRow(tab?.inputDelivery, messageId) !== undefined ||
        (state.runtimeByChatId[chatId]?.queuedMessages ?? []).some(
          ({ request }) => request.userMessageId === messageId,
        )
      );
    };
    const files = hostAttachmentsOf(params.hostAttachments);
    if (
      !holds(
        await repository.getState(scope, { chatIds: [chatId], messageAnchor }),
      )
    ) {
      await assertSendLiveShareQuote(options.liveShareQuotes, {
        scope,
        chatId,
        text: params.text,
      });
      if (files)
        await assertHostAttachmentPaths(options.fileRoots, scope, files);
    }
    const timestamp = now();
    const title = initialChatTitle(params.text);
    let precommit:
      | 'not_found'
      | 'already_applied'
      | 'rejected'
      | 'conflict'
      | undefined;
    const commit = await repository.transactWith(
      scope,
      async (current, _revision, transaction) => {
        await options.botGate?.assertAdmits(scope.projectId, BOT_REFUSED_CODE);
        const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
        if (!tab || tab.kind === 'file') precommit = 'not_found';
        else if (tab.readOnly) precommit = 'rejected';
        else if (holds(current)) precommit = 'already_applied';
        else if (transaction.hasRemovedMessage(messageId))
          precommit = 'not_found';
        else if (
          transaction.turnLaunchAttempts?.forMessage(chatId, messageId)
            ?.stagedTextDigest
        )
          precommit = 'conflict';
        if (!tab || precommit) return [];
        return [
          ...(tab.messages.length === 0 &&
          hasPlaceholderChatTitle(tab.title) &&
          tab.title !== title
            ? [
                {
                  type: 'tab.metadata_patched' as const,
                  tabId: tab.id,
                  patch: {
                    title,
                    automaticTitleState:
                      tab.automaticTitleState === 'closed'
                        ? ('closed' as const)
                        : ('pending' as const),
                  },
                },
              ]
            : []),
          {
            type: 'message.upserted' as const,
            chatId,
            message: buildUserMessage(
              {
                userMessageId: messageId,
                text: params.text,
                ...files,
                writtenByPerson: sentAsWrittenByPerson(tab.messages, {
                  userMessageId: messageId,
                  text: params.text,
                  writtenByPerson: params.writtenByPerson,
                })
                  ? true
                  : undefined,
              },
              timestamp,
            ),
          },
          ...createDaemonChatTurnEnd(now)(
            current,
            chatId,
            messageId,
            'cancelled',
          ),
        ];
      },
      {
        source: 'renderer-command',
        mutationId: params.commandId,
        commandResult: {
          commandId: params.commandId,
          outcome: 'applied',
          ...ids,
          sendRequestFingerprint: fingerprint,
        },
        chatIds: [chatId],
        messageAnchor,
      },
    );
    if (precommit === 'conflict')
      return receipt(params, commit.revision, 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (precommit)
      return receipt(params, commit.revision, precommit, {
        ...ids,
        ...(precommit === 'rejected' && { reason: REASON_READ_ONLY }),
      });
    if (!commit.applied) {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
    }
    return receipt(
      params,
      commit.revision,
      commit.applied ? 'applied' : 'already_applied',
      ids,
    );
  };

  const sendStandard = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    queueScope: ScopeKey,
    params: SendParams,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    retry?: DaemonChatRetryProof,
    answer?: AsyncQuestionAnswer,
    recheckBilling = false,
    skipsLimitHold = false,
    onReserved: (giveUp: () => void) => void = () => undefined,
  ): Promise<SendResult> => {
    const ids = { entityId: params.chatId, messageId: params.messageId };
    const state = await repository.getState(scope, {
      chatIds: [params.chatId],
      messageAnchor: { messageId: params.messageId },
    });
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === params.chatId,
    );
    if (!tab || tab.kind === 'file')
      return receipt(
        params,
        await repository.getRevision(scope),
        'not_found',
        ids,
      );
    if (tab.readOnly)
      return receipt(params, await repository.getRevision(scope), 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    const runtime = state.runtimeByChatId[params.chatId];
    const hasQueuedMessage = (runtime?.queuedMessages ?? []).some(
      ({ request }) => request.userMessageId === params.messageId,
    );
    if (
      tab.messages.some(({ id }) => id === params.messageId) ||
      steerRow(tab.inputDelivery, params.messageId) ||
      knownWatcherNotice(params, tab.inputDelivery) ||
      hasQueuedMessage
    )
      return receipt(
        params,
        await repository.getRevision(scope),
        provenAgentSendOf(params) ? 'conflict' : 'already_applied',
        ids,
      );
    await assertSendLiveShareQuote(options.liveShareQuotes, {
      scope,
      chatId: params.chatId,
      text: params.text,
    });
    const files = hostAttachmentsOf(params.hostAttachments);
    if (files && !isWorkflowAssistantProject(scope.projectId))
      await assertHostAttachmentPaths(options.fileRoots, scope, files);
    await assertAutomationRunMaySend(options.dataRoot, params);
    await assertAgentScheduleSaved(options.savedSchedule, params);
    const device = files && params.pairedSender;
    const publishBridge =
      params.remoteBridge ??
      (device && {
        bridgeId: device.bridgeId,
        controllerDeviceId: device.controllerDeviceId,
        ownerInstance: device.ownerInstance,
      });
    const queuedFrom = params.remoteBridge ?? params.pairedSender;
    const pinned = pinnedConnectionOf(params.hostSend ?? {});
    if (
      params.hostSend?.feature === 'usage-resume' &&
      resumesAfterSignIn(params.hostSend.autoResume?.reason) &&
      params.mainHosted === undefined &&
      params.mainClaims === undefined &&
      !runsOnlyHere(pinned) &&
      !runsLocalModel(params.launchIntent?.model.selectedModelId)
    )
      throw resumeAccountUnnamed();
    const attempts = options.turnAttempts;
    if (
      params.mainHosted !== true &&
      lacksOllamaAgent(tab) &&
      (await attempts?.saveOllamaAgent?.(
        { scope, chatId: params.chatId },
        params.launchIntent,
      ))
    )
      return sendStandard(
        repository,
        scope,
        queueScope,
        params,
        fingerprint,
        context,
        retry,
        answer,
        recheckBilling,
        skipsLimitHold,
        onReserved,
      );
    const provenSend = provenAgentSendOf(params);
    const agentSent = provenSend
      ? readAgentSent(provenSend, params.messageId)
      : undefined;
    const senderOnly = senderOnlyOf(params);
    const agentSender = agentSent ?? senderOnly;
    if (agentSender && !attempts)
      throw unavailable(
        'execution_uncomposed',
        'An agent send needs turn launches, which are not composed on this daemon.',
      );
    const attemptKey = {
      scope,
      chatId: params.chatId,
      messageId: params.messageId,
      eventNamespace: 'initial',
      admissionGeneration: 1,
    };
    const scoped =
      context && canopyScopedCall(context, SCOPED_CALLER_FAMILIES.send);
    const queuesAgentSend =
      params.mayQueueAgentSend === true &&
      provenSend !== undefined &&
      holdsAgentRows(scope) &&
      !answer &&
      !retry &&
      !scoped &&
      !params.stagePrompt &&
      !params.remoteBridge &&
      !params.pairedSender &&
      params.mainHosted !== true;
    if (
      agentSender &&
      attempts &&
      (!(await attempts.foregroundKnown(attemptKey)) ||
        (!queuesAgentSend && !attempts.foregroundFree(attemptKey)))
    )
      throw answer
        ? asyncAnswerRefusal('chat_busy', REASON_ANSWER_BUSY)
        : agentSendQueueUnserved();
    if (scoped && !attempts)
      throw unavailable(
        'execution_uncomposed',
        'This send needs turn launches, which are not composed on this daemon.',
      );
    if (
      scoped &&
      attempts &&
      (!(await attempts.foregroundKnown(attemptKey)) ||
        !attempts.foregroundFree(attemptKey))
    )
      throw scopedSendBusy();
    const delegateRequest =
      params.hostSend?.agentSent !== undefined ||
      params.hostSend?.managedDelegationDeliveryId !== undefined;
    if (
      delegateRequest &&
      attempts &&
      (!(await attempts.foregroundKnown(attemptKey)) ||
        !attempts.foregroundFree(attemptKey))
    )
      throw delegateRequestQueueUnserved();
    const {
      planReviewApproval: approval,
      trackedPlanImplementation: implementation,
    } = params;
    const reviewed = approval ?? implementation;
    const plan: ReviewedPlan | undefined = reviewed && {
      ...scope,
      chatId: params.chatId,
      planId: reviewed.planId,
      revisionNumber: reviewed.revisionNumber,
    };
    const startsAtOnce =
      Boolean(scoped) ||
      plan !== undefined ||
      answer !== undefined ||
      retry !== undefined ||
      delegateRequest ||
      params.stagePrompt === true ||
      params.remoteBridge !== undefined ||
      (agentSender !== undefined && !queuesAgentSend);
    const checkout = attempts
      ? await chatCheckoutState(
          options.fileRoots,
          scope,
          params.launchIntent?.cwdRootId,
        )
      : 'ready';
    if (checkout === 'failed' || (checkout === 'pending' && startsAtOnce))
      throw refusedBeforeSave(checkoutUnfinished(checkout));
    const planRefused = async (reason: string): Promise<SendResult> =>
      receipt(params, await repository.getRevision(scope), 'rejected', {
        ...ids,
        reason,
      });
    const busyReasonIn = (
      now: Parameters<typeof implementationRunning>[0],
    ): string =>
      approval
        ? REASON_PLAN_REVIEW_CHANGED
        : params.remoteBridge &&
            implementation &&
            implementationRunning(now, implementation)
          ? REASON_PLAN_ALREADY_STARTED
          : REASON_PLAN_TARGET_BUSY;
    let busyReason = busyReasonIn(state);
    if (plan) {
      if (
        params.remoteBridge &&
        !(await attempts?.mainHosted?.remotePaired(params.remoteBridge))
      )
        throw deviceUnconfirmed();
      const free =
        attempts !== undefined &&
        (await whileChatFree(attempts, attemptKey, async () => {
          const found =
            (await attempts.foregroundKnown(attemptKey)) &&
            attempts.foregroundFree(attemptKey);
          return { outcome: found, held: !found };
        }));
      if (
        !free ||
        (approval && !approvalMatches(tab, runtime, approval)) ||
        (implementation && implementationBlocked(state, tab, implementation))
      )
        return planRefused(busyReason);
      if (
        approval &&
        !(await options.planApprovals?.approve(
          plan,
          new Date(now()).toISOString(),
        ))
      )
        return planRefused(REASON_SAVED_PLAN_CHANGED);
    }
    const deviceStart = attempts && deviceStartOf(params);
    const startsForDevice =
      !!deviceStart ||
      (!plan &&
        pairedOpeningBridge(params) !== undefined &&
        attempts?.startsForDevice?.(scope, params.launchIntent) === true);
    if (
      startsForDevice &&
      (!(await attempts?.foregroundKnown(attemptKey)) ||
        !attempts?.foregroundFree(attemptKey))
    )
      throw deviceBusy(!!deviceStart);
    const startsOrIsRefused =
      !retry &&
      !delegateRequest &&
      !params.stagePrompt &&
      params.mainHosted === undefined &&
      (Boolean(scoped) ||
        startsForDevice ||
        (agentSender !== undefined && !queuesAgentSend) ||
        (answer !== undefined && isBotProjectId(scope.projectId)));
    const outsideAgent =
      senderOnly &&
      !answer &&
      !params.stagePrompt &&
      params.mainHosted === undefined &&
      isBotProjectId(scope.projectId)
        ? agentPairingOf({ agentSent: senderOnly })
        : undefined;
    if (startsOrIsRefused && options.turnPlaces) {
      const senderChatId: unknown = Reflect.get(
        Object(provenSend?.provenance.sender),
        'chatId',
      );
      const place = await options.turnPlaces.reserve(
        {
          scope,
          chatId: params.chatId,
          messageId: params.messageId,
          ...(typeof senderChatId === 'string' && { senderChatId }),
        },
        {
          triesAgain: provenSend?.automationDispatch !== undefined,
          startsAnyway: outsideAgent !== undefined && !startsForDevice,
        },
      );
      if (!place)
        throw answer
          ? asyncAnswerRefusal('chat_busy', REASON_CHAT_LIMIT)
          : scoped
            ? chatLimitRefusal('scoped_send_chat_busy')
            : startsForDevice
              ? chatLimitRefusal('chat_busy')
              : chatLimitRefusal('agent_send_queue_unserved');
      onReserved(place);
    }
    const projectAgent =
      senderOnly &&
      !params.stagePrompt &&
      params.mainHosted === undefined &&
      !isBotProjectId(scope.projectId)
        ? senderOnly
        : undefined;
    const pairedBotSender = startsForDevice
      ? params.remoteBridge
      : outsideAgent;
    const mayQueueBehindStart =
      attempts !== undefined &&
      (!agentSender || queuesAgentSend) &&
      !delegateRequest &&
      !retry &&
      !params.stagePrompt &&
      !params.remoteBridge &&
      (await attempts.foregroundKnown(attemptKey));
    if (queuesAgentSend && !delegateRequest && !mayQueueBehindStart)
      throw agentSendQueueUnserved();
    if (checkout === 'pending' && !mayQueueBehindStart)
      throw refusedBeforeSave(checkoutUnfinished(checkout));
    const waitsForCheckout =
      !startsAtOnce && mayQueueBehindStart && awaitsCheckout(checkout);
    let behindStart = false;
    if (retry && !(await attempts?.foregroundKnown(attemptKey)))
      return receipt(params, await repository.getRevision(scope), 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (!attempts && runtime && UNFINISHED_RUNTIME_STATUSES.has(runtime.status))
      throw unavailable(
        'execution_uncomposed',
        'Sending while a turn runs requires live turn execution, which is not composed on this daemon.',
      );
    const automationOwner = botAutomationOwner(params);
    const ownerNow = retry
      ? undefined
      : (automationOwner ??
        (attempts?.ownerAtSend
          ? await attempts.ownerAtSend(scope.projectId, attemptKey)
          : await attempts?.ownerForStandIn?.(scope.projectId)));
    assertScheduledSender(context, ownerNow);
    await assertScheduledSendStands(context);
    const queueTarget = { ...queueScope, chatId: params.chatId };
    const signInPauseOf = (chat: ChatRuntime | undefined): string | undefined =>
      options.authenticationPauseOf?.(
        queueTarget,
        chat?.queuedMessages?.find(
          (row) => row.authenticationAttemptId !== undefined,
        )?.authenticationAttemptId,
      );
    const resumesSignIn =
      params.hostSend?.feature === 'usage-resume' &&
      params.hostSend.autoResume?.reason === 'provider_sign_in';
    const sentAutomatically = params.hostSend !== undefined && !answer;
    const senderFacts = {
      automationDispatch: automationDispatchOf(params),
      ...automationRunRowFacts(params),
      ...hostSendPromptFacts(params.hostSend),
      ...sendBotModeOrigins(params),
      ...(params.agentSend && { agentSent: params.agentSend }),
      ...(params.initiationSource && {
        initiationSource: params.initiationSource,
      }),
      ...(answer && { asyncQuestionId: answer.questionId }),
    };
    const mayRecordPerson =
      context?.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT) === true ||
      params.remoteBridge !== undefined ||
      params.pairedSender !== undefined;
    const personsMarkIn = (
      chat: PersistedTab,
    ): { readonly writtenByPerson?: true } => {
      const { messages } = chat;
      const written = retry
        ? messages.find(({ id }) => id === retry.messageId)?.writtenByPerson
        : !scoped &&
          !(context && voiceSendGuard(context)) &&
          !agentSender &&
          !provenSend &&
          !params.planReviewApproval &&
          !params.trackedPlanImplementation &&
          (answer !== undefined ||
            (mayRecordPerson &&
              sentAsWrittenByPerson(
                messages,
                {
                  ...hostSendPromptFacts(params.hostSend),
                  ...(params.initiationSource && {
                    initiationSource: params.initiationSource,
                  }),
                  userMessageId: params.messageId,
                  text: params.text,
                  writtenByPerson: params.writtenByPerson,
                  ...((params.remoteBridge || params.pairedSender) && {
                    remoteInput: true as const,
                  }),
                },
                (id) => attempts?.delegateSent?.(queueTarget, id) === true,
              )));
      return written ? { writtenByPerson: true } : {};
    };
    const sessionReuseOf = (
      chat: PersistedTab,
      automationRun = sendsAutomation(params),
    ): ReturnType<typeof daemonSessionReuseFor> => {
      if (
        retry ||
        (params.mainHosted === true &&
          !(
            answer &&
            !params.pairedSender &&
            attempts?.mainHosted?.offersServed
          ))
      )
        return undefined;
      const row = {
        request: senderFacts,
        starter: requestStarter(senderFacts),
        automationRun,
        ...(provenSend && { agentSend: provenSend }),
      };
      const { autoResume, resumesInterruptedTurn } = params.hostSend ?? {};
      const resumed = autoResume?.resumesUserMessageId;
      const senderKnown =
        (!autoResume && !resumesInterruptedTurn) ||
        chat.messages.some(({ id }) => id === resumed);
      return daemonSessionReuseFor(
        options.keptSessions?.() ?? daemonClaudeKeptSessions(),
        { ...scope, chatId: params.chatId },
        {
          intent: params.launchIntent,
          tab: withAutomationContext(chat, params),
          request: senderFacts,
          account: daemonClaudeAccountNow(),
          serviceLogin: attempts?.standInLogin?.(ownerNow),
          automatic: sentAutomatically,
          startedByOther: Boolean(scoped),
          automationRun,
          ...(senderKnown && {
            getsSecrets: coworkRowGetsSecrets(chat, row),
            heldToItsBots: isRequestHeldToItsBots(
              scope.projectId,
              chat,
              {
                ...senderFacts,
                ...(agentSender && { agentSent: agentSender }),
              },
              (id) => attempts?.delegateSent?.(queueTarget, id) === true,
            ),
            getsServerValues: rowGetsServerValues(chat, row),
          }),
          savedAgent: (model) => attempts?.savedAgent?.(model),
        },
      );
    };
    const codexChat = { ...scope, chatId: params.chatId };
    const mainClaims = params.mainClaims === true;
    const resumesTurn =
      params.hostSend?.feature === 'usage-resume' &&
      params.hostSend.resumesInterruptedTurn === true &&
      !runsOnlyHere(pinned) &&
      !isBotProjectId(scope.projectId) &&
      !isWorkflowAssistantProject(scope.projectId);
    const alwaysQueues =
      attempts !== undefined &&
      !retry &&
      !mainClaims &&
      !isBotProjectId(scope.projectId) &&
      !isWorkflowAssistantProject(scope.projectId) &&
      params.hostSend?.feature === 'watcher-delivery';
    let resolved: NonNullable<SendParams['launchIntent']>['defaultRoute'];
    const hostSendInCowork =
      params.hostSend &&
      !agentSender &&
      !scoped &&
      isCoworkRoot(scope.projectId, params.launchIntent?.cwdRootId)
        ? {
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
            chatId: params.chatId,
            userMessageId: params.messageId,
            text: params.text,
            ...sendBotModeOrigins(params),
            ...hostSendPromptFacts(params.hostSend),
            ...hostSendQueueFacts(params.hostSend),
          }
        : undefined;
    const watcherRow =
      alwaysQueues && !hostSendInCowork
        ? {
            ...sendBotModeOrigins(params),
            ...hostSendPromptFacts(params.hostSend),
            ...hostSendQueueFacts(params.hostSend),
          }
        : undefined;
    const sentRow =
      hostSendInCowork ?? (agentSender || scoped ? undefined : watcherRow);
    const source = {
      ...params,
      request: {
        ...files,
        ...watcherRow,
        ...hostSendInCowork,
        ...personsMarkIn(tab),
      },
      voiceHandoff:
        context !== undefined && voiceSendGuard(context) !== undefined,
      starter: sentRow
        ? queuedMessageStarter(
            tab,
            params.messageId,
            sentRow,
            (id) => attempts?.delegateSent?.(queueTarget, id) === true,
          )
        : agentSender || scoped || params.hostSend || params.initiationSource
          ? ('unknown' as const)
          : ('ordinary' as const),
    };
    const spokenDefault =
      source.voiceHandoff &&
      params.launchIntent &&
      !isBotProjectId(scope.projectId) &&
      !(params.launchIntent.model.selectedModelId ?? tab.model)
        ? await chooseLaunchModel({
            workspaceId: scope.projectId,
            tab,
            intent: params.launchIntent,
            retry: false,
            routeTrusted: false,
            modelDefault: attempts?.modelDefault,
          })
        : undefined;
    const checkedIntent =
      params.launchIntent && spokenDefault?.ok
        ? {
            ...params.launchIntent,
            model: {
              ...params.launchIntent.model,
              selectedModelId: spokenDefault.model,
            },
            ...(spokenDefault.route && { defaultRoute: spokenDefault.route }),
          }
        : params.launchIntent;
    const sentAs = {
      ...source,
      toolsOnUse:
        attempts?.mainHosted?.offersServed && params.mainHosted !== true
          ? await attempts.toolsOnUse?.(
              attemptKey,
              tab,
              checkedIntent,
              undefined,
              source,
            )
          : undefined,
    };
    const spokenUnprepared =
      source.voiceHandoff &&
      turnPreparationRefusal(sentAs.toolsOnUse) !== undefined;
    const checkedSource = (latest: PersistedTab): typeof sentAs => {
      if (!source.voiceHandoff) return sentAs;
      const settings = (row: PersistedTab): unknown[] => [
        row.providerType,
        row.executionHarness,
        row.model,
        row.aiCreditsRouting,
        row.subscriptionBillingOverride,
        row.executionContext,
        row.deferredToolsAllowed,
        row.pluginSelections,
        row.disabledGlobalPluginSelections,
      ];
      return isDeepStrictEqual(settings(tab), settings(latest))
        ? sentAs
        : { ...sentAs, toolsOnUse: 'billing' as const };
    };
    const queuedHost = (
      chat: PersistedTab,
      view: ChatTurnLaunchAttemptsView | undefined,
    ): 'main' | 'worker' | 'offer' => {
      const offers = attempts?.mainHosted?.offersServed;
      if (
        params.mainHosted === true ||
        (offers !== false &&
          !isWorkflowAssistantProject(scope.projectId) &&
          queuesBehindMain(view, params.chatId))
      )
        return 'main';
      if (!offers) return 'worker';
      const intent = checkedIntent;
      const reason = queuedMainReason(
        scope,
        chat,
        intent &&
          resolved &&
          chat.providerType === tab.providerType &&
          !chat.model
          ? { ...intent, defaultRoute: resolved }
          : intent,
        view,
        checkedSource(chat),
        answer !== undefined,
      );
      if (reason === 'answer') return 'main';
      return reason ? 'offer' : 'worker';
    };
    const checkBilling =
      attempts?.followUpBilling &&
      !retry &&
      !agentSender &&
      !delegateRequest &&
      !scoped &&
      !plan &&
      !params.stagePrompt &&
      params.mainHosted !== true;
    const skippedForMain =
      checkBilling &&
      attempts?.mainHosted?.offersServed &&
      ((mainClaims &&
        ((!resumesSignIn && signInPauseOf(runtime) !== undefined) ||
          sessionReuseOf(tab)?.kind === 'hold')) ||
        queuedHost(
          tab,
          new ChatTurnLaunchAttemptsView(
            await repository.getTurnLaunchAttempts(scope),
            0,
          ),
        ) !== 'worker');
    const billingOf =
      checkBilling && !skippedForMain
        ? await attempts.followUpBilling({
            chat: { scope, chatId: params.chatId },
            tab,
            intent: params.launchIntent,
            onDefaultRoute: (route) => {
              resolved = route;
            },
            waits:
              recheckBilling ||
              waitsForCheckout ||
              (runtime !== undefined &&
                UNFINISHED_RUNTIME_STATUSES.has(runtime.status)) ||
              !attempts.foregroundFree(attemptKey) ||
              runsAfterQueuedRow(runtime, params.messageId) ||
              (!resumesSignIn && signInPauseOf(runtime) !== undefined) ||
              sessionReuseOf(tab)?.kind === 'hold',
          })
        : undefined;
    const pairedUnchecked: { noteRefusal?: () => void; keptBy?: string } = {};
    const pairedRefusal =
      params.mainHosted === true && params.pairedSender && !answer
        ? await attempts?.pairedRowRefusal?.(
            attemptKey,
            tab,
            params.launchIntent,
            new ChatTurnLaunchAttemptsView(
              await repository.getTurnLaunchAttempts(scope),
              0,
            ),
            {
              request: {
                projectId: scope.projectId,
                worktreeId: scope.worktreeId,
                chatId: params.chatId,
                userMessageId: params.messageId,
                text: params.text,
                remoteInput: true,
                ...personsMarkIn(tab),
                ...sendBotModeOrigins(params),
                ...files,
              },
              pairedSender: params.pairedSender,
              waitsForSignIn: signInPauseOf(runtime) !== undefined,
              onUnchecked: (noteRefusal) => {
                pairedUnchecked.noteRefusal = noteRefusal;
              },
              onKept: (keptBy) => {
                pairedUnchecked.keptBy = keptBy;
              },
            },
          )
        : undefined;
    const workerAnswers =
      answer !== undefined &&
      params.mainHosted !== true &&
      !params.stagePrompt &&
      !isBotProjectId(scope.projectId);
    const defaultUnserved =
      workerAnswers &&
      !isWorkflowAssistantProject(scope.projectId) &&
      (await defaultAgentUnserved(
        scope.projectId,
        tab,
        params.launchIntent,
        attempts?.modelDefault,
      ));
    const queuedPayerOf =
      queuesAgentSend && params.launchIntent
        ? await attempts?.queuedAgentPayer?.({
            key: attemptKey,
            tab,
            intent: params.launchIntent,
          })
        : undefined;
    if (!admittedSinceHolds(params, queueTarget)) throw admittedSinceChanged();
    let queuedRow:
      | NonNullable<NonNullable<ChatRuntime>['queuedMessages']>[number]
      | undefined;
    let workRuns: (() => boolean) | undefined;
    let queuedForMain: boolean | undefined;
    let launchReceipt: DaemonChatTurnLaunchReceipt | undefined;
    if (!attempts && !context)
      throw unavailable(
        'execution_uncomposed',
        'An internal send needs turn launches, which are not composed on this daemon.',
      );
    const reason =
      attempts || !context
        ? undefined
        : await launchPort.launch({
            scope,
            chatId: params.chatId,
            messageId: params.messageId,
            tab,
            context,
          });
    if (reason === null)
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'A turn started without its admitted message.',
        retry: { kind: 'never' },
      });
    const timestamp = now();
    const title = initialChatTitle(params.text);
    const startedAcceptance = agentSent
      ? {
          acceptedInputId: params.messageId,
          disposition: 'started' as const,
          acceptedAt: new Date(timestamp).toISOString(),
        }
      : undefined;
    const commandResult: Omit<StoredReceipt, 'revision'> = {
      commandId: params.commandId,
      outcome: 'applied',
      ...ids,
      ...(reason !== undefined && { reason }),
      ...(startedAcceptance && { agentSendAcceptance: startedAcceptance }),
      sendRequestFingerprint: fingerprint,
    };
    let precommit:
      | 'not_found'
      | 'already_applied'
      | 'rejected'
      | 'question_shared'
      | 'conflict'
      | 'admitted_since'
      | 'agent_queued'
      | 'delegate_queued'
      | 'guarded_queued'
      | 'answer_busy'
      | 'answer_ledger_full'
      | 'answer_unserved'
      | 'chat_busy'
      | 'recheck_billing'
      | 'follow_up_ended'
      | 'plan_changed'
      | 'plan_unapproved'
      | 'scoped_revoked'
      | 'scoped_resume'
      | 'voice_resume'
      | 'held_resume'
      | 'resume_busy'
      | 'model_of_another_agent'
      | 'scoped_busy'
      | 'pinned_for_main'
      | 'paired_unserved'
      | undefined;
    let onlyMode: HeldApprovalMode | undefined;
    let billing: DaemonTurnBillingBlock | undefined;
    let billingWait: DaemonTurnBillingWait = 'reply';
    let planSource: PersistedTab['trackedPlanSource'];
    let planRecord: HeldPlanRecord | undefined;
    let planHeld = false;
    let rowsWait = false;
    let heldForLimit = false;
    let waitsForSignIn = false;
    let planPatches: PlanSendPatches | undefined;
    const transact: ChatStateV2Repository['transactWith'] = async (...args) => {
      if (!plan || !attempts) return repository.transactWith(...args);
      return whileChatFree(attempts, attemptKey, async () => {
        planHeld = false;
        precommit = undefined;
        const guarded = await options.planApprovals?.whileApproved(
          plan,
          (source, outsideChats) => {
            planSource = source;
            planRecord = { source, outsideChats };
            return repository.transactWith(...args);
          },
        );
        if (!guarded?.accepted) throw new SavedPlanChangedError();
        return { outcome: guarded.result, held: planHeld };
      });
    };
    const behind = await readMessagesBehind(
      repository,
      scope,
      tab,
      retry ? [retry.messageId] : resumedMessageIds(tab, params),
    );
    const tabBefore = withMessages(tab, behind);
    const resumedAgents = answer
      ? []
      : await unacceptedAgentsBehind(
          repository,
          scope,
          tab,
          resumedMessageIds(tab, params),
        );
    const codexMessage =
      params.launchIntent &&
      (sentAutomatically || !sentByPerson(senderFacts)) &&
      hasPersonsCodexWork(codexChat)
        ? await directCodexMessage(
            {
              intent: params.launchIntent,
              tab: tabBefore,
              automatic: sentAutomatically,
              request: senderFacts,
              resumed: resumedMessageIds(tab, params, tabBefore.messages),
              launches: new ChatTurnLaunchAttemptsView(
                await repository.getTurnLaunchAttempts(scope),
                0,
              ),
            },
            (launched, intent) =>
              attempts?.codexOpening?.(
                { ...attemptKey, ...pinned },
                launched,
                intent,
              ),
          )
        : undefined;
    const commit = await transact(
      scope,
      async (current, _revision, transaction) => {
        await options.botGate?.assertAdmits(scope.projectId, BOT_REFUSED_CODE);
        await assertScheduledSendStands(context);
        const voice = context ? voiceSendGuard(context) : undefined;
        const identity = voice ? await voice.authorize() : undefined;
        const voiceFields = voice
          ? {
              inputMode: 'voice' as const,
              ...(voice.remote && { remoteInput: true as const }),
            }
          : {};
        if (scoped && !scoped.live) {
          precommit = 'scoped_revoked';
          return [];
        }
        if (!admittedSinceHolds(params, queueTarget)) {
          precommit = 'admitted_since';
          return [];
        }
        if (superseded.has(commandKey(params))) {
          precommit = 'conflict';
          return [];
        }
        const latest = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!latest || latest.kind === 'file') {
          precommit = 'not_found';
          return [];
        }
        if (latest.readOnly) {
          precommit = 'rejected';
          return [];
        }
        const retriedMessage =
          retry && latest.messages.find(({ id }) => id === retry.messageId);
        const personsMark = personsMarkIn(latest);
        const latestRuntime = current.runtimeByChatId[params.chatId];
        rowsWait = latestRuntime?.status === 'queued';
        heldForLimit = false;
        const latestHasQueuedMessage = (
          latestRuntime?.queuedMessages ?? []
        ).some(({ request }) => request.userMessageId === params.messageId);
        if (
          latest.messages.some(({ id }) => id === params.messageId) ||
          steerRow(latest.inputDelivery, params.messageId) ||
          knownWatcherNotice(params, latest.inputDelivery) ||
          latestHasQueuedMessage
        ) {
          precommit = agentSent ? 'conflict' : 'already_applied';
          return [];
        }
        if (transaction.hasRemovedMessage(params.messageId)) {
          precommit = 'not_found';
          return [];
        }
        assertBotChatTakesAutomation(
          automationOwner,
          latest,
          (latestRuntime?.queuedMessages ?? []).length > 0,
        );
        if (params.expectedTurnRunId !== undefined) {
          if (
            !latestRuntime ||
            !UNFINISHED_RUNTIME_STATUSES.has(latestRuntime.status)
          ) {
            precommit = 'follow_up_ended';
            return [];
          }
          if (latestRuntime.turn?.current?.id !== params.expectedTurnRunId) {
            precommit = 'conflict';
            return [];
          }
        }
        if (plan) {
          const changed =
            (approval &&
              (planSource !== 'opencode' ||
                !approvalMatches(latest, latestRuntime, approval))) ||
            (implementation &&
              implementationBlocked(current, latest, implementation));
          planHeld = !changed && !attempts?.foregroundFree(attemptKey);
          if (changed || planHeld) {
            precommit = 'plan_changed';
            busyReason = busyReasonIn(current);
            return [];
          }
        }
        if (
          implementation &&
          params.remoteBridge &&
          !(params.pairedFullWindow === true
            ? fullWindowPlanStartHolds(
                current,
                latest,
                params.messageId,
                implementation,
                planRecord,
              )
            : pairedPlanStartHolds(latest, params.messageId, implementation))
        ) {
          precommit = 'plan_unapproved';
          return [];
        }
        const answerMutations: ChatMutation[] = [];
        if (answer) {
          const settled = settleAsyncQuestion(
            current.tabsFile.pendingQuestions,
            params,
            answer,
            timestamp,
          );
          if (typeof settled === 'string') {
            precommit = settled;
            return [];
          }
          answerMutations.push(...settled);
        }
        const resumed =
          params.hostSend?.autoResume || params.hostSend?.resumesInterruptedTurn
            ? (params.hostSend.autoResume?.resumesUserMessageId ??
              latestUserMessageId(latest.messages))
            : undefined;
        const known = withMessages(latest, behind);
        const resumedIds = resumedMessageIds(latest, params, known.messages);
        const resumedAttempt = (
          id: string,
        ): ChatTurnLaunchAttemptRecord | undefined =>
          transaction.turnLaunchAttempts?.forMessage(params.chatId, id);
        const turnStart = resumed && turnStartOf(known.messages, resumed);
        const turnStartIsLost =
          resumed !== undefined &&
          turnStart !== resumed &&
          (turnStart === undefined ||
            (!known.messages.some(({ id }) => id === turnStart) &&
              !resumedAttempt(turnStart)));
        if (
          turnStartIsLost ||
          resumedIds.some(
            (id) =>
              sentByScopedCaller(known.messages, id) ||
              resumedAttempt(id)?.scoped,
          )
        ) {
          precommit = 'scoped_resume';
          return [];
        }
        const automationTurn =
          sendsAutomation(params) ||
          resumedIds.some((id) =>
            isAutomationsMessage(known, id, resumedAttempt(id)),
          );
        const packageOverlay = resumedIds
          .map((id) => resumedAttempt(id)?.automationGrants?.packageOverlay)
          .find((overlay) => overlay !== undefined);
        const resumedPackage = automationTurn &&
          packageOverlay !== undefined && {
            automationGrants: { packageOverlay },
          };
        const resumedOwner =
          automationTurn && isBotProjectId(scope.projectId)
            ? resumedIds
                .map((id) => resumedAttempt(id)?.sentOwner)
                .find((owner) => owner !== undefined)
            : undefined;
        const newOwner = resumedOwner ?? ownerNow;
        const resumesVoice =
          resumed !== undefined &&
          resumesVoiceHandoff(
            known.messages,
            resumed,
            params.chatId,
            transaction.turnLaunchAttempts,
          );
        if (resumesVoice && mainAsksPastAsk(params)) {
          precommit = 'voice_resume';
          return [];
        }
        const held = resumeHeldMode(
          known,
          params,
          transaction.turnLaunchAttempts,
        );
        if (
          held !== undefined &&
          isWiderThan(params.launchIntent?.approval.mode, held)
        ) {
          onlyMode = held;
          precommit = 'held_resume';
          return [];
        }
        const continuesAutomated = (held !== undefined ||
          (retry !== undefined &&
            heldApprovalMode(
              known,
              retry.messageId,
              transaction.turnLaunchAttempts,
            ) !== undefined)) && { continuesAutomated: true as const };
        const heldRules = isScheduledSend(context)
          ? []
          : strictestHeldRules(
              (retry ? [retry.messageId] : resumedIds).map((id) =>
                heldSessionRules(known, id, transaction.turnLaunchAttempts),
              ),
            );
        const agentSessionRules = heldRules && { agentSessionRules: heldRules };
        const sentRun = scheduledRunOf(context);
        const scheduledRun = sentRun && { scheduledRun: sentRun };
        const voiceHandoff = (voice !== undefined ||
          resumesVoice ||
          retriedMessage?.voiceHandoff === true) && {
          voiceHandoff: true as const,
        };
        const voicePhone = voice?.bridge && {
          ...voice.bridge,
          ...(identity?.senderLabel && { senderLabel: identity.senderLabel }),
        };
        const offeredPhone =
          attempts?.mainHosted?.offersServed === true ? voicePhone : undefined;
        const spokenFacts = voice && {
          ...(voice.quick && { quickTurn: true as const }),
        };
        if (
          retry &&
          (!attempts?.foregroundFree(attemptKey) ||
            !retryStillOwnsChat(
              current,
              transaction.turnLaunchAttempts,
              params.chatId,
              retry.messageId,
              retry,
            ))
        ) {
          precommit = 'conflict';
          return [];
        }
        if (agentSent && params.launchIntent)
          assertAgentSendNotWider(latest.approvalMode, params.launchIntent);
        if (
          agentSender &&
          !queuesAgentSend &&
          !attempts?.foregroundFree(attemptKey)
        ) {
          precommit = answer ? 'answer_busy' : 'agent_queued';
          return [];
        }
        if (
          agentSender &&
          answer &&
          transaction.turnLaunchAttempts &&
          !ledgerTakesAnswer(
            transaction.turnLaunchAttempts,
            current.runtimeByChatId,
          )
        ) {
          precommit = 'answer_ledger_full';
          return [];
        }
        if (
          delegateRequest &&
          attempts &&
          !attempts.foregroundFree(attemptKey)
        ) {
          precommit = 'delegate_queued';
          return [];
        }
        if (
          scoped &&
          (!attempts?.foregroundFree(attemptKey) ||
            (latestRuntime?.queuedMessages ?? []).length > 0 ||
            (latestRuntime?.queuedMessageIds ?? []).length > 0 ||
            latestRuntime?.transientRetry !== undefined ||
            (latestRuntime &&
              UNFINISHED_RUNTIME_STATUSES.has(latestRuntime.status)) ||
            (
              options.keptSessions?.() ?? daemonClaudeKeptSessions()
            ).hasLiveWork({ ...scope, chatId: params.chatId }))
        ) {
          precommit = 'scoped_busy';
          return [];
        }
        const signInPause = signInPauseOf(latestRuntime);
        const resumesPausedTurn = signInPause !== undefined && resumesSignIn;
        waitsForSignIn = signInPause !== undefined && !resumesPausedTurn;
        const unfinished =
          latestRuntime !== undefined &&
          UNFINISHED_RUNTIME_STATUSES.has(latestRuntime.status) &&
          !(
            latestRuntime.status === 'queued' &&
            (resumesPausedTurn ||
              (mayQueueBehindStart &&
                onlyDelegationDeliveriesWait(latestRuntime)))
          );
        const instructions =
          params.pendingSystemInstructionIds !== undefined
            ? storedInstructions(latest, params.pendingSystemInstructionIds)
            : retry ||
                agentSent ||
                delegateRequest ||
                !context?.caller.grants.includes(
                  DAEMON_CHAT_AGENT_SEND_GRANT,
                ) ||
                params.remoteBridge !== undefined ||
                params.pairedSender !== undefined
              ? []
              : owedInstructions(latest);
        const named = instructions.length > 0 && {
          pendingSystemInstructionIds: instructions.map(({ id }) => id),
        };
        if (
          transaction.turnLaunchAttempts?.forMessage(
            params.chatId,
            params.messageId,
          )?.stagedTextDigest
        ) {
          precommit = 'conflict';
          return [];
        }
        const turnRuns =
          latestRuntime !== undefined &&
          UNFINISHED_RUNTIME_STATUSES.has(latestRuntime.status);
        if (
          startsForDevice &&
          (turnRuns ||
            signInPause !== undefined ||
            !attempts?.foregroundFree(attemptKey))
        )
          throw deviceBusy(!!deviceStart);
        if (params.stagePrompt || params.remoteBridge) {
          if (
            !attempts ||
            voice ||
            signInPause !== undefined ||
            (turnRuns &&
              (params.stagePrompt ||
                !params.sendWhileRunning ||
                !attempts.mainHosted))
          ) {
            if (answer && attempts && !voice)
              throw asyncAnswerRefusal(
                'chat_busy',
                signInPause !== undefined
                  ? REASON_ANSWER_SIGN_IN
                  : REASON_ANSWER_BUSY,
              );
            precommit =
              provenSend && attempts && !voice
                ? 'agent_queued'
                : 'guarded_queued';
            return [];
          }
          if (
            transaction.turnLaunchAttempts?.forMessage(
              params.chatId,
              params.messageId,
            )
          ) {
            precommit = 'conflict';
            return [];
          }
        }
        if (
          !turnRuns &&
          !startsForDevice &&
          (params.stagePrompt || params.remoteBridge)
        ) {
          if (!attempts || params.sendWhileRunning) {
            precommit = 'conflict';
            return [];
          }
          const stagedAgentSend = provenSend && pendingSenderFacts(provenSend);
          const stagedFilesDigest = hostAttachmentsDigest(files);
          launchReceipt = attempts.mint(transaction, {
            key: attemptKey,
            stagedTextDigest: textDigest(params.text),
            ...((agentSender || params.remoteBridge) &&
              !answer && {
                stagedText: params.text,
              }),
            ...(answer && {
              asyncAnswer: {
                questionId: answer.questionId,
                answers: [...answer.answers],
              },
            }),
            ...(stagedFilesDigest && { stagedFilesDigest }),
            ...personsMark,
            ...(params.remoteBridge && { remoteBridge: params.remoteBridge }),
            ...(implementation &&
              params.remoteBridge && {
                planImplementation: implementation,
                planLinksBefore: planLinksOf(current, latest, implementation),
                ...(params.pairedFullWindow === true && {
                  planFromFullWindow: true,
                }),
              }),
            ...(params.launchIntent && { intent: params.launchIntent }),
            ...(agentSender && { agentSent: agentSender }),
            ...(stagedAgentSend && { agentSend: stagedAgentSend }),
            ...(stagedAgentSend &&
              limitsRules(stagedAgentSend) && {
                agentSessionRules: latest.sessionApprovalRules ?? [],
              }),
            ...sendBotModeOrigins(params),
            ...(ownerNow && { sentOwner: ownerNow }),
          });
          if (stagedAgentSend) {
            commandResult.agentSend = stagedAgentSend;
            commandResult.launchReceipt = launchReceipt;
          }
          return [];
        }
        behindStart =
          !unfinished &&
          ((attempts !== undefined &&
            launchingDrain(
              transaction.turnLaunchAttempts,
              params.chatId,
              attempts,
            ) !== undefined) ||
            (mayQueueBehindStart &&
              attempts?.foregroundFree(attemptKey) === false) ||
            (!resumesPausedTurn &&
              (mayQueueBehindStart ||
                isWorkflowAssistantProject(scope.projectId)) &&
              runsAfterQueuedRow(latestRuntime, params.messageId)) ||
            params.pairedSender !== undefined);
        const heldForMemory =
          !unfinished &&
          !behindStart &&
          !resumesPausedTurn &&
          mayQueueBehindStart &&
          !scoped &&
          !plan &&
          !answer &&
          params.hostSend === undefined &&
          options.memoryHeld?.() === true;
        if (heldForMemory) behindStart = true;
        heldForLimit =
          !unfinished &&
          !behindStart &&
          !skipsLimitHold &&
          !resumesPausedTurn &&
          mayQueueBehindStart &&
          !startsForDevice &&
          !scoped &&
          !plan &&
          !answer &&
          params.hostSend === undefined &&
          options.turnPlaces?.isFull() === true;
        if (heldForLimit) behindStart = true;
        const heldForCheckout =
          waitsForCheckout && !unfinished && !resumesPausedTurn;
        if (heldForCheckout) behindStart = true;
        const heldForSignIn = signInPause !== undefined && !resumesPausedTurn;
        const queuesFirst =
          alwaysQueues && !unfinished && !behindStart && !heldForSignIn;
        if (queuesFirst) behindStart = true;
        const answerUnserved =
          workerAnswers &&
          !workerRunsAnswer(
            latest,
            params.launchIntent,
            transaction.turnLaunchAttempts,
            defaultUnserved,
          );
        const reuse =
          !unfinished && !behindStart
            ? sessionReuseOf(latest, automationTurn)
            : undefined;
        const heldForWork =
          reuse?.kind === 'hold' ||
          (!unfinished &&
            !behindStart &&
            !retry &&
            params.mainHosted !== true &&
            wouldEndPersonsCodexWork(codexChat, {
              intent: codexMessage?.intent ?? params.launchIntent,
              tab: withAutomationContext(latest, params),
              request: senderFacts,
              automatic: sentAutomatically,
              launches: transaction.turnLaunchAttempts,
              opening: codexMessage?.opening,
            }));
        if (
          resumesTurn &&
          (unfinished || behindStart || heldForSignIn || heldForWork)
        ) {
          precommit = 'resume_busy';
          return [];
        }
        const voiceForMain =
          voice !== undefined &&
          !unfinished &&
          !behindStart &&
          !heldForSignIn &&
          !heldForWork &&
          attempts?.mainHosted?.offersServed === true &&
          queuedMainReason(
            scope,
            latest,
            checkedIntent,
            transaction.turnLaunchAttempts,
            checkedSource(latest),
            false,
          ) !== undefined;
        const setupForMain =
          isCoworkTurnLeft(sentAs.toolsOnUse) &&
          isCoworkRoot(scope.projectId, params.launchIntent?.cwdRootId);
        const resumeForMain =
          hostSendInCowork !== undefined &&
          attempts?.mainHosted?.offersServed === true &&
          params.mainHosted !== true &&
          !mainClaims &&
          coworkSendStaysInApp(
            latest,
            params.launchIntent,
            transaction.turnLaunchAttempts,
            hostSendInCowork,
            attempts.canLimitWholeTurn,
          );
        const titlePatch = latest.messages.length === 0 &&
          hasPlaceholderChatTitle(latest.title) &&
          latest.title !== title && {
            title,
            automaticTitleState:
              latest.automaticTitleState === 'closed'
                ? ('closed' as const)
                : ('pending' as const),
          };
        const startsInApp = voiceForMain || setupForMain || resumeForMain;
        if (startsInApp || spokenUnprepared) behindStart = true;
        if (unfinished || behindStart || heldForSignIn || heldForWork) {
          if (startsForDevice) throw deviceBusy(!!deviceStart);
          if (plan) {
            precommit = 'plan_changed';
            return [];
          }
          if (params.admittedSince?.userMessageIds.length === 0) {
            precommit = 'admitted_since';
            return [];
          }
          const queuedRuntime: NonNullable<ChatRuntime> = latestRuntime ?? {
            status: 'idle',
            queuedMessageIds: [],
          };
          if (!attempts || retry) {
            precommit = 'conflict';
            return [];
          }
          if (scoped) {
            precommit = 'scoped_busy';
            return [];
          }
          const queuedPayer = queuedPayerOf?.(latest);
          const dispatch = automationDispatchOf(params);
          if (
            agentSender &&
            (!queuesAgentSend ||
              !queuedPayer ||
              !transaction.turnLaunchAttempts ||
              (dispatch?.executionContext !== undefined &&
                dispatch.executionContext !==
                  (latest.executionContext ?? 'personal')) ||
              waitingAgentRows(
                transaction.turnLaunchAttempts,
                current.runtimeByChatId,
                scope,
              ) >= WAITING_AGENT_ROWS_PER_TASK)
          ) {
            precommit = 'agent_queued';
            return [];
          }
          if (delegateRequest) {
            precommit = 'delegate_queued';
            return [];
          }
          if (answer && isBotProjectId(scope.projectId)) {
            precommit = 'chat_busy';
            return [];
          }
          let host = startsInApp
            ? 'main'
            : queuedHost(latest, transaction.turnLaunchAttempts);
          if (queuesAgentSend && host !== 'worker') {
            precommit = 'agent_queued';
            return [];
          }
          if (answerUnserved && host === 'worker') {
            precommit = 'answer_unserved';
            return [];
          }
          if (
            host === 'worker' &&
            !(mainClaims && (heldForSignIn || heldForWork))
          ) {
            const block = billingOf?.(latest);
            if (skippedForMain || block === 'needs_default') {
              precommit = recheckBilling ? 'conflict' : 'recheck_billing';
              return [];
            }
            if (block && alwaysQueues && attempts.mainHosted?.offersServed)
              host = 'main';
            else billing = block;
            if (billing) {
              billingWait = heldForSignIn
                ? 'sign_in'
                : heldForWork
                  ? 'background_work'
                  : heldForCheckout
                    ? 'setup'
                    : 'reply';
              return [];
            }
          }
          queuedForMain = host === 'main';
          if (queuedForMain && pairedRefusal !== undefined) {
            precommit = 'paired_unserved';
            return [];
          }
          if (
            pinned.expectedAccount !== undefined ||
            (queuedForMain && runsOnlyHere(pinned))
          ) {
            precommit = 'pinned_for_main';
            return [];
          }
          const mayRunInMain =
            queuedForMain || attempts.mainHosted?.offersServed === true;
          const pairedSender =
            params.pairedSender ?? (mayRunInMain ? voicePhone : undefined);
          assertAutomationRunMayWait(params, latest);
          const rows = queuedRuntime.queuedMessages ?? [];
          queuedRow = {
            id: randomUUID(),
            request: {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: params.chatId,
              userMessageId: params.messageId,
              text: params.text,
              ...(params.initiationSource === 'hook' && {
                initiationSource: 'hook' as const,
              }),
              ...voiceFields,
              ...personsMark,
              ...((params.remoteBridge || params.pairedSender) && {
                remoteInput: true as const,
              }),
              ...(identity?.senderLabel && {
                remoteSenderLabel: identity.senderLabel,
              }),
              ...(params.pairedSender?.senderLabel && {
                remoteSenderLabel: params.pairedSender.senderLabel,
              }),
              ...((voice?.quick || params.launchIntent?.quickTurn) && {
                quickTurn: true as const,
              }),
              ...sendBotModeOrigins(params),
              ...hostSendPromptFacts(params.hostSend),
              ...hostSendQueueFacts(params.hostSend),
              ...automationRunRowFacts(params),
              ...(provenSend && {
                ...stagedSenderOf({ agentSent, agentSend: provenSend }).sender,
                hiddenContext: provenSend.hiddenContext,
                ...(provenSend.setup && { agentSendSetup: provenSend.setup }),
                ...(dispatch && { automationName: dispatch.automationName }),
              }),
              ...(answer && {
                asyncQuestionId: answer.questionId,
                clientUserMessageId: `answer-${answer.questionId}`,
              }),
              ...files,
              ...(named && { pendingSystemInstructions: instructions }),
            },
            origin: 'desktop',
            enqueuedAtMs: timestamp,
            ...pinned,
            ...(signInPause !== undefined && {
              authenticationAttemptId: signInPause,
            }),
          };
          if (answer) answer.queued = true;
          workRuns =
            heldForWork && !heldForSignIn && !(mainClaims && host === 'main')
              ? (): boolean =>
                  mainClaims ||
                  hasPersonsCodexWork({ ...scope, chatId: params.chatId }) ||
                  (
                    options.keptSessions?.() ?? daemonClaudeKeptSessions()
                  ).hasLiveWork({ ...scope, chatId: params.chatId })
              : undefined;
          if (
            params.remoteBridge ||
            params.pairedSender ||
            params.hostSend?.remoteInput ||
            (queuedForMain && pairedSender)
          )
            options.noteLiveRemoteRow?.(queuedRow.id);
          const agentSend = provenSend && pendingSenderFacts(provenSend);
          launchReceipt = attempts.mint(transaction, {
            key: {
              scope,
              chatId: params.chatId,
              messageId: params.messageId,
              eventNamespace: 'initial',
              admissionGeneration: 1,
            },
            queueEntryId: queuedRow.id,
            ...(checkout === 'pending' && { waitsForCheckout: true as const }),
            ...(queuedForMain && {
              queuedBehindHost: 'electron_main' as const,
            }),
            ...(pairedSender && { pairedSender }),
            ...(params.remoteBridge && { remoteBridge: params.remoteBridge }),
            ...named,
            ...voiceHandoff,
            ...continuesAutomated,
            ...(agentSend && { agentSend, queuedPayer }),
            ...(agentSend &&
              (limitsRules(agentSend) || dispatch?.ownApprovals) && {
                agentSessionRules: latest.sessionApprovalRules ?? [],
              }),
            ...agentSessionRules,
            ...spokenFacts,
            ...(params.launchIntent && {
              intent:
                host === 'worker' ||
                (params.pairedSender &&
                  attempts.mainHosted?.offersServed === false)
                  ? keepQueuedCoworkPlan(scope, params.launchIntent, latest)
                  : params.launchIntent,
            }),
            ...(params.hostSend?.hiddenContext && {
              hiddenContext: params.hostSend.hiddenContext,
            }),
            ...pinned,
            ...(params.hostSend?.initiationSource && { automatic: true }),
            ...(automationTurn && { automationRun: true as const }),
            ...scheduledRun,
            ...resumedPackage,
            ...(automationTurn && automationGrantsOf(params)),
            ...(newOwner && { sentOwner: newOwner }),
          });
          if (agentSend && startedAcceptance) {
            commandResult.agentSend = agentSend;
            commandResult.launchReceipt = launchReceipt;
            commandResult.agentSendAcceptance = {
              ...startedAcceptance,
              disposition: 'queued',
              queuedMessageId: queuedRow.id,
            };
          }
          return [
            {
              type: 'runtime.patched',
              chatId: params.chatId,
              runtime: {
                ...queuedRuntime,
                ...(unfinished ||
                (agentSend && queuedRuntime.status === 'cancelled') ||
                (behindStart &&
                  !(queuedRuntime.status === 'cancelled' && queuesFirst) &&
                  !(
                    queuedRuntime.status === 'cancelled' &&
                    pairedSender !== undefined
                  ) &&
                  !(
                    queuedRuntime.status === 'cancelled' &&
                    !queuedRow.request.remoteInput &&
                    isPersonalQueueInput(queuedRow.request)
                  ))
                  ? {}
                  : { status: 'queued' as const }),
                queuedMessageIds: [
                  ...queuedRuntime.queuedMessageIds,
                  queuedRow.id,
                ],
                queuedMessages: [...rows, queuedRow],
              },
            },
            ...(heldForCheckout && titlePatch
              ? [
                  {
                    type: 'tab.metadata_patched' as const,
                    tabId: latest.id,
                    patch: titlePatch,
                  },
                ]
              : []),
            ...answerMutations,
          ];
        }
        if (answerUnserved) {
          precommit = 'answer_unserved';
          return [];
        }
        if (sentAs.toolsOnUse === 'model_of_another_agent') {
          precommit = 'model_of_another_agent';
          return [];
        }
        const retriesRemoteTurn =
          retry !== undefined && turnTookRemoteInput(latest, retry.messageId);
        if (answer) answer.queued = false;
        const mutations: ChatMutation[] = [];
        const route = retry ? undefined : firstBotMessageRoute(latest, params);
        if (route || titlePatch) {
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: latest.id,
            patch: { ...route, ...titlePatch },
          });
        }
        const prompt = buildUserMessage(
          {
            userMessageId: params.messageId,
            text: params.text,
            ...voiceFields,
            ...personsMark,
            ...(retriedMessage?.inputMode === 'voice' && {
              inputMode: 'voice' as const,
            }),
            ...((retriesRemoteTurn || senderOnly || startsForDevice) && {
              remoteInput: true as const,
            }),
            ...stagedSenderOf({
              agentSent: agentSender,
              agentSend: provenSend,
            }).sender,
            ...sendBotModeOrigins(params, retriedMessage?.botModeOrigins),
            botModeOriginsUnrecorded:
              retriedMessage && retryKeepsNoRecord(retriedMessage)
                ? (true as const)
                : undefined,
            ...(params.initiationSource === 'hook' && {
              initiationSource: 'hook' as const,
            }),
            ...hostSendPromptFacts(params.hostSend),
            ...files,
          },
          timestamp,
        );
        mutations.push(
          ...automationRunMutations(params, timestamp),
          {
            type: 'message.upserted',
            chatId: latest.id,
            message: answer
              ? asAsyncAnswer(prompt, answer)
              : {
                  ...prompt,
                  ...(scoped && { scopedCaller: true as const }),
                  ...voiceHandoff,
                  ...continuesAutomated,
                },
          },
          ...answerMutations,
          ...(reason === undefined
            ? []
            : failedSendMutations(
                latest,
                latestRuntime,
                params.messageId,
                reason,
                timestamp,
              )),
        );
        planPatches = plan
          ? planSendPatches(
              latest,
              params.messageId,
              approval,
              implementation,
              planSource,
            )
          : undefined;
        for (const patch of [
          approval ? undefined : supersededPlanExitPatch(latest),
          planPatches?.patch,
        ])
          if (patch)
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: latest.id,
              patch,
            });
        const agentSend = provenSend && pendingSenderFacts(provenSend);
        const retried =
          retry &&
          transaction.turnLaunchAttempts?.forMessage(
            params.chatId,
            retry.messageId,
          );
        const sentOwner = retry ? retried?.sentOwner : newOwner;
        const automationRun = automationTurn || retried?.automationRun === true;
        launchReceipt = attempts?.mint(transaction, {
          key: attemptKey,
          ...named,
          ...(route?.providerType && {
            initializedBotProvider: true,
          }),
          ...(params.launchIntent && { intent: params.launchIntent }),
          ...(answer && { asyncQuestionId: answer.questionId }),
          ...(agentSend && { agentSend }),
          ...(agentSend &&
            (limitsRules(agentSend) ||
              automationDispatchOf(params)?.ownApprovals) && {
              agentSessionRules: latest.sessionApprovalRules ?? [],
            }),
          ...(senderOnly && { agentSent: senderOnly }),
          ...(deviceStart && { deviceStart }),
          ...(startsForDevice &&
            params.remoteBridge && { remoteBridge: params.remoteBridge }),
          ...(params.hostSend?.hiddenContext && {
            hiddenContext: params.hostSend.hiddenContext,
          }),
          ...(retry ? pinnedConnectionOf(retried ?? {}) : pinned),
          ...((retry || params.hostSend?.initiationSource) && {
            automatic: true,
          }),
          ...(automationRun && { automationRun: true as const }),
          ...scheduledRun,
          ...(retried?.automationGrants && {
            automationGrants: retried.automationGrants,
          }),
          ...resumedPackage,
          ...automationGrantsOf(params),
          ...(sentOwner && { sentOwner }),
          ...(scoped && { scoped: true as const }),
          ...(offeredPhone && { pairedSender: offeredPhone }),
          ...voiceHandoff,
          ...continuesAutomated,
          ...agentSessionRules,
          ...spokenFacts,
        });
        if (launchReceipt) answer?.admitted?.(launchReceipt.attemptRef);
        if (reuse?.kind === 'live' && launchReceipt)
          (options.keptSessions?.() ?? daemonClaudeKeptSessions()).planLiveRun(
            { ...scope, chatId: params.chatId },
            params.messageId,
            launchReceipt.attemptRef,
          );
        if (agentSend && launchReceipt) {
          commandResult.agentSend = agentSend;
          commandResult.launchReceipt = launchReceipt;
        }
        return mutations;
      },
      {
        source: retry ? 'automation' : 'renderer-command',
        mutationId: params.commandId,
        commandResult,
        chatIds: [params.chatId],
        ...automationInitiation(params, timestamp),
        ...(answer?.expectedRevision !== undefined && {
          expectedRevision: answer.expectedRevision,
        }),
        ...(answer &&
          (params.pairedSender || answer.maySave) && {
            preparePublish: async (): Promise<void> => {
              if (answer.queued !== undefined) await answer.maySave?.();
              if (queuedRow && params.pairedSender)
                await assertPairedAnswerMayCommit(
                  attempts?.mainHosted,
                  params.pairedSender,
                );
            },
          }),
        ...((resumedAgents.length > 0 ||
          (publishBridge ??
            outsideAgent ??
            projectAgent ??
            (answer ? undefined : queuedFrom))) && {
          preparePublish: async (): Promise<void> => {
            if (projectAgent || resumedAgents.length > 0) {
              const refusal = projectAgent
                ? await outsideAgentRefusal(
                    attempts?.mainHosted,
                    scope,
                    params.chatId,
                    params.messageId,
                    projectAgent,
                  )
                : await resumedAgentsRefusal(
                    attempts?.mainHosted,
                    scope,
                    params.chatId,
                    resumedAgents,
                  );
              if (refusal && precommit === undefined)
                throw projectAgent
                  ? senderRefused(refusal, approval !== undefined)
                  : resumedAgentRefused(refusal);
              if (projectAgent) return;
            }
            if (pairedBotSender) {
              if (deviceStart) {
                const refused = await deviceStartRefusal(
                  attempts?.mainHosted,
                  deviceStart,
                  pairedBotSender,
                  scope.projectId,
                );
                if (refused) throw senderRefused(refused);
                return;
              }
              const refusal = deviceBotRefusal(
                (await attempts?.mainHosted?.pairingStatus(pairedBotSender)) ??
                  'unknown',
                startsForDevice ? 'device' : 'agent',
              );
              if (refusal && precommit === undefined)
                throw deviceBotRefused(refusal);
              return;
            }
            const project =
              queuedRow && queuedFrom
                ? await deviceProjectStatus(
                    attempts?.mainHosted,
                    queuedFrom,
                    scope.projectId,
                  )
                : 'paired';
            if (project === 'revoked')
              throw senderRefused({
                reason: 'pairing_revoked',
                shown: DEVICE_START_PROJECT_REFUSED,
              });
            if (project !== 'paired') throw deviceUnconfirmed();
            if (
              queuedRow &&
              publishBridge &&
              !(await attempts?.mainHosted?.remotePaired(publishBridge))
            )
              throw deviceUnconfirmed();
          },
        }),
        messageAnchor: {
          messageId: params.messageId,
          ...(params.hostSend?.autoResume?.resumesUserMessageId !==
            undefined && {
            fallbackMessageId: params.hostSend.autoResume.resumesUserMessageId,
            previousRunMessageId: startNoticeId(
              params.hostSend.autoResume.resumesUserMessageId,
            ),
          }),
        },
      },
    ).catch(async (error: unknown) => {
      const attemptRef = launchReceipt?.attemptRef;
      if (
        attemptRef === undefined ||
        !context ||
        !voiceSendGuard(context) ||
        !(await chatTurnAttemptStored(repository, scope, attemptRef).catch(
          () => false,
        ))
      )
        throw error;
      const revision = await repository.getRevision(scope).catch(() => 0);
      return { applied: true, revision };
    });
    if (precommit === 'recheck_billing')
      return sendStandard(
        repository,
        scope,
        queueScope,
        params,
        fingerprint,
        context,
        retry,
        answer,
        true,
        skipsLimitHold,
        onReserved,
      );
    if (
      heldForLimit &&
      !agentSender &&
      (precommit !== undefined || billing !== undefined)
    )
      return sendStandard(
        repository,
        scope,
        queueScope,
        params,
        fingerprint,
        context,
        retry,
        answer,
        recheckBilling,
        true,
        onReserved,
      );
    if (precommit === 'follow_up_ended')
      return receipt(params, commit.revision, 'conflict', {
        ...ids,
        reason: CORE_CHAT_FOLLOW_UP_ENDED,
      });
    if (precommit === 'plan_changed') return planRefused(busyReason);
    if (precommit === 'plan_unapproved')
      return planRefused(REASON_SAVED_PLAN_CHANGED);
    if (commit.applied && planPatches)
      rememberPlanSend(params.messageId, planPatches.restore);
    if (precommit === 'admitted_since') throw admittedSinceChanged();
    if (
      rowsWait &&
      (precommit === 'agent_queued' ||
        precommit === 'delegate_queued' ||
        precommit === 'guarded_queued')
    ) {
      const bridge = params.remoteBridge;
      if (!bridge || (await attempts?.mainHosted?.remotePaired(bridge)))
        options.noteUnqueuedSend?.(
          queueTarget,
          params.messageId,
          bridge !== undefined,
        );
    }
    if (precommit === 'agent_queued') {
      if (waitsForSignIn)
        throw unavailable(
          'agent_send_queue_unserved',
          REASON_AGENT_SEND_SIGN_IN,
        );
      throw heldForLimit
        ? chatLimitRefusal('agent_send_queue_unserved')
        : agentSendQueueUnserved();
    }
    if (precommit === 'guarded_queued')
      throw unavailable('unserved', 'A guarded prompt cannot be queued.');
    if (precommit === 'delegate_queued') throw delegateRequestQueueUnserved();
    if (precommit === 'answer_busy')
      throw asyncAnswerRefusal('chat_busy', REASON_ANSWER_BUSY);
    if (precommit === 'answer_ledger_full')
      throw asyncAnswerRefusal('chat_busy', REASON_ANSWER_LEDGER_FULL);
    if (precommit === 'answer_unserved')
      throw asyncAnswerRefusal('send_refused', REASON_ANSWER_AGENT_UNSERVED);
    if (precommit === 'chat_busy')
      throw asyncAnswerRefusal('chat_busy', REASON_BOT_ANSWER_BUSY);
    if (billing) {
      const againHelps = attempts?.mainHosted?.offersServed === true;
      throw answer
        ? asyncAnswerRefusal(
            'chat_busy',
            followUpBillingShown(billing, billingWait, againHelps),
          )
        : followUpBillingUnserved(billing, billingWait, againHelps);
    }
    if (precommit === 'question_shared')
      return receipt(params, commit.revision, 'rejected', {
        ...ids,
        reason: REASON_QUESTION_SHARED,
      });
    if (precommit === 'pinned_for_main') throw pinnedResumeQueueUnserved();
    if (precommit === 'paired_unserved') {
      pairedUnchecked.noteRefusal?.();
      throw unavailable(
        'paired_message_unserved',
        pairedRefusal ?? "This message can't run here, so it was not saved.",
        pairedUnchecked.keptBy === undefined
          ? {}
          : { keptBy: pairedUnchecked.keptBy },
      );
    }
    if (precommit === 'scoped_revoked') throw canopyScopedRefusal();
    if (precommit === 'scoped_busy') throw scopedSendBusy();
    if (precommit === 'resume_busy') throw resumeChatBusy();
    if (precommit === 'model_of_another_agent')
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: modelOfAnotherAgentRefusal(
          tab.executionHarness ?? tab.providerType,
        ),
        retry: { kind: 'never' },
      });
    if (precommit === 'scoped_resume')
      throw refusedBeforeSave(
        chatTurnLaunchRefused('not_admitted'),
        CORE_CHAT_RESUME_NOT_HERE_MESSAGE,
      );
    if (precommit === 'voice_resume')
      throw resumeNarrowed(WORKER_AGENT_APPROVAL_MODES[0]);
    if (precommit === 'held_resume')
      throw resumeNarrowed(onlyMode ?? WORKER_AGENT_APPROVAL_MODES[0]);
    if (precommit === 'rejected')
      return receipt(params, commit.revision, 'rejected', {
        ...ids,
        reason: REASON_READ_ONLY,
      });
    if (precommit === 'conflict')
      return receipt(params, commit.revision, 'conflict', {
        reason: REASON_CHAT_CHANGED,
      });
    if (precommit) return receipt(params, commit.revision, precommit, ids);
    if (commit.applied && queuedForMain && context)
      voiceSendGuard(context)?.savedForMain();
    if (commit.applied && queuedRow)
      await options.admitQueued?.(
        queueScope,
        queuedRow,
        behindStart,
        workRuns,
        mainClaims,
      );
    if (
      commit.applied &&
      queuedRow &&
      params.sendWhileRunning === 'steer' &&
      params.steerTurnId &&
      !params.origin &&
      !params.hostSend &&
      !params.initiationSource
    )
      await options.steerQueuedSend?.(
        queueTarget,
        queuedRow.id,
        params.steerTurnId,
      );
    if (scoped && attempts && commit.applied && launchReceipt) {
      scoped.committed(launchReceipt);
      attempts.withdrawOnRevoke(
        scoped,
        attemptKey,
        launchReceipt,
        context.caller.principalId,
      );
    }
    if (!commit.applied) {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed) return replayed;
      if (agentSent) return receipt(params, commit.revision, 'conflict', ids);
    }
    return receipt(
      params,
      commit.revision,
      commit.applied ? 'applied' : 'already_applied',
      {
        ...ids,
        ...(reason !== undefined && { turnDispatch: 'failed', reason }),
        ...(launchReceipt && {
          launchReceipt,
          queued: queuedRow !== undefined,
        }),
        ...(commandResult.agentSendAcceptance && {
          agentSendAcceptance: commandResult.agentSendAcceptance,
        }),
      },
    );
  };

  const sendInItsPlace = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    queueScope: ScopeKey,
    params: SendParams,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    retry: DaemonChatRetryProof | undefined,
    answer: AsyncQuestionAnswer | undefined,
  ): Promise<SendResult> => {
    const reserved: { giveUp?: () => void } = {};
    let saved = false;
    try {
      const sent = await sendStandard(
        repository,
        scope,
        queueScope,
        params,
        fingerprint,
        context,
        retry,
        answer,
        false,
        false,
        (giveUp) => {
          reserved.giveUp = giveUp;
        },
      );
      saved = sent.outcome === 'applied' || sent.outcome === 'already_applied';
      return sent;
    } finally {
      if (!saved) reserved.giveUp?.();
    }
  };

  const pairedRetry = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    queueScope: ScopeKey,
    params: SendParams,
    replayed: SendResult,
  ): Promise<SendResult> => {
    const remoteBridge = pairedOpeningBridge(params);
    const attempts = options.turnAttempts;
    if (
      !remoteBridge ||
      !attempts ||
      replayed.outcome !== 'already_applied' ||
      replayed.reason !== undefined
    )
      return replayed;
    const again = await retryPairedOpening(repository, attempts, {
      scope,
      chatId: params.chatId,
      messageId: params.messageId,
      text: params.text,
      remoteBridge,
      ...(params.trackedPlanImplementation && {
        planImplementation: params.trackedPlanImplementation,
        ...(params.pairedFullWindow === true && { planFromFullWindow: true }),
      }),
      ...(params.launchIntent && { intent: params.launchIntent }),
      ...(options.authenticationPauseOf && {
        signInPauseOf: (saved: string | undefined): string | undefined =>
          options.authenticationPauseOf?.(
            { ...queueScope, chatId: params.chatId },
            saved,
          ),
      }),
    });
    if (again.kind === 'unserved')
      throw unavailable('unserved', 'A guarded prompt cannot be queued.');
    if (again.kind === 'replay') return replayed;
    if (again.kind === 'conflict')
      return receipt(params, replayed.revision, 'conflict', {
        reason: REASON_KEY_REUSED,
      });
    if (again.kind === 'failed') {
      const { launchReceipt: _spent, ...failed } = replayed;
      void _spent;
      return {
        ...failed,
        turnDispatch: 'failed',
        reason: TURN_NOT_STARTED_REASON,
      };
    }
    return receipt(params, again.revision, 'applied', {
      entityId: params.chatId,
      messageId: params.messageId,
      launchReceipt: again.launchReceipt,
      queued: false,
    });
  };

  const resend = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    params: SendParams,
    fingerprint: string,
  ): Promise<SendResult> => {
    const attempts = options.turnAttempts;
    if (!attempts || !params.resendOf)
      throw unavailable(
        'execution_uncomposed',
        'A resend needs turn launches, which are not composed on this daemon.',
      );
    const ids = { entityId: params.chatId, messageId: params.messageId };
    const sent = await resendWithdrawnMessage(repository, attempts, {
      scope,
      chatId: params.chatId,
      messageId: params.messageId,
      text: params.text,
      commandId: params.commandId,
      fingerprint,
      resendOf: params.resendOf,
      files: hostAttachmentsOf(params.hostAttachments),
      ...(params.pendingSystemInstructionIds && {
        pendingSystemInstructionIds: params.pendingSystemInstructionIds,
      }),
      ...(params.launchIntent && { intent: params.launchIntent }),
    });
    if ('launchReceipt' in sent)
      return receipt(params, sent.revision, sent.kind, {
        ...ids,
        launchReceipt: sent.launchReceipt,
        ...(sent.kind === 'applied' && { queued: false }),
      });
    const reason =
      sent.reason === 'read_only'
        ? REASON_READ_ONLY
        : sent.reason === 'chat_changed'
          ? REASON_CHAT_CHANGED
          : sent.reason && REASON_NOT_RESENDABLE;
    return receipt(params, sent.revision, sent.kind, {
      ...(sent.kind !== 'conflict' && ids),
      ...(reason && { reason }),
    });
  };

  const execute = async (
    params: SendParams,
    fingerprint: string,
    context: CanopyHandlerContext | undefined,
    retry?: DaemonChatRetryProof,
    answer?: AsyncQuestionAnswer,
  ): Promise<SendResult> => {
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    const retired = retiredChatScopeReason(scope.projectId, scope.worktreeId);
    if (retired !== null)
      return receipt(params, 0, 'rejected', { reason: retired });
    await confine(scope);
    assertWorkflowSendServed(params, context !== undefined);
    const queueScope = params.origin ? scope : underOwnWorktreeId(scope);
    const repository = requireRepository();
    let releaseSlot: (() => void) | undefined;
    try {
      const replayed = await replayDurable(
        repository,
        scope,
        params,
        fingerprint,
      );
      if (replayed)
        return await pairedRetry(
          repository,
          scope,
          queueScope,
          params,
          replayed,
        );
      await options.botGate?.assertAdmits(scope.projectId, BOT_REFUSED_CODE);
      if (params.saveOnly)
        return await saveStopped(repository, scope, params, fingerprint);
      if (!params.origin) {
        await options.turnAttempts?.returnInterrupted?.(
          queueScope,
          params.chatId,
        );
        await options.loadQueue?.({ ...queueScope, chatId: params.chatId });
        if (!retry) await options.clearStaleRetries?.(scope);
      }
      if (params.expectedRevision !== undefined)
        await repository.assertExpectedRevision(scope, params.expectedRevision);
      if (params.resendOf)
        return await resend(repository, scope, params, fingerprint);
      if (
        context &&
        options.turnAttempts &&
        canopyScopedCall(context, SCOPED_CALLER_FAMILIES.send)
      ) {
        releaseSlot = await options.turnAttempts.reserveUnlaunched(
          context.caller.principalId,
          scope,
        );
        if (!releaseSlot) throw scopedUnlaunchedLimit();
      }
      return params.origin
        ? await commitTerminalInitialPrompt(
            repository,
            scope,
            {
              ...params,
              origin: params.origin,
            },
            fingerprint,
          )
        : await sendInItsPlace(
            repository,
            scope,
            queueScope,
            params,
            fingerprint,
            context,
            retry,
            answer,
          );
    } catch (error) {
      if (error instanceof ChatStateRevisionConflictError) {
        const revision = await repository.getRevision(scope).catch(() => 0);
        return receipt(params, revision, 'conflict', {
          reason: REASON_CHAT_CHANGED,
        });
      }
      if (error instanceof SavedPlanChangedError)
        return receipt(
          params,
          await repository.getRevision(scope).catch(() => 0),
          'rejected',
          {
            entityId: params.chatId,
            messageId: params.messageId,
            reason: REASON_SAVED_PLAN_CHANGED,
          },
        );
      if (
        releaseSlot &&
        unwrapCauseChain(error).some(
          (cause) => cause instanceof ChatTurnLaunchAttemptsSaturatedError,
        )
      )
        throw scopedLaunchAttemptsFull();
      const typed = translateMessagingStorageError(error);
      if (typed) throw typed;
      const revision = await repository.getRevision(scope).catch(() => 0);
      return receipt(params, revision, 'rejected', {
        reason: REASON_NOT_SAVED,
      });
    } finally {
      releaseSlot?.();
    }
  };

  const supersedeAlone = async (
    params: CoreChatSendSupersedeParams,
  ): Promise<CoreChatSendSupersedeResult> => {
    const { chatId, commandId } = params;
    const scope: ScopeKey = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    const isIts = (messageId: string): boolean =>
      chatSendCommandId(chatId, messageId, (input) =>
        createHash('sha256').update(input).digest('hex'),
      ) === commandId;
    await confine(scope);
    const repository = requireRepository();
    const key = commandKey(params);
    const isOurs = !superseded.has(key);
    superseded.add(key);
    try {
      await bindings.get(key)?.inFlight?.catch(() => undefined);
      let queued: string[] = [];
      let kept: string[] = [];
      await repository.transactWith(
        scope,
        (state, _revision, transaction) => {
          const tab = [
            ...state.tabsFile.tabs,
            ...state.archivesFile.archived.map((entry) => entry.tab),
          ].find(({ id }) => id === chatId);
          queued = (state.runtimeByChatId[chatId]?.queuedMessages ?? []).map(
            ({ request }) => request.userMessageId,
          );
          const attempts =
            transaction.turnLaunchAttempts?.toLedger().records ?? [];
          kept = [
            ...(tab?.messages.map(({ id }) => id) ?? []),
            ...attempts
              .filter((record) => record.chatId === chatId)
              .map((record) => record.messageId),
          ];
          return [];
        },
        { source: 'automation', chatIds: [chatId] },
      );
      const stored = await repository.getReceipt(scope, commandId);
      const taken =
        stored?.outcome === 'applied' && stored.entityId === chatId
          ? stored.messageId
          : undefined;
      const messageId = taken ?? [...queued, ...kept].find(isIts);
      const named = params.endUnstarted?.messageId;
      if (
        named !== undefined &&
        messageId !== named &&
        (messageId !== undefined || [...queued, ...kept].includes(named))
      )
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.send.supersede.invalidState',
          message: 'This message was sent under another command.',
          details: { reason: 'other_command' },
          retry: { kind: 'never' },
        });
      const waits = messageId !== undefined && queued.includes(messageId);
      if (messageId !== undefined && isOurs) superseded.delete(key);
      if (waits && !params.endUnstarted)
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.chat.send.supersede.unavailable',
          message: 'The message of this send still waits.',
          details: { reason: 'message_waits' },
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      if (messageId === undefined) return { outcome: 'superseded', commandId };
      const applied = {
        outcome: 'applied' as const,
        commandId,
        entityId: chatId,
        messageId,
      };
      if (!params.endUnstarted) return applied;
      const { end, unchangedOutcome } =
        (await options.endUnstarted?.(scope, {
          chatId,
          messageId,
        })) ?? UNKNOWN_TURN_END;
      return {
        ...applied,
        unstarted: end,
        ...(params.endUnstarted.reportOutcome &&
          unchangedOutcome && { unchangedOutcome }),
      };
    } catch (error) {
      if (isOurs) superseded.delete(key);
      throw translateMessagingStorageError(error) ?? error;
    }
  };

  const supersede = async (
    params: CoreChatSendSupersedeParams,
  ): Promise<CoreChatSendSupersedeResult> => {
    const key = commandKey(params);
    const earlier = superseding.get(key) ?? Promise.resolve();
    const run = earlier
      .catch(() => undefined)
      .then(() => supersedeAlone(params));
    superseding.set(key, run);
    try {
      return await run;
    } finally {
      if (superseding.get(key) === run) superseding.delete(key);
    }
  };

  const module = defineRuntimeModule({
    name: DAEMON_CHAT_MESSAGING_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.message.send':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
        'core.chat.send.supersede':
          CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS[
            'core.chat.send.supersede'
          ],
      },
      streams: {},
    },
    schemaRevisions: {
      'core.chat.message.send':
        CORE_CHAT_MESSAGE_SEND_WRITTEN_BY_PERSON_REVISION,
      'core.chat.send.supersede': CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.send.supersede': async (
          params,
          context,
        ): Promise<CoreChatSendSupersedeResult> => {
          requireDaemonWriter();
          if (
            context.caller.interfaceKind !== 'desktop' ||
            !context.caller.grants.includes('core.chat.ingest') ||
            !context.caller.grants.includes('core.chat.write')
          )
            throw hostSendUntrusted();
          readId(params.commandId, 'commandId');
          readId(params.chatId, 'chatId');
          return supersede(params);
        },
        'core.chat.message.send': async (
          params,
          context,
        ): Promise<SendResult> => {
          requireCanopyScopedCall(context, SCOPED_CALLER_FAMILIES.send);
          requireDaemonWriter();
          if (
            params._meta.idempotencyKey !== params.commandId ||
            (context.metadata.idempotencyKey !== undefined &&
              context.metadata.idempotencyKey !== params.commandId)
          ) {
            throw invalid('Chat command id must match the idempotency key.');
          }
          if (
            namedPlanFields(params).length > 0 &&
            (!context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT) ||
              params.agentSend !== undefined ||
              params.hostSend !== undefined ||
              params.initiationSource !== undefined ||
              params.pairedSender !== undefined ||
              (params.remoteBridge !== undefined &&
                !startsPairedPlan(params, context.caller)) ||
              params.stagePrompt !== undefined ||
              voiceSendGuard(context) !== undefined)
          )
            throw planSenderUnverifiable();
          if (
            params.pairedFullWindow !== undefined &&
            !startsPairedPlan(params, context.caller)
          )
            throw planSenderUnverifiable();
          if (
            params.agentSend &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw agentSenderUnverifiable();
          if (
            (params.hostSend || params.initiationSource) &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw hostSendUntrusted();
          if (
            params.botModeOrigins !== undefined &&
            !mayNameSendOrigins(context.caller)
          )
            throw hostSendUntrusted();
          if (
            (params.mainHosted !== undefined ||
              params.mainClaims !== undefined ||
              params.saveOnly !== undefined ||
              params.pairedSender !== undefined) &&
            (context.caller.interfaceKind !== 'desktop' ||
              !context.caller.grants.includes('core.chat.ingest') ||
              !context.caller.grants.includes('core.chat.write'))
          )
            throw hostSendUntrusted();
          if (
            params.remoteBridge &&
            (!context.caller.grants.includes('core.chat.ingest') ||
              params.origin ||
              params.agentSend)
          )
            throw hostSendUntrusted();
          if (params.stagePrompt || params.remoteBridge) {
            if (
              context.caller.interfaceKind !== 'desktop' ||
              !context.caller.grants.includes('core.chat.ingest') ||
              !context.caller.grants.includes('core.chat.write')
            )
              throw hostSendUntrusted();
            if (
              !options.turnAttempts ||
              params.origin ||
              params.hostSend ||
              params.initiationSource ||
              (params.stagePrompt &&
                (params.steerTurnId || params.sendWhileRunning === 'steer'))
            )
              throw unavailable(
                'unserved',
                'A guarded prompt requires a standalone desktop launch.',
              );
          }
          if (!namesItsOwnSender(params, context)) throw hostSendUntrusted();
          assertHostAttachmentsTrusted(params, context.caller.grants);
          refuseUnservedSendFeatures(params);
          refuseUnserved(params);
          if (
            params.hostAttachments &&
            isWorkflowAssistantProject(params.scope.workspaceId)
          )
            assertWorkflowMessageFiles(params.hostAttachments);
          const proven = provenAgentSendOf(params);
          if (proven) readAgentSent(proven, params.messageId);
          assertAutomationDispatchServed(params);
          if (
            params.launchIntent &&
            !context.caller.grants.includes('core.chat.write')
          )
            throw chatTurnLaunchRefused('peer_required');
          readId(params.commandId, 'commandId');
          readId(params.chatId, 'chatId');
          readId(params.messageId, 'messageId');
          if (params.text.length > MAX_TEXT_LENGTH)
            throw invalid('text must be a bounded string.');
          if (params.origin?.turnTimerMessageId !== undefined)
            readId(params.origin.turnTimerMessageId, 'turnTimerMessageId');
          const allowed = await onlyModeOfResume(params);
          if (allowed !== undefined) throw resumeNarrowed(allowed);
          const fingerprint = sendRequestFingerprint(params);
          const sent = await once(params, fingerprint, () =>
            execute(params, fingerprint, context),
          );
          return provenAgentSendOf(params)
            ? sent
            : withoutSteeredLaunch(params, sent);
        },
      },
      streams: {},
    },
  });
  const keyed = options.commandFingerprints
    ? wrapChatModuleWithSharedCommandFingerprints(
        module,
        options.commandFingerprints,
      )
    : module;
  const sendInternal: DaemonChatInternalSend = async (request) => {
    requireDaemonWriter();
    if (!options.turnAttempts)
      throw unavailable(
        'execution_uncomposed',
        'An internal send needs turn launches, which are not composed on this daemon.',
      );
    const params: SendParams = {
      scope: {
        workspaceId: request.scope.projectId,
        worktreeId: request.scope.worktreeId,
      },
      chatId: request.chatId,
      commandId: request.commandId,
      messageId: request.messageId,
      text: request.text,
      launchIntent: request.retry.intent,
      ...(request.hostAttachments && {
        hostAttachments: request.hostAttachments,
      }),
      _meta: { idempotencyKey: request.commandId },
    };
    if (params.hostAttachments) {
      if (isWorkflowAssistantProject(request.scope.projectId))
        assertWorkflowMessageFiles(params.hostAttachments);
      else
        await assertHostAttachmentsReadable(
          options.fileRoots,
          request.scope,
          params.hostAttachments,
        );
    }
    readId(params.commandId, 'commandId');
    readId(params.chatId, 'chatId');
    readId(params.messageId, 'messageId');
    if (params.text.length > MAX_TEXT_LENGTH)
      throw invalid('text must be a bounded string.');
    const fingerprint = sendRequestFingerprint(params);
    return once(params, fingerprint, () =>
      execute(params, fingerprint, undefined, request.retry),
    );
  };
  options.bindInternalSend?.(sendInternal);
  const sendAsyncAnswer: DaemonChatAsyncAnswerSend = async (request) => {
    requireDaemonWriter();
    if (!options.turnAttempts)
      throw unavailable(
        'execution_uncomposed',
        'Answering an async question needs turn launches, which are not composed on this daemon.',
      );
    if (request.answers.length === 0)
      throw invalid('An answer needs at least one question.');
    if (request.pairedSender && !options.turnAttempts.mainHosted)
      throw unavailable(
        'execution_uncomposed',
        "A paired device's answer needs Electron main's claims, which are not composed on this daemon.",
      );
    if (
      request.agentSent &&
      (request.pairedSender || !options.turnAttempts.mainHosted)
    )
      throw unavailable(
        'execution_uncomposed',
        "An agent's answer needs Electron main's claims, which are not composed on this daemon.",
      );
    const params: SendParams = {
      scope: {
        workspaceId: request.scope.projectId,
        worktreeId: request.scope.worktreeId,
      },
      chatId: request.chatId,
      commandId: request.commandId,
      messageId: asyncAnswerMessageId(request.commandId),
      text: formatAsyncAnswers(request.answers),
      launchIntent: request.launchIntent,
      ...(request.pairedSender && {
        mainHosted: true as const,
        pairedSender: request.pairedSender,
      }),
      ...(request.agentSent && {
        ...(!request.agentStartsHere && { stagePrompt: true as const }),
        agentSend: { version: 1 as const, agentSent: request.agentSent },
      }),
      _meta: { idempotencyKey: request.commandId },
    };
    readId(params.commandId, 'commandId');
    readId(params.chatId, 'chatId');
    readId(params.messageId, 'messageId');
    if (params.text.length > MAX_TEXT_LENGTH)
      throw invalid('text must be a bounded string.');
    const fingerprint = sendRequestFingerprint(params);
    if (request.mainHosted) params.mainHosted = true;
    const answer: AsyncQuestionAnswer = {
      questionId: request.questionId,
      answers: request.answers,
      ...(request.expectedRevision !== undefined && {
        expectedRevision: request.expectedRevision,
      }),
      ...(request.admitted && { admitted: request.admitted }),
      ...(request.maySave && { maySave: request.maySave }),
    };
    const result = await once(params, fingerprint, () =>
      execute(params, fingerprint, undefined, undefined, answer),
    );
    if (result.launchReceipt)
      request.admitted?.(result.launchReceipt.attemptRef);
    return {
      result,
      ...(result.outcome === 'applied' &&
        answer.queued !== undefined && { queued: answer.queued }),
    };
  };
  options.bindAsyncAnswerSend?.(sendAsyncAnswer);
  const served = refuseUnprovenAgentSends(
    options.admit ? options.admit(keyed) : keyed,
  );
  return options.holdUserSends ? options.holdUserSends(served) : served;
}

function refuseUnprovenAgentSends(module: RuntimeModule): RuntimeModule {
  const send = module.handlers.instructions['core.chat.message.send'];
  if (!send) return module;
  return {
    ...module,
    handlers: {
      ...module.handlers,
      instructions: {
        ...module.handlers.instructions,
        'core.chat.message.send': async (
          params: unknown,
          context: CanopyHandlerContext,
        ): Promise<unknown> => {
          if (
            typeof params === 'object' &&
            params !== null &&
            'agentSend' in params &&
            params.agentSend !== undefined &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw agentSenderUnverifiable();
          if (
            typeof params === 'object' &&
            params !== null &&
            'writtenByPerson' in params &&
            params.writtenByPerson !== undefined &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw hostSendUntrusted();
          if (
            typeof params === 'object' &&
            params !== null &&
            'botModeOrigins' in params &&
            params.botModeOrigins !== undefined &&
            !mayNameSendOrigins(context.caller)
          )
            throw hostSendUntrusted();
          if (
            typeof params === 'object' &&
            params !== null &&
            (('mainHosted' in params && params.mainHosted !== undefined) ||
              ('mainClaims' in params && params.mainClaims !== undefined) ||
              ('saveOnly' in params && params.saveOnly !== undefined) ||
              ('pairedSender' in params &&
                params.pairedSender !== undefined)) &&
            !context.caller.grants.includes('core.chat.ingest')
          )
            throw hostSendUntrusted();
          if (
            typeof params === 'object' &&
            params !== null &&
            'hostSend' in params &&
            params.hostSend !== undefined &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw hostSendUntrusted();
          if (
            namedPlanFields(params).length > 0 &&
            !context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT)
          )
            throw planSenderUnverifiable();
          if (typeof params === 'object' && params !== null)
            assertHostAttachmentsTrusted(params, context.caller.grants);
          return await send(params, context);
        },
      },
    },
  };
}
