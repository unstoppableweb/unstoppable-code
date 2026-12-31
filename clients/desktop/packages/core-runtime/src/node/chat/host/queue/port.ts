import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
import type { InputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import type { AgentSendAcceptanceFacts } from '@canopy/agent-transcript/chat-state/chat-send-actions';
import type { ProjectChatAddress } from '@canopy/agent-transcript/chat-state/project-discovery';
import type { TurnApproval } from '@canopy/agent-transcript/chat-state/send-approval-narrowing';
import type {
  ArchivedChatsFile,
  ChatCommandEnvelope,
  ChatCommandOutcome,
  ChatCommandResult,
  ChatCoreMutation,
  ChatJournalRecord,
  ChatQueueEditRequest,
  ChatQueueOrigin,
  ChatQueueTarget,
  ChatQueueUpdatedEvent,
  ChatRuntimeState,
  ChatSendMessageRequest,
  ChatStateChange,
  ChatTabsFile,
  ChatWatcherHeldOutcome,
  PersistedChatTab,
  PersistedCommandReceipt,
  PersistedHostQueuedMessage,
  RemoteControlChatSendIdentity,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { CodexContextWindowSetting } from '@canopy/protocol/agent-model-config';
import type { TerminalPromptLatch } from '../../state/lib/remote-turn-input';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type { PersistedToolOutputReference } from '@canopy/protocol/canopy-core/core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type {
  ChatAgentSentCloudChatSender,
  ChatAgentSentPipelineSender,
  ChatInputAdmission,
  ChatInputDeliveryEvent,
  ChatInputDeliveryRow,
  ChatInputWithdrawal,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { queuePortState } from './port-state';

export type AgentSendRefusalCode =
  | 'not_found'
  | 'agent_origin_unavailable'
  | 'unknown_bot'
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'owner_context_unavailable'
  | 'validation_failed'
  | 'cowork_folder_missing'
  | 'target_not_ready'
  | 'unsupported_action'
  | 'missing_capability'
  | 'authorization_conflict'
  | 'stale_ui_state'
  | 'policy_blocked'
  | 'quota_exceeded';

export interface AgentSession {
  sendMessage(text: string, options?: AgentSessionSendOptions): void;
  getSteeringCapabilities?(): ChatSteeringCapabilities;
  getAppliedCodexContextWindow?(): CodexContextWindowSetting | undefined;
  getAppliedCodexThinkingLevel?(turnId: string): ThinkingLevel | undefined;
  getSteeringWorkingDirectory?(): string;
  getSteeringTarget?(): SteeringTarget | undefined;
  submitSteeringInput?(
    text: string,
    attemptId: string,
    userMessageId: string,
    target?: SteeringTarget,
    handoff?: TypedSteeringHandoff,
  ): Promise<ChatInputSubmitResult>;
  withdrawSteeringInput?(attemptId: string): Promise<ChatInputWithdrawal>;
  interruptWithPendingSweep?(): Promise<void>;
  hasPendingSteeringInput?(): boolean;
  isDisposed?(): boolean;
  getProviderSessionId?(): string | undefined;
  usesMcpServerConfig?(
    serverId: string,
    configId: string,
  ): { displayName: string } | undefined;
  reloadMcpServers?(): Promise<void>;
  setManagedDelegationMode?(mode: ManagedDelegationMode | undefined): void;
  steerActiveTurn?(
    text: string,
    clientUserMessageId?: string,
  ): Promise<boolean>;
  cancel(): Promise<void>;
  destroy(): Promise<void>;
  setPlanMode(enabled: boolean): Promise<void>;
  setApprovalMode(mode: ApprovalMode): Promise<void>;
  getAppliedApprovalMode?(): ApprovalMode | undefined;
  getAppliedApprovalRules?(): readonly ApprovalRule[] | undefined;
  setSpeed?(speed: CodexSpeed): Promise<void>;
  setFastMode?(enabled: boolean): Promise<void>;
  setCodexFastMode?(enabled: boolean): Promise<void>;
  setContextWindow?(
    setting: CodexContextWindowSetting | undefined,
  ): Promise<void>;
  setCodexProposalMode?(mode: 'optional' | 'required'): Promise<void>;
  setCodexAppServerIdleTimeoutMinutes?(minutes: number): Promise<void>;
  setRtkEnabled?(enabled: boolean): Promise<void>;
  readonly settingApplication?: ChatSessionSettingApplication;
  getAppliedTurnSettings?(): AgentSessionTurnSettings | undefined;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  setModel(model: ChatModel): Promise<void>;
}

export interface AgentSessionSendOptions {
  userInitiatedTurn?: boolean;
  attachments?: { baseDir: string; paths: readonly string[] };
  countsTowardSkillUsage?: boolean;
  userMessageId?: string;
  lifecycleExecutionId?: string;
  onPromptCompleted?: () => Promise<void>;
  inMemoryAttachments?: readonly WorkflowAttachmentRef[];
}

export type AgentSessionTurnSettings = ChatSessionTurnSettings;

export interface AuthorizedChatDispatch {
  readonly authorizationToken: symbol;
  readonly scope: ChatTurnStateScope;
  readonly dispatchOwner: symbol;
  readonly userMessageId: string;
  readonly operationEpoch: number;
  readonly kind: ChatDispatchKind;
  readonly canDispatch?: ChatPairingCheck;
}

export type CanonicalChatAddress = ProjectChatAddress | BotChatAddress;

export interface CanonicalChatState {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

export type ChatDispatchKind = 'ordinary';

export type ChatInputSubmitResult =
  | ChatInputAdmission
  | {
      kind: 'pending';
      attemptId: string;
      settlement?: Promise<ChatInputAdmission>;
    };

export interface ChatLifecycleTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatMutationOptions {
  source: ChatJournalRecord['source'];
  mutationId?: string;
  commandResult?: Omit<PersistedCommandReceipt, 'revision'>;
  checkpoint?: boolean;
  expectedRevision?: number;
  allowDuringScopeDeletion?: boolean;
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  rewriteReason?: 'prompt_relocation';
  initiated?: Extract<ChatStateChange, { type: 'chat.initiated' }>;
  preparePublish?: () => Promise<void>;
  beforePublish?: () => void;
}

export type ChatPairingCheck = () => boolean;

export type ChatPickupVerdict = 'accepted' | 'already-accepted' | 'rejected';

export type ChatQueueCommandResult = {
  commandId: string;
  outcome: ChatCommandOutcome;
  entityId?: string | undefined;
  messageId?: string | undefined;
  reason?: string | undefined;
  archivedAt?: string | undefined;
  portalSend?: RemoteControlChatSendIdentity | undefined;
  agentSendAcceptance?: AgentSendAcceptanceFacts | undefined;
  agentSteeringActor?:
    | {
        kind: 'project';
        projectType: 'code' | 'cowork';
        projectId: string;
        taskId: string;
        chatId: string;
      }
    | { kind: 'bot'; botId: string; taskId: string; chatId: string }
    | ChatAgentSentPipelineSender
    | ChatAgentSentCloudChatSender
    | undefined;
  workflowSteerPending?: true | undefined;
  workflowSteerAttempt?:
    | { attemptId: string; epoch: number; queuedMessageId: string }
    | undefined;
  workflowSteerRestore?:
    | {
        attemptId: string;
        epoch: number;
        queuedMessageId: string;
        queueRevision: number;
        precedingQueueIds?: string[] | undefined;
      }
    | undefined;
  workflowSteerRefusal?: 'agent_origin_unavailable' | undefined;
  workflowSteerRefused?: true | undefined;
  retryAttempt?: number | undefined;
  createRequestFingerprint?: string | undefined;
  queueRequestFingerprint?: string | undefined;
};

export type ChatQueueDispatchOptions = Pick<
  PersistedHostQueuedMessage,
  'requiredAccountProxyConnectionId'
> & {
  creditRetryAttemptId?: string;
  acceptanceReceipt?: ChatQueueCommandResult;
  reportHandoff?: (handedOff: boolean) => void;
  isStopped?: () => boolean;
  callerRequest?: ChatSendMessageRequest;
};

export interface ChatQueueEntryGuard {
  readonly entryRevision?: number;
}

export type ChatQueueMutationResult =
  | 'applied'
  | 'not_found'
  | 'busy'
  | 'conflict';

export type ChatQueueSteerResult = ChatQueueMutationResult | 'requeued';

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
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'edit';
      request: ChatSendMessageRequest;
      restoredAsyncQuestionId?: string;
      commandResult?: ChatQueueCommandResult;
    }
  | {
      type: 'cancel';
      request: ChatSendMessageRequest;
      lastErrorMessage?: string;
      keepPromptAsFailed?: true;
      agentSendRefusalCode?: AgentSendRefusalCode;
      commandResult?: ChatQueueCommandResult;
    }
  | {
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

export interface ChatQueuePersistenceWrite {
  readonly after: Promise<void>;
  readonly onQueued: () => void;
  readonly beforePublish?: () => void;
  readonly movedMessages?: readonly {
    readonly userMessageId: string;
    readonly fromRowId: string;
    readonly toRowId: string;
  }[];
}

export type ChatQueueSubmitOptions = ChatQueueDispatchOptions & {
  canCommit?: ChatPairingCheck;
};

export interface ChatReadSelection {
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  rawStreamCards?: boolean;
  pageOnly?: boolean;
  messageAnchor?: {
    messageId: string;
    fallbackMessageId?: string;
    previousRunMessageId?: string;
  };
}

export interface ChatScopeKey {
  projectId: string;
  worktreeId: string;
}

export type ChatSendAdmissionCheck = (
  tab: ChatSendAdmissionTab,
) => string | undefined;

export type ChatSendAdmissionTab = TerminalDrivenChatTab &
  Pick<
    PersistedChatTab,
    'approvalMode' | 'sessionApprovalRules' | 'selectedRepoId'
  >;

export interface ChatSendAdmissionTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
}

export interface ChatSessionSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

export interface ChatSessionTurnSettings {
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
}

export interface ChatStateCommit {
  cardChanges?: Extract<
    ChatStateChange,
    { type: 'delegation.card_state_updated' }
  >[];
  initiatedChanges?: Extract<ChatStateChange, { type: 'chat.initiated' }>[];
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  record: ChatJournalRecord;
  state: CanonicalChatState;
  applied: boolean;
  transcriptResets?: readonly string[];
  advancedChatIds?: readonly string[];
  markerRaisedChatIds?: readonly string[];
}

export interface ChatStateTransactionContext {
  readonly activeTabRevision: number;
  getRemoteControlSendReceipt(
    userMessageId: string,
  ): PersistedCommandReceipt | undefined;
  hasRemovedTab(tabId: string): boolean;
  hasRemovedArchiveEntry(archiveEntryId: string): boolean;
  hasRemovedMessage(messageId: string, chatId?: string): boolean;
  transcriptFields?: TranscriptFieldPreparation;
}

export type ChatStateTransactionOptions = V2MutationOptions & {
  trustedPrimaryRoleChange?: true;
  allowPrimaryScopeDeletion?: true;
  terminalPrompt?: TerminalPromptLatch;
  unsentRemoteInputId?: string;
  onQueued?: () => void;
};

export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type CommandReceipt = {
  commandId: string;
  outcome: ChatCommandOutcome;
  entityId?: string | undefined;
  messageId?: string | undefined;
  reason?: string | undefined;
  archivedAt?: string | undefined;
  portalSend?: RemoteControlChatSendIdentity | undefined;
  agentSendAcceptance?: AgentSendAcceptanceFacts | undefined;
  agentSteeringActor?:
    | {
        kind: 'project';
        projectType: 'code' | 'cowork';
        projectId: string;
        taskId: string;
        chatId: string;
      }
    | { kind: 'bot'; botId: string; taskId: string; chatId: string }
    | ChatAgentSentPipelineSender
    | ChatAgentSentCloudChatSender
    | undefined;
  workflowSteerPending?: true | undefined;
  workflowSteerAttempt?:
    | { attemptId: string; epoch: number; queuedMessageId: string }
    | undefined;
  workflowSteerRestore?:
    | {
        attemptId: string;
        epoch: number;
        queuedMessageId: string;
        queueRevision: number;
        precedingQueueIds?: string[] | undefined;
      }
    | undefined;
  workflowSteerRefusal?: 'agent_origin_unavailable' | undefined;
  workflowSteerRefused?: true | undefined;
  retryAttempt?: number | undefined;
  createRequestFingerprint?: string | undefined;
};

export type GeneratedSteeringResult =
  | { status: 'handled' | 'fallback' }
  | {
      status: 'requeue';
      rowId: string;
      epoch: number;
      continuation?: OrdinaryInputContinuation;
      watcherDeliveryHeld?: ChatWatcherHeldOutcome;
    };

export interface HistoryResolutionFence {
  rowId: string;
  currentAttemptId: string;
  epoch: number;
  matched: boolean;
  canCommit?: ChatPairingCheck;
}

export interface InputDeliveryObservation {
  observed: boolean;
  pickup?: ChatPickupVerdict;
}

export type InputDeliveryRepository = {
  getReceipt: (
    scope: ChatScopeKey,
    commandId: string,
  ) => Promise<PersistedCommandReceipt | undefined>;
  getRevision: (scope: ChatScopeKey) => Promise<number>;
  getState: (
    scope: ChatScopeKey,
    selection?: ChatReadSelection,
  ) => Promise<CanonicalChatState>;
  transactWith: (
    scope: ChatScopeKey,
    build: (
      current: CanonicalChatState,
      revision: number,
      context: ChatStateTransactionContext,
    ) => ChatCoreMutation[] | Promise<ChatCoreMutation[]>,
    options: ChatStateTransactionOptions,
  ) => Promise<ChatStateCommit>;
};

export type InputPickupObserver = (
  target: Target,
  row: InputRow,
  event: ChatInputDeliveryEvent,
) => Promise<void>;

export type InputRow = ChatInputDeliveryRow<ChatSendMessageRequest>;

export interface OrdinaryInputContinuation {
  attemptId: string;
  epoch: number;
}

export interface PendingSubmitSettlementFence {
  rowId: string;
  epoch: number;
  matched: boolean;
}

export type Receipt = {
  commandId: string;
  outcome: 'applied';
  entityId: string;
  agentSteeringActor?: Extract<
    ChatCommandEnvelope['command'],
    { type: 'chat.steer_queued_message' }
  >['agentSteeringActor'];
};

export type ResolveWorktreeTargetIdsFn = (
  projectId: string,
  worktreeId: string,
) => WorktreeTargetIds | null;

export interface RestoreQueueInputOptions {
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
}

export type SessionLookup = (
  target: Target,
) => Promise<AgentSession | undefined>;

export type SteerClaim = Receipt & {
  commandAttempt?: number;
  queuedMessageId?: string;
  queueRevision?: number;
  precedingQueueIds?: string[];
};

export interface SteerPairing {
  readonly actor?: ChatPairingCheck;
  readonly row?: ChatPairingCheck;
}

export interface SteeringTarget {
  sessionId: string;
  turnId?: string;
}

export type Target = ChatScopeKey & { chatId: string };

export type TerminalDrivenChatTab = {
  model?: string | undefined;
  sdkSessionId?: string | undefined;
  interfaceMode?: ChatInterfaceMode | undefined;
  providerType?: AgentProviderType | undefined;
  kind?: 'chat' | 'file' | undefined;
};

export type { TerminalPromptLatch };

export interface TranscriptFieldPreparation {
  readonly format: 4;
  publish(
    chatId: string,
    chunks: Iterable<string> | AsyncIterable<string>,
    signal?: AbortSignal,
  ): Promise<PersistedToolOutputReference>;
}

export interface TypedSteeringHandoff {
  expectedTurnId: string;
  canHandoff(): boolean;
}

export interface V2MutationOptions
  extends ChatMutationOptions, ChatReadSelection {}

export type WatcherDeliveryIngressCheck = (
  deliveryId: string,
  target: CanonicalChatAddress | null,
) => Promise<{ allowed: true } | ({ allowed: false } & ChatWatcherHeldOutcome)>;

export interface WorkflowAttachmentRef {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface WorktreeTargetIds {
  projectId: string;
  worktreeId: string;
}

export interface ChatQueueService {
  readonly arrivingRowIds: (
    projectId: string,
    worktreeId: string,
  ) => Map<string, ReadonlySet<string>>;
  readonly beginInputHydration: (
    projectId: string,
    worktreeId: string,
  ) => () => void;
  readonly cancel: (
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    liveRowsOnly?: boolean,
  ) => Promise<ChatQueueMutationResult>;
  readonly dispatchingUserMessageId: (
    target: ChatQueueTarget,
  ) => string | undefined;
  readonly edit: (
    request: ChatQueueEditRequest,
    commandResult?: ChatQueueCommandResult,
    attachmentMode?: 'replace' | 'preserve',
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    holdOwner?: string,
  ) => Promise<ChatQueueMutationResult>;
  readonly force: (
    target: ChatQueueTarget,
    entryId: string,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    releaseHold?: true,
  ) => Promise<ChatQueueMutationResult>;
  readonly getWorktreeSnapshots: (
    projectId: string,
    worktreeId: string,
  ) => ChatQueueUpdatedEvent[];
  readonly holdForWorktreeSetup: (
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ) => void;
  readonly holdsUserMessage: (
    target: ChatQueueTarget,
    userMessageId: string,
  ) => boolean;
  readonly hydratePersistedInput: (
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
  ) => void;
  readonly isTurnActive: (target: ChatQueueTarget) => boolean;
  readonly move: (
    target: ChatQueueTarget,
    entryId: string,
    beforeEntryId: string | null,
    commandResult?: ChatQueueCommandResult,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
  ) => Promise<ChatQueueMutationResult>;
  readonly releaseInputOwnership: (target: ChatQueueTarget) => void;
  readonly releaseWorktreeSetupHold: (
    target: ChatQueueTarget,
    options?: { firstUserMessageId?: string },
  ) => void;
  readonly restoreWithdrawnInput: (
    request: ChatSendMessageRequest,
    rowId: string,
    receipt: ChatQueueCommandResult | undefined,
    epoch: number,
    origin?: ChatQueueOrigin,
    restoredAsyncQuestionId?: string,
    options?: RestoreQueueInputOptions,
  ) => Promise<void>;
  readonly setEditLock: (
    target: ChatQueueTarget,
    entryId: string,
    locked: boolean,
    acquisitionId?: string,
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
    holdOwner?: string,
  ) => Promise<ChatQueueMutationResult>;
  readonly steer: (
    target: ChatQueueTarget,
    entryId: string,
    receipt: ChatQueueCommandResult & { commandAttempt?: number },
    guard?: ChatQueueEntryGuard,
    canCommit?: ChatPairingCheck,
  ) => Promise<ChatQueueSteerResult>;
  readonly submit: (
    request: ChatSendMessageRequest,
    origin: ChatQueueOrigin,
    beforeImmediateDispatch?: (options: {
      cancelledBeforeDispatch: boolean;
      startsTurn: boolean;
    }) => Promise<void>,
    options?: ChatQueueSubmitOptions,
  ) => Promise<void>;
  readonly takeWorktreeSetupHeldSends: (
    target: ChatQueueTarget,
    outcome: 'cancelled' | 'failed',
  ) => Promise<ChatSendMessageRequest[]>;
  readonly updateQueuedPluginSelections: (
    target: ChatQueueTarget,
    pluginSelections: ChatSendMessageRequest['pluginSelections'],
    deferredToolsAllowed: ChatSendMessageRequest['deferredToolsAllowed'],
  ) => void;
}

export interface ChatInputDeliveryCoordinatorMembers {
  readonly action: (
    envelope: ChatCommandEnvelope,
    canCommit?: ChatPairingCheck,
    remoteInput?: boolean,
  ) => Promise<ChatCommandResult>;
  readonly capabilities: (
    target: Target,
  ) => Promise<ChatSteeringCapabilities | undefined>;
  readonly hasQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  readonly holdsLiveQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  readonly isRestoringSteer: (target: Target, rowId: string) => boolean;
  readonly observeWithResult: (
    target: Target,
    event: ChatInputDeliveryEvent,
    settlementFence?: PendingSubmitSettlementFence,
    historyFence?: HistoryResolutionFence,
  ) => Promise<InputDeliveryObservation>;
  readonly recover: (target: Target, observed?: InputLedger) => Promise<void>;
  readonly restoreWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ) => Promise<'applied' | 'rejected' | 'not_found' | void>;
  readonly retryHeldSteerRestores: (target: Target) => Promise<void>;
  readonly scheduleHistoryResolution: (target: Target) => void;
  readonly settlePendingWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
  ) => Promise<'applied' | 'rejected' | 'not_found'>;
  readonly settleRevokedQueueIntent: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => Promise<void>;
  readonly settleUncheckedContinuation: (
    target: Target,
    rowId: string,
    continuation: { attemptId: string; epoch: number },
  ) => Promise<void>;
  readonly releaseSteerRestoration: (target: Target, rowId: string) => void;
  readonly steerGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    onClaimed?: () => void,
  ) => Promise<GeneratedSteeringResult>;
  readonly steerQueued: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    receipt: SteerClaim,
    claimed: () => void,
    origin?: 'desktop' | 'portal',
    ordinaryFallback?: 'restore' | 'requeue',
    pairing?: SteerPairing,
  ) => Promise<boolean>;
  readonly steerQueuedGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    canSteerNow: () => boolean,
    claimed: () => void,
  ) => Promise<GeneratedSteeringResult>;
  readonly stop: (
    target: Target,
    operation: () => Promise<void>,
    beforePublish?: () => void,
  ) => Promise<void>;
}

export interface QueuePort {
  readonly detachInputDelivery: (
    tab: PersistedChatTab,
    target: { projectId: string; worktreeId: string; chatId: string },
    createId: () => string,
  ) => PersistedChatTab['inputDelivery'];
  readonly inputSettingsKey: (tab: PersistedChatTab) => string;
  readonly validOrdinaryContinuation: (
    ledger: InputLedger,
    row: InputLedger['rows'][number],
  ) => { attemptId: string; epoch: number } | undefined;
  readonly observeTerminalInputDelivery: (
    tab: PersistedChatTab,
    inputId: string,
    now: number,
    phase?: 'picked-up' | 'unknown',
  ) => PersistedChatTab;
  readonly retainedTerminalAgentInput: (
    tab: PersistedChatTab,
    userMessageId: string,
  ) => ChatSendMessageRequest | undefined;
  readonly retainedTerminalInput: (
    tab: PersistedChatTab,
    userMessageId: string,
  ) => ChatSendMessageRequest | undefined;
  readonly settleTerminalAgentImports: (
    tab: PersistedChatTab,
    messages: readonly PersistedChatMessage[],
    now: number,
  ) => PersistedChatTab;
  readonly checkWatcherDeliveryIngress: (
    request: ChatLifecycleTarget & {
      watcherFired?: unknown;
      watcherDeliveryId?: string;
    },
  ) => Promise<Awaited<ReturnType<WatcherDeliveryIngressCheck>>>;
  readonly getChatQueueService: () => ChatQueueService;
  readonly chatSendAdmissionCheck: (
    target: ChatSendAdmissionTarget,
  ) => ChatSendAdmissionCheck | undefined;
  readonly assertWorktreeChatSendNotSplitLocked: (
    projectId: string,
    worktreeId: string,
  ) => NonNullable<ReturnType<ResolveWorktreeTargetIdsFn>>;
  readonly inputRequestMatchesNonApprovalSettings: (
    request: ChatSendMessageRequest,
    tab: PersistedChatTab,
  ) => boolean;
  readonly inputRequestMatchesSettings: (
    request: ChatSendMessageRequest,
    tab: PersistedChatTab,
    turn: TurnApproval,
    sessionApprovalMode: ApprovalMode | undefined,
    sessionApprovalRules: readonly ApprovalRule[] | undefined,
  ) => boolean;
  readonly inputSettingsKeyMatchesNonApproval: (
    tab: PersistedChatTab,
    settingsKey: string,
  ) => boolean;
  readonly isHostOnlyInputRequest: (
    request: Pick<
      ChatSendMessageRequest,
      | 'agentSenderProvenance'
      | 'nativeAutomationRunInputId'
      | 'watcherFired'
      | 'hiddenContext'
    >,
  ) => boolean;
  readonly isInputLedger: (value: unknown) => value is InputLedger;
  readonly emitHostQueueForcedCancellation: (
    target: ChatQueueTarget,
    turnUserMessageId?: string,
  ) => Promise<void>;
  readonly ChatInputDeliveryCoordinator: new (
    repository: InputDeliveryRepository,
    sessionFor: SessionLookup,
    authorize: (
      target: ChatScopeKey & { tab: PersistedChatTab },
    ) => Promise<void>,
    onPickup: InputPickupObserver,
    resolveCwd: (target: Target) => Promise<string | undefined>,
    checkWatcherIngress: (
      request: ChatSendMessageRequest,
    ) => ReturnType<WatcherDeliveryIngressCheck>,
  ) => ChatInputDeliveryCoordinatorMembers;
}

export const QUEUE_PORT_MEMBERS = [
  'detachInputDelivery',
  'inputSettingsKey',
  'validOrdinaryContinuation',
  'observeTerminalInputDelivery',
  'retainedTerminalAgentInput',
  'retainedTerminalInput',
  'settleTerminalAgentImports',
  'checkWatcherDeliveryIngress',
  'getChatQueueService',
  'chatSendAdmissionCheck',
  'assertWorktreeChatSendNotSplitLocked',
  'inputRequestMatchesNonApprovalSettings',
  'inputRequestMatchesSettings',
  'inputSettingsKeyMatchesNonApproval',
  'isHostOnlyInputRequest',
  'isInputLedger',
  'emitHostQueueForcedCancellation',
] as const satisfies readonly (keyof QueuePort)[];

export const QUEUE_PORT_CLASSES = [
  'ChatInputDeliveryCoordinator',
] as const satisfies readonly (keyof QueuePort)[];

export type QueuePortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<
    QueuePort,
    readonly [...typeof QUEUE_PORT_MEMBERS, ...typeof QUEUE_PORT_CLASSES]
  >
>;

export class QueuePortUnavailableError extends Error {
  readonly code = 'chat_host_queue_port_unavailable';

  constructor() {
    super('No queue port is installed for chat');
    this.name = 'QueuePortUnavailableError';
  }
}

export class QueuePortConflictError extends Error {
  readonly code = 'chat_host_queue_port_conflict';

  constructor() {
    super('A different queue port is already installed for chat');
    this.name = 'QueuePortConflictError';
  }
}

export function installQueuePort(port: QueuePort): () => void {
  return installIntoChatSlot(queuePortState, port, {
    conflict: () => new QueuePortConflictError(),
  });
}

function installedQueuePort(): QueuePort {
  const port = queuePortState.installed;
  if (port === undefined) throw new QueuePortUnavailableError();
  return port;
}

export function detachInputDelivery(
  tab: PersistedChatTab,
  target: { projectId: string; worktreeId: string; chatId: string },
  createId: () => string,
): PersistedChatTab['inputDelivery'] {
  return installedQueuePort().detachInputDelivery(tab, target, createId);
}

export function inputSettingsKey(tab: PersistedChatTab): string {
  return installedQueuePort().inputSettingsKey(tab);
}

export function validOrdinaryContinuation(
  ledger: InputLedger,
  row: InputLedger['rows'][number],
): { attemptId: string; epoch: number } | undefined {
  return installedQueuePort().validOrdinaryContinuation(ledger, row);
}

export function observeTerminalInputDelivery(
  tab: PersistedChatTab,
  inputId: string,
  now: number,
  phase?: 'picked-up' | 'unknown',
): PersistedChatTab {
  return installedQueuePort().observeTerminalInputDelivery(
    tab,
    inputId,
    now,
    phase,
  );
}

export function retainedTerminalAgentInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  return installedQueuePort().retainedTerminalAgentInput(tab, userMessageId);
}

export function retainedTerminalInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  return installedQueuePort().retainedTerminalInput(tab, userMessageId);
}

export function settleTerminalAgentImports(
  tab: PersistedChatTab,
  messages: readonly PersistedChatMessage[],
  now: number,
): PersistedChatTab {
  return installedQueuePort().settleTerminalAgentImports(tab, messages, now);
}

export function checkWatcherDeliveryIngress(
  request: ChatLifecycleTarget & {
    watcherFired?: unknown;
    watcherDeliveryId?: string;
  },
): Promise<Awaited<ReturnType<WatcherDeliveryIngressCheck>>> {
  return installedQueuePort().checkWatcherDeliveryIngress(request);
}

export function getChatQueueService(): ChatQueueService {
  return installedQueuePort().getChatQueueService();
}

export function chatSendAdmissionCheck(
  target: ChatSendAdmissionTarget,
): ChatSendAdmissionCheck | undefined {
  return installedQueuePort().chatSendAdmissionCheck(target);
}

export function assertWorktreeChatSendNotSplitLocked(
  projectId: string,
  worktreeId: string,
): NonNullable<ReturnType<ResolveWorktreeTargetIdsFn>> {
  return installedQueuePort().assertWorktreeChatSendNotSplitLocked(
    projectId,
    worktreeId,
  );
}

export function inputRequestMatchesNonApprovalSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
): boolean {
  return installedQueuePort().inputRequestMatchesNonApprovalSettings(
    request,
    tab,
  );
}

export function inputRequestMatchesSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
  turn: TurnApproval,
  sessionApprovalMode: ApprovalMode | undefined,
  sessionApprovalRules: readonly ApprovalRule[] | undefined,
): boolean {
  return installedQueuePort().inputRequestMatchesSettings(
    request,
    tab,
    turn,
    sessionApprovalMode,
    sessionApprovalRules,
  );
}

export function inputSettingsKeyMatchesNonApproval(
  tab: PersistedChatTab,
  settingsKey: string,
): boolean {
  return installedQueuePort().inputSettingsKeyMatchesNonApproval(
    tab,
    settingsKey,
  );
}

export function isHostOnlyInputRequest(
  request: Pick<
    ChatSendMessageRequest,
    | 'agentSenderProvenance'
    | 'nativeAutomationRunInputId'
    | 'watcherFired'
    | 'hiddenContext'
  >,
): boolean {
  return installedQueuePort().isHostOnlyInputRequest(request);
}

export function isInputLedger(value: unknown): value is InputLedger {
  return installedQueuePort().isInputLedger(value);
}

export function emitHostQueueForcedCancellation(
  target: ChatQueueTarget,
  turnUserMessageId?: string,
): Promise<void> {
  return installedQueuePort().emitHostQueueForcedCancellation(
    target,
    turnUserMessageId,
  );
}

export class ChatInputDeliveryCoordinator implements ChatInputDeliveryCoordinatorMembers {
  declare readonly action: (
    envelope: ChatCommandEnvelope,
    canCommit?: ChatPairingCheck,
    remoteInput?: boolean,
  ) => Promise<ChatCommandResult>;
  declare readonly capabilities: (
    target: Target,
  ) => Promise<ChatSteeringCapabilities | undefined>;
  declare readonly hasQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  declare readonly holdsLiveQueueCheck: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => boolean;
  declare readonly isRestoringSteer: (target: Target, rowId: string) => boolean;
  declare readonly observeWithResult: (
    target: Target,
    event: ChatInputDeliveryEvent,
    settlementFence?: PendingSubmitSettlementFence,
    historyFence?: HistoryResolutionFence,
  ) => Promise<InputDeliveryObservation>;
  declare readonly recover: (
    target: Target,
    observed?: InputLedger,
  ) => Promise<void>;
  declare readonly restoreWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
    canCommit?: ChatPairingCheck,
  ) => Promise<'applied' | 'rejected' | 'not_found' | void>;
  declare readonly retryHeldSteerRestores: (target: Target) => Promise<void>;
  declare readonly scheduleHistoryResolution: (target: Target) => void;
  declare readonly settlePendingWorkflowSteer: (
    target: Target,
    receipt: CommandReceipt,
  ) => Promise<'applied' | 'rejected' | 'not_found'>;
  declare readonly settleRevokedQueueIntent: (
    target: Target,
    rowId: string,
    commandId: string,
  ) => Promise<void>;
  declare readonly settleUncheckedContinuation: (
    target: Target,
    rowId: string,
    continuation: { attemptId: string; epoch: number },
  ) => Promise<void>;
  declare readonly releaseSteerRestoration: (
    target: Target,
    rowId: string,
  ) => void;
  declare readonly steerGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    allowSteering: boolean,
    canSteerNow?: () => boolean,
    onClaimed?: () => void,
  ) => Promise<GeneratedSteeringResult>;
  declare readonly steerQueued: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    receipt: SteerClaim,
    claimed: () => void,
    origin?: 'desktop' | 'portal',
    ordinaryFallback?: 'restore' | 'requeue',
    pairing?: SteerPairing,
  ) => Promise<boolean>;
  declare readonly steerQueuedGenerated: (
    request: ChatSendMessageRequest,
    queuedIds: () => string[],
    origin: 'desktop' | 'portal',
    canSteerNow: () => boolean,
    claimed: () => void,
  ) => Promise<GeneratedSteeringResult>;
  declare readonly stop: (
    target: Target,
    operation: () => Promise<void>,
    beforePublish?: () => void,
  ) => Promise<void>;

  constructor(
    repository: InputDeliveryRepository,
    sessionFor: SessionLookup,
    authorize: (
      target: ChatScopeKey & { tab: PersistedChatTab },
    ) => Promise<void>,
    onPickup: InputPickupObserver,
    resolveCwd: (target: Target) => Promise<string | undefined>,
    checkWatcherIngress: (
      request: ChatSendMessageRequest,
    ) => ReturnType<WatcherDeliveryIngressCheck>,
  ) {
    return new (installedQueuePort().ChatInputDeliveryCoordinator)(
      repository,
      sessionFor,
      authorize,
      onPickup,
      resolveCwd,
      checkWatcherIngress,
    );
  }

  static [Symbol.hasInstance](
    value: unknown,
  ): value is ChatInputDeliveryCoordinator {
    const port = queuePortState.installed;
    return (
      port !== undefined && value instanceof port.ChatInputDeliveryCoordinator
    );
  }
}
