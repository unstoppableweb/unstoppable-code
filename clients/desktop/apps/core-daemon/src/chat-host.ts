import type { DaemonSavedScheduleReader } from './chat-automation-agent-schedule';
import { endUnstartedTurn, UNKNOWN_TURN_END } from './chat-unstarted-turn';
import { AgentAdmissionOwners } from './chat-agent-send-admission';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  createMainHostedOffers,
  withMainHostedClaims,
  withParkedClaimsWaiting,
} from './chat-turn-main-claims';
import {
  createBotChatReadsModule,
  BOT_CHAT_READS,
  readBotWorkEntryIds,
} from './chat-host-bot-reads';
import type {
  CanopyHandlerContext,
  CoreEventRecord,
  EventJournal,
  PlatformProcessInspection,
  RuntimeHealthCheck,
  RuntimeModule,
} from '@canopy/core-runtime';

import {
  CORE_AGENT_SUBAGENT_RUN_KIND,
  CORE_CHAT_TURN_RUN_KIND,
  CoreChatTurnRuns,
  CoreSubagentRuns,
  WORKER_AGENT_SUBAGENT_RUN,
  WORKER_AGENT_TURN_RUN,
  quitAgentHost,
  type AgentHostQuitResult,
  type InterruptedChatRecorder,
} from '@canopy/core-runtime/node/agent/turns';
import type {
  ChatQueueService,
  ChatQueueTerminalStatus,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  ChatStateV2Repository,
  type ChatStateV2RepositoryOptions,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatScopeKey,
  PinnedChatScopeKey,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import type {
  OperationDomain,
  OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { hasDaemonOperationLedger } from '@canopy/core-runtime/node/operations/daemon';
import type { DaemonPlanFileScope } from '@canopy/core-runtime/node/plans/plan-file-sync';
import { CanopyOperationError } from '@canopy/core-runtime';
import { evaluateStorageWrite } from '@canopy/core-runtime/storage';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';

import type {
  CreateDaemonAgentHost,
  DaemonAgentHost,
  DaemonAgentHostOptions,
} from './agent-host';
import { DAEMON_AGENT_HOST_SERVICE } from './agent-host-health';
import { daemonClaudeKeptSessions } from './agent-claude-kept-sessions';
import { subscribeDaemonChatCodexBackgroundWork } from './chat-codex-background-work';
import { hasPersonsCodexWork } from './chat-codex-left-work';
import {
  createDaemonChatBotGate,
  DAEMON_CHAT_QUEUE_HOLD_MS,
  type DaemonChatBotArchiveStates,
  type DaemonChatBotGate,
} from './chat-bot-archive-state';
import { serveDaemonChats } from './chat-host-served-chats';
import {
  createDaemonMemoryHold,
  type DaemonMemoryHold,
} from './chat-host-memory-hold';
import { createDaemonChatLiveSessions } from './chat-live-sessions';
import type { DaemonChatHandedOffRun } from './chat-turn-handoff';
import {
  createDaemonChatTurnLaunchModule,
  DAEMON_CHAT_TURN_LAUNCH_OPERATIONS,
  sentMessageState,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnAttemptsOptions,
} from './chat-turn-launch';
import { mayFreeClaudeTerminal } from './chat-turn-terminal';
import type { DaemonToolSignIns } from './chat-turn-tool-sign-in';
import {
  createDaemonChatTurnLaunchGuard,
  type DaemonChatTurnStarts,
} from './chat-turn-split-lock';
import {
  DAEMON_CHAT_ARCHIVE_OPERATIONS,
  type DaemonChatArchivePorts,
} from './chat-host-archive';
import {
  createDaemonChatTurnFrameSink,
  type DaemonChatTurnFrameSink,
} from './chat-host-frames';
import { CORE_SEARCH_INDEX_CHANGED_EVENT } from '@canopy/protocol/canopy-core';
import {
  ChatTurnLaunchAttemptsUnreadableError,
  ChatTurnLaunchAttemptsView,
  daemonChatScopeWithoutWorktreeRows,
  DaemonChatPortsInUseError,
  installDaemonChatHostPorts,
  readDaemonDelegationRecordMetadata,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { isDaemonQueuedAgentRow } from './chat-turn-launch-features';
import {
  createDaemonChatEvents,
  createDaemonChatEventsModule,
  DAEMON_CHAT_EVENTS_OPERATIONS,
  type DaemonChatEvents,
} from './chat-host-events';
import {
  createDaemonChatLifecycleModule,
  DAEMON_CHAT_LIFECYCLE_OPERATIONS,
} from './chat-host-lifecycle';
import { daemonUsageLimitedChats } from './agent-usage-limited-chats';
import type { DaemonChatPlanInstructionPort } from './chat-host-lifecycle-remote';
import type { DaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import type { DaemonPairedCreateHooks } from './chat-host-paired-create';
import type { DaemonPairedSettingsCheck } from './chat-host-paired-settings';
import {
  createDaemonInterruptedChatRecorder,
  createDaemonInterruptedChats,
  daemonWritesChats,
  endLostTerminalTurn,
  reconcileDaemonChatHostOnStart,
  reconcileDaemonChatScope,
  recoverMainHostedChats,
  retireReplacedOffer,
  type DaemonInterruptedChats,
  type LostClaudeTerminal,
  type LostTerminalTurnStatus,
  type SettleInterruptedChatsOptions,
} from './chat-host-reconcile';
import {
  awaitsCheckout,
  chatCheckoutState,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  createDaemonChatSessionModule,
  serveWorkflowRetries,
  DAEMON_CHAT_SESSION_OPERATIONS,
  type DaemonChatLiveSessions,
  type DaemonChatStopPressed,
  type DaemonChatTransientRetries,
} from './chat-host-sessions';
import { createDaemonChatRunningTurnReader } from './chat-host-running-turn';
import { notePersonStoppedTurn } from './chat-turn-person-stops';
import {
  createInputDeliveryModule,
  DAEMON_CHAT_INPUT_DELIVERY_OPERATIONS,
  inputDeliveryLeaseEnded,
  type TerminalOptions as InputDeliveryTerminalOptions,
} from './chat-host-input-delivery';
import {
  createRefusedWaits,
  withRefusedWaits,
  type RefusedWaits,
} from './chat-host-refused-waits';
import {
  isSentByPerson,
  type ChatQueueMemoryHoldPort,
  type SenderSelection,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  createWaitingChatStarter,
  withDispatchNotice,
  type DaemonDesktopOwnerPresence,
  type WaitingChat,
  type WaitingChatStarter,
  type WaitingChatStarterOptions,
} from './chat-host-start-waiting';
import {
  mainChecksAtClaim,
  needsMainsChecks,
  rowIsAgents,
  rowRootId,
  senderClaimCheck,
  senderRowHeld,
  storedSenderRowHold,
  usageLimitTurn,
  waitsOnItsSender,
} from './chat-queued-row-sender';
import {
  createTerminalPlanLeases,
  type DaemonTerminalPlanPort,
} from './chat-host-terminal-plan';
import { DAEMON_CHAT_REPOSITORY_OPTIONS } from './chat-host-repository-options';
import {
  createDaemonChatSelectionRewriteModule,
  DAEMON_CHAT_SELECTION_OPERATIONS,
} from './chat-host-selection-rewrite';
import { createDaemonChatSteer } from './chat-host-steer';
import type { DaemonChatPlanApprovals } from './chat-plan-approvals';
import { DelegationChatRoots } from '@canopy/core-runtime/node/agent/delegation-actor/chat-root';
import type { DaemonChatResetCheckoutsSeam } from './chat-host-reset';
import { createMcpRefRewriteModule } from './chat-host-mcp-refs';
import {
  createDaemonChatBotDecisionModule,
  DAEMON_CHAT_BOT_DECISION_OPERATIONS,
} from './chat-host-bot-decision';
import type { DaemonCopilotTurnAvailability } from './copilot-turn-availability';
import {
  createOrgMemoryModule,
  DAEMON_CHAT_ORG_MEMORY_OPERATIONS,
  type ReadOrgMemoryCustody,
} from './chat-host-org-memory';
import {
  createOwedHistoryModule,
  DAEMON_CHAT_OWED_HISTORY_OPERATIONS,
} from './chat-host-owed-history';
import {
  createDaemonChatProviderIngestModule,
  DAEMON_CHAT_PROVIDER_INGEST_OPERATIONS,
} from './chat-host-provider-ingest';
import {
  createDaemonChatIngestModule,
  DAEMON_CHAT_INGEST_OPERATIONS,
} from './chat-host-ingest';
import {
  createDaemonChatTurnOriginModule,
  DAEMON_CHAT_TURN_ORIGIN_OPERATIONS,
} from './chat-host-turn-origin';
import {
  createDaemonChatRemoteAnswerModule,
  DAEMON_CHAT_REMOTE_ANSWER_OPERATIONS,
} from './chat-host-remote-answer';
import {
  createDaemonChatApprovalReceiptModule,
  DAEMON_CHAT_APPROVAL_RECEIPT_OPERATIONS,
} from './chat-host-approval-receipt';
import {
  createDaemonChatSessionRuleModule,
  DAEMON_CHAT_SESSION_RULE_OPERATIONS,
} from './chat-host-session-rule';
import {
  createDaemonChatTerminalTranscriptModule,
  DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS,
} from './chat-host-terminal-transcript';
import {
  composeDaemonChatClaudeTerminals,
  DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_OPERATIONS,
} from './chat-host-claude-terminal-launch';
import {
  createDaemonChatQuestionWaits,
  type DaemonChatQuestionWaitsAdapter,
} from './chat-host-question-waits';
import {
  createDaemonChatLiveTurnModule,
  DAEMON_CHAT_LIVE_TURN_OPERATIONS,
  type DaemonChatQuestionWaits,
  type DaemonChatTurnResumeLauncher,
} from './chat-host-live-turns';
import {
  createDaemonChatMessagingModule,
  DAEMON_CHAT_MESSAGING_OPERATIONS,
  assertPairedAnswerMayCommit,
  asyncAnswerMessageId,
  type DaemonChatAsyncAnswerSend,
  type DaemonChatInternalSend,
} from './chat-host-messaging';
import {
  createDaemonChatTransientRetries,
  withDaemonRetryUserSends,
  type DaemonChatTransientRetryHost,
  type DaemonChatTransientRetryHostOptions,
} from './chat-host-transient-retry';
import {
  createDaemonChatCommandFingerprints,
  createDaemonChatQueueModule,
  createDaemonChatQueueService,
  QueueRecoveryError,
  DAEMON_CHAT_QUEUE_OPERATIONS,
  DAEMON_CHAT_QUEUE_QUERIES,
  type DaemonChatQueueExecutionSeam,
  type DaemonChatQueueHandle,
  type DaemonChatQueueServiceOptions,
  asyncAnswerOwner,
  cancelHostMessages,
  discardStoredScopeQueue,
  enqueueHostMessage,
  loadChatQueue,
  isHostDelivery,
  underOwnWorktreeId,
  withHostDeliveryChat,
  createStaleRetryClearing,
  withScopeLoadAdmissionRejection,
} from './chat-host-queue';
import {
  createDaemonChatQueueExecution,
  createDaemonChatTurnResumeLauncher,
  withDaemonAuthenticationPauses,
  withDaemonChatResumeOffers,
} from './chat-host-turn-bindings';
import {
  withChatScopeRecovery,
  type UnsettledChat,
} from './chat-host-recovery';
import { withArchivedContainerTranscripts } from './chat-host-archived-container-transcript';
import { settleStrandedInput } from './chat-host-stranded-input';
import {
  createDaemonChatInputHistory,
  type DaemonChatInputHistory,
} from './chat-input-history';
import type {
  DaemonChatMainHosted,
  MainHostedOutcome,
} from './chat-turn-main-hosted';
import {
  assertDerivedChatStorageConfined,
  createDaemonChatReadsModule,
  DAEMON_CHAT_READ_OPERATIONS,
} from './chat-host-reads';
import type { DaemonWorkflowAttachmentAccess } from './chat-host-workflow-owner';
import { endWaitingWorkflowRows } from './chat-host-workflow-rows';
import {
  runWorkflowScopeHostWork,
  serveWorkflowScopes,
  workflowScopeKind,
} from './chat-host-workflow-scopes';
import {
  createScheduledHolds,
  createStandingAtClaim,
  withScheduledStartCheck,
  type ScheduledStartCheck,
} from './chat-scheduled-holds';
import type {
  RunCanceledReader,
  ScheduledStanding,
  ScheduledStandingReader,
} from './chat-scheduled-standing';
import { createScheduledCancel } from './chat-scheduled-cancel';
import {
  createScheduledRestart,
  type ScheduledRestart,
} from './chat-scheduled-restart';
import {
  createScheduledChatSend,
  type ScheduledChatSend,
  type ScheduledChatSendRequest,
} from './chat-scheduled-send';
import type { VoiceSendPorts } from './voice-send';
import {
  createDaemonCliChatModule,
  DAEMON_CLI_CHAT_OPERATIONS,
  type DaemonCliChatOptions,
} from './cli-chat-host';
import {
  createDaemonVoiceModule,
  DAEMON_VOICE_OPERATIONS,
  type DaemonVoiceServices,
} from './voice-chat-host';
import {
  requireDaemonChatWriter,
  ChatScopeFenceRegistry,
  type ChatScopeFenceRegistryOptions,
  type ChatScopeQueueDeletion,
  ChatScopeQueueDiscardUncertainError,
  chatScopeDeletingError,
  chatScopeStorageIdentity,
  sameChatScope,
  createDaemonChatScopeModule,
  type DaemonChatScopeModuleOptions,
  discardScopeQueue,
  expireAdvisorScope,
  isDaemonChatWriter,
  isRetiringWorkEntry,
  DAEMON_CHAT_SCOPE_OPERATIONS,
  wrapChatModuleWithScopeAdmission,
} from './chat-host-scope';
import {
  createDaemonChatHostedTurnSettingsModule,
  DAEMON_CHAT_HOSTED_TURN_OPERATIONS,
} from './chat-host-hosted-turn-settings';
import {
  createDaemonChatPlanReviewListModule,
  DAEMON_CHAT_PLAN_REVIEW_LIST_OPERATIONS,
} from './chat-host-plan-review-list';
import {
  createDaemonChatContentReadsModule,
  DAEMON_CHAT_CONTENT_READ_OPERATIONS,
} from './chat-host-reads-content';
import {
  createDaemonChatStoredAttachmentsModule,
  DAEMON_CHAT_STORED_ATTACHMENT_OPERATIONS,
} from './chat-host-stored-attachments';
import { daemonBotStorageAuthority } from './chat-repository-port';
import { createDaemonDelegationTranscriptPort } from './chat-host-delegation-transcript-port';
import type { DaemonLiveShareQuotes } from './chat-live-share-quotes';
import {
  createDaemonChatSearchEngine,
  createDaemonChatSearchModule,
  DAEMON_CHAT_SEARCH_OPERATIONS,
  type DaemonChatSearchEngine,
} from './chat-host-search';
import {
  createDaemonChatLocalWorker,
  createRefusingDaemonAgentRunWorkers,
  recordRegisteredDomains,
  type CreateDaemonAgentRunWorkers,
  type DaemonAgentRunWorkers,
  type DaemonChatLocalWorker,
} from './chat-host-turns';
import {
  createDaemonChatTurnCancelModule,
  DAEMON_CHAT_TURN_CANCEL_OPERATIONS,
} from './chat-host-turn-cancel';
import { daemonTerminalPlanRules } from './chat-terminal-plan-rules';
import {
  checkDaemonChatWriterAuthority,
  type DaemonChatWriterAuthority,
} from './chat-writer-authority';
import type { DaemonChatTurnLimit } from './chat-turn-places';
import {
  createDaemonChatTurnOwnership,
  type DaemonChatTurnOwnership,
} from './chat-turn-ownership';
import { DAEMON_OPERATION_LEDGER_SERVICE } from './operation-ledger-health';
import { DAEMON_WORKER_STEER_PUBLISHED } from './chat-turn-frame-writer';
import {
  REPLY_TEXT_STOP_WAIT_MS,
  STOPPED_MESSAGE_WITHDRAW_WAIT_MS,
  stopWaitLimit,
} from './stop-wait-limit';
import type { TurnModelPolicyIsBlocked } from '@canopy/core-runtime/node/agent/turn-model-policy';

export interface DaemonChatHostSeams {
  readonly holdQueuedReply?: DaemonChatQueueServiceOptions['holdQueuedReply'];
  readonly closeAgents?: ChatScopeFenceRegistryOptions['closeAgents'];
  readonly removalSlots?: DaemonChatScopeModuleOptions['removalSlots'];
  readonly deletionReplayWaitMs?: DaemonChatScopeModuleOptions['deletionReplayWaitMs'];
  readonly readOrgMemoryCustody?: ReadOrgMemoryCustody;
  readonly terminalPlans?: DaemonTerminalPlanPort;
  readonly voice?: DaemonVoiceServices;
  readonly cliChatOwnership?: DaemonCliChatOptions['workOwnership'];
  readonly cliChatAnswers?: DaemonCliChatOptions['answersWithoutApp'];
  readonly voiceApprovalRevision?: (target: VoiceChatTarget) => number | null;
  readonly agentRuns: CreateDaemonAgentRunWorkers;
  readonly suspendDelegation?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['suspendDelegation'];
  readonly approvalRevision?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['approvalRevision'];
  readonly liveApprovalMode?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['liveApprovalMode'];
  readonly billedRun?: Parameters<typeof createDaemonChatSteer>[0]['billedRun'];
  readonly admitsBotSteer?: Parameters<
    typeof createDaemonChatSteer
  >[0]['admitsBotSteer'];
  readonly approvalDefault?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => Promise<string | undefined>;
  readonly workerSteering?: boolean;
  readonly interruptions: InterruptedChatRecorder;
  readonly reconciliation: 'on_start' | 'off';
  readonly interruptedChats?: DaemonInterruptedChats;
  readonly isLiveClaudeTerminal?: (sessionKey: string) => boolean;
  readonly searchSync?: 'on_start';
  readonly events?: EventJournal<CoreEventRecord>;
  readonly checkWriterAuthority?: () => Promise<DaemonChatWriterAuthority>;
  readonly repositoryOptions?: Partial<
    Pick<
      ChatStateV2RepositoryOptions,
      | 'enableFormat4'
      | 'deltaJournalOnBoundary'
      | 'deltaJournalIdleCheckpointMs'
      | 'deltaJournalIncrementalStreamMetadata'
      | 'now'
    >
  >;
  readonly onError?: (error: unknown, context: string) => void;
  readonly archive?: DaemonChatArchivePorts;
  readonly onScopeRemoved?: DaemonChatScopeModuleOptions['onScopeRemoved'];
  readonly modelChangeHooks?: DaemonChatModelChangeHooks;
  readonly pairedCreateHooks?: DaemonPairedCreateHooks;
  readonly pairedSettingsCheck?: DaemonPairedSettingsCheck;
  readonly pairedSettingsDeadlineMs?: number;
  readonly stoppedTurnLimitMs?: number;
  readonly questionWaits?: DaemonChatQuestionWaits;
  readonly launchResume?: DaemonChatTurnResumeLauncher;
  readonly liveSessions?: DaemonChatLiveSessions;
  readonly transientRetry?: DaemonChatTransientRetries;
  readonly autoRetryTransientErrors?: () => Promise<boolean>;
  readonly retrySignals?: (
    listener: Pick<
      DaemonChatTransientRetryHost,
      'ingest' | 'stopForwarded' | 'idle'
    >,
  ) => () => void;
  readonly transientRetryTiming?: Pick<
    DaemonChatTransientRetryHostOptions,
    'clock' | 'policy' | 'newUserMessageId'
  >;
  readonly resetCheckouts?: DaemonChatResetCheckoutsSeam;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly workflowAttachments?: DaemonWorkflowAttachmentAccess;
  readonly planInstruction?: DaemonChatPlanInstructionPort;
  readonly onTurnsCutOff?: (scope: DaemonPlanFileScope) => void;
  readonly turnStarts?: DaemonChatTurnStarts;
  readonly turnAttempts?: DaemonChatTurnAttempts;
  readonly turnAttemptsFrom?: (host: {
    readonly agentRecovery: NonNullable<
      DaemonChatTurnAttemptsOptions['agentRecovery']
    >;
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly ownership: DaemonChatTurnOwnership;
    readonly getTurns: () => CoreChatTurnRuns | undefined;
    readonly getLiveSessions: () => DaemonChatLiveSessions | undefined;
    readonly wakeQueue: NonNullable<DaemonChatTurnAttemptsOptions['wakeQueue']>;
    readonly holdForRestart: NonNullable<
      DaemonChatTurnAttemptsOptions['holdForRestart']
    >;
    readonly trackRun: (run: DaemonChatHandedOffRun) => boolean;
    readonly admitScope: NonNullable<
      DaemonChatTurnAttemptsOptions['admitScope']
    >;
    readonly scopeClosing: NonNullable<
      DaemonChatTurnAttemptsOptions['scopeClosing']
    >;
    readonly scheduledStanding: NonNullable<
      DaemonChatTurnAttemptsOptions['scheduledStanding']
    >;
    readonly botGate: DaemonChatBotGate | undefined;
    readonly chatScopeWithoutWorktreeRows: DaemonChatTurnAttemptsOptions['chatScopeWithoutWorktreeRows'];
    readonly interruptedChats?: DaemonInterruptedChats;
    readonly onError: (error: unknown, context: string) => void;
  }) => DaemonChatTurnAttempts;
  readonly botArchiveState?: DaemonChatBotArchiveStates;
  readonly copilotTurn?: DaemonCopilotTurnAvailability;
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  readonly savedSchedule?: DaemonSavedScheduleReader;
  readonly scheduledStanding?: ScheduledStandingReader;
  readonly scheduledRunCanceled?: RunCanceledReader;
  readonly planApprovals?: DaemonChatPlanApprovals;
  readonly isModelBlocked?: TurnModelPolicyIsBlocked;
  readonly desktopOwner?: DaemonDesktopOwnerPresence;
  readonly ownMemoryHold?: ChatQueueMemoryHoldPort;
  readonly turnLimit?: DaemonChatTurnLimit;
  readonly waitingStartTiming?: Pick<
    WaitingChatStarterOptions,
    'settleMs' | 'startsAtOnce'
  >;
  readonly toolSignIns?: Pick<
    DaemonToolSignIns,
    'bind' | 'recover' | 'signedIn' | 'idle'
  >;
}

export const DAEMON_CHAT_OWNER_UNAVAILABLE = 'core.chat.ownerUnavailable';

export const ownerUnavailableInterruptedChatRecorder: InterruptedChatRecorder =
  {
    record: () =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          code: DAEMON_CHAT_OWNER_UNAVAILABLE,
          message:
            'No chat owner channel is connected, so the interrupted chats were not recorded.',
          retry: { kind: 'never' },
        }),
      ),
  };

export const DAEMON_CHAT_REPOSITORY_INTERRUPTIONS: InterruptedChatRecorder = {
  record: (turns) => ownerUnavailableInterruptedChatRecorder.record(turns),
};

export const DAEMON_CHAT_HOST_SEAMS: DaemonChatHostSeams = {
  agentRuns: createRefusingDaemonAgentRunWorkers,
  interruptions: DAEMON_CHAT_REPOSITORY_INTERRUPTIONS,
  reconciliation: 'on_start',
};

export const DAEMON_CHAT_HOST_UNAVAILABLE_REASONS = [
  'chat_state_not_composed',
  'reconciliation_unavailable',
  'chat_ports_in_use',
  'peer_chat_writer',
] as const;

export type DaemonChatHostUnavailableReason =
  (typeof DAEMON_CHAT_HOST_UNAVAILABLE_REASONS)[number];

const MESSAGES: Record<DaemonChatHostUnavailableReason, string> = {
  chat_state_not_composed:
    'The chat host has not started yet and serves no chat operations.',
  reconciliation_unavailable:
    'The chat host is set to reconcile interrupted turns at start, which is not yet served, so it composed nothing.',
  chat_ports_in_use:
    'Another daemon in this process holds the chat host ports, so this chat host composed nothing.',
  peer_chat_writer:
    'Another live process on this data root may still write chats, so this chat host composed nothing.',
};

export const DAEMON_CHAT_HOST_SERVED_KINDS: readonly string[] = [
  CORE_AGENT_SUBAGENT_RUN_KIND,
  CORE_CHAT_TURN_RUN_KIND,
  WORKER_AGENT_SUBAGENT_RUN,
  WORKER_AGENT_TURN_RUN,
].sort();

export const DAEMON_CHAT_HOST_SERVED: readonly string[] = [
  ...DAEMON_CHAT_HOST_SERVED_KINDS,
  ...DAEMON_CHAT_ARCHIVE_OPERATIONS,
  ...DAEMON_CHAT_LIFECYCLE_OPERATIONS,
  ...DAEMON_CHAT_LIVE_TURN_OPERATIONS,
  ...DAEMON_CHAT_MESSAGING_OPERATIONS,
  ...DAEMON_CHAT_QUEUE_OPERATIONS,
  ...DAEMON_CHAT_QUEUE_QUERIES,
  ...BOT_CHAT_READS,
  ...DAEMON_CHAT_READ_OPERATIONS,
  ...DAEMON_CHAT_CONTENT_READ_OPERATIONS,
  ...DAEMON_CHAT_HOSTED_TURN_OPERATIONS,
  ...DAEMON_CHAT_STORED_ATTACHMENT_OPERATIONS,
  ...DAEMON_CHAT_PLAN_REVIEW_LIST_OPERATIONS,
  ...DAEMON_CHAT_SEARCH_OPERATIONS,
  ...DAEMON_CHAT_SCOPE_OPERATIONS,
  ...DAEMON_CHAT_SELECTION_OPERATIONS,
  ...DAEMON_CHAT_SESSION_OPERATIONS,
  ...DAEMON_CHAT_BOT_DECISION_OPERATIONS,
  'core.catalog.mcpServer.refs.rewriteScope',
  ...DAEMON_CHAT_ORG_MEMORY_OPERATIONS,
  ...DAEMON_CHAT_OWED_HISTORY_OPERATIONS,
  ...DAEMON_CHAT_PROVIDER_INGEST_OPERATIONS,
  ...DAEMON_CHAT_INGEST_OPERATIONS,
  ...DAEMON_CHAT_TURN_ORIGIN_OPERATIONS,
  ...DAEMON_CHAT_SESSION_RULE_OPERATIONS,
  ...DAEMON_CHAT_APPROVAL_RECEIPT_OPERATIONS,
  ...DAEMON_CHAT_INPUT_DELIVERY_OPERATIONS,
  ...DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS,
  ...DAEMON_CHAT_REMOTE_ANSWER_OPERATIONS,
  ...DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_OPERATIONS,
  ...DAEMON_CHAT_TURN_CANCEL_OPERATIONS,
  ...DAEMON_CHAT_TURN_LAUNCH_OPERATIONS,
  ...DAEMON_CHAT_EVENTS_OPERATIONS,
  ...DAEMON_VOICE_OPERATIONS,
  ...DAEMON_CLI_CHAT_OPERATIONS,
].sort();

interface ComposedChatHost {
  readonly turns: CoreChatTurnRuns;
  readonly subagents: CoreSubagentRuns;
  readonly localWorker: DaemonChatLocalWorker;
  readonly workers: DaemonAgentRunWorkers;
  readonly frames: DaemonChatTurnFrameSink;
  readonly repository: ChatStateV2Repository;
  readonly fences: ChatScopeFenceRegistry;
  readonly queue: DaemonChatQueueHandle;
  readonly search: DaemonChatSearchEngine;
  readonly events: DaemonChatEvents;
  readonly unsubscribeChildSearch: () => void;
  readonly releasePorts: () => void;
  readonly settleOptions: (
    scope: ChatScopeKey,
  ) => SettleInterruptedChatsOptions;
}

const composedOn = new WeakSet<OperationServicePort>();

const LIVE_REMOTE_ROWS_KEPT = 4_096;

const QUIT_REQUESTED_BY = DAEMON_AGENT_HOST_SERVICE;

function assertSameStorage(
  scope: { readonly projectId: string; readonly worktreeId: string },
  storageIdentity: string,
): void {
  if (chatScopeStorageIdentity(scope) !== storageIdentity)
    throw new Error('The chat scope no longer resolves to its fenced storage');
}

type AdmissionTarget = ChatScopeKey & { chatId: string };

function compose(
  options: DaemonAgentHostOptions,
  seams: DaemonChatHostSeams,
  onError: (error: unknown, context: string) => void,
  releasePorts: () => void,
  cancelAdmissions: (matches: (target: AdmissionTarget) => boolean) => void,
  ownership: DaemonChatTurnOwnership | undefined,
  execution?: DaemonChatQueueExecutionSeam,
  steer?: DaemonChatQueueServiceOptions['steer'],
  isDelegationDeliveryActive?: DaemonChatQueueServiceOptions['isDelegationDeliveryActive'],
  retries?: DaemonChatTransientRetryHost,
  closed: () => boolean = () => false,
  attempts?: Pick<
    DaemonChatTurnAttempts,
    'startedHere' | 'handingOff' | 'hasStartingTurn'
  >,
  isLiveRemoteRow?: DaemonChatQueueServiceOptions['isLiveRemoteRow'],
  mainHosted?: {
    readonly turns: DaemonChatMainHosted;
    readonly rowChanged?: DaemonChatQueueServiceOptions['onMainRowChanged'];
    readonly rowParked?: DaemonChatQueueServiceOptions['onExternalRetryParked'];
    readonly refusedRows?: Pick<RefusedWaits, 'waits' | 'held' | 'stopped'>;
    readonly inputHistory?: Pick<DaemonChatInputHistory, 'committed' | 'found'>;
  },
  memoryHold?: DaemonMemoryHold,
): ComposedChatHost {
  const { operations } = options;
  const botGate = createDaemonChatBotGate(seams.botArchiveState);
  if (composedOn.has(operations))
    throw new Error(
      `Service ${DAEMON_AGENT_HOST_SERVICE} failed to start: a chat host already runs on this operation service.`,
    );
  const searchRef: { current: DaemonChatSearchEngine | null } = {
    current: null,
  };
  const steersLeft = new Map<string, ReadonlySet<string>>();
  const events = createDaemonChatEvents({ onError });
  const queueRef: { current: ChatQueueService | null } = { current: null };
  const runs: { current: CoreChatTurnRuns | null } = { current: null };
  const isOwnAttempt = (attemptRef: string): boolean =>
    attempts?.startedHere?.().has(attemptRef) === true;
  const settleOptions = (
    scope: ChatScopeKey,
  ): SettleInterruptedChatsOptions => ({
    isLive: (chatId) =>
      ownership?.state?.({ ...scope, chatId })?.current !== undefined ||
      runs.current
        ?.liveScopesForChat(chatId)
        .some(
          ({ workspaceId, worktreeId }) =>
            workspaceId === scope.projectId && worktreeId === scope.worktreeId,
        ) === true,
    isOwnAttempt,
    isHandingOff: (attemptRef) => attempts?.handingOff?.(attemptRef) !== false,
    ...(mainHosted && { mainMayHost: true }),
    ...(seams.interruptedChats && { interruptedChats: seams.interruptedChats }),
    ...(seams.isLiveClaudeTerminal && {
      isLiveTerminal: seams.isLiveClaudeTerminal,
    }),
    onError,
  });
  const settlesOwnTurns = seams.reconciliation === 'on_start';
  const repository = withChatScopeRecovery(
    new ChatStateV2Repository({
      now: seams.repositoryOptions?.now,
      prepareTabCreation: seams.archive?.prepareTabCreation,
      enableFormat4:
        seams.repositoryOptions?.enableFormat4 ??
        DAEMON_CHAT_REPOSITORY_OPTIONS.enableFormat4,
      deltaJournalIncrementalStreamMetadata:
        seams.repositoryOptions?.deltaJournalIncrementalStreamMetadata ??
        DAEMON_CHAT_REPOSITORY_OPTIONS.deltaJournalIncrementalStreamMetadata,
      deltaJournalOnBoundary: seams.repositoryOptions?.deltaJournalOnBoundary,
      deltaJournalIdleCheckpointMs:
        seams.repositoryOptions?.deltaJournalIdleCheckpointMs,
      delegationReadMetadata: readDaemonDelegationRecordMetadata,
      format4Promotion: (): boolean => false,
      isRetiringWorkEntry: (scope): Promise<boolean> =>
        isRetiringWorkEntry(options.canonicalDataRoot, scope),
      hasLiveDependency: (scope): boolean =>
        (queueRef.current?.getWorktreeSnapshots(
          scope.projectId,
          underOwnWorktreeId(scope).worktreeId,
        ).length ?? 0) > 0,
      writerPrincipal: 'daemon',
      ownershipRows: options.ownership,
      onCommit: (commit): void => {
        const kept = new Set(
          commit.record.mutations.flatMap((mutation) =>
            mutation.type === 'tab.created' ? [mutation.tab.id] : [],
          ),
        );
        for (const mutation of commit.record.mutations)
          if (mutation.type === 'tab.removed' && !kept.has(mutation.tabId)) {
            const { worktreeId } = underOwnWorktreeId(commit);
            cancelAdmissions(
              (target) =>
                target.projectId === commit.projectId &&
                target.worktreeId === worktreeId &&
                target.chatId === mutation.tabId,
            );
            queueRef.current?.forgetAuthenticationPause({
              projectId: commit.projectId,
              worktreeId,
              chatId: mutation.tabId,
            });
          }
        if (retries)
          for (const mutation of commit.record.mutations)
            if (mutation.type === 'tab.removed')
              retries.cancel({
                projectId: commit.projectId,
                worktreeId: commit.worktreeId,
                chatId: mutation.tabId,
                reason: 'tab-removed',
              });
        for (const mutation of commit.record.mutations) {
          if (
            mutation.type !== 'tab.metadata_patched' ||
            !(
              'approvalMode' in mutation.patch ||
              'sessionApprovalRules' in mutation.patch
            )
          )
            continue;
          const target = underOwnWorktreeId({
            projectId: commit.projectId,
            worktreeId: commit.worktreeId,
            chatId: mutation.tabId,
          });
          queueRef.current?.wakeLaunchWaits('approval_unavailable', target);
          queueRef.current?.wakeLaunchWaits('voice_approval', target);
        }
        for (const mutation of commit.record.mutations)
          if (
            mutation.type === 'tab.metadata_patched' &&
            mayFreeClaudeTerminal(mutation.patch)
          ) {
            const target = underOwnWorktreeId({
              projectId: commit.projectId,
              worktreeId: commit.worktreeId,
              chatId: mutation.tabId,
            });
            queueRef.current?.wakeLaunchWaits('terminal_view', target);
            queueRef.current?.wakeLaunchWaits('terminal_turn', target);
          }
        void searchRef.current?.indexCommit(commit);
        mainHosted?.inputHistory?.committed(commit);
        events.publish(commit);
      },
    }),
    daemonWritesChats(options.ownership) && (mainHosted || settlesOwnTurns)
      ? {
          dataRoot: options.canonicalDataRoot,
          ownership: options.ownership,
          fences: (): ChatScopeFenceRegistry => fences,
          closed,
          onError,
          recover: async (
            plain,
            scope,
            only,
            giveUp,
          ): Promise<ReadonlyMap<string, UnsettledChat>> => {
            const unsettled = new Map<string, UnsettledChat>();
            const note = (
              chatId: string,
              { fenced, undecided }: UnsettledChat,
            ): void => {
              const before = unsettled.get(chatId);
              unsettled.set(chatId, {
                fenced: fenced || before?.fenced === true,
                undecided: undecided || before?.undecided === true,
              });
            };
            if (mainHosted) {
              try {
                await recoverMainHostedChats(mainHosted.turns, plain, scope, {
                  isOwnAttempt,
                  onError,
                  onUnsettled: note,
                  ...(only && { only }),
                  ...(giveUp && { giveUp }),
                });
                const key = chatScopeStorageIdentity(scope);
                const left = steersLeft.get(key);
                if (!only || left?.size)
                  await settleStrandedInput(
                    plain,
                    scope,
                    mainHosted.turns.offersServed !== false,
                    {
                      settles: (chatId) =>
                        !unsettled.has(chatId) &&
                        (!only ||
                          (only.has(chatId) && left?.has(chatId) === true)),
                      onUnsettled: (chatId, error) => {
                        onError(
                          error,
                          `chat-host:interrupted-turn:steers-unsettled:${chatId}`,
                        );
                        note(chatId, { fenced: true, undecided: false });
                      },
                      onUnsure: (chatId) =>
                        mainHosted.inputHistory?.found({ ...scope, chatId }),
                    },
                  );
                steersLeft.set(
                  key,
                  new Set(
                    [...unsettled.keys()].filter(
                      (chatId) => !only || left?.has(chatId) === true,
                    ),
                  ),
                );
              } catch (error) {
                if (!(error instanceof ChatTurnLaunchAttemptsUnreadableError))
                  throw error;
                onError(error, 'chat-host:main-turns:attempts-unreadable');
              }
            }
            const now = (seams.repositoryOptions?.now ?? Date.now)();
            const settle: SettleInterruptedChatsOptions = {
              ...settleOptions(scope),
              ...(only && { only }),
              ...(giveUp && { giveUp }),
              onUnsettled: note,
            };
            if (
              settlesOwnTurns &&
              (await reconcileDaemonChatScope(plain, scope, now, settle)) > 0
            )
              seams.onTurnsCutOff?.(underOwnWorktreeId(scope));
            if (workflowScopeKind(scope) === 'assistant')
              await endWaitingWorkflowRows(plain, scope, now, settle);
            return unsettled;
          },
        }
      : undefined,
  );
  const search = createDaemonChatSearchEngine({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => repository,
    isScopeFenced: (scope) => fences.isFenced(scope),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    customBotProjectIds: () =>
      daemonBotStorageAuthority(
        options.canonicalDataRoot,
      ).customBotProjectIds(),
    onIndexChanged: (indexRevision) =>
      seams.events?.append({
        name: CORE_SEARCH_INDEX_CHANGED_EVENT,
        scope: {},
        occurredAt: new Date().toISOString(),
        payload: { indexRevision },
      }),
  });
  searchRef.current = search;
  void search
    .purgeLegacyIndex()
    .catch((error: unknown) => onError(error, 'chat-host:legacy-search-purge'));
  const scheduledHolds = createScheduledHolds(seams.desktopOwner);
  const queue = createDaemonChatQueueService({
    ...(memoryHold && { memoryHold }),
    ...(mainHosted && { offersServed: mainHosted.turns.offersServed }),
    ...(mainHosted && {
      selectAfterSenderHold: (
        target,
        rows,
      ): Promise<SenderSelection | undefined> | undefined => {
        const [head] = rows;
        if (!head || !waitsOnItsSender(head.request)) return undefined;
        const { offersServed } = mainHosted.turns;
        const { refusedRows } = mainHosted;
        const refused = refusedRows?.waits(head.id) === true;
        const alone = scheduledHolds.covers(target, head);
        if (!offersServed && !refused && !alone && !rowIsAgents(head.request))
          return undefined;
        if (
          offersServed &&
          rowIsAgents(head.request) &&
          !seams.desktopOwner?.subscribed()
        )
          return Promise.resolve({ retry: true });
        const { projectId, worktreeId, chatId } = target;
        const place = {
          dataRoot: options.canonicalDataRoot,
          projectId,
          worktreeId,
        };
        const time = seams.repositoryOptions?.now ?? Date.now;
        const saved = async (): Promise<
          ChatTurnLaunchAttemptRecord | undefined
        > =>
          new ChatTurnLaunchAttemptsView(
            await repository.getTurnLaunchAttempts({ projectId, worktreeId }),
            0,
          ).forMessage(chatId, head.request.userMessageId);
        const select = async (): Promise<SenderSelection | undefined> => {
          const record = rowIsAgents(head.request) ? await saved() : undefined;
          const agentRow =
            record?.queueEntryId === head.id &&
            isDaemonQueuedAgentRow(record, target);
          if (!offersServed && !refused && !alone && !agentRow)
            return undefined;
          const state = await repository.getState(
            { projectId, worktreeId },
            { chatIds: [chatId] },
          );
          const passes = await usageLimitTurn(
            place,
            state,
            chatId,
            rows,
            time(),
            offersServed,
          );
          if (passes && 'rowId' in passes) {
            const at = rows.findIndex(({ id }) => id === passes.rowId);
            const row = rows[at];
            return (
              row && {
                rowId: row.id,
                mayClaim: senderClaimCheck({
                  place,
                  chatId,
                  row,
                  passed: rows.slice(0, at),
                  now: time,
                }),
              }
            );
          }
          const waitsForChat = agentRow && { heldByChat: true as const };
          if (passes) return { ...passes, ...waitsForChat };
          const checkedHere = async (): Promise<boolean> => {
            if (
              agentRow ||
              !needsMainsChecks(head.request) ||
              mainChecksAtClaim(head.request)
            )
              return true;
            return !needsMainsChecks(head.request, rowRootId(await saved()));
          };
          const runsHere =
            (await checkedHere()) &&
            Reflect.get(head, 'runNowGrant') === undefined;
          if (!refused && !runsHere) return undefined;
          const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
          if (
            !tab ||
            (await senderRowHeld(place, state, tab, head.request, time(), true))
          )
            return { retry: true, ...waitsForChat };
          return {
            rowId: head.id,
            mayClaim: senderClaimCheck({
              place,
              chatId,
              row: head,
              passed: [],
              now: time,
            }),
          };
        };
        return select()
          .catch((error: unknown) => {
            onError(error, 'chat-host:sender-hold');
            return { retry: true };
          })
          .then((selected) => {
            if (alone) scheduledHolds.note(target, head, selected);
            if (!refused) return selected;
            const waits = selected !== undefined && 'retry' in selected;
            if (waits || selected?.rowId !== head.id)
              refusedRows?.held(head.id);
            return waits ? { retry: false } : selected;
          });
      },
    }),
    ...(mainHosted?.refusedRows && {
      isRefusedRow: (rowId: string): boolean =>
        mainHosted.refusedRows?.waits(rowId) === true ||
        scheduledHolds.holds(rowId),
      onStoppedRestore: mainHosted.refusedRows.stopped,
    }),
    ...(mainHosted?.rowChanged && { onMainRowChanged: mainHosted.rowChanged }),
    ...(mainHosted?.rowParked && {
      onExternalRetryParked: mainHosted.rowParked,
    }),
    repository,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    ...(ownership && { ownership: ownership.port }),
    onRowsChanged: () => ownership?.turnPlaces?.queueChanged(),
    ...(execution && { execution }),
    ...(steer && { steer }),
    ...(isLiveRemoteRow && { isLiveRemoteRow }),
    hasNativeBackgroundWork: (target) =>
      daemonClaudeKeptSessions().hasLiveWork(target) ||
      hasPersonsCodexWork(target),
    ...(isDelegationDeliveryActive && {
      isDelegationDeliveryActive,
      holdsHostDelivery: isHostDelivery,
    }),
    holdQueuedReply: seams.holdQueuedReply,
    drainHoldMs: async (target): Promise<number | 'stopped' | undefined> => {
      if (
        fences.isFenced(target) ||
        daemonClaudeKeptSessions().opensInputAnswer(target)
      )
        return DAEMON_CHAT_QUEUE_HOLD_MS;
      const delay = await botGate?.queueHoldMs(target.projectId);
      if (delay !== undefined) return delay;
      const { projectId, worktreeId, chatId } = target;
      try {
        const state = await repository.getState(
          { projectId, worktreeId },
          { chatIds: [chatId] },
        );
        if (state.runtimeByChatId[chatId]?.status === 'cancelled')
          return 'stopped';
        const turnStarts = attempts?.hasStartingTurn?.({
          scope: { projectId, worktreeId },
          chatId,
        });
        return turnStarts === true ||
          daemonClaudeKeptSessions().wakeRunning(target)
          ? DAEMON_CHAT_QUEUE_HOLD_MS
          : undefined;
      } catch (error) {
        onError(error, 'chat-host:queue-stop');
        return DAEMON_CHAT_QUEUE_HOLD_MS;
      }
    },
  });
  queueRef.current = queue.service;
  const unsubscribeChildSearchDirty = repository.subscribeChildSearchDirty(
    (event) => {
      void search.indexChildSearchDirty(event);
    },
  );
  const workChanged = (
    caller: Parameters<typeof hasPersonsCodexWork>[0],
  ): void => {
    const chat = underOwnWorktreeId(caller);
    queue.service.onNativeBackgroundWorkChanged(
      `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`,
    );
  };
  const unsubscribeBusy = daemonClaudeKeptSessions().onBusyChange(workChanged);
  const unsubscribeCodexWork = subscribeDaemonChatCodexBackgroundWork(
    (changed) => {
      if (!changed) return;
      const { workspaceId: projectId, worktreeId, chatId } = changed;
      const chat = underOwnWorktreeId({ projectId, worktreeId, chatId });
      const shown = queue.service
        .getWorktreeSnapshots(chat.projectId, chat.worktreeId)
        .find((each) => each.chatId === chatId);
      for (const { id, waitingReason } of shown?.queue ?? [])
        if (waitingReason === 'background_work')
          queue.service.releaseBackgroundWorkHold(chat, id);
      workChanged(chat);
    },
  );
  const unsubscribeChildSearch = (): void => {
    unsubscribeChildSearchDirty();
    unsubscribeBusy();
    unsubscribeCodexWork();
  };
  const frames = createDaemonChatTurnFrameSink({
    ...(seams.events && { journal: seams.events }),
  });
  const fences = new ChatScopeFenceRegistry({
    ...(seams.closeAgents && { closeAgents: seams.closeAgents }),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    storageIdentity: chatScopeStorageIdentity,
    queueDeletion: (scope, storageIdentity): ChatScopeQueueDeletion => {
      const aliases = new Set([scope.worktreeId]);
      for (const worktreeId of queue.service.worktreeIdsWithEntries(
        scope.projectId,
      )) {
        let identity: string | undefined;
        try {
          identity = chatScopeStorageIdentity({
            projectId: scope.projectId,
            worktreeId,
          });
        } catch {
          identity = undefined;
        }
        if (identity === storageIdentity) aliases.add(worktreeId);
      }
      const deletions = [...aliases].map((worktreeId) =>
        queue.service.beginWorktreeDeletion(scope.projectId, worktreeId),
      );
      const deletion = {
        commit: (): void => {
          cancelAdmissions(
            (target) =>
              target.projectId === scope.projectId &&
              aliases.has(target.worktreeId),
          );
          retries?.cancelMatching(
            (target) =>
              target.projectId === scope.projectId &&
              aliases.has(target.worktreeId),
            'scope-deleted',
          );
          deletions.forEach((each) => each.commit());
        },
        rollback: (): void => deletions.forEach((each) => each.rollback()),
      };
      return {
        commit: async ({ chatsRemoved }): Promise<void> => {
          if (!chatsRemoved) {
            let written = false;
            try {
              const pinned: PinnedChatScopeKey = {
                ...scope,
                storageDirectory: storageIdentity,
              };
              await discardStoredScopeQueue(
                repository,
                pinned,
                () => {
                  written = true;
                },
                () => assertSameStorage(scope, storageIdentity),
              );
              assertSameStorage(scope, storageIdentity);
            } catch (error) {
              if (!written) {
                deletion.rollback();
                throw error;
              }
              deletion.commit();
              throw new ChatScopeQueueDiscardUncertainError(error);
            }
          }
          deletion.commit();
        },
        rollback: (): void => deletion.rollback(),
      };
    },
  });
  const workers = seams.agentRuns(options, { frames });
  const registered: OperationDomain[] = [];
  const registering = recordRegisteredDomains(operations, registered);
  let localWorker: DaemonChatLocalWorker | undefined;
  let turns: CoreChatTurnRuns;
  let subagents: CoreSubagentRuns;
  try {
    localWorker = createDaemonChatLocalWorker({
      operations: registering,
      workers,
      sinkFor: (turnRunId) => runs.current?.sinkFor(turnRunId) ?? null,
    });
    turns = new CoreChatTurnRuns({
      operations: registering,
      localWorker: localWorker.execution,
      onError,
    });
    const beginTurn = turns.begin.bind(turns);
    const engine = turns;
    turns.begin = (request, runOptions): ReturnType<typeof beginTurn> =>
      fences.admitTurn(
        {
          projectId: request.params.scope.workspaceId,
          worktreeId: request.params.scope.worktreeId,
        },
        () => beginTurn(request, runOptions),
        {
          chatId: request.params.scope.chatId,
          stop: (run) =>
            engine.control(
              run.ref.turnRunId,
              { kind: 'interrupt' },
              `chat-scope-teardown:${run.ref.turnRunId}`,
            ),
        },
      );
    runs.current = turns;
    subagents = new CoreSubagentRuns({
      operations: registering,
      localWorker: localWorker.execution,
      onError,
    });
  } catch (error) {
    events.close();
    unsubscribeChildSearch();
    queue.dispose();
    void search.close().catch(() => undefined);
    void localWorker?.close().catch(() => undefined);
    for (const domain of registered) operations.releaseDomain?.(domain);
    throw error;
  }
  composedOn.add(operations);
  return {
    turns,
    subagents,
    localWorker,
    workers,
    frames,
    repository,
    fences,
    queue,
    search,
    events,
    unsubscribeChildSearch,
    releasePorts,
    settleOptions,
  };
}

export interface DaemonChatHostRuns {
  readonly turns: CoreChatTurnRuns;
  readonly subagents: CoreSubagentRuns;
  readonly frames: DaemonChatTurnFrameSink;
}

export interface DaemonChatHost extends DaemonAgentHost {
  runs(): DaemonChatHostRuns | undefined;
  repository(): ChatStateV2Repository | undefined;
  queue(): ChatQueueService | undefined;
  search(): DaemonChatSearchEngine | undefined;
  delegationTranscriptPort(
    scope: ChatScopeKey,
  ): DelegationTranscriptPort | undefined;
  readonly delegationRoots: DelegationChatRoots;
  endLostTerminalTurn(
    scope: ChatScopeKey,
    lost: LostClaudeTerminal,
  ): Promise<LostTerminalTurnStatus>;
}

function queueTerminalStatus(
  outcome: MainHostedOutcome,
): ChatQueueTerminalStatus {
  if (outcome === 'completed') return 'complete';
  return outcome === 'cancelled' ? 'cancelled' : 'error';
}

function endQueueTurn(
  queue: ChatQueueService | undefined,
  target: Parameters<ChatQueueService['onTurnTerminal']>[0],
  messageId: string,
  outcome: MainHostedOutcome,
  creditRefused = false,
): void {
  const status = queueTerminalStatus(outcome);
  if (creditRefused)
    queue?.onTurnTerminal(target, status, messageId, 'insufficient_credits');
  else queue?.onTurnTerminal(target, status, messageId);
}

export function composeDaemonChatHost(
  options: DaemonAgentHostOptions,
  seams: DaemonChatHostSeams = DAEMON_CHAT_HOST_SEAMS,
): DaemonChatHost {
  let host: ComposedChatHost | undefined;
  let refused: DaemonChatHostUnavailableReason | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let stopped = false;
  let stopSignal: AbortSignal | undefined;
  let failures = 0;
  let quit: AgentHostQuitResult | undefined;
  const liveRemoteRows = new Set<string>();
  const noteLiveRemoteRow = (rowId: string): void => {
    liveRemoteRows.add(rowId);
    for (const oldest of liveRemoteRows) {
      if (liveRemoteRows.size <= LIVE_REMOTE_ROWS_KEPT) break;
      liveRemoteRows.delete(oldest);
    }
  };
  const resumes = new StoppedTurnResumeService();
  const launchGuard = createDaemonChatTurnLaunchGuard({
    dataRoot: options.canonicalDataRoot,
    getQueue: () => (stopped ? undefined : host?.queue.service),
    ...(seams.turnStarts && { turnStarts: seams.turnStarts }),
    onError: (error, context) => seams.onError?.(error, context),
    sameScope: sameChatScope,
  });
  const onError = (error: unknown, context: string): void => {
    failures += 1;
    seams.onError?.(error, context);
  };
  const memoryHold = createDaemonMemoryHold(onError, seams.ownMemoryHold);
  const ownership =
    seams.turnAttempts || !seams.turnAttemptsFrom
      ? undefined
      : createDaemonChatTurnOwnership({
          getRepository: () => (stopped ? undefined : host?.repository),
          admitLaunch: (scope, run) =>
            launchGuard.admitLaunch(scope, () => admitFoundScope(scope, run)),
          onCreditRefusedEnd: (scope, messageId) => {
            if (stopped || rootsClosing) return;
            const queue = host?.queue.service;
            const target = underOwnWorktreeId(scope);
            if (messageId === undefined) queue?.noteDirectTurnRefused(target);
            else endQueueTurn(queue, target, messageId, 'failed', true);
          },
          onDirectCompletedEnd: (scope) => {
            if (!stopped && !rootsClosing)
              host?.queue.service.noteDirectTurnCompleted(
                underOwnWorktreeId(scope),
              );
          },
          ...(seams.turnLimit && { turnLimit: seams.turnLimit }),
          wakeTurnLimitWaits: () => {
            if (!stopped && !rootsClosing)
              host?.queue.service.wakeLaunchWaits('turn_limit');
          },
          stillQueued: ({ scope, chatId, messageId }) =>
            host?.queue.service.holdsMessage(
              { ...underOwnWorktreeId(scope), chatId },
              messageId,
            ) !== false,
          onError,
        });
  const botGate = createDaemonChatBotGate(seams.botArchiveState);
  const handedOff = new Map<string, DaemonChatHandedOffRun>();
  const trackRun = (run: DaemonChatHandedOffRun): boolean => {
    const { key, turnRunId, settled, withdraw } = run;
    const tracked =
      getFences()?.trackTurn(key.scope, {
        chatId: key.chatId,
        settled,
        ...(withdraw && { withdraw }),
        stop: () =>
          withdraw?.() === true ||
          composedAttempts?.stopQueued(key, `chat-scope-teardown:${turnRunId}`),
      }) === true;
    if (!tracked) return false;
    handedOff.set(turnRunId, run);
    void settled.then(() => handedOff.delete(turnRunId));
    return true;
  };
  const composedAttempts: DaemonChatTurnAttempts | undefined =
    seams.turnAttempts ??
    (ownership &&
      seams.turnAttemptsFrom?.({
        agentRecovery: {
          dataRoot: options.canonicalDataRoot,
          subscribed: () =>
            !stopped && seams.desktopOwner?.subscribed() === true,
          now: seams.repositoryOptions?.now ?? Date.now,
        },
        getRepository: () => (stopped ? undefined : host?.repository),
        ownership,
        getTurns: () => (stopped ? undefined : host?.turns),
        getLiveSessions: () => (stopped ? undefined : liveSessions),
        wakeQueue: (chat, drain) => wakeQueue(chat, drain),
        holdForRestart: (chat) =>
          launchGuard.holdForRestart(underOwnWorktreeId(chat)),
        trackRun,
        botGate,
        admitScope: (scope, run) => admitFoundScope(scope, run),
        scopeClosing: (scope) => getFences()?.isFenced(scope) === true,
        scheduledStanding: (target, messageId) =>
          standingAtClaim(target, messageId),
        chatScopeWithoutWorktreeRows: daemonChatScopeWithoutWorktreeRows,
        ...(seams.interruptedChats && {
          interruptedChats: seams.interruptedChats,
        }),
        onError,
      }));
  const guardedAttempts =
    composedAttempts && launchGuard.attempts(composedAttempts);
  const liveRepository = (): ChatStateV2Repository | undefined =>
    stopped ? undefined : host?.repository;
  const served =
    composedAttempts &&
    evaluateStorageWrite('chat_storage_v2', 'daemon', options.ownership).allowed
      ? serveDaemonChats(options.canonicalDataRoot, {
          repository: liveRepository,
          dispatchingUserMessageId: (target) =>
            stopped
              ? undefined
              : host?.queue.service.dispatchingUserMessageId(
                  underOwnWorktreeId(target),
                ),
        })
      : undefined;
  if (served) composedAttempts?.onRunEnded?.(served.ended);
  composedAttempts?.onRunEnded?.(
    ({ scope, chatId, messageId, outcome, markedBefore }) => {
      const repository = liveRepository();
      if (outcome !== 'completed' || !markedBefore || !repository) return;
      void retireReplacedOffer(
        repository,
        scope,
        chatId,
        messageId,
        seams.interruptedChats,
      ).catch((error: unknown) => onError(error, 'chat-host:replaced-offer'));
    },
  );
  const turnAttempts =
    guardedAttempts &&
    withDaemonChatResumeOffers(guardedAttempts, {
      getRepository: liveRepository,
      resumes,
      withdrawStopped: async (chat, messageId, attemptRef) => {
        mainOffers.forget(attemptRef);
        const queue = stopped ? undefined : host?.queue.service;
        if (!queue) return;
        const withdrawn = queue
          .withdrawQueuedUserMessage(chat, messageId)
          .catch((error: unknown) => {
            onError(error, 'chat-host:withdraw-stopped');
            return 'busy' as const;
          })
          .then((answer) => {
            if (!stopped && answer !== 'applied' && answer !== 'not_found')
              queue.wakeQueuedMessages(chat);
          });
        const limit = stopWaitLimit(
          STOPPED_MESSAGE_WITHDRAW_WAIT_MS,
          new AbortController().signal,
        );
        try {
          await Promise.race([withdrawn, limit.over]);
        } finally {
          limit.clear();
        }
      },
      onError,
      forgetStoppedRow: (target, queueEntryId, attemptRef) => {
        mainOffers.forget(attemptRef);
        if (!stopped)
          host?.queue.service.forgetStoppedRow(target, queueEntryId);
      },
    });
  turnAttempts?.mainHosted?.onMainLost(() => memoryHold.set(false));
  const inputDeliveryOptions: InputDeliveryTerminalOptions = {
    dataRoot: options.canonicalDataRoot,
    requireWriter: () => requireDaemonChatWriter(options.ownership),
    hasForeground: ({ scope, chatId }) =>
      !!ownership?.state?.({ ...scope, chatId })?.current,
    getRepository: liveRepository,
    held: (key, lease) => {
      requireDaemonChatWriter(options.ownership);
      return turnAttempts?.mainHosted?.held(key, lease);
    },
    countUnheld: () => turnAttempts?.mainHosted?.writer.countUnheld(),
    now: seams.repositoryOptions?.now,
    ...(seams.terminalPlans && {
      terminalPlans: seams.terminalPlans,
      planLeases: createTerminalPlanLeases(),
    }),
  };
  const wakeParked = (target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }): void => {
    const queue = stopped ? undefined : host?.queue.service;
    runWorkflowScopeHostWork([target], () => {
      queue?.retryParkedMessages(target);
      queue?.wakeQueuedMessages(target);
    });
  };
  const wakeWith = (
    chat: WaitingChat,
    load: typeof loadQueue,
  ): Promise<void> => {
    const target = underOwnWorktreeId(chat);
    wakeParked(target);
    return load(
      {
        scope: {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
        },
        chatId: target.chatId,
      },
      true,
    );
  };
  const wakeLoaded = (chat: WaitingChat): Promise<void> =>
    wakeWith(chat, wakeQueue);
  const wakeChat = (chat: WaitingChat): void => {
    void wakeLoaded(chat);
  };
  let waitingChats: WaitingChatStarter | undefined;
  let scheduledRestart: ScheduledRestart | undefined;
  const refusedWaits = createRefusedWaits({
    owner: seams.desktopOwner,
    revisionOf: (target, rowId) =>
      (stopped ? undefined : host?.queue.service)?.rowRevision(target, rowId),
    heldBy: async (target, rowId) => {
      const repository = liveRepository();
      return repository
        ? storedSenderRowHold(
            repository,
            options.canonicalDataRoot,
            target,
            rowId,
            (seams.repositoryOptions?.now ?? Date.now)(),
            true,
          )
        : 'held';
    },
    wake: (target, rowId) => {
      const queue = stopped ? undefined : host?.queue.service;
      if (seams.desktopOwner?.standsIn)
        queue?.showDesktopAppWait(target, rowId, false);
      queue?.retryParkedRow(target, rowId);
    },
    inPlace: (target, run) => {
      if (waitingChats) waitingChats.startRefused(target, run);
      else void run();
    },
    onError,
  });
  const mainOffers: ReturnType<typeof createMainHostedOffers> =
    createMainHostedOffers({
      mainHosted: () => (stopped ? undefined : turnAttempts?.mainHosted),
      wake: wakeChat,
      ...(composedAttempts && {
        retire: (target, record, queueEntryId, shown) =>
          runWorkflowScopeHostWork([target], () =>
            composedAttempts.retireOffered(
              { projectId: target.projectId, worktreeId: target.worktreeId },
              record,
              queueEntryId,
              shown,
            ),
          ),
      }),
      waiting: (target, queueEntryId, waits) => {
        const queue = stopped ? undefined : host?.queue.service;
        queue?.showDesktopAppWait(target, queueEntryId, waits);
      },
      onError: (error, context) => seams.onError?.(error, context),
    });
  const offWaitingRows = turnAttempts?.mainHosted?.onWaitingRow((target) =>
    seams.desktopOwner
      ? waitingChats?.noteWaiting(target)
      : mainOffers.noteWaiting(target),
  );
  const chatExecution =
    turnAttempts &&
    createDaemonChatQueueExecution({
      attempts: turnAttempts,
      getRepository: liveRepository,
      ...(ownership && { ownership }),
      ...(seams.stoppedTurnLimitMs !== undefined && {
        stoppedTurnLimitMs: seams.stoppedTurnLimitMs,
      }),
      offerToMain: (target, record, text, facts) =>
        mainOffers.offer(target, record, text, {
          ...facts,
          ...(record.pairedSender && {
            gate: async (): Promise<boolean> => {
              const hosted = stopped ? undefined : turnAttempts?.mainHosted;
              const sender = record.pairedSender;
              const entryId = record.queueEntryId;
              if (!hosted || !sender || entryId === undefined) return true;
              const { senderLabel: _label, ...bridge } = sender;
              void _label;
              const status = await hosted.pairingStatus(bridge);
              if (status === 'other_run' && !record.releasedHere) {
                if (!stopped)
                  host?.queue.service.holdRemoteRow(target, entryId);
                return false;
              }
              if (status === 'revoked') {
                await turnAttempts?.stopRevoked(
                  {
                    projectId: target.projectId,
                    worktreeId: target.worktreeId,
                  },
                  record,
                  entryId,
                );
                wakeParked(target);
                return false;
              }
              return true;
            },
          }),
          ...(!record.pairedSender &&
            ['watcher', 'automation'].includes(facts.sender?.kind ?? '') && {
              gate: async (): Promise<boolean | 'held'> => {
                const repository = liveRepository();
                return repository &&
                  (await storedSenderRowHold(
                    repository,
                    options.canonicalDataRoot,
                    target,
                    record.queueEntryId,
                    (seams.repositoryOptions?.now ?? Date.now)(),
                  ))
                  ? 'held'
                  : true;
              },
            }),
        }),
      onHeldForPayer: (attemptRef) => mainOffers.forget(attemptRef),
      onTriedAgain: (target, row, retryInMs) => {
        if (stopped || rootsClosing) return;
        refusedWaits.note(target, row, retryInMs);
        if (retryInMs === undefined && seams.desktopOwner?.standsIn?.())
          host?.queue.service.showDesktopAppWait(
            target,
            row.queueEntryId,
            true,
          );
      },
      onWorkerAccepted: (target, record, turnRunId) => {
        ownership?.onRunEnd?.(target, turnRunId, (outcome, creditRefused) => {
          if (!stopped && !rootsClosing)
            endQueueTurn(
              host?.queue.service,
              target,
              record.messageId,
              outcome,
              creditRefused,
            );
        });
      },
      onUnconfirmedEnd: (target, messageId, owner) => {
        if (stopped || rootsClosing || !ownership?.port.isBound()) return;
        const { dispatchOwners } = ownership.port.getSnapshot(target);
        if (
          dispatchOwners.some(
            ({ token, operationEpoch }) =>
              token === owner.dispatchOwner &&
              operationEpoch === owner.operationEpoch,
          )
        )
          host?.queue.service.onTurnTerminal(target, 'error', messageId);
      },
      onMainClaimed: (target, record, turnRunId) => {
        mainOffers.forget(record.attemptRef);
        const queue = stopped ? undefined : host?.queue.service;
        turnAttempts?.mainHosted
          ?.controls(turnRunId)
          ?.bindQueue((outcome, creditRefused) =>
            endQueueTurn(
              queue,
              target,
              record.messageId,
              outcome,
              creditRefused,
            ),
          );
      },
    });
  const standing: ScheduledStandingReader =
    seams.scheduledStanding ??
    ((): Promise<ScheduledStanding> => Promise.resolve('unread'));
  const standingAtClaim = createStandingAtClaim({
    getRepository: liveRepository,
    standing,
  });
  const endScheduledRow: ScheduledStartCheck['end'] = async (
    scope,
    record,
    rowId,
    reason,
  ) =>
    (await turnAttempts?.endWaitingRow?.(scope, record, rowId, reason)) ===
    true;
  const scheduledExecution =
    chatExecution &&
    withScheduledStartCheck(chatExecution, {
      getRepository: liveRepository,
      ownerAtStart: async (projectId) =>
        turnAttempts?.ownerAtStart?.(projectId),
      standing,
      lookAgainIn: (target, row, ms) => refusedWaits.note(target, row, ms),
      end: endScheduledRow,
      startNextInQueue: (target) => {
        if (!stopped) host?.queue.service.wakeQueuedMessages(target);
      },
    });
  const queueExecution =
    scheduledExecution &&
    withDispatchNotice(
      withRefusedWaits(scheduledExecution, refusedWaits),
      (target) => waitingChats?.dispatched(target),
      (target) => waitingChats?.held(target),
      (target) => waitingChats?.dequeued(target),
      (target) => waitingChats?.checking(target),
    );
  const launchResume =
    seams.launchResume ??
    (turnAttempts &&
      createDaemonChatTurnResumeLauncher({
        attempts: turnAttempts,
        getRepository: liveRepository,
      }));
  const unbindToolSignIns =
    turnAttempts &&
    launchResume &&
    seams.toolSignIns?.bind({
      getRepository: liveRepository,
      attempts: turnAttempts,
      launchResume,
      operations: options.operations,
      admit: (scope, run) => admitFoundScope(scope, run),
      canStart: () =>
        !stopped &&
        !rootsClosing &&
        host !== undefined &&
        seams.desktopOwner?.subscribed() !== false,
    });
  let unfollowToolSignInOwner: (() => void) | undefined;
  const interruptions =
    seams.interruptions === DAEMON_CHAT_REPOSITORY_INTERRUPTIONS
      ? createDaemonInterruptedChatRecorder({
          getRepository: () => (stopped ? undefined : host?.repository),
          ownership: options.ownership,
          ...(seams.interruptedChats && {
            interruptedChats: seams.interruptedChats,
          }),
          ...(seams.repositoryOptions?.now && {
            now: seams.repositoryOptions.now,
          }),
          onError: (error, context) => onError(error, context),
        })
      : seams.interruptions;
  const loadQueue = (
    {
      scope,
      chatId,
    }: Parameters<NonNullable<DaemonChatTurnAttemptsOptions['wakeQueue']>>[0],
    drain: boolean,
  ): Promise<void> => {
    const current = stopped ? undefined : host;
    if (!current) return Promise.resolve();
    const { service } = current.queue;
    const target = underOwnWorktreeId({ ...scope, chatId });
    return runWorkflowScopeHostWork([scope], () =>
      Promise.resolve()
        .then(() =>
          admitFoundScope(scope, () =>
            withHostDeliveryChat(
              service,
              current.repository,
              target,
              () => undefined,
            ),
          ),
        )
        .then(() => {
          if (!drain || stopped) return;
          service.wakeLaunchWaits('worktree_setup', target);
          service.wakeQueuedMessages(target);
        }),
    );
  };
  const wakeQueue: typeof loadQueue = (chat, drain) =>
    loadQueue(chat, drain).catch((error: unknown) =>
      onError(error, 'chat-host:queue-wake'),
    );
  const inputHistory =
    turnAttempts?.mainHosted &&
    createDaemonChatInputHistory({
      getRepository: liveRepository,
      mainHosted: turnAttempts.mainHosted,
      runsHere: (attemptRef) =>
        composedAttempts?.startedHere?.().has(attemptRef) === true,
      wakeQueue: ({ projectId, worktreeId, chatId }) =>
        wakeQueue({ scope: { projectId, worktreeId }, chatId }, true),
      ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
      onError,
    });
  if (inputHistory)
    composedAttempts?.onRunEnded?.(({ scope, chatId }) =>
      inputHistory.turnEnded({ ...scope, chatId }),
    );
  const queueSteer =
    turnAttempts &&
    createDaemonChatSteer({
      attempts: turnAttempts,
      getRepository: liveRepository,
      getTurns: () => (stopped ? undefined : host?.turns),
      ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
      onError,
      noteLiveRemoteRow,
      wakeQueue: (chat, drain) => wakeQueue(chat, drain),
      ...(seams.workerSteering !== undefined && {
        workerSteering: seams.workerSteering,
      }),
      ...(seams.liveApprovalMode && {
        liveApprovalMode: seams.liveApprovalMode,
      }),
      ...(seams.billedRun && { billedRun: seams.billedRun }),
      ...(seams.admitsBotSteer && { admitsBotSteer: seams.admitsBotSteer }),
      ...(seams.approvalRevision && {
        approvalRevision: seams.approvalRevision,
      }),
      ...(seams.approvalDefault && { approvalDefault: seams.approvalDefault }),
    });
  const live = (): {
    service: ChatQueueService;
    repository: ChatStateV2Repository;
  } => {
    const current = host;
    if (!current) throw new Error('The daemon chat queue is not running.');
    return { service: current.queue.service, repository: current.repository };
  };
  const delegationRoots = new DelegationChatRoots({
    enqueue: async (
      request,
      delivery,
    ): Promise<'steered' | 'queued' | 'refused'> => {
      const { service, repository } = live();
      return enqueueHostMessage(service, repository, request, {
        ...delivery,
        ...(queueSteer && { steerQueued: queueSteer }),
      });
    },
    cancel: async (target, ids): Promise<void> => {
      const { service, repository } = live();
      return cancelHostMessages(service, repository, target, ids);
    },
    holds: (target, id): boolean =>
      !stopped &&
      host?.queue.service.holdsUserMessage(underOwnWorktreeId(target), id) ===
        true,
  });
  let rootsClosing: Promise<void> | undefined;
  const closeRoots = (): Promise<void> =>
    delegationRoots
      .close()
      .catch((error: unknown) => onError(error, 'chat-host:delegation-roots'));
  const clearStaleRetries = createStaleRetryClearing({
    getRepository: () => (stopped ? undefined : host?.repository),
    getFences: () => getFences(),
    clear: (repository, scope) =>
      retries?.clearStale(repository, scope) ?? Promise.resolve(false),
    onError,
  });
  const readsModule = createDaemonChatReadsModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ownershipRows: options.ownership,
    admitScopeWrite: (scope, run) => admitHostWrite(scope, run),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    beginEventsSnapshot: (scope) =>
      stopped ? undefined : host?.events.beginSnapshot(scope),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    liveTurnMessageId: (scope, chatId) =>
      stopped
        ? undefined
        : ownership?.state?.({ ...scope, chatId })?.current?.userMessageId,
    admit: (module) =>
      withArchivedContainerTranscripts(
        withScopeLoadAdmissionRejection(module, {
          ownership: options.ownership,
          getRepository: () => (stopped ? undefined : host?.repository),
          getFences: () => getFences(),
          onError,
          clearStaleRetries,
        }),
        {
          dataRoot: options.canonicalDataRoot,
          ownershipRows: options.ownership,
        },
      ),
  });
  const contentReadsModule = createDaemonChatContentReadsModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ownershipRows: options.ownership,
    admitScopeWrite: (scope, run) => admitHostWrite(scope, run),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    ...(seams.workflowAttachments && {
      workflowAttachments: seams.workflowAttachments,
    }),
  });
  const hostedTurnSettingsModule = createDaemonChatHostedTurnSettingsModule({
    claudeSetupNeedsMain: turnAttempts?.claudeSetupNeedsMain,
    appServesCoworkCopilot: turnAttempts?.appServesCoworkCopilot,
    coworkSecretsPass: turnAttempts?.coworkSecretsPass,
    canLimitWholeTurn: turnAttempts?.canLimitWholeTurn,
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    holdsMainHostedTurn: (scope, chatId) => {
      const current = ownership?.state?.({ ...scope, chatId })?.current;
      return (
        !stopped &&
        current !== undefined &&
        turnAttempts?.mainHosted?.holdsRun(current.id) === true
      );
    },
    ...(seams.copilotTurn && { copilotTurn: seams.copilotTurn }),
  });
  const storedAttachmentsModule = createDaemonChatStoredAttachmentsModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ownershipRows: options.ownership,
  });
  const planReviewListModule = createDaemonChatPlanReviewListModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
  });
  const eventsModule = createDaemonChatEventsModule({
    getEvents: () => (stopped ? undefined : host?.events),
  });
  const searchModule = createDaemonChatSearchModule({
    dataRoot: options.canonicalDataRoot,
    getSearch: () => (stopped ? undefined : host?.search),
  });
  const getFences = (): ChatScopeFenceRegistry | undefined =>
    stopped ? undefined : host?.fences;
  const commandFingerprints = createDaemonChatCommandFingerprints();
  const admitScope = (module: RuntimeModule): RuntimeModule =>
    wrapChatModuleWithScopeAdmission(module, getFences, {
      ownership: options.ownership,
    });
  const admitLiveScope = (module: RuntimeModule): RuntimeModule => {
    const admitted = admitScope(module);
    const instructions = Object.fromEntries(
      Object.entries(admitted.handlers.instructions).map(([name, handler]) => [
        name,
        async (
          params: unknown,
          context: CanopyHandlerContext,
        ): Promise<unknown> => {
          try {
            return await handler(params, context);
          } catch (error) {
            if (
              error instanceof CanopyOperationError &&
              error.payload.code === 'core.chat.scope.deleting'
            )
              throw new CanopyOperationError(
                {
                  kind: 'failed_precondition',
                  message: error.payload.message,
                  retry: { kind: 'never' },
                },
                error,
              );
            throw error;
          }
        },
      ]),
    );
    return { ...admitted, handlers: { ...admitted.handlers, instructions } };
  };
  const liveSessions: DaemonChatLiveSessions | undefined =
    seams.liveSessions ??
    (turnAttempts &&
      createDaemonChatLiveSessions({
        attempts: turnAttempts,
        worker: () => (stopped ? undefined : host?.workers.turns),
        handedOffChats: ({ projectId, worktreeId }) =>
          [...handedOff.values()].flatMap(({ key: { scope, chatId } }) =>
            scope.projectId === projectId && scope.worktreeId === worktreeId
              ? [chatId]
              : [],
          ),
        ...(seams.approvalRevision && {
          approvalRevision: seams.approvalRevision,
        }),
        ...(seams.suspendDelegation && {
          suspendDelegation: seams.suspendDelegation,
        }),
        ...(seams.liveApprovalMode && {
          liveApprovalMode: seams.liveApprovalMode,
        }),
        getRepository: () => (stopped ? undefined : host?.repository),
        sameScope: sameChatScope,
      }));
  const ownsAsyncAnswer = async (
    request: Parameters<DaemonChatAsyncAnswerSend>[0],
  ): Promise<boolean> => {
    const state = await liveRepository()
      ?.getState(request.scope, { chatIds: [request.chatId] })
      .catch(() => undefined);
    const card = state?.tabsFile.pendingQuestions?.find(
      ({ requestId, chatId }) =>
        requestId === request.questionId && chatId === request.chatId,
    );
    return (
      card !== undefined &&
      asyncAnswerOwner(card) === asyncAnswerMessageId(request.commandId)
    );
  };
  let internalSend: DaemonChatInternalSend | undefined;
  let asyncAnswerSend: DaemonChatAsyncAnswerSend | undefined;
  const retries: DaemonChatTransientRetryHost | undefined =
    seams.transientRetry || !turnAttempts
      ? undefined
      : createDaemonChatTransientRetries({
          getRepository: liveRepository,
          getQueue: () => (stopped ? undefined : host?.queue.service),
          attempts: turnAttempts,
          sendInternal: (request) => {
            if (!internalSend)
              throw new Error(
                'The daemon chat messaging module is not composed.',
              );
            return launchGuard.internalSend(internalSend, request);
          },
          autoRetry: () =>
            seams.autoRetryTransientErrors?.() ?? Promise.resolve(false),
          devicePaired: (bridge, projectId) =>
            turnAttempts.mainHosted?.devicePaired(bridge, projectId) ??
            Promise.resolve(false),
          admit: (scope, run) => admitFoundScope(scope, run),
          delegateSent: (target, id) => delegationRoots.carried(target, id),
          onError,
          ...seams.transientRetryTiming,
        });
  const runningMessageId = (
    target: Parameters<DaemonChatStopPressed>[0],
  ): string | undefined => ownership?.state?.(target)?.current?.userMessageId;
  const noteStopPressed: DaemonChatStopPressed = (chat, userMessageId) => {
    const target = underOwnWorktreeId(chat);
    const running = runningMessageId(target);
    if (
      stopped ||
      (userMessageId !== undefined &&
        running !== undefined &&
        running !== userMessageId)
    )
      return;
    host?.queue.service.notePersonStop(target, userMessageId);
    const messageId = userMessageId ?? running;
    if (messageId !== undefined)
      notePersonStoppedTurn({ ...target, messageId });
  };
  const unsubscribeRetrySignals = retries && seams.retrySignals?.(retries);
  const transientRetry = seams.transientRetry ?? retries;
  const lifecycleModule = createDaemonChatLifecycleModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    ...(seams.archive && { archive: seams.archive }),
    onError,
    commandFingerprints,
    ...(liveSessions && { liveSessions }),
    ...(seams.modelChangeHooks && { modelChangeHooks: seams.modelChangeHooks }),
    ...(seams.pairedCreateHooks && {
      pairedCreateHooks: seams.pairedCreateHooks,
    }),
    ...(seams.pairedSettingsCheck && {
      pairedSettingsCheck: seams.pairedSettingsCheck,
    }),
    ...(seams.pairedSettingsDeadlineMs !== undefined && {
      pairedSettingsDeadlineMs: seams.pairedSettingsDeadlineMs,
    }),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    ...(seams.planInstruction && { planInstruction: seams.planInstruction }),
    ...(seams.planApprovals && { planApprovals: seams.planApprovals }),
    admit: admitScope,
  });
  const sessionModule = createDaemonChatSessionModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getQueue: () => (stopped ? undefined : host?.queue.service),
    ...(liveSessions && { liveSessions }),
    ...(transientRetry && { transientRetry }),
    ...(turnAttempts && {
      runningTurn: createDaemonChatRunningTurnReader({
        attempts: turnAttempts,
        getRepository: liveRepository,
        getQueue: () => (stopped ? undefined : host?.queue.service),
      }),
    }),
    resumes,
    noteStopPressed,
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.resetCheckouts && { resetCheckouts: seams.resetCheckouts }),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    admit: admitLiveScope,
  });
  const botDecisionModule = createDaemonChatBotDecisionModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitLiveScope,
  });
  const remoteAnswerModule = createDaemonChatRemoteAnswerModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => (stopped ? undefined : host?.repository),
    admit: admitScope,
  });
  const terminalTranscriptModule = createDaemonChatTerminalTranscriptModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    admit: admitScope,
  });
  const endReportedTerminalTurn: DaemonChatHost['endLostTerminalTurn'] = async (
    scope,
    lost,
  ) => {
    if (stopped || !host)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat host is not running.',
        retry: { kind: 'same_request' },
      });
    const current = host;
    return admitFoundScope(scope, () =>
      endLostTerminalTurn(
        current.repository,
        scope,
        lost,
        (seams.repositoryOptions?.now ?? Date.now)(),
        current.settleOptions(scope),
      ),
    );
  };
  const {
    module: claudeTerminalLaunchModule,
    interrupts: claudeTerminalInterrupts,
  } = composeDaemonChatClaudeTerminals({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitLiveScope,
    endLostTerminalTurn: endReportedTerminalTurn,
    admitWrite: (scope, run) => admitHostWrite(scope, run),
  });
  const scopeModule = createDaemonChatScopeModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    getFences,
    ...(seams.removalSlots && { removalSlots: seams.removalSlots }),
    ...(seams.workflowAttachments && {
      workflowRecordSealer: seams.workflowAttachments.sealer,
    }),
    ...(seams.deletionReplayWaitMs !== undefined && {
      deletionReplayWaitMs: seams.deletionReplayWaitMs,
    }),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    endWaitingMessages: async (scope, refusedOnly) => {
      if (!refusedOnly)
        await liveRepository()
          ?.getTurnLaunchAttempts(scope, { initializeIfMissing: false })
          .catch(() => undefined);
      await turnAttempts?.mainHosted?.endStaged(
        (sent) => sameChatScope(sent, scope),
        refusedOnly,
      );
    },
    endCheckoutWaits: async (scope) =>
      composedAttempts?.endCheckoutWaits?.(scope),
    onAuthorityRemoved: (scope) =>
      turnAttempts?.mainHosted?.scopeRemoved(scope),
    onScopeRemoved: async (scope) => {
      if (scope.storageDirectory)
        composedAttempts?.scopeRemoved?.(scope.storageDirectory);
      await seams.onScopeRemoved?.(scope);
    },
  });
  const unguardedQueueModule = createDaemonChatQueueModule({
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    ...(queueExecution &&
      ownership && {
        liveExecution: {
          ownershipKnown: (target): Promise<boolean> => ownership.known(target),
          runningTurnId: (target): string | undefined =>
            ownership.state?.(target)?.current?.id,
          noteEndedByPerson: (target): void => {
            const messageId = runningMessageId(target);
            if (messageId !== undefined)
              notePersonStoppedTurn({ ...target, messageId });
          },
        },
        runningTurns: (
          scope,
        ): readonly { chatId: string; userMessageId: string }[] =>
          (ownership.running?.() ?? []).flatMap((turn) =>
            sameChatScope(turn.scope, scope)
              ? [
                  {
                    chatId: turn.scope.chatId,
                    userMessageId: turn.userMessageId ?? turn.turnId,
                  },
                ]
              : [],
          ),
      }),
    ...(liveSessions?.keptWorkChats && {
      keptWork: liveSessions.keptWorkChats,
    }),
    ...(botGate && { botGate }),
    getRepository: () => (stopped ? undefined : host?.repository),
    getQueue: () => (stopped ? undefined : host?.queue.service),
    onError,
    ...(turnAttempts?.mainHosted && {
      remotePaired: (bridge): Promise<boolean> =>
        turnAttempts.mainHosted?.remotePaired(bridge) ?? Promise.resolve(false),
      offersServed: turnAttempts.mainHosted.offersServed,
      onMainLost: (listener): void => {
        turnAttempts.mainHosted?.onMainLost(listener);
      },
    }),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    commandFingerprints,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitScope,
    admitHydration: async (scope, hydrate): Promise<boolean> => {
      const fences = getFences();
      if (!fences) {
        await hydrate();
        return true;
      }
      if (fences.isFenced(scope)) return false;
      let ran = false;
      try {
        await fences.runAdmitted(scope, () => {
          ran = true;
          return hydrate();
        });
      } catch (error) {
        if (!ran) return false;
        throw error;
      }
      return true;
    },
  });
  type AdmissionRetry = {
    target: AdmissionTarget;
    readers: number;
    releasePark?: () => void;
    readonly releaseCreditHolds: (() => void)[];
    timer?: ReturnType<typeof setTimeout>;
  };
  const admissionRetries = new Map<string, AdmissionRetry>();
  const cancelAdmissions = (
    matches: (target: AdmissionTarget) => boolean,
  ): void => {
    for (const [key, retry] of admissionRetries) {
      if (!matches(retry.target)) continue;
      clearTimeout(retry.timer);
      admissionRetries.delete(key);
    }
  };
  const admitQueued = async (
    scope: ChatScopeKey,
    chatId: string,
    messageId: string,
    rowId: string,
    fromPerson: boolean,
    behindStart: boolean,
    workRuns?: () => boolean,
    mainClaims?: boolean,
  ): Promise<void> => {
    const activeHost = host;
    if (!activeHost || stopped || rootsClosing) return;
    const { service } = activeHost.queue;
    const target = { ...scope, chatId };
    const key = JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
    const pending: AdmissionRetry = admissionRetries.get(key) ?? {
      target,
      readers: 0,
      releaseCreditHolds: [],
    };
    if (behindStart) pending.releasePark = service.parkedRetry(target);
    pending.releaseCreditHolds.push(
      service.creditHoldRelease(target, messageId, fromPerson),
    );
    admissionRetries.set(key, pending);
    const currentAdmission = (): boolean =>
      !stopped && !rootsClosing && admissionRetries.get(key) === pending;
    const load = async (retrying: boolean): Promise<void> => {
      const trigger = pending.releasePark;
      const present = await withHostDeliveryChat(
        service,
        activeHost.repository,
        target,
        (state) => state.tabsFile.tabs.some(({ id }) => id === chatId),
      );
      if (!present || !currentAdmission()) return;
      for (const release of pending.releaseCreditHolds.splice(0)) release();
      const releasePark = trigger === pending.releasePark ? trigger : undefined;
      if (releasePark) pending.releasePark = undefined;
      if (releasePark || retrying) {
        releasePark?.();
        if (
          turnAttempts?.foregroundFree({
            scope,
            chatId,
            messageId,
            eventNamespace: 'initial',
            admissionGeneration: 1,
          })
        )
          service.wakeQueuedMessages(target);
      }
      if (
        workRuns &&
        !service.holdForBackgroundWork(target, rowId) &&
        !workRuns()
      )
        service.wakeQueuedMessages(target);
      if (!workRuns && !mainClaims)
        service.wakePastBackgroundWork(target, rowId);

      const turns = ownership?.state?.(target);
      const current = turns?.current;
      const controls =
        current && turnAttempts?.mainHosted?.controls(current.id);
      if (
        current?.userMessageId &&
        controls &&
        service.runningTurnUserMessageId(target) !== current.userMessageId
      ) {
        const root = current.userMessageId;
        service.confirmTurnRevived(target, root);
        controls.bindQueue((outcome, creditRefused) =>
          endQueueTurn(service, target, root, outcome, creditRefused),
        );
      }
      if (
        turnAttempts?.mainHosted &&
        !controls &&
        (current
          ? turnAttempts.mainHosted.holdsRun(current.id)
          : (turns?.endedTurnIds.length ?? 0) > 0)
      )
        service.reconcileSessionActivity();
    };
    const attempt = async (delay = 0): Promise<void> => {
      if (!currentAdmission()) return;
      pending.readers++;
      try {
        if (delay) await admitFoundScope(scope, () => load(true));
        else await load(false);
        if (delay) pending.timer = undefined;
      } catch (error) {
        onError(error, 'chat-host:queue-admission');
        if (!currentAdmission() || (!delay && pending.timer)) return;
        const next = delay ? Math.min(delay * 2, 15_000) : 250;
        pending.timer = setTimeout(() => void attempt(next), next);
        pending.timer.unref?.();
      } finally {
        if (--pending.readers === 0 && !pending.timer && currentAdmission())
          admissionRetries.delete(key);
      }
    };
    await attempt();
  };
  const noteUnqueuedSend = (
    target: AdmissionTarget,
    messageId: string,
    fromPerson: boolean,
  ): void => {
    if (stopped || rootsClosing) return;
    host?.queue.service.creditHoldRelease(target, messageId, fromPerson)();
  };
  const queueModule = launchGuard.snapshotModule(unguardedQueueModule);
  const unguardedMessagingModule = createDaemonChatMessagingModule({
    clearStaleRetries,
    memoryHeld: () => memoryHold.isHeld(),
    ...(ownership?.turnPlaces && { turnPlaces: ownership.turnPlaces }),
    endUnstarted: async (scope, message) => {
      const current = stopped ? undefined : host;
      return current
        ? endUnstartedTurn(
            current.repository,
            scope,
            message,
            (seams.repositoryOptions?.now ?? Date.now)(),
            current.settleOptions(scope),
          )
        : UNKNOWN_TURN_END;
    },
    getRepository: () => (stopped ? undefined : host?.repository),
    getTurns: () => (stopped ? undefined : host?.turns),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    commandFingerprints,
    admit: admitScope,
    ...(turnAttempts && { turnAttempts }),
    ...(botGate && { botGate }),
    ...(seams.liveShareQuotes && { liveShareQuotes: seams.liveShareQuotes }),
    ...(seams.savedSchedule && { savedSchedule: seams.savedSchedule }),
    ...(seams.planApprovals && { planApprovals: seams.planApprovals }),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    noteLiveRemoteRow,
    loadQueue: async (target) => {
      const current = stopped ? undefined : host;
      if (current)
        await loadChatQueue(current.queue.service, current.repository, target);
    },
    admitQueued: (scope, { id, request }, behindStart, workRuns, mainClaims) =>
      admitQueued(
        scope,
        request.chatId,
        request.userMessageId,
        id,
        isSentByPerson(request),
        behindStart,
        workRuns,
        mainClaims,
      ),
    noteUnqueuedSend,
    steerQueuedSend: async (target, rowId, expected) => {
      const run = ownership?.state?.(target)?.current;
      const queue = host?.queue.service;
      const mainHosted = turnAttempts?.mainHosted;
      const reachable = (id: string): boolean =>
        mainHosted?.holdsRun(id)
          ? !!mainHosted.controls(id)
          : (seams.workerSteering ?? DAEMON_WORKER_STEER_PUBLISHED);
      if (
        !queue ||
        stopped ||
        !turnAttempts ||
        !expected ||
        !run ||
        run.userMessageId !== expected ||
        !reachable(run.id)
      )
        return;
      const stillAdmitted = (): boolean =>
        !stopped &&
        ownership?.state?.(target)?.current?.id === run.id &&
        reachable(run.id);
      try {
        await queue.steer(
          target,
          rowId,
          { commandId: 'typed-steer:' + rowId, outcome: 'applied' },
          { entryRevision: 1 },
          undefined,
          { steerTurnId: expected, stillAdmitted },
        );
      } catch (error) {
        onError(error, 'main-hosted:steer-queued-send');
      }
    },
    authenticationPauseOf: (target, saved) =>
      stopped
        ? undefined
        : host?.queue.service.authenticationPauseOf(target, saved),
    admittedUserMessageIds: (target) =>
      stopped ? undefined : host?.queue.service.admittedUserMessageIds(target),
    ...(retries && {
      holdUserSends: (module: RuntimeModule): RuntimeModule =>
        withDaemonRetryUserSends(module, retries),
    }),
    bindInternalSend: (send) => {
      internalSend = send;
    },
    bindAsyncAnswerSend: (send) => {
      asyncAnswerSend = send;
    },
  });
  const messagingModule = launchGuard.sendModule(unguardedMessagingModule);
  const memoryHeld = (target: AdmissionTarget, rowId: string): boolean =>
    memoryHold.isHeld() &&
    host?.queue.service.holdsRowForMemory(target, rowId) === true;
  const turnLaunchModule = createDaemonChatTurnLaunchModule({
    ...(turnAttempts && {
      attempts: withParkedClaimsWaiting(
        withDaemonAuthenticationPauses(
          withMainHostedClaims(turnAttempts, {
            memoryHeld,
            getRepository: liveRepository,
            wake: wakeParked,
            offers: mainOffers,
            ...(turnAttempts.mainHosted?.offersServed && {
              dataRoot: options.canonicalDataRoot,
              now: seams.repositoryOptions?.now,
            }),
            heldRows: (target) =>
              (stopped ? undefined : host?.queue.service)?.heldRemoteRowIds(
                target,
              ) ?? new Set<string>(),
            holdRow: (target, rowId) => {
              if (!stopped) host?.queue.service.holdRemoteRow(target, rowId);
            },
            releaseWorkHold: (target, rowId) => {
              if (!stopped)
                host?.queue.service.releaseBackgroundWorkHold(target, rowId);
            },
            wakePastWork: (target, rowId) => {
              if (!stopped)
                host?.queue.service.wakePastBackgroundWork(target, rowId);
            },
            ...(seams.approvalDefault && {
              approvalDefault: seams.approvalDefault,
            }),
          }),
          {
            getRepository: liveRepository,
            memoryHeld,
            checkoutPending: async (scope, cwdRootId) =>
              awaitsCheckout(
                await chatCheckoutState(seams.fileRoots, scope, cwdRootId),
              ),
            authenticationPauseOf: (target, saved) =>
              stopped
                ? undefined
                : host?.queue.service.authenticationPauseOf(target, saved),
          },
        ),
        mainOffers,
      ),
    }),
    ownership: options.ownership,
    admit: (module, onRefused) =>
      wrapChatModuleWithScopeAdmission(module, getFences, {
        ownership: options.ownership,
        onRefused,
      }),
  });
  const admitFoundScope = <T>(
    scope: { projectId: string; worktreeId: string },
    run: () => Promise<T>,
  ): Promise<T> => {
    const fences = getFences();
    if (!fences) return run();
    if (fences.refusesCommand(scope)) throw chatScopeDeletingError();
    return fences.runAdmitted(scope, run);
  };
  const admitHostWrite = async <T>(
    scope: { projectId: string; worktreeId: string },
    run: () => Promise<T>,
  ): Promise<T> => {
    if (!getFences())
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat host is not running.',
        ...(refused
          ? {
              details: { reason: refused },
              retry: {
                kind: 'after_refresh' as const,
                resource: 'core.runtime.manifest.get',
              },
            }
          : { retry: { kind: 'same_request' as const, delayMs: 1_000 } }),
      });
    return admitFoundScope(scope, run);
  };
  const questionWaitsAdapter: DaemonChatQuestionWaitsAdapter | undefined =
    seams.questionWaits || !turnAttempts
      ? undefined
      : createDaemonChatQuestionWaits({
          getRepository: liveRepository,
          getTurns: () => (stopped ? undefined : host?.turns),
          admit: admitFoundScope,
          onError,
        });
  const questionWaits = seams.questionWaits ?? questionWaitsAdapter;
  const ingestModule = createDaemonChatIngestModule({
    memoryHold,
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(turnAttempts?.mainHosted && { mainHosted: turnAttempts.mainHosted }),
    getRepository: () => (stopped ? undefined : host?.repository),
    getQueue: () => (stopped ? undefined : host?.queue.service),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    daemonHoldsQuestion: (requestId) =>
      questionWaits?.liveScope?.(requestId) !== undefined,
    daemonRunsTurn: (scope, chatId, turnRunId) =>
      ownership?.state?.({ ...scope, chatId })?.current?.id === turnRunId &&
      turnAttempts?.mainHosted?.daemonOwns({ scope, chatId }) === true,
    admit: admitScope,
  });
  let unobserveWaits: (() => void) | undefined;
  const answerOwners = new AgentAdmissionOwners((scope, orphaned) => {
    if (stopped) return;
    void turnAttempts
      ?.retireUnlaunchedAnswers?.(scope, orphaned)
      .catch((error: unknown) => onError(error, 'chat answer owner ended'));
  });
  const liveTurnModule = createDaemonChatLiveTurnModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    getSearch: () => (stopped ? undefined : host?.search),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    resumes,
    ...(questionWaits && { questionWaits }),
    ...(launchResume && { launchResume }),
    ...(turnAttempts && {
      sendAsyncAnswer: async (
        request: Parameters<DaemonChatAsyncAnswerSend>[0],
      ): ReturnType<DaemonChatAsyncAnswerSend> => {
        if (!asyncAnswerSend)
          throw new Error('The daemon chat messaging module is not composed.');
        if (request.agentSent)
          return launchGuard.internalSend(asyncAnswerSend, request);
        const target = { ...request.scope, chatId: request.chatId };
        const { leaseId } = request;
        const saved =
          leaseId === undefined ? undefined : answerOwners.begin(leaseId);
        const release = retries?.holdForUserSend(target);
        try {
          const sent = await asyncAnswerSend({
            ...request,
            maySave: (): Promise<void> =>
              launchGuard.assertUnlocked(request.scope),
            ...(leaseId !== undefined && {
              admitted: (attemptRef: string): void =>
                answerOwners.bind(leaseId, request.scope, attemptRef),
            }),
          });
          if (
            retries &&
            (sent.result.outcome === 'applied' ||
              (sent.result.outcome === 'already_applied' &&
                (await ownsAsyncAnswer(request))))
          )
            retries.noteUserSend(target);
          return sent;
        } finally {
          release?.();
          saved?.();
        }
      },
    }),
    ...(turnAttempts?.mainHosted && {
      pairedAnswerCheck: (sender): Promise<void> =>
        assertPairedAnswerMayCommit(turnAttempts?.mainHosted, sender),
    }),
    requeue: async (...args): Promise<void> => {
      const current = stopped ? undefined : host;
      if (!current) throw new Error('The daemon chat queue is not running.');
      const { service } = current.queue;
      await withHostDeliveryChat(service, current.repository, args[0], () =>
        service.restoreWithdrawnInput(...args),
      );
    },
    admitScope: admitFoundScope,
    admit: admitLiveScope,
  });
  const turnCancelModule = createDaemonChatTurnCancelModule({
    retries,
    resumes,
    noteStopPressed,
    getRepository: () => (stopped ? undefined : host?.repository),
    getSearch: () => (stopped ? undefined : host?.search),
    getTurns: () => (stopped ? undefined : host?.turns),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    admitScope: admitFoundScope,
    admit: admitLiveScope,
    launchedScopes: (chatId, turnId) =>
      stopped
        ? []
        : [
            ...(ownership?.runningScopes(chatId, turnId) ?? []),
            ...(turnAttempts?.launchingScopes(chatId, turnId) ?? []),
          ],
    waitsForPlace: (message) =>
      ownership?.turnPlaces?.isWaiting(message) === true,
    isHeldForRestart: (chat) =>
      launchGuard.isHeldForRestart(underOwnWorktreeId(chat)),
    wakeQueue: (chat, drain) => wakeQueue(chat, drain),
    ...(turnAttempts && { turnAttempts }),
  });
  const health = (): RuntimeHealthCheck => {
    if (refused) {
      return {
        name: DAEMON_AGENT_HOST_SERVICE,
        status: 'warn',
        message: MESSAGES[refused],
        reason: refused,
        details: {
          served: [],
          failures,
        },
      };
    }
    if (stopped || !host) {
      return {
        name: DAEMON_AGENT_HOST_SERVICE,
        status: 'warn',
        message: MESSAGES.chat_state_not_composed,
        reason: 'chat_state_not_composed',
        details: {
          served: [],
          failures,
          ...(quit && { quitRecord: quit.record }),
        },
      };
    }
    return {
      name: DAEMON_AGENT_HOST_SERVICE,
      status: 'pass',
      message:
        'The chat host is composed and serving chat snapshot reads, chat search, and turn operations.',
      details: {
        served: [...DAEMON_CHAT_HOST_SERVED],
        failures,
        frames: { ...host.frames.counts() },
        ...(turnAttempts && { turnAttempts: turnAttempts.counts() }),
        ...(quit && { quitRecord: quit.record }),
      },
    };
  };
  const sentStateOf: VoiceSendPorts['messageState'] = async (
    caller,
    messageId,
  ) => {
    const { projectId, worktreeId, chatId } = caller;
    const repository = liveRepository();
    const service = host?.queue.service;
    if (!repository || !service || !turnAttempts) return 'unknown';
    const state = await sentMessageState(
      repository,
      { projectId, worktreeId },
      chatId,
      messageId,
      (attemptRef) => turnAttempts.launching(attemptRef),
    );
    if (state === 'taken') return 'goes_on';
    if (typeof state === 'string') return state;
    const target = underOwnWorktreeId(caller);
    await loadChatQueue(service, repository, target);
    return service.heldRemoteRowIds(target).has(state.waitsAs)
      ? 'held'
      : 'goes_on';
  };
  const sendScheduled = createScheduledChatSend({
    messaging: messagingModule,
    launch: turnLaunchModule,
    repository: liveRepository,
    messageState: sentStateOf,
    withdraw: async ({ projectId, worktreeId, chatId }, messageId, receipt) =>
      turnAttempts?.retireRetry(
        { scope: { projectId, worktreeId }, chatId, messageId },
        receipt,
      ),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    ...(seams.voiceApprovalRevision && {
      approvalRevision: seams.voiceApprovalRevision,
    }),
  });
  const scheduledCancel = createScheduledCancel({
    dataRoot: options.canonicalDataRoot,
    getRepository: liveRepository,
    admit: admitFoundScope,
    end: async (scope, record, rowId, reason) =>
      (await turnAttempts?.endWaitingRow?.(
        scope,
        record,
        rowId,
        reason,
        true,
      )) === true,
    leaveQueue: (target, rowId) => {
      if (!stopped)
        host?.queue.service.forgetStoppedRow(underOwnWorktreeId(target), rowId);
    },
    ...(seams.scheduledRunCanceled && {
      isCanceled: seams.scheduledRunCanceled,
    }),
    onError,
  });
  return {
    isScopeClosing: (scope) => getFences()?.isFenced(scope) === true,
    activeChatScopes: () => [
      ...launchGuard.startingScopes(),
      ...(ownership?.running?.() ?? []).map(({ scope }) => scope),
      ...Array.from(handedOff.values(), ({ key }) => key.scope),
    ],
    modules: [
      createBotChatReadsModule(
        options.canonicalDataRoot,
        options.ownership,
        () => !stopped && host !== undefined,
      ),
      serveWorkflowScopes(readsModule, 'read'),
      serveWorkflowScopes(contentReadsModule, 'read'),
      serveWorkflowScopes(hostedTurnSettingsModule, 'read'),
      serveWorkflowScopes(storedAttachmentsModule, 'read'),
      planReviewListModule,
      searchModule,
      serveWorkflowScopes(lifecycleModule, 'managed'),
      scopeModule,
      createDaemonChatSelectionRewriteModule({
        dataRoot: options.canonicalDataRoot,
        getRepository: liveRepository,
        requireWriter: () => requireDaemonChatWriter(options.ownership),
        admit: admitFoundScope,
        onError,
      }),
      serveWorkflowScopes(turnCancelModule, 'managed'),
      liveTurnModule,
      serveWorkflowRetries(sessionModule),
      botDecisionModule,
      createMcpRefRewriteModule({
        dataRoot: options.canonicalDataRoot,
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        admit: admitLiveScope,
      }),
      admitScope(
        createOrgMemoryModule({
          mainHosted: turnAttempts?.mainHosted,
          readCustody: seams.readOrgMemoryCustody,
          requireWriter: () => requireDaemonChatWriter(options.ownership),
          getRepository: liveRepository,
          now: seams.repositoryOptions?.now,
        }),
      ),
      admitScope(
        createOwedHistoryModule({
          mainHosted: turnAttempts?.mainHosted,
          requireWriter: () => requireDaemonChatWriter(options.ownership),
          getRepository: liveRepository,
        }),
      ),
      serveWorkflowScopes(
        createDaemonChatProviderIngestModule({
          mainHosted: turnAttempts?.mainHosted,
          dataRoot: options.canonicalDataRoot,
          ownership: options.ownership,
          admit: admitScope,
        }),
        'managed',
      ),
      serveWorkflowScopes(ingestModule, 'managed'),
      createDaemonChatTurnOriginModule({
        dataRoot: options.canonicalDataRoot,
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        admit: admitScope,
      }),
      createDaemonChatSessionRuleModule({
        dataRoot: options.canonicalDataRoot,
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        admit: admitScope,
      }),
      createDaemonChatApprovalReceiptModule({
        dataRoot: options.canonicalDataRoot,
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        admit: admitScope,
      }),
      admitScope(createInputDeliveryModule(inputDeliveryOptions)),
      terminalTranscriptModule,
      remoteAnswerModule,
      claudeTerminalLaunchModule,
      eventsModule,
      serveWorkflowScopes(queueModule, 'managed'),
      serveWorkflowScopes(messagingModule, 'managed'),
      serveWorkflowScopes(turnLaunchModule, 'managed'),
      createDaemonCliChatModule({
        dataRoot: options.canonicalDataRoot,
        getRepository: liveRepository,
        requireWriter: () => requireDaemonChatWriter(options.ownership),
        ...(turnAttempts && {
          launching: (attemptRef) => turnAttempts.launching(attemptRef),
        }),
        appConnected: () => seams.desktopOwner?.subscribed() === true,
        ...(retries && {
          newestTry: (chat, messageId) => retries.newestTry(chat, messageId),
          startsRetry: (chat, messageId) => retries.dispatches(chat, messageId),
          stopRetry: (chat, messageId, context) =>
            retries.stopDispatched(chat, messageId, context),
        }),
        ...(seams.cliChatOwnership && {
          workOwnership: seams.cliChatOwnership,
        }),
        ...(seams.cliChatAnswers && {
          answersWithoutApp: seams.cliChatAnswers,
        }),
        ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
        ...(seams.voiceApprovalRevision && {
          approvalRevision: seams.voiceApprovalRevision,
        }),
        lifecycle: lifecycleModule,
        messaging: messagingModule,
        launch: turnLaunchModule,
        cancel: turnCancelModule,
      }),
      createDaemonVoiceModule({
        onError,
        services: seams.voice,
        dataRoot: options.canonicalDataRoot,
        getRepository: liveRepository,
        requireWriter: () => requireDaemonChatWriter(options.ownership),
        admit: admitFoundScope,
        messaging: messagingModule,
        launch: turnLaunchModule,
        admitParkedPhone: async (caller, rowId, messageId, check) => {
          const target = underOwnWorktreeId(caller);
          const repository = liveRepository();
          const service = host?.queue.service;
          if (!repository || !service) return;
          await withHostDeliveryChat(service, repository, target, () => {
            if (!stopped)
              service.bindRemotePairing(target, rowId, messageId, check);
          });
        },
        messageState: sentStateOf,
        ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
        ...(seams.voiceApprovalRevision && {
          approvalRevision: seams.voiceApprovalRevision,
        }),
      }),
    ],
    runs: () =>
      host && {
        turns: host.turns,
        subagents: host.subagents,
        frames: host.frames,
      },
    repository: () => (stopped ? undefined : host?.repository),
    scheduledSend: () =>
      host && !stopped && daemonWritesChats(options.ownership)
        ? Object.assign(
            (
              request: ScheduledChatSendRequest,
            ): ReturnType<ScheduledChatSend> =>
              admitFoundScope(request.target, () => sendScheduled(request)),
            {
              isInChat: sendScheduled.isInChat,
              endWaiting: scheduledCancel.endWaiting,
            },
          )
        : undefined,
    replySource: () => {
      const current = host;
      if (!current || !daemonWritesChats(options.ownership)) return undefined;
      const { repository, events, queue } = current;
      const read = async <T>(
        scope: ChatScopeKey,
        fn: () => Promise<T>,
      ): Promise<T> => {
        try {
          return await admitFoundScope(scope, async () => {
            if (stopped)
              throw new Error('The daemon chat host is not running.');
            await assertDerivedChatStorageConfined(options.canonicalDataRoot, {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            });
            return fn();
          });
        } catch (error) {
          if (!stopped) throw error;
          return new Promise<never>(() => undefined);
        }
      };
      return {
        subscribe: (listener) => events.subscribe(listener),
        holdsUserMessage: (target, id) =>
          queue.service.holdsUserMessage(underOwnWorktreeId(target), id),
        repository: {
          getState: (scope, ...args) =>
            read(scope, () => repository.getState(scope, ...args)),
          getTurnLaunchAttempts: (scope, ...args) =>
            read(scope, () => repository.getTurnLaunchAttempts(scope, ...args)),
          hasMessage: (scope, ...args) =>
            read(scope, () => repository.hasMessage(scope, ...args)),
          page: (scope, ...args) =>
            read(scope, () => repository.page(scope, ...args)),
        },
      };
    },
    expireAppAdvisorArchives: async (worktreeId, beforeMs, checkActive) => {
      if (stopped || !host) throw new Error('The chat host is not running.');
      await expireAdvisorScope(
        options.canonicalDataRoot,
        options.ownership,
        host.fences,
        host.repository,
        worktreeId,
        beforeMs,
        checkActive,
      );
    },
    ownerReady: () => {
      if (stopped) return;
      host?.queue.service.wakeLaunchWaits('policy_unavailable');
      host?.queue.service.wakeLaunchWaits('sign_in_check');
      host?.queue.service.wakeLaunchWaits('pairing_unavailable');
      host?.queue.service.wakeLaunchWaits('desktop_app');
      host?.queue.service.wakeLaunchWaits('terminal_view');
      host?.queue.service.wakeLaunchWaits('terminal_turn');
    },
    queue: () => (stopped ? undefined : host?.queue.service),
    dispatchingUserMessageId: (target) =>
      stopped
        ? undefined
        : host?.queue.service.dispatchingUserMessageId(
            underOwnWorktreeId(target),
          ),
    ...(ownership?.state && {
      turnState: (scope) => ownership.state?.(underOwnWorktreeId(scope)),
    }),
    search: () => (stopped ? undefined : host?.search),
    delegationRoots,
    delegationTranscriptPort: (scope) =>
      createDaemonDelegationTranscriptPort(
        { getRepository: liveRepository, ownership: options.ownership },
        scope,
      ),
    endLostTerminalTurn: endReportedTerminalTurn,
    ...(isDaemonChatWriter(options.ownership) && { claudeTerminalInterrupts }),
    discardQueuedMessages: async (projectId, assertWanted) => {
      if (!isDaemonChatWriter(options.ownership)) return;
      if (stopped || !host)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon chat host is not running.',
          retry: { kind: 'same_request' },
        });
      const { fences, repository } = host;
      const unread: string[] = [];
      for (const worktreeId of [
        BOT_PRIMARY_SCOPE_ID,
        ...(await readBotWorkEntryIds(options.canonicalDataRoot, projectId)),
      ]) {
        const failed = await turnAttempts
          ?.returnInterrupted?.({ projectId, worktreeId })
          .then(
            () => undefined,
            (error: unknown) => {
              if (error instanceof QueueRecoveryError)
                return [...error.failures.keys()];
              throw error;
            },
          );
        if (failed) unread.push(...failed);
        await discardScopeQueue(
          options.canonicalDataRoot,
          options.ownership,
          fences,
          repository,
          { projectId, worktreeId },
          assertWanted,
        ).catch((error: unknown) => {
          if (!failed) throw error;
          onError(error, 'chat-host:bot-queue-discard');
        });
      }
      if (unread.length > 0)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message:
            'The queued messages of a chat could not be cleared: its last turn is not settled yet. Try again.',
          details: { reason: 'queue_unread', chatIds: unread },
          retry: { kind: 'same_request' },
        });
    },
    clientLeaseEnded: (leaseId) => {
      turnAttempts?.mainHosted?.leaseEnded(leaseId);
      answerOwners.leaseEnded(leaseId);
      getFences()?.leaseEnded(leaseId);
      void inputDeliveryLeaseEnded(inputDeliveryOptions, leaseId).catch(
        (error: unknown) =>
          seams.onError?.(error, 'chat-host:terminal-plan-lease'),
      );
    },
    admitScopeWrite: (scope, run) => admitHostWrite(scope, run),
    runWithScopeRollback: (scope, operation) => {
      if (stopped || !host)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon chat host is not running.',
          retry: { kind: 'same_request' },
        });
      const current = host;
      return current.fences.runExclusiveRollback(
        current.repository,
        scope,
        (pinned) => operation(current.repository, pinned),
      );
    },
    service: {
      name: DAEMON_AGENT_HOST_SERVICE,
      plane: 'core',
      dependsOn: [DAEMON_OPERATION_LEDGER_SERVICE],
      required: false,
      start: async (signal): Promise<void> => {
        if (stopped || host || (refused && refused !== 'peer_chat_writer'))
          return;
        if (starting) {
          await starting;
          return;
        }
        const runStart = async (): Promise<void> => {
          const hasLedger = await hasDaemonOperationLedger(
            options.canonicalDataRoot,
          );
          const reconciles = seams.reconciliation === 'on_start' && hasLedger;
          if (stopped || signal.aborted) return;
          const authority = seams.checkWriterAuthority
            ? await seams.checkWriterAuthority()
            : await checkDaemonChatWriterAuthority({
                dataRoot: options.canonicalDataRoot,
                inspect:
                  options.inspectProcess ??
                  ((): Promise<PlatformProcessInspection> =>
                    Promise.resolve({
                      state: 'unverifiable',
                      reason: 'no_process_inspector',
                    })),
              });
          if (stopped || signal.aborted) return;
          if (authority.kind === 'refused') {
            refused = authority.reason;
            return;
          }
          let releasePorts: () => void;
          try {
            releasePorts = installDaemonChatHostPorts({
              dataRoot: options.canonicalDataRoot,
              ...(options.toolsNamespace !== undefined && {
                toolsNamespace: options.toolsNamespace,
              }),
            });
          } catch (error) {
            if (error instanceof DaemonChatPortsInUseError) {
              refused = 'chat_ports_in_use';
              return;
            }
            throw error;
          }
          let composed: ComposedChatHost;
          try {
            composed = compose(
              options,
              seams,
              onError,
              releasePorts,
              cancelAdmissions,
              ownership,
              queueExecution,
              queueSteer,
              (target, deliveryId) =>
                delegationRoots.isDeliveryActive(target, deliveryId),
              retries,
              () => stopped,
              turnAttempts,
              (rowId) => liveRemoteRows.has(rowId),
              turnAttempts?.mainHosted && {
                turns: turnAttempts.mainHosted,
                rowChanged: (target, attemptRef): void => {
                  mainOffers.forget(attemptRef);
                  wakeParked(target);
                },
                rowParked: (rowId): void => {
                  mainOffers.parked(rowId);
                  refusedWaits.parked(rowId);
                },
                refusedRows: refusedWaits,
                ...(inputHistory && { inputHistory }),
              },
              memoryHold,
            );
          } catch (error) {
            releasePorts();
            throw error;
          }
          try {
            if (reconciles)
              await reconcileDaemonChatHostOnStart({
                repository: composed.repository,
                operations: options.operations,
                ownership: options.ownership,
                now: seams.repositoryOptions?.now ?? Date.now,
                settle: composed.settleOptions,
                onError,
              }).catch((error: unknown) => {
                onError(error, 'chat host start reconciliation');
              });
            await scopeModule.replayDeletionRecords(composed.fences);
          } catch (error) {
            await closeComposed(composed).catch((closeError: unknown) => {
              onError(closeError, 'chat-host:close-failed-start');
            });
            throw error;
          }
          if (stopped || signal.aborted) {
            stopping = closeComposed(composed, closeRoots);
            await stopping;
            return;
          }
          host = composed;
          refused = undefined;
          if (questionWaitsAdapter)
            unobserveWaits = composed.turns.observeWaits(
              questionWaitsAdapter.observer,
            );
          if (unbindToolSignIns && seams.toolSignIns) {
            const { toolSignIns } = seams;
            unfollowToolSignInOwner = seams.desktopOwner?.onSubscribed(
              () => void toolSignIns.signedIn(),
            );
            if (hasLedger) void toolSignIns.recover();
          }
          if (queueExecution) composed.queue.service.releaseStartupDrainHold();
          if (seams.searchSync === 'on_start' && !stopped)
            void composed.search.startInitialSync();
          if (queueExecution && seams.desktopOwner && !stopped)
            waitingChats = createWaitingChatStarter({
              dataRoot: options.canonicalDataRoot,
              owner: seams.desktopOwner,
              ...seams.waitingStartTiming,
              getRepository: liveRepository,
              ...(seams.botArchiveState && {
                botArchiveState: seams.botArchiveState,
              }),
              rootOf: (scope, repoId) =>
                seams.fileRoots?.voiceRoot?.(scope, repoId) ??
                Promise.resolve(null),
              runsPairedRow: (target, rowId) =>
                liveRemoteRows.has(rowId) &&
                !composed.queue.service.heldRemoteRowIds(target).has(rowId),
              dispatchingHere: (target) =>
                composed.queue.service.dispatchingUserMessageId(
                  underOwnWorktreeId(target),
                ),
              admit: admitFoundScope,
              offersServed: () =>
                turnAttempts?.mainHosted?.offersServed === true,
              giveToMain: (request, rowId) =>
                turnAttempts?.giveToMain?.(request, rowId) ??
                Promise.resolve(undefined),
              returnTaken: async (scope) => {
                await turnAttempts?.returnInterrupted?.(scope);
              },
              endCanceled: scheduledCancel.endCanceled,
              ...(seams.repositoryOptions?.now && {
                now: seams.repositoryOptions.now,
              }),
              wake: wakeLoaded,
              offer: (target) => {
                mainOffers.note(target);
                return wakeLoaded(target);
              },
              onError,
            });
          const ownerForStandIn = turnAttempts?.ownerForStandIn;
          if (
            queueExecution &&
            seams.desktopOwner?.standsIn &&
            ownerForStandIn &&
            !stopped
          )
            scheduledRestart = createScheduledRestart({
              dataRoot: options.canonicalDataRoot,
              startedAt: (seams.repositoryOptions?.now ?? Date.now)(),
              now: seams.repositoryOptions?.now ?? Date.now,
              owner: seams.desktopOwner,
              getRepository: liveRepository,
              admit: admitFoundScope,
              recover: async (scope, chatId) => {
                await turnAttempts?.returnInterrupted?.(scope, chatId);
              },
              ownerNow: ownerForStandIn,
              standing,
              end: endScheduledRow,
              wake: (chat) => wakeWith(chat, loadQueue),
              onError,
            });
        };
        starting = runStart();
        try {
          await starting;
        } finally {
          starting = undefined;
        }
      },
      health,
      stop: {
        3: async (): Promise<void> => {
          waitingChats?.dispose();
          scheduledRestart?.dispose();
          scheduledCancel.dispose();
          refusedWaits.dispose();
          rootsClosing ??= closeRoots();
          cancelAdmissions(() => true);
          if (!host || quit) return;
          host.queue.service.holdDrainsForStartup();
          await turnAttempts?.mainHosted?.shutdown();
          const { workers } = host;
          const running = (ownership?.running?.() ?? []).map(
            ({ scope, userMessageId }) => ({
              scope,
              userMessageId:
                userMessageId ??
                ownership?.state?.(scope)?.current?.userMessageId,
            }),
          );
          const started = [...(turnAttempts?.startedHere?.() ?? [])];
          host.queue.service.holdDrainsForStartup();
          ownership?.dispose();
          const [live, confirmed] = await Promise.all([
            host.turns.closeAdmission(),
            turnAttempts && ownership?.drainQueued(turnAttempts, onError),
          ]);
          const attached = [
            ...running.flatMap(({ scope, userMessageId }) =>
              userMessageId === undefined
                ? []
                : [{ scope, chatId: scope.chatId, messageId: userMessageId }],
            ),
            ...started.flatMap(([ref, attempt]) =>
              attempt.wake || confirmed?.has(ref) ? [] : [attempt],
            ),
          ].map(({ scope, chatId, messageId }) => ({
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId,
            },
            interruptedUserMessageId: messageId,
          }));
          quit = await runWorkflowScopeHostWork(
            attached.map(({ scope: { workspaceId, worktreeId } }) => ({
              projectId: workspaceId,
              worktreeId,
            })),
            () =>
              quitAgentHost({
                runs: { closeAdmission: () => Promise.resolve(live) },
                attached,
                operations: options.operations,
                recorder: interruptions,
                abandon: (ref) => workers.abandon(ref),
                requestedBy: QUIT_REQUESTED_BY,
                onError,
              }),
          );
          await questionWaitsAdapter?.close();
        },
        5: async (signal): Promise<void> => {
          await rootsClosing;
          turnAttempts?.mainHosted?.stopRetries();
          waitingChats?.dispose();
          scheduledRestart?.dispose();
          scheduledCancel.dispose();
          refusedWaits.dispose();
          ownership?.dispose();
          if (turnAttempts) await ownership?.drainQueued(turnAttempts, onError);
          offWaitingRows?.();
          inputHistory?.dispose();
          mainOffers.dispose();
          unfollowToolSignInOwner?.();
          unbindToolSignIns?.();
          if (seams.toolSignIns) {
            const limit = stopWaitLimit(REPLY_TEXT_STOP_WAIT_MS, signal);
            await Promise.race([seams.toolSignIns.idle(), limit.over]);
            limit.clear();
          }
          unsubscribeRetrySignals?.();
          retries?.dispose();
          if (host && turnAttempts?.framesSaved) {
            const limit = stopWaitLimit(REPLY_TEXT_STOP_WAIT_MS, signal);
            try {
              if (!(await turnAttempts.framesSaved(limit.over)))
                throw new Error('The stop left reply text unsaved.');
            } catch (error) {
              onError(error, 'chat-host:reply-text-not-saved');
            }
            limit.clear();
          }
          stopped = true;
          stopSignal = signal;
          served?.release();
          cancelAdmissions(() => true);
          launchGuard.dispose();
          return stopComposed();
        },
      },
    },
  };
  function stopComposed(): Promise<void> {
    if (stopping) return stopping;
    if (!host) return Promise.resolve();
    stopping = closeComposed(host, closeRoots);
    return stopping;
  }
  async function closeComposed(
    current: ComposedChatHost,
    endRoots?: () => Promise<void>,
  ): Promise<void> {
    unobserveWaits?.();
    unobserveWaits = undefined;
    current.events.close();
    try {
      current.unsubscribeChildSearch();
      const searchSyncStopped = current.search.stopInitialSync();
      await current.fences.dispose();
      await endRoots?.();
      current.queue.dispose();
      await searchSyncStopped;
    } catch (error) {
      onError(error, 'chat-host:drain-repository');
    } finally {
      try {
        await current.search.close();
      } catch (error) {
        onError(error, 'chat-host:close-search');
      }
      try {
        await current.repository.drainAll(stopSignal);
      } catch (error) {
        onError(error, 'chat-host:drain-repository');
      }
      try {
        await current.localWorker.close();
      } finally {
        composedOn.delete(options.operations);
        current.releasePorts();
      }
    }
  }
}

export type CreateDaemonChatHostFactory = (
  seams?: DaemonChatHostSeams,
) => CreateDaemonAgentHost;

function writeChatHostError(error: unknown, context: string): void {
  process.stderr.write(
    `${context} (${error instanceof Error ? error.name : 'error'})\n`,
  );
}

export const createDaemonChatHostFactory: CreateDaemonChatHostFactory =
  (seams = DAEMON_CHAT_HOST_SEAMS) =>
  (options) =>
    composeDaemonChatHost(options, {
      interruptedChats: createDaemonInterruptedChats(
        daemonUsageLimitedChats.store(options.canonicalDataRoot),
      ),
      onError: writeChatHostError,
      searchSync: 'on_start',
      terminalPlans: daemonTerminalPlanRules(
        options.canonicalDataRoot,
        seams.planApprovals,
      ),
      ...seams,
    });
