import {
  turnPreparationRefusal,
  usesPersonalTurnHost,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  canopyScopedCall,
  isUnreadablePathError,
  type CanopyScopedCall,
} from '@canopy/core-runtime/node';
import {
  TURN_MODEL_POLICY_BLOCKED_MESSAGE,
  type TurnModelPolicyCheck,
} from '@canopy/core-runtime/node/agent/turn-model-policy';
import {
  worktreeIdForStorageKey,
  capturedWorktreeKeysFor,
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  worktreeRowFor,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { QueueLaunchWait } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  CODEX_SETTINGS_UNREAD,
  ORGANIZATION_KEY_REFUSAL,
  TURN_VARIABLES_UNREADABLE,
  TURN_VARIABLES_WITHHELD,
} from '@canopy/core-runtime/user-environment';
import type { DaemonCodexKeyRefusal } from './chat-turn-credentials';
import type { TurnEventSink } from '@canopy/core-runtime/node/agent/turns';
import type { DaemonAgentTurnBinding } from './agent-host-worker';
import { daemonTurnPrompt } from './chat-turn-prompt-facts';
import {
  USAGE_LIMIT_REACHED_ADVICE,
  USAGE_LIMIT_UNREAD_ADVICE,
} from './agent-self-custody-refusal';
import {
  buildUserMessage,
  shouldCancelSplitRefusedPrompt,
  textDigest,
} from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import type { ChatStateTransactionContext } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { UNCONFIRMED_INPUT_REASON } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import { deliveredInstructions } from '@canopy/core-runtime/node/chat/state/lib/continuation-handoff';
import { isAiCreditsRoutingInEffect } from '@canopy/core-runtime/node/chat/state/lib/ai-credits-routing';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CHAT_CREDITS_REFUSAL_MESSAGES,
  chatTurnBillingChoice,
  sameChatTurnBillingChoice,
  offeredLaunchId,
  CORE_CHAT_LOGIN_UNKNOWN_MESSAGE,
  CORE_CHAT_SHELL_LOGIN_MESSAGE,
  CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
  ORGANIZATION_WORK_UNSERVED_MESSAGE,
  UNKNOWN_SEND_OWNER_MESSAGE,
  BOT_OWNER_CHANGED_MESSAGE,
  BOT_OWNER_UNREAD_MESSAGE,
  isBotOwnerRefusalMessage,
  CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
  CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION,
  CORE_CHAT_TURN_LAUNCH_WAKE_SETTLE_RETRY_MS,
  CORE_CHAT_PINNED_RESUME_MESSAGES,
  CORE_CHAT_TURN_LAUNCH_REFUSALS,
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatTurnLaunchIntentSchema,
  DesktopAgentTurnRunParamsSchema,
  WORKER_AGENT_APPROVAL_MODES,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnRunParams,
  type CoreChatTurnBilling,
  type CoreChatTurnBillingChoice,
  type CoreChatTurnCancelAttempt,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchOpening,
  type CoreChatTurnLaunchParams,
  type CoreChatTurnLaunchReceipt,
  type CoreChatTurnLaunchRefusal,
  type CoreChatTurnLaunchResult,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import {
  AGENT_START_MAY_STILL_RUN,
  AGENT_START_UNCONFIRMED,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  agentPairingOf,
  mainHostedEndMutations,
  releaseClaimedRow,
  requeueClaimedRow,
  startsStoredChat,
  unopenedInputMutations,
  type DaemonChatMainHosted,
} from './chat-turn-main-hosted';
import type { DaemonChatWakeRefusal } from './chat-turn-wake';
import type { SenderClaimCheck } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { DaemonChatBotGate } from './chat-bot-archive-state';
import {
  TURN_LIMIT_BLOCKER,
  type DaemonChatTurnPlaces,
} from './chat-turn-places';
import {
  DISPLAYED_ROUTE,
  followUpBillingShown,
  type DaemonTurnBillingBlock,
} from './chat-follow-up-billing';
import { automationGrantsFieldIn } from './bot-automation-grants';
import { daemonRunsBotMessage, isCopilotBot } from './bot-turn-place';
import type { DaemonCodexOpeningReader } from './chat-codex-opening';
import type { DaemonOutsideAgents } from './outside-agent-turns';
import {
  chatAgentSent,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { sameChatScope } from './chat-host-scope';
import {
  chatRulesUnread,
  continuedCoworkTurnLeft,
  isProjectChatTurn,
  desktopDispatchMatches,
  harnessOf,
  holdsRetrySession,
  isKeptFromApp,
  mainKeepsQueuedRow,
  movedFromAttempts,
  queuedMainReason,
  queuedRowPlace,
  queuedToolsOnUse,
  queuedPlanMode,
  refusesCoworkStart,
  uncheckedPlanWaits,
  toolsAreOn,
  type ChatTab,
  type DaemonTurnRunMode,
} from './chat-turn-dispatch-match';
import { botChatChangedOwner } from './chat-automation-run-send';
import { saveOllamaAgent } from './chat-ollama-agent';
import {
  daemonTurnSurfaceOf,
  isDaemonWorktreeScope,
} from './agent-turn-approval-authority';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { isCoworkRoot } from './chat-turn-instructions';
import { CLAUDE_FOLDER_UNREAD, isNamedInSettings } from './claude-folder';
import { savedClaudeFolder } from './chat-turn-settings-environment';
import {
  COWORK_TURN_NOT_CONTINUED,
  passesCoworkSecrets,
  type CoworkSecretsCheck,
} from './cowork-turn-left-in-app';
import {
  coworkMessageGetsSecrets,
  coworkRowGetsSecrets,
} from './cowork-turn-gaps';
import {
  isRowHeldToItsBots,
  isTypedByPerson,
  type QueuedToolsOnPorts,
} from './queued-tools-on';
import {
  isHeldToItsBots,
  limitsProjectTurns,
  resumesHeldTurn,
} from './bots-turn-origins';
import { isWholeTurnAgent } from './whole-turn-agents';
import {
  daemonTurnLaunchHarness,
  daemonTurnRunMode,
  type DaemonTurnLaunchClaim,
} from './chat-turn-launch-builder';
import {
  AGENT_MODEL_UNSERVED_MESSAGE,
  chooseLaunchModel,
  namedLaunchModel,
  type DaemonTurnModelDefault,
  type LaunchDefaultRoute,
} from './chat-turn-model-default';
import type { DaemonStandInSender } from './agent-stand-in-sender';
import {
  isOllamaTurn,
  type TurnPayer,
  type UnbilledProvider,
} from './chat-turn-provider';
import {
  AGENT_START_REVOKED,
  DEVICE_BOT_BUSY,
  DEVICE_START_BUSY,
  DEVICE_START_PROJECT_REFUSED,
  DEVICE_START_REVOKED,
  deviceBotRefusal,
  deviceProjectStatus,
  deviceStartRefusal,
  outsideAgentRefusal,
  resumedAgentsRefusal,
  pairingAdmits,
  type DeviceBotRefusal,
  type RemotePairingStatus,
} from './chat-turn-remote-pairing';
import {
  classifyChatScopeProject,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX,
  WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE,
  WORKFLOW_ASSISTANT_MODELS_MESSAGE,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { stableStringify } from '@canopy/protocol/plans';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  QueueRecoveryError,
  endWithUnrunAnswer,
  isHiddenQueueRow,
  queuedPromptMutations,
  queuedRowForAttempt,
  reopenOwnedAsyncAnswerMutations,
  returnedQueueRowMutations,
  runsAfterQueuedRow,
  unclaimedAnswerMutations,
  withoutUnstartedTurn,
  type DaemonChatQueuedRow,
} from './chat-host-queue';
import type { DaemonChatTurnFrameWriter } from './chat-turn-frame-writer';
import { turnRunMutations, withSavedEnd } from './chat-turn-saved-ends';
import { endingTurnStart } from './chat-turn-starting';
import {
  isDaemonChatSplitLockedError,
  SERVICE_RESTART_BLOCKER,
  type DaemonServiceRestarting,
} from './chat-turn-split-lock';
import { latchOfUnrunLaunch, restoreTurnLatch } from './chat-turn-start-latch';
import {
  chatTurnStarter,
  isAutomationsMessage,
  isTurnFromDevice,
  queuedMessageStarter,
  sentByAutomation,
} from './chat-turn-starter';
import {
  heldByWaitingResume,
  intentOfResume,
  interruptedByResume,
  isWiderThan,
  keepsInterruptedLimits,
  namedByResume,
  readMessagesBehind,
  resumedByWaiting,
  unacceptedAgentsBehind,
  withMessages,
  type HeldByResume,
} from './chat-turn-held-approval';
import {
  endStoredTurn,
  laterRunOf,
  turnCompleted,
} from './chat-turn-stored-end';
import { quickTurnSettings, type DaemonQuickTurn } from './chat-turn-quick';
import {
  DAEMON_CHAT_TURN_LAUNCH_SCHEMA_REVISION,
  isAgentsAnswer,
  isBotAnswerLaunch,
  holdsAgentRows,
  isDaemonQueuedAgentRow,
  isWaitingAgentRow,
  mustNotPark,
  persistentRefused,
  projectAgentOf,
  refuseUnknownPersistent,
  refuseUnservedLaunchFeatures,
  DEVICE_SECRETS_REFUSED,
  REMOTE_PROMPT_NOT_STARTED,
  stagedOriginsOf,
  stagedSenderOf,
  WAITING_AGENT_ROWS_PER_TASK,
  waitingAgentRows,
} from './chat-turn-launch-features';
import {
  DaemonTurnHeldForBackgroundWorkError,
  type WaitForWork,
} from './chat-turn-session-reuse';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  queuedRepoId,
  chatLoadsMoreTools,
  OLD_ROW_PAYER,
  OLD_ROW_SETTINGS,
  oldRowBilling,
  oldRowRefusal,
  oldWakeUpDenyRules,
  oldWakeUpPayer,
  queuedRowLaunch,
  savedByOldApp,
  unstatedWatcherBilling,
  withSavedSettings,
  type QueuedRequest,
} from './chat-queued-row-intent';
import {
  assertHostAttachmentPaths,
  hostAttachmentsDigest,
  hostAttachmentsOf,
} from './chat-host-attachments';
import {
  mainChecksAtClaim,
  isServiceSentAttempt,
  needsMainsChecks,
  onlyAScheduleSent,
  onlyAWatcherSent,
  rowIsAgents,
  rowRootId,
  senderClaimCheck,
  senderRowHeld,
  waitsOnItsSender,
  watcherSent,
} from './chat-queued-row-sender';
import {
  awaitsCheckout,
  chatCheckoutState,
  CHECKOUT_FAILED,
  CHECKOUT_PENDING,
  resolveChatTurnRoot,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  latestMessageTurnId,
  latestUserMessageId,
  takenRowOf,
  recoverSpentTurn,
  retractQuitRecord,
  endUnsavedRun,
  markedByQuit,
  savedWorkerEnd,
  runningMessageId,
} from './chat-host-reconcile';
import {
  chatRecoveryPendingError,
  fencedChatsOf,
} from './chat-recovery-fences';
import {
  daemonRunEndMutations,
  incompleteRunEndMutations,
  unsentPromptNote,
} from './chat-turn-end-status';
import { daemonTurnTimerEndMutations } from './chat-turn-wait-timer';
import {
  requeuedAtEnd,
  settledInputMutations,
  settleWorkerTurnEnd,
} from './chat-host-requeue';
import { turnAutoArchiveMutations } from './chat-turn-auto-archive';
import {
  carriedAttemptFields,
  isVoiceHandoff,
} from './chat-turn-attempt-fields';
import { claimStateNamed, workerMayHaveIt } from './chat-turn-claim-state';
import {
  pinnedConnectionOf,
  runsOnlyHere,
  type PinnedConnection,
} from './chat-turn-pinned-connection';
import type {
  CheckDaemonAgentSend,
  DaemonAgentSendAnswer,
} from './chat-host-agent-send-check';
import type { ReadDaemonChatAppWork } from './chat-host-app-work';
import {
  SCHEDULE_UNREAD_RETRY_MS,
  type ScheduledStanding,
} from './chat-scheduled-standing';
import {
  QUEUED_AGENT_ROW_ENDED,
  queuedAgentRowEnd,
  wasSwitchedToAnotherAgent,
} from './chat-turn-queued-agent-row';
import {
  heldByClaudeTerminal,
  waitForClaudeTerminal,
  type DaemonChatTerminals,
} from './chat-turn-terminal';
import {
  EXPECTED_ACCOUNT_MESSAGES,
  expectedPayerRefusal,
  type ExpectedAccountRefusal,
} from './chat-turn-expected-account';
import {
  readDeliverableInstructions,
  remainingInstructions,
  type PendingInstruction,
} from './chat-host-pending-instructions';
import {
  readTurnVariables,
  refreshSettingsEnvironment,
  turnVariablesUnread,
} from './chat-turn-settings-environment';
import {
  assistantRunsChoice,
  isWorkflowAssistantProject,
  workflowScopeKind,
  namesOtherWorkflowAgent,
  onChatsWorkflowAgent,
  unsavedWorkflowAgent,
} from './chat-host-workflow-scopes';
import {
  CONTINUED_MODEL_UNPROVEN_MESSAGE,
  continuedAgent,
  continuedModel,
  type ContinuedModel,
} from './chat-turn-continued-model';
import type { DaemonGatewayModels } from './chat-turn-gateway-models';
import {
  TurnAgentRefusedError,
  agentLeftChat,
  agentOnOtherHarness,
  isAgentModelId,
  type DaemonTurnAgents,
  type TurnAgent,
} from './chat-turn-agents';
import {
  resolveLaunchLiveShareQuote,
  type DaemonLiveShareQuotes,
} from './chat-live-share-quotes';
import {
  createDaemonChatRunEnds,
  type DaemonChatRunEnd,
} from './chat-host-served-chats';
import {
  DAEMON_CHAT_AGENT_SEND_GRANT,
  resolveDaemonChatStorageDirectory,
  retiredChatScopeReason,
  ChatTurnLaunchAttemptsSaturatedError,
  isChatTurnWakeNamespace,
  isUnclaimedAnswerAttempt,
  newestChatTurnRun,
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import {
  revokeNoticeId,
  SCOPED_CALLER_FAMILIES,
  SCOPED_CALLER_MAX_UNLAUNCHED,
  sentByScopedCaller,
} from './scoped-caller-families';
import {
  createScopedCallerRuns,
  scopedRunningLimit,
  sharesBrowser,
} from './scoped-caller-runs';

export { latestMessageTurnId, latestUserMessageId, takenRowOf };

export interface DaemonChatTurnAttemptKey {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly eventNamespace: string;
  readonly admissionGeneration: number;
}

export type DaemonChatRetryAttemptKey = Pick<
  DaemonChatTurnAttemptKey,
  'scope' | 'chatId' | 'messageId'
>;

export interface VouchedPayer {
  readonly vouched: string | undefined;
  readonly now: () => Promise<string | undefined>;
}

export interface RetrySettings {
  readonly planMode: boolean;
  readonly deferredToolsAllowed: boolean;
  readonly account?: string;
  readonly agent?: 'claude' | 'codex';
  readonly payer?: string;
  readonly ranWithoutAsking?: true;
}

export interface DaemonChatRetryProof {
  readonly retriesServiceSent?: true;
  readonly provider?: 'codex';
  readonly ollama?: true;
  readonly settings?: RetrySettings;
  readonly continuesSession?: string;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly isLive: () => boolean;
  readonly stoppedByPerson?: () => boolean;
  readonly senderAllowed?: () => Promise<boolean>;
  readonly samePayer?: (payer: VouchedPayer | undefined) => Promise<boolean>;
  readonly onRunEnd?: () => void;
  readonly onRunResult?: (
    run: DaemonChatTurnRun,
    outcome: ChatTurnRunOutcome,
  ) => void;
}

export type DaemonChatTurnLaunchReceipt = CoreChatTurnLaunchReceipt;

export type DaemonChatTurnLaunchResult = CoreChatTurnLaunchResult;

export type DaemonChatTurnAttemptStopOutcome =
  | 'stopped'
  | 'already_settled'
  | 'not_found';

export interface DaemonChatTurnAttemptMint {
  readonly manualResume?: boolean;
  readonly automatic?: boolean;
  readonly writtenByPerson?: true;
  readonly automationRun?: true;
  readonly scheduledRun?: ChatTurnLaunchAttemptRecord['scheduledRun'];
  readonly automationGrants?: ChatTurnLaunchAttemptRecord['automationGrants'];
  readonly voiceHandoff?: true;
  readonly continuesAutomated?: true;
  readonly initializedBotProvider?: true;
  readonly quickTurn?: true;
  readonly key: DaemonChatTurnAttemptKey;
  readonly intent?: CoreChatTurnLaunchIntent;
  readonly queueEntryId?: string;
  readonly asyncQuestionId?: string;
  readonly agentSend?: ChatTurnLaunchAttemptRecord['agentSend'];
  readonly agentSessionRules?: ChatTurnLaunchAttemptRecord['agentSessionRules'];
  readonly agentSent?: ChatTurnLaunchAttemptRecord['agentSent'];
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly stagedTextDigest?: string;
  readonly stagedText?: string;
  readonly stagedFilesDigest?: string;
  readonly asyncAnswer?: ChatTurnLaunchAttemptRecord['asyncAnswer'];
  readonly deviceStart?: ChatTurnLaunchAttemptRecord['deviceStart'];
  readonly planImplementation?: ChatTurnLaunchAttemptRecord['planImplementation'];
  readonly planLinksBefore?: readonly string[];
  readonly planFromFullWindow?: true;
  readonly remoteBridge?: ChatTurnLaunchAttemptRecord['remoteBridge'];
  readonly queuedBehindHost?: ChatTurnLaunchAttemptRecord['queuedBehindHost'];
  readonly pairedSender?: ChatTurnLaunchAttemptRecord['pairedSender'];
  readonly hiddenContext?: ChatTurnLaunchAttemptRecord['hiddenContext'];
  readonly requiredAccountProxyConnectionId?: string;
  readonly expectedAccount?: string;
  readonly sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'];
  readonly queuedPayer?: ChatTurnLaunchAttemptRecord['queuedPayer'];
  readonly pendingSystemInstructionIds?: ChatTurnLaunchAttemptRecord['pendingSystemInstructionIds'];
  readonly scoped?: true;
  readonly waitsForCheckout?: true;
}

export interface DaemonChatTurnRun {
  readonly scopeRemoved?: true;
  readonly missingSession?: string;
  readonly framesDrained?: true;
  readonly stopped?: true;
  readonly endSaved?: true;
  readonly onRecorded?: (
    outcome: ChatTurnRunOutcome,
    shown: ChatTurnRunOutcome,
    turnEnded: boolean,
  ) => void;
  readonly sessionUnsaved?: { readonly over: string | null };
  readonly promptNotHandedOver?: true;
  readonly deliveryProved?: true;
  readonly stopAsked?: true;
  readonly scope: DaemonChatTurnAttemptKey['scope'];
  readonly chatId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
  readonly unconfirmed?: true;
  readonly mayStillRun?: true;
  readonly revoked?: true;
  readonly host?: 'electron_main';
  readonly transcriptIncomplete?: true;
  readonly scoped?: true;
}

export type DaemonChatTurnRunEnd = 'ended' | 'already_settled' | 'not_found';

export interface DesktopTurnDispatch {
  readonly params: WorkerAgentTurnRunParams;
  readonly signal: AbortSignal;
  readonly sink: TurnEventSink;
  bound(run: DaemonChatTurnRun, binding: DaemonAgentTurnBinding): void;
}

export type QueueDispatch = {
  readonly workHasOtherPayer?: (
    payer: Pick<AttestedBilling, 'route' | 'leaseId'>,
  ) => boolean;
  readonly answer?: true;
  readonly attemptRef: string;
  readonly onRetired: () => void;
  readonly reportHandoff?: (handedOff: boolean) => void;
  readonly onUnconfirmedEnd: () => void;
  readonly mayClaim?: SenderClaimCheck;
  readonly runNow?: true;
  readonly checkRemotePairing?: () => Promise<boolean>;
};

export interface DaemonChatStopQueuedOptions {
  readonly offerResume?: boolean;
  readonly stopParked?: boolean;
  readonly keepPrompt?: boolean;
  readonly keepWaiting?: boolean;
  readonly attemptRef?: string;
}

const NO_LAUNCH_MODEL: CoreChatTurnLaunchIntent['model'] = {
  selectedModelId: null,
  thinkingLevel: null,
  speed: null,
  contextWindow: null,
};

export interface ChatBillingChoice {
  readonly aiCreditsRouting?: Parameters<typeof isAiCreditsRoutingInEffect>[0];
  readonly subscriptionBillingOverride?: boolean;
}

interface FollowUpTab extends ChatBillingChoice {
  readonly providerType?: string;
  readonly model?: unknown;
}

export type DelegateSent = (
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  messageId: string,
) => boolean;

export interface DaemonChatTurnAttempts {
  readonly codexOpening?: (
    attempt: DaemonChatTurnAttemptKey & PinnedConnection,
    tab: ChatTab,
    intent: unknown,
  ) => ReturnType<DaemonCodexOpeningReader>;
  readonly claudeSetupNeedsMain?: QueuedToolsOnPorts['claudeSetupNeedsMain'];
  readonly appServesCoworkCopilot?: QueuedToolsOnPorts['appServesCoworkCopilot'];
  readonly coworkSecretsPass?: CoworkSecretsCheck;
  readonly canLimitWholeTurn?: QueuedToolsOnPorts['canLimitWholeTurn'];
  readonly mainHosted?: DaemonChatMainHosted;
  readonly delegateSent?: DelegateSent;
  toolsOnUse?(
    key: DaemonChatTurnAttemptKey,
    tab: ChatTab,
    intent: CoreChatTurnLaunchIntent | undefined,
    view: ChatTurnLaunchAttemptsView | undefined,
    source: Parameters<typeof queuedMainReason>[4],
  ): ReturnType<typeof queuedToolsOnUse>;
  pairedRowRefusal?(
    key: DaemonChatTurnAttemptKey,
    tab: ChatTab,
    intent: CoreChatTurnLaunchIntent | undefined,
    view: ChatTurnLaunchAttemptsView,
    sent: {
      readonly request: QueuedRequest;
      readonly pairedSender: NonNullable<
        ChatTurnLaunchAttemptRecord['pairedSender']
      >;
      readonly waitsForSignIn: boolean;
      readonly onUnchecked?: (noteRefusal: () => void) => void;
      readonly onKept?: (keptBy: string) => void;
    },
  ): Promise<string | undefined>;
  readonly startsForDevice?: (
    scope: DaemonChatTurnAttemptKey['scope'],
    intent: CoreChatTurnLaunchIntent | undefined,
  ) => boolean;
  scopeRemoved?(storageDirectory: string): void;
  endCheckoutWaits?(scope: LaunchInput['scope']): Promise<void>;
  readonly ownerAtSend?: (
    workspaceId: string,
    chat?: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ) => Promise<ChatTurnLaunchAttemptRecord['sentOwner']>;
  readonly ownerForStandIn?: (
    workspaceId: string,
  ) => Promise<ChatTurnLaunchAttemptRecord['sentOwner']>;
  readonly ownerAtStart?: (
    workspaceId: string,
  ) => Promise<ChatTurnLaunchAttemptRecord['sentOwner']>;
  readonly standInLogin?: (
    owner: ChatTurnLaunchAttemptRecord['sentOwner'],
  ) => string | undefined;
  readonly modelDefault?: DaemonTurnModelDefault;
  readonly followUpBilling?: (request: {
    readonly chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>;
    readonly tab: FollowUpTab;
    readonly onDefaultRoute?: (route: LaunchDefaultRoute) => void;
    readonly intent: CoreChatTurnLaunchIntent | undefined;
    readonly waits: boolean;
  }) => Promise<
    | ((
        tab: FollowUpTab,
      ) => DaemonTurnBillingBlock | 'needs_default' | undefined)
    | undefined
  >;
  readonly queuedAgentPayer?: (message: {
    readonly key: DaemonChatTurnAttemptKey;
    readonly tab: ChatTab;
    readonly intent: CoreChatTurnLaunchIntent;
  }) => Promise<(tab: ChatTab) => ChatTurnLaunchAttemptRecord['queuedPayer']>;
  steerOwnerRevision?(workspaceId: string): Promise<string | undefined>;
  launchWorker?(
    dispatch: DesktopTurnDispatch,
  ): Promise<DaemonChatTurnLaunchResult>;
  returnInterrupted?(
    scope: DaemonChatTurnAttemptKey['scope'],
    chatId?: string,
  ): Promise<void>;
  cancelRefused?(
    key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId' | 'messageId'>,
    receipt: DaemonChatTurnLaunchReceipt,
    reason?: 'split_locked',
  ): Promise<void>;
  mint(
    tx: ChatStateTransactionContext,
    mint: DaemonChatTurnAttemptMint,
  ): DaemonChatTurnLaunchReceipt;
  launch(
    params: CoreChatTurnLaunchParams,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnLaunchResult>;
  launchQueued(
    key: DaemonChatTurnAttemptKey,
    queueEntryId: string,
    dispatch?: QueueDispatch,
  ): Promise<DaemonChatTurnLaunchResult>;
  launchRetry(
    key: DaemonChatRetryAttemptKey,
    proof: DaemonChatRetryProof,
  ): Promise<DaemonChatTurnLaunchResult>;
  adoptQueued(
    request: QueuedRequest,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined>;
  giveToMain?(
    request: QueuedRequest,
    queueEntryId: string,
  ): Promise<'marked' | 'ended' | 'ordinary' | 'held' | undefined>;
  retrySettings?(turnRunId: string): RetrySettings | undefined;
  payerNow?(
    key: DaemonChatRetryAttemptKey,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<{ readonly payer?: VouchedPayer } | 'changed' | undefined>;
  savedAgent?(model: string): TurnAgent | undefined;
  saveOllamaAgent?(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    intent: CoreChatTurnLaunchIntent | undefined,
  ): Promise<boolean>;
  readonly runKeepsPayer?: DaemonChatTurnAttemptFacts['runKeepsPayer'];
  readonly runKeepsOwner?: DaemonChatTurnAttemptFacts['runKeepsOwner'];
  followUpModel?(message: {
    readonly scope: DaemonChatTurnAttemptKey['scope'];
    readonly executionContext: string | undefined;
    readonly sentOwner: ChatTurnLaunchAttemptRecord['sentOwner'];
    readonly model: string;
  }): Promise<string>;
  retireUnlaunchedAnswers?(
    scope: DaemonChatTurnAttemptKey['scope'],
    orphaned: (attemptRef: string) => boolean,
  ): Promise<void>;
  awaitHandoff(attemptRef: string): Promise<void>;
  retireRetry(
    key: DaemonChatRetryAttemptKey,
    receipt: DaemonChatTurnLaunchReceipt,
  ): Promise<void>;
  foregroundFree(key: DaemonChatTurnAttemptKey): boolean;
  hasStartingTurn?(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ): boolean;
  foregroundReleased(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ): void;
  turnRuns?(key: DaemonChatTurnAttemptKey): boolean;
  ending?(turnRunId: string): boolean;
  foregroundKnown(key: DaemonChatTurnAttemptKey): Promise<boolean>;
  launchWake?(
    this: void,
    params: CoreChatTurnLaunchParams,
    ctx: CanopyHandlerContext,
    chat?: {
      readonly approvalDefault?: () => Promise<string | undefined>;
    },
  ): Promise<DaemonChatTurnLaunchResult>;
  inspect?(
    params: CoreChatTurnLaunchParams,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnLaunchResult>;
  lookup(
    key: DaemonChatTurnAttemptKey,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnLaunchResult | undefined>;
  running(
    scope: DaemonChatTurnAttemptKey['scope'],
  ): Promise<readonly DaemonChatTurnRun[]>;
  settleRun(
    run: DaemonChatTurnRun,
    outcome: ChatTurnRunOutcome,
    reason?: 'abandoned' | 'withdrawn',
    restart?: boolean,
  ): Promise<DaemonChatTurnRunEnd>;
  stopLive(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    turnRunId?: string,
  ): boolean;
  park(
    key: DaemonChatTurnAttemptKey,
    blockingTurnId: string,
  ): Promise<DaemonChatTurnLaunchResult>;
  stop(
    exact: CoreChatTurnCancelAttempt & { readonly drainedFrom?: string },
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnAttemptStopOutcome>;
  awaitsCheckout?(
    scope: DaemonChatTurnAttemptKey['scope'],
    record: ChatTurnLaunchAttemptRecord,
  ): Promise<boolean>;
  holds(turnRunId: string): boolean | undefined;
  launching(attemptRef: string): boolean;
  holdsUnconfirmed?(turnRunId: string): boolean;
  holdChildren?(turnRunId: string): () => void;
  holdMessage?(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    messageId: string,
  ): () => void;
  handedOverScopes?(
    chatId: string,
    messageId: string,
  ): readonly DaemonChatTurnAttemptKey['scope'][];
  unconfirmedUnderWay?(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ): boolean;
  spentHandoffs?(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ): readonly {
    readonly turnRunId: string;
    readonly settled: Promise<void>;
  }[];
  stopQueued(
    key: DaemonChatTurnAttemptKey,
    stopRequestId: string,
    options?: DaemonChatStopQueuedOptions,
  ): Promise<DaemonChatTurnAttemptStopOutcome>;
  stopRevoked(
    scope: DaemonChatTurnAttemptKey['scope'],
    attempt: Pick<
      ChatTurnLaunchAttemptRecord,
      'attemptRef' | 'chatId' | 'messageId'
    >,
    queueEntryId: string,
    shown?: string,
  ): Promise<boolean>;
  retireOffered(
    scope: DaemonChatTurnAttemptKey['scope'],
    attempt: Pick<
      ChatTurnLaunchAttemptRecord,
      'attemptRef' | 'chatId' | 'messageId'
    >,
    queueEntryId: string,
    shown?: string,
  ): Promise<boolean>;
  endWaitingRow?(
    scope: DaemonChatTurnAttemptKey['scope'],
    attempt: ChatTurnLaunchAttemptRecord,
    queueEntryId: string,
    shown: string,
    behindReply?: boolean,
  ): Promise<boolean>;
  onRunEnded?(listener: (end: DaemonChatRunEnd) => void): () => void;
  launchingScopes(
    chatId: string,
    messageId: string,
  ): readonly DaemonChatTurnAttemptKey['scope'][];
  withdrawOnRevoke(
    scoped: CanopyScopedCall,
    key: DaemonChatTurnAttemptKey,
    receipt: DaemonChatTurnLaunchReceipt,
    callerId: string,
  ): void;
  reserveUnlaunched(
    callerId: string,
    scope: DaemonChatTurnAttemptKey['scope'],
  ): Promise<(() => void) | undefined>;
  stopUnrecorded(
    message: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId' | 'messageId'>,
    exact?: { readonly attemptRef: string; readonly turnRunId?: string },
  ): boolean;
  desktopScopes(
    chatId: string,
    messageId: string,
  ): readonly DaemonChatTurnAttemptKey['scope'][];
  counts(): DaemonChatTurnAttemptCounts;
  startedHere?(): ReadonlyMap<string, DaemonChatStartedAttempt>;
  handingOff?(attemptRef: string): boolean;
  framesSaved?(limit: Promise<unknown>): Promise<boolean>;
}

export type DaemonChatStartedAttempt = Pick<
  DaemonChatTurnAttemptKey,
  'scope' | 'chatId' | 'messageId'
> & { readonly wake?: true };

export type DaemonChatTurnAttemptCounts = {
  readonly minted: number;
  readonly claimed: number;
  readonly dispatched: number;
  readonly parked: number;
  readonly stopped: number;
  readonly refused: Readonly<Record<string, number>>;
  readonly revokeFailed?: number;
};

export const DAEMON_CHAT_TURN_LAUNCH_OPERATIONS = [
  'core.chat.turn.launch',
] as const;

export const DAEMON_CHAT_TURN_LAUNCH_MODULE = 'core.daemon.chat-turn-launch';

const REFUSED_CODE = 'core.chat.turn.launch.refused';

export type DaemonChatTurnBillingRefusal = Extract<
  CoreChatTurnLaunchRefusal,
  `billing_${string}`
>;

const BILLING_REFUSAL_MESSAGES = {
  ...CHAT_CREDITS_REFUSAL_MESSAGES,
  billing_account_proxy_unavailable:
    "Couldn't send this message through the account proxy. Check it in Settings, or choose another provider for this chat.",
  billing_model_gateway_unavailable:
    "Couldn't send this message through your AI gateway. Check your gateway key in Providers, or choose another model.",
  billing_choice_changed:
    'What pays for this chat changed after you pressed Send, so nothing was sent. Check the provider shown below the message box, then send again.',
  billing_choice_missing:
    "Couldn't confirm what pays for this message, so nothing was sent. Check the provider shown below the message box, then send again.",
  billing_usage_limit:
    'You reached your usage limit, so nothing was sent. Wait for it to reset, or choose another provider for this chat.',
  ...CORE_CHAT_PINNED_RESUME_MESSAGES,
} satisfies Record<DaemonChatTurnBillingRefusal, string>;

const REFUSAL_MESSAGES: Partial<Record<CoreChatTurnLaunchRefusal, string>> = {
  native_auth:
    "Couldn't use this chat's agent, so nothing was sent. Check that it's signed in and that the app is up to date, or choose another provider for this chat, then send again.",
  model_policy_blocked: TURN_MODEL_POLICY_BLOCKED_MESSAGE,
  ...BILLING_REFUSAL_MESSAGES,
};

export function chatTurnLaunchRefused(
  reason: CoreChatTurnLaunchRefusal,
  claimState?: ChatTurnLaunchAttemptRecord['state'],
  promptWritten?: boolean,
  promptNotHandedOver?: boolean,
  evidence?: 'promptAccepted' | 'automaticWithdrawal' | 'cancelledByUser',
  message?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind:
      reason === 'peer_required'
        ? 'permission_denied'
        : reason === 'receipt_spent' ||
            reason === 'intent_changed' ||
            reason === 'generation_superseded'
          ? 'conflict'
          : 'failed_precondition',
    code: REFUSED_CODE,
    message:
      message ??
      REFUSAL_MESSAGES[reason] ??
      'The chat turn launch was refused.',
    details: {
      reason,
      ...(claimState && { claimState }),
      ...(promptWritten && { promptWritten: true }),
      ...(promptNotHandedOver && { promptNotHandedOver: true }),
      ...(evidence && { [evidence]: true }),
      ...(message === ORGANIZATION_WORK_UNSERVED_MESSAGE && {
        organizationWorkUnserved: true,
      }),
      ...(message === UNKNOWN_SEND_OWNER_MESSAGE && { sendOwnerUnknown: true }),
      ...(isBotOwnerRefusalMessage(message) && { botOwnerRefusal: message }),
    },
    retry: { kind: 'never' },
  });
}

const deviceSecretsRefused = (): CanopyOperationError =>
  chatTurnLaunchRefused(
    'secrets_present',
    undefined,
    undefined,
    undefined,
    undefined,
    DEVICE_SECRETS_REFUSED,
  );

const isDeviceSecretsRefusal = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.message === DEVICE_SECRETS_REFUSED;

const accountRefused = (reason: ExpectedAccountRefusal): CanopyOperationError =>
  chatTurnLaunchRefused(
    'native_auth',
    undefined,
    undefined,
    undefined,
    undefined,
    EXPECTED_ACCOUNT_MESSAGES[reason],
  );

const LOGIN_REFUSAL_MESSAGES = {
  shell: CORE_CHAT_SHELL_LOGIN_MESSAGE,
  unknown: CORE_CHAT_LOGIN_UNKNOWN_MESSAGE,
  claude:
    "The background service isn't signed in to Claude with a verified subscription. As the Linux user who runs the service, run ./claude auth login in the service's current folder. Then send the message again.",
  claude_route:
    "The background service can only use a Claude subscription for this chat. It can't use a provider key. Check what pays for this chat, then send the message again.",
  codex:
    "The background service can't run Codex chats, even if you're signed in. Choose another model, then send the message again.",
  account_changed:
    'The background service is signed in to another account. Sign in to the account you used for this chat, then send the message again.',
  account_unknown:
    "The background service couldn't verify which account is signed in. Check your account, then send the message again.",
  folder_unread: CLAUDE_FOLDER_UNREAD,
  folder_signed_out:
    "This message wasn't sent, because nobody is signed in to Claude in the folder that CLAUDE_CONFIG_DIR names. Sign in there, then send it again.",
} as const;

const loginRefused = (
  reason: keyof typeof LOGIN_REFUSAL_MESSAGES,
): CanopyOperationError =>
  chatTurnLaunchRefused(
    'native_auth',
    undefined,
    undefined,
    undefined,
    undefined,
    LOGIN_REFUSAL_MESSAGES[reason],
  );

const OWN_LOGINS_ONLY_MESSAGE =
  "The background service can use only its own logins, so it can't use what pays for this chat, and nothing was sent. To use the app's logins, restart the service without --agent-custody daemon.";

const isLoginRefusalMessage = (message: string): boolean =>
  Object.values(LOGIN_REFUSAL_MESSAGES).some((each) => each === message);

export const loginRefusalShown = (error: unknown): string | undefined =>
  error instanceof CanopyOperationError &&
  (isLoginRefusalMessage(error.payload.message) ||
    error.payload.message === USAGE_LIMIT_REACHED_ADVICE ||
    error.payload.message === USAGE_LIMIT_UNREAD_ADVICE)
    ? error.payload.message
    : undefined;

function chatTurnWakeRefused(
  reason: DaemonChatWakeRefusal,
): CanopyOperationError {
  if (reason === 'host_unavailable') return chatTurnLaunchRefused(reason);
  const settling = reason === 'wake_stop_settling';
  return new CanopyOperationError({
    kind: settling ? 'unavailable' : 'failed_precondition',
    code: REFUSED_CODE,
    message: 'The chat takes no turn that nobody sent now.',
    details: { reason },
    retry: settling
      ? {
          kind: 'same_idempotency_key',
          delayMs: CORE_CHAT_TURN_LAUNCH_WAKE_SETTLE_RETRY_MS,
        }
      : { kind: 'never' },
  });
}

export class ChatTurnWaitsForMainError extends CanopyOperationError {
  constructor() {
    super(chatTurnLaunchRefused('host_unavailable').payload);
  }
}

const BILLING_REFUSAL_SHOWN = {
  moved:
    'Your account or billing changed while this message was starting. Send it again.',
  unread:
    "Couldn't read your billing settings while this message was starting. Send it again.",
} as const;

class UnsureLaunchRefusalError extends CanopyOperationError {
  constructor(
    reason: CoreChatTurnLaunchRefusal,
    readonly unsure: 'unanswered' | 'may_clear' | 'keeps_place',
    readonly gatewayUnread?: boolean,
    refusal = chatTurnLaunchRefused(reason),
  ) {
    super(refusal.payload);
  }
}

class ChatFolderMissingError extends UnsureLaunchRefusalError {
  constructor() {
    super('cwd_unbound', 'may_clear');
  }
}

const couldNotRead = (error: unknown): boolean =>
  error instanceof UnsureLaunchRefusalError &&
  error.unsure === 'may_clear' &&
  !(error instanceof ChatFolderMissingError);

class BillingMovedError extends UnsureLaunchRefusalError {
  constructor(
    readonly state: keyof typeof BILLING_REFUSAL_SHOWN,
    shown = false,
  ) {
    if (shown)
      super(
        state === 'moved' ? 'billing_choice_changed' : 'billing_choice_missing',
        'keeps_place',
      );
    else
      super(
        'native_auth',
        'keeps_place',
        undefined,
        chatTurnLaunchRefused(
          'native_auth',
          undefined,
          undefined,
          undefined,
          undefined,
          BILLING_REFUSAL_SHOWN[state],
        ),
      );
  }
}

class TurnAgentLaunchRefusedError extends CanopyOperationError {
  constructor(reason: CoreChatTurnLaunchRefusal, message: string) {
    const { payload } = chatTurnLaunchRefused(reason);
    super({ ...payload, message });
  }
}

export class QueuedLaunchTriedAgainError extends CanopyOperationError {
  constructor(
    refusal: CanopyOperationError,
    readonly retryInMs?: number,
  ) {
    super(refusal.payload);
  }
}

const STAND_IN_MOVES_MAX = 2;

type LaterArguments<F> = F extends (
  first: never,
  ...later: infer Later
) => unknown
  ? Later
  : never;

export const APP_TOKEN_PAYS_MESSAGE =
  "This message wasn't sent, because an API key, sign-in token or Claude folder you set for this chat's agent can't be used here. Remove it and sign in to the agent instead, then send your message again.";

class AppTokenPaysError extends CanopyOperationError {
  constructor(projectId: string) {
    super(
      chatTurnLaunchRefused(
        'native_auth',
        undefined,
        undefined,
        undefined,
        undefined,
        isWorkflowAssistantProject(projectId)
          ? WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE
          : APP_TOKEN_PAYS_MESSAGE,
      ).payload,
    );
  }
}

const CODEX_KEY_REFUSED: Readonly<Record<DaemonCodexKeyRefusal, string>> = {
  codex_settings_unread: CODEX_SETTINGS_UNREAD,
  organization_key: ORGANIZATION_KEY_REFUSAL,
};
const CODEX_KEY_TEXTS: readonly string[] = Object.values(CODEX_KEY_REFUSED);

const codexKeyRefused = (reason: DaemonCodexKeyRefusal): CanopyOperationError =>
  chatTurnLaunchRefused(
    'native_auth',
    undefined,
    undefined,
    undefined,
    undefined,
    CODEX_KEY_REFUSED[reason],
  );

const REFUSED_RETRIES = 5;
const TOOLS_CHECKS_MAX = 8;
const NO_APP_WAIT_MS = 24 * 60 * 60_000;
const NO_APP_RETRY_MS = 5 * 60_000;
const NO_APP_STEP_MAX_MS = 2 * NO_APP_RETRY_MS;
const NO_APP_FIRST_STEP_MS = 60_000;
const REFUSED_RETRY_MS = 500;
const HELD_AT_CLAIM_RETRY_MS = 1_000;
const CHECKOUT_RECHECK_MS = 1_000;
const CHECKOUT_REREADS = 3;
const CHECKOUT_REREAD_MS = 100;
const CHECKOUT_CANCELLED = 'Worktree setup was cancelled.';
const CHECKOUT_ARCHIVED =
  "This message wasn't sent because its worktree was being archived.";
const CHECKOUT_MESSAGE_LEFT =
  "A message still waits for this worktree, so it wasn't archived. Try again.";
const CHECKOUT_STOPPED =
  "You stopped this message while its worktree was being set up, so it wasn't sent.";
const CHECKOUT_WAIT = 'worktree_setup';

export const checkoutUnfinished = (
  state: 'pending' | 'failed',
): CanopyOperationError =>
  chatTurnLaunchRefused(
    'cwd_unbound',
    undefined,
    undefined,
    undefined,
    undefined,
    state === 'failed' ? CHECKOUT_FAILED : CHECKOUT_PENDING,
  );

const isUnclaimedRow = ({
  claim,
  state,
}: Pick<ChatTurnLaunchAttemptRecord, 'claim' | 'state'>): boolean =>
  !claim && (state === 'admitted' || state === 'parked');

const APP_WORK_RETRY_MS = 5_000;
const WORKFLOW_AGENT_CHANGED_MESSAGE =
  "This chat's agent changed while the message was being sent, so nothing was sent. Send it again.";

const QUEUED_REFUSAL_SHOWN: Partial<Record<CoreChatTurnLaunchRefusal, string>> =
  {
    cwd_unbound:
      "Couldn't open this chat's folder. Check that it still exists, then send your message again.",
    secret_guards_unavailable:
      "Couldn't check for saved secrets, so this queued message wasn't sent. Send it again when the chat is free.",
    secrets_present:
      "Couldn't send a queued message while secrets are saved. Send it again when the chat is free.",
    approval_clients_without_ambient_fact:
      "Couldn't send a queued message with full access while secrets may be shared. Send it again when the chat is free.",
    native_auth:
      "Couldn't use this chat's agent for a queued message. Check that it's signed in, then send your message again.",
    model_policy_blocked: TURN_MODEL_POLICY_BLOCKED_MESSAGE,
    ...BILLING_REFUSAL_MESSAGES,
  };

const DIRECT_LOGIN_REFUSED =
  "Couldn't use this chat's agent. Check that it's signed in on this computer, then send your message again.";

const NOT_SIGN_IN_REFUSED = {
  route:
    "The background service can't run this chat with its current settings.",
  route_unread:
    "The background service couldn't check this chat's settings. Send your message again.",
  limit_reached: USAGE_LIMIT_REACHED_ADVICE,
  limit_unread: USAGE_LIMIT_UNREAD_ADVICE,
};
const wakeUpSignedOut = (agent: string): string =>
  `${agent} isn't signed in on this computer, so this wake-up didn't run. Sign in to ${agent}, then send a message to continue.`;
const NOT_SIGN_IN_TEXTS: readonly string[] = Object.values(NOT_SIGN_IN_REFUSED);

class QueuedPreparationRefusal extends CanopyOperationError {
  constructor(message: string) {
    super({ ...chatTurnLaunchRefused('harness_unavailable').payload, message });
  }
}

function ownRefusalText(
  error: unknown,
  reason: CoreChatTurnLaunchRefusal,
): string | undefined {
  const said =
    error instanceof CanopyOperationError ? error.payload.message : '';
  return NOT_SIGN_IN_TEXTS.includes(said) ||
    CODEX_KEY_TEXTS.includes(said) ||
    said === OWN_LOGINS_ONLY_MESSAGE ||
    said === CONTINUED_MODEL_UNPROVEN_MESSAGE ||
    said === APP_TOKEN_PAYS_MESSAGE ||
    isBotOwnerRefusalMessage(said) ||
    said === WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE ||
    isLoginRefusalMessage(said) ||
    (error instanceof TurnAgentLaunchRefusedError &&
      reason !== 'model_policy_unavailable')
    ? said
    : undefined;
}

function queuedRefusalEnd(
  error: unknown,
): { reason: CoreChatTurnLaunchRefusal; shown: string } | undefined {
  if (
    error instanceof CanopyOperationError &&
    (error instanceof QueuedPreparationRefusal ||
      refusalReason(error) === 'persistent_unconfirmed' ||
      error.payload.message === WORKFLOW_ASSISTANT_MODELS_MESSAGE ||
      error.payload.message === TURN_VARIABLES_WITHHELD)
  )
    return { reason: 'harness_unavailable', shown: error.payload.message };
  if (
    error instanceof UnsureLaunchRefusalError &&
    error.unsure === 'keeps_place'
  )
    return undefined;
  const reason = launchRefusalOf(error);
  if (!reason) return undefined;
  const shown = ownRefusalText(error, reason) ?? QUEUED_REFUSAL_SHOWN[reason];
  return shown === undefined ? undefined : { reason, shown };
}

const QUEUED_PLAN_MODE_UNSERVED =
  "A queued message can't run in plan mode yet. Send it again when the chat is free.";
const SAVED_PLAN_MODE_UNSERVED =
  "This message was saved in plan mode, and Codex can't use this chat's MCP servers in plan mode. Send it again to run it without plan mode.";
const QUEUED_FOR_MAIN_UNSERVED =
  "This message can't run from the queue. Send it again when the chat is free.";

const PAIRED_ROW_UNSERVED =
  "Couldn't send your message. This chat can't run in the background service yet.";

export function chatTurnWaitsInQueue(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: REFUSED_CODE,
    message: 'This message waits behind the ones sent before it.',
    details: { reason: 'not_first' },
    retry: { kind: 'never' },
  });
}

function refusalReason(error: unknown): unknown {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== REFUSED_CODE
  )
    return undefined;
  const { details } = error.payload;
  return typeof details === 'object' && details !== null && 'reason' in details
    ? details.reason
    : undefined;
}

const modeRank = (mode: string): number =>
  WORKER_AGENT_APPROVAL_MODES.findIndex((value) => value === mode);

export function assertNotWiderThanChat(
  saved: string | undefined,
  intent: Readonly<Record<string, unknown>> | undefined,
): void {
  const asked: unknown = Reflect.get(Object(intent?.approval), 'mode');
  if (saved === undefined || typeof asked !== 'string' || modeRank(asked) === 0)
    return;
  if (modeRank(saved) < 0) throw approvalUnreadable();
  if (modeRank(saved) < modeRank(asked)) throw approvalNarrowed(saved);
}

function hiddenContextOf(
  record: Pick<ChatTurnLaunchAttemptRecord, 'hiddenContext' | 'agentSend'>,
): {
  readonly hiddenContext: string | null;
  readonly hiddenContextKind?: string;
} {
  const hidden = record.hiddenContext ?? record.agentSend?.hiddenContext;
  return hidden
    ? { hiddenContext: hidden.text, hiddenContextKind: hidden.kind }
    : { hiddenContext: null };
}

export async function heldByQueuedResume(
  repository: ChatStateV2Repository,
  {
    scope,
    chatId,
    messageId,
  }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId' | 'messageId'>,
  record: ChatTurnLaunchAttemptRecord,
  view: ChatTurnLaunchAttemptsView,
): Promise<HeldByResume> {
  const queued = record.queueEntryId !== undefined;
  if (!queued && !keepsInterruptedLimits(record)) return {};
  const state = await repository.getState(scope, {
    chatIds: [chatId],
    ...(!queued && { messageAnchor: { messageId } }),
  });
  const request = queued
    ? queuedRowForAttempt(state, scope, record)?.request
    : state.tabsFile.tabs
        .find((tab) => tab.id === chatId)
        ?.messages.find((message) => message.id === messageId);
  const named = namedByResume(request);
  const interrupted = interruptedByResume(record, request, view);
  if (interrupted === 'unreadable') throw chatTurnLaunchRefused('not_admitted');
  if (!queued) return interrupted ? { interrupted } : {};
  const { tabsFile } =
    named === undefined
      ? state
      : await repository.getState(scope, {
          chatIds: [chatId],
          messageAnchor: { messageId, fallbackMessageId: named },
        });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab) return {};
  const behind = await readMessagesBehind(
    repository,
    scope,
    tab,
    resumedByWaiting(tab, messageId, request),
  );
  return {
    ...heldByWaitingResume(withMessages(tab, behind), record, request, view),
    ...(interrupted && { interrupted }),
  };
}

async function agentsResumedBy(
  repository: ChatStateV2Repository,
  {
    scope,
    chatId,
    messageId,
  }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId' | 'messageId'>,
  record: ChatTurnLaunchAttemptRecord,
): ReturnType<typeof unacceptedAgentsBehind> {
  const queued = record.queueEntryId !== undefined;
  const state = await repository.getState(scope, {
    chatIds: [chatId],
    ...(!queued && { messageAnchor: { messageId } }),
  });
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab) return [];
  const request = queued
    ? queuedRowForAttempt(state, scope, record)?.request
    : tab.messages.find(({ id }) => id === messageId);
  return unacceptedAgentsBehind(
    repository,
    scope,
    tab,
    resumedByWaiting(tab, messageId, request),
  );
}

export function approvalNarrowed(approvalMode: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: REFUSED_CODE,
    message: "The chat's approval mode is stricter than this claim's.",
    details: { reason: 'approval_widened', approvalMode },
    retry: { kind: 'never' },
  });
}

function approvalUnreadable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: REFUSED_CODE,
    message: "The chat's approval mode can't be read now.",
    details: { reason: 'approval_unavailable' },
    retry: { kind: 'never' },
  });
}

function claimForegroundHeld(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: REFUSED_CODE,
    message: 'The chat is busy; this message waits.',
    details: { reason: 'foreground_held' },
    retry: { kind: 'never' },
  });
}

function pairingNotConfirmed(
  reason: 'pairing_held' | 'pairing_unknown',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: REFUSED_CODE,
    message: "This message's device can't be confirmed as paired now.",
    details: { reason },
    retry: { kind: 'never' },
  });
}

export { ORGANIZATION_WORK_UNSERVED_MESSAGE };

const NOT_THIS_CLAIMS_END: ReadonlySet<unknown> = new Set([
  'receipt_spent',
  'generation_superseded',
  'peer_required',
  'stopped_before_handoff',
  'pairing_revoked',
]);

const deviceBusy = (
  record: Pick<ChatTurnLaunchAttemptRecord, 'deviceStart'>,
  inProject = record.deviceStart !== undefined,
): DeviceBotRefusal => ({
  reason: 'harness_unavailable',
  shown: inProject ? DEVICE_START_BUSY : DEVICE_BOT_BUSY,
});

const DEVICE_START_LIMIT_MS = 60_000;

interface PairedBotSender {
  readonly kind: 'device' | 'agent';
  readonly bridge: VoiceBridgeIdentity;
}

function pairedBotSender(
  projectId: string,
  record: ChatTurnLaunchAttemptRecord,
): PairedBotSender | undefined {
  if (
    record.stagedTextDigest !== undefined ||
    record.queueEntryId !== undefined ||
    (!isBotProjectId(projectId) && !record.deviceStart)
  )
    return undefined;
  if (record.remoteBridge)
    return { kind: 'device', bridge: record.remoteBridge };
  const agent = agentPairingOf(record);
  return agent && { kind: 'agent', bridge: agent };
}

function senderChatOf(record: ChatTurnLaunchAttemptRecord): string | undefined {
  const provenance = record.agentSend?.provenance;
  const chat: unknown =
    Reflect.get(Object(provenance?.agentOrigin), 'chatId') ??
    Reflect.get(Object(provenance?.sender), 'chatId') ??
    Reflect.get(Object(chatAgentSent(record.agentSent)?.sender), 'chatId');
  return typeof chat === 'string' ? chat : undefined;
}

const isTakenMessage = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.stagedText !== undefined &&
  !record.planImplementation &&
  !record.agentSend;

const DEVICE_SECRETS_SAVED =
  "Couldn't send this message while secrets are saved.";

function deviceRefusalShown(
  error: unknown,
  reason: CoreChatTurnLaunchRefusal,
): string {
  if (isDeviceSecretsRefusal(error)) return DEVICE_SECRETS_REFUSED;
  if (reason === 'secrets_present') return DEVICE_SECRETS_SAVED;
  const said = ownRefusalText(error, reason);
  if (said !== undefined && said !== CORE_CHAT_LOGIN_UNKNOWN_MESSAGE)
    return said;
  return REFUSAL_MESSAGES[reason] ?? REMOTE_PROMPT_NOT_STARTED;
}

function neverOpenedInMain(record: ChatTurnLaunchAttemptRecord): boolean {
  return record.claim
    ? record.claim.host === 'electron_main' &&
        (record.state === 'claimed' || record.state === 'parked')
    : record.state === 'admitted' &&
        record.queuedBehindHost === 'electron_main';
}

export function isPairingRevokedRefusal(error: unknown): boolean {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== REFUSED_CODE
  )
    return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'pairing_revoked'
  );
}

const ANSWER_RETIRING_REFUSALS: ReadonlySet<CoreChatTurnLaunchRefusal> =
  new Set<CoreChatTurnLaunchRefusal>([
    'cwd_unbound',
    'secret_guards_unavailable',
    'secrets_present',
    'approval_clients_without_ambient_fact',
    'native_auth',
    'billing_ai_credits_unavailable',
    'billing_account_proxy_unavailable',
    'billing_model_gateway_unavailable',
    'billing_organization_refused',
    'billing_choice_changed',
    'billing_choice_missing',
    'billing_usage_limit',
    'model_policy_blocked',
    'model_policy_unavailable',
    'harness_unavailable',
    'host_unavailable',
  ]);

export class RefusedBeforeSaveError extends CanopyOperationError {}

export function launchRefusalOf(
  error: unknown,
): CoreChatTurnLaunchRefusal | undefined {
  if (
    !(error instanceof CanopyOperationError) ||
    (error.payload.code !== REFUSED_CODE &&
      !(error instanceof RefusedBeforeSaveError))
  )
    return undefined;
  const reason: unknown = Reflect.get(Object(error.payload.details), 'reason');
  return typeof reason === 'string' &&
    (CORE_CHAT_TURN_LAUNCH_REFUSALS as readonly string[]).includes(reason)
    ? (reason as CoreChatTurnLaunchRefusal)
    : undefined;
}

export { queuesBehindMain } from './chat-turn-attempt-fields';

const MAX_STOP_FOLLOWS = 16;

export function providerStopUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The daemon does not serve this chat turn cancel.',
    details: {
      reason: 'action_unserved',
      requires: 'provider_stop',
      liveRun: 'daemon',
    },
    retry: { kind: 'never' },
  });
}

export function attemptStopPeerRequired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only the launching desktop may stop a launch attempt.',
    details: { reason: 'peer_required' },
    retry: { kind: 'never' },
  });
}

export function isPressedStop({
  stopRequestId,
  unlessQueued,
}: Pick<CoreChatTurnCancelAttempt, 'stopRequestId' | 'unlessQueued'>): boolean {
  return !unlessQueued && !stopRequestId.startsWith('chat-withdraw:');
}

export class DaemonChatTurnWithdrawnError extends Error {
  constructor(
    readonly queueEntryId: string,
    readonly attempt: Pick<
      ChatTurnLaunchAttemptRecord,
      'attemptRef' | 'admissionGeneration'
    >,
    readonly waitFor?: QueueLaunchWait,
    readonly retryInMs?: number,
  ) {
    super('The queued message went back to its queue.');
    this.name = 'DaemonChatTurnWithdrawnError';
  }
}

function uncomposed(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'execution_uncomposed' },
    retry: { kind: 'never' },
  });
}

function warnRevocationFailed(
  attemptRef: string,
  what: 'withdraw' | 'stop' | 'record' | 'notice',
): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      message: 'Ending the turn of a caller that lost access failed.',
      details: { attemptRef, what },
    })}\n`,
  );
}

const REVOKE_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 5_000, 20_000];

export const REVOKED_TURN_STILL_RUNS =
  'The remote access that started this turn ended, but the turn couldn’t be stopped. It may still be running. Stop it here.';
export const REVOKED_TURN_TOLD_TO_STOP =
  'This turn was told to stop. The chat couldn’t be updated, so it may still show as running.';
export const REVOKED_TURN_NOT_RECORDED =
  'This turn is no longer running. The chat couldn’t be updated, so it may still show as running.';

type FactState = 'absent' | 'present' | 'unknown';
type AttemptRef = DaemonChatTurnAttemptKey &
  PinnedConnection & {
    readonly attemptRef: string;
    readonly queuedOnThisDesktop?: true;
  };

type PayerAnswer = NonNullable<
  Awaited<ReturnType<NonNullable<DaemonChatTurnAttemptFacts['credential']>>>
>;

export type TurnBillingState = 'holds' | 'moved' | 'unread';
type BillingHolds = (
  chat: ChatBillingChoice | undefined,
) => Promise<TurnBillingState>;

interface AttestedBilling {
  readonly route: WorkerAgentTurnCredentialRoute;
  readonly leaseId?: string;
  readonly payer?: VouchedPayer;
  readonly choice?: CoreChatTurnBillingChoice;
  readonly bySelf?: true;
  readonly holds: BillingHolds;
  readonly discard: () => void;
}

const revokedStopKey = (attemptRef: string): string => `revoked:${attemptRef}`;

export interface DaemonWakeUpPayer {
  readonly billed: boolean;
  readonly onCredits: boolean;
  readonly creditsAreOff: () => Promise<boolean | undefined>;
  readonly signIn?:
    | { readonly signedOutOf: 'Claude' | 'Codex' }
    | 'unread'
    | undefined;
}

export interface DaemonChatTurnAttemptFacts {
  readonly runKeepsPayer?: (
    run: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'> & {
      readonly turnRunId: string;
    },
  ) => Promise<boolean>;
  readonly runKeepsOwner?: NonNullable<
    DaemonChatTurnAttemptFacts['runKeepsPayer']
  >;
  readonly payingOwner?: (
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ) => Promise<string | undefined>;
  readonly paysOnlyInApp?: (
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    provider: 'claude' | 'codex',
    model: string | null,
  ) => Promise<boolean | 'ask_app' | 'sign_in_unread'>;
  readonly claudeBilling?: (
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  ) => Promise<
    | ((
        routing: ChatBillingChoice['aiCreditsRouting'],
        choseSubscription: boolean,
        statesBilling?: boolean,
      ) => DaemonTurnBillingBlock | undefined)
    | undefined
  >;
  readonly noSecrets?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
    givenNone?: boolean,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly current: FactState;
        readonly allChats: FactState;
        readonly files: FactState;
        readonly ambient: FactState;
        readonly guarded?: boolean;
        readonly commandsGetValues?: boolean;
        readonly toolsGetValues?: boolean;
      }
    | undefined
  >;
  readonly ambient?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
    givenNone?: boolean,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly ambientTurn: 'no' | 'yes' | 'unknown';
      }
    | undefined
  >;
  readonly turnPayer?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<TurnPayer | undefined>;
  readonly wakeUpPayer?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<DaemonWakeUpPayer | undefined>;
  readonly credential?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
    expectedUnbilled?: UnbilledProvider,
    signIn?: string,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly defaultProfile: boolean;
        readonly equivalentCredentials: boolean;
        readonly attestedBilling?: AttestedBilling;
        readonly unsure?: 'unanswered' | 'may_clear' | 'keeps_place';
        readonly notSignIn?:
          | 'route'
          | 'route_unread'
          | 'limit_reached'
          | 'limit_unread';
        readonly gatewayUnread?: true;
        readonly billingRefusal?: DaemonChatTurnBillingRefusal;
        readonly ownLoginsOnly?: true;
        readonly signedInAs?: string;
        readonly claudeFolder?: string | null;
        readonly accountRefusal?: ExpectedAccountRefusal;
        readonly loginRefusal?: keyof typeof LOGIN_REFUSAL_MESSAGES;
        readonly appTokenPays?: true;
        readonly codexKeyRefusal?: DaemonCodexKeyRefusal;
        readonly creditsCannotPay?: true;
      }
    | undefined
  >;
  readonly credentialUnused?: (attemptRef: string) => void;
}

export interface DaemonChatTurnWithdrawn {
  readonly expired: () => boolean;
  readonly row: DaemonChatQueuedRow | undefined;
  readonly approvalMoved?: true;
  readonly waitFor?: QueueLaunchWait;
  settle(): void;
}

export type DaemonChatTurnHandoff = ((claimed: {
  readonly checksQueuedRules?: true;
  readonly denyRules?: readonly ApprovalRule[];
  readonly desktop?: DesktopTurnDispatch;
  readonly queueEntryId?: string;
  readonly vouchedHere?: true;
  readonly standsIn?: () => boolean;
  readonly manualResume?: boolean;
  readonly trackSettings?: (settings: RetrySettings) => () => void;
  readonly retrySettings?: RetrySettings;
  readonly continuesSession?: string;
  readonly retryReady?: (markedConsuming?: boolean) => Promise<boolean>;
  readonly retryWanted?: () => boolean;
  readonly retry?: true;
  readonly automatic?: true;
  readonly quick?: DaemonQuickTurn;
  readonly sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'];
  readonly automationRun?: true;
  readonly automationGrants?: ChatTurnLaunchAttemptRecord['automationGrants'];
  readonly onRetryEnd?: () => void;
  readonly onRetryResult?: DaemonChatRetryProof['onRunResult'];
  readonly onAcceptedIntent?: (intent: CoreChatTurnLaunchIntent) => void;
  readonly onWorkerRun?: (settled: Promise<void>) => void;
  readonly key: DaemonChatTurnAttemptKey;
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly requiredAccountProxyConnectionId?: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly admittedRevision?: number | null;
  readonly readmitted?: true;
  readonly liveShareQuote: string | null;
  readonly hiddenContext: string | null;
  readonly hiddenContextKind?: string;
  readonly agentSend?: ChatTurnLaunchAttemptRecord['agentSend'];
  readonly outsideAgent?: ExternalAgentSender;
  readonly stopRequested?: AbortSignal;
  readonly scoped?: true;
  readonly delegateSent?: (messageId: string) => boolean;
  readonly pendingInstructions?: readonly PendingInstruction[];
}) => Promise<
  | 'stop_requested'
  | 'accepted'
  | 'accept_failed'
  | 'harness_unavailable'
  | 'outcome_unknown'
  | 'foreground_held'
  | {
      readonly refusalDetails: Promise<{
        readonly historyUnavailable: boolean;
        readonly missingSession?: string;
        readonly unsent?: string;
      }>;
    }
  | 'history_unavailable'
  | { readonly missingSession: string }
  | { readonly unsent: string; readonly serviceCannotLoad?: true }
  | { readonly waitForWork: WaitForWork }
  | DaemonChatTurnWithdrawn
>) & {
  readonly framesSaved?: DaemonChatTurnFrameWriter['saved'];
};

export type DaemonChatLaunchAdmission = <T>(
  scope: { readonly projectId: string; readonly worktreeId: string },
  run: () => Promise<T>,
) => Promise<T>;

export interface DaemonChatTurnAttemptsOptions {
  readonly delegateSent?: DelegateSent;
  readonly runsBotTurns?: boolean;
  readonly agentRecovery?: {
    readonly dataRoot: string;
    subscribed(): boolean;
    now(): number;
  };
  readonly mainHosted?: DaemonChatMainHosted;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly botGate?: DaemonChatBotGate;
  readonly admitScope?: <T>(
    scope: DaemonChatTurnAttemptKey['scope'],
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly scopeClosing?: (scope: DaemonChatTurnAttemptKey['scope']) => boolean;
  readonly approvalRevision?: (chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => number | null;
  readonly approvalDefault?: DaemonTurnLaunchClaim['approvalDefault'];
  readonly workflowOwner?: (scopeId: string) => Promise<string>;
  readonly appWork?: ReadDaemonChatAppWork;
  readonly scheduledStanding?: (
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    messageId: string,
  ) => Promise<ScheduledStanding>;
  readonly agentSendCheck?: CheckDaemonAgentSend;
  readonly terminals?: DaemonChatTerminals;
  readonly preferredHarness?: (model: string) => Promise<string | undefined>;
  readonly readRules?: DaemonTurnLaunchClaim['readRules'];
  readonly fileRoots?: DaemonChatFileRoots;
  readonly voiceOnly?: boolean;
  readonly chatScopeWithoutWorktreeRows: (
    projectId: string,
    worktreeId: string,
  ) => 'cowork' | 'code_review' | null;
  readonly facts?: DaemonChatTurnAttemptFacts;
  readonly codexOpening?: DaemonCodexOpeningReader;
  readonly toolsOnPorts?: Omit<
    QueuedToolsOnPorts,
    'secrets' | 'paysOnlyInApp' | 'confirmPayer' | 'gatewayModels'
  >;
  readonly onWatcherTurn?: (turn: {
    readonly target: DaemonChatTurnAttemptKey['scope'] & {
      readonly chatId: string;
    };
    readonly messageId: string;
    readonly startedAt: number;
  }) => void;
  readonly modelPolicy?: TurnModelPolicyCheck;
  readonly turnAgents?: Pick<DaemonTurnAgents, 'start' | 'saved' | 'ofTurn'>;
  readonly gatewayModels?: Pick<DaemonGatewayModels, 'resolve'>;
  readonly isolatedOwnerFromRecords?: boolean;
  readonly standIn?: DaemonStandInSender;
  readonly workOwnership?: WorkOwnershipReader;
  readonly steerOwnerRevision?: DaemonChatTurnAttempts['steerOwnerRevision'];
  readonly modelDefault?: DaemonTurnModelDefault;
  readonly codexAccountModels?: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string> | null>;
  readonly handoff?: DaemonChatTurnHandoff;
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  readonly wakeBlocker?: (
    key: DaemonChatTurnAttemptKey,
  ) => { readonly turnId: string } | undefined;
  readonly foregroundBlocker?: (
    key: DaemonChatTurnAttemptKey,
  ) => { readonly turnId: string } | undefined;
  readonly wakeQueue?: (
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    drain: boolean,
  ) => void | Promise<void>;
  readonly ownershipKnown?: (key: DaemonChatTurnAttemptKey) => Promise<boolean>;
  readonly closing?: () => boolean;
  readonly onError?: (error: unknown, context: string) => void;
  readonly refusedRetryMs?: number;
  readonly refusedEndWait?: (delayMs: number) => Promise<void>;
  readonly queuedExpired?: (attemptRef: string) => boolean;
  readonly turnPlaces?: Pick<DaemonChatTurnPlaces, 'take'>;
  readonly ownershipAllowsAdmissionNow?: (
    key: DaemonChatTurnAttemptKey,
  ) => boolean;
  readonly admitLaunch?: DaemonChatLaunchAdmission;
  readonly serviceRestarting?: DaemonServiceRestarting;
  readonly holdForRestart?: (
    chat: DaemonChatTurnAttemptKey['scope'] & { readonly chatId: string },
  ) => Promise<boolean>;
  readonly handBack?: (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    record: ChatTurnLaunchAttemptRecord,
    scope: DaemonChatTurnAttemptKey['scope'],
  ) =>
    | { readonly queueEntryId: string; readonly mutations: ChatMutationList }
    | undefined;
  readonly providerStop?: {
    held(turnRunId: string): boolean;
    unconfirmed?(turnRunId: string): boolean;
    underWay?(turnRunId: string): boolean;
    spent?(turnRunId: string): boolean;
    holdChildren?(turnRunId: string): () => void;
    holdMessage?(
      chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
      messageId: string,
    ): () => void;
    revoke(turnRunId: string, cause?: 'unrecorded'): void;
    finished?(turnRunId: string): boolean;
    ending?(turnRunId: string): boolean;
    revokeChat?(
      chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    ): boolean;
  };
  readonly confirmApproval?: (run: DaemonChatTurnRun) => Promise<void>;
  readonly endTurn: (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    chatId: string,
    messageId: string,
    outcome: 'failed' | 'cancelled',
    foregroundHeld?: boolean,
    shown?: string,
  ) => ChatMutationList;
  readonly now?: () => number;
  readonly revokeRetryDelaysMs?: readonly number[];
  readonly deviceStartLimitMs?: number;
  readonly outsideAgents?: Pick<DaemonOutsideAgents, 'runsAsTyped'>;
}

type StopPolicy = Pick<
  CoreChatTurnCancelAttempt,
  'runningOnly' | 'runningTurnOnly' | 'withdrawWaiting'
> & {
  readonly explicit?: boolean;
  readonly drainedFrom?: string;
  readonly withdrawal?: boolean;
  readonly follow?: boolean;
  readonly stopParked?: boolean | undefined;
  readonly keepPrompt?: boolean | undefined;
  readonly revoked?: { stopProvider(): boolean };
};
type ChatMutationList = Parameters<ChatStateV2Repository['transact']>[1];
type StagedPrompt = NonNullable<CoreChatTurnLaunchOpening['stagedPrompt']>;

type PolicyRefusal =
  | 'model_policy_blocked'
  | 'model_policy_unavailable'
  | 'harness_unavailable'
  | 'host_unavailable'
  | 'billing_model_gateway_unavailable';

const AGENT_REFUSALS = {
  refused: 'model_policy_blocked',
  unchecked: 'model_policy_unavailable',
  gateway_unconfirmed: 'billing_model_gateway_unavailable',
  gateway_unread: 'billing_model_gateway_unavailable',
} as const satisfies Record<TurnAgentRefusedError['fault'], PolicyRefusal>;

async function claimedIntentOfChat(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  chatId: string,
  intent: CoreChatTurnLaunchIntent,
): Promise<boolean> {
  const view = await readAttempts(repository, scope).catch(() => undefined);
  if (!view) return false;
  const { billing: _stated, ...unbilled } = intent;
  void _stated;
  const digest = chatTurnLaunchIntentDigest(unbilled);
  const asks = intent.approval.mode === 'ask';
  return view.toLedger().records.some((record) => {
    if (record.chatId !== chatId) return false;
    const stored = record.claim ? record.intent : record.parkedClaimIntent;
    return (
      stored !== undefined &&
      !storedIntentMoved(
        { ...(asks ? intentInAsk(stored) : stored), billing: undefined },
        digest,
      )
    );
  });
}

function intentInAsk(
  stored: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored);
  return intent.success
    ? {
        ...intent.data,
        approval: { ...intent.data.approval, mode: 'ask' },
      }
    : stored;
}

function sameRoute(
  a: LaunchDefaultRoute | undefined,
  b: LaunchDefaultRoute | undefined,
): boolean {
  return a?.provider === b?.provider && a?.moved === b?.moved;
}

type LaunchInput = {
  readonly host?: 'electron_main';
  readonly peerSessionId?: string;
  readonly opening?: CoreChatTurnLaunchOpening;
  readonly desktop?: DesktopTurnDispatch;
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly launchRequestId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly retry?: DaemonChatRetryProof;
  readonly fromQueue?: boolean;
  readonly workflowStartsFresh?: true;
  readonly queueDispatch?: QueueDispatch;
  readonly queueMayClaim?: SenderClaimCheck;
  readonly precheckedModel?: {
    readonly model: string;
    readonly agentModel?: string | undefined;
    readonly owner: ChatTurnLaunchAttemptRecord['sentOwner'];
    readonly standIn: boolean;
  };
  readonly precheckedRoute?: LaunchDefaultRoute;
  readonly signal?: AbortSignal;
  readonly markDispatched?: (() => void) | undefined;
  readonly approvalMode?: CoreChatTurnLaunchIntent['approval']['mode'];
  readonly approvalDefault?: string | null;
  readonly scoped?: CanopyScopedCall;
  readonly agentTurn?: true;
  readonly askSender?: () => Promise<DaemonAgentSendAnswer>;
};

const withSelectedModel = (
  intent: CoreChatTurnLaunchIntent,
  selectedModelId: string,
): CoreChatTurnLaunchIntent => ({
  ...intent,
  model: { ...intent.model, selectedModelId },
});

async function userText(
  repository: ChatStateV2Repository,
  input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId' | 'scoped'>,
): Promise<string> {
  const state = await repository.getState(input.scope, {
    messageAnchor: { messageId: input.messageId },
    chatIds: [input.chatId],
  });
  const message = state.tabsFile.tabs
    .find((tab) => tab.id === input.chatId)
    ?.messages.find(
      (candidate) =>
        candidate.id === input.messageId && candidate.role === 'user',
    );
  if (message) {
    if (message.scopedCaller && !input.scoped)
      throw chatTurnLaunchRefused('not_admitted');
    const block = message.blocks.find((candidate) => candidate.type === 'text');
    return block?.type === 'text' ? block.text : '';
  }
  const queued = state.runtimeByChatId[input.chatId]?.queuedMessages?.find(
    ({ request }) => request.userMessageId === input.messageId,
  );
  if (queued) return queued.request.text;
  throw chatTurnLaunchRefused('not_admitted');
}

const SENTINELS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);
const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function resolveLaunchPolicyOwners(
  projectId: string,
  tab: { readonly executionContext?: string } | undefined,
  isolateNav: boolean,
  isolatedFromRecords: boolean,
  sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'],
): readonly (WorkOwner | null | undefined)[] {
  if (!tab || SENTINELS.has(projectId) || (isolatedFromRecords && !sentOwner))
    return [null];
  const ctx: unknown = tab.executionContext;
  const tabOwner =
    ctx === undefined
      ? undefined
      : typeof ctx === 'string'
        ? parseWorkspaceContext(ctx)
        : null;
  if (tabOwner === null) return [null];
  const org = tabOwner?.kind === 'organization' ? tabOwner : undefined;
  const sentBy =
    isolatedFromRecords && sentOwner?.kind === 'organization'
      ? [sentOwner]
      : [];
  if (isBotProjectId(projectId) && (isolatedFromRecords || !isolateNav)) {
    const named = [...(org ? [org] : []), ...sentBy];
    return named.length > 0 ? named : [{ kind: 'personal' }];
  }
  if (isolateNav) {
    const workspace = isolatedFromRecords ? undefined : null;
    return [...(org ? [org] : []), ...sentBy, workspace];
  }
  return [...(org ? [org] : []), ...sentBy, undefined];
}

function botChatOwner(
  projectId: string,
  tab: { readonly executionContext?: string } | undefined,
): WorkOwner | undefined {
  const [owner] = resolveLaunchPolicyOwners(projectId, tab, false, false);
  return owner ?? undefined;
}

const sameQueueRow = (
  a: ChatTurnLaunchAttemptRecord,
  b: ChatTurnLaunchAttemptRecord,
): boolean =>
  a.queueEntryId !== undefined &&
  a.queueEntryId === b.queueEntryId &&
  a.chatId === b.chatId &&
  a.messageId === b.messageId &&
  a.eventNamespace === b.eventNamespace;

const endedUnasked = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'stopped' && record.stopRequestId === undefined;

export function returnedAttempt(
  records: readonly ChatTurnLaunchAttemptRecord[],
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord | undefined {
  if (!endedUnasked(record) && record.state !== 'parked') return undefined;
  let newest: ChatTurnLaunchAttemptRecord | undefined;
  for (const other of records)
    if (
      sameQueueRow(other, record) &&
      other.admissionGeneration > (newest ?? record).admissionGeneration
    )
      newest = other;
  return newest;
}

export function cameBackToQueue(
  records: readonly ChatTurnLaunchAttemptRecord[],
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  return records.some(
    (other) =>
      endedUnasked(other) &&
      sameQueueRow(other, record) &&
      other.admissionGeneration < record.admissionGeneration,
  );
}

function waitsForItsTurn(
  records: readonly ChatTurnLaunchAttemptRecord[],
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  if (record.queueEntryId === undefined) return false;
  if (record.state === 'admitted') return !record.claim;
  return (
    record.state === 'claimed' &&
    records.some(
      (other) =>
        other.chatId === record.chatId &&
        other.attemptRef !== record.attemptRef &&
        other.state === 'accepted',
    )
  );
}

export function startsAgain(
  records: readonly ChatTurnLaunchAttemptRecord[],
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    record.queuedBehindHost === undefined &&
    record.claim?.host === undefined &&
    cameBackToQueue(records, record)
  );
}

function isProbeRoot(cwdRootId: string): boolean {
  return cwdRootId.startsWith(CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX);
}

async function takeWorkflowRow(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  { attemptRef, chatId, messageId }: ChatTurnLaunchAttemptRecord,
): Promise<ChatTurnLaunchAttemptRecord> {
  const stateOf = async (): Promise<ChatTab | undefined> =>
    (
      await repository.getState(scope, { chatIds: [chatId] })
    ).tabsFile.tabs.find(({ id }) => id === chatId);
  const settled = (
    { queuedBehindHost: _mark, ...record }: ChatTurnLaunchAttemptRecord,
    tab: ChatTab | undefined,
  ): typeof record => {
    void _mark;
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data;
    return tab &&
      tab.kind !== 'file' &&
      intent &&
      record.state === 'admitted' &&
      namesOtherWorkflowAgent(tab, intent)
      ? { ...record, intent: onChatsWorkflowAgent(intent, tab) }
      : record;
  };
  const latestOf = (
    view: ChatTurnLaunchAttemptsView,
  ): ChatTurnLaunchAttemptRecord => {
    const latest = view.forMessage(chatId, messageId);
    if (latest?.attemptRef !== attemptRef)
      throw chatTurnLaunchRefused('generation_superseded');
    return latest;
  };
  const read = latestOf(await readAttempts(repository, scope));
  const waits = ({ state, claim }: ChatTurnLaunchAttemptRecord): boolean =>
    state === 'parked' || (state === 'admitted' && !claim);
  if (
    !waits(read) ||
    isDeepStrictEqual({ ...settled(read, await stateOf()) }, { ...read })
  )
    return read;
  await repository.transactWith(
    scope,
    (current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(attemptRef);
      if (view && latest && waits(latest))
        view.put(
          settled(
            latest,
            current.tabsFile.tabs.find(({ id }) => id === chatId),
          ),
        );
      return [];
    },
    { source: 'automation', chatIds: [chatId] },
  );
  return latestOf(await readAttempts(repository, scope));
}

function hostedWorkflowPolicyOwners(
  input: Pick<LaunchInput, 'scope' | 'host' | 'opening'>,
  tab: { readonly executionContext?: string } | undefined,
): readonly WorkOwner[] | null | undefined {
  if (
    input.scope.projectId !== PIPELINE_EDITOR_PROJECT_ID ||
    input.host !== 'electron_main'
  )
    return undefined;
  const named: unknown = input.opening?.automationLineage?.executionContext;
  const saved: unknown = tab?.executionContext;
  const contexts =
    saved === undefined || saved === named ? [named] : [named, saved];
  const owners: WorkOwner[] = [];
  for (const context of contexts) {
    const owner =
      typeof context === 'string' ? parseWorkspaceContext(context) : null;
    if (!owner) return null;
    owners.push(owner);
  }
  return tab ? owners : null;
}

export function chatTurnLaunchIntentDigest(
  intent: CoreChatTurnLaunchIntent,
): string {
  const { claudeLogin: _login, serviceLogins: _service, ...asked } = intent;
  void _login;
  void _service;
  return createHash('sha256').update(stableStringify(asked)).digest('hex');
}

const withTools = (
  intent: CoreChatTurnLaunchIntent,
  deferredToolsAllowed: boolean | undefined,
): CoreChatTurnLaunchIntent =>
  deferredToolsAllowed === undefined
    ? intent
    : { ...intent, capabilities: { deferredToolsAllowed } };

const withBilling = (
  intent: CoreChatTurnLaunchIntent,
  billing: CoreChatTurnBilling | undefined,
): CoreChatTurnLaunchIntent => {
  const { billing: _saved, ...unpaid } = intent;
  void _saved;
  return { ...unpaid, ...(billing && { billing }) };
};

function oldRowTools(
  row: { readonly request: QueuedRequest } | undefined,
  chat: ChatTab | undefined,
  view: ChatTurnLaunchAttemptsView,
  { chatId, messageId }: ChatTurnLaunchAttemptRecord,
): boolean | undefined {
  if (!row || !chat || chat.kind === 'file') return undefined;
  const allowed = chatLoadsMoreTools(row.request, chat);
  return (
    allowed &&
    !view.toLedger().records.some((record) => {
      if (record.chatId !== chatId || record.messageId !== messageId)
        return false;
      const claimed = record.claim ? record.intent : record.parkedClaimIntent;
      return (
        CoreChatTurnLaunchIntentSchema.safeParse(claimed).data?.capabilities
          ?.deferredToolsAllowed === false
      );
    })
  );
}

function storedIntentMoved(
  intent: Readonly<Record<string, unknown>> | undefined,
  digest: string,
): boolean {
  if (intent === undefined) return false;
  const stored = CoreChatTurnLaunchIntentSchema.safeParse(intent);
  return !stored.success || chatTurnLaunchIntentDigest(stored.data) !== digest;
}

export function launchingDrain(
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  attempts: Pick<DaemonChatTurnAttempts, 'launching'>,
): string | undefined {
  return view
    ?.toLedger()
    .records.find(
      (record) =>
        record.chatId === chatId &&
        record.state === 'claimed' &&
        record.queueEntryId !== undefined &&
        (record.takenRow !== undefined || record.claim?.consuming === true) &&
        attempts.launching(record.attemptRef),
    )?.claim?.turnRunId;
}

function pairedStagedRepeat(
  record: ChatTurnLaunchAttemptRecord,
  input: Pick<LaunchInput, 'host' | 'peerSessionId' | 'opening'>,
  hosted: Pick<DaemonChatMainHosted, 'leaseLive'> | undefined,
): boolean {
  const staged = input.opening?.stagedPrompt;
  return (
    record.remoteBridge !== undefined &&
    record.stagedTextDigest !== undefined &&
    record.queueEntryId === undefined &&
    record.pairedSender === undefined &&
    record.agentSend === undefined &&
    record.agentSent === undefined &&
    input.host === 'electron_main' &&
    input.peerSessionId !== undefined &&
    hosted?.leaseLive(input.peerSessionId) === true &&
    staged !== undefined &&
    textDigest(staged.text) === record.stagedTextDigest
  );
}

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type StoredRuntime = NonNullable<ChatState['runtimeByChatId'][string]>;

function withoutQueueRow(
  runtime: StoredRuntime,
  entryId: string,
  stoppedAgain: boolean,
  mayRun: boolean,
): StoredRuntime {
  const queuedMessageIds = (runtime.queuedMessageIds ?? []).filter(
    (id) => id !== entryId,
  );
  const next = {
    ...runtime,
    status:
      runtime.status === 'queued' && stoppedAgain
        ? 'cancelled'
        : runtime.status === 'queued' && queuedMessageIds.length === 0
          ? 'idle'
          : runtime.status,
    queuedMessageIds,
    ...(runtime.queuedMessages && {
      queuedMessages: runtime.queuedMessages.filter(({ id }) => id !== entryId),
    }),
  };
  return withoutUnstartedTurn(
    next,
    (runtime.queuedMessages ?? []).filter(({ id }) => id === entryId),
    mayRun,
  );
}

const stoppedResumeWaits = (
  record: ChatTurnLaunchAttemptRecord,
  runtime: StoredRuntime | undefined,
  view: ChatTurnLaunchAttemptsView,
): boolean =>
  (runtime?.queuedMessages ?? []).some(({ id, request }) => {
    const waiting = view.forMessage(record.chatId, request.userMessageId);
    return (
      id !== record.queueEntryId &&
      waiting?.queueEntryId === id &&
      waiting.manualResume === true &&
      !waiting.parkedUnstopped
    );
  });

const parkedWhileUnstopped = (
  record: ChatTurnLaunchAttemptRecord,
  runtime: StoredRuntime | undefined,
  view: ChatTurnLaunchAttemptsView,
): Pick<ChatTurnLaunchAttemptRecord, 'parkedUnstopped'> =>
  record.manualResume &&
  (record.queueEntryId === undefined || record.parkedUnstopped) &&
  runtime?.status !== 'cancelled' &&
  !stoppedResumeWaits(record, runtime, view)
    ? { parkedUnstopped: true }
    : record.parkedUnstopped
      ? { parkedUnstopped: undefined }
      : {};

function stopsAgain(
  runtime: StoredRuntime | undefined,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  return (
    record.state === 'parked' &&
    record.manualResume === true &&
    !record.parkedUnstopped &&
    (runtime?.queuedMessages ?? []).every(
      ({ id, request }) =>
        id === record.queueEntryId ||
        (view.forMessage(record.chatId, request.userMessageId)
          ?.admissionGeneration ?? 0) < record.admissionGeneration,
    )
  );
}

export function retrySettingsHold(
  tab: ChatTab,
  proof: Pick<
    DaemonChatRetryProof,
    'intent' | 'settings' | 'provider' | 'ollama'
  >,
  launched?: Pick<RetrySettings, 'planMode'>,
): boolean {
  const { intent, settings } = proof;
  const route = intent.defaultRoute;
  const provider = proof.provider ?? 'claude';
  const movedFrom =
    route?.moved === true && route.provider === provider
      ? (intent.harness?.providerType ?? null)
      : null;
  const fromMove = (value: string | undefined): boolean =>
    movedFrom !== null && value === movedFrom;
  const ranOnRoute = route?.moved === false && route.provider === provider;
  const unstored = ranOnRoute ? provider : 'claude';
  const startsInPlanMode =
    launched?.planMode ??
    (settings?.agent === 'codex' || settings?.planMode === true);
  return (
    ((tab.providerType ?? unstored) === (proof.ollama ? 'ollama' : provider) ||
      fromMove(tab.providerType)) &&
    (tab.executionHarness === undefined ||
      tab.executionHarness === provider ||
      fromMove(tab.executionHarness)) &&
    !tab.readOnly &&
    (tab.planMode !== true || startsInPlanMode) &&
    (tab.deferredToolsAllowed !== false ||
      (settings?.deferredToolsAllowed ??
        intent.capabilities?.deferredToolsAllowed) !== true)
  );
}

export function retryStillOwnsChat(
  state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  latestId: string,
  proof: DaemonChatRetryProof,
  launched?: Pick<RetrySettings, 'planMode'>,
): boolean {
  const prior = view?.forMessage(chatId, proof.messageId);
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  const runtime = state.runtimeByChatId[chatId];
  return (
    prior?.state === 'ended' &&
    prior.outcome === 'failed' &&
    !prior.agentSend &&
    !prior.remoteBridge &&
    !prior.scoped &&
    !sentByScopedCaller(
      tab?.kind === 'file' ? undefined : tab?.messages,
      proof.messageId,
    ) &&
    prior.attemptRef === proof.attemptRef &&
    prior.admissionGeneration === proof.admissionGeneration &&
    prior.claim?.turnRunId === proof.turnRunId &&
    prior.intent !== undefined &&
    !storedIntentMoved(
      prior.intent,
      chatTurnLaunchIntentDigest(proof.intent),
    ) &&
    !!tab &&
    tab.kind !== 'file' &&
    (!proof.intent.mode || proof.settings !== undefined) &&
    retrySettingsHold(tab, proof, launched) &&
    latestMessageTurnId(tab.messages) === latestId &&
    (proof.continuesSession === undefined ||
      (holdsRetrySession(
        tab,
        proof.provider ?? 'claude',
        proof.continuesSession,
      ) &&
        newestChatTurnRun(view?.toLedger().records ?? [], chatId)
          ?.attemptRef === proof.attemptRef)) &&
    !runtime?.turn?.current &&
    !runtime?.activeTurn &&
    !runtime?.queuedMessageIds.length &&
    !runtime?.queuedMessages?.length &&
    (!runtime ||
      (runtime.status !== 'queued' && !LIVE_STATUSES.has(runtime.status))) &&
    proof.isLive()
  );
}

async function runsInPlanMode(
  repository: ChatStateV2Repository,
  input: Pick<LaunchInput, 'scope' | 'chatId' | 'intent'>,
): Promise<boolean> {
  if (isWorkflowAssistantProject(input.scope.projectId)) return false;
  if (input.intent.mode?.planMode !== null)
    return queuedPlanMode(input.intent, undefined);
  const { tabsFile } = await repository.getState(input.scope, {
    chatIds: [input.chatId],
  });
  return queuedPlanMode(
    input.intent,
    tabsFile.tabs.find(({ id }) => id === input.chatId),
  );
}

function composerPayer({
  displayed,
  choice,
}: Extract<
  CoreChatTurnBilling,
  { from: 'composer' }
>): WorkerAgentTurnCredentialRoute {
  if (displayed !== 'pending') return DISPLAYED_ROUTE[displayed];
  return choice.kind === 'ai_credits' ? 'aiCredits' : 'native';
}

function statedChoiceMoved(
  billing: CoreChatTurnBilling | undefined,
  tab: Parameters<typeof chatTurnBillingChoice>[0] | undefined,
): boolean {
  return (
    billing?.from === 'composer' &&
    tab !== undefined &&
    !sameChatTurnBillingChoice(
      billing.choice,
      chatTurnBillingChoice(tab, Date.now()),
    )
  );
}

async function assertStatedChoice(
  repository: ChatStateV2Repository,
  { scope, chatId, intent }: Pick<LaunchInput, 'scope' | 'chatId' | 'intent'>,
): Promise<void> {
  if (intent.billing?.from !== 'composer') return;
  const state = await repository
    .getState(scope, { chatIds: [chatId] })
    .catch(() => undefined);
  if (
    statedChoiceMoved(
      intent.billing,
      state?.tabsFile.tabs.find(({ id }) => id === chatId),
    )
  )
    throw new UnsureLaunchRefusalError('billing_choice_changed', 'keeps_place');
}

function refuseMainForPinned(record: PinnedConnection): void {
  if (record.requiredAccountProxyConnectionId !== undefined)
    throw chatTurnLaunchRefused('billing_pinned_connection_unavailable');
  if (record.expectedAccount !== undefined)
    throw accountRefused('account_unknown');
}

async function markQueuedForMain(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  found: ChatTurnLaunchAttemptRecord,
): Promise<boolean> {
  if (runsOnlyHere(found)) return false;
  let marked = false;
  await repository.transactWith(
    scope,
    (_current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(found.attemptRef);
      if (
        !view ||
        latest?.state !== found.state ||
        (latest.state !== 'parked' &&
          (latest.state !== 'admitted' || latest.claim)) ||
        latest.queueEntryId !== found.queueEntryId ||
        view.forMessage(latest.chatId, latest.messageId)?.attemptRef !==
          latest.attemptRef
      )
        return [];
      const { remoteBridge, pairedSender = remoteBridge, ...waiting } = latest;
      view.put({
        ...waiting,
        ...(pairedSender && { pairedSender }),
        queuedBehindHost: 'electron_main',
      });
      marked = true;
      return [];
    },
    { source: 'renderer-command', chatIds: [found.chatId] },
  );
  return marked;
}

async function unmarkForMain(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  { attemptRef, chatId }: ChatTurnLaunchAttemptRecord,
  saves: Pick<
    ChatTurnLaunchAttemptRecord,
    'intent' | 'automatic' | 'automationRun' | 'hiddenContext'
  > = {},
): Promise<void> {
  await repository.transactWith(
    scope,
    (_current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(attemptRef);
      if (!view || latest?.state !== 'admitted' || latest.claim) return [];
      const { queuedBehindHost: _mark, ...unmarked } = latest;
      void _mark;
      view.put({ ...unmarked, ...saves });
      return [];
    },
    { source: 'automation', chatIds: [chatId] },
  );
}

function withoutCheckoutWait(
  change: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
): Omit<ChatTurnLaunchAttemptRecord, 'revision'> {
  if (change.reason !== CHECKOUT_WAIT) return change;
  const { reason: _waited, ...rest } = change;
  void _waited;
  return rest;
}

async function noteCheckoutWait(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  { attemptRef, chatId }: ChatTurnLaunchAttemptRecord,
): Promise<void> {
  await repository.transactWith(
    scope,
    (_current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(attemptRef);
      if (view && latest && isUnclaimedRow(latest))
        view.put({ ...latest, reason: CHECKOUT_WAIT });
      return [];
    },
    { source: 'automation', chatIds: [chatId] },
  );
}

const surelyWaits = (
  record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
): boolean =>
  record.queueEntryId !== undefined &&
  !record.pairedSender &&
  !record.remoteBridge &&
  (record.state === 'parked' || (record.state === 'admitted' && !record.claim));

async function saveQueuedBilling(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  record: ChatTurnLaunchAttemptRecord,
  billing: CoreChatTurnBilling,
): Promise<ChatTurnLaunchAttemptRecord> {
  let saved = record;
  await repository.transactWith(
    scope,
    (_current, _revision, transaction) => {
      const view = transaction.turnLaunchAttempts;
      const latest = view?.find(record.attemptRef);
      if (view && latest && surelyWaits(latest))
        saved = view.put({ ...latest, intent: { ...latest.intent, billing } });
      return [];
    },
    { source: 'automation', chatIds: [record.chatId] },
  );
  return saved;
}

const queuedOnThisDesktop = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.queueEntryId !== undefined &&
  !record.remoteBridge &&
  !record.pairedSender &&
  !record.agentSend &&
  !record.agentSent &&
  !record.automatic &&
  !record.automationRun &&
  !record.scoped;

const queuedProjectSchedule = (
  record: ChatTurnLaunchAttemptRecord,
  request: QueuedRequest,
): boolean =>
  record.automationRun === true &&
  record.queueEntryId !== undefined &&
  record.messageId === request.userMessageId &&
  !record.queueRowEdited &&
  !record.manualResume &&
  !record.remoteBridge &&
  !record.pairedSender &&
  !record.scoped &&
  !record.agentSend &&
  !record.agentSent &&
  !record.queuedBehindHost &&
  !savedByOldApp(request) &&
  limitsProjectTurns(request.projectId) &&
  !isCoworkRoot(request.projectId, rowRootId(record)) &&
  onlyAScheduleSent(request);

const waitsUnmarked = (record: ChatTurnLaunchAttemptRecord): boolean =>
  !record.queuedBehindHost && surelyWaits(record);

const isMains = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.queuedBehindHost !== undefined ||
  record.claim?.host === 'electron_main';

const rowGoesOn = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'parked' || record.requeuedAs !== undefined;

export function unchangedDrain(
  view: ChatTurnLaunchAttemptsView,
  first: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord | undefined {
  if (!rowGoesOn(first) || !first.queueEntryId) return undefined;
  let reached = first;
  const { floor, records } = view.toLedger();
  for (const next of records) {
    if (
      next.chatId !== first.chatId ||
      next.messageId !== first.messageId ||
      next.admissionGeneration <= first.admissionGeneration ||
      next.eventNamespace !== first.eventNamespace
    )
      continue;
    if (next.queueEntryId !== first.queueEntryId) break;
    if (
      !rowGoesOn(reached) ||
      reached.admissionGeneration < floor ||
      (reached.requeuedAs ?? next.attemptRef) !== next.attemptRef
    )
      return undefined;
    reached = next;
  }
  return reached;
}

const queueWorkerAccepted = (record: ChatTurnLaunchAttemptRecord): boolean =>
  (record.state === 'accepted' || record.state === 'ended') &&
  record.acceptedRevision !== undefined &&
  !record.queueRowEdited &&
  record.queueEntryId !== undefined &&
  record.claim?.host === undefined &&
  record.claim?.launchRequestId === `queue:${record.queueEntryId}`;

const parkedByQueue = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'parked' &&
  !record.queueRowEdited &&
  record.queueEntryId !== undefined &&
  record.claim?.host === undefined &&
  record.claim?.launchRequestId === `queue:${record.queueEntryId}`;

export function wentOnAs(
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord | undefined {
  const next = rowGoesOn(record)
    ? unchangedDrain(view, record)
    : returnedAttempt(view.toLedger().records, record);
  return next === record ? undefined : next;
}

function withdrawnByApp(
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): boolean {
  const [, named] =
    /^chat-withdraw:(.+)$/.exec(record.stopRequestId ?? '') ?? [];
  if (named === undefined) return false;
  if (named === record.attemptRef) return true;
  const first = view.find(named);
  return first !== undefined && unchangedDrain(view, first) === record;
}

async function readAttempts(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  options?: { readonly initializeIfMissing?: boolean },
): Promise<ChatTurnLaunchAttemptsView> {
  return new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope, options),
    0,
  );
}

export async function readChatTurnLaunchReceipt(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  chatId: string,
  messageId: string,
): Promise<DaemonChatTurnLaunchReceipt | undefined> {
  const record = (await readAttempts(repository, scope)).forMessage(
    chatId,
    messageId,
  );
  return (
    record && {
      attemptRef: record.attemptRef,
      admissionGeneration: record.admissionGeneration,
    }
  );
}

export async function chatTurnAttemptStored(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  attemptRef: string,
): Promise<boolean> {
  return (await readAttempts(repository, scope)).find(attemptRef) !== undefined;
}

export type SentMessageState =
  | 'taken'
  | 'not_running'
  | 'unknown'
  | { readonly waitsAs: string };

export async function sentMessageState(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  chatId: string,
  messageId: string,
  launching: (attemptRef: string) => boolean,
): Promise<SentMessageState> {
  const newest = async (): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
    (await readAttempts(repository, scope)).forMessage(chatId, messageId);
  for (let tries = 0; tries < 3; tries += 1) {
    const record = await newest();
    if (!record) return 'not_running';
    if (record.state === 'accepted') return 'taken';
    if (record.state === 'ended')
      return record.promptNotHandedOver ? 'not_running' : 'taken';
    if (record.state === 'claimed')
      return record.claim?.host === 'electron_main' ||
        launching(record.attemptRef)
        ? 'taken'
        : 'unknown';
    if (record.state !== 'admitted' && record.state !== 'parked')
      return record.state === 'accept_failed' || workerMayHaveIt(record)
        ? 'unknown'
        : 'not_running';
    const { queueEntryId } = record;
    if (queueEntryId === undefined) return 'not_running';
    const { runtimeByChatId } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    if (
      runtimeByChatId[chatId]?.queuedMessages?.some(
        ({ id }) => id === queueEntryId,
      )
    )
      return { waitsAs: queueEntryId };
    if ((await newest())?.revision === record.revision) return 'not_running';
  }
  return 'unknown';
}

export function endChatTurnRun(
  view: ChatTurnLaunchAttemptsView,
  run: DaemonChatTurnRun,
  outcome: ChatTurnRunOutcome,
  reason?: 'abandoned' | 'withdrawn',
): DaemonChatTurnRunEnd {
  const record = view.find(run.attemptRef);
  if (
    !record ||
    record.chatId !== run.chatId ||
    record.admissionGeneration !== run.admissionGeneration ||
    record.claim?.turnRunId !== run.turnRunId
  )
    return 'not_found';
  const unsaved = run.sessionUnsaved && {
    sessionUnsaved: run.sessionUnsaved,
  };
  if (record.state === 'ended') {
    if (unsaved && !record.sessionUnsaved) view.put({ ...record, ...unsaved });
    return 'ended';
  }
  if (record.state !== 'accepted') return 'already_settled';
  view.put({
    ...record,
    state: 'ended',
    outcome,
    ...(run.promptNotHandedOver === true &&
      record.claim.host === 'electron_main' &&
      !record.promptAcceptedKey && { promptNotHandedOver: true as const }),
    ...(reason && { reason }),
    ...(run.transcriptIncomplete && { transcriptIncomplete: true }),
    ...unsaved,
  });
  return 'ended';
}

const HISTORY_UNAVAILABLE =
  "This chat's earlier messages couldn't be passed on to Codex, so your message wasn't sent. Try again. If it keeps failing, start a new chat.";

const START_FAILED =
  "The agent couldn't start, so your message wasn't sent. Send it again.";

function showsMessage(
  state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  {
    chatId,
    messageId,
  }: { readonly chatId: string; readonly messageId: string },
): boolean {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  return (
    tab !== undefined &&
    tab.kind !== 'file' &&
    tab.messages.some(({ id, hidden }) => id === messageId && hidden !== true)
  );
}

function missingSessionMutations(
  state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  chatId: string,
  messageId: string,
  missingSession: string | undefined,
): ChatMutationList {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (
    missingSession === undefined ||
    !tab ||
    tab.kind === 'file' ||
    tab.sdkSessionId !== missingSession
  )
    return [];
  const message = tab.messages.find(({ id }) => id === messageId);
  const text = (message?.blocks ?? [])
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
  const references = (message?.blocks ?? []).flatMap((block) =>
    block.type === 'file_references' ? block.references : [],
  );
  return [
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        sdkSessionId: null,
        globalInstructionsSnapshot: null,
        claudeForkSessionOnNextSend: null,
        readOnly: true,
        staleSessionDetected: {
          droppedMessageText: text,
          ...(references.length > 0 && { droppedFileReferences: references }),
          ...(message?.inputMode && { droppedInputMode: message.inputMode }),
        },
      },
    },
  ];
}

function workerRunEndMutations(
  state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  outcome: ChatTurnRunOutcome,
  {
    turnRunId,
    lostRows,
  }: { readonly turnRunId: string; readonly lostRows: boolean },
  now: number,
  offersServed: boolean,
  onRequeued: () => void = () => undefined,
  onStoppedTurn?: () => void,
): ReturnType<typeof mainHostedEndMutations> {
  const { chatId, messageId } = record;
  const runtime = state.runtimeByChatId[chatId];
  if (
    view.forMessage(chatId, messageId)?.attemptRef !== record.attemptRef ||
    laterRunOf(view, record)
  )
    return [];
  const settled = settleWorkerTurnEnd(
    state,
    chatId,
    messageId,
    view,
    now,
    offersServed,
  );
  if (settled.runtime) onRequeued();
  const inputs = settled.mutations;
  if (onStoppedTurn) {
    onStoppedTurn();
    const end = endStoredTurn(
      settled.state,
      chatId,
      messageId,
      lostRows ? 'completed' : outcome,
      now,
      turnRunId,
      { rowsLost: lostRows },
    );
    return settledInputMutations(chatId, settled, end);
  }
  if (
    !runtime ||
    runtime.activeTurn?.userMessageId !== messageId ||
    runtime.turn?.current ||
    !LIVE_STATUSES.has(runtime.status)
  )
    return settledInputMutations(chatId, settled);
  return [
    ...inputs,
    ...incompleteRunEndMutations(
      daemonRunEndMutations(settled.state, chatId, messageId, outcome, now),
      settled.state,
      {
        chatId,
        messageId,
        turnRunId,
        outcome: lostRows ? 'completed' : outcome,
        incomplete: lostRows,
      },
      now,
    ),
    ...daemonTurnTimerEndMutations(
      settled.state.tabsFile.tabs.find(({ id }) => id === chatId)?.messages ??
        [],
      chatId,
      turnRunId,
      now,
    ),
  ];
}

function ranBefore(
  current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  chatId: string,
  messageId: string,
): boolean {
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab) return true;
  const place = tab.messages.findIndex(({ id }) => id === messageId);
  return (
    tab.lastAcceptedUserMessageId === messageId ||
    [tab.turnEnds, tab.unacceptedTurnEnds, tab.interruptedTurns].some(
      (ends) => ends?.[messageId] !== undefined,
    ) ||
    (place >= 0 && tab.messages[place + 1]?.role === 'assistant')
  );
}

export function createDaemonChatTurnAttempts(
  options: DaemonChatTurnAttemptsOptions,
): DaemonChatTurnAttempts {
  const facts = options.facts ?? {};
  const now = options.now ?? Date.now;
  const inFlight = new Set<string>();
  const declinedRuns = new Map<string, string | undefined>();
  const unsavedRuns = new Map<string, string | undefined>();
  const handedToWorker = new Map<
    string,
    Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'> & {
      readonly turnRunId: string;
    }
  >();
  const handedOverScopes = (
    chatId: string,
    messageId: string,
  ): LaunchInput['scope'][] => {
    const scopes: LaunchInput['scope'][] = [];
    for (const [attemptRef, entry] of handedToWorker)
      if (
        !inFlight.has(attemptRef) &&
        options.providerStop?.underWay?.(entry.turnRunId) !== true
      )
        handedToWorker.delete(attemptRef);
      else if (entry.chatId === chatId && entry.messageId === messageId)
        scopes.push(entry.scope);
    return scopes;
  };
  type Launching = Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'> & {
    readonly desktop: boolean;
    active: boolean;
    turnRunId?: string;
  };
  const launching = new Set<Launching>();
  const runUnderWay = (turnRunId: string): boolean => {
    const stop = options.providerStop;
    return stop?.underWay?.(turnRunId) ?? stop?.held(turnRunId) ?? false;
  };
  const launchesOf = (chatId: string, messageId: string): Launching[] => {
    for (const entry of launching)
      if (!entry.active && !(entry.turnRunId && runUnderWay(entry.turnRunId)))
        launching.delete(entry);
    return [...launching].filter(
      (entry) => entry.chatId === chatId && entry.messageId === messageId,
    );
  };
  const runSettings = new Map<string, RetrySettings>();
  const retiring = new Map<string, Promise<void>>();
  const interruptedChecks = new Map<
    string,
    Promise<ReadonlyMap<string, unknown>>
  >();
  const interruptedRetries = new Map<string, ReadonlySet<string>>();
  type PendingHandOff = {
    readonly asked: AbortController;
    stopRequestId?: string;
  };
  const handingOff = new Map<string, PendingHandOff>();
  const admittedRevisions = new Map<string, number | null>();
  const sampleScopes = new Map<string, string>();
  const heirs = new Map<string, string>();
  const forgetAdmitted = (attemptRef: string): void => {
    admittedRevisions.delete(attemptRef);
    sampleScopes.delete(attemptRef);
    heirs.delete(attemptRef);
  };
  const ADMITTED_REVISIONS_MAX = 4096;
  const localPrefix = randomUUID() + '-';
  const localRef = (): string => localPrefix + randomUUID();
  const recordedRevision = (ref: string): number | null | undefined => {
    const recorded = admittedRevisions.get(ref);
    return recorded === undefined && ref.startsWith(localPrefix)
      ? null
      : recorded;
  };
  const recordAdmittedRevision = (
    attemptRef: string,
    revision: number | null | undefined,
    scopeKey = sampleScopes.get(attemptRef),
  ): void => {
    if (revision === undefined) return;
    admittedRevisions.set(attemptRef, revision);
    if (scopeKey !== undefined) sampleScopes.set(attemptRef, scopeKey);
    if (admittedRevisions.size > ADMITTED_REVISIONS_MAX) {
      const oldest = admittedRevisions.keys().next().value;
      if (oldest !== undefined) forgetAdmitted(oldest);
    }
  };
  const sampleScopeOf = (scope: DaemonChatTurnAttemptKey['scope']): string =>
    JSON.stringify([scope.projectId, scope.worktreeId]);
  const reclaimSamples = (
    view: ChatTurnLaunchAttemptsView,
    scope: DaemonChatTurnAttemptKey['scope'],
  ): void => {
    if (admittedRevisions.size < ADMITTED_REVISIONS_MAX) return;
    const scopeKey = sampleScopeOf(scope);
    for (const [ref, minted] of sampleScopes)
      if (minted === scopeKey && !view.find(ref)) forgetAdmitted(ref);
  };
  const inheritRevision = (spent: string): string => {
    const revision = recordedRevision(spent);
    if (revision === undefined) return randomUUID();
    const ref = heirs.get(spent) ?? localRef();
    if (admittedRevisions.has(spent)) heirs.set(spent, ref);
    recordAdmittedRevision(ref, revision, sampleScopes.get(spent));
    return ref;
  };
  const dropInherited = forgetAdmitted;
  const started = new Map<
    string,
    DaemonChatStartedAttempt & {
      storageDirectory?: string;
      keys?: ReturnType<typeof captureWorktreeKeys>;
    }
  >();
  const worktreeKeys = ({
    projectId,
    worktreeId,
  }: LaunchInput['scope']):
    | ReturnType<typeof captureWorktreeKeys>
    | undefined => {
    const captured = capturedWorktreeKeysFor(projectId, worktreeId);
    if (captured) return captured;
    const row =
      worktreeRowFor(projectId, worktreeId) ??
      worktreeRowFor(projectId, worktreeIdForStorageKey(projectId, worktreeId));
    if (row && (row.uuid === worktreeId || row.storageKey === worktreeId))
      return captureWorktreeKeys(projectId, row);
    return undefined;
  };
  const noteStarted = (
    attemptRef: string,
    { scope, chatId, messageId, wake }: DaemonChatStartedAttempt,
    storageDirectory?: string,
  ): void => {
    const existing = started.get(attemptRef);
    started.delete(attemptRef);
    const keys =
      !existing && storageDirectory ? worktreeKeys(scope) : undefined;
    started.set(
      attemptRef,
      existing ?? {
        scope,
        chatId,
        messageId,
        ...(wake && { wake }),
        ...(storageDirectory && { storageDirectory }),
        ...(keys && { keys }),
      },
    );
    for (const oldest of started.keys()) {
      if (started.size <= ADMITTED_REVISIONS_MAX) break;
      started.delete(oldest);
    }
  };
  const sampleBefore = (
    { chatId, messageId, admissionGeneration }: ChatTurnLaunchAttemptRecord,
    view: ChatTurnLaunchAttemptsView,
  ): number | null | undefined => {
    let before: ChatTurnLaunchAttemptRecord | undefined;
    for (const each of view.toLedger().records)
      if (
        each.chatId === chatId &&
        each.messageId === messageId &&
        each.admissionGeneration < admissionGeneration &&
        (!before || each.admissionGeneration > before.admissionGeneration)
      )
        before = each;
    return before?.state === 'stopped'
      ? admittedRevisions.get(before.attemptRef)
      : undefined;
  };
  const admissionOf = (
    record: ChatTurnLaunchAttemptRecord,
    view: ChatTurnLaunchAttemptsView,
  ): {
    admittedRevision?: number | null;
    readmitted?: true;
  } => {
    if (!options.approvalRevision) return {};
    const { attemptRef, queueEntryId } = record;
    const own = recordedRevision(attemptRef);
    const recorded = own === undefined ? sampleBefore(record, view) : own;
    return {
      ...(recorded !== undefined && { admittedRevision: recorded }),
      ...((recorded === undefined || queueEntryId !== undefined) && {
        readmitted: true,
      }),
    };
  };
  const queuedRunMode =
    (
      { scope, chatId, messageId }: DaemonChatTurnAttemptKey,
      record: ChatTurnLaunchAttemptRecord,
      view: ChatTurnLaunchAttemptsView,
      state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    ) =>
    async (
      tab: ChatTab,
      intent: CoreChatTurnLaunchIntent,
    ): Promise<DaemonTurnRunMode> => {
      const prompt =
        tab.messages.find(({ id }) => id === messageId) ??
        queuedRowForAttempt(state, scope, record)?.request;
      const { committed, approvalMode, planMode } = await daemonTurnRunMode(
        {
          intent,
          manualResume:
            record.manualResume === true ||
            (record.state === 'admitted' &&
              options.approvalRevision !== undefined &&
              admissionOf(record, view).admittedRevision === undefined),
          voiceOnly: options.voiceOnly === true,
          ...(options.approvalDefault && {
            approvalDefault: options.approvalDefault,
          }),
        },
        tab,
        {
          ...(prompt?.inputMode && { inputMode: prompt.inputMode }),
          voiceHandoff: isVoiceHandoff(tab.messages, messageId, record),
        },
        {
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
        },
      );
      const known = WORKER_AGENT_APPROVAL_MODES.some(
        (mode) => mode === committed,
      );
      return { approvalMode: known ? approvalMode : undefined, planMode };
    };
  const approvalUnread = ({
    scope,
    chatId,
  }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>): boolean =>
    options.approvalRevision?.({ ...scope, chatId }) === null;
  const awaitsDefault = (
    tab: ChatTab | undefined,
    { state, intent: stored }: ChatTurnLaunchAttemptRecord,
  ): boolean => {
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored);
    return (
      state === 'admitted' &&
      intent.success &&
      intent.data.defaultRoute === undefined &&
      namedLaunchModel({ tab, intent: intent.data, retry: false }) === null
    );
  };
  const tally = { minted: 0, claimed: 0, dispatched: 0, parked: 0, stopped: 0 };
  const refused: Record<string, number> = {};
  const countRefused = (reason: unknown): void => {
    const key =
      typeof reason === 'string' &&
      (CORE_CHAT_TURN_LAUNCH_REFUSALS as readonly string[]).includes(reason)
        ? reason
        : 'other';
    refused[key] = (refused[key] ?? 0) + 1;
  };
  const counted = async (
    launch: Promise<DaemonChatTurnLaunchResult>,
  ): Promise<DaemonChatTurnLaunchResult> => {
    try {
      return await launch;
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === REFUSED_CODE
      )
        countRefused(
          (error.payload.details as { reason?: unknown } | undefined)?.reason,
        );
      throw error;
    }
  };
  const runEnds = createDaemonChatRunEnds();
  const scopedRuns = new Map<
    string,
    { readonly attemptRef: string; readonly release: () => void }
  >();
  const scopedAdmissions = new Map<
    string,
    {
      readonly callerId: string;
      readonly scope: LaunchInput['scope'];
      readonly chatId: string;
      readonly release: () => void;
    }
  >();
  const releaseAdmission = (attemptRef: string): void => {
    scopedAdmissions.get(attemptRef)?.release();
    scopedAdmissions.delete(attemptRef);
  };
  const reserved = new Map<string, number>();
  const scopedCallerRuns = createScopedCallerRuns();
  const unlaunchedOf = (
    callerId: string,
    uncounted?: ReadonlySet<string>,
  ): number =>
    [...scopedAdmissions].filter(
      ([attemptRef, hold]) =>
        hold.callerId === callerId && !uncounted?.has(attemptRef),
    ).length + (reserved.get(callerId) ?? 0);
  const settleHolds = async (
    callerId: string,
    target: LaunchInput['scope'],
  ): Promise<ReadonlySet<string>> => {
    const repository = requireRepository();
    const uncounted = new Set<string>();
    for (const [attemptRef, hold] of [...scopedAdmissions]) {
      if (!sharesBrowser(callerId, hold.callerId)) continue;
      try {
        const kept = { initializeIfMissing: false };
        const record = (await readAttempts(repository, hold.scope, kept)).find(
          attemptRef,
        );
        const { tabsFile, archivesFile } = await repository.getState(
          hold.scope,
          { chatIds: [] },
          kept,
        );
        const open = tabsFile.tabs.some(({ id }) => id === hold.chatId);
        const archived = archivesFile.archived.some(
          ({ tab }) => tab.id === hold.chatId,
        );
        if (record?.state !== 'admitted' || (!open && !archived))
          releaseAdmission(attemptRef);
        else if (!open) uncounted.add(attemptRef);
      } catch (error) {
        if (
          hold.scope.projectId === target.projectId &&
          hold.scope.worktreeId === target.worktreeId
        )
          throw error;
        uncounted.add(attemptRef);
      }
    }
    return uncounted;
  };
  const acceptedRuns = new Map<
    string,
    { readonly attemptRef: string; readonly turnRunId: string }
  >();
  const messageKey = ({
    scope,
    chatId,
    messageId,
  }: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'>): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId, messageId]);
  let revokeFailed = 0;
  const turns = new Map<string, Promise<unknown>>();
  const preflights = new Map<string, Promise<unknown>>();
  type Start = {
    readonly attemptRef: string;
    readonly messageId: string;
    readonly turnRunId: string;
  };
  type ChatKey = Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>;
  const starts = new Map<string, Start[]>();
  const freed = new Map<string, Set<() => void>>();
  const chatOf = ({ scope, chatId }: ChatKey): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
  const noteFreed = (chat: ChatKey): void => {
    const waiting = freed.get(chatOf(chat));
    freed.delete(chatOf(chat));
    waiting?.forEach((resume) => resume());
  };
  const beginStart = (chat: ChatKey, start: Start): Start => {
    const key = chatOf(chat);
    starts.set(key, [...(starts.get(key) ?? []), start]);
    return start;
  };
  const endStart = (chat: ChatKey, start: Start): void => {
    const key = chatOf(chat);
    const rest = (starts.get(key) ?? []).filter((each) => each !== start);
    if (rest.length) starts.set(key, rest);
    else starts.delete(key);
    noteFreed(chat);
  };
  const startedBefore = (
    chat: ChatKey,
    own: Start | undefined,
  ): { readonly turnId: string } | undefined => {
    const all = starts.get(chatOf(chat)) ?? [];
    const first = all[0];
    return first && own && first.messageId !== own.messageId
      ? { turnId: first.turnRunId }
      : undefined;
  };
  const startsSettled = async (
    key: DaemonChatTurnAttemptKey,
  ): Promise<void> => {
    while (
      starts.has(chatOf(key)) ||
      (options.foregroundBlocker?.(key) && !options.wakeBlocker?.(key))
    )
      await new Promise<void>((resume) => {
        const waiting = freed.get(chatOf(key)) ?? new Set();
        waiting.add(resume);
        freed.set(chatOf(key), waiting);
      });
  };

  const exclusive = <T>(
    attemptRef: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const next = (turns.get(attemptRef) ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => undefined);
    turns.set(attemptRef, tail);
    void tail.then(() => {
      if (turns.get(attemptRef) === tail) turns.delete(attemptRef);
    });
    return next;
  };
  const acquirePreflight = async (key: string): Promise<() => void> => {
    const prev = preflights.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => gate);
    preflights.set(key, tail);
    await prev;
    let done = false;
    return (): void => {
      if (done) return;
      done = true;
      release();
      if (preflights.get(key) === tail) preflights.delete(key);
    };
  };
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw uncomposed('The chat host has not started on this daemon.');
    return repository;
  };

  const bindCwd = async (
    scope: LaunchInput['scope'],
    cwdRootId: string,
    sawCheckout = false,
  ): Promise<string> => {
    const roots = options.fileRoots;
    if (cwdRootId.startsWith(CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX))
      throw chatTurnLaunchRefused('cwd_unbound');
    let unread = !roots;
    const unbound = (): UnsureLaunchRefusalError =>
      unread
        ? new UnsureLaunchRefusalError('cwd_unbound', 'may_clear')
        : new ChatFolderMissingError();
    const path = await Promise.resolve(
      roots && resolveChatTurnRoot(roots, scope, cwdRootId),
    ).catch((error: unknown) => {
      if (
        isBotProjectId(scope.projectId) &&
        error instanceof CanopyOperationError &&
        error.payload.kind === 'unavailable'
      )
        throw error;
      unread = !(
        error instanceof CanopyOperationError &&
        error.payload.kind === 'not_found'
      );
      return null;
    });
    let checkout = await chatCheckoutState(roots, scope, cwdRootId);
    for (
      let left = CHECKOUT_REREADS;
      left > 0 && checkout === 'unreadable' && path && !sawCheckout;
      left -= 1
    ) {
      await new Promise((resolve) => {
        setTimeout(resolve, CHECKOUT_REREAD_MS);
      });
      checkout = await chatCheckoutState(roots, scope, cwdRootId);
    }
    if (checkout === 'pending' || checkout === 'failed')
      throw new UnsureLaunchRefusalError(
        'cwd_unbound',
        'unanswered',
        undefined,
        checkoutUnfinished(checkout),
      );
    if (checkout === 'unreadable' && !sawCheckout)
      throw new UnsureLaunchRefusalError('cwd_unbound', 'may_clear');
    if (!roots || !path || !isAbsolute(path)) throw unbound();
    const attachments = await Promise.resolve(
      roots.resolveAttachmentsRoot?.(scope),
    ).catch(() => null);
    const notRead = (error: unknown): undefined => {
      unread = isUnreadablePathError(error);
    };
    const stat = await lstat(path).catch(notRead);
    if (
      attachments === path ||
      !stat?.isDirectory() ||
      (await realpath(path).catch(notRead)) !== path
    )
      throw unbound();
    return `${stat.dev}:${stat.ino}`;
  };

  const standsIn = (): boolean => options.standIn?.active() === true;
  const offCredits: BillingHolds = (chat) =>
    Promise.resolve(
      isAiCreditsRoutingInEffect(chat?.aiCreditsRouting, { now: now() })
        ? 'moved'
        : 'holds',
    );
  const billingState = async (
    billing: AttestedBilling | undefined,
    chat: ChatBillingChoice | undefined,
  ): Promise<TurnBillingState> => {
    if (!billing) return offCredits(chat);
    if (!chat) return 'unread';
    const { route, choice } = billing;
    const moved = choice
      ? !sameChatTurnBillingChoice(
          choice,
          chatTurnBillingChoice(chat, Date.now()),
        )
      : route === 'aiCredits' && chat.subscriptionBillingOverride === true;
    return moved ? 'moved' : billing.holds(chat);
  };

  const secretPorts = (
    key: DaemonChatTurnAttemptKey,
    intent: CoreChatTurnLaunchIntent | undefined,
  ): Pick<QueuedToolsOnPorts, 'secrets' | 'ambientTurn'> => ({
    secrets: async (givenNone) => {
      if (!intent) return undefined;
      const attempt = { ...key, attemptRef: 'queued' };
      const read = await facts.noSecrets?.(attempt, intent, givenNone);
      if (read?.attemptRef !== 'queued') return undefined;
      const ambient =
        read.guarded === true
          ? await facts.ambient?.(attempt, intent, givenNone)
          : undefined;
      const saved = [read.current, read.allChats, read.files];
      return {
        states: [...saved, read.ambient],
        saved,
        guarded: ambient?.ambientTurn === 'no',
      };
    },
    ambientTurn: async (givenNone) => {
      const read =
        intent &&
        (await facts.ambient?.(
          { ...key, attemptRef: 'queued' },
          intent,
          givenNone,
        ));
      return read?.attemptRef === 'queued' ? read.ambientTurn : undefined;
    },
  });

  const coworkSecretsPass: CoworkSecretsCheck = (
    key,
    selectedModelId,
    givenNone,
  ) => {
    const widestMode = 'full-access';
    return passesCoworkSecrets(
      secretPorts(
        {
          ...key,
          messageId: 'route',
          eventNamespace: 'initial',
          admissionGeneration: 0,
        },
        {
          cwdRootId: COWORK_WORKSPACE_FILE_ROOT_ID,
          model: {
            selectedModelId,
            thinkingLevel: null,
            speed: null,
            contextWindow: null,
          },
          approval: { mode: widestMode, policyRevision: 0 },
        },
      ),
      givenNone,
    );
  };

  const askWhoPays = async (
    key: DaemonChatTurnAttemptKey & PinnedConnection,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<PayerAnswer | undefined> => {
    const attemptRef = randomUUID();
    const proof = await facts.credential?.({ ...key, attemptRef }, intent);
    proof?.attestedBilling?.discard();
    return proof?.attemptRef === attemptRef ? proof : undefined;
  };
  const isVouched = (proof: PayerAnswer | undefined): proof is PayerAnswer =>
    proof !== undefined &&
    proof.defaultProfile &&
    proof.equivalentCredentials &&
    !proof.billingRefusal &&
    !proof.unsure;

  const readCodexOpening = options.codexOpening;
  const codexOpening: DaemonChatTurnAttempts['codexOpening'] =
    readCodexOpening &&
    (async (attempt, tab, stored) => {
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored).data;
      const proof =
        intent && (await askWhoPays(attempt, intent).catch(() => undefined));
      return isVouched(proof) &&
        (proof.attestedBilling?.route ?? 'native') === 'native'
        ? readCodexOpening(
            { ...attempt.scope, chatId: attempt.chatId },
            tab,
            stored,
          )
        : undefined;
    });

  const setupNeedsMain = options.toolsOnPorts?.claudeSetupNeedsMain;
  const toolsOnPorts = (
    key: DaemonChatTurnAttemptKey,
    intent: CoreChatTurnLaunchIntent | undefined,
    tab: ChatTab,
  ): QueuedToolsOnPorts => ({
    ...options.toolsOnPorts,
    ...(setupNeedsMain &&
      intent &&
      options.isolatedOwnerFromRecords !== true && {
        claudeSetupNeedsMain: async (scope, turn) => {
          const proof = await askWhoPays(key, intent).catch(() => undefined);
          return setupNeedsMain(scope, {
            ...turn,
            ...(proof?.claudeFolder !== undefined && {
              claudeFolder: proof.claudeFolder,
            }),
          });
        },
      }),
    ...(options.isolatedOwnerFromRecords === true && {
      copilotSignInIsInApp: () => Promise.resolve(false),
    }),
    ...(options.gatewayModels && { gatewayModels: options.gatewayModels }),
    runsAs: async (model) =>
      options.turnAgents?.ofTurn(key, model, {
        executionContext: tab.executionContext,
        ollamaHarness: tab.executionHarness,
      }),
    confirmPayer: async () => {
      const proof = intent && (await askWhoPays(key, intent));
      if (!proof) return intent && facts.credential ? 'unanswered' : undefined;
      if (proof.loginRefusal || proof.codexKeyRefusal) return 'native';
      if (proof.creditsCannotPay) return 'credits_cannot_pay';
      if (proof.appTokenPays && options.mainHosted?.offersServed === false)
        return 'native';
      if (
        options.isolatedOwnerFromRecords === true &&
        (proof.notSignIn === 'limit_reached' ||
          proof.notSignIn === 'limit_unread')
      )
        return 'native';
      const saved = savedClaudeFolder(key.scope.projectId);
      const inSavedFolder =
        saved === undefined ||
        proof.claudeFolder === undefined ||
        (proof.claudeFolder !== null &&
          isNamedInSettings(proof.claudeFolder, saved));
      if (proof.unsure === 'unanswered') return 'unanswered';
      if (proof.unsure === 'keeps_place' && proof.billingRefusal)
        return 'objected';
      const unvouched = proof.unsure ? 'unread' : 'refused';
      if (!isVouched(proof)) return unvouched;
      return inSavedFolder ? proof.attestedBilling?.route : undefined;
    },
    ...(facts.paysOnlyInApp && { paysOnlyInApp: facts.paysOnlyInApp }),
    ...secretPorts(key, intent),
  });
  const onItsDefault = async (
    { scope }: Pick<DaemonChatTurnAttemptKey, 'scope'>,
    tab: ChatTab,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<CoreChatTurnLaunchIntent> => {
    const savesNoAgent =
      tab.providerType === undefined && tab.executionHarness === undefined;
    if (
      (!savesNoAgent &&
        !usesPersonalTurnHost(tab.executionHarness ?? tab.providerType)) ||
      intent.defaultRoute ||
      isBotProjectId(scope.projectId) ||
      namedLaunchModel({ tab, intent, retry: false }) !== null
    )
      return intent;
    const chosen = await chooseLaunchModel({
      workspaceId: scope.projectId,
      tab,
      intent,
      retry: false,
      routeTrusted: false,
      modelDefault: options.modelDefault,
    });
    if (
      !chosen.ok ||
      (chosen.route?.moved && tab.providerSwitchSeedPending === true)
    )
      return intent;
    return {
      ...intent,
      model: { ...intent.model, selectedModelId: chosen.model },
      ...(chosen.route && { defaultRoute: chosen.route }),
    };
  };
  const unreadSecretsReported = new Map<string, string>();
  const reportsUnreadSecrets = (
    { scope, chatId, messageId }: DaemonChatTurnAttemptKey,
    ports: QueuedToolsOnPorts,
  ): QueuedToolsOnPorts => {
    const { secrets, ambientTurn } = ports;
    const reportOnce = (error: unknown): undefined => {
      const chat = JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
      if (unreadSecretsReported.get(chat) === messageId) return;
      unreadSecretsReported.set(chat, messageId);
      options.onError?.(error, 'chat-turn-launch:saved-secrets');
    };
    return {
      ...ports,
      secrets: (givenNone) => secrets(givenNone).catch(reportOnce),
      ...(ambientTurn && {
        ambientTurn: (givenNone) => ambientTurn(givenNone).catch(reportOnce),
      }),
    };
  };
  const toolsOnUse: DaemonChatTurnAttempts['toolsOnUse'] = async (
    key,
    tab,
    intent,
    view,
    source,
  ) => {
    const runs = intent && (await onItsDefault(key, tab, intent));
    const ports = toolsOnPorts(key, runs, tab);
    return queuedToolsOnUse(
      key,
      tab,
      runs,
      view,
      source,
      source.agentMayRun ? reportsUnreadSecrets(key, ports) : ports,
    );
  };

  const withoutApp = new Map<string, number | 'answered'>();
  const forgetToolsChecks = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    { chatId, messageId, attemptRef }: ChatTurnLaunchAttemptRecord,
  ): Promise<void> => {
    if (withoutApp.get(attemptRef) !== 'answered') return;
    await transition(
      repository,
      { scope, chatId, messageId, attemptRef },
      (current) =>
        current.toolsCheckWait && {
          ...current,
          toolsCheckWait: undefined,
        },
    ).catch((error: unknown) =>
      options.onError?.(error, 'chat-turn-launch:tools-checks'),
    );
  };
  const waitForToolsCheck = async (
    repository: ChatStateV2Repository,
    { scope }: Pick<LaunchInput, 'scope'>,
    record: ChatTurnLaunchAttemptRecord,
    use: Awaited<ReturnType<typeof queuedToolsOnUse>>,
  ): Promise<void> => {
    const { attemptRef, queueEntryId, toolsCheckWait } = record;
    if (toolsCheckWait && (use === 'ready' || use === 'plan_mode'))
      withoutApp.set(attemptRef, 'answered');
    if (
      queueEntryId === undefined ||
      (use !== 'unanswered' && use !== 'no_app') ||
      (use === 'no_app' && options.toolsOnPorts?.appMayConnect?.() === false)
    )
      return;
    const now = (options.now ?? Date.now)();
    const seen = withoutApp.get(attemptRef);
    const before = seen === 'answered' ? undefined : toolsCheckWait;
    if (use === 'no_app') withoutApp.set(attemptRef, now);
    else withoutApp.delete(attemptRef);
    const passed =
      typeof seen === 'number'
        ? Math.min(Math.max(0, now - seen), NO_APP_STEP_MAX_MS)
        : NO_APP_FIRST_STEP_MS;
    const wait: NonNullable<ChatTurnLaunchAttemptRecord['toolsCheckWait']> =
      use === 'no_app'
        ? {
            ...(before?.failed && { failed: before.failed }),
            noAppMs: (before?.noAppMs ?? 0) + passed,
          }
        : { failed: (before?.failed ?? 0) + 1 };
    if (
      (wait.noAppMs ?? 0) >= NO_APP_WAIT_MS ||
      (use === 'unanswered' && (wait.failed ?? 0) >= TOOLS_CHECKS_MAX)
    )
      return;
    if (
      !(await transition(
        repository,
        {
          scope,
          chatId: record.chatId,
          messageId: record.messageId,
          attemptRef: record.attemptRef,
        },
        (current) =>
          current.state === 'admitted' &&
          current.claim === undefined &&
          current.queueEntryId === queueEntryId
            ? { ...current, toolsCheckWait: wait }
            : undefined,
      ))
    )
      throw chatTurnLaunchRefused('generation_superseded');
    throw new DaemonChatTurnWithdrawnError(
      queueEntryId,
      record,
      'desktop_app',
      use === 'no_app' ? NO_APP_RETRY_MS : undefined,
    );
  };

  const checksDesktopQueue =
    options.mainHosted && !options.isolatedOwnerFromRecords;

  const runsAsTyped = async (
    { projectId, worktreeId }: AttemptRef['scope'],
    chatId: string,
    messageId: string,
  ): Promise<boolean> =>
    (await options.outsideAgents?.runsAsTyped(
      { workspaceId: projectId, worktreeId, chatId },
      messageId,
    )) === true;
  const refuseCoworkTurnLeftInApp = async (
    repository: ChatStateV2Repository,
    attempt: AttemptRef,
    record: ChatTurnLaunchAttemptRecord,
    view: ChatTurnLaunchAttemptsView,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<void> => {
    const { scope, chatId, messageId } = attempt;
    if (!checksDesktopQueue || !isCoworkRoot(scope.projectId, intent.cwdRootId))
      return;
    const state = await repository.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId },
    });
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab) return;
    const givenNoSecrets =
      !coworkMessageGetsSecrets(tab, messageId) &&
      !(await runsAsTyped(scope, chatId, messageId));
    const left = await continuedCoworkTurnLeft(
      attempt,
      tab,
      intent,
      view,
      {
        ...(record.scoped && { scoped: record.scoped }),
        attended:
          !givenNoSecrets && !isAutomationsMessage(tab, messageId, record),
        givenNoSecrets,
      },
      toolsOnPorts(attempt, intent, tab),
    );
    if (left)
      throw new QueuedPreparationRefusal(COWORK_TURN_NOT_CONTINUED[left]);
  };

  const takeBackFromMain = async (
    repository: ChatStateV2Repository,
    key: DaemonChatTurnAttemptKey,
    view: ChatTurnLaunchAttemptsView,
    record: ChatTurnLaunchAttemptRecord,
    answer: boolean,
    unchecked: { noteRefusal?: () => void },
  ): Promise<ChatTurnLaunchAttemptRecord> => {
    const { mainHosted } = options;
    const { scope, chatId, messageId } = key;
    const parsed = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
    if (
      !mainHosted ||
      !record.queuedBehindHost ||
      record.state !== 'admitted' ||
      record.claim ||
      !parsed.success ||
      isWorkflowAssistantProject(scope.projectId) ||
      mainHosted.claims.waits(record.attemptRef)
    )
      return record;
    const intent = parsed.data;
    const previous = view.sessionBefore(record);
    await refreshSettingsEnvironment();
    const { tabsFile, runtimeByChatId } = await repository.getState(scope, {
      chatIds: [chatId],
      ...(previous?.given && { messageAnchor: { messageId } }),
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    const request = runtimeByChatId[chatId]?.queuedMessages?.find(
      ({ id }) => id === record.queueEntryId,
    )?.request;
    if (!tab || tab.kind === 'file' || !request) return record;
    if (isBotProjectId(scope.projectId)) {
      if (
        !checksDesktopQueue ||
        !surelyWaits(record) ||
        !isCopilotBot(record.intent, tab) ||
        (await toolsOnPorts(key, intent, tab).copilotSignInIsInApp?.()) !==
          false ||
        !(await runsBotHere(repository, scope, record, request))
      )
        return record;
      await unmarkForMain(repository, scope, record);
      return (
        (await readAttempts(repository, scope)).find(record.attemptRef) ??
        record
      );
    }
    if (needsMainsChecks(request)) return record;
    const woken = onlyAWatcherSent(request);
    const unwatched = woken || onlyAScheduleSent(request);
    const launch = unwatched
      ? queuedRowLaunch(
          woken ? withSavedSettings(request, record, intent) : request,
          intent.cwdRootId,
        )
      : undefined;
    if (unwatched && !launch) return record;
    const sent = {
      ...launch?.automation,
      ...(launch?.hiddenContext && { hiddenContext: launch.hiddenContext }),
    };
    const paired =
      record.pairedSender &&
      !record.remoteBridge &&
      !answer &&
      request.remoteInput === true &&
      checksDesktopQueue;
    const runs = await onItsDefault(key, tab, intent);
    const source = {
      ...record,
      ...sent,
      request,
      onUnchecked: (noteRefusal: () => void): void => {
        unchecked.noteRefusal = noteRefusal;
      },
      starter: queuedMessageStarter(
        tab,
        messageId,
        request,
        (id) => options.delegateSent?.({ ...scope, chatId }, id) === true,
      ),
    };
    const keeps =
      checksDesktopQueue || queuedPlanMode(runs, tab)
        ? (!surelyWaits(record) && !paired) ||
          (await mainKeepsQueuedRow(
            key,
            tab,
            runs,
            view,
            source,
            answer,
            previous && { previous, messageId },
            toolsOnPorts(key, runs, tab),
          ))
        : false;
    if (keeps === 'unread' && record.queueEntryId && !mainHosted.offersServed)
      throw new DaemonChatTurnWithdrawnError(
        record.queueEntryId,
        record,
        'sign_in_check',
      );
    const staysHere = mainHosted.offersServed
      ? keeps === 'unread' && isRowHeldToItsBots(source)
      : queuedPlanMode(runs, tab);
    const isCheckedAgain =
      paired && !mainHosted.offersServed && unchecked.noteRefusal !== undefined;
    if (keeps && !staysHere && !isCheckedAgain) return record;
    await unmarkForMain(repository, scope, record, {
      ...sent,
      ...(toolsAreOn(tab, intent) &&
        !isCoworkRoot(scope.projectId, intent.cwdRootId) && {
          intent: { ...intent, capabilities: { deferredToolsAllowed: true } },
        }),
    });
    return (
      (await readAttempts(repository, scope)).find(record.attemptRef) ?? record
    );
  };

  const waitsForCopilotLender = async (
    repository: ChatStateV2Repository,
    { scope, chatId }: DaemonChatTurnAttemptKey,
    view: ChatTurnLaunchAttemptsView,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<boolean> => {
    const waits = options.toolsOnPorts?.copilotWaitsForApp;
    if (!waits || options.isolatedOwnerFromRecords === true) return false;
    const { tabsFile } = await repository.getState(scope, { chatIds: [] });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') return false;
    const runs = await onItsDefault({ scope }, tab, intent);
    const movedFrom = movedFromAttempts(view, chatId, tab, runs);
    return (
      harnessOf(tab, runs.defaultRoute, movedFrom) === 'copilot' &&
      (await waits())
    );
  };

  const waitsForBotChecks = async (
    repository: ChatStateV2Repository,
    { scope, chatId, messageId }: DaemonChatTurnAttemptKey,
    view: ChatTurnLaunchAttemptsView,
    record: ChatTurnLaunchAttemptRecord,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<boolean> => {
    const checksTools = options.toolsOnPorts?.canCheckTools?.() === true;
    const checksWholeTurns =
      options.toolsOnPorts?.canLimitWholeTurn?.() === true;
    if (
      (checksTools && checksWholeTurns) ||
      !limitsProjectTurns(scope.projectId) ||
      isCoworkRoot(scope.projectId, intent.cwdRootId)
    )
      return false;
    const { tabsFile, runtimeByChatId } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    const request = runtimeByChatId[chatId]?.queuedMessages?.find(
      ({ id }) => id === record.queueEntryId,
    )?.request;
    if (
      !tab ||
      tab.kind === 'file' ||
      !request ||
      !isRowHeldToItsBots({
        ...record,
        request,
        starter: queuedMessageStarter(
          tab,
          messageId,
          request,
          (id) => options.delegateSent?.({ ...scope, chatId }, id) === true,
        ),
      })
    )
      return false;
    if (!checksTools) return true;
    const runs = await onItsDefault({ scope }, tab, intent);
    return isWholeTurnAgent(
      harnessOf(
        tab,
        runs.defaultRoute,
        movedFromAttempts(view, chatId, tab, runs),
      ),
    );
  };

  const isGivenNoSecrets = async (
    repository: ChatStateV2Repository,
    {
      scope,
      chatId,
      messageId,
    }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId' | 'messageId'>,
    record: ChatTurnLaunchAttemptRecord,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<boolean> => {
    const cowork = isCoworkRoot(scope.projectId, intent.cwdRootId);
    if (
      (!cowork && !limitsProjectTurns(scope.projectId)) ||
      (projectAgentOf(scope.projectId, record) !== undefined &&
        (await runsAsTyped(scope, chatId, messageId)))
    )
      return false;
    const { tabsFile, runtimeByChatId } = await repository.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId },
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab) return true;
    const request =
      record.queueEntryId === undefined
        ? undefined
        : runtimeByChatId[chatId]?.queuedMessages?.find(
            ({ id }) => id === record.queueEntryId,
          )?.request;
    const saved = tab.messages.some(({ id }) => id === messageId);
    if (!request && !saved) return true;
    const delegateSent = (id: string): boolean =>
      options.delegateSent?.({ ...scope, chatId }, id) === true;
    const sent =
      request && queuedMessageStarter(tab, messageId, request, delegateSent);
    if (!cowork)
      return request
        ? isRowHeldToItsBots({ ...record, request, starter: sent }) ||
            resumesHeldTurn(tab, request, delegateSent)
        : isHeldToItsBots(
            tab,
            messageId,
            chatTurnStarter(tab, messageId, delegateSent),
          );
    return !coworkRowGetsSecrets(tab, {
      ...record,
      ...(request && { request }),
      starter:
        sent ??
        (coworkMessageGetsSecrets(tab, messageId) ? 'ordinary' : 'unknown'),
    });
  };

  const givesSecretsToDevice = async (
    secrets:
      | {
          readonly commandsGetValues?: boolean;
          readonly toolsGetValues?: boolean;
        }
      | undefined,
    isFromDevice: () => Promise<boolean>,
  ): Promise<boolean> =>
    (secrets?.commandsGetValues === true || secrets?.toolsGetValues === true) &&
    (await isFromDevice());

  const requireFacts = async (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
    standIn: boolean,
    checksSender: boolean,
    sentOwner: ChatTurnLaunchAttemptRecord['sentOwner'],
    givenNoSecrets: boolean,
    isFromDevice: () => Promise<boolean>,
    expectedUnbilled?: UnbilledProvider,
  ): Promise<AttestedBilling | undefined> => {
    const mayClear = standIn ? 'unanswered' : 'may_clear';
    const secrets = await facts.noSecrets?.(attempt, intent, givenNoSecrets);
    if (!secrets || secrets.attemptRef !== attempt.attemptRef)
      throw new UnsureLaunchRefusalError('secret_guards_unavailable', mayClear);
    const states = [
      secrets.current,
      secrets.allChats,
      secrets.files,
      secrets.ambient,
    ];
    if (secrets.guarded !== true) {
      if (states.includes('unknown'))
        throw new UnsureLaunchRefusalError(
          'secret_guards_unavailable',
          mayClear,
        );
      if (states.includes('present'))
        throw chatTurnLaunchRefused('secrets_present');
    }
    if (await givesSecretsToDevice(secrets, isFromDevice))
      throw secrets.commandsGetValues
        ? deviceSecretsRefused()
        : chatTurnLaunchRefused('secrets_present');
    const ambient = await facts.ambient?.(attempt, intent, givenNoSecrets);
    if (
      ambient?.attemptRef !== attempt.attemptRef ||
      ambient.ambientTurn !== 'no'
    )
      throw ambient?.attemptRef === attempt.attemptRef &&
        ambient.ambientTurn === 'yes'
        ? chatTurnLaunchRefused('approval_clients_without_ambient_fact')
        : new UnsureLaunchRefusalError(
            'approval_clients_without_ambient_fact',
            mayClear,
          );
    if (
      (standIn && intent.claudeLogin === 'shell') ||
      (checksSender &&
        (await options.standIn?.isStillSender(sentOwner)) !== true)
    )
      throw new UnsureLaunchRefusalError('native_auth', 'unanswered');
    const credential = await facts.credential?.(
      attempt,
      intent,
      expectedUnbilled,
      standIn && sentOwner?.kind === 'personal' ? sentOwner.signIn : undefined,
    );
    if (
      credential?.attemptRef === attempt.attemptRef &&
      credential.accountRefusal
    )
      throw accountRefused(credential.accountRefusal);
    if (
      credential?.attemptRef === attempt.attemptRef &&
      credential.loginRefusal
    )
      throw loginRefused(credential.loginRefusal);
    if (
      credential?.attemptRef !== attempt.attemptRef ||
      !credential.defaultProfile ||
      !credential.equivalentCredentials
    ) {
      const heldForPayer =
        credential?.unsure === 'keeps_place' &&
        credential.billingRefusal !== undefined;
      if (
        credential?.attemptRef === attempt.attemptRef &&
        credential.appTokenPays
      )
        throw new AppTokenPaysError(attempt.scope.projectId);
      if (
        credential?.attemptRef === attempt.attemptRef &&
        credential.codexKeyRefusal
      )
        throw codexKeyRefused(credential.codexKeyRefusal);
      const unsure =
        credential?.attemptRef === attempt.attemptRef &&
        (!standIn || heldForPayer)
          ? credential.unsure
          : 'unanswered';
      const answered =
        credential?.attemptRef === attempt.attemptRef ? credential : undefined;
      const reason = answered?.billingRefusal || 'native_auth';
      const cause = answered?.notSignIn;
      const refusal = chatTurnLaunchRefused(
        reason,
        undefined,
        undefined,
        undefined,
        undefined,
        reason === 'billing_choice_missing' && answered?.ownLoginsOnly
          ? OWN_LOGINS_ONLY_MESSAGE
          : options.isolatedOwnerFromRecords !== true ||
              reason !== 'native_auth'
            ? undefined
            : cause
              ? NOT_SIGN_IN_REFUSED[cause]
              : DIRECT_LOGIN_REFUSED,
      );
      throw unsure
        ? new UnsureLaunchRefusalError(
            reason,
            unsure,
            credential?.gatewayUnread,
            refusal,
          )
        : refusal;
    }
    if (
      attempt.requiredAccountProxyConnectionId !== undefined &&
      credential.attestedBilling?.route !== 'accountProxy'
    )
      throw chatTurnLaunchRefused('billing_pinned_connection_unavailable');
    if (attempt.expectedAccount !== undefined) {
      const { attestedBilling, signedInAs } = credential;
      const refusal =
        attestedBilling && expectedPayerRefusal(attempt, attestedBilling.route);
      if (
        refusal ||
        !attestedBilling ||
        signedInAs !== attempt.expectedAccount
      ) {
        attestedBilling?.discard();
        throw accountRefused(refusal ?? 'account_unknown');
      }
    }
    return credential.attestedBilling;
  };

  const pairedFactsRefusal = async (
    key: DaemonChatTurnAttemptKey,
    tab: ChatTab,
    intent: CoreChatTurnLaunchIntent,
    checksSignIn: boolean,
    onKept?: (keptBy: string) => void,
  ): Promise<string | undefined> => {
    const attempt = { ...key, attemptRef: randomUUID() };
    const isFromDevice = (): Promise<boolean> => Promise.resolve(true);
    const model = intent.model.selectedModelId ?? tab.model ?? null;
    if (!checksSignIn || model === null || isAgentModelId(model) || standsIn())
      return (await givesSecretsToDevice(
        await facts.noSecrets?.(attempt, intent, false),
        isFromDevice,
      ))
        ? DEVICE_SECRETS_REFUSED
        : undefined;
    try {
      const billing = await requireFacts(
        attempt,
        withSelectedModel(intent, model),
        false,
        false,
        undefined,
        false,
        isFromDevice,
      );
      billing?.discard();
      return undefined;
    } catch (error) {
      if (error instanceof UnsureLaunchRefusalError) return undefined;
      const reason = launchRefusalOf(error);
      if (reason) {
        onKept?.(reason);
        return deviceRefusalShown(error, reason);
      }
      options.onError?.(error, 'chat-turn-launch:paired-check');
      return PAIRED_ROW_UNSERVED;
    }
  };

  const pairedRowRefusal: NonNullable<
    DaemonChatTurnAttempts['pairedRowRefusal']
  > = async (key, tab, intent, view, sent) => {
    if (options.mainHosted?.offersServed !== false) return undefined;
    const { scope, chatId, messageId } = key;
    const { request, pairedSender, waitsForSignIn, onUnchecked, onKept } = sent;
    if (
      !intent ||
      isBotProjectId(scope.projectId) ||
      isWorkflowAssistantProject(scope.projectId) ||
      daemonTurnSurfaceOf({
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      }) === null ||
      needsMainsChecks(request)
    )
      return PAIRED_ROW_UNSERVED;
    await refreshSettingsEnvironment();
    const runs = await onItsDefault(key, tab, intent);
    if (!checksDesktopQueue)
      return queuedPlanMode(runs, tab)
        ? PAIRED_ROW_UNSERVED
        : pairedFactsRefusal(key, tab, runs, !waitsForSignIn, onKept);
    const { keptForMain, keptBy, refusal } = await queuedRowPlace(
      key,
      tab,
      runs,
      view,
      {
        request,
        pairedSender,
        ...(onUnchecked && { onUnchecked }),
        queueEntryId: messageId,
        starter: queuedMessageStarter(
          tab,
          messageId,
          request,
          (id) => options.delegateSent?.({ ...scope, chatId }, id) === true,
        ),
      },
      false,
      undefined,
      toolsOnPorts(key, runs, tab),
    );
    if (keptBy !== undefined) onKept?.(keptBy);
    if (refusal !== undefined) return refusal;
    if (keptForMain) return PAIRED_ROW_UNSERVED;
    return pairedFactsRefusal(key, tab, runs, !waitsForSignIn, onKept);
  };

  const assertActive = (s?: AbortSignal): void => {
    if (!s?.aborted) return;
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The chat turn launch was cancelled.',
      retry: { kind: 'never' },
    });
  };
  type PolicyOutcome =
    | {
        ok: true;
        model: string;
        agentModel?: string;
        route?: LaunchDefaultRoute;
      }
    | {
        ok: false;
        reason: PolicyRefusal;
        message?: string;
        namesAgent?: undefined;
        waitFor?: QueueLaunchWait;
      }
    | {
        ok: false;
        reason: PolicyRefusal;
        message: string;
        namesAgent: true;
        waitFor?: QueueLaunchWait;
        missesRead?: boolean;
      };
  const workflowOwnerOf = async (
    scope: LaunchInput['scope'],
  ): Promise<string> => {
    if (workflowScopeKind(scope) !== 'assistant' || !options.workflowOwner)
      throw chatTurnLaunchRefused('host_unavailable');
    return options.workflowOwner(scope.worktreeId);
  };
  const waitForWorkflowOwner = async (
    scope: LaunchInput['scope'],
  ): Promise<void> => {
    if (!isWorkflowAssistantProject(scope.projectId) || !options.workflowOwner)
      return;
    await workflowOwnerOf(scope).catch(() => {
      throw new QueuedLaunchTriedAgainError(
        chatTurnLaunchRefused('host_unavailable'),
        HELD_AT_CLAIM_RETRY_MS,
      );
    });
  };
  const checkoutWaits = new Set<string>();
  const cwdRootOf = (record: ChatTurnLaunchAttemptRecord): string | undefined =>
    CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data?.cwdRootId;
  const wakeWhenCheckedOut = (
    { scope, chatId }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    cwdRootId: string | undefined,
  ): void => {
    const key = JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
    if (checkoutWaits.has(key)) return;
    checkoutWaits.add(key);
    const recheck = (): void => {
      setTimeout(() => {
        if (options.closing?.()) return;
        void chatCheckoutState(options.fileRoots, scope, cwdRootId).then(
          (state) => {
            if (awaitsCheckout(state)) return recheck();
            checkoutWaits.delete(key);
            void options.wakeQueue?.({ scope, chatId }, true);
          },
        );
      }, CHECKOUT_RECHECK_MS).unref();
    };
    recheck();
  };
  const waitsForSetup = async (
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
  ): Promise<boolean> =>
    record.queueEntryId !== undefined &&
    isUnclaimedRow(record) &&
    (record.reason === CHECKOUT_WAIT ||
      (await chatCheckoutState(options.fileRoots, scope, cwdRootOf(record))) ===
        'pending');
  const waitForCheckout = async (
    repository: ChatStateV2Repository,
    key: DaemonChatTurnAttemptKey,
    record: ChatTurnLaunchAttemptRecord,
    queueEntryId: string,
  ): Promise<void> => {
    if (!isUnclaimedRow(record)) return;
    const cwdRootId = cwdRootOf(record);
    const waited = record.reason === CHECKOUT_WAIT;
    const state = await chatCheckoutState(
      options.fileRoots,
      key.scope,
      cwdRootId,
    );
    if (state === 'pending' || (state === 'unreadable' && waited)) {
      if (!waited) await noteCheckoutWait(repository, key.scope, record);
      wakeWhenCheckedOut(key, cwdRootId);
      throw new DaemonChatTurnWithdrawnError(
        queueEntryId,
        record,
        CHECKOUT_WAIT,
      );
    }
    if (state === 'unreadable') {
      if (isDaemonQueuedAgentRow(record, key.scope)) return;
      const unread = new UnsureLaunchRefusalError('cwd_unbound', 'may_clear');
      const again = tryAgain(record, unread);
      if (again) throw again;
      refusedTries.delete(record.attemptRef);
      await endWaiting(
        repository,
        key.scope,
        record,
        queueEntryId,
        false,
        QUEUED_REFUSAL_SHOWN.cwd_unbound,
      );
      throw unread;
    }
    if (state === 'ready' || (state === 'gone' && !waited)) return;
    const shown = state === 'gone' ? CHECKOUT_CANCELLED : CHECKOUT_FAILED;
    await endWaiting(repository, key.scope, record, queueEntryId, false, shown);
    throw new QueuedPreparationRefusal(shown);
  };
  const phoneStatus = async (
    {
      pairedSender,
      releasedHere,
    }: Pick<ChatTurnLaunchAttemptRecord, 'pairedSender' | 'releasedHere'>,
    projectId: string,
  ): Promise<RemotePairingStatus> => {
    const hosted = options.mainHosted;
    if (!hosted || !pairedSender) return 'unknown';
    const { bridgeId, controllerDeviceId, ownerInstance } = pairedSender;
    const bridge = { bridgeId, controllerDeviceId, ownerInstance };
    const status = await hosted.pairingStatus(bridge);
    if (status !== 'other_run' || releasedHere || hosted.offersServed)
      return status;
    return (await hosted.devicePaired(bridge, projectId))
      ? 'paired'
      : 'unknown';
  };
  const endCheckoutWaits = async (
    scope: LaunchInput['scope'],
  ): Promise<void> => {
    const repository = requireRepository();
    const { records } = (await readAttempts(repository, scope)).toLedger();
    const saved = await repository.getState(scope, { chatIds: [] });
    for (const record of records) {
      const { queueEntryId } = record;
      if (queueEntryId === undefined || !isUnclaimedRow(record)) continue;
      if (
        !queuedRowForAttempt(saved, scope, record) &&
        !(await repository.hasMessage(scope, record.chatId, record.messageId))
      )
        continue;
      const state = await chatCheckoutState(
        options.fileRoots,
        scope,
        cwdRootOf(record),
      );
      if (state !== 'pending' && record.reason !== CHECKOUT_WAIT) continue;
      const ended = await endWaiting(
        repository,
        scope,
        record,
        queueEntryId,
        false,
        CHECKOUT_ARCHIVED,
        false,
        true,
      );
      if (ended === 'ended') continue;
      const left = (await readAttempts(repository, scope)).forMessage(
        record.chatId,
        record.messageId,
      );
      if (
        left &&
        isUnclaimedRow(left) &&
        queuedRowForAttempt(
          await repository.getState(scope, { chatIds: [] }),
          scope,
          left,
        )
      )
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: CHECKOUT_MESSAGE_LEFT,
          details: { reason: 'message_waiting' },
          retry: { kind: 'same_request' },
        });
    }
  };
  const waitForAppWork = async (
    { scope, chatId }: DaemonChatTurnAttemptKey,
    view: ChatTurnLaunchAttemptsView,
    record: ChatTurnLaunchAttemptRecord,
    queueEntryId: string,
  ): Promise<void> => {
    const found = await options.appWork?.({ ...scope, chatId });
    const retryInMs = options.refusedRetryMs ?? APP_WORK_RETRY_MS;
    if (found === 'running')
      throw new QueuedLaunchTriedAgainError(
        chatTurnLaunchRefused('host_unavailable'),
        retryInMs,
      );
    if (
      found === 'unanswered' ||
      (found === 'cannot_ask' &&
        view
          .toLedger()
          .records.some(
            (each) =>
              each.chatId === chatId && each.claim?.host === 'electron_main',
          ))
    )
      throw new DaemonChatTurnWithdrawnError(
        queueEntryId,
        record,
        'desktop_app',
        retryInMs,
      );
  };
  const workflowPolicyOwners = async (
    scope: LaunchInput['scope'],
  ): Promise<readonly WorkOwner[] | null | undefined> => {
    if (!isWorkflowAssistantProject(scope.projectId)) return undefined;
    const owner = await workflowOwnerOf(scope)
      .then(parseWorkspaceContext)
      .catch(() => null);
    return owner && [owner];
  };
  const keepAssistantRow = (
    {
      scope,
      host,
      fromQueue,
    }: Pick<LaunchInput, 'scope' | 'host' | 'fromQueue'>,
    record: ChatTurnLaunchAttemptRecord,
    waitFor: QueueLaunchWait,
  ): void => {
    if (
      !host &&
      fromQueue &&
      record.queueEntryId &&
      isWorkflowAssistantProject(scope.projectId)
    )
      throw new DaemonChatTurnWithdrawnError(
        record.queueEntryId,
        record,
        waitFor,
      );
  };
  const assertAssistantVariables = async (
    repository: ChatStateV2Repository,
    { scope, chatId, host, fromQueue }: LaunchInput,
    record: ChatTurnLaunchAttemptRecord,
    provider: string | undefined,
  ): Promise<void> => {
    if (
      host ||
      record.scoped !== undefined ||
      !isWorkflowAssistantProject(scope.projectId)
    )
      return;
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    const variables = await readTurnVariables({
      workspaceId: scope.projectId,
      agent: provider ?? (tab ? daemonTurnLaunchHarness(tab) : null),
    });
    if (variables === 'given') return;
    if (variables === 'unreadable')
      keepAssistantRow({ scope, fromQueue }, record, 'settings_variables');
    throw chatTurnLaunchRefused(
      'harness_unavailable',
      undefined,
      undefined,
      undefined,
      undefined,
      variables === 'withheld'
        ? TURN_VARIABLES_WITHHELD
        : TURN_VARIABLES_UNREADABLE,
    );
  };
  const admitWorkflowTurn = async (
    repository: ChatStateV2Repository,
    input: LaunchInput,
  ): Promise<void> => {
    const { scope, chatId, intent } = input;
    if (!isWorkflowAssistantProject(scope.projectId)) return;
    const owner = await workflowOwnerOf(scope);
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file')
      throw chatTurnLaunchRefused('not_admitted');
    const agent = await unsavedWorkflowAgent(
      tab,
      intent,
      options.preferredHarness,
    );
    assertActive(input.signal);
    if (tab.executionContext === owner && agent === undefined) return;
    let agentChanged = false;
    await repository.transactWith(
      scope,
      (current) => {
        const now = current.tabsFile.tabs.find(({ id }) => id === chatId);
        if (!now || now.kind === 'file') return [];
        agentChanged =
          agent !== undefined &&
          (now.providerType !== tab.providerType ||
            (agent.executionHarness !== undefined &&
              (now.executionHarness ?? agent.executionHarness) !==
                agent.executionHarness));
        if (agentChanged) return [];
        return [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: {
              executionContext: owner,
              ...(agent &&
                now.providerType === undefined && {
                  providerType: agent.providerType as ChatTab['providerType'],
                }),
              ...(agent?.executionHarness &&
                now.executionHarness === undefined && {
                  executionHarness: agent.executionHarness,
                }),
            },
          },
        ];
      },
      { source: 'renderer-command', chatIds: [chatId] },
    );
    if (!agentChanged) return;
    const refusal = chatTurnLaunchRefused(
      'harness_unavailable',
      undefined,
      undefined,
      undefined,
      undefined,
      WORKFLOW_AGENT_CHANGED_MESSAGE,
    );
    throw input.fromQueue
      ? new QueuedLaunchTriedAgainError(refusal, HELD_AT_CLAIM_RETRY_MS)
      : refusal;
  };
  const ownerModel = async (
    scope: LaunchInput['scope'],
    model: string,
    executionContext: string | undefined,
  ): Promise<string> => {
    const read = await options.gatewayModels?.resolve(model, {
      scope,
      ...(executionContext !== undefined && { executionContext }),
    });
    return read?.kind === 'organization' ? read.model : model;
  };
  const checkModelPolicyAs = async (
    standIn: boolean,
    repo: ChatStateV2Repository,
    input: Pick<
      LaunchInput,
      | 'scope'
      | 'chatId'
      | 'messageId'
      | 'intent'
      | 'signal'
      | 'opening'
      | 'retry'
      | 'host'
    >,
    isolateNav: boolean,
    sentOwner: ChatTurnLaunchAttemptRecord['sentOwner'],
    hostedByMain: boolean,
    initializedBotProvider = false,
  ): Promise<PolicyOutcome> => {
    assertActive(input.signal);
    const check = options.modelPolicy;
    const state = await repo
      .getState(input.scope, { chatIds: [input.chatId] })
      .catch(() => undefined);
    if (!state) return { ok: false, reason: 'model_policy_unavailable' };
    const found = state.tabsFile.tabs.find((t) => t.id === input.chatId);
    const tab = found && found.kind !== 'file' ? found : undefined;
    const pid = input.scope.projectId;
    if (
      tab &&
      isBotProjectId(pid) &&
      resolveLaunchPolicyOwners(pid, tab, false, false).includes(null)
    )
      return {
        ok: false,
        reason: 'model_policy_unavailable',
        message: BOT_OWNER_UNREAD_MESSAGE,
      };
    if (tab && botChatChangedOwner(pid, tab, sentOwner))
      return {
        ok: false,
        reason: 'model_policy_unavailable',
        message: BOT_OWNER_CHANGED_MESSAGE,
      };
    const isRetry = input.retry !== undefined;
    const hosted = input.host
      ? hostedWorkflowPolicyOwners(input, tab)
      : await workflowPolicyOwners(input.scope);
    if (hosted === null)
      return { ok: false, reason: 'model_policy_unavailable' };
    const owners: (WorkOwner | null | undefined)[] = [
      ...(hosted ??
        resolveLaunchPolicyOwners(
          pid,
          tab,
          isolateNav,
          options.isolatedOwnerFromRecords === true || standIn,
          sentOwner,
        )),
    ];
    const lineage = hosted ? undefined : input.opening?.automationLineage;
    if (lineage && lineage.executionContext !== tab?.executionContext)
      owners.push(parseWorkspaceContext(lineage.executionContext));
    const fromRecords = options.isolatedOwnerFromRecords === true || standIn;
    const readOwner = standIn
      ? options.standIn?.workOwnership
      : options.workOwnership;
    const ofBot = !standIn && fromRecords && isBotProjectId(pid);
    const workspace = ofBot
      ? botChatOwner(pid, tab)
      : fromRecords
        ? await readOwner?.(pid).catch(() => undefined)
        : undefined;
    assertActive(input.signal);
    const organization =
      fromRecords &&
      (workspace?.kind === 'organization' ||
        owners.some((owner) => owner?.kind === 'organization'));
    const unavailable: PolicyOutcome = {
      ok: false,
      reason: 'model_policy_unavailable',
      ...(fromRecords && !sentOwner
        ? { message: UNKNOWN_SEND_OWNER_MESSAGE }
        : organization && { message: ORGANIZATION_WORK_UNSERVED_MESSAGE }),
    };
    if (
      (standIn && (organization || !sentOwner)) ||
      (fromRecords && (!workspace || workspace.kind === 'unknown')) ||
      (workspace?.kind === 'organization' &&
        sentOwner?.kind !== 'organization') ||
      (organization &&
        !hostedByMain &&
        namedLaunchModel({ tab, intent: input.intent, retry: isRetry }) ===
          null)
    )
      return unavailable;
    const chosen = await chooseLaunchModel({
      workspaceId: pid,
      tab:
        initializedBotProvider &&
        tab &&
        tab.providerType ===
          (input.intent.harness?.providerType ??
            input.intent.harness?.executionHarness)
          ? { model: tab.model, executionHarness: tab.executionHarness }
          : tab,
      intent: input.intent,
      retry: isRetry,
      routeTrusted:
        input.intent.defaultRoute !== undefined &&
        (await claimedIntentOfChat(
          repo,
          input.scope,
          input.chatId,
          input.intent,
        )),
      hostedByMain,
      modelDefault: options.modelDefault,
      ...(input.signal && { signal: input.signal }),
    });
    assertActive(input.signal);
    if (
      !chosen.ok &&
      (chosen.reason === 'route' || chosen.reason === 'harness')
    )
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          component: 'chat-turn-launch',
          message: 'A chat turn launch got no model it may run.',
          reason: chosen.reason,
          chatId: input.chatId,
        })}\n`,
      );
    const assistant = !hostedByMain && isWorkflowAssistantProject(pid);
    const agentRefused = {
      ok: false as const,
      reason: 'harness_unavailable' as const,
      ...(assistant && { message: WORKFLOW_ASSISTANT_MODELS_MESSAGE }),
    };
    if (!chosen.ok) {
      if (chosen.reason !== 'harness') return unavailable;
      const namesNoModel =
        tab?.providerType === 'ollama' &&
        namedLaunchModel({ tab, intent: input.intent, retry: isRetry }) ===
          null;
      return assistant && namesNoModel
        ? { ...agentRefused, waitFor: 'model_needed' }
        : agentRefused;
    }
    const { route } = chosen;
    if (
      assistant &&
      !assistantRunsChoice(chosen.model, route?.provider, {
        ...tab,
        executionHarness:
          tab?.executionHarness ??
          input.intent.harness?.executionHarness ??
          undefined,
      })
    )
      return agentRefused;
    if (!check) return unavailable;
    const workOwner = hosted?.[0] ?? sentOwner;
    const executionContext =
      tab?.executionContext ??
      (workOwner && serializeWorkspaceContext(workOwner));
    const asAgent = isAgentModelId(chosen.model);
    const runsAsNamed = hostedByMain || asAgent;
    const chat = tab && {
      tab,
      queued: state.runtimeByChatId[tab.id]?.queuedMessages ?? [],
    };
    const attempts = (): Promise<ChatTurnLaunchAttemptsView> =>
      readAttempts(repo, input.scope);
    const continued: ContinuedModel =
      !chat || !options.gatewayModels || hostedByMain
        ? { model: chosen.model }
        : asAgent
          ? await continuedAgent(
              chat,
              {
                messageId: input.messageId,
                retries: input.retry?.attemptRef,
              },
              attempts,
              chosen.model,
            )
          : await continuedModel(chat, input.messageId, attempts, chosen.model);
    const model = runsAsNamed
      ? chosen.model
      : await ownerModel(input.scope, continued.model, executionContext);
    assertActive(input.signal);
    if (continued.unproven && model !== continued.model)
      return {
        ok: false,
        reason: 'billing_model_gateway_unavailable',
        message: CONTINUED_MODEL_UNPROVEN_MESSAGE,
      };
    let agentModel: string | undefined;
    if (!hostedByMain && isAgentModelId(model))
      try {
        const agent = await options.turnAgents?.start(input, model, {
          cowork:
            isCoworkRoot(pid, input.intent.cwdRootId) &&
            isDaemonWorktreeScope({
              workspaceId: pid,
              worktreeId: input.scope.worktreeId,
            }),
          signal: input.signal,
          executionContext,
          ranOn: continued.agentModel,
          unproven: continued.unproven,
          ollamaHarness:
            tab?.executionHarness ??
            input.intent.harness?.executionHarness ??
            undefined,
        });
        if (!agent)
          return assistant
            ? agentRefused
            : {
                ...agentRefused,
                message: AGENT_MODEL_UNSERVED_MESSAGE,
                namesAgent: true,
              };
        const runsOn = route
          ? route.provider
          : tab && daemonTurnLaunchHarness(tab);
        if (agentLeftChat(agent, runsOn, tab?.providerType))
          return {
            ok: false,
            reason: 'harness_unavailable',
            message: agentOnOtherHarness(agent),
            namesAgent: true,
          };
        agentModel = agent.model;
      } catch (error) {
        assertActive(input.signal);
        if (!(error instanceof TurnAgentRefusedError)) throw error;
        return {
          ok: false,
          reason: AGENT_REFUSALS[error.fault],
          message: error.payload.message,
          namesAgent: true,
          missesRead: error.missesRead,
          ...(error.fault === 'gateway_unread' && {
            waitFor: 'gateway_settings' as const,
          }),
        };
      }
    const o = { ...(!ofBot && { workspaceId: pid }), signal: input.signal };
    assertActive(input.signal);
    const settled = await Promise.allSettled(
      owners.map((w) =>
        ofBot && w?.kind === 'personal'
          ? Promise.resolve('allowed' as const)
          : check(agentModel ?? model, w, o),
      ),
    );
    assertActive(input.signal);
    if (settled.some((r) => r.status === 'fulfilled' && r.value === 'blocked'))
      return { ok: false, reason: 'model_policy_blocked' };
    for (const result of settled)
      if (
        result.status === 'rejected' &&
        result.reason instanceof CanopyOperationError &&
        isBotOwnerRefusalMessage(result.reason.payload.message)
      )
        return {
          ok: false,
          reason: 'model_policy_unavailable',
          message: result.reason.payload.message,
        };
    if (settled.some((r) => r.status !== 'fulfilled' || r.value !== 'allowed'))
      return unavailable;
    return {
      ok: true,
      model,
      ...(agentModel !== undefined && { agentModel }),
      ...(route && { route }),
    };
  };
  const checkModelPolicy = async (
    ...input: LaterArguments<typeof checkModelPolicyAs>
  ): Promise<PolicyOutcome & { readonly standIn: boolean }> => {
    for (let tries = 0; ; tries += 1) {
      const standIn = standsIn();
      const outcome = await checkModelPolicyAs(standIn, ...input);
      if (standsIn() === standIn) return { ...outcome, standIn };
      if (tries >= STAND_IN_MOVES_MAX)
        return { ok: false, reason: 'model_policy_unavailable', standIn };
    }
  };
  const missesAgentGateway = (
    refused: Extract<PolicyOutcome, { ok: false }>,
  ): boolean => refused.namesAgent === true && refused.missesRead === true;
  const waitsForPolicy = ({
    reason,
    message,
  }: Extract<PolicyOutcome, { ok: false }>): boolean =>
    reason === 'model_policy_unavailable' &&
    !isBotOwnerRefusalMessage(message) &&
    options.isolatedOwnerFromRecords !== true;
  const disposition = (
    record: ChatTurnLaunchAttemptRecord,
    unclaimedRunId?: string,
  ): DaemonChatTurnLaunchResult => {
    const claim = record.claim;
    const runId = claim?.turnRunId ?? unclaimedRunId;
    if (runId === undefined) throw chatTurnLaunchRefused('not_admitted');
    const binding = {
      attemptRef: record.attemptRef,
      admissionGeneration: record.admissionGeneration,
      turnRunId: runId,
      durableRevision: record.revision,
    };
    if (record.state === 'accepted' && claim?.host === 'electron_main') {
      const runMode = record.queuedBehindHost
        ? CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data?.approval
            .mode
        : undefined;
      return {
        disposition: 'main_hosted',
        ...binding,
        ...(runMode && { approvalMode: runMode }),
      };
    }
    if (record.state === 'accepted' || record.state === 'ended')
      return {
        disposition: 'accepted',
        ...binding,
        ...(record.newChatStartedAt !== undefined && {
          newChatStartedAt: record.newChatStartedAt,
        }),
      };
    if (record.state === 'rejected' && record.reason === 'delivery_unconfirmed')
      return { disposition: 'outcome_unknown', ...binding };
    if (record.state === 'accept_failed')
      return { disposition: record.state, ...binding };
    if (record.state === 'parked')
      return {
        disposition: 'parked',
        ...binding,
        queueEntryId: record.queueEntryId ?? '',
        blockingTurnId: record.blockingTurnId ?? '',
        queueRevision: record.queueRevision ?? 0,
      };
    if (record.state === 'rejected' || record.state === 'stopped') {
      const reason = (
        CORE_CHAT_TURN_LAUNCH_REFUSALS as readonly string[]
      ).includes(record.reason ?? '')
        ? (record.reason as CoreChatTurnLaunchRefusal)
        : 'harness_unavailable';
      return record.state === 'rejected' && record.promptWritten
        ? { disposition: 'rejected', ...binding, reason, promptWritten: true }
        : { disposition: record.state, ...binding, reason };
    }
    return {
      disposition: inFlight.has(record.attemptRef)
        ? 'pending'
        : 'outcome_unknown',
      ...binding,
    };
  };

  const foregroundOwnedByOther = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'>,
    record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
    foregroundHeld?: boolean,
  ): boolean => {
    if (foregroundHeld) return true;
    const runId = record.claim?.turnRunId;
    const key: DaemonChatTurnAttemptKey = {
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      eventNamespace: record.eventNamespace,
      admissionGeneration: record.admissionGeneration,
    };
    const fg = options.foregroundBlocker?.(key);
    if (fg && fg.turnId !== runId) return true;
    const wake = options.wakeBlocker?.(key);
    if (wake && wake.turnId !== runId) return true;
    const rt = current.runtimeByChatId[input.chatId];
    if (rt?.turn?.current && rt.turn.current.id !== runId) return true;
    if (
      rt?.activeTurn &&
      rt.activeTurn.userMessageId !== record.messageId &&
      rt.status === 'queued'
    )
      return true;
    return rt?.status !== undefined && LIVE_STATUSES.has(rt.status);
  };

  const writableStagedPrompt = async (
    input: LaunchInput,
    record: ChatTurnLaunchAttemptRecord | undefined,
  ): Promise<StagedPrompt | undefined> => {
    const staged = input.opening?.stagedPrompt;
    const hosted = options.mainHosted;
    if (
      !input.host ||
      !input.peerSessionId ||
      !staged ||
      !hosted ||
      !record ||
      !(record.remoteBridge || isTakenMessage(record)) ||
      record.stagedTextDigest !== textDigest(staged.text) ||
      record.stagedFilesDigest !== hostAttachmentsDigest(staged.hostAttachments)
    )
      return undefined;
    const sender = record.remoteBridge ?? agentPairingOf(record);
    const pairing = sender ? await hosted.pairingStatus(sender) : 'paired';
    return (pairing === 'paired' ||
      pairing === 'unknown' ||
      (pairing === 'other_run' && isTakenMessage(record))) &&
      hosted.leaseLive(input.peerSessionId)
      ? staged
      : undefined;
  };

  const refusedPromptMutations = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    transaction: ChatStateTransactionContext,
    input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'>,
    record: ChatTurnLaunchAttemptRecord,
    staged: StagedPrompt,
    reason: string | undefined,
    foregroundHeld?: boolean,
  ): { readonly inChat: boolean; readonly mutations: ChatMutationList } => {
    const { chatId, messageId } = input;
    const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file' || tab.readOnly)
      return { inChat: false, mutations: [] };
    if (tab.messages.some(({ id }) => id === messageId))
      return { inChat: true, mutations: [] };
    if (transaction.hasRemovedMessage(messageId))
      return { inChat: false, mutations: [] };
    const { hostAttachments, ...prompt } = staged;
    const mutations: ChatMutationList = [
      {
        type: 'message.upserted',
        chatId,
        message: buildUserMessage(
          {
            ...prompt,
            ...hostAttachmentsOf(hostAttachments),
            userMessageId: messageId,
            remoteInput: true,
            ...stagedSenderOf(record).sender,
            ...stagedOriginsOf(record),
          },
          (options.now ?? Date.now)(),
        ),
      },
      ...options.endTurn(
        current,
        chatId,
        messageId,
        'failed',
        foregroundOwnedByOther(current, input, record, foregroundHeld),
        reason === 'model_policy_blocked'
          ? TURN_MODEL_POLICY_BLOCKED_MESSAGE
          : REMOTE_PROMPT_NOT_STARTED,
      ),
    ];
    return { inChat: true, mutations };
  };

  const endRefusedClaim = async (
    input: LaunchInput,
    error: unknown,
  ): Promise<CanopyOperationError | undefined> => {
    const reason = refusalReason(error);
    const refused = CORE_CHAT_TURN_LAUNCH_REFUSALS.find(
      (each) => each === reason,
    );
    if (
      refused === undefined ||
      NOT_THIS_CLAIMS_END.has(refused) ||
      !input.host ||
      !input.opening?.stagedPrompt
    )
      return undefined;
    const repository = requireRepository();
    const own = (
      view: ChatTurnLaunchAttemptsView,
    ): ChatTurnLaunchAttemptRecord | undefined => {
      const newest = view.forMessage(input.chatId, input.messageId);
      return newest?.attemptRef === input.attemptRef &&
        newest.admissionGeneration === input.admissionGeneration &&
        newest.state === 'admitted' &&
        !newest.claim
        ? newest
        : undefined;
    };
    const staged = await writableStagedPrompt(
      input,
      own(await readAttempts(repository, input.scope)),
    );
    if (!staged) return undefined;
    const ended = await transition(
      repository,
      input,
      (record) =>
        record.state === 'admitted' && !record.claim
          ? { ...record, state: 'rejected', reason: refused }
          : undefined,
      'failed',
      undefined,
      undefined,
      undefined,
      undefined,
      staged,
    );
    return ended?.promptWritten
      ? chatTurnLaunchRefused(refused, undefined, true)
      : undefined;
  };

  const endUnclaimedDeviceStart = async (
    target: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId' | 'attemptRef'>,
    reason: CoreChatTurnLaunchRefusal,
    shown: string,
    isMeant: (record: ChatTurnLaunchAttemptRecord) => boolean,
  ): Promise<void> => {
    const repository = requireRepository();
    const view = await readAttempts(repository, target.scope, {
      initializeIfMissing: false,
    });
    const saved = view.find(target.attemptRef);
    if (!saved || !isMeant(saved)) return;
    const ended = await transition(
      repository,
      target,
      (record) =>
        isMeant(record) && record.state === 'admitted' && !record.claim
          ? { ...record, state: 'rejected', reason }
          : undefined,
      'failed',
      undefined,
      undefined,
      undefined,
      shown,
    );
    if (ended) countRefused(reason);
  };

  const endRefusedDeviceMessage = async (
    input: LaunchInput,
    error: unknown,
  ): Promise<void> => {
    const { scope, chatId, messageId, attemptRef } = input;
    const refused = launchRefusalOf(error);
    if (
      input.host ||
      refused === undefined ||
      NOT_THIS_CLAIMS_END.has(refused) ||
      isProbeRoot(input.intent.cwdRootId)
    )
      return;
    await endUnclaimedDeviceStart(
      { scope, chatId, messageId, attemptRef },
      refused,
      deviceRefusalShown(error, refused),
      (record) =>
        (record.deviceStart === 'message' ||
          projectAgentOf(scope.projectId, record) !== undefined ||
          (!record.deviceStart &&
            pairedBotSender(scope.projectId, record)?.kind === 'device')) &&
        record.admissionGeneration === input.admissionGeneration,
    ).catch((failed: unknown) =>
      options.onError?.(failed, 'chat-turn-launch:end-refused-device-message'),
    );
  };

  const endIfNeverLaunched = (
    { scope, chatId, messageId }: DaemonChatTurnAttemptKey,
    attemptRef: string,
  ): void => {
    setTimeout(() => {
      if (options.closing?.()) return;
      void retried(() =>
        endUnclaimedDeviceStart(
          { scope, chatId, messageId, attemptRef },
          'host_unavailable',
          REMOTE_PROMPT_NOT_STARTED,
          (record) =>
            record.deviceStart !== undefined ||
            projectAgentOf(scope.projectId, record) !== undefined,
        ),
      ).then((ended) => {
        if (!ended && !options.closing?.())
          options.onError?.(
            new Error('A message of a device was not ended.'),
            'chat-turn-launch:end-unlaunched-device-start',
          );
      });
    }, options.deviceStartLimitMs ?? DEVICE_START_LIMIT_MS).unref();
  };

  type AgentRecovery = {
    rowId: string;
    marked?: boolean;
    legacy?: boolean;
    held?: true;
  };

  const storedSenderCheck = (
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
    queueDispatch: QueueDispatch | undefined,
  ): SenderClaimCheck | undefined => {
    const host = options.agentRecovery;
    if (!host || queueDispatch?.runNow) return undefined;
    return async (current) => {
      const row = queuedRowForAttempt(current, scope, record);
      if (!row || !waitsOnItsSender(row.request)) return true;
      return await senderClaimCheck({
        place: {
          dataRoot: host.dataRoot,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
        },
        chatId: record.chatId,
        row,
        passed: [],
        now: () => host.now(),
      })(current);
    };
  };

  const transition = async (
    repository: ChatStateV2Repository,
    input: Pick<
      LaunchInput,
      'scope' | 'chatId' | 'messageId' | 'attemptRef' | 'retry'
    > &
      Partial<
        Pick<
          LaunchInput,
          'approvalMode' | 'approvalDefault' | 'peerSessionId' | 'agentTurn'
        >
      > & {
        recoveringAgent?: AgentRecovery;
        holdsFence?: boolean;
        mayClaim?: SenderClaimCheck;
        billingHolds?: BillingHolds;
        billingShown?: boolean;
        hostedBilling?: CoreChatTurnBilling;
      },
    next: (
      record: ChatTurnLaunchAttemptRecord,
      current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
      view: ChatTurnLaunchAttemptsView,
    ) => Omit<ChatTurnLaunchAttemptRecord, 'revision'> | undefined,
    requestedEnd?: 'failed' | 'cancelled' | 'restart' | 'worker-end',
    foreground?: boolean | ((current: ChatState) => boolean),
    withdrawnQueueEntryId?: string,
    missingSession?: string,
    shown?:
      | string
      | ((
          change: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
        ) => string | undefined),
    stagedPrompt?: StagedPrompt,
    consumed?: readonly PendingInstruction[],
    keepPrompt = false,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    let shownFor: ChatTurnLaunchAttemptRecord['remoteBridge'];
    await endingTurnStart(repository, input, () => staged).transactWith(
      input.scope,
      async (current, _revision, transaction) => {
        shownFor = undefined;
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(input.attemptRef);
        if (
          input.retry &&
          record?.state === 'admitted' &&
          (!retryStillOwnsChat(
            current,
            view,
            input.chatId,
            input.messageId,
            input.retry,
          ) ||
            !attempts.foregroundFree({
              scope: input.scope,
              chatId: input.chatId,
              messageId: input.messageId,
              admissionGeneration: record.admissionGeneration,
              eventNamespace: record.eventNamespace,
            }))
        )
          throw chatTurnLaunchRefused('not_admitted');
        const savedTab = current.tabsFile.tabs.find(
          (tab) => tab.id === input.chatId,
        );
        const savedMode = savedTab?.approvalMode;
        const bound =
          savedMode !== undefined ? savedMode : input.approvalDefault;
        if (
          input.approvalMode !== undefined &&
          record?.state === 'admitted' &&
          modeRank(input.approvalMode) > 0
        ) {
          if (record.queueEntryId) {
            const row = queuedRowForAttempt(current, input.scope, record);
            if (!row) throw chatTurnLaunchRefused('not_admitted');
            if (
              row.request.inputMode === 'voice' ||
              current.tabsFile.tabs
                .find(({ id }) => id === record.chatId)
                ?.messages.some(
                  (message) =>
                    message.id === record.messageId &&
                    message.inputMode === 'voice',
                )
            )
              throw approvalNarrowed(WORKER_AGENT_APPROVAL_MODES[0]);
          }
          if (
            (savedMode !== undefined || input.approvalDefault !== undefined) &&
            (bound === null || bound === undefined || modeRank(bound) < 0)
          )
            throw approvalUnreadable();
          if (
            bound !== null &&
            bound !== undefined &&
            modeRank(bound) < modeRank(input.approvalMode)
          )
            throw approvalNarrowed(bound);
        }
        if (input.agentTurn && record?.state === 'admitted')
          assertNotWiderThanChat(savedMode, record.intent);
        if (
          withdrawnQueueEntryId !== undefined &&
          (record?.queueEntryId !== withdrawnQueueEntryId ||
            view?.forMessage(input.chatId, input.messageId)?.attemptRef !==
              input.attemptRef)
        )
          return [];
        if (!view || !record) return [];
        if (
          input.recoveringAgent &&
          !(await stillWaitingAgent(
            current,
            view,
            input.scope,
            record,
            input.recoveringAgent,
          ))
        )
          return [];
        const proposed = next(record, current, view);
        if (!proposed) return [];
        const change = withoutCheckoutWait(proposed);
        const foregroundHeld =
          typeof foreground === 'function' ? foreground(current) : foreground;
        if (change.state === 'claimed' && input.billingHolds) {
          const billing = await input.billingHolds(savedTab);
          if (billing !== 'holds')
            throw new BillingMovedError(billing, input.billingShown);
        }
        if (
          change.state === 'claimed' &&
          statedChoiceMoved(input.hostedBilling, savedTab)
        )
          throw new UnsureLaunchRefusalError(
            'billing_choice_changed',
            'keeps_place',
          );
        if (
          change.state === 'claimed' &&
          record.queueEntryId !== undefined &&
          options.scopeClosing?.(input.scope)
        )
          throw new QueuedLaunchTriedAgainError(
            chatTurnLaunchRefused('host_unavailable'),
            HELD_AT_CLAIM_RETRY_MS,
          );
        if (input.mayClaim && !(await input.mayClaim(current)))
          throw new QueuedLaunchTriedAgainError(
            chatTurnLaunchRefused('host_unavailable'),
            HELD_AT_CLAIM_RETRY_MS,
          );
        const blocker =
          record.state === 'admitted' &&
          change.state === 'claimed' &&
          change.claim?.host === undefined &&
          !mustNotPark(record, input.scope)
            ? launchingDrain(view, input.chatId, attempts)
            : undefined;
        if (blocker) {
          const back = options.handBack?.(current, record, input.scope);
          if (!back) throw chatTurnLaunchRefused('not_admitted');
          staged = view.put({
            ...change,
            ...parkedWhileUnstopped(
              record,
              current.runtimeByChatId[input.chatId],
              view,
            ),
            state: 'parked',
            queueEntryId: back.queueEntryId,
            blockingTurnId: blocker,
            queueRevision: view.put(change).revision,
          });
          return [...back.mutations];
        }
        const chat = current.tabsFile.tabs.find(
          ({ id }) => id === record.chatId,
        );
        const interrupted = chat?.interruptedTurns?.[record.messageId];
        const stopping = change.stopRequestId !== undefined;
        const marked =
          interrupted !== undefined &&
          !interrupted.resumedBy &&
          !interrupted.abandoned &&
          record.claim?.host === undefined &&
          (record.queueEntryId !== undefined ||
            (record.claim !== undefined && options.closing?.() === true));
        const cutOff =
          marked &&
          record.claim?.markedBefore !== true &&
          savedWorkerEnd(record) !== 'interrupted';
        if (
          cutOff &&
          !stopping &&
          (requestedEnd || change.state === 'accepted') &&
          (record.claim !== undefined || options.closing?.() === true)
        )
          return [];
        if (
          record.queueEntryId &&
          record.claim?.host === undefined &&
          view.forMessage(record.chatId, record.messageId) !== record
        )
          return [];
        if (
          savedWorkerEnd(record) &&
          (change.stopRequestId !== record.stopRequestId ||
            requestedEnd === 'failed' ||
            requestedEnd === 'cancelled')
        )
          return [];
        const recovering =
          requestedEnd === 'restart' || requestedEnd === 'worker-end';
        const end = recovering ? 'failed' : requestedEnd;
        if (recovering) {
          const mutations = await recoverSpentTurn(
            input.scope,
            current,
            view,
            record,
            requestedEnd,
            (options.now ?? Date.now)(),
          );
          if (mutations) {
            staged = view.find(input.attemptRef);
            if (staged)
              mutations.push(
                ...turnAutoArchiveMutations(current, view, staged),
              );
            const left =
              consumed && staged?.outcome !== undefined
                ? remainingInstructions(chat, consumed)
                : undefined;
            const summary =
              left &&
              deliveredInstructions(chat ?? {}, consumed ?? [])?.forkedFrom;
            return left
              ? [
                  ...mutations,
                  {
                    type: 'tab.metadata_patched',
                    tabId: input.chatId,
                    patch: {
                      pendingSystemInstructions: left,
                      ...(summary && { forkedFrom: summary }),
                    },
                  },
                ]
              : mutations;
          }
        }
        const delivered = recovering ? undefined : consumed;
        const remaining =
          delivered &&
          remainingInstructions(
            current.tabsFile.tabs.find(({ id }) => id === input.chatId),
            delivered,
          );
        const continued =
          delivered &&
          deliveredInstructions(
            current.tabsFile.tabs.find(({ id }) => id === input.chatId) ?? {},
            delivered,
          )?.forkedFrom;
        const tab =
          change.state === 'accepted' &&
          record.state === 'claimed' &&
          change.claim?.host === undefined
            ? current.tabsFile.tabs.find(({ id }) => id === input.chatId)
            : undefined;
        if (
          tab &&
          tab.kind !== 'file' &&
          startsStoredChat(tab, input.messageId)
        ) {
          const startedAt = now();
          staged = view.put({ ...change, newChatStartedAt: startedAt });
          return [
            ...turnRunMutations(current, view, staged, now()),
            {
              type: 'tab.metadata_patched',
              tabId: input.chatId,
              patch: {
                newChatStartedWatcherPending: null,
                newChatStartedWatcherFiredAt: new Date(startedAt).toISOString(),
                ...(remaining && { pendingSystemInstructions: remaining }),
                ...(continued && { forkedFrom: continued }),
              },
            },
          ];
        }
        if (
          record.stagedTextDigest &&
          record.state !== 'accepted' &&
          withdrawnQueueEntryId === undefined
        ) {
          const prompt =
            stagedPrompt && end === 'failed'
              ? refusedPromptMutations(
                  current,
                  transaction,
                  input,
                  record,
                  stagedPrompt,
                  change.reason,
                  foregroundHeld,
                )
              : undefined;
          if (prompt?.inChat)
            shownFor = record.remoteBridge ?? agentPairingOf(record);
          staged = view.put({
            ...change,
            ...(prompt?.inChat && { promptWritten: true as const }),
          });
          return [...(prompt?.mutations ?? [])];
        }
        staged = view.put(change);
        const marker =
          staged.state === record.state
            ? []
            : turnRunMutations(current, view, staged, now());
        const held =
          end === 'failed'
            ? foregroundOwnedByOther(current, input, record, foregroundHeld)
            : foregroundHeld;
        const prompt =
          end === 'failed' ||
          keepPrompt ||
          (end === 'cancelled' && change.reason === 'pairing_revoked')
            ? queuedPromptMutations(current, input.scope, record, 'fail')
            : [];
        const ended: typeof marker = end
          ? [
              ...marker,
              ...restoreTurnLatch(
                current,
                record.chatId,
                record.claim && unsavedRuns.has(record.claim.turnRunId)
                  ? undefined
                  : latchOfUnrunLaunch(record),
              ),
              ...prompt,
              ...options.endTurn(
                current,
                input.chatId,
                input.messageId,
                end,
                held,
                prompt.length > 0 || showsMessage(current, input)
                  ? typeof shown === 'function'
                    ? shown(change)
                    : shown
                  : undefined,
              ),
              ...missingSessionMutations(
                current,
                input.chatId,
                input.messageId,
                missingSession,
              ),
              ...(neverOpenedInMain(record)
                ? unopenedInputMutations(
                    current,
                    input.chatId,
                    input.messageId,
                    (options.now ?? Date.now)(),
                  )
                : []),
            ]
          : [...marker];
        if (stopping && marked) {
          const turns = { ...chat?.interruptedTurns };
          delete turns[record.messageId];
          ended.push({
            type: 'tab.metadata_patched',
            tabId: record.chatId,
            patch: {
              interruptedTurns: Object.keys(turns).length ? turns : null,
            },
          });
        }
        if (remaining)
          ended.push({
            type: 'tab.metadata_patched',
            tabId: input.chatId,
            patch: {
              pendingSystemInstructions: remaining,
              ...(continued && { forkedFrom: continued }),
            },
          });
        const dropQueueEntryId =
          end === 'failed' ? record.queueEntryId : withdrawnQueueEntryId;
        if (dropQueueEntryId === undefined) {
          if (!end || record.queueEntryId !== undefined) return ended;
          const unclaimed = record.state === 'admitted' && !record.claim;
          const withdrawn =
            change.stopRequestId === undefined
              ? unclaimed || neverOpenedInMain(record)
              : unclaimed &&
                change.stopRequestId === `chat-withdraw:${record.attemptRef}`;
          const answerNeverStarted =
            (isBotProjectId(input.scope.projectId) || isAgentsAnswer(record)) &&
            change.state === 'rejected' &&
            change.claim?.host === undefined &&
            !workerMayHaveIt(change);
          return (withdrawn || answerNeverStarted) &&
            record.chatId === input.chatId &&
            record.messageId === input.messageId
            ? endWithUnrunAnswer(
                current,
                view,
                record,
                ended,
                answerNeverStarted,
              )
            : ended;
        }
        const runtime = current.runtimeByChatId[input.chatId];
        const stoppedAgain =
          end === 'cancelled' && stopsAgain(runtime, view, record);
        const mayRun =
          change.state === 'claimed' || change.state === 'accepted';
        let patched = false;
        const withDrop = ended.map((m) =>
          m.type === 'runtime.patched' && m.chatId === input.chatId
            ? ((patched = true),
              {
                ...m,
                runtime: withoutQueueRow(
                  m.runtime,
                  dropQueueEntryId,
                  stoppedAgain,
                  mayRun,
                ),
              })
            : m,
        );
        if (!patched && runtime)
          withDrop.push({
            type: 'runtime.patched',
            chatId: input.chatId,
            runtime: withoutQueueRow(
              runtime,
              dropQueueEntryId,
              stoppedAgain,
              mayRun,
            ),
          });
        if ((end !== 'failed' && !keepPrompt) || !record?.claim) {
          const row = runtime?.queuedMessages?.find(
            ({ id }) => id === dropQueueEntryId,
          );
          if (row)
            withDrop.push(
              ...reopenOwnedAsyncAnswerMutations(
                current.tabsFile.pendingQuestions,
                input.chatId,
                row.request,
              ),
            );
        }
        return withDrop;
      },
      {
        source: 'renderer-command',
        mutationId: `turn-launch:${input.attemptRef}:${randomUUID()}`,
        chatIds: [input.chatId],
        ...(input.holdsFence && { allowDuringScopeDeletion: true }),
        ...(stagedPrompt && {
          preparePublish: async (): Promise<void> => {
            const hosted = options.mainHosted;
            if (!shownFor || !hosted) return;
            const pairing = await hosted.pairingStatus(shownFor);
            if (
              pairing === 'revoked' ||
              (pairing === 'other_run' &&
                !(input.peerSessionId && hosted.leaseLive(input.peerSessionId)))
            )
              throw chatTurnLaunchRefused('pairing_revoked');
          },
        }),
        ...(requestedEnd === 'worker-end'
          ? { fullTranscript: true }
          : { messageAnchor: { messageId: input.messageId } }),
      },
    );
    if (
      staged &&
      ['accepted', 'accept_failed', 'stopped', 'ended', 'rejected'].includes(
        staged.state,
      )
    )
      forgetAdmitted(staged.attemptRef);
    if (staged && staged.state !== 'claimed' && staged.state !== 'accepted')
      started.delete(staged.attemptRef);
    if (staged?.stopRequestId)
      await retractQuitRecord(repository, staged.attemptRef).catch(
        () => undefined,
      );
    if (staged && staged.state !== 'admitted')
      releaseAdmission(staged.attemptRef);
    return staged;
  };

  const failedRowMutations = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    key: DaemonChatTurnAttemptKey,
    record: ChatTurnLaunchAttemptRecord,
    entryId: string,
    foregroundHeld?: boolean,
    shown?: string,
  ): ChatMutationList => {
    const rt = current.runtimeByChatId[key.chatId];
    const drop = (x: NonNullable<typeof rt>): NonNullable<typeof rt> => ({
      ...x,
      queuedMessageIds: (x.queuedMessageIds ?? []).filter(
        (id) => id !== entryId,
      ),
      ...(x.queuedMessages
        ? { queuedMessages: x.queuedMessages.filter((q) => q.id !== entryId) }
        : {}),
    });
    const row = rt?.queuedMessages?.find(({ id }) => id === entryId);
    if (rt && row && isHiddenQueueRow(row.request))
      return [
        { type: 'runtime.patched', chatId: key.chatId, runtime: drop(rt) },
      ];
    let patched = false;
    const next = [
      ...queuedPromptMutations(current, key.scope, record, 'fail'),
      ...options.endTurn(
        current,
        key.chatId,
        key.messageId,
        'failed',
        foregroundHeld,
        shown,
      ),
    ].map((m) =>
      m.type === 'runtime.patched' && m.chatId === key.chatId
        ? ((patched = true), { ...m, runtime: drop(m.runtime) })
        : m,
    );
    if (!patched && rt)
      next.push({
        type: 'runtime.patched',
        chatId: key.chatId,
        runtime: drop(rt),
      });
    return next;
  };

  const runsCopilotBot = async (
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
    tab: ChatTab,
  ): Promise<boolean> => {
    if (options.isolatedOwnerFromRecords === true) return true;
    try {
      const turn = await options.toolsOnPorts?.copilotTurn?.(
        { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
        tab,
      );
      if (turn?.kind !== 'available') return false;
      const secrets = await toolsOnPorts(
        { ...record, scope },
        CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data,
        tab,
      ).secrets();
      return (
        secrets?.guarded === true ||
        secrets?.states.every((state) => state === 'absent') === true
      );
    } catch {
      return false;
    }
  };

  const runsBotHere = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
    request: QueuedRequest,
  ): Promise<boolean> => {
    if (!isBotProjectId(scope.projectId) || sentByAutomation(request))
      return false;
    const { chatId, intent } = record;
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (
      !daemonRunsBotMessage(scope.projectId, intent, tab, options.runsBotTurns)
    )
      return false;
    return (
      !needsMainsChecks(request) ||
      !isCopilotBot(intent, tab) ||
      (tab !== undefined && (await runsCopilotBot(scope, record, tab)))
    );
  };

  const adoptQueued = async (
    request: QueuedRequest,
    legacy?: AgentRecovery,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    const record = await adoptRow(request, legacy);
    if (!record || !surelyWaits(record)) return record;
    const billing = unstatedWatcherBilling(request, record.intent);
    const { projectId, worktreeId } = request;
    return billing
      ? saveQueuedBilling(
          requireRepository(),
          { projectId, worktreeId },
          record,
          billing,
        )
      : record;
  };

  const adoptRow = async (
    request: QueuedRequest,
    legacy?: AgentRecovery,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    const repository = requireRepository();
    const { projectId, worktreeId, chatId, userMessageId: messageId } = request;
    const scope = { projectId, worktreeId };
    const unspent = (record: ChatTurnLaunchAttemptRecord): boolean =>
      record.queueEntryId !== undefined &&
      record.state === 'claimed' &&
      record.claim?.host === undefined &&
      record.claim?.consuming === false &&
      !options.queuedExpired?.(record.attemptRef) &&
      !inFlight.has(record.attemptRef);
    const canReplace = (record: ChatTurnLaunchAttemptRecord): boolean =>
      unspent(record) && record.stopRequestId === undefined;
    const endStopped = async (
      record: ChatTurnLaunchAttemptRecord | undefined,
    ): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
      record && unspent(record) && !canReplace(record)
        ? ((await endStoppedClaim(repository, scope, record)) ?? record)
        : record;
    const found = await endStopped(
      (await readAttempts(repository, scope)).forMessage(chatId, messageId),
    );
    if (legacy && found) return undefined;
    const retired = retiredChatScopeReason(projectId, worktreeId) ?? undefined;
    if (
      retired !== undefined &&
      found?.queueEntryId !== undefined &&
      (found.state === 'parked' || (found.state === 'admitted' && !found.claim))
    ) {
      await endWaiting(
        repository,
        scope,
        found,
        found.queueEntryId,
        false,
        retired,
      );
      return (await readAttempts(repository, scope)).forMessage(
        chatId,
        messageId,
      );
    }
    if (
      options.mainHosted?.offersServed &&
      found?.queueEntryId !== undefined &&
      rowIsAgents(request) &&
      !request.remoteInput &&
      recordedRevision(found.attemptRef) === undefined &&
      waitsUnmarked(found) &&
      !preflights.has(found.attemptRef) &&
      !inFlight.has(found.attemptRef)
    ) {
      await endWaiting(repository, scope, found, found.queueEntryId, true);
      return (await readAttempts(repository, scope)).forMessage(
        chatId,
        messageId,
      );
    }
    if (
      options.mainHosted &&
      found?.queueEntryId !== undefined &&
      (found.queuedBehindHost ||
        (!!request.watcherFired &&
          !watcherSent(request) &&
          !preflights.has(found.attemptRef) &&
          !inFlight.has(found.attemptRef))) &&
      surelyWaits(found) &&
      needsMainsChecks(request) &&
      !mainChecksAtClaim(request)
    ) {
      const guard = options.mainHosted.offersServed && rowIsAgents(request);
      const ended = await endWaiting(
        repository,
        scope,
        found,
        found.queueEntryId,
        guard,
      );
      if (guard && ended !== 'ended') return undefined;
      return (await readAttempts(repository, scope)).forMessage(
        chatId,
        messageId,
      );
    }
    const wantsMainsChecks =
      options.mainHosted?.offersServed === true &&
      needsMainsChecks(request, rowRootId(found)) &&
      mainChecksAtClaim(request) &&
      !found?.agentSend &&
      !found?.agentSent;
    const botHere =
      found !== undefined &&
      (await runsBotHere(repository, scope, found, request));
    const senderForMain = wantsMainsChecks && !botHere;
    const endUnchecked = async (
      record: ChatTurnLaunchAttemptRecord,
    ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
      if (
        !botHere ||
        !wantsMainsChecks ||
        onlyAWatcherSent(request) ||
        options.approvalRevision === undefined ||
        recordedRevision(record.attemptRef) !== undefined ||
        record.queueEntryId === undefined ||
        !waitsUnmarked(record)
      )
        return record;
      await endWaiting(repository, scope, record, record.queueEntryId);
      return (await readAttempts(repository, scope)).forMessage(
        chatId,
        messageId,
      );
    };
    if (found && botHere && !canReplace(found)) return endUnchecked(found);
    if (found && !canReplace(found))
      return senderForMain &&
        options.approvalRevision !== undefined &&
        (isBotProjectId(projectId) ||
          recordedRevision(found.attemptRef) === undefined) &&
        waitsUnmarked(found) &&
        (await markQueuedForMain(repository, scope, found))
        ? (await readAttempts(repository, scope)).forMessage(chatId, messageId)
        : found;
    const inChat = await repository.hasMessage(scope, chatId, messageId);
    const cwdRootId =
      found || retired !== undefined
        ? undefined
        : isWorkflowAssistantProject(scope.projectId)
          ? WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX + scope.worktreeId
          : await Promise.resolve(
              options.fileRoots?.voiceRoot?.(scope, queuedRepoId(request)),
            ).catch(() => null);
    let adopted: ChatTurnLaunchAttemptRecord | undefined;
    await repository.transactWith(
      scope,
      async (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const newest = view?.forMessage(chatId, messageId);
        adopted = newest;
        const row = current.runtimeByChatId[chatId]?.queuedMessages?.find(
          (each) => each.request.userMessageId === messageId,
        );
        if (retired !== undefined && inChat && !newest && !row)
          return ranBefore(current, chatId, messageId)
            ? []
            : [
                ...options.endTurn(
                  current,
                  chatId,
                  messageId,
                  'failed',
                  undefined,
                  retired,
                ),
              ];
        if (
          !view ||
          !row ||
          newest?.attemptRef !== found?.attemptRef ||
          (newest && (!canReplace(newest) || newest.queueEntryId !== row.id))
        )
          return [];
        const key: DaemonChatTurnAttemptKey = {
          scope,
          chatId,
          messageId,
          eventNamespace: newest?.eventNamespace ?? 'initial',
          admissionGeneration: view.nextGeneration(),
        };
        const fresh = {
          attemptRef: randomUUID(),
          admissionGeneration: key.admissionGeneration,
          chatId,
          messageId,
          eventNamespace: key.eventNamespace,
          queueEntryId: row.id,
          ...pinnedConnectionOf(row),
          ...((newest?.queueRowEdited || (row.revision ?? 1) > 1) && {
            queueRowEdited: true as const,
          }),
        };
        if (newest) {
          view.put({
            ...newest,
            state: 'stopped',
            reason: 'stopped_before_handoff',
          });
        }
        if (newest && retired === undefined) {
          adopted = view.put({
            ...fresh,
            attemptRef: inheritRevision(newest.attemptRef),
            state: 'admitted',
            ...carriedAttemptFields(newest),
            ...((newest.queuedBehindHost || senderForMain) && {
              queuedBehindHost: 'electron_main' as const,
            }),
          });
          return [];
        }
        if (inChat && !newest && retired === undefined) return [];
        const chat = current.tabsFile.tabs.find(({ id }) => id === chatId);
        const oldRefusal =
          chat && chat.kind !== 'file'
            ? oldRowRefusal(row.request, chat, scope)
            : undefined;
        const read =
          cwdRootId && !oldRefusal
            ? queuedRowLaunch(row.request, cwdRootId)
            : undefined;
        const launch =
          read?.forMain === 'files' &&
          isWorkflowAssistantProject(scope.projectId)
            ? { intent: read.intent }
            : read;
        if (
          launch &&
          (!launch.forMain ||
            (options.mainHosted?.offersServed &&
              (launch.forMain !== 'sender' ||
                mainChecksAtClaim(row.request))) ||
            (options.mainHosted && launch.forMain === 'files'))
        ) {
          adopted = view.put({
            ...fresh,
            state: 'admitted',
            intent:
              chat && chat.kind !== 'file' && savedByOldApp(row.request)
                ? withBilling(
                    withTools(
                      launch.intent,
                      chatLoadsMoreTools(row.request, chat),
                    ),
                    oldRowBilling(row.request, chat),
                  )
                : launch.intent,
            ...(row.request.quickTurn === true && {
              quickTurn: true as const,
            }),
            ...(launch.hiddenContext && {
              hiddenContext: launch.hiddenContext,
            }),
            ...launch.automation,
            ...(launch.forMain &&
              options.mainHosted?.offersServed && {
                queuedBehindHost: 'electron_main' as const,
              }),
          });
          return [];
        }
        if (
          retired === undefined &&
          options.mainHosted?.offersServed &&
          (rowIsAgents(request) || rowIsAgents(row.request)) &&
          !(await stillWaitingAgent(
            current,
            view,
            scope,
            { ...fresh, state: 'admitted' },
            legacy ?? { rowId: row.id, legacy: true },
          ))
        )
          return [];
        adopted = view.put({
          ...fresh,
          state: 'rejected',
          reason: 'harness_unavailable',
        });
        return [
          ...failedRowMutations(
            current,
            key,
            adopted,
            row.id,
            foregroundOwnedByOther(
              current,
              { scope, chatId, messageId },
              adopted,
            ),
            retired ??
              oldRefusal ??
              (needsMainsChecks(row.request) && options.mainHosted
                ? QUEUED_FOR_MAIN_UNSERVED
                : cwdRootId && !read && savedByOldApp(row.request)
                  ? OLD_ROW_SETTINGS
                  : undefined),
          ),
          ...unopenedInputMutations(
            current,
            chatId,
            messageId,
            (options.now ?? Date.now)(),
          ),
        ];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-adopt:${messageId}:${randomUUID()}`,
        chatIds: [chatId],
      },
    );
    if (found && adopted && adopted.attemptRef !== found.attemptRef)
      dropInherited(found.attemptRef);
    const settled = await endStopped(adopted);
    return settled && endUnchecked(settled);
  };

  const stillWaitingAgent = async (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    view: ChatTurnLaunchAttemptsView,
    scope: LaunchInput['scope'],
    record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
    recovery: AgentRecovery,
  ): Promise<boolean> => {
    const owner = options.agentRecovery;
    const row = queuedRowForAttempt(current, scope, record);
    const tab = current.tabsFile.tabs.find((t) => t.id === record.chatId);
    if (
      !owner ||
      !row ||
      !tab ||
      tab.kind === 'file' ||
      tab.staleSessionDetected !== undefined ||
      tab.aiCreditsNoBillingSource !== undefined ||
      row.request.remoteInput ||
      row.authenticationAttemptId !== undefined ||
      !rowIsAgents(row.request) ||
      row.id !== recovery.rowId ||
      current.runtimeByChatId[record.chatId]?.status === 'cancelled'
    )
      return false;
    const held = await senderRowHeld(
      {
        dataRoot: owner.dataRoot,
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      },
      current,
      tab,
      row.request,
      owner.now(),
      true,
    );
    const waiting =
      owner.subscribed() &&
      surelyWaits(record) &&
      !!record.queuedBehindHost === !!recovery.marked &&
      recordedRevision(record.attemptRef) === undefined &&
      view.forMessage(record.chatId, record.messageId)?.attemptRef ===
        (recovery.legacy ? undefined : record.attemptRef) &&
      !view
        .toLedger()
        .records.some(
          (other) =>
            other.chatId === record.chatId &&
            other.messageId === record.messageId &&
            other.attemptRef !== record.attemptRef &&
            (other.state === 'claimed' || other.state === 'accepted'),
        ) &&
      !preflights.has(record.attemptRef) &&
      !inFlight.has(record.attemptRef) &&
      !foregroundOwnedByOther(current, { scope, ...record }, record);
    if (waiting && held) recovery.held = true;
    return waiting && !held;
  };

  const ownStartRuns = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    view: ChatTurnLaunchAttemptsView,
    key: DaemonChatTurnAttemptKey,
    record: ChatTurnLaunchAttemptRecord,
  ): boolean => {
    const runtime = current.runtimeByChatId[key.chatId];
    const own = record.claim?.turnRunId;
    return (
      view.forMessage(record.chatId, record.messageId) !== record ||
      (own !== undefined &&
        [
          options.wakeBlocker?.(key)?.turnId,
          options.foregroundBlocker?.(key)?.turnId,
          runtime?.turn?.current?.id,
        ].includes(own)) ||
      (runtime?.status !== undefined &&
        LIVE_STATUSES.has(runtime.status) &&
        runtime.activeTurn?.userMessageId === record.messageId)
    );
  };

  const waitsUnchanged = (
    current: ChatState,
    view: ChatTurnLaunchAttemptsView,
    record: ChatTurnLaunchAttemptRecord,
    found: ChatTurnLaunchAttemptRecord,
    rowId: string,
  ): boolean => {
    const row = current.runtimeByChatId[record.chatId]?.queuedMessages?.find(
      ({ id }) => id === rowId,
    );
    return (
      row !== undefined &&
      (row.revision ?? 1) === 1 &&
      row.request.userMessageId === record.messageId &&
      record.queueEntryId === rowId &&
      !record.queueRowEdited &&
      record.scheduledRun?.runId === found.scheduledRun?.runId &&
      view.forMessage(record.chatId, record.messageId) === record
    );
  };

  const isStopped = (current: ChatState, chatId: string): boolean =>
    current.runtimeByChatId[chatId]?.status === 'cancelled';

  const retireParked = async (
    repository: ChatStateV2Repository,
    key: DaemonChatTurnAttemptKey,
    attemptRef: string,
    queueEntryId: string,
    reason: PolicyRefusal,
    shown?: string,
    recoveringAgent?: AgentRecovery,
    canceled?: ChatTurnLaunchAttemptRecord,
    holdsFence = false,
  ): Promise<
    | { kind: 'settled' | 'blocked'; record: ChatTurnLaunchAttemptRecord }
    | undefined
  > => {
    let outcome:
      | { kind: 'settled' | 'blocked'; record: ChatTurnLaunchAttemptRecord }
      | undefined;
    await repository.transactWith(
      key.scope,
      async (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const r = view?.find(attemptRef);
        if (!view || r?.state !== 'parked') return [];
        if (
          recoveringAgent &&
          (r.queueEntryId !== queueEntryId ||
            !(await stillWaitingAgent(
              current,
              view,
              key.scope,
              r,
              recoveringAgent,
            )))
        )
          return [];
        const rt = current.runtimeByChatId[key.chatId];
        const blocked =
          options.wakeBlocker?.(key) !== undefined ||
          options.foregroundBlocker?.(key) !== undefined ||
          rt?.turn?.current !== undefined ||
          (rt?.status !== undefined && LIVE_STATUSES.has(rt.status));
        if (
          canceled
            ? !waitsUnchanged(current, view, r, canceled, queueEntryId) ||
              ownStartRuns(current, view, key, r)
            : blocked
        ) {
          outcome = { kind: 'blocked', record: r };
          return [];
        }
        outcome = {
          kind: 'settled',
          record: view.put({ ...r, state: 'rejected', reason }),
        };
        return [
          ...failedRowMutations(
            current,
            key,
            r,
            r.queueEntryId ?? queueEntryId,
            canceled
              ? foregroundOwnedByOther(
                  current,
                  key,
                  r,
                  isStopped(current, key.chatId),
                )
              : undefined,
            shown,
          ),
          ...(neverOpenedInMain(r)
            ? unopenedInputMutations(
                current,
                key.chatId,
                key.messageId,
                (options.now ?? Date.now)(),
              )
            : []),
        ];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-launch:${attemptRef}:${randomUUID()}`,
        messageAnchor: { messageId: key.messageId },
        chatIds: [key.chatId],
        ...(holdsFence && { allowDuringScopeDeletion: true }),
      },
    );
    if (outcome?.kind === 'settled') forgetAdmitted(attemptRef);
    return outcome;
  };

  const promptFromAgent = async (
    repository: ChatStateV2Repository,
    input: LaunchInput,
  ): Promise<boolean> => {
    const state = await repository
      .getState(input.scope, { chatIds: [input.chatId] })
      .catch(() => undefined);
    const tab = state?.tabsFile.tabs.find(({ id }) => id === input.chatId);
    const prompt =
      tab && tab.kind !== 'file'
        ? tab.messages.find(({ id }) => id === input.messageId)
        : undefined;
    return Boolean(prompt?.agentSent);
  };

  const endStoppedClaim = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    claimed: ChatTurnLaunchAttemptRecord,
    unsentStop?: string,
    missingSession?: string,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    const stopped = await transition(
      repository,
      { scope, ...claimed },
      (record) => {
        const stopRequestId = record.stopRequestId ?? unsentStop;
        return record.state === 'claimed' && stopRequestId !== undefined
          ? {
              ...record,
              state: 'stopped',
              reason: 'stopped_before_handoff',
              stopRequestId,
              ...(unsentStop !== undefined &&
                record.claim && {
                  claim: { ...record.claim, consuming: false },
                }),
            }
          : undefined;
      },
      'cancelled',
      undefined,
      claimed.queueEntryId,
      missingSession,
      undefined,
      undefined,
      undefined,
      true,
    );
    if (stopped) tally.stopped += 1;
    return stopped;
  };

  const stopOfRetry = ({
    attemptRef,
    retry,
  }: LaunchInput): string | undefined =>
    retry &&
    (handingOff.get(attemptRef)?.stopRequestId ??
      (retry.stoppedByPerson?.() ? `chat-stop:${attemptRef}` : undefined));

  const parkClaimed = async (
    ...parked: Parameters<typeof parkUnlessRefused>
  ): Promise<DaemonChatTurnLaunchResult> => {
    const result = await parkUnlessRefused(...parked);
    if (!result) throw uncomposed('This attempt may not be parked.');
    return result;
  };

  const parkUnlessRefused = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    claimed: ChatTurnLaunchAttemptRecord,
    blockingTurnId: string,
    intent?: CoreChatTurnLaunchIntent,
    payerOf?: (
      current: ChatState,
      view: ChatTurnLaunchAttemptsView,
    ) => ChatTurnLaunchAttemptRecord['queuedPayer'],
  ): Promise<DaemonChatTurnLaunchResult | undefined> => {
    const handBack = options.handBack;
    if (!handBack)
      throw uncomposed('Parking a launch attempt is not composed.');
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    let refused = false;
    let withoutPayer = false;
    await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(claimed.attemptRef);
        if (
          !view ||
          record?.state !== 'claimed' ||
          record.stopRequestId !== undefined ||
          record.admissionGeneration !== claimed.admissionGeneration ||
          record.claim?.turnRunId !== claimed.claim?.turnRunId ||
          (record.queueEntryId &&
            view.forMessage(record.chatId, record.messageId) !== record) ||
          options.queuedExpired?.(claimed.attemptRef)
        )
          return [];
        const queuedPayer = payerOf?.(current, view);
        if (payerOf && !queuedPayer) {
          withoutPayer = true;
          return [];
        }
        const back = handBack(current, record, scope);
        if (!back) {
          refused = true;
          return [];
        }
        const parked = {
          ...record,
          ...(queuedPayer && { queuedPayer }),
          state: 'parked' as const,
          ...(intent && { intent }),
          ...parkedWhileUnstopped(
            record,
            current.runtimeByChatId[record.chatId],
            view,
          ),
          queueEntryId: back.queueEntryId,
          blockingTurnId,
        };
        staged = view.put({
          ...parked,
          queueRevision: view.put({ ...parked, queueRevision: 0 }).revision,
        });
        return [...back.mutations];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-park:${claimed.attemptRef}:${randomUUID()}`,
        messageAnchor: { messageId: claimed.messageId },
        chatIds: [claimed.chatId],
      },
    );
    if (withoutPayer) return undefined;
    if (refused) throw uncomposed('This attempt has no queue row to park.');
    if (staged) tally.parked += 1;
    const record =
      staged ??
      (await endStoppedClaim(repository, scope, claimed)) ??
      (await readAttempts(repository, scope)).find(claimed.attemptRef);
    if (!record) throw chatTurnLaunchRefused('receipt_spent');
    return disposition(record);
  };

  const remint = (
    view: ChatTurnLaunchAttemptsView,
    spent: ChatTurnLaunchAttemptRecord,
    approvalMoved = false,
  ): ChatTurnLaunchAttemptRecord => {
    const attemptRef = approvalMoved
      ? localRef()
      : inheritRevision(spent.attemptRef);
    return view.put({
      attemptRef,
      admissionGeneration: view.nextGeneration(),
      chatId: spent.chatId,
      messageId: spent.messageId,
      eventNamespace: spent.eventNamespace,
      state: 'admitted',
      ...(spent.queueEntryId && { queueEntryId: spent.queueEntryId }),
      ...carriedAttemptFields(spent),
      ...(isMains(spent) && {
        queuedBehindHost: 'electron_main' as const,
      }),
      ...(spent.queueRowEdited && { queueRowEdited: true as const }),
    });
  };

  const withKnownMode = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    record: ChatTurnLaunchAttemptRecord,
  ): ChatTurnLaunchAttemptRecord => {
    const tab = current.tabsFile.tabs.find(({ id }) => id === record.chatId);
    if (tab?.approvalMode !== undefined || !record.intent) return record;
    return { ...record, intent: intentInAsk(record.intent) };
  };

  const recordRevisionAtCommit = (
    transaction: ChatStateTransactionContext,
    attemptRef: string,
    chat: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
  ): void => {
    const record = (): void =>
      recordAdmittedRevision(
        attemptRef,
        options.approvalRevision?.(chat),
        sampleScopeOf(chat),
      );
    if (transaction.afterApprovalStateMarks)
      transaction.afterApprovalStateMarks(record);
    else record();
  };

  const returnToQueue = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    claimed: ChatTurnLaunchAttemptRecord,
    row: DaemonChatQueuedRow | undefined,
    {
      expired,
      onlyUnconsumed = false,
      approvalMoved = false,
    }: {
      readonly expired?: () => boolean;
      readonly onlyUnconsumed?: boolean;
      readonly approvalMoved?: boolean;
    } = {},
  ): Promise<boolean | ChatTurnLaunchAttemptRecord> => {
    let returned = false;
    if (!(await readAttempts(repository, scope)).find(claimed.attemptRef))
      return false;
    await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        if (expired?.() || options.queuedExpired?.(claimed.attemptRef))
          return [];
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(claimed.attemptRef);
        if (
          !view ||
          record?.state !== 'claimed' ||
          record.admissionGeneration !== claimed.admissionGeneration ||
          record.claim?.turnRunId !== claimed.claim?.turnRunId ||
          record.claim?.quitRecorded ||
          record.stopRequestId !== undefined ||
          record.claim?.turnRunId !== claimed.claim?.turnRunId ||
          record.admissionGeneration !== claimed.admissionGeneration ||
          view.forMessage(record.chatId, record.messageId) !== record ||
          (onlyUnconsumed && record.claim?.consuming !== false)
        )
          return [];
        const mutations = returnedQueueRowMutations(
          current,
          record,
          row,
          onlyUnconsumed,
        );
        if (!mutations) return [];
        const spent = view.put({
          ...record,
          withdrawnBeforeConsume: true,
          state: 'stopped',
          reason: 'stopped_before_handoff',
        });
        const next = remint(
          view,
          approvalMoved ? withKnownMode(current, record) : record,
          approvalMoved,
        );
        view.put({ ...spent, requeuedAs: next.attemptRef });
        if (approvalMoved) {
          recordRevisionAtCommit(transaction, next.attemptRef, {
            ...scope,
            chatId: claimed.chatId,
          });
        }
        returned = true;
        return [
          ...mutations,
          ...restoreTurnLatch(
            current,
            record.chatId,
            record.priorRemoteTurnLatch,
          ),
        ];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-return:${claimed.attemptRef}:${randomUUID()}`,
        messageAnchor: { messageId: claimed.messageId },
        chatIds: [claimed.chatId],
      },
    );
    if (returned) dropInherited(claimed.attemptRef);
    return (
      returned || ((await endStoppedClaim(repository, scope, claimed)) ?? false)
    );
  };

  const leftConsuming = (record: ChatTurnLaunchAttemptRecord): boolean =>
    record.state === 'claimed' &&
    record.queueEntryId !== undefined &&
    record.claim?.host === undefined &&
    record.claim?.consuming === true &&
    !started.has(record.attemptRef) &&
    !inFlight.has(record.attemptRef);

  const mayStillRun = new Set<string>();
  const retireUnconfirmed = (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
    source: 'restart' | 'worker-end',
    consumed?: readonly PendingInstruction[],
  ): ReturnType<typeof transition> =>
    transition(
      repository,
      { scope, ...record },
      (latest, current, view) =>
        latest.state === 'claimed' &&
        !(source === 'worker-end' && options.closing?.()) &&
        latest.claim?.consuming === true &&
        latest.claim.host === undefined &&
        latest.claim.turnRunId === record.claim?.turnRunId &&
        latest.admissionGeneration === record.admissionGeneration &&
        latest.queueEntryId === record.queueEntryId &&
        view.forMessage(record.chatId, record.messageId) === latest &&
        (source === 'worker-end'
          ? !current.runtimeByChatId[record.chatId]?.queuedMessages?.some(
              (row) => row.id === record.queueEntryId,
            ) || queuedRowForAttempt(current, scope, latest)
          : leftConsuming(latest) &&
            queuedRowForAttempt(current, scope, latest))
          ? { ...latest, state: 'rejected', reason: 'delivery_unconfirmed' }
          : undefined,
      source,
      undefined,
      undefined,
      undefined,
      mayStillRun.delete(record.attemptRef)
        ? AGENT_START_MAY_STILL_RUN
        : UNCONFIRMED_INPUT_REASON,
      undefined,
      consumed,
    );

  const restoreQueue = async (
    scope: LaunchInput['scope'],
    only?: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, unknown>> => {
    const repository = requireRepository();
    const { tabsFile } = await repository.getState(
      scope,
      { chatIds: [] },
      { initializeIfMissing: false },
    );
    if (tabsFile.tabs.length === 0) return new Map();
    const view = await readAttempts(repository, scope);
    const records = view
      .toLedger()
      .records.filter((record) => !only || only.has(record.chatId));
    const index = records.some(leftConsuming)
      ? await repository.getState(scope, { chatIds: [] })
      : undefined;
    const failed = new Map<string, unknown>();
    for (const chatId of fencedChatsOf(repository, scope))
      failed.set(chatId, chatRecoveryPendingError());
    for (const record of records) {
      if (failed.has(record.chatId)) continue;
      try {
        if (
          record.state === 'claimed' &&
          record.claim?.consuming === false &&
          !inFlight.has(record.attemptRef)
        )
          await returnToQueue(
            repository,
            scope,
            record,
            takenRowOf(record, scope),
            { onlyUnconsumed: true },
          );
        else if (
          index &&
          leftConsuming(record) &&
          view.forMessage(record.chatId, record.messageId) === record
        ) {
          if (queuedRowForAttempt(index, scope, record))
            await retireUnconfirmed(repository, scope, record, 'restart');
          else if (
            runningMessageId(index.runtimeByChatId[record.chatId]) ===
            record.messageId
          )
            throw new Error('The previous turn is still running.');
        }
      } catch (error) {
        failed.set(record.chatId, chatRecoveryPendingError(error));
      }
    }
    return failed;
  };

  const drainParked = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    parked: ChatTurnLaunchAttemptRecord,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    await repository.transactWith(
      scope,
      (_current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const newest = view?.forMessage(parked.chatId, parked.messageId);
        if (
          !view ||
          newest?.attemptRef !== parked.attemptRef ||
          newest.state !== 'parked'
        )
          return [];
        staged = remint(view, newest);
        return [];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-drain:${parked.attemptRef}:${randomUUID()}`,
        chatIds: [parked.chatId],
      },
    );
    if (staged) dropInherited(parked.attemptRef);
    return (
      staged ??
      (await readAttempts(repository, scope)).forMessage(
        parked.chatId,
        parked.messageId,
      )
    );
  };

  const settle = async (
    repository: ChatStateV2Repository,
    input: LaunchInput & {
      readonly queuedWorker?: boolean;
      readonly refusedRunId?: string;
    },
    state: 'accepted' | 'accept_failed' | 'rejected' | 'stopped',
    reason?: CoreChatTurnLaunchRefusal,
    foregroundHeld?: boolean,
    missingSession?: string,
    dropQueueEntryId?: string,
    consumed?: readonly PendingInstruction[],
    shown?: string,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const stopRequestId = state === 'rejected' ? stopOfRetry(input) : undefined;
    if (stopRequestId !== undefined) {
      const claimed = (await readAttempts(repository, input.scope)).find(
        input.attemptRef,
      );
      const stopped =
        claimed &&
        (await endStoppedClaim(
          repository,
          input.scope,
          claimed,
          stopRequestId,
          missingSession,
        ));
      if (stopped) return disposition(stopped);
    }
    if (state === 'rejected' && options.closing?.()) {
      const left = (await readAttempts(repository, input.scope)).find(
        input.attemptRef,
      );
      if (!left) throw chatTurnLaunchRefused('receipt_spent');
      return disposition(left);
    }
    const stagedPrompt =
      state === 'rejected' &&
      input.opening?.stagedPrompt &&
      !NOT_THIS_CLAIMS_END.has(reason)
        ? await writableStagedPrompt(
            input,
            (await readAttempts(repository, input.scope)).find(
              input.attemptRef,
            ),
          )
        : undefined;
    const write = (
      target: ChatStateV2Repository,
    ): ReturnType<typeof transition> =>
      transition(
        target,
        input,
        (record) =>
          record.state === 'claimed' &&
          (!input.refusedRunId ||
            (record.claim?.turnRunId === input.refusedRunId &&
              record.admissionGeneration === input.admissionGeneration)) &&
          !(state === 'rejected' && !input.host && options.closing?.()) &&
          (state !== 'rejected' || record.stopRequestId === undefined)
            ? {
                ...record,
                state,
                ...(state === 'accepted' && { intent: input.intent }),
                ...(reason && { reason }),
              }
            : undefined,
        state === 'rejected'
          ? 'failed'
          : state === 'stopped'
            ? 'cancelled'
            : undefined,
        foregroundHeld,
        dropQueueEntryId,
        missingSession,
        shown,
        stagedPrompt,
        state === 'accepted' ? consumed : undefined,
      );
    const settled =
      state === 'rejected' && input.queuedWorker
        ? await untilWritten(write)
        : await write(repository).catch(async (error: unknown) => {
            if (stagedPrompt && refusalReason(error) === 'pairing_revoked') {
              const open = (await readAttempts(repository, input.scope)).find(
                input.attemptRef,
              );
              if (
                open?.state === 'claimed' &&
                open.claim?.host === 'electron_main'
              )
                options.mainHosted?.endUnsavedRefusal(input.scope, open);
            }
            throw error;
          });
    if (settled && (state === 'rejected' || state === 'stopped'))
      countRefused(reason);
    if (settled && state === 'stopped') tally.stopped += 1;
    const left =
      settled ??
      (await readAttempts(repository, input.scope)).find(input.attemptRef);
    const record =
      (!settled &&
        left &&
        (await endStoppedClaim(repository, input.scope, left))) ||
      left;
    if (!record) throw chatTurnLaunchRefused('receipt_spent');
    return disposition(record);
  };

  const untilWritten = async <T>(
    write: (repository: ChatStateV2Repository) => Promise<T>,
    removed?: AbortSignal,
  ): Promise<T> => {
    for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, 15_000)) {
      removed?.throwIfAborted();
      const repository = requireRepository();
      try {
        return await write(repository);
      } catch {
        await new Promise<void>((resolve) => {
          removed?.throwIfAborted();
          const wake = (): void => {
            clearTimeout(timer);
            removed?.removeEventListener('abort', wake);
            resolve();
          };
          const timer = setTimeout(wake, delayMs);
          timer.unref?.();
          removed?.addEventListener('abort', wake, { once: true });
        });
      }
    }
  };

  const retireAfterWorkerEnd = async (
    { scope, queueDispatch }: LaunchInput,
    claimed: ChatTurnLaunchAttemptRecord,
    workerEnd: Promise<void>,
    consumed: readonly PendingInstruction[],
  ): Promise<void> => {
    await workerEnd;
    await untilWritten(async (repository) => {
      if (options.closing?.()) return;
      const retire = (): Promise<void> =>
        exclusive(claimed.attemptRef, async () => {
          if (!(await readAttempts(repository, scope)).find(claimed.attemptRef))
            return;
          const retired = await retireUnconfirmed(
            repository,
            scope,
            claimed,
            'worker-end',
            consumed,
          );
          runEnds.tell(scope, retired);
        });
      if (options.admitScope) await options.admitScope(scope, retire);
      else await retire();
    });
    if (!options.closing?.()) queueDispatch?.onUnconfirmedEnd();
  };

  const cancelUnstarted = async (
    repository: ChatStateV2Repository,
    input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId' | 'attemptRef'>,
    state: 'admitted' | 'claimed',
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    const stopped = await transition(
      repository,
      input,
      (record) =>
        record.state === state &&
        record.chatId === input.chatId &&
        record.messageId === input.messageId &&
        (state === 'claimed'
          ? !!record.claim
          : !record.claim && !record.queueEntryId)
          ? { ...record, state: 'stopped', reason: 'stopped_before_handoff' }
          : undefined,
      'cancelled',
    );
    if (stopped) tally.stopped += 1;
    return stopped;
  };

  const endRefusedAttempt = async (
    repository: ChatStateV2Repository,
    input: Parameters<typeof cancelUnstarted>[1],
    record: ChatTurnLaunchAttemptRecord,
  ): Promise<boolean> => {
    const { mainHosted, admitScope } = options;
    if (!mainHosted || !isTakenMessage(record))
      return (
        (await cancelUnstarted(
          repository,
          input,
          record.state === 'claimed' ? 'claimed' : 'admitted',
        )) !== undefined
      );
    await mainHosted.endRefused(repository, input.scope, record, (end) =>
      admitScope ? admitScope(input.scope, end) : end(),
    );
    return true;
  };

  type Withdrawal = Pick<
    LaunchInput,
    'scope' | 'chatId' | 'messageId' | 'attemptRef'
  >;
  const withdrawalKey = (input: Withdrawal): string =>
    JSON.stringify([
      input.scope.projectId,
      input.chatId,
      input.messageId,
      input.attemptRef,
    ]);
  type PendingWithdrawal = {
    splitOnly: boolean;
    keepsText?: true;
    directory?: string;
    removed: AbortController;
    targets: Set<string>;
  };
  const withdrawing = new Map<string, PendingWithdrawal>();
  const uncertain = new Map<string, Set<string>>();
  let uncertainTargets = 0;
  let refuseUnbound = false;
  const blockUnverified = (key: string, worktreeId: string): void => {
    const targets = uncertain.get(key) ?? new Set<string>();
    if (targets.has(worktreeId)) return;
    if (uncertainTargets >= ADMITTED_REVISIONS_MAX) {
      refuseUnbound = true;
      return;
    }
    targets.add(worktreeId);
    uncertain.set(key, targets);
    uncertainTargets++;
  };
  const forgetUnverified = (key: string): void => {
    uncertainTargets -= uncertain.get(key)?.size ?? 0;
    uncertain.delete(key);
  };
  const matchesTarget = (
    targets: ReadonlySet<string>,
    scope: Withdrawal['scope'],
    keys: ReturnType<typeof worktreeKeys>,
  ): boolean =>
    targets.has(scope.worktreeId) ||
    !!(keys && (targets.has(keys.worktreeId) || targets.has(keys.storageKey)));
  const scopeRemoved = (storageDirectory: string): void => {
    for (const [key, pending] of withdrawing) {
      if (pending.directory !== storageDirectory) continue;
      withdrawing.delete(key);
      forgetUnverified(key);
      pending.removed.abort();
    }
    for (const [ref, binding] of started)
      if (binding.storageDirectory === storageDirectory) started.delete(ref);
    for (const runs of [declinedRuns, unsavedRuns])
      for (const [runId, directory] of runs)
        if (directory === storageDirectory) runs.delete(runId);
  };
  const isWithdrawing = (input: Withdrawal): boolean =>
    (refuseUnbound && !started.has(input.attemptRef)) ||
    withdrawing.has(withdrawalKey(input)) ||
    uncertain.has(withdrawalKey(input));
  const withdrawAdmitted = async (
    input: Withdrawal,
    reason?: 'split_locked',
    claimedRun?: string,
  ): Promise<void> => {
    const { projectId, worktreeId } = input.scope;
    const binding = started.get(input.attemptRef);
    if (
      binding &&
      (binding.scope.projectId !== projectId ||
        binding.chatId !== input.chatId ||
        binding.messageId !== input.messageId ||
        (binding.keys &&
          worktreeId !== binding.keys.worktreeId &&
          worktreeId !== binding.keys.storageKey))
    )
      return;
    const key = withdrawalKey(input);
    const active = withdrawing.get(key);
    if (active) {
      if (binding) active.targets.add(worktreeId);
      else if (!reason) blockUnverified(key, worktreeId);
      if (!reason && (binding || active.targets.has(worktreeId)))
        active.splitOnly = false;
      return;
    }
    const pending: PendingWithdrawal = {
      splitOnly: reason === 'split_locked',
      ...(binding?.storageDirectory && { directory: binding.storageDirectory }),
      removed: new AbortController(),
      targets: new Set([worktreeId]),
    };
    withdrawing.set(key, pending);
    const source = binding?.scope ?? input.scope;
    let captured = binding?.keys;
    let verified = binding?.storageDirectory !== undefined;
    const write = async (repository: ChatStateV2Repository): Promise<void> => {
      if (
        captured ||
        (classifyChatScopeProject(projectId) === 'workspace' &&
          options.chatScopeWithoutWorktreeRows(projectId, source.worktreeId) !==
            'cowork')
      ) {
        const keys = worktreeKeys(source);
        if (!keys)
          throw new Error('The chat storage key could not be verified.');
        captured ??= keys;
        if (
          keys.worktreeId !== captured.worktreeId ||
          keys.storageKey !== captured.storageKey ||
          worktreeStorageKey(projectId, source.worktreeId) !==
            captured.storageKey
        )
          throw new Error('The chat storage key changed during cancellation.');
      }
      if (binding && !matchesTarget(pending.targets, source, captured)) {
        withdrawing.delete(key);
        return;
      }
      await runWithCapturedWorktreeKeys(captured, async () => {
        pending.directory ??= resolveDaemonChatStorageDirectory(
          projectId,
          source.worktreeId,
        );
        const scope = { ...source, storageDirectory: pending.directory };
        const record = (await readAttempts(repository, scope)).find(
          input.attemptRef,
        );
        if (
          !pending.removed.signal.aborted &&
          record &&
          (record.state === 'admitted' ||
            (record.state === 'claimed' &&
              claimedRun !== undefined &&
              record.claim?.turnRunId === claimedRun)) &&
          !record.queueEntryId &&
          record.chatId === input.chatId &&
          record.messageId === input.messageId
        ) {
          verified = true;
          if (isTakenMessage(record)) {
            pending.keepsText = true;
            pending.splitOnly = false;
          }
          if (pending.splitOnly) {
            const state = await repository
              .getState(scope, {
                chatIds: [input.chatId],
                messageAnchor: { messageId: input.messageId },
              })
              .catch(() => undefined);
            if (pending.removed.signal.aborted) return;
            const messages = state?.tabsFile.tabs.find(
              (tab) => tab.id === input.chatId,
            )?.messages;
            if (
              pending.splitOnly &&
              !shouldCancelSplitRefusedPrompt(messages ?? [], input.messageId)
            ) {
              withdrawing.delete(key);
              return;
            }
            pending.splitOnly = false;
          }
          await endRefusedAttempt(repository, { ...input, scope }, record);
        }
      });
      if (withdrawing.get(key) !== pending) return;
      withdrawing.delete(key);
      if (verified) forgetUnverified(key);
    };
    await write(requireRepository()).catch(() => {
      if (pending.removed.signal.aborted) return;
      if (!verified) {
        withdrawing.delete(key);
        if (!pending.splitOnly) blockUnverified(key, worktreeId);
        return;
      }
      void untilWritten(write, pending.removed.signal).catch(() => undefined);
    });
  };

  const launchAttempt = async (
    input: LaunchInput,
    claimRace = false,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const { scope, chatId, messageId } = input;
    const entry: Launching = {
      scope,
      chatId,
      messageId,
      desktop: input.desktop !== undefined,
      active: true,
    };
    launching.add(entry);
    const begun: { start?: Start; leavePlace?: () => void } = {};
    let launched: DaemonChatTurnLaunchResult | undefined;
    try {
      const unlock = await acquirePreflight(input.attemptRef);
      try {
        launched = await launchAttemptBody(
          input,
          claimRace,
          unlock,
          (start) => {
            begun.start = beginStart(input, start);
            return begun.start;
          },
          (turnRunId) => {
            entry.turnRunId = turnRunId;
          },
          (leavePlace) => {
            begun.leavePlace = leavePlace;
          },
        );
        if (launched.disposition !== 'outcome_unknown' && !entry.desktop)
          delete entry.turnRunId;
        if (launched.disposition === 'parked')
          facts.credentialUnused?.(input.attemptRef);
        return launched;
      } catch (error) {
        facts.credentialUnused?.(input.attemptRef);
        await endRefusedDeviceMessage(input, error);
        throw (
          (await endRefusedClaim(input, error).catch(() => undefined)) ?? error
        );
      } finally {
        unlock();
        const { leavePlace } = begun;
        const retirement = retiring.get(input.attemptRef);
        if (leavePlace && retirement)
          void retirement.then(leavePlace, leavePlace);
        else leavePlace?.();
        if (begun.start) {
          endStart(input, begun.start);
          noteLaunchOver(input, launched);
        }
      }
    } finally {
      entry.active = false;
      launchesOf(chatId, messageId);
    }
  };
  const noteLaunchOver = (
    input: LaunchInput,
    launched: DaemonChatTurnLaunchResult | undefined,
  ): void => {
    if (
      input.fromQueue ||
      launched?.disposition === 'accepted' ||
      launched?.disposition === 'main_hosted' ||
      launched?.disposition === 'pending' ||
      launched?.disposition === 'outcome_unknown'
    )
      return;
    const key: DaemonChatTurnAttemptKey = {
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      eventNamespace: 'initial',
      admissionGeneration: input.admissionGeneration,
    };
    const waits = (): boolean =>
      launched?.disposition === 'parked' &&
      Boolean(
        starts.has(chatOf(input)) ||
        options.wakeBlocker?.(key) ||
        options.foregroundBlocker?.(key),
      );
    const chat = { scope: input.scope, chatId: input.chatId };
    if (!waits()) {
      void options.wakeQueue?.(chat, true);
      return;
    }
    void Promise.resolve(options.wakeQueue?.(chat, false)).then(() => {
      if (!waits()) void options.wakeQueue?.(chat, true);
    });
  };
  const launchAttemptBody = async (
    input: LaunchInput,
    claimRace: boolean,
    unlock: () => void,
    begin: (start: Start) => Start,
    onClaim: (turnRunId: string) => void,
    onPlace: (leavePlace: () => void) => void,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const repository = requireRepository();
    const view = await readAttempts(repository, input.scope);
    const record = view.find(input.attemptRef);
    if (
      !record?.claim &&
      fencedChatsOf(repository, input.scope).has(input.chatId)
    )
      throw chatRecoveryPendingError();
    if (!record)
      throw chatTurnLaunchRefused(
        input.admissionGeneration <= view.floor
          ? 'receipt_spent'
          : 'not_admitted',
      );
    if (record.chatId !== input.chatId || record.messageId !== input.messageId)
      throw chatTurnLaunchRefused('not_admitted');
    const saved = view.forMessage(input.chatId, input.messageId);
    if (
      !input.fromQueue &&
      !input.host &&
      saved &&
      saved.queueEntryId === record.queueEntryId &&
      isDaemonQueuedAgentRow(saved, input.scope)
    )
      return isWaitingAgentRow(saved, input.scope)
        ? {
            disposition: 'parked',
            attemptRef: saved.attemptRef,
            admissionGeneration: saved.admissionGeneration,
            turnRunId: input.launchRequestId,
            durableRevision: saved.revision,
            queueEntryId: saved.queueEntryId ?? '',
            blockingTurnId: `queue:${saved.queueEntryId ?? ''}`,
            queueRevision: saved.revision,
          }
        : disposition(saved, input.launchRequestId);
    const agentRow =
      input.fromQueue === true &&
      !input.host &&
      isDaemonQueuedAgentRow(record, input.scope);
    if (
      record.admissionGeneration !== input.admissionGeneration ||
      view.forMessage(input.chatId, input.messageId)?.attemptRef !==
        record.attemptRef
    )
      throw chatTurnLaunchRefused('generation_superseded');
    if (
      (record.agentSend || record.agentSent) &&
      !input.host &&
      !isBotProjectId(input.scope.projectId) &&
      projectAgentOf(input.scope.projectId, record) === undefined &&
      !(input.agentTurn && record.agentSend && !record.stagedTextDigest)
    )
      throw chatTurnLaunchRefused('harness_unavailable');
    if (!input.host && isBotAnswerLaunch(input, options.runsBotTurns))
      throw chatTurnLaunchRefused('host_unavailable');
    if (input.host) refuseMainForPinned(record);
    if (
      record.requiredAccountProxyConnectionId !== undefined &&
      isWorkflowAssistantProject(input.scope.projectId)
    )
      throw chatTurnLaunchRefused('billing_pinned_connection_unserved');
    const opening = input.opening;
    const staged = opening?.stagedPrompt;
    const others = opening?.constituentUserMessageIds ?? [];
    const combined = staged?.watcherFired?.combinedWatchers;
    if (
      (record.stagedTextDigest !== undefined
        ? !input.host ||
          !staged ||
          textDigest(staged.text) !== record.stagedTextDigest ||
          hostAttachmentsDigest(staged.hostAttachments) !==
            record.stagedFilesDigest
        : !!staged ||
          !!opening?.automationStartBanner ||
          (!!record.remoteBridge &&
            !(input.fromQueue && record.queueEntryId) &&
            (!!input.host ||
              !pairedBotSender(input.scope.projectId, record)))) ||
      (combined?.length ?? 1) !== others.length + 1 ||
      new Set([input.messageId, ...others]).size !== others.length + 1 ||
      others.some((id) => id.includes(':') || view.forMessage(input.chatId, id))
    )
      throw chatTurnLaunchRefused('not_admitted');
    if (
      input.scoped
        ? !record.scoped || record.queueEntryId !== undefined
        : record.scoped !== undefined
    )
      throw chatTurnLaunchRefused('not_admitted');
    const digest = chatTurnLaunchIntentDigest(input.intent);
    const pairedRepeat = pairedStagedRepeat(record, input, options.mainHosted);
    const claimDigest = input.host
      ? createHash('sha256')
          .update(stableStringify([digest, input.host, input.opening ?? null]))
          .digest('hex')
      : digest;
    if (record.claim) {
      if (
        !input.host &&
        !record.claim.host &&
        record.queueEntryId !== undefined &&
        record.claim.launchRequestId === `queue:${record.queueEntryId}` &&
        record.claim.intentDigest === claimDigest
      )
        return disposition(record);
      if (record.claim.launchRequestId !== input.launchRequestId)
        throw chatTurnLaunchRefused('receipt_spent', claimStateNamed(record));
      if (
        record.claim.host !== input.host ||
        (record.claim.intentDigest !== claimDigest && !pairedRepeat)
      )
        throw chatTurnLaunchRefused(
          'intent_changed',
          claimStateNamed(record),
          undefined,
          input.host === 'electron_main' &&
            record.state === 'ended' &&
            record.outcome === 'failed' &&
            !record.stopRequestId &&
            !record.queueEntryId &&
            record.promptNotHandedOver,
        );
      if (
        record.claim.host &&
        record.state === 'accepted' &&
        !options.mainHosted?.held(
          { ...input, turnRunId: record.claim.turnRunId },
          input.peerSessionId,
        )
      )
        throw chatTurnLaunchRefused('peer_required', record.state);
      return disposition(record);
    }
    if (record.state === 'stopped')
      throw chatTurnLaunchRefused('stopped_before_handoff', record.state);
    if (!record.queueEntryId && isWithdrawing(input)) {
      const key = withdrawalKey(input);
      const targets = uncertain.get(key);
      if (
        targets &&
        record.state === 'admitted' &&
        !isProbeRoot(input.intent.cwdRootId)
      ) {
        const keys = worktreeKeys(input.scope);
        if (matchesTarget(targets, input.scope, keys)) {
          const stopped = await runWithCapturedWorktreeKeys(keys, async () => {
            const scope = {
              ...input.scope,
              storageDirectory: resolveDaemonChatStorageDirectory(
                input.scope.projectId,
                input.scope.worktreeId,
              ),
            };
            return await endRefusedAttempt(
              repository,
              { ...input, scope },
              record,
            );
          }).catch(() => undefined);
          if (stopped) forgetUnverified(key);
          throw chatTurnLaunchRefused('stopped_before_handoff');
        }
        if (keys) forgetUnverified(key);
      }
      if (isWithdrawing(input))
        throw chatTurnLaunchRefused('stopped_before_handoff');
    }
    const refusedAs =
      input.host && record.stagedTextDigest && record.state === 'rejected'
        ? CORE_CHAT_TURN_LAUNCH_REFUSALS.find((each) => each === record.reason)
        : undefined;
    if (refusedAs)
      throw chatTurnLaunchRefused(refusedAs, undefined, record.promptWritten);
    if (!pairedRepeat && storedIntentMoved(record.intent, digest))
      throw chatTurnLaunchRefused('not_admitted');
    if (record.state !== 'admitted' || claimRace)
      throw chatTurnLaunchRefused('receipt_spent', record.state);
    if (
      input.intent.billing?.from === 'no_composer' &&
      record.intent === undefined
    )
      throw chatTurnLaunchRefused('not_admitted');
    if (record.queueEntryId && input.fromQueue && !input.host) {
      if ((await options.botGate?.admits(input.scope.projectId)) === false)
        throw new DaemonChatTurnWithdrawnError(record.queueEntryId, record);
    } else
      try {
        await options.botGate?.assertAdmits(input.scope.projectId);
      } catch (error) {
        if (!isProbeRoot(input.intent.cwdRootId)) await withdrawAdmitted(input);
        throw error;
      }
    const stagedFiles = hostAttachmentsOf(staged?.hostAttachments);
    if (stagedFiles)
      await assertHostAttachmentPaths(
        options.fileRoots,
        input.scope,
        stagedFiles,
      );
    if (record.queuedBehindHost && input.host !== record.queuedBehindHost) {
      if (input.fromQueue && !input.host)
        await assertStatedChoice(repository, input);
      throw new ChatTurnWaitsForMainError();
    }
    let oldTools: boolean | undefined;
    let oldPlan: boolean | undefined;
    let oldBilling: { readonly billing?: CoreChatTurnBilling } | undefined;
    let wakeUpPayer: ReturnType<typeof oldWakeUpPayer>;
    let followsChatPlan = false;
    if (input.fromQueue && !input.host && record.queueEntryId !== undefined) {
      const state = await repository.getState(input.scope, {
        chatIds: [input.chatId],
      });
      const row = queuedRowForAttempt(state, input.scope, record);
      const chat = state.tabsFile.tabs.find(({ id }) => id === input.chatId);
      oldTools = oldRowTools(row, chat, view, record);
      if (row && chat && chat.kind !== 'file' && savedByOldApp(row.request)) {
        oldPlan = queuedPlanMode(input.intent, chat);
        const billing = oldRowBilling(row.request, chat);
        oldBilling = { ...(billing && { billing }) };
        wakeUpPayer = oldWakeUpPayer(row.request, chat);
      }
      followsChatPlan =
        agentRow &&
        record.automationRun !== true &&
        !sentByAutomation(row?.request) &&
        !isCoworkRoot(input.scope.projectId, input.intent.cwdRootId);
      const appRunsBot =
        options.runsBotTurns === false &&
        isBotProjectId(input.scope.projectId) &&
        options.mainHosted?.offersServed === true &&
        !runsOnlyHere(record);
      if (row && appRunsBot) {
        await assertStatedChoice(repository, input);
        if (!(await markQueuedForMain(repository, input.scope, record)))
          throw chatTurnLaunchRefused('generation_superseded');
        throw new ChatTurnWaitsForMainError();
      }
    }
    if (input.host && !input.fromQueue && record.queueEntryId !== undefined) {
      const { runtimeByChatId } = await repository.getState(input.scope, {
        chatIds: [input.chatId],
      });
      if (runsAfterQueuedRow(runtimeByChatId[input.chatId], input.messageId))
        throw chatTurnWaitsInQueue();
    }
    const agentRowEnds =
      agentRow && (await agentRowEndOf(repository, input, record, view));
    if (agentRowEnds) throw new QueuedPreparationRefusal(agentRowEnds);
    const turnRunId = randomUUID();
    const start = begin({
      attemptRef: record.attemptRef,
      messageId: input.messageId,
      turnRunId,
    });
    const attempt = {
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      eventNamespace: record.eventNamespace,
      admissionGeneration: record.admissionGeneration,
      attemptRef: record.attemptRef,
      ...pinnedConnectionOf(record),
      ...(queuedOnThisDesktop(record) && {
        queuedOnThisDesktop: true as const,
      }),
    };
    const fromOwnQueue = input.fromQueue === true && !input.host;
    const leavePlace = await options.turnPlaces?.take({
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      senderChatId: senderChatOf(record),
      inQueue: record.queueEntryId !== undefined,
      mayWait:
        fromOwnQueue ||
        (options.handBack !== undefined &&
          !input.host &&
          !input.desktop &&
          !input.retry &&
          pairedBotSender(input.scope.projectId, record)?.kind !== 'agent' &&
          (record.agentSend !== undefined ||
            record.agentSent !== undefined ||
            !(await promptFromAgent(repository, input)))),
    });
    if (leavePlace) onPlace(leavePlace);
    const waitsForPlace = options.turnPlaces !== undefined && !leavePlace;
    if (waitsForPlace && record.queueEntryId !== undefined) {
      if (fromOwnQueue)
        throw new DaemonChatTurnWithdrawnError(
          record.queueEntryId,
          record,
          'turn_limit',
        );
      return {
        disposition: 'parked',
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        turnRunId: input.launchRequestId,
        durableRevision: record.revision,
        queueEntryId: record.queueEntryId,
        blockingTurnId: `queue:${record.queueEntryId}`,
        queueRevision: record.revision,
      };
    }
    if (!input.host) {
      await admitWorkflowTurn(repository, input);
      await saveOllamaAgent(
        repository,
        input,
        input.intent,
        options.preferredHarness,
      );
    }
    const identity = await bindCwd(input.scope, input.intent.cwdRootId);
    const prior = view
      .toLedger()
      .records.some(
        (r) =>
          r.chatId === input.chatId &&
          r.messageId === input.messageId &&
          r.attemptRef !== record.attemptRef,
      );
    const iso = Boolean(
      input.fromQueue ||
      record.queueEntryId ||
      prior ||
      input.launchRequestId.startsWith('resume-'),
    );
    const priorCheck = input.precheckedModel;
    const waitForPolicy = (): Error =>
      input.fromQueue && !input.host && record.queueEntryId
        ? new DaemonChatTurnWithdrawnError(
            record.queueEntryId,
            record,
            'policy_unavailable',
          )
        : chatTurnLaunchRefused('model_policy_unavailable');
    const checked: {
      model: string;
      agentModel?: string | undefined;
      route?: LaunchDefaultRoute;
      standIn: boolean;
    } =
      priorCheck &&
      priorCheck.standIn === standsIn() &&
      (priorCheck.owner && record.sentOwner
        ? isSameWorkspaceContext(priorCheck.owner, record.sentOwner)
        : priorCheck.owner === record.sentOwner)
        ? {
            model: priorCheck.model,
            standIn: priorCheck.standIn,
            agentModel: priorCheck.agentModel,
            ...(input.precheckedRoute && { route: input.precheckedRoute }),
          }
        : await checkModelPolicy(
            repository,
            input,
            iso,
            record.sentOwner,
            input.host === 'electron_main',
            record.initializedBotProvider,
          ).then((r) => {
            if (!r.ok) {
              if (r.waitFor) keepAssistantRow(input, record, r.waitFor);
              if (
                input.fromQueue &&
                !input.host &&
                record.queueEntryId &&
                (waitsForPolicy(r) || (agentRow && missesAgentGateway(r)))
              )
                throw new DaemonChatTurnWithdrawnError(
                  record.queueEntryId,
                  record,
                  waitsForPolicy(r) ? 'policy_unavailable' : 'gateway_settings',
                );
              if (r.namesAgent)
                throw new TurnAgentLaunchRefusedError(r.reason, r.message);
              throw chatTurnLaunchRefused(
                r.reason,
                undefined,
                undefined,
                undefined,
                undefined,
                r.message,
              );
            }
            return r;
          });
    const m = input.intent.model;
    const modelChanged = checked.model !== m.selectedModelId;
    const routeChanged =
      checked.route !== undefined &&
      !sameRoute(checked.route, input.intent.defaultRoute);
    const modelIntent: CoreChatTurnLaunchIntent =
      modelChanged || routeChanged
        ? {
            ...input.intent,
            ...(modelChanged && {
              model: { ...m, selectedModelId: checked.model },
            }),
            ...(routeChanged && { defaultRoute: checked.route }),
          }
        : input.intent;
    let sentIntent: CoreChatTurnLaunchIntent = input.approvalMode
      ? {
          ...modelIntent,
          approval: { ...modelIntent.approval, mode: input.approvalMode },
        }
      : modelIntent;
    if (followsChatPlan)
      sentIntent = {
        ...sentIntent,
        mode: { planMode: null, codexProposalMode: null },
      };
    const held = await heldByQueuedResume(repository, input, record, view);
    sentIntent = withTools(sentIntent, oldTools);
    if (oldBilling) sentIntent = withBilling(sentIntent, oldBilling.billing);
    const wakeUpIntent = sentIntent;
    const payerUnread = (): Error =>
      new QueuedLaunchTriedAgainError(
        chatTurnLaunchRefused('billing_choice_missing'),
        SCHEDULE_UNREAD_RETRY_MS,
      );
    let creditsAreOff: DaemonWakeUpPayer['creditsAreOff'] | undefined;
    if (wakeUpPayer !== undefined && wakeUpPayer !== 'own') {
      const read = await facts.wakeUpPayer?.(attempt, wakeUpIntent);
      if (!read) throw payerUnread();
      if (read.billed && wakeUpPayer === 'own_while_credits_are_off')
        creditsAreOff = read.creditsAreOff;
      const creditsOff = creditsAreOff ? await creditsAreOff() : true;
      if (creditsOff === undefined) throw payerUnread();
      if (
        !creditsOff ||
        (read.billed && wakeUpPayer === 'ai_credits' && !read.onCredits)
      )
        throw new QueuedPreparationRefusal(OLD_ROW_PAYER);
    }
    const unpaidWakeUp = async (): Promise<Error | undefined> => {
      const read = await facts.wakeUpPayer?.(attempt, wakeUpIntent);
      if (typeof read?.signIn === 'object')
        return new QueuedPreparationRefusal(
          wakeUpSignedOut(read.signIn.signedOutOf),
        );
      return !read || read.signIn === 'unread' ? payerUnread() : undefined;
    };
    const wakeUpError = async (error: unknown): Promise<unknown> => {
      if (
        wakeUpPayer === undefined ||
        !(error instanceof UnsureLaunchRefusalError) ||
        error.unsure === 'unanswered'
      )
        return error;
      const unpaid = await unpaidWakeUp();
      if (unpaid) return unpaid;
      return error instanceof BillingMovedError && error.state === 'unread'
        ? payerUnread()
        : error;
    };
    if (!input.host) sentIntent = intentOfResume(sentIntent, held);
    else if (held.mode && isWiderThan(sentIntent.approval.mode, held.mode))
      throw approvalNarrowed(held.mode);
    const inBot = isBotProjectId(input.scope.projectId);
    if (
      input.fromQueue &&
      !input.host &&
      options.mainHosted &&
      record.queueEntryId !== undefined &&
      (checksDesktopQueue ||
        (!inBot && (await runsInPlanMode(repository, input))))
    ) {
      const previous = view.sessionBefore(record);
      await refreshSettingsEnvironment();
      const state = await repository.getState(input.scope, {
        chatIds: [input.chatId],
        ...(previous?.given && {
          messageAnchor: { messageId: input.messageId },
        }),
      });
      const tab = state.tabsFile.tabs.find(({ id }) => id === input.chatId);
      const request = state.runtimeByChatId[input.chatId]?.queuedMessages?.find(
        ({ id }) => id === record.queueEntryId,
      )?.request;
      const oldRefusal =
        tab && tab.kind !== 'file' && request
          ? oldRowRefusal(request, tab, input.scope)
          : undefined;
      if (oldRefusal) throw new QueuedPreparationRefusal(oldRefusal);
      const unchecked: { noteRefusal?: () => void } = {};
      const source = tab && {
        ...record,
        ...(agentRow && { agentMayRun: true as const }),
        ...(request &&
          queuedProjectSchedule(record, request) && {
            mayRunLimited: true as const,
            givenNoSecrets: true,
            waitsForSecrets: true as const,
          }),
        request,
        onUnchecked: (noteRefusal: () => void): void => {
          unchecked.noteRefusal = noteRefusal;
        },
        launchedByService: checked.standIn && standsIn(),
        starter: queuedMessageStarter(
          tab,
          input.messageId,
          request,
          (id) =>
            options.delegateSent?.(
              { ...input.scope, chatId: input.chatId },
              id,
            ) === true,
        ),
      };
      let onUse =
        tab &&
        source &&
        (await toolsOnUse(attempt, tab, sentIntent, view, source));
      if (
        onUse === 'plan_mode' &&
        tab &&
        source &&
        tab.planMode !== true &&
        !(request && savedByOldApp(request)) &&
        (isTypedByPerson(source) ||
          (request !== undefined &&
            (onlyAScheduleSent(request) || onlyAWatcherSent(request))))
      ) {
        sentIntent = {
          ...sentIntent,
          mode: { planMode: false, codexProposalMode: null },
        };
        onUse = await toolsOnUse(attempt, tab, sentIntent, view, source);
      }
      if (
        onUse === 'plan_mode' &&
        tab?.planMode === true &&
        !options.mainHosted.offersServed
      )
        throw new DaemonChatTurnWithdrawnError(
          record.queueEntryId,
          record,
          'plan_mode',
        );
      if (onUse === 'unread')
        throw new DaemonChatTurnWithdrawnError(
          record.queueEntryId,
          record,
          'policy_unavailable',
        );
      await waitForToolsCheck(repository, input, record, onUse);
      if (
        onUse === 'secrets_present' &&
        (agentRow ||
          isKeptFromApp(input.scope, sentIntent, {
            ...source,
            toolsOnUse: onUse,
          }))
      )
        throw chatTurnLaunchRefused(onUse);
      if (onUse === 'billing' && tab && wakeUpPayer !== undefined) {
        const proof = await askWhoPays(attempt, sentIntent);
        if (!proof || proof.unsure === 'unanswered') throw payerUnread();
        if (proof.unsure === 'may_clear' && !proof.creditsCannotPay)
          throw (await unpaidWakeUp()) ?? payerUnread();
      }
      const refusal = turnPreparationRefusal(
        onUse,
        tab?.executionHarness ?? tab?.providerType,
      );
      if (onUse === 'unanswered' || onUse === 'no_app')
        unchecked.noteRefusal?.();
      if (refusal) throw new QueuedPreparationRefusal(refusal);
      const left =
        tab &&
        queuedMainReason(
          input.scope,
          tab,
          sentIntent,
          view,
          { ...source, toolsOnUse: onUse },
          input.queueDispatch?.answer === true,
          previous && { previous, messageId: input.messageId },
        );
      if (
        left === 'variables_unread' ||
        (left === 'plan' &&
          followsChatPlan &&
          onUse === 'settings_environment' &&
          tab &&
          turnVariablesUnread({
            workspaceId: input.scope.projectId,
            agent: harnessOf(
              tab,
              sentIntent.defaultRoute,
              movedFromAttempts(view, tab.id, tab, sentIntent),
            ),
          }))
      )
        throw new DaemonChatTurnWithdrawnError(
          record.queueEntryId,
          record,
          'settings_variables',
        );
      if (
        tab &&
        (left ||
          (!inBot &&
            uncheckedPlanWaits(
              input.scope.projectId,
              tab,
              sentIntent,
              view,
              onUse,
            )) ||
          (!inBot &&
            isOllamaTurn({ model: checked.model }) &&
            !isWorkflowAssistantProject(input.scope.projectId) &&
            (await chatRulesUnread(
              repository,
              input,
              tab,
              sentIntent,
              queuedRunMode(attempt, record, view, state),
              options.readRules,
              record.scoped !== undefined,
            ))))
      ) {
        if (!options.mainHosted.offersServed) {
          const onlyTheMessagePlans =
            onUse === 'plan_mode' &&
            sentIntent.mode?.planMode === true &&
            tab.planMode !== true;
          const planReason = onlyTheMessagePlans
            ? SAVED_PLAN_MODE_UNSERVED
            : QUEUED_PLAN_MODE_UNSERVED;
          throw new QueuedPreparationRefusal(
            queuedPlanMode(sentIntent, tab)
              ? planReason
              : QUEUED_FOR_MAIN_UNSERVED,
          );
        }
        await assertStatedChoice(repository, input);
        refuseMainForPinned(record);
        if (!(await markQueuedForMain(repository, input.scope, record)))
          throw chatTurnLaunchRefused('generation_superseded');
        throw new ChatTurnWaitsForMainError();
      }
      if (onUse === 'ready' && tab && toolsAreOn(tab, sentIntent))
        sentIntent = {
          ...sentIntent,
          capabilities: { deferredToolsAllowed: true },
        };
    }
    if (
      !input.host &&
      (record.manualResume ||
        input.retry ||
        (!input.fromQueue &&
          (prior || input.launchRequestId.startsWith('resume-'))))
    )
      await refuseCoworkTurnLeftInApp(
        repository,
        attempt,
        record,
        view,
        sentIntent,
      );
    const isFromDevice = (): Promise<boolean> =>
      isTurnFromDevice(repository, input.scope, input.chatId, input.messageId);
    const effectiveIntent = sentIntent;
    refuseUnknownPersistent(effectiveIntent, input.host);
    await assertAssistantVariables(
      repository,
      input,
      record,
      checked.route?.provider,
    );
    if (
      input.fromQueue &&
      !input.host &&
      record.queueEntryId &&
      checked.route !== undefined
    ) {
      const state = await repository.getState(input.scope, {
        chatIds: [input.chatId],
        messageAnchor: { messageId: input.messageId },
      });
      const tab = state.tabsFile.tabs.find(({ id }) => id === input.chatId);
      if (
        await chatRulesUnread(
          repository,
          input,
          tab,
          effectiveIntent,
          queuedRunMode(attempt, record, view, state),
          options.readRules,
          record.scoped !== undefined,
        )
      )
        throw new DaemonChatTurnWithdrawnError(
          record.queueEntryId,
          record,
          'approval_unavailable',
        );
    }
    if (
      !input.fromQueue &&
      !input.host &&
      !record.scoped &&
      !isChatTurnWakeNamespace(record.eventNamespace) &&
      isCoworkRoot(input.scope.projectId, effectiveIntent.cwdRootId)
    ) {
      const { tabsFile } = await repository.getState(input.scope, {
        chatIds: [input.chatId],
        messageAnchor: { messageId: input.messageId },
      });
      const tab = tabsFile.tabs.find(({ id }) => id === input.chatId);
      if (
        !tab ||
        refusesCoworkStart(
          input.scope,
          tab,
          effectiveIntent,
          view,
          input.messageId,
          options.toolsOnPorts?.canLimitWholeTurn,
        )
      )
        throw chatTurnLaunchRefused('harness_unavailable');
    }
    if (input.desktop) {
      const { tabsFile } = await repository.getState(input.scope, {
        chatIds: [input.chatId],
      });
      if (
        !(await desktopDispatchMatches(
          repository,
          input,
          tabsFile.tabs.find(({ id }) => id === input.chatId),
          effectiveIntent,
          input.desktop.params,
        ))
      )
        throw chatTurnLaunchRefused('not_admitted');
    }
    const checkBilling = async (): Promise<AttestedBilling | undefined> => {
      let attestedBilling: AttestedBilling | undefined;
      if (agentRow && record.queuedPayer === undefined)
        throw chatTurnLaunchRefused('billing_choice_changed');
      const knownPayer = agentRow ? record.queuedPayer?.payer : undefined;
      const expectedUnbilled =
        typeof knownPayer === 'object'
          ? knownPayer.unbilledProvider
          : undefined;
      try {
        attestedBilling = await requireFacts(
          attempt,
          effectiveIntent,
          checked.standIn,
          checked.standIn ||
            (input.retry
              ? input.retry.retriesServiceSent === true
              : isServiceSentAttempt(record)),
          record.sentOwner,
          await isGivenNoSecrets(repository, input, record, effectiveIntent),
          isFromDevice,
          expectedUnbilled,
        );
      } catch (error) {
        if (error instanceof UnsureLaunchRefusalError && error.gatewayUnread)
          keepAssistantRow(input, record, 'gateway_settings');
        if (
          !checked.standIn &&
          standsIn() &&
          error instanceof UnsureLaunchRefusalError &&
          error.unsure === 'unanswered'
        )
          throw waitForPolicy();
        if (
          !(error instanceof AppTokenPaysError) ||
          !input.fromQueue ||
          !options.mainHosted?.offersServed ||
          record.queueEntryId === undefined ||
          isBotProjectId(input.scope.projectId) ||
          isWorkflowAssistantProject(input.scope.projectId)
        )
          throw error;
        await assertStatedChoice(repository, input);
        refuseMainForPinned(record);
        if (!(await markQueuedForMain(repository, input.scope, record)))
          throw chatTurnLaunchRefused('generation_superseded');
        throw new ChatTurnWaitsForMainError();
      }
      if ((attestedBilling?.bySelf === true) !== checked.standIn) {
        attestedBilling?.discard();
        if (
          checked.standIn &&
          standsIn() &&
          effectiveIntent.billing?.from === 'composer'
        )
          throw new UnsureLaunchRefusalError(
            'billing_choice_missing',
            'keeps_place',
          );
        throw waitForPolicy();
      }
      if (expectedUnbilled) {
        if (attestedBilling) {
          attestedBilling.discard();
          throw chatTurnLaunchRefused('billing_choice_changed');
        }
      } else if (agentRow || effectiveIntent.model.persistent) {
        const billing = effectiveIntent.billing;
        if (billing && !attestedBilling && !agentRow)
          throw chatTurnLaunchRefused('billing_choice_missing');
        const ownSignIn = <T extends TurnPayer>(payer: T): T | 'native' =>
          payer === 'apiKey' ? 'native' : payer;
        const expected =
          billing?.from !== 'composer'
            ? ownSignIn(knownPayer ?? 'native')
            : composerPayer(billing);
        const actual = ownSignIn(attestedBilling?.route ?? 'native');
        if (
          actual !== expected ||
          (actual !== 'native' &&
            (!knownPayer || effectiveIntent.model.persistent))
        ) {
          attestedBilling?.discard();
          if (actual !== expected)
            throw chatTurnLaunchRefused('billing_choice_changed');
          throw persistentRefused('persistent_unconfirmed');
        }
      }
      const owner = agentRow ? await ownerOfRow(input, record) : 'same';
      if (owner !== 'same') {
        attestedBilling?.discard();
        throw owner === 'other'
          ? chatTurnLaunchRefused('billing_choice_changed')
          : waitForPolicy();
      }
      if (
        input.fromQueue &&
        effectiveIntent.billing?.from === 'composer' &&
        effectiveIntent.billing.displayed === 'pending' &&
        !isOllamaTurn({ model: checked.model })
      ) {
        attestedBilling?.discard();
        throw new UnsureLaunchRefusalError(
          'billing_choice_missing',
          'keeps_place',
        );
      }
      return attestedBilling;
    };
    let attestedBilling: AttestedBilling | undefined;
    if (input.host) {
      if (!options.mainHosted || !input.peerSessionId)
        throw chatTurnLaunchRefused('host_unavailable');
      if (
        input.opening?.modelOverride &&
        input.opening.modelOverride !== checked.model
      )
        throw chatTurnLaunchRefused('intent_changed');
    } else {
      attestedBilling = await checkBilling().catch(async (error: unknown) => {
        throw await wakeUpError(error);
      });
    }
    const text =
      options.handoff && !input.host ? await userText(repository, input) : '';
    const quick =
      (record.quickTurn || effectiveIntent.quickTurn) && !input.host
        ? await quickTurnSettings(effectiveIntent, {
            codexAccountModels: async () =>
              (await options.codexAccountModels?.(input.signal)) ?? null,
            mayRun: async (model) =>
              (
                await checkModelPolicy(
                  repository,
                  {
                    ...input,
                    intent: withSelectedModel(effectiveIntent, model),
                  },
                  iso,
                  record.sentOwner,
                  false,
                )
              ).ok,
          })
        : undefined;
    if (
      input.fromQueue &&
      !input.host &&
      record.queueEntryId &&
      approvalUnread(input)
    )
      throw new DaemonChatTurnWithdrawnError(
        record.queueEntryId,
        record,
        'approval_unavailable',
      );
    const mayClaimNow = (): void => {
      assertActive(input.signal);
      input.markDispatched?.();
    };
    if (input.host) mayClaimNow();
    else assertActive(input.signal);
    noteStarted(record.attemptRef, input);
    inFlight.add(record.attemptRef);
    const mayClaim = input.queueMayClaim ?? input.queueDispatch?.mayClaim;
    let checksQueuedRules = false;
    let denyRules: readonly ApprovalRule[] = [];
    let startIntent = effectiveIntent;
    const claimOn = (
      billing: AttestedBilling | undefined,
    ): ReturnType<typeof transition> =>
      transition(
        repository,
        {
          ...input,
          ...(mayClaim && { mayClaim }),
          ...(input.host &&
            input.fromQueue &&
            effectiveIntent.billing && {
              hostedBilling: effectiveIntent.billing,
            }),
          ...(!input.host && {
            billingShown: effectiveIntent.billing?.from === 'composer',
            billingHolds: async (chat) => {
              const unpaid = !billing && isOllamaTurn({ model: checked.model });
              const state = unpaid
                ? 'holds'
                : await billingState(billing, chat);
              if (state !== 'holds') return state;
              const creditsOff = creditsAreOff ? await creditsAreOff() : true;
              if (creditsOff) mayClaimNow();
              if (creditsOff === undefined) return 'unread';
              return creditsOff ? 'holds' : 'moved';
            },
          }),
        },
        (current, state, attemptsNow) => {
          const chat = state.tabsFile.tabs.find(
            ({ id }) => id === current.chatId,
          );
          const row = queuedRowForAttempt(state, input.scope, current);
          const oldRefusal =
            row && chat && chat.kind !== 'file'
              ? oldRowRefusal(row.request, chat, input.scope)
              : undefined;
          if (oldRefusal) throw new QueuedPreparationRefusal(oldRefusal);
          const tools = oldRowTools(row, chat, attemptsNow, current);
          if (
            (tools &&
              !input.host &&
              effectiveIntent.capabilities?.deferredToolsAllowed !== true) ||
            (oldPlan === false && queuedPlanMode(effectiveIntent, chat))
          )
            throw new QueuedLaunchTriedAgainError(
              chatTurnLaunchRefused('host_unavailable'),
              HELD_AT_CLAIM_RETRY_MS,
            );
          startIntent = withTools(effectiveIntent, tools);
          denyRules =
            row && chat && chat.kind !== 'file'
              ? oldWakeUpDenyRules(row.request, chat)
              : [];
          const turnRules =
            denyRules.length > 0
              ? [
                  ...(held.rules ?? chat?.sessionApprovalRules ?? []),
                  ...denyRules,
                ]
              : held.rules;
          checksQueuedRules =
            !input.host &&
            (current.queueEntryId !== undefined ||
              (!input.desktop &&
                isProjectChatTurn(input.scope, checked.model))) &&
            [...(chat?.sessionApprovalRules ?? []), ...denyRules].some(
              (rule) => rule.behavior === 'deny',
            );
          if (
            input.host &&
            current.state === 'admitted' &&
            modeRank(effectiveIntent.approval.mode) !== 0 &&
            isVoiceHandoff(
              state.tabsFile.tabs.find(({ id }) => id === current.chatId)
                ?.messages,
              current.messageId,
              current,
            )
          )
            throw approvalNarrowed(WORKER_AGENT_APPROVAL_MODES[0]);
          return current.state === 'admitted' &&
            current.revision === record.revision &&
            !current.claim &&
            (!current.agentSend ||
              input.host !== undefined ||
              input.agentTurn === true ||
              isBotProjectId(input.scope.projectId)) &&
            (current.queueEntryId !== undefined || !isWithdrawing(input)) &&
            (pairedRepeat || !storedIntentMoved(current.intent, digest))
            ? {
                ...current,
                state: 'claimed',
                intent: startIntent,
                toolsCheckWait: undefined,
                ...(held.mode && { continuesAutomated: true as const }),
                ...(turnRules && { agentSessionRules: turnRules }),
                claim: {
                  launchRequestId: input.launchRequestId,
                  intentDigest: claimDigest,
                  ...(input.host && { host: input.host }),
                  turnRunId,
                  ...(checked.agentModel !== undefined && {
                    agentModel: checked.agentModel,
                  }),
                  ...(current.queueEntryId &&
                    !input.host && { consuming: false }),
                  ...(options.closing?.() !== true &&
                    state.tabsFile.tabs.find(({ id }) => id === current.chatId)
                      ?.interruptedTurns?.[current.messageId] && {
                      markedBefore: true as const,
                    }),
                },
              }
            : undefined;
        },
      );
    const claimWhileItStands = async (
      billing: AttestedBilling | undefined,
    ): ReturnType<typeof transition> => {
      if (billing && input.queueDispatch?.workHasOtherPayer?.(billing)) {
        billing.discard();
        throw new DaemonTurnHeldForBackgroundWorkError(['account']);
      }
      const stands =
        record.scheduledRun && record.queueEntryId !== undefined
          ? await options.scheduledStanding?.(
              { ...input.scope, chatId: input.chatId },
              input.messageId,
            )
          : undefined;
      assertActive(input.signal);
      if (stands === undefined || stands === 'stands') return claimOn(billing);
      billing?.discard();
      if (stands !== 'unread' && input.fromQueue && !input.host)
        throw new QueuedPreparationRefusal(stands.ends);
      if (!input.fromQueue)
        void options.wakeQueue?.(
          { scope: input.scope, chatId: input.chatId },
          true,
        );
      throw new QueuedLaunchTriedAgainError(
        chatTurnLaunchRefused('host_unavailable'),
        SCHEDULE_UNREAD_RETRY_MS,
      );
    };
    const claimed = await claimWhileItStands(attestedBilling)
      .catch(async (caught: unknown) => {
        const error =
          caught instanceof BillingMovedError
            ? await wakeUpError(caught)
            : caught;
        if (error !== caught) {
          attestedBilling?.discard();
          throw error;
        }
        if (oldBilling && error instanceof BillingMovedError) {
          attestedBilling?.discard();
          throw new QueuedPreparationRefusal(
            BILLING_REFUSAL_SHOWN[error.state],
          );
        }
        if (
          !(error instanceof BillingMovedError) ||
          !attestedBilling ||
          (input.fromQueue && startIntent.billing?.from === 'composer')
        )
          throw error;
        attestedBilling.discard();
        attestedBilling = undefined;
        attestedBilling = await checkBilling();
        assertActive(input.signal);
        return claimWhileItStands(attestedBilling);
      })
      .catch((error: unknown) => {
        inFlight.delete(record.attemptRef);
        if (
          error instanceof UnsureLaunchRefusalError &&
          error.unsure === 'keeps_place'
        )
          attestedBilling?.discard();
        throw error;
      });
    if (!claimed) {
      inFlight.delete(record.attemptRef);
      unlock();
      return launchAttempt(input, true);
    }
    const queuedWorker =
      claimed.queueEntryId !== undefined && claimed.claim?.host === undefined;
    const refusedInput = { ...input, queuedWorker, refusedRunId: turnRunId };
    tally.claimed += 1;
    if (claimed.state === 'parked') {
      tally.parked += 1;
      return disposition(claimed);
    }
    onClaim(turnRunId);
    const stopping: PendingHandOff = { asked: new AbortController() };
    handingOff.set(record.attemptRef, stopping);
    unlock();
    const handOff = <T extends object>(run: () => Promise<T>): Promise<T> =>
      exclusive(record.attemptRef, () =>
        run().then(
          (result) => {
            if ('refusalDetails' in result)
              declinedRuns.set(
                turnRunId,
                started.get(record.attemptRef)?.storageDirectory,
              );
            else inFlight.delete(record.attemptRef);
            return result;
          },
          (error: unknown) => {
            inFlight.delete(record.attemptRef);
            throw error;
          },
        ),
      );
    const confirmMode = (unconfirmed = false): Promise<void> | undefined =>
      options
        .confirmApproval?.({
          scope: input.scope,
          chatId: input.chatId,
          attemptRef: record.attemptRef,
          admissionGeneration: record.admissionGeneration,
          turnRunId,
          ...(unconfirmed && { unconfirmed: true }),
        })
        .catch(() => undefined);
    let endsUnrecorded = false;
    let startedAt: number | undefined;
    try {
      const launched = await handOff(async () => {
        const readWinner = async (
          target: ChatStateV2Repository,
        ): Promise<{
          readonly winners: ChatTurnLaunchAttemptsView;
          readonly winner: ChatTurnLaunchAttemptRecord | undefined;
        }> => {
          const winners = await readAttempts(target, input.scope);
          const winner = winners.find(record.attemptRef);
          return {
            winners,
            winner:
              queuedWorker &&
              winners.forMessage(record.chatId, record.messageId) !== winner
                ? undefined
                : winner,
          };
        };
        const read = queuedWorker
          ? await untilWritten(async (target) =>
              options.closing?.() ? undefined : readWinner(target),
            )
          : await readWinner(repository);
        const current = read?.winner;
        if (
          !read ||
          (queuedWorker &&
            (options.closing?.() ||
              !current ||
              current.admissionGeneration !== claimed.admissionGeneration ||
              current.claim?.turnRunId !== turnRunId))
        )
          return disposition(current ?? claimed);
        if (current?.state !== 'claimed')
          return disposition(current ?? claimed);
        if (options.ownershipKnown && !(await options.ownershipKnown(attempt)))
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
          );
        const device = input.host
          ? undefined
          : pairedBotSender(input.scope.projectId, current);
        const projectAgent = input.host
          ? undefined
          : projectAgentOf(input.scope.projectId, current);
        const resumedAgents = input.host
          ? []
          : await agentsResumedBy(repository, input, current);
        const deviceRefusal = async (): Promise<
          DeviceBotRefusal | undefined
        > => {
          if (projectAgent)
            return outsideAgentRefusal(
              options.mainHosted,
              input.scope,
              input.chatId,
              input.messageId,
              projectAgent,
            );
          const resumed = await resumedAgentsRefusal(
            options.mainHosted,
            input.scope,
            input.chatId,
            resumedAgents,
          );
          if (resumed) return resumed;
          if (!device) return undefined;
          if (current.deviceStart)
            return deviceStartRefusal(
              options.mainHosted,
              current.deviceStart,
              device.bridge,
              input.scope.projectId,
            );
          const status = await options.mainHosted?.pairingStatus(device.bridge);
          return deviceBotRefusal(status ?? 'unknown', device.kind);
        };
        const refuseDevice = (
          refusal: DeviceBotRefusal,
        ): Promise<DaemonChatTurnLaunchResult> =>
          settle(
            repository,
            refusedInput,
            'rejected',
            refusal.reason,
            false,
            undefined,
            undefined,
            undefined,
            refusal.shown,
          );
        const blocker =
          options.wakeBlocker?.(attempt) ??
          (options.handBack && !input.host && !input.desktop
            ? startedBefore(attempt, start)
            : undefined);
        const isRestarting =
          !blocker &&
          options.handBack !== undefined &&
          !input.host &&
          !input.desktop &&
          (await options.holdForRestart?.({
            ...input.scope,
            chatId: input.chatId,
          })) === true;
        const woken =
          blocker ??
          (isRestarting
            ? { turnId: SERVICE_RESTART_BLOCKER }
            : waitsForPlace
              ? { turnId: TURN_LIMIT_BLOCKER }
              : undefined);
        if (
          !woken &&
          options.wakeQueue &&
          options.handBack &&
          current.queueEntryId !== undefined &&
          !input.fromQueue &&
          !input.host &&
          !input.desktop &&
          !device
        ) {
          const { runtimeByChatId } = await repository.getState(input.scope, {
            chatIds: [input.chatId],
          });
          if (
            runsAfterQueuedRow(runtimeByChatId[input.chatId], input.messageId)
          )
            return await parkClaimed(
              repository,
              input.scope,
              current,
              turnRunId,
              startIntent,
            );
        }
        if (woken && (input.retry || input.scoped))
          return settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            true,
          );
        if (woken && (device || projectAgent))
          return refuseDevice(
            deviceBusy(current, projectAgent ? true : undefined),
          );
        if (
          woken &&
          (mustNotPark(current, input.scope) ||
            isBotAnswerLaunch(input, options.runsBotTurns) ||
            (!agentRow && (await promptFromAgent(repository, input))))
        )
          return settle(
            repository,
            refusedInput,
            'rejected',
            'host_unavailable',
          );
        if (woken) {
          const parked = await parkClaimed(
            repository,
            input.scope,
            current,
            woken.turnId,
            startIntent,
          );
          if (isRestarting && parked.disposition === 'parked')
            await options.serviceRestarting?.({
              projectId: input.scope.projectId,
              worktreeId: input.scope.worktreeId,
              chatId: input.chatId,
              messageId: input.messageId,
            });
          if (isRestarting)
            void options.wakeQueue?.(
              { scope: input.scope, chatId: input.chatId },
              true,
            );
          return parked;
        }
        const recheck = await bindCwd(
          input.scope,
          input.intent.cwdRootId,
          true,
        ).catch((error: unknown) => error);
        if (agentRow && couldNotRead(recheck)) {
          const returned = await untilWritten((writable) =>
            returnToQueue(writable, input.scope, current, undefined),
          );
          if (typeof returned === 'object') return disposition(returned);
          if (returned)
            throw new DaemonChatTurnWithdrawnError(
              current.queueEntryId ?? '',
              current,
              'policy_unavailable',
            );
        }
        if (recheck !== identity)
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'cwd_unbound',
          );
        const handoff = input.host ? undefined : options.handoff;
        const liveShareQuote = handoff
          ? await resolveLaunchLiveShareQuote(options.liveShareQuotes, {
              scope: input.scope,
              chatId: input.chatId,
              text,
            })
          : null;
        const proof = input.retry;
        const retryReady =
          proof &&
          (async (): Promise<boolean> => {
            if (!proof.isLive()) return false;
            if ((await proof.senderAllowed?.()) === false) return false;
            if ((await proof.samePayer?.(attestedBilling?.payer)) === false)
              return false;
            let matches = false;
            await repository.transactWith(
              input.scope,
              (state, _revision, { turnLaunchAttempts: latest }) => {
                const own = latest?.forMessage(input.chatId, input.messageId);
                matches =
                  own?.attemptRef === record.attemptRef &&
                  own.state === 'claimed' &&
                  retryStillOwnsChat(
                    state,
                    latest,
                    input.chatId,
                    input.messageId,
                    proof,
                    runSettings.get(turnRunId),
                  );
                return [];
              },
              { source: 'automation', chatIds: [input.chatId] },
            );
            return (
              matches && proof.isLive() && foregroundFree(attempt, turnRunId)
            );
          });
        if (retryReady && !(await retryReady()))
          return settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            true,
          );
        const late = options.wakeBlocker?.(attempt);
        if (late && (input.retry || input.scoped))
          return settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            true,
          );
        if (late && device) return refuseDevice(deviceBusy(current));
        if (
          late &&
          (mustNotPark(current, input.scope) ||
            isBotAnswerLaunch(input, options.runsBotTurns) ||
            (!agentRow && (await promptFromAgent(repository, input))))
        )
          return settle(
            repository,
            refusedInput,
            'rejected',
            'host_unavailable',
          );
        if (late)
          return await parkClaimed(
            repository,
            input.scope,
            current,
            late.turnId,
            startIntent,
          );
        const botGate = options.botGate?.covers(input.scope.projectId)
          ? options.botGate
          : undefined;
        if (input.host) {
          if (!options.mainHosted || !input.peerSessionId)
            return settle(
              repository,
              refusedInput,
              'rejected',
              'host_unavailable',
            );
          if (botGate && !(await botGate.admits(input.scope.projectId))) {
            if (isTakenMessage(current)) {
              await withdrawAdmitted(input, undefined, turnRunId);
              return disposition(
                (await readAttempts(repository, input.scope)).find(
                  record.attemptRef,
                ) ?? current,
              );
            }
            const stopped = await cancelUnstarted(repository, input, 'claimed');
            if (stopped) return disposition(stopped);
          }
          const queuedForMain =
            current.queuedBehindHost !== undefined &&
            current.queueEntryId !== undefined;
          const backToWaiting = async (
            how: 'requeue' | 'release',
            cause?: unknown,
          ): Promise<DaemonChatTurnLaunchResult> => {
            let waits = false;
            let opened = false;
            await repository.transactWith(
              input.scope,
              (state, _revision, transaction) => {
                const view = transaction.turnLaunchAttempts;
                const latest = view?.find(record.attemptRef);
                if (!view || !latest) return [];
                waits =
                  how === 'release'
                    ? releaseClaimedRow(view, latest, state, record.intent)
                    : requeueClaimedRow(view, latest, state, record.intent);
                opened =
                  latest.state !== 'claimed' ||
                  (latest.claim !== undefined &&
                    state.runtimeByChatId[input.chatId]?.turn?.current?.id ===
                      latest.claim.turnRunId);
                return [];
              },
              { source: 'renderer-command', chatIds: [input.chatId] },
            );
            if (waits && how === 'release') throw claimForegroundHeld();
            if (waits) throw new ChatTurnWaitsForMainError();
            if (opened) {
              if (cause instanceof Error) throw cause;
              throw new ChatTurnWaitsForMainError();
            }
            return settle(
              repository,
              refusedInput,
              current.agentSent && !current.agentSend ? 'rejected' : 'stopped',
              'host_unavailable',
              true,
            );
          };
          let result: Awaited<
            ReturnType<NonNullable<typeof options.mainHosted>['hold']>
          >;
          try {
            result = await options.mainHosted.hold({
              ...attempt,
              onReleased: (ref) => {
                started.delete(ref);
              },
              turnRunId,
              peerSessionId: input.peerSessionId,
              opening: input.opening,
              remoteBridge: current.remoteBridge,
              ...stagedSenderOf(current),
              ...(current.stagedTextDigest !== undefined &&
                stagedOriginsOf(current)),
              ...(current.pairedSender && {
                pairedSender: current.pairedSender,
              }),
              ...(current.releasedHere && { releasedHere: true as const }),
              ...(queuedForMain && { queueEntryId: current.queueEntryId }),
              ...(current.voiceHandoff && { voiceHandoff: true as const }),
              ...(current.continuesAutomated && {
                continuesAutomated: true as const,
              }),
              startsFresh:
                isWorkflowAssistantProject(input.scope.projectId) &&
                (input.intent.startFresh === true ||
                  input.workflowStartsFresh === true),
              ...(current.asyncAnswer && { asyncAnswer: current.asyncAnswer }),
              ...(current.planImplementation && {
                planImplementation: current.planImplementation,
                ...(current.planLinksBefore && {
                  planLinksBefore: current.planLinksBefore,
                }),
                ...(current.planFromFullWindow === true && {
                  planFromFullWindow: true as const,
                }),
              }),
            });
          } catch (error) {
            if (queuedForMain) return backToWaiting('requeue', error);
            if (current.asyncAnswer)
              await settle(
                repository,
                input,
                'rejected',
                'host_unavailable',
              ).catch(() => undefined);
            throw error;
          }
          if (typeof result !== 'string') {
            tally.dispatched += 1;
            return disposition(result);
          }
          if (result === 'pairing_revoked')
            return settle(
              repository,
              input,
              'stopped',
              result,
              true,
              undefined,
              queuedForMain ? current.queueEntryId : undefined,
              undefined,
              !queuedForMain
                ? undefined
                : agentPairingOf(current)
                  ? AGENT_START_REVOKED
                  : DEVICE_START_REVOKED,
            );
          if (queuedForMain)
            return backToWaiting(
              result === 'foreground_held' ? 'release' : 'requeue',
            );
          return settle(
            repository,
            refusedInput,
            'rejected',
            'host_unavailable',
            result === 'foreground_held',
          );
        }
        let pendingInstructions: PendingInstruction[] = [];
        if (handoff)
          try {
            pendingInstructions = await readDeliverableInstructions(
              repository,
              input,
              current.pendingSystemInstructionIds,
            );
          } catch {
            return await settle(
              repository,
              refusedInput,
              'rejected',
              'harness_unavailable',
            );
          }
        const refusedAtStart = await deviceRefusal();
        if (refusedAtStart) return await refuseDevice(refusedAtStart);
        if (current.remoteBridge && !device) {
          const status =
            (await options.mainHosted?.pairingStatus(current.remoteBridge)) ??
            'unknown';
          if (status === 'revoked')
            return settle(
              repository,
              input,
              'stopped',
              'pairing_revoked',
              undefined,
              undefined,
              current.queueEntryId,
              undefined,
              current.queueEntryId === undefined
                ? undefined
                : DEVICE_START_REVOKED,
            );
          if (!pairingAdmits(status, current.releasedHere)) {
            const retryRow =
              status === 'unknown' ? current.queueEntryId : undefined;
            const waits = await transition(repository, input, (latest) => {
              if (
                latest.state !== 'claimed' ||
                latest.stopRequestId !== undefined
              )
                return undefined;
              const {
                claim: _claim,
                reason: _reason,
                intent: _claimed,
                ...unclaimed
              } = latest;
              void _claim;
              void _reason;
              void _claimed;
              return {
                ...unclaimed,
                ...(record.intent && { intent: record.intent }),
                state: 'admitted',
                ...(retryRow === undefined && {
                  queuedBehindHost: 'electron_main' as const,
                }),
              };
            });
            if (waits && retryRow !== undefined)
              throw new DaemonChatTurnWithdrawnError(
                retryRow,
                waits,
                'pairing_unavailable',
              );
            if (waits) throw new ChatTurnWaitsForMainError();
            const moved =
              (await endStoppedClaim(repository, input.scope, current)) ??
              (await readAttempts(repository, input.scope)).find(
                record.attemptRef,
              );
            return disposition(moved ?? current);
          }
        }
        let botRefused = false;
        let deviceRefused: DeviceBotRefusal | undefined;
        const billing = attestedBilling;
        let billingRefused: Exclude<TurnBillingState, 'holds'> | undefined;
        const billingHolds =
          billing &&
          (async (): Promise<boolean> => {
            const state = await repository
              .getState(input.scope, { chatIds: [input.chatId] })
              .then(({ tabsFile }) =>
                billingState(
                  billing,
                  tabsFile.tabs.find(({ id }) => id === input.chatId),
                ),
              )
              .catch(() => 'unread' as const);
            billingRefused = state === 'holds' ? undefined : state;
            return state === 'holds';
          });
        const sender = current.pairedSender;
        const checkRemotePairing =
          sender && input.fromQueue && options.mainHosted
            ? async (): Promise<boolean> => {
                const status = await phoneStatus(
                  current,
                  input.scope.projectId,
                );
                return (
                  pairingAdmits(status, current.releasedHere) &&
                  (!input.queueDispatch?.checkRemotePairing ||
                    (await input.queueDispatch.checkRemotePairing()))
                );
              }
            : input.queueDispatch?.checkRemotePairing;
        const queuedFrom =
          current.queueEntryId !== undefined && !input.host
            ? (current.remoteBridge ?? current.pairedSender)
            : undefined;
        let senderAnswer: DaemonAgentSendAnswer | undefined;
        let rowEnd: string | undefined;
        let ownerUnread = false;
        const agentRowMayStart = async (): Promise<boolean> => {
          senderAnswer = (await input.askSender?.()) ?? { status: 'unknown' };
          if (senderAnswer.status === 'refused') rowEnd = senderAnswer.message;
          if (senderAnswer.status !== 'allowed') return false;
          const owner = await ownerOfRow(input, current);
          if (owner === 'other') rowEnd = QUEUED_AGENT_ROW_ENDED.payer;
          ownerUnread = owner === 'unread';
          return owner === 'same';
        };
        const handoffReady: Parameters<DaemonChatTurnHandoff>[0]['retryReady'] =
          botGate ||
          agentRow ||
          checkRemotePairing ||
          device ||
          projectAgent ||
          resumedAgents.length > 0 ||
          queuedFrom ||
          billingHolds
            ? async (markedConsuming): Promise<boolean> => {
                if (retryReady && !(await retryReady())) return false;
                if (billingHolds && !(await billingHolds())) return false;
                if (agentRow && !markedConsuming && !(await agentRowMayStart()))
                  return false;
                botRefused =
                  !!botGate && !(await botGate.admits(input.scope.projectId));
                if (botRefused) return false;
                deviceRefused = await deviceRefusal();
                if (
                  queuedFrom &&
                  (await deviceProjectStatus(
                    options.mainHosted,
                    queuedFrom,
                    input.scope.projectId,
                  )) !== 'paired'
                )
                  return false;
                return (
                  !deviceRefused &&
                  (!checkRemotePairing || (await checkRemotePairing()))
                );
              }
            : retryReady;
        let workerEnd: Promise<void> | undefined;
        const holdUntilEnd = (): DaemonChatTurnLaunchResult => {
          if (workerEnd) {
            const retirement = retireAfterWorkerEnd(
              input,
              claimed,
              workerEnd,
              pendingInstructions,
            );
            retiring.set(claimed.attemptRef, retirement);
            void retirement
              .finally(() => retiring.delete(claimed.attemptRef))
              .catch(() => undefined);
          }
          inFlight.delete(record.attemptRef);
          return disposition(current);
        };
        let acceptedIntent = startIntent;
        const { scoped } = input;
        if (scoped && !scoped.live)
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'stopped_before_handoff',
          );
        const chatKey = chatOf(input);
        const earlier = scopedRuns.get(chatKey);
        const scopedHold = scoped && {
          attemptRef: record.attemptRef,
          release: scoped.onRevoked(() => {
            stopping.stopRequestId ??= revokedStopKey(record.attemptRef);
            stopping.asked.abort();
            void stopRevokedRun(attempt, turnRunId);
          }),
        };
        if (scopedHold) scopedRuns.set(chatKey, scopedHold);
        if (handoff) {
          startedAt = Date.now();
          tally.dispatched += 1;
          handedOverScopes(input.chatId, input.messageId);
          handedToWorker.set(record.attemptRef, {
            scope: input.scope,
            chatId: input.chatId,
            messageId: input.messageId,
            turnRunId,
          });
        }
        const admission = admissionOf(current, read.winners);
        const payer = billing?.payer?.vouched;
        const startsAgentRun =
          current.automationRun === true &&
          current.agentSend !== undefined &&
          current.queueEntryId === undefined &&
          holdsAgentRows(input.scope) &&
          !mustNotPark({ ...current, agentSend: undefined }, input.scope);
        const ownerAtStart = startsAgentRun
          ? await facts.payingOwner?.(attempt).catch(() => undefined)
          : undefined;
        const answered = handoff
          ? await handoff({
              key: attempt,
              ...(checksQueuedRules && { checksQueuedRules: true }),
              ...(denyRules.length > 0 && { denyRules }),
              ...(current.queueEntryId && {
                queueEntryId: current.queueEntryId,
                onWorkerRun: (settled: Promise<void>): void => {
                  workerEnd = settled;
                },
              }),
              ...(input.desktop && { desktop: input.desktop }),
              ...(attestedBilling?.bySelf && {
                vouchedHere: true as const,
                standsIn,
              }),
              onAcceptedIntent: (intent) => {
                acceptedIntent = intent;
              },
              ...admission,
              manualResume:
                current.manualResume === true ||
                (admission.readmitted === true &&
                  admission.admittedRevision === undefined),
              attemptRef: record.attemptRef,
              turnRunId,
              ...pinnedConnectionOf(record),
              intent: startIntent,
              ...(quick && { quick }),
              ...(current.sentOwner && { sentOwner: current.sentOwner }),
              trackSettings: (settings): (() => void) => {
                runSettings.set(turnRunId, {
                  ...settings,
                  ...(payer !== undefined && { payer }),
                });
                return (): void => {
                  runSettings.delete(turnRunId);
                };
              },
              ...(proof?.settings && { retrySettings: proof.settings }),
              ...(proof?.continuesSession && {
                continuesSession: proof.continuesSession,
              }),
              ...(handoffReady && { retryReady: handoffReady }),
              ...(proof && {
                retry: true as const,
                retryWanted: (): boolean => proof.isLive(),
              }),
              ...(current.automatic && { automatic: true as const }),
              ...(current.automationRun && { automationRun: true as const }),
              ...automationGrantsFieldIn(
                input.scope.projectId,
                current.automationGrants,
              ),
              ...(proof?.onRunResult && { onRetryResult: proof.onRunResult }),
              ...(proof?.onRunEnd && { onRetryEnd: proof.onRunEnd }),
              liveShareQuote,
              ...hiddenContextOf(record),
              ...(input.agentTurn && { agentSend: record.agentSend }),
              ...(projectAgent && { outsideAgent: projectAgent }),
              ...(pendingInstructions.length > 0 && { pendingInstructions }),
              stopRequested: stopping.asked.signal,
              ...(scoped && { scoped: true as const }),
              delegateSent: (id) =>
                options.delegateSent?.(
                  { ...input.scope, chatId: attempt.chatId },
                  id,
                ) === true,
            })
          : 'harness_unavailable';
        const waitForWork =
          typeof answered === 'object' && 'waitForWork' in answered
            ? answered.waitForWork
            : undefined;
        const outcome =
          typeof answered === 'object' && 'waitForWork' in answered
            ? 'harness_unavailable'
            : answered;
        const parkBesideWork = async (): Promise<
          DaemonChatTurnLaunchResult | undefined
        > => {
          if (!waitForWork || !options.handBack) return undefined;
          const { route } = billing ?? {};
          const mayPark = !mustNotPark(current, input.scope);
          if (
            !mayPark &&
            (!startsAgentRun || ownerAtStart === undefined || !route)
          )
            return undefined;
          const chatIn = ({ tabsFile }: ChatState): ChatTab | undefined =>
            tabsFile.tabs.find(({ id }) => id === input.chatId);
          const payerNow = async (): Promise<
            | ((chat: ChatTab) => ChatTurnLaunchAttemptRecord['queuedPayer'])
            | undefined
          > => {
            const tab = chatIn(
              await repository.getState(input.scope, {
                chatIds: [input.chatId],
              }),
            );
            return (
              tab &&
              (await queuedAgentPayer?.({
                key: attempt,
                tab,
                intent: startIntent,
              }))
            );
          };
          const readPayer = mayPark
            ? undefined
            : await payerNow().catch(() => undefined);
          if (!mayPark && !readPayer) return undefined;
          const stopWaiting = waitForWork();
          let result: DaemonChatTurnLaunchResult | undefined;
          try {
            result = await parkUnlessRefused(
              repository,
              input.scope,
              current,
              turnRunId,
              startIntent,
              readPayer &&
                ((state, view): ChatTurnLaunchAttemptRecord['queuedPayer'] => {
                  const chat = chatIn(state);
                  const confirmed = chat && readPayer(chat);
                  return confirmed?.payer === route &&
                    confirmed?.owner === ownerAtStart &&
                    waitingAgentRows(view, state.runtimeByChatId, input.scope) <
                      WAITING_AGENT_ROWS_PER_TASK
                    ? confirmed
                    : undefined;
                }),
            );
            return result;
          } finally {
            if (result?.disposition !== 'parked') stopWaiting();
          }
        };
        if (scopedHold && outcome === 'accepted') earlier?.release();
        else if (scopedHold && outcome !== 'outcome_unknown') {
          scopedHold.release();
          if (earlier) scopedRuns.set(chatKey, earlier);
          else scopedRuns.delete(chatKey);
        }
        if (outcome === 'accepted' && !input.desktop) {
          for (const [key, run] of acceptedRuns)
            if (!runUnderWay(run.turnRunId)) acceptedRuns.delete(key);
          acceptedRuns.set(messageKey(input), {
            attemptRef: record.attemptRef,
            turnRunId,
          });
        }
        if (outcome === 'outcome_unknown') return holdUntilEnd();
        if (outcome !== 'accepted') handedToWorker.delete(record.attemptRef);
        if (outcome === 'stop_requested') {
          const stopped = await endStoppedClaim(
            repository,
            input.scope,
            current,
            stopping.stopRequestId,
          );
          return stopped
            ? disposition(stopped)
            : await settle(
                repository,
                refusedInput,
                'rejected',
                'harness_unavailable',
              );
        }
        if (typeof outcome === 'object' && 'refusalDetails' in outcome)
          return outcome;
        if (outcome === 'accepted') input.queueDispatch?.reportHandoff?.(true);
        if (typeof outcome === 'object' && 'settle' in outcome) {
          let returned: boolean | ChatTurnLaunchAttemptRecord;
          try {
            if (rowEnd !== undefined)
              return await settle(
                repository,
                refusedInput,
                'rejected',
                'harness_unavailable',
                false,
                undefined,
                undefined,
                undefined,
                rowEnd,
              );
            returned = await untilWritten((writable) =>
              returnToQueue(writable, input.scope, current, outcome.row, {
                expired: outcome.expired,
                approvalMoved: outcome.approvalMoved === true,
              }),
            );
          } finally {
            outcome.settle();
          }
          if (typeof returned === 'object') return disposition(returned);
          if (
            returned &&
            billingRefused &&
            startIntent.billing?.from === 'composer'
          )
            throw new BillingMovedError(billingRefused, true);
          if (returned && senderAnswer?.status === 'unknown')
            throw senderUnchecked(
              current.queueEntryId ?? '',
              current,
              senderAnswer,
            );
          if (returned)
            throw new DaemonChatTurnWithdrawnError(
              current.queueEntryId ?? '',
              current,
              ownerUnread ? 'policy_unavailable' : outcome.waitFor,
            );
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
          );
        }
        if (deviceRefused && outcome === 'harness_unavailable')
          return await refuseDevice(deviceRefused);
        if (
          !current.queueEntryId &&
          botRefused &&
          outcome === 'harness_unavailable'
        ) {
          const stopped = await cancelUnstarted(repository, input, 'claimed');
          if (stopped) return disposition(stopped);
        }
        if (
          outcome === 'foreground_held' &&
          !input.retry &&
          !input.scoped &&
          !input.desktop &&
          options.handBack &&
          !mustNotPark(current, input.scope)
        ) {
          const holder =
            options.wakeBlocker?.(attempt) ??
            options.foregroundBlocker?.(attempt);
          return await parkClaimed(
            repository,
            input.scope,
            current,
            holder?.turnId ?? turnRunId,
            startIntent,
          );
        }
        const besideWork = await parkBesideWork();
        if (besideWork) return besideWork;
        if (typeof outcome === 'object' && 'unsent' in outcome)
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            false,
            undefined,
            undefined,
            undefined,
            outcome.unsent,
          );
        if (typeof outcome === 'object')
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            false,
            outcome.missingSession,
          );
        if (outcome === 'history_unavailable')
          return await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            false,
            undefined,
            undefined,
            undefined,
            HISTORY_UNAVAILABLE,
          );
        if ((device || projectAgent) && outcome === 'foreground_held')
          return await refuseDevice(
            deviceBusy(current, projectAgent ? true : undefined),
          );
        return outcome === 'harness_unavailable' ||
          outcome === 'foreground_held'
          ? await settle(
              repository,
              refusedInput,
              'rejected',
              'harness_unavailable',
              outcome === 'foreground_held',
              undefined,
              undefined,
              undefined,
              outcome !== 'harness_unavailable'
                ? undefined
                : agentRow && (await agentRowSwitched(repository, input, view))
                  ? QUEUED_AGENT_ROW_ENDED.agent
                  : billingRefused
                    ? BILLING_REFUSAL_SHOWN[billingRefused]
                    : ((queuedWorker
                        ? await billingChangedShown(
                            input.scope,
                            input.chatId,
                            startIntent,
                          )
                        : undefined) ??
                      (input.retry ? undefined : START_FAILED)),
            )
          : await settle(
              repository,
              { ...input, intent: acceptedIntent },
              outcome,
              undefined,
              undefined,
              undefined,
              undefined,
              pendingInstructions,
            ).catch((error: unknown) => {
              if (outcome === 'accepted') {
                unsavedRuns.set(
                  turnRunId,
                  started.get(record.attemptRef)?.storageDirectory,
                );
                endsUnrecorded = true;
                options.providerStop?.revoke(turnRunId, 'unrecorded');
                if (workerEnd) return holdUntilEnd();
              }
              throw error;
            });
      });
      if ('refusalDetails' in launched) {
        const details = await launched.refusalDetails;
        return await exclusive(record.attemptRef, async () => {
          const refused = await settle(
            repository,
            refusedInput,
            'rejected',
            'harness_unavailable',
            false,
            details.missingSession,
            undefined,
            undefined,
            details.historyUnavailable ? HISTORY_UNAVAILABLE : details.unsent,
          );
          if (
            refused.disposition === 'rejected' ||
            refused.disposition === 'stopped'
          )
            declinedRuns.delete(turnRunId);
          return refused;
        });
      }
      if (launched.disposition === 'accepted' && !input.host) {
        if (
          startedAt !== undefined &&
          record.hiddenContext?.kind === 'canopy-watcher-event'
        )
          options.onWatcherTurn?.({
            target: { ...input.scope, chatId: input.chatId },
            messageId: input.messageId,
            startedAt,
          });
        await confirmMode();
      }
      return launched;
    } finally {
      inFlight.delete(record.attemptRef);
      handingOff.delete(record.attemptRef);
      if (options.providerStop?.unconfirmed?.(turnRunId))
        await confirmMode(true);
      else if (!endsUnrecorded) handedToWorker.delete(record.attemptRef);
    }
  };

  const waitsInQueue = (record: ChatTurnLaunchAttemptRecord): boolean =>
    record.queueEntryId !== undefined &&
    (record.state === 'admitted' ||
      record.state === 'parked' ||
      (record.state === 'claimed' &&
        record.claim?.consuming !== true &&
        inFlight.has(record.attemptRef)));

  type StopHolds = {
    readonly hold: (turnRunId: string | undefined) => void;
    writing?: string;
  };
  const holdingChildren = async <T>(
    scope: LaunchInput['scope'],
    pressed: string | undefined,
    stop: (holds: StopHolds) => Promise<T>,
  ): Promise<T> => {
    const releases = new Map<string, () => void>();
    const holds: StopHolds = {
      hold: (turnRunId) => {
        if (turnRunId === undefined || releases.has(turnRunId)) return;
        const release = options.providerStop?.holdChildren?.(turnRunId);
        if (release) releases.set(turnRunId, release);
      },
    };
    const unchanged = async (turnRunId: string): Promise<boolean> => {
      try {
        return (await readAttempts(requireRepository(), scope))
          .toLedger()
          .records.some(
            ({ state, claim }) =>
              claim?.turnRunId === turnRunId &&
              (state === 'accepted' || state === 'claimed'),
          );
      } catch {
        return false;
      }
    };
    holds.hold(pressed);
    try {
      return await stop(holds);
    } catch (error) {
      const { writing } = holds;
      if (writing !== undefined && !(await unchanged(writing)))
        releases.delete(writing);
      throw error;
    } finally {
      for (const release of releases.values()) release();
    }
  };

  const mayHaveRun = (record: ChatTurnLaunchAttemptRecord): boolean =>
    record.state === 'claimed' &&
    record.claim !== undefined &&
    record.claim.host === undefined &&
    record.claim.consuming !== false &&
    !declinedRuns.has(record.claim.turnRunId) &&
    !inFlight.has(record.attemptRef);

  const stopAttempt = async (
    holds: StopHolds,
    scope: LaunchInput['scope'],
    locate: (
      view: ChatTurnLaunchAttemptsView,
    ) => ChatTurnLaunchAttemptRecord | undefined,
    matches: (record: ChatTurnLaunchAttemptRecord) => boolean,
    stopRequestId: string,
    policy: StopPolicy,
  ): Promise<DaemonChatTurnAttemptStopOutcome> => {
    const repository = requireRepository();
    let seen = await readAttempts(repository, scope);
    let target = locate(seen);
    let isTarget = matches;
    for (let follows = 0; target; follows += 1) {
      if (follows > MAX_STOP_FOLLOWS) throw providerStopUnserved();
      const located = target;
      const outcome = await stopLocated(
        holds,
        repository,
        scope,
        seen,
        located,
        isTarget,
        stopRequestId,
        policy,
      );
      if (outcome !== 'moved' && outcome !== 'already_settled') return outcome;
      if (!policy.follow) return 'already_settled';
      seen = await readAttempts(repository, scope);
      const left = seen.find(located.attemptRef);
      const next =
        (left && wentOnAs(seen, left)) ??
        (outcome === 'moved' && left?.revision !== located.revision
          ? left
          : undefined);
      if (!next) return 'already_settled';
      isTarget = (record): boolean =>
        record.attemptRef === next.attemptRef &&
        !(record.queueRowEdited && waitsInQueue(record));
      target = next;
    }
    return 'not_found';
  };

  const stopLocated = async (
    holds: StopHolds,
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    seen: ChatTurnLaunchAttemptsView,
    located: ChatTurnLaunchAttemptRecord,
    matches: (record: ChatTurnLaunchAttemptRecord) => boolean,
    stopRequestId: string,
    policy: StopPolicy,
  ): Promise<DaemonChatTurnAttemptStopOutcome | 'moved'> => {
    const { runningOnly, explicit, drainedFrom } = policy;
    const stopsSetupWait =
      policy.follow === true &&
      !explicit &&
      (await waitsForSetup(scope, located)) &&
      (await repository.getState(scope, { chatIds: [] })).runtimeByChatId[
        located.chatId
      ]?.queuedMessages?.[0]?.id === located.queueEntryId;
    const eligible = (
      record: ChatTurnLaunchAttemptRecord,
      view: ChatTurnLaunchAttemptsView,
    ): boolean => {
      if (!matches(record)) return false;
      if (
        policy.runningTurnOnly &&
        !(stopsSetupWait && isUnclaimedRow(record)) &&
        (record.state === 'parked' ||
          waitsForItsTurn(view.toLedger().records, record))
      )
        return false;
      if (drainedFrom) {
        const origin = view.find(drainedFrom);
        const reached = origin && wentOnAs(view, origin);
        if (
          !reached ||
          (reached !== record && wentOnAs(view, record) !== reached)
        )
          return false;
      }
      return (
        policy.withdrawWaiting === true ||
        !waitsInQueue(record) ||
        (policy.follow === true &&
          ((record.state === 'claimed' && record.claim?.host === undefined) ||
            (stopsSetupWait && isUnclaimedRow(record)) ||
            startsAgain(view.toLedger().records, record)))
      );
    };
    if (eligible(located, seen)) holds.hold(located.claim?.turnRunId);
    if (
      policy.follow &&
      located.state === 'claimed' &&
      turns.has(located.attemptRef)
    )
      await transition(
        repository,
        { scope, ...located },
        (current, _state, view) =>
          current.state === 'claimed' &&
          current.claim?.consuming !== undefined &&
          current.stopRequestId === undefined &&
          !(
            current.claim.consuming &&
            options.queuedExpired?.(current.attemptRef)
          ) &&
          eligible(current, view)
            ? { ...current, stopRequestId }
            : undefined,
      ).catch(() => undefined);
    const preparing = handingOff.get(located.attemptRef);
    if (preparing && !runningOnly) {
      const view = await readAttempts(repository, scope);
      const record = view.find(located.attemptRef);
      if (record?.state === 'claimed' && eligible(record, view)) {
        preparing.stopRequestId ??= stopRequestId;
        preparing.asked.abort();
      }
    }
    if (options.mainHosted) {
      const hosted = options.mainHosted;
      const relay = await exclusive(located.attemptRef, async () => {
        const view = await readAttempts(repository, scope);
        const record = view.find(located.attemptRef);
        if (
          !record ||
          !eligible(record, view) ||
          record.state !== 'accepted' ||
          record.claim?.host !== 'electron_main'
        )
          return undefined;
        const id = record.claim.turnRunId;
        hosted.stopAsked(id);
        const controls = hosted.controls(id);
        if (controls)
          return { id, pending: controls.stop(), ending: undefined };
        const ending = hosted.ending(id);
        if (!ending) throw providerStopUnserved();
        return { id, pending: undefined, ending };
      });
      if (relay?.ending)
        await Promise.race([
          relay.ending.catch(() => undefined),
          new Promise<void>((resolve) => {
            AbortSignal.timeout(15000).addEventListener(
              'abort',
              () => resolve(),
              { once: true },
            );
          }),
        ]);
      else if (relay?.pending) {
        if (!(await relay.pending)) throw providerStopUnserved();
        return exclusive(located.attemptRef, async () => {
          let outcome: DaemonChatTurnAttemptStopOutcome = 'already_settled';
          let recorded = false;
          await repository.transactWith(
            scope,
            (_state, _revision, tx) => {
              const view = tx.turnLaunchAttempts;
              const record = view?.find(located.attemptRef);
              if (
                !view ||
                !record ||
                !eligible(record, view) ||
                record.claim?.turnRunId !== relay.id ||
                record.state !== 'ended' ||
                record.outcome !== 'cancelled'
              )
                throw providerStopUnserved();
              if (!record.stopRequestId) {
                view.put({ ...record, stopRequestId });
                recorded = true;
                outcome = 'stopped';
              } else if (record.stopRequestId === stopRequestId)
                outcome = 'stopped';
              return [];
            },
            { source: 'renderer-command', chatIds: [located.chatId] },
          );
          if (recorded) tally.stopped += 1;
          return outcome;
        });
      }
    }
    return exclusive(located.attemptRef, async () => {
      const view = await readAttempts(repository, scope);
      const record = view.find(located.attemptRef);
      if (!record || !eligible(record, view)) return 'not_found';
      holds.hold(record.claim?.turnRunId);
      const left = record.claim?.host ? undefined : record.claim?.turnRunId;
      const port = options.providerStop;
      if (
        left &&
        port &&
        record.state === 'ended' &&
        record.outcome === 'cancelled' &&
        record.stopRequestId &&
        (port.held(left) || port.unconfirmed?.(left))
      ) {
        runEnds.tell(scope, record);
        port.revoke(left);
      }
      if (
        (record.state === 'stopped' ||
          (record.state === 'ended' && record.outcome === 'cancelled')) &&
        record.stopRequestId === stopRequestId
      ) {
        await retractQuitRecord(repository, record.attemptRef).catch(
          () => undefined,
        );
        return 'stopped';
      }
      const { state } = record;
      const run = record.claim?.turnRunId;
      const stop = options.providerStop;
      const already = policy.revoked?.stopProvider() === true;
      const held = already || (run !== undefined && stop?.held(run) === true);
      const unconfirmed =
        state === 'claimed' &&
        record.claim?.host === undefined &&
        run !== undefined &&
        (already || stop?.unconfirmed?.(run) === true);
      if (unconfirmed && (runningOnly || policy.withdrawal)) return 'not_found';
      if (state === 'accepted' || unconfirmed) {
        if (record.claim?.host === 'electron_main')
          throw providerStopUnserved();
        if (run && stop?.finished?.(run)) return 'already_settled';
        if (!run || !stop || !(unconfirmed || held)) {
          if (run && stop?.ending?.(run)) return 'already_settled';
          throw providerStopUnserved();
        }
        holds.writing = run;
        const ended = await transition(
          repository,
          { scope, ...record },
          (current, _state, latest) =>
            current.state === state && eligible(current, latest)
              ? {
                  ...current,
                  state: 'ended',
                  outcome: 'cancelled',
                  stopRequestId,
                }
              : undefined,
        ).catch(async (error: unknown) => {
          const saved = await readAttempts(repository, scope).then(
            (latest) => latest.find(record.attemptRef),
            () => undefined,
          );
          if (
            saved?.state !== 'ended' ||
            saved.outcome !== 'cancelled' ||
            saved.stopRequestId !== stopRequestId
          )
            throw error;
          forgetAdmitted(saved.attemptRef);
          started.delete(saved.attemptRef);
          await retractQuitRecord(repository, saved.attemptRef).catch(
            () => undefined,
          );
          return saved;
        });
        if (!ended) {
          delete holds.writing;
          return 'already_settled';
        }
        runEnds.tell(scope, ended);
        tally.stopped += 1;
        if (!already) stop.revoke(run);
        return 'stopped';
      }
      if (runningOnly) return 'not_found';
      if (
        policy.withdrawal &&
        withdrawing.get(withdrawalKey({ ...record, scope }))?.keepsText
      )
        return 'already_settled';
      if (
        explicit &&
        ((record.state === 'stopped' && withdrawnByApp(view, record)) ||
          (record.state === 'ended' &&
            record.claim?.host === 'electron_main' &&
            !record.stopRequestId &&
            !record.promptAcceptedKey &&
            (record.outcome === 'cancelled' ||
              (record.outcome === 'failed' && record.promptNotHandedOver))))
      ) {
        const marked = await transition(
          repository,
          { scope, ...record },
          (current, _state, latest) =>
            current.revision === record.revision && eligible(current, latest)
              ? { ...current, stopRequestId }
              : undefined,
        );
        return marked ? 'stopped' : 'not_found';
      }
      const parked = record.state === 'parked';
      const cameBack = startsAgain(view.toLedger().records, record);
      if (
        record.state !== 'admitted' &&
        record.state !== 'claimed' &&
        !(
          parked &&
          (policy.withdrawWaiting === true || policy.stopParked || cameBack)
        )
      )
        return 'already_settled';
      let rowGone = false;
      const stopped = await transition(
        repository,
        { scope, ...record },
        (current, { runtimeByChatId }, latest) => {
          if (
            current.state !== record.state ||
            current.revision !== record.revision ||
            !eligible(current, latest) ||
            (current.stopRequestId === undefined &&
              options.queuedExpired?.(current.attemptRef))
          )
            return undefined;
          rowGone =
            cameBack &&
            current.state !== 'claimed' &&
            runtimeByChatId[current.chatId]?.queuedMessages?.some(
              ({ id }) => id === current.queueEntryId,
            ) !== true;
          return rowGone
            ? undefined
            : {
                ...current,
                ...(mayHaveRun(current)
                  ? { state: 'ended' as const, outcome: 'cancelled' as const }
                  : {
                      state: 'stopped' as const,
                      reason: 'stopped_before_handoff',
                    }),
                stopRequestId: current.stopRequestId ?? stopRequestId,
              };
        },
        'cancelled',
        undefined,
        parked || cameBack || (record.state === 'admitted' && !record.claim)
          ? record.queueEntryId
          : undefined,
        undefined,
        ({ state }) =>
          state === 'ended'
            ? UNCONFIRMED_INPUT_REASON
            : stopsSetupWait
              ? CHECKOUT_STOPPED
              : undefined,
        undefined,
        undefined,
        stopsSetupWait ||
          (policy.keepPrompt === true && record.state !== 'claimed') ||
          (cameBack && !policy.withdrawal),
      );
      if (stopped) {
        tally.stopped += 1;
        if (run !== undefined) {
          declinedRuns.delete(run);
          unsavedRuns.delete(run);
        }
        runEnds.tell(scope, stopped);
        return 'stopped';
      }
      if (rowGone) return 'already_settled';
      if (policy.follow) return 'moved';
      return parked ? 'not_found' : 'already_settled';
    });
  };

  const foregroundFree = (
    key: DaemonChatTurnAttemptKey,
    ownRunId?: string,
  ): boolean => {
    if (
      starts
        .get(chatOf(key))
        ?.some(({ messageId }) => messageId !== key.messageId) ||
      options.ownershipAllowsAdmissionNow?.(key) !== true
    )
      return false;
    const others = (
      blocker: { readonly turnId: string } | undefined,
    ): boolean => blocker !== undefined && blocker.turnId !== ownRunId;
    return (
      !others(options.foregroundBlocker?.(key)) &&
      !others(options.wakeBlocker?.(key))
    );
  };

  const retireWaiting = (
    scope: LaunchInput['scope'],
    attempt: Pick<
      ChatTurnLaunchAttemptRecord,
      'attemptRef' | 'chatId' | 'messageId'
    >,
    queueEntryId: string | undefined,
    reason: CoreChatTurnLaunchRefusal,
    shown?: string,
    source: 'marked' | 'unmarked' | AgentRecovery = 'marked',
    refused?: number,
    canceled?: ChatTurnLaunchAttemptRecord,
    holdsFence = false,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
    exclusive(attempt.attemptRef, async () => {
      const ended = await transition(
        requireRepository(),
        {
          scope,
          ...attempt,
          holdsFence,
          ...(typeof source === 'object' && { recoveringAgent: source }),
        },
        (record, current, view) =>
          record.state === 'admitted' &&
          !record.claim &&
          (canceled === undefined ||
            (queueEntryId !== undefined &&
              waitsUnchanged(current, view, record, canceled, queueEntryId))) &&
          (refused === undefined ||
            (record.revision === refused &&
              view.forMessage(record.chatId, record.messageId)?.attemptRef ===
                record.attemptRef)) &&
          (source !== 'marked' || record.queuedBehindHost !== undefined) &&
          record.queueEntryId === queueEntryId
            ? { ...record, state: 'rejected', reason }
            : undefined,
        'failed',
        canceled && ((current): boolean => isStopped(current, canceled.chatId)),
        undefined,
        undefined,
        shown,
      );
      if (ended) countRefused(reason);
      return ended;
    });

  const endWaiting = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    found: ChatTurnLaunchAttemptRecord,
    queueEntryId: string,
    recoveringAgent = false,
    shown = QUEUED_FOR_MAIN_UNSERVED,
    behindReply = false,
    holdsFence = false,
  ): Promise<'ended' | 'held' | undefined> => {
    const recovery: AgentRecovery | undefined = recoveringAgent
      ? { rowId: queueEntryId, marked: !!found.queuedBehindHost }
      : undefined;
    const ended =
      found.state === 'parked'
        ? (
            await retireParked(
              repository,
              { scope, ...found },
              found.attemptRef,
              queueEntryId,
              'harness_unavailable',
              shown,
              recovery,
              behindReply ? found : undefined,
              holdsFence,
            )
          )?.kind === 'settled'
        : await retireWaiting(
            scope,
            found,
            queueEntryId,
            'harness_unavailable',
            shown,
            recovery ?? 'unmarked',
            undefined,
            behindReply ? found : undefined,
            holdsFence,
          );
    return ended ? 'ended' : recovery?.held ? 'held' : undefined;
  };

  const giveToMain = async (
    request: QueuedRequest,
    queueEntryId: string,
  ): Promise<'marked' | 'ended' | 'ordinary' | 'held' | undefined> => {
    const { mainHosted } = options;
    if (!mainHosted) return undefined;
    const repository = requireRepository();
    const { projectId, worktreeId, chatId, userMessageId: messageId } = request;
    const scope = { projectId, worktreeId };
    const found = (await readAttempts(repository, scope)).forMessage(
      chatId,
      messageId,
    );
    const toMain =
      mainHosted.offersServed &&
      mainChecksAtClaim(request) &&
      !found?.agentSend &&
      !found?.agentSent;
    if (!found) {
      if (request.remoteInput) return undefined;
      if (
        toMain &&
        !(await Promise.resolve(
          options.fileRoots?.voiceRoot?.(scope, queuedRepoId(request)),
        ).catch(() => null))
      )
        return undefined;
      const legacy: AgentRecovery = { rowId: queueEntryId, legacy: true };
      const adopted = await adoptQueued(
        request,
        mainHosted.offersServed && rowIsAgents(request) ? legacy : undefined,
      );
      if (legacy.held) return 'held';
      if (adopted?.queueEntryId !== queueEntryId) return undefined;
      if (adopted.state === 'rejected') return 'ended';
      return adopted.queuedBehindHost ? 'marked' : undefined;
    }
    if (
      found.queueEntryId !== queueEntryId ||
      !waitsUnmarked(found) ||
      preflights.has(found.attemptRef) ||
      inFlight.has(found.attemptRef)
    )
      return undefined;
    const botHere = await runsBotHere(repository, scope, found, request);
    if (
      (onlyAWatcherSent(request) || queuedProjectSchedule(found, request)) &&
      (botHere || !isBotProjectId(projectId)) &&
      !found.agentSend &&
      !found.agentSent &&
      CoreChatTurnLaunchIntentSchema.safeParse(found.intent).success &&
      (botHere ||
        !mainHosted.offersServed ||
        recordedRevision(found.attemptRef) !== undefined)
    )
      return 'ordinary';
    if (toMain && !botHere)
      return (await markQueuedForMain(repository, scope, found))
        ? 'marked'
        : undefined;
    return endWaiting(
      repository,
      scope,
      found,
      queueEntryId,
      mainHosted.offersServed && rowIsAgents(request),
    );
  };

  const retireRefusedAnswer = (
    scope: LaunchInput['scope'],
    chatId: string,
    messageId: string,
    attemptRef: string,
    reason: CoreChatTurnLaunchRefusal,
    still: () => boolean = () => true,
  ): Promise<void> =>
    exclusive(attemptRef, async () => {
      await requireRepository().transactWith(
        scope,
        (current, _revision, transaction) => {
          const view = transaction.turnLaunchAttempts;
          const record = view?.find(attemptRef);
          if (
            !view ||
            !record ||
            record.chatId !== chatId ||
            record.messageId !== messageId ||
            !still()
          )
            return [];
          const rollback = unclaimedAnswerMutations(current, view, record);
          if (!rollback.length) return [];
          view.put({ ...record, state: 'rejected', reason });
          forgetAdmitted(attemptRef);
          countRefused(reason);
          return rollback;
        },
        {
          source: 'renderer-command',
          mutationId: `turn-launch:${attemptRef}:answer-retired`,
          chatIds: [chatId],
          messageAnchor: { messageId },
        },
      );
    });

  const followUpBilling: DaemonChatTurnAttempts['followUpBilling'] =
    facts.claudeBilling &&
    (async ({ chat: key, tab, intent, waits, onDefaultRoute }) => {
      const blockOf = await facts.claudeBilling?.(key);
      if (!blockOf) return undefined;
      const blocks = (chat: FollowUpTab): ReturnType<typeof blockOf> =>
        blockOf(
          chat.aiCreditsRouting,
          chat.subscriptionBillingOverride === true,
          intent?.billing !== undefined,
        );
      const asked = { model: intent?.model ?? NO_LAUNCH_MODEL };
      const namesModel = (chat: FollowUpTab): boolean =>
        namedLaunchModel({ tab: chat, intent: asked, retry: false }) !== null;
      const chosen =
        waits && blocks(tab) && !namesModel(tab)
          ? await chooseLaunchModel({
              workspaceId: key.scope.projectId,
              tab,
              intent: asked,
              retry: false,
              routeTrusted: false,
              modelDefault: options.modelDefault,
            })
          : undefined;
      if (chosen?.ok && chosen.route) onDefaultRoute?.(chosen.route);
      return (chat) => {
        const named = namesModel(chat);
        if (
          !named &&
          blocks(chat) &&
          (!chosen || chat.providerType !== tab.providerType)
        )
          return 'needs_default';
        const provider = named
          ? chat.providerType
          : chosen?.ok
            ? chosen.route?.provider
            : undefined;
        return provider === 'claude' ? blocks(chat) : undefined;
      };
    });

  const payerFieldsOf = (tab: ChatTab): string =>
    stableStringify([
      tab.providerType ?? null,
      tab.executionHarness ?? null,
      tab.model ?? null,
      tab.aiCreditsRouting ?? null,
      tab.subscriptionBillingOverride ?? null,
      tab.executionContext ?? null,
    ]);
  const ownerOfRow = async (
    chat: Pick<LaunchInput, 'scope' | 'chatId'>,
    { queuedPayer }: Pick<ChatTurnLaunchAttemptRecord, 'queuedPayer'>,
  ): Promise<'same' | 'other' | 'unread'> => {
    const owner = await facts.payingOwner?.(chat);
    if (owner === undefined) return 'unread';
    return owner === queuedPayer?.owner ? 'same' : 'other';
  };
  const queuedAgentPayer: DaemonChatTurnAttempts['queuedAgentPayer'] =
    facts.turnPayer &&
    (async ({ key, tab, intent }) => {
      const found = await facts.turnPayer?.(
        { ...key, attemptRef: randomUUID() },
        intent,
      );
      const appNamesPayer =
        found === 'aiCredits' ||
        (found === undefined &&
          harnessOf(tab, intent.defaultRoute, new Set()) === 'opencode');
      const vouched = appNamesPayer ? await askWhoPays(key, intent) : undefined;
      const named = isVouched(vouched)
        ? vouched.attestedBilling?.route
        : undefined;
      const confirmed = appNamesPayer ? named : found;
      const payer =
        found === undefined || confirmed === found ? confirmed : undefined;
      const owner = payer && (await facts.payingOwner?.(key));
      const read = payerFieldsOf(tab);
      return (chat) =>
        payer && owner !== undefined && payerFieldsOf(chat) === read
          ? { payer, owner }
          : undefined;
    });

  const agentRowSwitched = async (
    repository: ChatStateV2Repository,
    { scope, chatId, intent }: Pick<LaunchInput, 'scope' | 'chatId' | 'intent'>,
    view: ChatTurnLaunchAttemptsView,
  ): Promise<boolean> => {
    const { tabsFile } = await repository.getState(scope, {
      chatIds: [chatId],
    });
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') return false;
    const runs = await onItsDefault({ scope }, tab, intent);
    return wasSwitchedToAnotherAgent({
      tab,
      intent: runs,
      movedFrom: movedFromAttempts(view, chatId, tab, runs),
    });
  };
  const agentRowEndOf = async (
    repository: ChatStateV2Repository,
    { scope, chatId, intent }: Pick<LaunchInput, 'scope' | 'chatId' | 'intent'>,
    record: ChatTurnLaunchAttemptRecord,
    view: ChatTurnLaunchAttemptsView,
  ): Promise<string | undefined> => {
    const state = await repository.getState(scope, { chatIds: [chatId] });
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') return undefined;
    const runs = await onItsDefault({ scope }, tab, intent);
    return queuedAgentRowEnd({
      tab,
      intent: runs,
      movedFrom: movedFromAttempts(view, chatId, tab, runs),
      byAutomation:
        record.automationRun === true ||
        sentByAutomation(queuedRowForAttempt(state, scope, record)?.request),
      cowork: isCoworkRoot(scope.projectId, intent.cwdRootId),
    });
  };
  const senderQuestion = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    record: ChatTurnLaunchAttemptRecord,
  ): Promise<() => Promise<DaemonAgentSendAnswer>> => {
    const { chatId, messageId, agentSend } = record;
    const row = queuedRowForAttempt(
      await repository.getState(scope, { chatIds: [chatId] }),
      scope,
      record,
    )?.request;
    const sender = {
      agentSent: row?.agentSent,
      provenance: agentSend?.provenance,
      hiddenContext: agentSend?.hiddenContext,
      ...(row?.agentSendSetup && { setup: row.agentSendSetup }),
    };
    return async () =>
      (await options.agentSendCheck?.({
        ...scope,
        chatId,
        messageId,
        sender,
      })) ?? { status: 'unknown' };
  };
  const senderUnchecked = (
    queueEntryId: string,
    attempt: DaemonChatTurnWithdrawnError['attempt'],
    { unanswered }: Extract<DaemonAgentSendAnswer, { status: 'unknown' }>,
  ): DaemonChatTurnWithdrawnError =>
    new DaemonChatTurnWithdrawnError(
      queueEntryId,
      attempt,
      'desktop_app',
      unanswered && (options.refusedRetryMs ?? APP_WORK_RETRY_MS),
    );
  const agentRowOutcome = (
    record: ChatTurnLaunchAttemptRecord,
    scope: LaunchInput['scope'],
    error: unknown,
  ): unknown => {
    if (!isDaemonQueuedAgentRow(record, scope)) return error;
    const waits = (
      waitFor: 'policy_unavailable' | 'approval_unavailable',
    ): DaemonChatTurnWithdrawnError =>
      new DaemonChatTurnWithdrawnError(
        record.queueEntryId ?? '',
        record,
        waitFor,
      );
    if (couldNotRead(error)) return waits('policy_unavailable');
    if (error instanceof UnsureLaunchRefusalError) return error;
    const reason = refusalReason(error);
    if (
      reason === 'billing_choice_changed' ||
      reason === 'billing_choice_missing'
    )
      return new QueuedPreparationRefusal(QUEUED_AGENT_ROW_ENDED.payer);
    if (reason === 'approval_widened')
      return new QueuedPreparationRefusal(QUEUED_AGENT_ROW_ENDED.approval);
    if (reason === 'approval_unavailable') return waits(reason);
    return error instanceof CanopyOperationError &&
      (error.payload.message === CODEX_SETTINGS_UNREAD ||
        error.payload.message === CLAUDE_FOLDER_UNREAD)
      ? waits('policy_unavailable')
      : error;
  };

  const billingChangedShown = async (
    scope: LaunchInput['scope'],
    chatId: string,
    stored: unknown,
  ): Promise<string | undefined> => {
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored);
    if (!followUpBilling || !intent.success) return undefined;
    try {
      const { tabsFile } = await requireRepository().getState(scope, {
        chatIds: [chatId],
      });
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab) return undefined;
      const route = intent.data.defaultRoute;
      const blockOf = await followUpBilling({
        chat: { scope, chatId },
        tab,
        intent: intent.data,
        waits: true,
      });
      const block = blockOf?.(
        route ? { ...tab, providerType: route.provider } : tab,
      );
      if (block === 'needs_default') return undefined;
      return (
        block &&
        followUpBillingShown(
          block,
          'over',
          options.mainHosted?.offersServed === true,
        )
      );
    } catch {
      return undefined;
    }
  };

  const waitToEnd =
    options.refusedEndWait ??
    ((delayMs: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, delayMs).unref?.();
      }));
  const endRefusedRow = async (
    scope: LaunchInput['scope'],
    attempt: ChatTurnLaunchAttemptRecord,
    error: unknown,
  ): Promise<boolean> => {
    const end = queuedRefusalEnd(error);
    if (!end) return false;
    const shown =
      (end.reason === 'native_auth' &&
        !isLoginRefusalMessage(end.shown) &&
        (await billingChangedShown(scope, attempt.chatId, attempt.intent))) ||
      end.shown;
    for (let delayMs = 250; ; delayMs *= 2) {
      const repository = options.getRepository();
      if (options.closing?.() || !repository) return false;
      try {
        const ended = await retireWaiting(
          scope,
          attempt,
          attempt.queueEntryId,
          end.reason,
          shown,
          'unmarked',
          attempt.revision,
        );
        if (ended) return false;
        const newest = (await readAttempts(repository, scope)).forMessage(
          attempt.chatId,
          attempt.messageId,
        );
        return (
          newest?.state === 'admitted' &&
          !newest.claim &&
          newest.queueEntryId === attempt.queueEntryId &&
          (newest.attemptRef !== attempt.attemptRef ||
            newest.revision !== attempt.revision)
        );
      } catch (failure) {
        if (delayMs > 2_000) {
          options.onError?.(failure, 'chat-turn-launch:end-refused');
          return false;
        }
        await waitToEnd(delayMs);
      }
    }
  };

  const refusedTries = new Map<string, { revision: number; tries: number }>();
  const tryAgain = (
    record: ChatTurnLaunchAttemptRecord,
    error: unknown,
  ): QueuedLaunchTriedAgainError | undefined => {
    if (!(error instanceof UnsureLaunchRefusalError)) return undefined;
    if (error.unsure === 'keeps_place') return undefined;
    if (error.unsure === 'unanswered')
      return new QueuedLaunchTriedAgainError(error);
    const known = refusedTries.get(record.attemptRef);
    const tries = known?.revision === record.revision ? known.tries : 0;
    if (tries >= REFUSED_RETRIES) return undefined;
    refusedTries.set(record.attemptRef, {
      revision: record.revision,
      tries: tries + 1,
    });
    return new QueuedLaunchTriedAgainError(
      error,
      (options.refusedRetryMs ?? REFUSED_RETRY_MS) * 2 ** tries,
    );
  };

  const endUnconfirmed = async (
    run: DaemonChatTurnRun,
  ): Promise<DaemonChatTurnRunEnd> => {
    let ended: DaemonChatTurnRunEnd = 'already_settled';
    let settled: ChatTurnLaunchAttemptRecord | undefined;
    const repository = requireRepository();
    const claimed = (await readAttempts(repository, run.scope)).find(
      run.attemptRef,
    );
    if (run.mayStillRun && claimed?.queueEntryId !== undefined)
      mayStillRun.add(run.attemptRef);
    const unanswered =
      claimed && !run.revoked
        ? await transition(
            repository,
            { ...claimed, scope: run.scope },
            (record) =>
              record.state === 'claimed' &&
              record.claim?.turnRunId === run.turnRunId &&
              record.queueEntryId === undefined &&
              record.stopRequestId === undefined
                ? {
                    ...record,
                    state: 'rejected',
                    reason: 'delivery_unconfirmed',
                  }
                : undefined,
            'failed',
            undefined,
            undefined,
            undefined,
            run.mayStillRun
              ? AGENT_START_MAY_STILL_RUN
              : AGENT_START_UNCONFIRMED,
          )
        : undefined;
    if (unanswered) {
      started.delete(run.attemptRef);
      forgetAdmitted(run.attemptRef);
      runEnds.tell(run.scope, unanswered);
      return 'ended';
    }
    await repository.transactWith(
      run.scope,
      (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(run.attemptRef);
        if (!view || !record || record.claim?.turnRunId !== run.turnRunId)
          return [];
        if (run.revoked) {
          if (record.state !== 'claimed') return [];
          ended = 'ended';
          settled = view.put({
            ...record,
            state: 'ended',
            outcome: 'cancelled',
          });
          return turnRunMutations(current, view, settled, now());
        }
        if (record.state !== 'ended' || record.outcome !== 'cancelled')
          return [];
        ended = 'ended';
        return view.forMessage(record.chatId, record.messageId) === record
          ? [
              ...options.endTurn(
                current,
                record.chatId,
                record.messageId,
                'cancelled',
                undefined,
                showsMessage(current, record)
                  ? run.mayStillRun
                    ? AGENT_START_MAY_STILL_RUN
                    : UNCONFIRMED_INPUT_REASON
                  : undefined,
              ),
            ]
          : [];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-run-end:${run.attemptRef}:${randomUUID()}`,
        chatIds: [run.chatId],
      },
    );
    if (settled) {
      started.delete(run.attemptRef);
      forgetAdmitted(run.attemptRef);
      runEnds.tell(run.scope, settled);
    }
    return ended;
  };

  const { workOwnership } = options;
  const retried = async (run: () => Promise<unknown>): Promise<boolean> => {
    const delays = options.revokeRetryDelaysMs ?? REVOKE_RETRY_DELAYS_MS;
    for (let tried = 0; ; tried += 1) {
      try {
        await run();
        return true;
      } catch {
        const delay = delays[tried];
        if (delay === undefined || options.closing?.()) return false;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay).unref();
        });
      }
    }
  };

  const stopRevokedRun = async (
    attempt: AttemptRef,
    turnRunId: string,
  ): Promise<void> => {
    const { attemptRef } = attempt;
    let stopped = false;
    let refusedToStop = false;
    const stopProvider = (): boolean => {
      const stop = options.providerStop;
      if (
        !stopped &&
        stop &&
        (stop.held(turnRunId) || stop.unconfirmed?.(turnRunId) === true)
      ) {
        try {
          stop.revoke(turnRunId);
          stopped = true;
        } catch {
          refusedToStop = true;
          warnRevocationFailed(attemptRef, 'stop');
        }
      }
      return stopped;
    };
    stopProvider();
    const ended = await retried(async () => {
      const outcome = await holdingChildren(attempt.scope, turnRunId, (holds) =>
        stopAttempt(
          holds,
          attempt.scope,
          (view) => view.find(attemptRef),
          (record) => record.claim?.turnRunId === turnRunId,
          revokedStopKey(attemptRef),
          { revoked: { stopProvider } },
        ),
      );
      if (outcome !== 'not_found') return;
      await turns.get(attemptRef);
      if (
        !stopProvider() &&
        (options.providerStop?.held(turnRunId) ||
          options.providerStop?.unconfirmed?.(turnRunId) === true)
      )
        throw providerStopUnserved();
    });
    if (ended) return;
    if (options.closing?.()) return;
    revokeFailed += 1;
    const mayRun =
      !stopped &&
      (refusedToStop ||
        options.providerStop?.held(turnRunId) !== false ||
        options.providerStop?.unconfirmed?.(turnRunId) === true);
    const notice = mayRun
      ? REVOKED_TURN_STILL_RUNS
      : stopped
        ? REVOKED_TURN_TOLD_TO_STOP
        : REVOKED_TURN_NOT_RECORDED;
    warnRevocationFailed(attemptRef, mayRun ? 'stop' : 'record');
    const told = await retried(async () => {
      await requireRepository().transactWith(
        attempt.scope,
        (current) =>
          current.tabsFile.tabs.some(({ id }) => id === attempt.chatId)
            ? [
                {
                  type: 'message.upserted',
                  chatId: attempt.chatId,
                  afterMessageId: attempt.messageId,
                  message: {
                    id: revokeNoticeId(attempt.messageId),
                    role: 'system',
                    timestamp: (options.now ?? Date.now)(),
                    blocks: [{ type: 'text', text: notice }],
                  },
                },
              ]
            : [],
        {
          source: 'automation',
          mutationId: `turn-revoke-notice:${attemptRef}`,
          chatIds: [attempt.chatId],
        },
      );
    });
    if (!told) warnRevocationFailed(attemptRef, 'notice');
  };

  const withdrawRevoked = async (
    key: DaemonChatTurnAttemptKey,
    attemptRef: string,
  ): Promise<void> => {
    const withdrawn = await retried(async () => {
      const repository = requireRepository();
      const view = await readAttempts(repository, key.scope, {
        initializeIfMissing: false,
      });
      if (!view.find(attemptRef)) return;
      const record = await transition(
        repository,
        { ...key, attemptRef },
        (record) =>
          record.state === 'admitted' && !record.claim
            ? {
                ...record,
                state: 'stopped',
                reason: 'stopped_before_handoff',
                stopRequestId: revokedStopKey(attemptRef),
              }
            : undefined,
        'cancelled',
      );
      if (record) tally.stopped += 1;
    });
    if (withdrawn || options.closing?.()) return;
    revokeFailed += 1;
    warnRevocationFailed(attemptRef, 'withdraw');
  };

  const attempts: Omit<DaemonChatTurnAttempts, 'counts'> = {
    startsForDevice: ({ projectId }, intent) =>
      daemonRunsBotMessage(projectId, intent, undefined, options.runsBotTurns),
    ...(options.mainHosted && { mainHosted: options.mainHosted }),
    ...(options.delegateSent && { delegateSent: options.delegateSent }),
    claudeSetupNeedsMain: options.toolsOnPorts?.claudeSetupNeedsMain,
    appServesCoworkCopilot: options.toolsOnPorts?.appServesCoworkCopilot,
    coworkSecretsPass,
    canLimitWholeTurn: options.toolsOnPorts?.canLimitWholeTurn,
    toolsOnUse,
    pairedRowRefusal,
    ...(codexOpening && { codexOpening }),
    ...(options.modelDefault && { modelDefault: options.modelDefault }),
    ...(followUpBilling && { followUpBilling }),
    ...(queuedAgentPayer && { queuedAgentPayer }),
    ...(options.standIn && {
      ownerForStandIn: (
        workspaceId: string,
      ): Promise<ChatTurnLaunchAttemptRecord['sentOwner']> =>
        options.standIn?.ownerNow(workspaceId).catch(() => undefined) ??
        Promise.resolve(undefined),
      ownerAtStart: (
        workspaceId: string,
      ): Promise<ChatTurnLaunchAttemptRecord['sentOwner']> =>
        options.standIn?.ownerAtStart?.(workspaceId).catch(() => undefined) ??
        Promise.resolve(undefined),
      standInLogin: (
        owner: ChatTurnLaunchAttemptRecord['sentOwner'],
      ): string | undefined =>
        standsIn() && owner?.kind === 'personal' ? owner.signIn : undefined,
    }),
    savedAgent: (model) => options.turnAgents?.saved(model),
    saveOllamaAgent: (chat, intent) =>
      saveOllamaAgent(
        requireRepository(),
        chat,
        intent,
        options.preferredHarness,
      ),
    ...(facts.runKeepsPayer && { runKeepsPayer: facts.runKeepsPayer }),
    ...(facts.runKeepsOwner &&
      options.isolatedOwnerFromRecords !== true && {
        runKeepsOwner: facts.runKeepsOwner,
      }),
    followUpModel: ({ scope, executionContext, sentOwner, model }) =>
      ownerModel(
        scope,
        model,
        executionContext ?? (sentOwner && serializeWorkspaceContext(sentOwner)),
      ),
    ...(options.isolatedOwnerFromRecords === true && {
      ...(options.steerOwnerRevision && {
        steerOwnerRevision: options.steerOwnerRevision,
      }),
      ownerAtSend: async (
        workspaceId: string,
        chat?: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
      ): Promise<ChatTurnLaunchAttemptRecord['sentOwner']> => {
        if (isBotProjectId(workspaceId)) {
          if (!chat) return undefined;
          const state = await requireRepository()
            .getState(chat.scope, { chatIds: [chat.chatId] })
            .catch(() => undefined);
          const tab = state?.tabsFile.tabs.find(({ id }) => id === chat.chatId);
          return tab && tab.kind !== 'file'
            ? botChatOwner(workspaceId, tab)
            : undefined;
        }
        const owner = await workOwnership?.(workspaceId).catch(() => undefined);
        return owner && owner.kind !== 'unknown' ? owner : undefined;
      },
    }),
    mint: (
      transaction,
      {
        key,
        intent,
        queueEntryId,
        asyncQuestionId,
        agentSend,
        agentSessionRules,
        agentSent,
        botModeOrigins,
        hiddenContext,
        requiredAccountProxyConnectionId,
        expectedAccount,
        sentOwner,
        queuedPayer,
        manualResume,
        automatic,
        writtenByPerson,
        automationRun,
        scheduledRun,
        automationGrants,
        voiceHandoff,
        continuesAutomated,
        initializedBotProvider,
        quickTurn,
        remoteBridge,
        stagedTextDigest,
        stagedText,
        stagedFilesDigest,
        asyncAnswer,
        deviceStart,
        planImplementation,
        planLinksBefore,
        planFromFullWindow,
        queuedBehindHost,
        pairedSender,
        pendingSystemInstructionIds,
        scoped,
        waitsForCheckout,
      },
    ) => {
      const view = transaction.turnLaunchAttempts;
      if (!view)
        throw uncomposed('This chat repository keeps no launch attempts.');
      const before = view.forMessage(key.chatId, key.messageId);
      if (!scoped && before?.scoped)
        throw chatTurnLaunchRefused('not_admitted');
      const record = view.put({
        attemptRef: options.approvalRevision ? localRef() : randomUUID(),
        admissionGeneration: Math.max(
          key.admissionGeneration,
          view.nextGeneration(),
        ),
        chatId: key.chatId,
        messageId: key.messageId,
        eventNamespace: key.eventNamespace,
        state: 'admitted',
        ...(intent && { intent }),
        ...(queueEntryId !== undefined && { queueEntryId }),
        ...(asyncQuestionId !== undefined &&
          queueEntryId === undefined && { asyncQuestionId }),
        ...(agentSend && { agentSend }),
        ...(agentSessionRules && { agentSessionRules }),
        ...(agentSent && { agentSent }),
        ...(botModeOrigins !== undefined && { botModeOrigins }),
        ...(stagedTextDigest && { stagedTextDigest }),
        ...(stagedText !== undefined && { stagedText }),
        ...(stagedTextDigest && stagedFilesDigest && { stagedFilesDigest }),
        ...(asyncAnswer && { asyncAnswer }),
        ...(deviceStart && { deviceStart }),
        ...(planImplementation && { planImplementation }),
        ...(planImplementation && planLinksBefore && { planLinksBefore }),
        ...(planImplementation && planFromFullWindow && { planFromFullWindow }),
        ...(remoteBridge && { remoteBridge }),
        ...(queuedBehindHost && { queuedBehindHost }),
        ...(pairedSender && { pairedSender }),
        ...(hiddenContext && { hiddenContext }),
        ...pinnedConnectionOf({
          requiredAccountProxyConnectionId,
          expectedAccount,
        }),
        ...(sentOwner && { sentOwner }),
        ...(queuedPayer && { queuedPayer }),
        ...(pendingSystemInstructionIds && { pendingSystemInstructionIds }),
        ...(manualResume && { manualResume: true as const }),
        ...(automatic && { automatic: true as const }),
        ...(stagedTextDigest && writtenByPerson && { writtenByPerson }),
        ...(automationRun && { automationRun }),
        ...(automationRun && scheduledRun && { scheduledRun }),
        ...(automationRun &&
          automationGrantsFieldIn(key.scope.projectId, automationGrants)),
        ...(voiceHandoff && { voiceHandoff }),
        ...(continuesAutomated && { continuesAutomated }),
        ...(initializedBotProvider && { initializedBotProvider }),
        ...(quickTurn && { quickTurn }),
        ...(scoped && { scoped }),
        ...(waitsForCheckout && { reason: CHECKOUT_WAIT }),
      });
      reclaimSamples(view, key.scope);
      noteStarted(record.attemptRef, key, transaction.storageDirectory);
      if (stagedText !== undefined || asyncAnswer)
        options.mainHosted?.stagedSent(
          { ...key.scope, chatId: key.chatId },
          record.attemptRef,
          remoteBridge,
        );
      recordRevisionAtCommit(transaction, record.attemptRef, {
        ...key.scope,
        chatId: key.chatId,
      });
      tally.minted += 1;
      if (deviceStart || projectAgentOf(key.scope.projectId, record))
        endIfNeverLaunched(key, record.attemptRef);
      return {
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
      };
    },
    launchWorker: async (desktop) => {
      const parsed = DesktopAgentTurnRunParamsSchema.safeParse(desktop.params);
      if (!parsed.success) throw chatTurnLaunchRefused('not_admitted');
      const {
        scope: { workspaceId: projectId, worktreeId, chatId },
        turnId,
        turnRunId,
        launch,
        eventNamespace,
        admission,
      } = parsed.data;
      const scope = { projectId, worktreeId };
      const repository = requireRepository();
      const view = await readAttempts(repository, scope);
      const record = view.forMessage(chatId, turnId);
      if (
        !record ||
        record.state !== 'admitted' ||
        record.attemptRef !== admission.attemptRef ||
        record.admissionGeneration !== admission.admissionGeneration ||
        record.queueEntryId ||
        record.eventNamespace !== eventNamespace ||
        !record.intent ||
        view
          .toLedger()
          .records.some(
            (r) =>
              r.chatId === chatId &&
              r.messageId === turnId &&
              r.attemptRef !== record.attemptRef,
          )
      )
        throw chatTurnLaunchRefused('not_admitted');
      const stored = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
      if (!stored.success) throw chatTurnLaunchRefused('not_admitted');
      const intent = stored.data;
      const dispatched = CoreChatTurnLaunchIntentSchema.safeParse({
        ...intent,
        cwdRootId: launch.cwdRootId,
        model: launch.model,
        approval: {
          mode: launch.approval.mode,
          policyRevision: launch.approval.policyRevision,
        },
      });
      if (
        !dispatched.success ||
        storedIntentMoved(
          record.intent,
          chatTurnLaunchIntentDigest(dispatched.data),
        )
      )
        throw chatTurnLaunchRefused('not_admitted');
      return launchAttempt({
        desktop,
        scope,
        chatId,
        messageId: turnId,
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        launchRequestId: turnRunId,
        intent,
        signal: desktop.signal,
      });
    },
    inspect: async (params, context) => {
      const hosted = options.mainHosted;
      const peer = context.lease?.leaseId;
      if (
        !hosted ||
        !peer ||
        !hosted.leaseLive(peer) ||
        context.caller.interfaceKind !== 'desktop' ||
        !context.caller.grants.includes('core.chat.write') ||
        !context.caller.grants.includes('core.chat.ingest') ||
        !params.inspect ||
        !params.host ||
        params.files ||
        !params.intent.cwdRootId.startsWith(
          CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
        )
      )
        throw chatTurnLaunchRefused('peer_required');
      const scope = {
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      };
      const { chatId, messageId, receipt, launchRequestId } = params;
      await preflights.get(receipt.attemptRef);
      return exclusive(receipt.attemptRef, async () => {
        const repository = requireRepository();
        const snapshot = async (): Promise<ChatTurnLaunchAttemptsView> =>
          new ChatTurnLaunchAttemptsView(
            await repository.inspectTurnLaunchAttempts(scope),
            0,
          );
        const view = await snapshot();
        const first = view.find(receipt.attemptRef);
        const record = view.forMessage(chatId, messageId);
        const unavailable = (): CanopyOperationError =>
          chatTurnLaunchRefused(
            params.inspect?.remoteBridge ? 'pairing_revoked' : 'peer_required',
          );
        if (
          !first ||
          first.chatId !== chatId ||
          first.messageId !== messageId ||
          first.eventNamespace !== 'initial' ||
          first.admissionGeneration !== receipt.admissionGeneration ||
          (first.claim &&
            first.claim.launchRequestId !== launchRequestId &&
            !queueWorkerAccepted(first) &&
            !(parkedByQueue(first) && record && queueWorkerAccepted(record)))
        )
          throw unavailable();
        const supplied = params.inspect?.remoteBridge;
        const authorized = (attempt: ChatTurnLaunchAttemptRecord): boolean => {
          const sender = attempt.pairedSender ?? attempt.remoteBridge;
          return (
            sender?.bridgeId === supplied?.bridgeId &&
            sender?.ownerInstance === supplied?.ownerInstance &&
            sender?.controllerDeviceId === supplied?.controllerDeviceId
          );
        };
        if (
          !record ||
          !authorized(first) ||
          !authorized(record) ||
          (record !== first && unchangedDrain(view, first) !== record) ||
          !hosted.leaseLive(peer)
        )
          throw unavailable();
        if (supplied) {
          const pairing = await hosted.pairingStatus(supplied);
          if (pairing === 'unknown')
            throw pairingNotConfirmed('pairing_unknown');
          if (pairing !== 'paired' && pairing !== 'revoked')
            throw unavailable();
          const latest = await snapshot();
          if (!hosted.leaseLive(peer)) throw unavailable();
          if (
            latest.find(first.attemptRef)?.revision !== first.revision ||
            latest.forMessage(chatId, messageId)?.revision !==
              record.revision ||
            latest.forMessage(chatId, messageId)?.attemptRef !==
              record.attemptRef
          ) {
            if (pairing === 'revoked') throw unavailable();
            throw pairingNotConfirmed('pairing_unknown');
          }
          if (pairing === 'revoked') {
            if (
              record !== first ||
              record.state !== 'accepted' ||
              record.claim?.host !== 'electron_main' ||
              record.promptAcceptedKey !== undefined ||
              record.stopRequestId !== undefined
            )
              throw unavailable();
            const { turnRunId } = record.claim;
            const run = hosted.held({ scope, chatId, turnRunId }, peer);
            if (
              !run ||
              run.attemptRef !== receipt.attemptRef ||
              run.admissionGeneration !== receipt.admissionGeneration ||
              run.messageId !== messageId ||
              run.deliveryProved
            )
              throw unavailable();
            throw new CanopyOperationError({
              ...unavailable().payload,
              details: { reason: 'pairing_revoked', turnRunId },
            });
          }
        }
        const state = record.state;
        if (record.promptAcceptedKey || queueWorkerAccepted(record))
          throw chatTurnLaunchRefused(
            'intent_changed',
            state,
            undefined,
            undefined,
            'promptAccepted',
          );
        if (record.stopRequestId || state === 'stopped')
          throw chatTurnLaunchRefused(
            'stopped_before_handoff',
            state,
            undefined,
            undefined,
            record === first &&
              record.stopRequestId === `chat-withdraw:${first.attemptRef}`
              ? 'automaticWithdrawal'
              : 'cancelledByUser',
          );
        if (
          state === 'ended' &&
          record.promptNotHandedOver &&
          record.outcome === 'failed' &&
          record.claim?.host === 'electron_main'
        )
          throw chatTurnLaunchRefused(
            record === first && !record.queueEntryId
              ? 'intent_changed'
              : 'generation_superseded',
            state,
            undefined,
            true,
          );
        if (
          state === 'rejected' &&
          !workerMayHaveIt(record) &&
          (!record.claim || record !== first || record.promptWritten)
        )
          throw chatTurnLaunchRefused(
            'intent_changed',
            state,
            record.promptWritten,
          );
        if (!record.claim) {
          if (record !== first || record.queueEntryId)
            throw chatTurnLaunchRefused('generation_superseded', state);
          throw chatTurnLaunchRefused('not_admitted');
        }
        if (
          state === 'accepted' &&
          record.claim.host === 'electron_main' &&
          (record !== first ||
            !hosted.held(
              { scope, chatId, turnRunId: record.claim.turnRunId },
              peer,
            ))
        )
          throw unavailable();
        if (record !== first)
          throw chatTurnLaunchRefused('generation_superseded');
        return disposition(record);
      });
    },
    launch: async (params, context) => {
      const scoped = canopyScopedCall(context, SCOPED_CALLER_FAMILIES.launch);
      if (!context.caller.grants.includes('core.chat.write') && !scoped)
        throw chatTurnLaunchRefused('peer_required');
      if (params.opening && !params.host)
        throw chatTurnLaunchRefused('host_unavailable');
      if (
        params.host &&
        (context.caller.interfaceKind !== 'desktop' ||
          !context.caller.grants.includes('core.chat.ingest') ||
          !context.lease)
      )
        throw chatTurnLaunchRefused('peer_required');
      try {
        const result = await launchAttempt({
          host: params.host,
          opening: params.opening,
          peerSessionId: context.lease?.leaseId,
          scope: {
            projectId: params.scope.workspaceId,
            worktreeId: params.scope.worktreeId,
          },
          chatId: params.chatId,
          messageId: params.messageId,
          attemptRef: params.receipt.attemptRef,
          admissionGeneration: params.receipt.admissionGeneration,
          launchRequestId: params.launchRequestId,
          intent: params.intent,
          signal: context.signal,
          markDispatched: context.markDispatched,
          ...(scoped && { scoped }),
          ...(!params.host &&
            params.revision >= CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION &&
            context.caller.grants.includes(DAEMON_CHAT_AGENT_SEND_GRANT) && {
              agentTurn: true as const,
            }),
        });
        if (
          params.revision >= CORE_CHAT_TURN_LAUNCH_PROMPT_WRITTEN_REVISION ||
          result.disposition !== 'rejected'
        )
          return result;
        const { promptWritten: _untold, ...known } = result;
        void _untold;
        return known;
      } catch (error) {
        const reason = launchRefusalOf(error);
        if (reason && ANSWER_RETIRING_REFUSALS.has(reason))
          await retireRefusedAnswer(
            {
              projectId: params.scope.workspaceId,
              worktreeId: params.scope.worktreeId,
            },
            params.chatId,
            params.messageId,
            params.receipt.attemptRef,
            reason,
          ).catch(() => undefined);
        throw error;
      }
    },
    launchWake: async (params, context, chat) => {
      const { wake, chatId, messageId, launchRequestId } = params;
      const peer = context.lease?.leaseId;
      if (
        wake === undefined ||
        params.host !== 'electron_main' ||
        context.caller.interfaceKind !== 'desktop' ||
        !context.caller.grants.includes('core.chat.write') ||
        !context.caller.grants.includes('core.chat.ingest') ||
        !peer
      )
        throw chatTurnLaunchRefused('peer_required');
      const hosted = options.mainHosted;
      if (!hosted) throw chatTurnLaunchRefused('host_unavailable');
      const scope = {
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      };
      if ((await options.botGate?.admits(scope.projectId)) === false)
        throw chatTurnWakeRefused('wake_chat_closed');
      if (fencedChatsOf(requireRepository(), scope).has(chatId))
        throw chatTurnLaunchRefused('host_unavailable');
      const approvalDefault = await chat
        ?.approvalDefault?.()
        .catch(() => undefined);
      const attemptRef = randomUUID();
      noteStarted(attemptRef, { scope, chatId, messageId, wake: true });
      const target = { scope, chatId };
      const answer = await hosted
        .holdWake({
          ...target,
          messageId,
          receipt: params.receipt,
          wake,
          launchRequestId,
          peerSessionId: peer,
          attemptRef,
          turnRunId: randomUUID(),
          ...(approvalDefault !== undefined && { approvalDefault }),
          starting: () => starts.has(chatOf(target)),
          onLate: () => {
            started.delete(attemptRef);
            noteStarted(attemptRef, { scope, chatId, messageId });
          },
          onReleased: (ref) => {
            started.delete(ref);
          },
          onLetGo: () => void options.wakeQueue?.(target, true),
        })
        .catch((error: unknown) => {
          started.delete(attemptRef);
          throw error;
        });
      const opened = 'held' in answer && answer.held.attemptRef === attemptRef;
      if (!opened) started.delete(attemptRef);
      if ('refused' in answer) throw chatTurnWakeRefused(answer.refused);
      if (opened) tally.dispatched += 1;
      const { held, turnRunId, approvalMode, planMode } = answer;
      return {
        disposition: 'main_hosted',
        attemptRef: held.attemptRef,
        admissionGeneration: held.admissionGeneration,
        turnRunId,
        durableRevision: held.revision,
        approvalMode,
        planMode,
      };
    },
    foregroundFree: (key) => foregroundFree(key),
    hasStartingTurn: (chat) => starts.has(chatOf(chat)),
    turnRuns: (key) =>
      (options.foregroundBlocker?.(key) ?? options.wakeBlocker?.(key)) !==
      undefined,
    ending: (turnRunId) => options.providerStop?.ending?.(turnRunId) === true,
    foregroundKnown: (key) =>
      options.ownershipKnown?.(key) ?? Promise.resolve(false),
    adoptQueued,
    giveToMain,
    foregroundReleased: (chat) => {
      noteFreed(chat);
      void options.wakeQueue?.(chat, true);
    },
    launchQueued: async (key, queueEntryId, queueDispatch) => {
      const repository = requireRepository();
      await startsSettled(key);
      const retiringAtRead =
        queueDispatch && retiring.get(queueDispatch.attemptRef);
      const view = await readAttempts(repository, key.scope);
      let record = view.forMessage(key.chatId, key.messageId);
      if (
        !record ||
        record.admissionGeneration < key.admissionGeneration ||
        record.queueEntryId !== queueEntryId
      )
        throw chatTurnLaunchRefused('not_admitted');
      const workflow = isWorkflowAssistantProject(key.scope.projectId);
      if (workflow && surelyWaits(record)) {
        if (record.queuedBehindHost) await waitForWorkflowOwner(key.scope);
        record = await takeWorkflowRow(repository, key.scope, record);
      }
      await waitForCheckout(repository, key, record, queueEntryId);
      const agentRow = isDaemonQueuedAgentRow(record, key.scope);
      if (record.agentSend && !agentRow) {
        const marked =
          record.state === 'admitted' &&
          !record.claim &&
          record.queuedBehindHost !== undefined;
        if (marked && options.mainHosted?.offersServed)
          throw new ChatTurnWaitsForMainError();
        const moved =
          marked &&
          options.mainHosted &&
          !(await retireWaiting(
            key.scope,
            record,
            queueEntryId,
            'harness_unavailable',
            QUEUED_FOR_MAIN_UNSERVED,
          ));
        throw chatTurnLaunchRefused(
          moved ? 'generation_superseded' : 'harness_unavailable',
        );
      }
      const unchecked: { noteRefusal?: () => void } = {};
      record = await takeBackFromMain(
        repository,
        key,
        view,
        record,
        queueDispatch?.answer === true,
        unchecked,
      );
      if (
        record.state === 'stopped' &&
        record.reason === 'pairing_revoked' &&
        !record.claim
      )
        throw chatTurnLaunchRefused('pairing_revoked');
      if (
        (record.state === 'admitted' || record.state === 'parked') &&
        !record.queuedBehindHost
      ) {
        const state = await repository.getState(key.scope, {
          messageAnchor: { messageId: key.messageId },
          chatIds: [key.chatId],
        });
        const tab = state.tabsFile.tabs.find((each) => each.id === key.chatId);
        const unread = approvalUnread(key);
        if (
          unread &&
          isBotProjectId(key.scope.projectId) &&
          tab?.sessionApprovalRules?.length &&
          !options.closing?.()
        ) {
          const waitFor =
            options.terminals && heldByClaudeTerminal(tab, options.terminals);
          if (waitFor)
            throw new DaemonChatTurnWithdrawnError(
              queueEntryId,
              record,
              waitFor,
            );
          const reason = 'harness_unavailable';
          const shown =
            "Couldn't apply this Bot's saved approval rules to the queued message. Send it again when the chat is free.";
          if (record.state === 'parked') {
            const retired = await retireParked(
              repository,
              key,
              record.attemptRef,
              queueEntryId,
              reason,
              shown,
            );
            if (retired?.kind === 'settled') countRefused(reason);
            if (retired) return disposition(retired.record);
          } else if (
            await retireWaiting(
              key.scope,
              record,
              queueEntryId,
              reason,
              shown,
              'unmarked',
              record.revision,
            )
          )
            throw chatTurnLaunchRefused(reason);
          throw chatTurnLaunchRefused('generation_superseded');
        }
        if (
          unread ||
          (!checksDesktopQueue &&
            !awaitsDefault(tab, record) &&
            (await chatRulesUnread(
              repository,
              key,
              tab,
              record.intent,
              queuedRunMode(key, record, view, state),
              options.readRules,
              record.scoped !== undefined,
            )))
        )
          throw new DaemonChatTurnWithdrawnError(
            queueEntryId,
            record,
            'approval_unavailable',
          );
      }
      let precheckedModel: LaunchInput['precheckedModel'];
      let precheckedRoute: LaunchDefaultRoute | undefined;
      if (record.state === 'parked') {
        const read = (): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
          readAttempts(repository, key.scope).then((v) =>
            v.forMessage(key.chatId, key.messageId),
          );
        const wait = async (): Promise<boolean> =>
          Boolean(
            (options.ownershipKnown && !(await options.ownershipKnown(key))) ||
            options.wakeBlocker?.(key) ||
            options.foregroundBlocker?.(key),
          );
        const unlock = await acquirePreflight(record.attemptRef);
        try {
          const cur = await read();
          if (cur?.state !== 'parked') record = cur;
          else if (await wait()) return disposition(cur);
          else {
            const p = CoreChatTurnLaunchIntentSchema.safeParse(cur.intent);
            if (!p.success) throw chatTurnLaunchRefused('not_admitted');
            const arg = { ...key, intent: p.data };
            const checked = await checkModelPolicy(
              repository,
              arg,
              true,
              cur.sentOwner,
              isMains(cur) && !workflow,
            );
            const next = await read();
            if (next?.state !== 'parked' || next.attemptRef !== cur.attemptRef)
              record = next;
            else if (await wait()) return disposition(next);
            else if (!checked.ok) {
              if (checked.waitFor)
                keepAssistantRow(
                  { scope: key.scope, fromQueue: true },
                  next,
                  checked.waitFor,
                );
              if (
                (waitsForPolicy(checked) ||
                  (agentRow && missesAgentGateway(checked))) &&
                !next.queuedBehindHost &&
                next.claim?.host === undefined
              )
                throw new DaemonChatTurnWithdrawnError(
                  queueEntryId,
                  next,
                  waitsForPolicy(checked)
                    ? 'policy_unavailable'
                    : 'gateway_settings',
                );
              const reason = checked.reason;
              const res = await retireParked(
                repository,
                key,
                next.attemptRef,
                queueEntryId,
                reason,
                agentRow &&
                  (await agentRowSwitched(
                    repository,
                    { ...key, intent: p.data },
                    view,
                  ))
                  ? QUEUED_AGENT_ROW_ENDED.agent
                  : checked.namesAgent ||
                      checked.message === WORKFLOW_ASSISTANT_MODELS_MESSAGE ||
                      isBotOwnerRefusalMessage(checked.message) ||
                      checked.message === CONTINUED_MODEL_UNPROVEN_MESSAGE
                    ? checked.message
                    : undefined,
              );
              if (res?.kind === 'blocked') return disposition(res.record);
              if (res?.kind === 'settled') {
                countRefused(reason);
                return disposition(res.record);
              }
              const after = await read();
              if (
                after?.claim &&
                (after.attemptRef === next.attemptRef ||
                  after.queueEntryId === queueEntryId)
              )
                return disposition(after);
              throw chatTurnLaunchRefused(
                reason,
                undefined,
                undefined,
                undefined,
                undefined,
                checked.message,
              );
            } else {
              record = await drainParked(repository, key.scope, next);
              precheckedModel = {
                model: checked.model,
                agentModel: checked.agentModel,
                owner: cur.sentOwner,
                standIn: checked.standIn,
              };
              precheckedRoute = checked.route;
            }
          }
        } finally {
          unlock();
        }
      }
      if (workflow && record && surelyWaits(record))
        record = await takeWorkflowRow(repository, key.scope, record);
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent);
      if (
        record &&
        !intent.success &&
        record.queuedBehindHost &&
        record.state === 'admitted' &&
        !record.claim
      ) {
        const ended = await retireWaiting(
          key.scope,
          record,
          record.queueEntryId,
          'not_admitted',
        );
        if (ended) return disposition(ended);
      }
      if (!record || !intent.success)
        throw chatTurnLaunchRefused('not_admitted');
      const launchRequestId = `queue:${queueEntryId}`;
      if (record.claim) {
        const adopted =
          queueDispatch?.attemptRef === record.attemptRef &&
          record.admissionGeneration === key.admissionGeneration;
        const retirement = retiringAtRead ?? retiring.get(record.attemptRef);
        if (
          queueDispatch &&
          adopted &&
          retirement &&
          record.state === 'claimed'
        ) {
          void retirement.then(
            () => {
              if (!options.closing?.()) queueDispatch.onUnconfirmedEnd();
            },
            () => undefined,
          );
          return disposition(record);
        }
        if (
          record.claim.launchRequestId !== launchRequestId &&
          record.state !== 'rejected' &&
          record.state !== 'stopped' &&
          record.state !== 'accepted' &&
          record.state !== 'ended'
        )
          throw chatTurnLaunchRefused('receipt_spent');
        if (
          queueDispatch &&
          adopted &&
          record.state === 'rejected' &&
          record.reason === 'delivery_unconfirmed'
        )
          queueDispatch.onRetired();
        return disposition(record);
      }
      const phoneOnWorker = !record.queuedBehindHost
        ? record.pairedSender
        : undefined;
      const device = record.remoteBridge ?? phoneOnWorker;
      if (record.state === 'admitted' && device) {
        const { controllerDeviceId, bridgeId, ownerInstance } = device;
        const allowed = await deviceProjectStatus(
          options.mainHosted,
          device,
          key.scope.projectId,
        );
        const status =
          allowed !== 'paired'
            ? allowed
            : device === phoneOnWorker
              ? await phoneStatus(record, key.scope.projectId)
              : ((await options.mainHosted?.pairingStatus({
                  controllerDeviceId,
                  bridgeId,
                  ownerInstance,
                })) ?? 'unknown');
        if (status === 'revoked') {
          const stopped =
            (await attempts.stopRevoked(
              key.scope,
              record,
              queueEntryId,
              allowed === 'revoked' ? DEVICE_START_PROJECT_REFUSED : undefined,
            )) ||
            (await readAttempts(repository, key.scope)).forMessage(
              key.chatId,
              key.messageId,
            )?.state === 'stopped';
          const error = chatTurnLaunchRefused(
            stopped ? 'pairing_revoked' : 'generation_superseded',
          );
          options.mainHosted?.claims.settle(record.attemptRef, {
            kind: 'failed',
            error,
          });
          throw error;
        }
        if (!pairingAdmits(status, record.releasedHere)) {
          if (status === 'unknown' && !record.queuedBehindHost)
            throw new DaemonChatTurnWithdrawnError(
              queueEntryId,
              record,
              'pairing_unavailable',
            );
          if (
            !record.queuedBehindHost &&
            !(await markQueuedForMain(repository, key.scope, record))
          )
            throw chatTurnLaunchRefused('generation_superseded');
          options.mainHosted?.claims.settle(record.attemptRef, {
            kind: 'failed',
            error: pairingNotConfirmed(
              status === 'other_run' ? 'pairing_held' : 'pairing_unknown',
            ),
          });
          throw new ChatTurnWaitsForMainError();
        }
      }
      const mainClaim =
        record.state === 'admitted' && record.queuedBehindHost
          ? options.mainHosted?.claims.take(record.attemptRef)
          : undefined;
      if (mainClaim && options.mainHosted) {
        const mainHosted = options.mainHosted;
        let answer: Parameters<typeof mainHosted.claims.settle>[1] = {
          kind: 'failed',
          error: new ChatTurnWaitsForMainError(),
        };
        try {
          if (!mainHosted.leaseLive(mainClaim.peerSessionId)) {
            answer = { kind: 'not_dispatched' };
            throw new ChatTurnWaitsForMainError();
          }
          const approvalDefault =
            mainClaim.approvalDefault === undefined
              ? undefined
              : ((await mainClaim.approvalDefault().catch(() => undefined)) ??
                null);
          const queueMayClaim =
            queueDispatch?.mayClaim ??
            storedSenderCheck(key.scope, record, queueDispatch);
          try {
            await mainClaim.recheck?.();
            const result = await launchAttempt({
              host: 'electron_main',
              peerSessionId: mainClaim.peerSessionId,
              scope: key.scope,
              chatId: key.chatId,
              messageId: key.messageId,
              attemptRef: record.attemptRef,
              admissionGeneration: record.admissionGeneration,
              launchRequestId: mainClaim.launchRequestId,
              intent: intent.data,
              approvalMode: mainClaim.approvalMode,
              workflowStartsFresh: mainClaim.workflowStartsFresh,
              ...(approvalDefault !== undefined && { approvalDefault }),
              ...(mainClaim.opening && { opening: mainClaim.opening }),
              fromQueue: true,
              ...(queueMayClaim && { queueMayClaim }),
              ...(precheckedModel !== undefined && { precheckedModel }),
              ...(precheckedRoute && { precheckedRoute }),
            });
            answer = { kind: 'launched', result };
            return result;
          } catch (error) {
            if (
              error instanceof QueuedLaunchTriedAgainError ||
              (error instanceof UnsureLaunchRefusalError &&
                error.unsure === 'keeps_place')
            ) {
              answer = { kind: 'not_dispatched' };
              if (mainClaim.marked && !mainHosted.offersServed)
                await unmarkForMain(repository, key.scope, record).catch(
                  (cause: unknown) =>
                    options.onError?.(cause, 'chat-turn-launch:unmark'),
                );
              throw error;
            }
            answer = { kind: 'failed', error };
            if (
              refusalReason(error) === 'model_policy_blocked' &&
              (await retireWaiting(
                key.scope,
                record,
                record.queueEntryId,
                'model_policy_blocked',
              ).catch(() => undefined))
            ) {
              const refused = chatTurnLaunchRefused(
                'model_policy_blocked',
                'rejected',
              );
              answer = { kind: 'failed', error: refused };
              throw refused;
            }
            throw new ChatTurnWaitsForMainError();
          }
        } finally {
          mainHosted.claims.settle(record.attemptRef, answer);
        }
      }
      if (
        record.state === 'admitted' &&
        isBotAnswerLaunch(
          { ...key, intent: record.intent },
          options.runsBotTurns,
        )
      ) {
        const ended = await retireWaiting(
          key.scope,
          record,
          queueEntryId,
          'harness_unavailable',
          QUEUED_FOR_MAIN_UNSERVED,
          'unmarked',
        );
        throw chatTurnLaunchRefused(
          ended ? 'harness_unavailable' : 'generation_superseded',
        );
      }
      if (
        options.mainHosted &&
        !options.mainHosted.offersServed &&
        record.state === 'admitted'
      ) {
        const inPlanMode = await runsInPlanMode(repository, {
          scope: key.scope,
          chatId: key.chatId,
          intent: intent.data,
        });
        const botRunsNowhere =
          options.runsBotTurns === false && isBotProjectId(key.scope.projectId);
        if (record.queuedBehindHost || botRunsNowhere) {
          const ended = await retireWaiting(
            key.scope,
            record,
            queueEntryId,
            'harness_unavailable',
            inPlanMode ? QUEUED_PLAN_MODE_UNSERVED : QUEUED_FOR_MAIN_UNSERVED,
            'unmarked',
          );
          if (ended && record.queuedBehindHost) unchecked.noteRefusal?.();
          throw chatTurnLaunchRefused(
            ended ? 'harness_unavailable' : 'generation_superseded',
          );
        }
      }
      if (workflow) {
        if (options.agentRecovery?.subscribed() === false)
          throw new DaemonChatTurnWithdrawnError(
            queueEntryId,
            record,
            'desktop_app',
          );
        await waitForWorkflowOwner(key.scope);
      }
      if (!record.queuedBehindHost) {
        if (
          (await waitsForCopilotLender(repository, key, view, intent.data)) ||
          (await waitsForBotChecks(repository, key, view, record, intent.data))
        )
          throw new DaemonChatTurnWithdrawnError(
            queueEntryId,
            record,
            'desktop_app',
          );
        await waitForAppWork(key, view, record, queueEntryId);
        const waitFor =
          options.terminals &&
          (await waitForClaudeTerminal(
            repository,
            key.scope,
            key.chatId,
            options.terminals,
            options.onError,
          ));
        if (waitFor)
          throw new DaemonChatTurnWithdrawnError(queueEntryId, record, waitFor);
      }
      try {
        const askSender =
          agentRow && isWaitingAgentRow(record, key.scope)
            ? await senderQuestion(repository, key.scope, record)
            : undefined;
        const sender = await askSender?.();
        if (sender?.status === 'refused')
          throw new QueuedPreparationRefusal(sender.message);
        if (sender?.status === 'unknown')
          throw senderUnchecked(queueEntryId, record, sender);
        const launched = await launchAttempt({
          scope: key.scope,
          chatId: key.chatId,
          messageId: key.messageId,
          attemptRef: record.attemptRef,
          admissionGeneration: record.admissionGeneration,
          launchRequestId,
          intent: intent.data,
          fromQueue: true,
          queueDispatch,
          ...(agentRow && { agentTurn: true as const }),
          ...(askSender && { askSender }),
          ...(precheckedModel !== undefined && { precheckedModel }),
          ...(precheckedRoute && { precheckedRoute }),
        });
        refusedTries.delete(record.attemptRef);
        withoutApp.delete(record.attemptRef);
        return launched;
      } catch (caught) {
        const error = agentRowOutcome(record, key.scope, caught);
        const stillWaits =
          error instanceof QueuedLaunchTriedAgainError ||
          error instanceof DaemonChatTurnWithdrawnError ||
          error instanceof DaemonTurnHeldForBackgroundWorkError ||
          error instanceof ChatTurnWaitsForMainError;
        const again = stillWaits ? undefined : tryAgain(record, error);
        if (stillWaits || again)
          await forgetToolsChecks(repository, key.scope, record);
        if (error instanceof QueuedLaunchTriedAgainError) throw error;
        if (again) throw again;
        const kept = (await readAttempts(repository, key.scope)).find(
          record.attemptRef,
        );
        if (kept?.state === 'admitted' && !kept.claim)
          await waitForWorkflowOwner(key.scope);
        refusedTries.delete(record.attemptRef);
        if (!stillWaits) withoutApp.delete(record.attemptRef);
        const moved = await endRefusedRow(key.scope, record, error);
        if (moved && error instanceof CanopyOperationError)
          throw new QueuedLaunchTriedAgainError(
            error,
            options.refusedRetryMs ?? REFUSED_RETRY_MS,
          );
        throw error;
      }
    },
    stopRevoked: (scope, attempt, queueEntryId, shown = DEVICE_START_REVOKED) =>
      exclusive(attempt.attemptRef, async () => {
        const stopped = await transition(
          requireRepository(),
          { scope, ...attempt },
          (record) =>
            (record.state === 'admitted' || record.state === 'parked') &&
            record.queueEntryId === queueEntryId
              ? { ...record, state: 'stopped', reason: 'pairing_revoked' }
              : undefined,
          'cancelled',
          undefined,
          queueEntryId,
          undefined,
          shown,
        );
        if (stopped) tally.stopped += 1;
        return stopped !== undefined;
      }),
    retireOffered: async (scope, attempt, queueEntryId, shown) =>
      (await retireWaiting(
        scope,
        attempt,
        queueEntryId,
        'host_unavailable',
        shown,
      )) !== undefined,
    endWaitingRow: async (scope, attempt, queueEntryId, shown, behindReply) =>
      (await endWaiting(
        requireRepository(),
        scope,
        attempt,
        queueEntryId,
        false,
        shown,
        behindReply,
      )) === 'ended',
    returnInterrupted: async (scope, chatId) => {
      const key = JSON.stringify([scope.projectId, scope.worktreeId]);
      let pass = interruptedChecks.get(key);
      if (!pass) {
        const only = interruptedRetries.get(key);
        if (only && chatId !== undefined && !only.has(chatId)) return;
        const run = (): ReturnType<typeof restoreQueue> =>
          restoreQueue(scope, only);
        pass = (
          options.admitScope ? options.admitScope(scope, run) : run()
        ).then(
          (failed) => {
            if (failed.size) {
              interruptedRetries.set(key, new Set(failed.keys()));
              interruptedChecks.delete(key);
            } else interruptedRetries.delete(key);
            return failed;
          },
          (error: unknown) => {
            interruptedRetries.delete(key);
            interruptedChecks.delete(key);
            throw error;
          },
        );
        interruptedChecks.set(key, pass);
      }
      const failed = await pass;
      if (chatId === undefined && failed.size)
        throw new QueueRecoveryError(failed);
      if (chatId !== undefined && failed.has(chatId)) throw failed.get(chatId);
    },
    scopeRemoved,
    endCheckoutWaits,
    cancelRefused: ({ scope, chatId, messageId }, { attemptRef }, reason) =>
      withdrawAdmitted({ scope, chatId, messageId, attemptRef }, reason),
    launchingScopes: (chatId, messageId) =>
      launchesOf(chatId, messageId).map(({ scope }) => scope),
    desktopScopes: (chatId, messageId) =>
      launchesOf(chatId, messageId)
        .filter(({ desktop }) => desktop)
        .map(({ scope }) => scope),
    retrySettings: (turnRunId) => {
      const settings = runSettings.get(turnRunId);
      return (
        settings && {
          ...settings,
          ...(daemonTurnPrompt(turnRunId)?.ranWithoutAsking && {
            ranWithoutAsking: true,
          }),
        }
      );
    },
    payerNow: async (key, intent) => {
      if (standsIn()) return undefined;
      const { tabsFile } = await requireRepository().getState(key.scope, {
        chatIds: [key.chatId],
      });
      const tab = tabsFile.tabs.find(({ id }) => id === key.chatId);
      const proof =
        tab &&
        (await askWhoPays(
          { ...key, eventNamespace: 'initial', admissionGeneration: 0 },
          intent,
        ));
      if (proof?.billingRefusal) return 'changed';
      if (!isVouched(proof)) return undefined;
      const payer = proof.attestedBilling?.payer;
      return payer ? { payer } : {};
    },
    retireUnlaunchedAnswers: async (scope, orphaned) => {
      const retire = async (
        repository: ChatStateV2Repository,
      ): Promise<void> => {
        const { records } = (await readAttempts(repository, scope)).toLedger();
        for (const { attemptRef, chatId, messageId } of records.filter(
          (record) =>
            isUnclaimedAnswerAttempt(record) && orphaned(record.attemptRef),
        ))
          await retireRefusedAnswer(
            scope,
            chatId,
            messageId,
            attemptRef,
            'receipt_spent',
            () => orphaned(attemptRef),
          );
      };
      await untilWritten((repository) =>
        options.closing?.()
          ? Promise.resolve()
          : options.admitScope
            ? options.admitScope(scope, () => retire(repository))
            : retire(repository),
      );
    },
    awaitHandoff: async (attemptRef) => {
      await turns.get(attemptRef);
    },
    retireRetry: async (key, receipt) => {
      const stopped = await transition(
        requireRepository(),
        { ...key, attemptRef: receipt.attemptRef },
        (record) =>
          record.state === 'admitted' &&
          !record.claim &&
          !record.agentSend &&
          record.queueEntryId === undefined &&
          record.chatId === key.chatId &&
          record.messageId === key.messageId &&
          record.admissionGeneration === receipt.admissionGeneration
            ? {
                ...record,
                state: 'stopped',
                reason: 'stopped_before_handoff',
                stopRequestId: `retry-cancel:${receipt.attemptRef}`,
              }
            : undefined,
        'cancelled',
      );
      if (stopped) tally.stopped += 1;
    },
    launchRetry: async (key, proof) => {
      const repository = requireRepository();
      const state = await repository.getState(key.scope, {
        chatIds: [key.chatId],
      });
      const view = await readAttempts(repository, key.scope);
      const record = view.forMessage(key.chatId, key.messageId);
      if (
        !record ||
        record.state !== 'admitted' ||
        proof.messageId === key.messageId ||
        !retryStillOwnsChat(state, view, key.chatId, key.messageId, proof) ||
        record.agentSend ||
        record.queueEntryId !== undefined ||
        view
          .toLedger()
          .records.some(
            (other) =>
              other.chatId === key.chatId &&
              other.messageId === key.messageId &&
              other.attemptRef !== record.attemptRef,
          )
      )
        throw chatTurnLaunchRefused('not_admitted');
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
      if (
        !intent.success ||
        chatTurnLaunchIntentDigest(intent.data) !==
          chatTurnLaunchIntentDigest(proof.intent)
      )
        throw chatTurnLaunchRefused('not_admitted');
      return launchAttempt({
        scope: key.scope,
        chatId: key.chatId,
        messageId: key.messageId,
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        launchRequestId: `retry:${key.messageId}`,
        retry: proof,
        intent: intent.data,
      });
    },
    onRunEnded: runEnds.listen,
    lookup: async (key) => {
      const record = (
        await readAttempts(requireRepository(), key.scope)
      ).forMessage(key.chatId, key.messageId);
      return record?.claim &&
        record.admissionGeneration === key.admissionGeneration
        ? disposition(record)
        : undefined;
    },
    running: async (scope) =>
      (
        await readAttempts(requireRepository(), scope, {
          initializeIfMissing: false,
        })
      )
        .toLedger()
        .records.filter(
          (record, _index, all) =>
            record.state !== 'accepted' ||
            newestChatTurnRun(all, record.chatId) === record,
        )
        .flatMap(({ state, claim, chatId, attemptRef, ...record }) =>
          claim &&
          (state === 'accepted' ||
            (state === 'claimed' &&
              !claim.host &&
              options.providerStop?.unconfirmed?.(claim.turnRunId) === true))
            ? [
                {
                  scope,
                  chatId,
                  attemptRef,
                  admissionGeneration: record.admissionGeneration,
                  turnRunId: claim.turnRunId,
                  ...(claim.host && { host: claim.host }),
                  ...(state === 'claimed' && { unconfirmed: true as const }),
                  ...(record.scoped && { scoped: record.scoped }),
                },
              ]
            : [],
        ),
    startedHere: () => started,
    framesSaved: async (limit) =>
      (
        await Promise.all([
          options.handoff?.framesSaved?.(limit),
          options.mainHosted?.writer.saved(limit),
        ])
      ).every((saved) => saved !== false),
    handingOff: (attemptRef) =>
      preflights.has(attemptRef) || inFlight.has(attemptRef),
    settleRun: (run, outcome, reason, restart) =>
      exclusive(run.attemptRef, async () => {
        if (run.scopeRemoved) return 'not_found';
        if (run.unconfirmed) return endUnconfirmed(run);
        if (run.endSaved) {
          const record = (
            await readAttempts(requireRepository(), run.scope)
          ).find(run.attemptRef);
          if (
            record?.state !== 'ended' ||
            record.claim?.turnRunId !== run.turnRunId
          )
            return 'not_found';
          unsavedRuns.delete(run.turnRunId);
          started.delete(run.attemptRef);
          forgetAdmitted(run.attemptRef);
          runEnds.tell(run.scope, record);
          return 'ended';
        }
        let ended: DaemonChatTurnRunEnd = 'not_found';
        let requeued = false;
        let turnEnded = false;
        let saved: ChatTurnRunOutcome | undefined;
        let shown: ChatTurnRunOutcome | undefined;
        let settled: ChatTurnLaunchAttemptRecord | undefined;
        await requireRepository().transactWith(
          run.scope,
          async (current, _revision, transaction) => {
            if (run.scopeRemoved) return [];
            const view = transaction.turnLaunchAttempts;
            const record = view?.find(run.attemptRef);
            if (
              record &&
              (record.queueEntryId || unsavedRuns.has(run.turnRunId)) &&
              record.claim?.host === undefined &&
              record.state !== 'ended' &&
              record.stopRequestId === undefined &&
              (options.closing?.() ||
                markedByQuit(
                  current.tabsFile.tabs.find(({ id }) => id === run.chatId),
                  record.messageId,
                  record,
                ))
            ) {
              ended = 'already_settled';
              return [];
            }
            const unsaved =
              view && unsavedRuns.has(run.turnRunId)
                ? endUnsavedRun(current, view, run, outcome)
                : undefined;
            if (unsaved) ended = 'ended';
            else if (view)
              ended = endChatTurnRun(
                view,
                run,
                (record && savedWorkerEnd(record)) || outcome,
                reason,
              );
            if (!view || !record || ended !== 'ended') return [];
            const after = view.find(run.attemptRef);
            settled =
              record.state === 'accepted' ||
              (unsaved && after?.state === 'ended')
                ? after
                : undefined;
            const marker =
              settled?.state === 'ended'
                ? turnRunMutations(current, view, settled, now())
                : [];
            const state = settled
              ? withSavedEnd(current, view, settled, now())
              : current;
            saved =
              unsaved ||
              (record.state === 'ended' && record.outcome) ||
              savedWorkerEnd(record) ||
              outcome;
            shown =
              saved === 'completed' &&
              after?.transcriptIncomplete === true &&
              !turnCompleted(state, run.chatId, record.messageId)
                ? 'failed'
                : saved;
            requeued =
              record.claim?.host !== 'electron_main' &&
              requeuedAtEnd(current, run.chatId, record.messageId);
            if (record.claim?.host === 'electron_main') {
              if (record.state !== 'accepted') return [];
              const ending = mainHostedEndMutations(
                current,
                run.promptNotHandedOver
                  ? { ...record, promptNotHandedOver: true }
                  : record,
                outcome,
                restart === true,
                run.transcriptIncomplete === true,
                outcome === 'failed' || reason === 'withdrawn'
                  ? view
                  : undefined,
                run.deliveryProved,
              );
              if (!run.stopAsked)
                await options.mainHosted?.recordCutOff(
                  run.scope,
                  current,
                  after,
                  ending,
                );
              const tookBack = ending.some(
                (mutation) =>
                  mutation.type === 'message.removed' &&
                  mutation.messageId === record.messageId,
              );
              const unsent =
                record.queueEntryId !== undefined &&
                record.claim.launchRequestId ===
                  offeredLaunchId(
                    record.queueEntryId,
                    record.admissionGeneration,
                  ) &&
                outcome === 'failed' &&
                run.promptNotHandedOver === true &&
                run.deliveryProved !== true &&
                record.promptAcceptedKey === undefined &&
                !tookBack;
              return [
                ...marker,
                ...ending,
                ...(unsent
                  ? [unsentPromptNote(run.chatId, record.messageId, now())]
                  : []),
              ];
            }
            const lost = missingSessionMutations(
              current,
              run.chatId,
              record.messageId,
              run.missingSession,
            );
            if (!run.framesDrained || options.closing?.()) {
              const inputs = laterRunOf(view, record)
                ? { state: current, mutations: [] }
                : settleWorkerTurnEnd(
                    current,
                    run.chatId,
                    record.messageId,
                    run.framesDrained ? view : undefined,
                    now(),
                    options.mainHosted?.offersServed !== false,
                  );
              return [
                ...marker,
                ...settledInputMutations(run.chatId, inputs),
                ...(options.closing?.() ? [] : lost),
              ];
            }
            const end = shown;
            const ending = workerRunEndMutations(
              state,
              view,
              record,
              end,
              {
                turnRunId: run.turnRunId,
                lostRows: saved === 'completed' && end === 'failed',
              },
              now(),
              options.mainHosted?.offersServed !== false,
              () => {
                requeued = true;
              },
              run.stopped &&
                ((): void => {
                  turnEnded = true;
                }),
            );
            await options.mainHosted?.recordCutOff(
              run.scope,
              current,
              after,
              ending,
            );
            return [...marker, ...ending, ...lost];
          },
          {
            source: 'renderer-command',
            mutationId: `turn-run-end:${run.attemptRef}:${randomUUID()}`,
            chatIds: [run.chatId],
            ...(run.stopped &&
              run.framesDrained &&
              !options.closing?.() && { fullTranscript: true }),
          },
        );
        unsavedRuns.delete(run.turnRunId);
        started.delete(run.attemptRef);
        forgetAdmitted(run.attemptRef);
        if (saved) run.onRecorded?.(saved, shown ?? saved, turnEnded);
        runEnds.tell(run.scope, settled);
        if (requeued)
          await options.wakeQueue?.(
            { scope: run.scope, chatId: run.chatId },
            true,
          );
        return ended;
      }),
    stopLive: (chat, turnRunId) => {
      const stop = options.providerStop;
      if (!stop) return false;
      if (turnRunId === undefined) return stop.revokeChat?.(chat) ?? false;
      if (!stop.held(turnRunId) && !stop.unconfirmed?.(turnRunId)) return false;
      stop.revoke(turnRunId);
      return true;
    },
    park: async (key, blockingTurnId) => {
      const repository = requireRepository();
      const located = (await readAttempts(repository, key.scope)).forMessage(
        key.chatId,
        key.messageId,
      );
      if (
        !located ||
        located.admissionGeneration !== key.admissionGeneration ||
        located.eventNamespace !== key.eventNamespace
      )
        throw chatTurnLaunchRefused('not_admitted');
      return exclusive(located.attemptRef, async () => {
        const record = (await readAttempts(repository, key.scope)).find(
          located.attemptRef,
        );
        if (!record) throw chatTurnLaunchRefused('receipt_spent');
        if (record.state !== 'claimed') return disposition(record);
        if (record.agentSend || record.agentSent || record.scoped)
          throw chatTurnLaunchRefused('harness_unavailable');
        if (
          record.queueEntryId !== undefined &&
          record.claim?.host === undefined
        )
          return disposition(record);
        return parkClaimed(repository, key.scope, record, blockingTurnId);
      });
    },
    stop: async (exact, context) => {
      if (
        !context.caller.grants.includes('core.chat.write') &&
        !canopyScopedCall(context, SCOPED_CALLER_FAMILIES.stop)
      )
        throw attemptStopPeerRequired();
      const automatic = exact.stopRequestId.startsWith('chat-withdraw:');
      const scope = {
        projectId: exact.scope.workspaceId,
        worktreeId: exact.scope.worktreeId,
      };
      const pressed = isPressedStop(exact) ? exact.turnRunId : undefined;
      return holdingChildren(scope, pressed, (holds) =>
        stopAttempt(
          holds,
          scope,
          (view) => view.find(exact.attemptRef),
          (record) =>
            record.messageId === exact.messageId &&
            record.eventNamespace === exact.eventNamespace &&
            record.admissionGeneration === exact.admissionGeneration &&
            (!exact.unlessQueued || record.queueEntryId === undefined) &&
            (!record.claim || record.claim.turnRunId === exact.turnRunId) &&
            !(record.queueRowEdited && waitsInQueue(record)) &&
            !(
              automatic &&
              exact.drainedFrom &&
              !waitsInQueue(record) &&
              record.stopRequestId !== exact.stopRequestId
            ),
          exact.stopRequestId,
          {
            ...exact,
            explicit:
              exact.launchRequestId !== undefined &&
              !exact.unlessQueued &&
              !automatic,
            withdrawal: automatic || exact.unlessQueued === true,
            follow: !automatic && !exact.unlessQueued && !exact.runningOnly,
          },
        ),
      );
    },
    awaitsCheckout: waitsForSetup,
    holds: (turnRunId) => options.providerStop?.held(turnRunId),
    launching: (attemptRef) => inFlight.has(attemptRef),
    holdsUnconfirmed: (turnRunId) =>
      options.providerStop?.unconfirmed?.(turnRunId) === true,
    holdChildren: (turnRunId) =>
      options.providerStop?.holdChildren?.(turnRunId) ??
      ((): void => undefined),
    holdMessage: (chat, messageId) =>
      options.providerStop?.holdMessage?.(chat, messageId) ??
      ((): void => undefined),
    handedOverScopes,
    unconfirmedUnderWay: ({ scope, chatId }) =>
      [...handedToWorker.values()].some(
        (entry) =>
          entry.chatId === chatId &&
          options.providerStop?.underWay?.(entry.turnRunId) === true &&
          sameChatScope(entry.scope, scope),
      ),
    spentHandoffs: ({ scope, chatId }) =>
      [...handedToWorker]
        .filter(
          ([attemptRef, entry]) =>
            entry.chatId === chatId &&
            inFlight.has(attemptRef) &&
            options.providerStop?.spent?.(entry.turnRunId) === true &&
            sameChatScope(entry.scope, scope),
        )
        .map(([attemptRef, { turnRunId }]) => ({
          turnRunId,
          settled: (turns.get(attemptRef) ?? Promise.resolve()).then(
            () => undefined,
          ),
        })),
    stopQueued: (
      key,
      stopRequestId,
      { keepWaiting, stopParked, keepPrompt, attemptRef } = {},
    ) =>
      holdingChildren(key.scope, undefined, (holds) =>
        stopAttempt(
          holds,
          key.scope,
          (view) =>
            attemptRef === undefined
              ? view.forMessage(key.chatId, key.messageId)
              : view.find(attemptRef),
          (record) =>
            record.eventNamespace === key.eventNamespace &&
            record.admissionGeneration === key.admissionGeneration,
          stopRequestId,
          {
            ...(keepWaiting !== true && { withdrawWaiting: true as const }),
            stopParked,
            keepPrompt,
          },
        ),
      ),
    reserveUnlaunched: async (callerId, scope) => {
      let held = true;
      const release = (): void => {
        if (!held) return;
        held = false;
        const left = (reserved.get(callerId) ?? 1) - 1;
        if (left > 0) reserved.set(callerId, left);
        else reserved.delete(callerId);
      };
      reserved.set(callerId, (reserved.get(callerId) ?? 0) + 1);
      const mayWait = (uncounted?: ReadonlySet<string>): boolean =>
        unlaunchedOf(callerId, uncounted) <= SCOPED_CALLER_MAX_UNLAUNCHED;
      const fits = (): boolean => scopedCallerRuns.fits(callerId, reserved);
      if (mayWait() && fits()) return release;
      let uncounted: ReadonlySet<string>;
      try {
        uncounted = await settleHolds(callerId, scope);
      } catch (error) {
        release();
        throw error;
      }
      const waits = mayWait(uncounted);
      if (waits && fits()) return release;
      release();
      if (waits) throw scopedRunningLimit();
      return undefined;
    },
    stopUnrecorded: (message, exact) => {
      const run = acceptedRuns.get(messageKey(message));
      const stop = options.providerStop;
      if (
        run === undefined ||
        (exact &&
          (exact.attemptRef !== run.attemptRef ||
            exact.turnRunId !== run.turnRunId)) ||
        !stop?.held(run.turnRunId)
      )
        return false;
      stop.revoke(run.turnRunId);
      tally.stopped += 1;
      return true;
    },
    withdrawOnRevoke: (scoped, key, { attemptRef }, callerId) => {
      const withdraw = (): void => {
        scopedAdmissions.delete(attemptRef);
        void withdrawRevoked(key, attemptRef);
      };
      if (scoped.live) {
        scopedAdmissions.set(attemptRef, {
          callerId,
          scope: key.scope,
          chatId: key.chatId,
          release: scoped.onRevoked(withdraw),
        });
        scopedCallerRuns.note(attemptRef, callerId, () => {
          const run = acceptedRuns.get(messageKey(key));
          return (
            scopedAdmissions.has(attemptRef) ||
            launchesOf(key.chatId, key.messageId).length > 0 ||
            (run !== undefined && runUnderWay(run.turnRunId))
          );
        });
      } else withdraw();
    },
  };
  const { launchWorker } = attempts;
  const admitWorker = options.admitLaunch ?? options.admitScope;
  return {
    ...attempts,
    ...(launchWorker &&
      admitWorker && {
        launchWorker: async (
          desktop: DesktopTurnDispatch,
        ): Promise<DaemonChatTurnLaunchResult> => {
          const { scope: wire, turnId, admission } = desktop.params;
          const scope = {
            projectId: wire.workspaceId,
            worktreeId: wire.worktreeId,
          };
          let admitted = false;
          try {
            return await admitWorker(scope, () => {
              admitted = true;
              return launchWorker(desktop);
            });
          } catch (error) {
            if (
              !admitted &&
              admission &&
              !isProbeRoot(desktop.params.launch?.cwdRootId ?? '')
            )
              await withdrawAdmitted(
                {
                  scope,
                  chatId: wire.chatId,
                  messageId: turnId,
                  attemptRef: admission.attemptRef,
                },
                isDaemonChatSplitLockedError(error)
                  ? 'split_locked'
                  : undefined,
              );
            throw error;
          }
        },
      }),
    launch: (params, context) =>
      params.intent.cwdRootId.startsWith(
        CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
      )
        ? attempts.launch(params, context)
        : counted(attempts.launch(params, context)),
    launchQueued: (key, queueEntryId, dispatch) =>
      counted(attempts.launchQueued(key, queueEntryId, dispatch)),
    launchRetry: (key, proof) => counted(attempts.launchRetry(key, proof)),
    counts: () => ({
      ...tally,
      refused: { ...refused },
      ...(revokeFailed > 0 && { revokeFailed }),
    }),
  };
}

export function createDaemonChatTurnLaunchModule(options: {
  readonly attempts?: DaemonChatTurnAttempts;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly admit?: (
    module: RuntimeModule,
    onRefused: (
      params: unknown,
      context: CanopyHandlerContext,
    ) => Promise<void>,
  ) => RuntimeModule;
}): RuntimeModule {
  const onRefused = async (
    params: unknown,
    context: CanopyHandlerContext,
    reason?: 'split_locked',
  ): Promise<void> => {
    const launch =
      CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.launch'].params.safeParse(
        params,
      );
    if (
      !launch.success ||
      !context.caller.grants.includes('core.chat.write') ||
      isProbeRoot(launch.data.intent.cwdRootId)
    )
      return;
    if (launch.data.wake) throw chatTurnWakeRefused('wake_chat_closed');
    const { scope, chatId, messageId, receipt } = launch.data;
    await options.attempts?.cancelRefused?.(
      {
        scope: { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
        chatId,
        messageId,
      },
      receipt,
      reason,
    );
  };
  const publishing = new Map<string, Set<Promise<unknown>>>();
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_TURN_LAUNCH_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.turn.launch':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.launch'],
      },
      streams: {},
    },
    schemaRevisions: {
      'core.chat.turn.launch': DAEMON_CHAT_TURN_LAUNCH_SCHEMA_REVISION,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.turn.launch': async (params, context) => {
          if (
            !context.caller.grants.includes('core.chat.write') &&
            !canopyScopedCall(context, SCOPED_CALLER_FAMILIES.launch)
          )
            throw chatTurnLaunchRefused('peer_required');
          refuseUnservedLaunchFeatures(params);
          for (const namespace of [
            'chat_storage_v2',
            'chat_storage_manifests',
          ] as const)
            if (
              !evaluateStorageWrite(namespace, 'daemon', options.ownership)
                .allowed
            )
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message:
                  'The daemon does not write chat storage under the current ownership rows.',
                details: { reason: 'ownership' },
                retry: { kind: 'never' },
              });
          if (!options.attempts)
            throw uncomposed(
              'Chat turn launches require live turn execution, which is not composed on this daemon.',
            );
          try {
            const key = JSON.stringify([
              context.lease?.leaseId,
              params.scope.workspaceId,
              params.scope.worktreeId,
              params.chatId,
              params.messageId,
              params.receipt.attemptRef,
              params.receipt.admissionGeneration,
              params.launchRequestId,
            ]);
            if (params.inspect) {
              if (!options.attempts.inspect)
                throw chatTurnLaunchRefused('host_unavailable');
              const prior = publishing.get(key);
              if (prior) await Promise.allSettled(prior);
              return await options.attempts.inspect(params, context);
            }
            if (params.wake) {
              if (!options.attempts.launchWake)
                throw chatTurnLaunchRefused('host_unavailable');
              return await options.attempts.launchWake(params, context);
            }
            const result = options.attempts.launch(params, context);
            if (!params.host) return await result;
            const pending = publishing.get(key) ?? new Set<Promise<unknown>>();
            publishing.set(key, pending);
            pending.add(result);
            try {
              return await result;
            } finally {
              pending.delete(result);
              if (!pending.size) publishing.delete(key);
            }
          } catch (error) {
            if (isDaemonChatSplitLockedError(error)) {
              if (params.wake) throw chatTurnLaunchRefused('host_unavailable');
              await onRefused(params, context, 'split_locked');
            }
            if (error instanceof ChatTurnLaunchAttemptsSaturatedError)
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.chat.turn.launch.saturated',
                message: 'This chat scope holds too many launch attempts.',
                retry: { kind: 'never' },
              });
            throw error;
          }
        },
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(module, onRefused) : module;
}
