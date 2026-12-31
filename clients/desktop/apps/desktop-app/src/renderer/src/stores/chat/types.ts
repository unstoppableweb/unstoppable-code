import type { CoreChatTurnBillingSource } from '@canopy/protocol/canopy-core';
import type { CloudSendPress } from './web-core/send-order';
import type { PairedFenceToken } from './paired-computer/account-generation';
import type {
  AgentModelConfig,
  AgentProviderType,
  ApprovalRequestEvent,
  AppliedOrgMemoryTurn,
  AttachmentMeta,
  ChatActiveSessionInfo,
  ChatAttachmentPromptContext,
  ChatInterfaceMode,
  ChatModel,
  ChatSendAuthRefusal,
  ChatSendMessageRequest,
  ChatSendRefusal,
  ChatTabPluginSelections,
  ChatTurnPhase,
  ChatWatcherFiredInfo,
  ClaudeTerminalLaunchRequest,
  DeferredToolsReloadLifecycle,
  EmptyCompletionRecovery,
  ExternalProjectProvider,
  FileReference,
  McpAskUserEvent,
  McpQuestionAnswer,
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedChatTab,
  QueuedMessageQueueStall,
  QueuedMessageRetryBlockedReason,
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
  ResolvedAgentModelConfig,
  StaleSessionInfo,
  ThinkingLevel,
  TodoItem,
  WorktreeSelection,
  SettingsHeldChange,
} from '@canopy/desktop-shared/types';
import type { LoadedSubagentSummary } from '@canopy/agent-transcript/lib/subagent-tree/native-inputs';
import type { WorkflowRunLocation } from '@/components/subagents/workflow-run-launches';
export type { AppliedOrgMemoryTurn } from '@canopy/desktop-shared/types';

export interface ProvisionalFirstSend {
  userMessageId: string;
  submittedAt: number;
  retryStartedAt?: number;
  phase: 'preparing' | 'dispatched' | 'unconfirmed' | 'queued' | 'failed';
  attemptId?: string;
  failure?: ProvisionalFirstSendFailure;
  dispatchClaimed?: boolean;
  terminalPromptText?: string;
  terminalUserMessageId?: string;
  ownedTitle?: Pick<ChatTab, 'title' | 'automaticTitleState'>;
  priorTitle?: Pick<ChatTab, 'title' | 'automaticTitleState'>;
}

export interface ProvisionalFirstSendFailure {
  recoveryModelSelectionAccepted?: true;
  failureId: string;
  model: string;
  message: string;
}

export interface StreamingTabVerificationResult {
  projectId: string;
  worktreeId: string;
  key: string;
  activeSet: Set<string>;
  sessionByChatId: Map<string, ChatActiveSessionInfo>;
}

export interface HydratedWorktreeTabsResult {
  key: string;
  chatState: WorktreeChatState;
  pendingQuestions: Record<string, PendingQuestion>;
  pendingApprovals: Record<string, ApprovalRequestEvent>;
  removedStaleApprovals: boolean;
  wasEmpty: boolean;
  preservedAnyOnRestore: boolean;
}

export type CreateTabTarget = WorktreeSelection & {
  automaticReplacement?: true;
  restored?: true;
  approvalMode?: ChatTab['approvalMode'];
  newChatPress?: true;
  planMode?: boolean;
  id?: string;
  title?: string;
  replaceActiveEmpty?: boolean;
  model?: ChatModel;
  modelExplicitlyChosen?: boolean;
  thinkingLevel?: ThinkingLevel;
  interfaceMode?: ChatInterfaceMode;
  modelConfig?: AgentModelConfig;
  codexFastModeEnabled?: boolean;
  pluginSelections?: ChatTabPluginSelections;
  selectedRepoId?: string;
  deferredToolsAllowed?: boolean;
};

export type ChatActionTarget = Pick<
  WorktreeSelection,
  'projectId' | 'worktreeId'
>;

export type ChatBlock = PersistedChatBlock;

export type ChatMessage = PersistedChatMessage;

export interface QueuedChatMessage {
  promptSource?: 'human' | 'automated';
  pendingSend?: boolean;
  hostQueueEntryId?: string;
  hostQueueRevision?: number;
  supersedesUserMessageId?: string;
  origin?: 'desktop' | 'portal';
  enqueuedAtMs?: number;
  turnPhase?: ChatTurnPhase;
  waitingReason?: QueuedMessageWaitingReason;
  heldRemoteSenderLabel?: string;
  steerRefusal?: QueuedMessageSteerRefusal;
  queueStall?: QueuedMessageQueueStall;
  retryBlockedReason?: QueuedMessageRetryBlockedReason;
  heldUntilRetry?: true;
  retryable?: boolean;
  blockedByBackgroundWork?: true;
  editLocked?: boolean;
  forceLocked?: true;
  canSteer?: boolean;
  steerBlockedByCapabilityChange?: boolean;
  restartHeldChanges?: readonly SettingsHeldChange[];
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  scheduledSendDraft?: { runAt: string };
  dispatchOptions?: QueuedChatDispatchOptions;
  reason?: string;
  queuedHookQueueId?: string;
  leftByCancelledHook?: true;
  inputMode?: 'typed' | 'voice';
  watcherFired?: ChatWatcherFiredInfo;
  agentSent?: ChatSendMessageRequest['agentSent'];
}

export type QueuedWithoutDispatchLocation = 'renderer' | 'host';

export interface SendMessageDispatchOptions {
  pairedFence?: PairedFenceToken;
  localAccountEpoch?: number;
  personalPrompt?: true;
  textKeptByCaller?: true;
  onOwnerChanged?: () => void;
  eagerEcho?: ChatMessage;
  terminalPlanImplementation?: true;
  replaceFailedFirstSend?: { userMessageId: string; failureId: string };
  pressedBilling?: ChatSendMessageRequest['billing'];
  shownBillingSource?: CoreChatTurnBillingSource;
  planMode?: boolean;
  assistantMode?: ChatSendMessageRequest['assistantMode'];
  hiddenContext?: ChatSendMessageRequest['hiddenContext'];
  activePlan?: ChatSendMessageRequest['activePlan'];
  contextProjectId?: string;
  appAdvisorContext?: ChatSendMessageRequest['appAdvisorContext'];
  initiationSource?: ChatSendMessageRequest['initiationSource'];
  routedBotModeOrigins?: ChatSendMessageRequest['routedBotModeOrigins'];
  automationName?: string;
  packageOverlay?: ChatSendMessageRequest['packageOverlay'];
  userMessageId?: string;
  webCorePrincipalId?: string;
  webCoreAccountEpoch?: number;
  webCoreSendPress?: CloudSendPress;
  webCoreCommandId?: string;
  submittedAt?: number;
  watcherFired?: ChatSendMessageRequest['watcherFired'];
  watcherDeliveryId?: string;
  acceptedInputId?: string;
  agentSent?: ChatSendMessageRequest['agentSent'];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  composerAttachmentsReserved?: boolean;
  reservedRevertAttachmentPath?: string;
  throwOnDispatchFailure?: boolean;
  awaitTerminalLaunch?: true;
  awaitHostQueueDispatch?: true;
  canSubmit?: () => boolean;
  suppressDispatchErrorToast?: boolean;
  onTargetResolved?: (target: ChatActionTarget & { chatId: string }) => void;
  onDispatchAccepted?: () => void;
  onTerminalQueueAccepted?: () => void;
  onDispatchUncertain?: () => void;
  onDispatchRejected?: (
    refusal?: ChatSendAuthRefusal | ChatSendRefusal,
  ) => void;
  onPreDispatchRejected?: (
    refusal?: ChatSendAuthRefusal | ChatSendRefusal,
  ) => boolean | void;
  onQueuedWithoutDispatch?: (queue: QueuedWithoutDispatchLocation) => void;
  steerIntent?: {
    readonly sendWhileRunning: 'steer';
    readonly steerTurnId: string;
  };
}

export interface ClaudeTerminalLaunchOptions {
  assistantMode?: ClaudeTerminalLaunchRequest['assistantMode'];
}

export type QueuedChatDispatchOptions = Omit<
  SendMessageDispatchOptions,
  | 'webCoreSendPress'
  | 'attachmentPaths'
  | 'attachmentPromptContexts'
  | 'composerAttachmentsReserved'
  | 'reservedRevertAttachmentPath'
  | 'throwOnDispatchFailure'
  | 'awaitTerminalLaunch'
  | 'awaitHostQueueDispatch'
  | 'canSubmit'
  | 'suppressDispatchErrorToast'
  | 'onTargetResolved'
  | 'onTerminalQueueAccepted'
  | 'onDispatchUncertain'
  | 'onOwnerChanged'
  | 'eagerEcho'
  | 'onPreDispatchRejected'
  | 'onQueuedWithoutDispatch'
  | 'shownBillingSource'
  | 'steerIntent'
>;

export interface DeferredToolsReloadTabState {
  requestId: string;
  toolCallId: string;
  userMessageId?: string;
  lifecycle: DeferredToolsReloadLifecycle;
}

export interface CloudStopState {
  readonly phase: 'stopping' | 'not_stopped';
  readonly promptMessageId: string | undefined;
  readonly retryable?: boolean;
  readonly attempt?: number;
}

export interface StoppedTurnResumeState {
  userMessageId: string;
  status: 'available' | 'resuming';
  requestToken?: string;
  error?: string;
}

export interface SendingLease {
  userMessageId: string;
  kind: 'send' | 'resume' | 'hook';
  issuedAt: number;
  deadline: number;
  state: 'pending' | 'acknowledged' | 'expired';
}

export const SENDING_LEASE_MS = 15_000;

export interface LocalSubmission {
  pendingAttachments?: AttachmentMeta[];
  revertAttachmentPath?: string;
  unconfirmed?: true;
  textKeptByCaller?: true;
  timerId?: string;
  personal?: true;
  optimisticStreaming?: boolean;
  ownedTitle?: ProvisionalFirstSend['ownedTitle'];
  priorTitle?: ProvisionalFirstSend['priorTitle'];
}

export interface ChatTab extends Omit<
  PersistedChatTab,
  'messages' | 'planMode' | 'thinkingLevel' | 'proposalMode' | 'modelConfig'
> {
  messages: ChatMessage[];
  status: 'idle' | 'streaming' | 'error';
  modelRoutingStartedAt?: number;
  accountProxyRouted?: boolean;
  error: string | null;
  queuedMessages: QueuedChatMessage[];
  waitingDelegationIds?: readonly string[];
  restartHeldByBackgroundWork?: true;
  pendingUserMessages?: Array<ChatMessage & { localSend?: LocalSubmission }>;
  pendingTurn?: { userMessageId: string; timerMessage: ChatMessage };
  turnSubmissions?: ReadonlyMap<
    string,
    { userMessageId: string; startedAt: number }
  >;
  sendingLease?: SendingLease;
  pendingQueueDispatch?: {
    entryId: string;
    message: ChatMessage;
    previousMessageIds: string[];
    supersedesUserMessageId?: string;
  };
  pendingQueueMessages?: Array<{
    userMessageId: string;
    message: QueuedChatMessage;
    previousHostIds: string[];
    localSend?: LocalSubmission;
    hidden?: true;
  }>;
  provisionalFirstSend?: ProvisionalFirstSend;
  sendRefusal?: string;
  cloudStop?: CloudStopState;
  pendingInitialCreation?: boolean;
  hookTabSave?: 'pending' | 'failed' | 'refused';
  datedHere?: true;
  unstoredFile?: 'pending' | 'kept';
  pendingFilePick?: number;
  approvalModeProvisional?: true;
  transcriptStale?: true;
  pairedReadAcknowledged?: string;
  evictedSubagentRoot?: {
    native: LoadedSubagentSummary;
    hasWorkflowLaunches: boolean;
    workflowLocations: readonly WorkflowRunLocation[];
    ownDelegationRuns?: Readonly<Record<string, number>>;
  };
  planMode: boolean;
  thinkingLevel: ThinkingLevel;
  modelConfig: ResolvedAgentModelConfig;
  fastModeExplicit: boolean;
  recheckAfterWorktreeSetup?: boolean;
  proposalMode: 'optional' | 'required';
  sdkSessionId?: string;
  startFreshSessionOnNextSend?: string;
  codexReconstructionSeedId?: string;
  claudeForkSessionOnNextSend?: boolean;
  pendingRevertAttachmentPath?: string;
  returnedRevert?: { path: string; owner: number };
  readOnly?: boolean;
  importedFrom?: ExternalProjectProvider;
  emptyCompletionRecovery?: EmptyCompletionRecovery;
  staleSessionDetected?: StaleSessionInfo;
  staleSessionResumeId?: string;
  lastTurnWasResumeAttempt?: boolean;
  cancelRequestedByUser?: boolean;
  stoppedTurnResume?: StoppedTurnResumeState;
  forceQueuedMessageCancelPending?: boolean;
  ignoreNextCancellationTerminal?: boolean;
  unread?: boolean;
  unreadMarkedManually?: boolean;
  unreadRaisedByQuestion?: boolean;
  autoArchiveToggleVisible?: boolean;
  memoryByMessageId?: Record<string, AppliedOrgMemoryTurn>;
  lastEventAt?: number;
  currentTodos?: TodoItem[];
  currentTaskTodos?: TodoItem[];
  pendingAttachments?: AttachmentMeta[];
  scheduledSendDraft?: { runAt: string };
  queuedHookPlaceholder?: boolean;
  queuedHookStatusOrder?: number;
  queuedHookChatCreated?: boolean;
  queuedHookInfo?: { triggerName: string; timestamp: number };
  editingQueuedMessageIndex?: number;
  editingQueuedMessageFocusAllowed?: boolean;
  pendingQueuedMessageEditId?: string;
  deferredToolsReload?: DeferredToolsReloadTabState;
}

export interface PendingQuestion {
  delivery?: 'async';
  dismissedAt?: number;
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  questions: McpAskUserEvent['questions'];
  answers?: McpQuestionAnswer[];
  answeredAt?: number;
  toolUseId?: string;
}

export interface PendingPlanExit {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  source: AgentProviderType;
  toolInput: Record<string, unknown>;
}

export interface WorktreeChatState {
  tabs: ChatTab[];
  activeTabId: string;
  lastActiveEditableChatId?: string;
  lastActiveChatProvider?: AgentProviderType;
}

export const WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT =
  'canopy:worktree-chat-open-archive-transcript';

export interface WorktreeChatOpenArchiveTranscriptDetail {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface DelegationStreamScopeHints {
  epoch: number;
  runs: Record<string, { streamRevision: number; cardRevision: number }>;
}

export function delegationStreamRunKey(
  chatId: string,
  delegationId: string,
  runGeneration: number,
): string {
  return `${chatId}:${delegationId}:${runGeneration}`;
}
