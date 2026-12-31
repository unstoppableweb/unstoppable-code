import type {
  CodeGraphBuildState,
  CodeGraphReadFailure,
  CodeGraphSnapshotState,
} from '@canopy/protocol/code-graph-state';
import type { AgentArtifactCarryByTurn } from '@canopy/protocol/agent-artifacts';
import type {
  BotModeOrigins,
  StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type {
  ApprovalRequestDetails,
  ApprovalRuleTarget,
  SecretInputApprovalPrompt,
} from '@canopy/protocol/approvals';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type {
  CardStateV2,
  CoreChatTurnLaunchReceipt,
  CoreChatTerminalPlanDelivery,
  OperationOrigin,
  TranscriptContentField,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import type {
  CoreChatTurnComposerBilling,
  PersistedToolOutputReference,
} from '@canopy/protocol/canopy-core/core';
import type { DataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type { InstalledItemStatus } from '@canopy/protocol/installed-items';
import type { McpActivationRecord } from '@canopy/protocol/mcp-servers';
import type { MemorySearchFact } from '@canopy/protocol/memory';
import type { ModelRoutingAttributionV1 } from '@canopy/protocol/model-routing';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  AgentTranscriptInjectedPrompt,
  AgentTurnSource,
  UsageInitiationSource,
} from '@canopy/protocol/observability';
import type { OrgProjectMoveErrorCode } from '@canopy/protocol/org-projects';
import type { AutomationsPanelVariant } from '@canopy/protocol/panels';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import type { PluginProvider } from '@canopy/protocol/plugins/catalog';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type {
  AppAdvisorProjectAgentAccessMode,
  CodeGraphPreferenceMode,
  OllamaConnectionMode,
  ProjectOwnerContext,
  WorkspaceLayoutMode,
} from '@canopy/protocol/preferences';
import type {
  AutoResumeMetadata,
  ChatAgentSentInfo,
  ChatInputDeliveryLedger,
  ChatSteeringCapabilities,
  ClaudeConnectorAvailability,
  RemoteControlQuestionControl,
  SendWhileRunning,
  TrackedPlanImplementation,
  ChatTurnPhase,
  QueuedMessageWaitingReason,
  QueuedMessageQueueStall,
  QueuedMessageRetryBlockedReason,
  QueuedMessageSteerRefusal,
  SettingsHeldChange,
  TrackedPlanImplementationInput,
  ChatPlanReviewApproval,
  ChatInputDeliveryAction,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { SharedRunMetadata } from '@canopy/protocol/runs';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type {
  TurnFeedbackRating,
  TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type {
  TranscriptDescriptor,
  TranscriptPage,
  TranscriptViewRequest,
} from '../transcript-storage';
import type { PersistedChatTurnState } from '../turn';
import type {
  AgentUsage,
  AiCreditsNoBillingSourceState,
  AiCreditsRefusedInput,
  ChatAttachmentPromptContext,
  ChatTabUsage,
  ClaudeModsSkippedEntry,
  FileReference,
  LlmProviderUsageLimitBannerState,
  PersistedChatBlock,
  PersistedChatMessage,
  PersistedVisualReference,
} from '../types';
import type { TurnDiffData } from './activity-panel';
import type { AssistantMode } from './assistant-mode';
import type { BrowserJavaScriptDialogType } from './browser';
import type { AgentSendAcceptanceFacts } from './chat-send-actions';
import type { FileDiffContext } from './code-review';
import type { DeferredToolsReloadState } from './deferred-tools';
import type {
  TrackedPlanReviewStatus,
  TrackedPlanSource,
} from './execution-types';
import type { SplitPrBlocker } from './github';
import type { InvocableInventoryEntry } from './invocable-inventory';
import type { MemorySyncMode, MemorySyncScopeState } from './memory-sync';
import type { ModelHarness } from './model-harnesses';
import type { PipelinePackageCapabilityOverlay } from './pipeline';
import type { PrimaryChatRefusal, BotId } from '@canopy/protocol/chat-targets';
import type {
  CoworkWorkEntryChatSummary,
  CoworkWorkEntrySummary,
  WorktreeChatBadgeChatRef,
} from '@canopy/protocol/work-entries';
import type { ChatWatcherAvailability } from '@canopy/protocol/app-advisor-watchers/chat-watchers';

export type { ChatWatcherAvailability };
export type {
  AgentModelConfig,
  AgentProviderType,
  ChatInterfaceMode,
  ChatModel,
  PersistedChatMessage,
};
export type {
  CoworkWorkEntryChatSummary,
  CoworkWorkEntrySummary,
  SharedRunMetadata,
  WorktreeChatBadgeChatRef,
};

export type TargetUpdateRelation = 'upgrade' | 'current' | 'downgrade';

export interface TurnFeedbackEntry {
  rating: TurnFeedbackRating;
  syncState: 'pending' | 'synced' | 'failed';
  ratedAt: number;
  reason?: TurnFeedbackReason;
  hasComment?: boolean;
  feedbackId?: string;
}

export interface SlashCommandData {
  name: string;
  description: string;
  argumentHint?: string;
  displayName?: string;
  insertText?: string;
  section?: 'discovered' | 'available';
  inventoryEntry?: InvocableInventoryEntry;
}

export interface McpServerStatusData {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  serverInfo?: { name: string; version: string };
  error?: string;
  scope?: string;
  tools?: { name: string; description?: string }[];
}

export interface WorktreeDiscovery {
  slashCommands: SlashCommandData[];
  mcpServers: McpServerStatusData[];
  discoveredAt: string;
  providerType?: AgentProviderType;
  skippedMods?: ClaudeModsSkippedEntry[];
}

export type AdhocMultiRepoMode = 'temporary' | 'update-source-workspace';

export const TELEMETRY_SHARING_SCOPES = [
  'metadata',
  'plans',
  'summaries',
  'transcripts',
] as const;

export type TelemetryScopeKey = (typeof TELEMETRY_SHARING_SCOPES)[number];

export interface AiCreditsRoutingState {
  active: boolean;
  scope: 'session' | 'persistent';
  activatedAt: number;
  resetsAt?: number;
  modelId?: string;
}

export type AgentSenderProvenance = {
  version: 1;
  capturedAt: string;
  acceptedInputId: string;
  botModeOrigins?: BotModeOrigins;
} & (
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'project' }>;
      owner: ProjectOwnerContext;
    }
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'bot' }>;
      owner: { kind: 'none' };
    }
  | {
      sender: Extract<ChatAgentSentInfo['sender'], { kind: 'pipeline' }>;
      owner: ProjectOwnerContext;
      automationContinuation?: true;
      agentOrigin?: { projectId: string; worktreeId: string; chatId: string };
    }
);

export type ClaudeTerminalTurnState =
  | 'uninitialized'
  | 'starting'
  | 'idle'
  | 'running'
  | 'exited'
  | 'error'
  | 'cleaning_up';

export interface ClaudeTerminalRuntimeState {
  terminalId?: string;
  sessionKey?: string;
  sdkSessionId?: string;
  turnState: ClaudeTerminalTurnState;
  readyForInput?: boolean;
  firstOutputAt?: number;
  startedAt?: number;
  lastHookAt?: number;
  lastSyncAt?: number;
  lastError?: string;
}

export interface ClaudeForkToolResult {
  toolUseId: string;
  content: string;
}

export interface ChatSendAdmittedApproval {
  approvalMode: ApprovalMode;
  sessionApprovalRules: ApprovalRule[];
}

export interface ChatSendMessageRequest {
  legacyCodexEffort?: true;
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  resumesInterruptedTurn?: boolean;
  autoResume?: AutoResumeMetadata;
  modelSelectionMode?: 'auto';
  useLiveSessionSettings?: true;
  modelRouting?: ModelRoutingAttributionV1;
  clientUserMessageId?: string;
  asyncQuestionId?: string;
  agentSent?: AgentSentInfo;
  remoteInput?: true;
  queuedPlanImplementation?: true;
  remoteSenderLabel?: string;
  preserveActiveTab?: boolean;
  title?: string;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  admittedApproval?: ChatSendAdmittedApproval;
  modelConfig?: AgentModelConfig;
  thinkingLevel?: ThinkingLevel;
  model?: ChatModel;
  sdkSessionId?: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  startFreshSession?: true;
  claudeForkSession?: boolean;
  claudeForkResumeAt?: string;
  claudeForkStartsFresh?: boolean;
  claudeForkToolResults?: ClaudeForkToolResult[];
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: PipelinePackageCapabilityOverlay;
  deferredToolsAllowed?: boolean;
  deferredToolsReloadEnabledResources?: NonNullable<
    AgentTranscriptInjectedPrompt['deferredToolsReload']
  >['enabledResources'];
  interfaceMode?: ChatInterfaceMode;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  executionHarnessChoice?: true;
  codexFastModeEnabled?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
  selectedRepoId?: string;
  initiationSource?: UsageInitiationSource;
  turnSource?: AgentTurnSource;
  routedBotModeOrigins?: BotModeOrigins;
  managedDelegationDeliveryId?: string;
  delegationNoticeBatchId?: string;
  internalRow?: ChatInternalRow;
  automationName?: string;
  watcherFired?: ChatWatcherFiredInfo;
  watcherDeliveryId?: string;
  agentSenderProvenance?: AgentSenderProvenance;
  nativeAutomationRunInputId?: string;
  nativeAutomationScheduleId?: string;
  botModeOrigins?: StoredBotModeOrigins;
  botModeOriginsUnrecorded?: true;
  agentSendSetup?: { version: 1; startedChat?: true };
  turnOverride?: ChatSendTurnOverride;
  quickTurn?: true;
  automationDispatch?: ChatSendAutomationDispatch;
  consolidatedWatcherUserMessageIds?: string[];
  watcherPartSnapshots?: readonly {
    userMessageId: string;
    kind: string;
    text: string;
    hiddenContext?: ChatSendMessageRequest['hiddenContext'];
    clientUserMessageId?: string;
    watcherDeliveryId?: string;
    delegationNoticeBatchId?: string;
  }[];
  startsNewTrackedChat?: boolean;
  assistantMode?: AssistantMode;
  hiddenContext?:
    | {
        kind: 'app-advisor-ui-state';
        envelope: AppAdvisorUiStateEnvelope;
        text: string;
      }
    | {
        kind: 'canopy-watcher-event';
        text: string;
      }
    | {
        kind: 'agent-sender-context';
        text: string;
      }
    | {
        kind: 'plan-explore-comment-instructions';
        text: string;
      }
    | {
        kind: 'code-review-comment-instructions';
        text: string;
      }
    | {
        kind: 'file-comment-instructions';
        text: string;
      }
    | {
        kind: 'live-share-quote';
        text: string;
      };
  contextProjectId?: string;
  pendingSystemInstructions?: PendingSystemInstruction[];
  activePlan?: ChatActivePlanContext;
  appAdvisorContext?: {
    cwd?: {
      projectId: string;
      worktreeId: string;
      selectedRepoId?: string;
    };
  };
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
  billing?: CoreChatTurnComposerBilling;
}

export type ChatQueueOrigin = 'desktop' | 'portal';

export interface ChatInternalRow {
  kind: 'delegation-request';
  delegationId: string;
  displayLine: string;
}

export interface ChatCancelRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export const EXTERNAL_PROJECT_PROVIDERS = [
  'claude',
  'codex',
  't3code',
  'opencode',
] as const;

export type ExternalProjectProvider =
  (typeof EXTERNAL_PROJECT_PROVIDERS)[number];

export type FileTabViewMode = 'raw' | 'preview' | 'table' | 'diff';

export interface ShowFilesWorkspaceTarget {
  projectId: string;
  worktreeId: string;
}

export interface ShowFilesChatOrigin extends ShowFilesWorkspaceTarget {
  chatTabId: string;
}

export type ShowFilesPresentation = 'foreground' | 'background' | 'deferred';

export type ShowFilesPresentationReason =
  | 'automation_turn'
  | 'browser_handoff'
  | 'unknown_turn';

export interface AppliedOrgMemoryTurn {
  organizationExternalId?: string;
  searchId?: string;
  facts: MemorySearchFact[];
}

export interface ParkedProviderSession {
  sdkSessionId: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  claudeForkSessionOnNextSend?: true;
  userMessageCount?: number;
}

export interface PersistedChatTab {
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  mcpActivation?: McpActivationRecord;
  executionContext?: string;
  id: string;
  lastAcceptedUserMessageId?: string;
  unacceptedTurnEnds?: Record<string, 'cancelled' | 'failed'>;
  turnEnds?: Record<
    string,
    { outcome: 'completed' | 'failed' | 'cancelled'; endedAt: number }
  >;
  rootTurnInputIds?: Record<string, string[]>;
  remoteTurnLatch?: string;
  remoteTurnPendingBind?: { turnId: string; inputId: string };
  reducedRootTerminalTurnIds?: string[];
  interruptedTurns?: Record<string, { resumedBy?: string; abandoned?: true }>;
  inputDelivery?: ChatInputDeliveryLedger<ChatSendMessageRequest>;
  terminalPlanDeliveries?: CoreChatTerminalPlanDelivery[];
  title: string;
  modelSelectionMode?: 'auto';
  autoRoutedModels?: Record<string, ChatModel>;
  customTitle?: string;
  automaticTitleState?: 'pending' | 'closed';
  description?: string;
  messages: PersistedChatMessage[];
  transcript?: TranscriptDescriptor;
  transcriptLoaded?: boolean;
  capturedHarness?: AgentExecutionHarness;
  transcriptWindow?: Omit<TranscriptPage, 'messages'>;
  memoryByMessageId?: Record<string, AppliedOrgMemoryTurn>;
  agentArtifactCarryByTurn?: AgentArtifactCarryByTurn;
  createdAt: string;
  kind?: 'chat' | 'file';
  filePath?: string;
  fileViewMode?: FileTabViewMode;
  fileDiffContext?: FileDiffContext;
  pinned?: boolean;
  role?: 'primary';
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  codexFastModeEnabled?: boolean;
  retainedCodexSpeed?: CodexSpeed;
  model?: ChatModel;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
  thinkingLevelExplicit?: boolean;
  defaultStampModel?: ChatModel;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  executionHarnessExplicitlyChosen?: boolean;
  unread?: boolean;
  unreadMarkedManually?: boolean;
  markerRevision?: number;
  pendingPlanExit?: Record<string, unknown>;
  pendingPlanExitRequestId?: string;
  planReviewAdmissionId?: string;
  trackedPlanImplementation?: TrackedPlanImplementation | null;
  trackedPlanId?: string;
  trackedPlanSource?: TrackedPlanSource;
  trackedPlanReviewStatus?: TrackedPlanReviewStatus;
  pendingSystemInstructions?: PendingSystemInstruction[];
  hasOutstandingProposal?: boolean;
  latestRevisionNumber?: number;
  proposalMode?: 'optional' | 'required';
  sdkSessionId?: string;
  guessedSdkSessionId?: string;
  globalInstructionsSnapshot?: string;
  codexReconstructionSeedId?: string;
  providerSessions?: Partial<Record<AgentProviderType, ParkedProviderSession>>;
  providerSwitchSeedPending?: boolean;
  claudeForkSessionOnNextSend?: boolean;
  autoArchive?: boolean;
  autoArchiveTurnId?: string;
  newChatStartedWatcherPending?: boolean;
  newChatStartedWatcherFiredAt?: string;
  adhocMigrationSource?: {
    moveId?: string;
    projectId: string;
    worktreeId: string;
    tabId: string;
  };
  forkedFrom?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    continuedFromProvider?: AgentProviderType;
    atMessageId?: string;
    resumePointRequired?: boolean;
    modelContext?: 'fresh' | 'visible-transcript';
  };
  sharedRun?: SharedRunMetadata;
  pendingRevertAttachmentPath?: string;
  pendingClaudeTerminalWatcherMessages?: Array<{
    text: string;
    submittedText?: string;
    deliveryId?: string;
    watcherFired: ChatWatcherFiredInfo;
  }>;
  scheduledSendDraft?: { runAt: string };
  readOnly?: boolean;
  importedFrom?: ExternalProjectProvider;
  staleSessionDetected?: StaleSessionInfo;
  llmProviderUsageLimitBanner?: LlmProviderUsageLimitBannerState;
  aiCreditsNoBillingSource?: AiCreditsNoBillingSourceState;
  aiCreditsRefusedInputs?: AiCreditsRefusedInput[];
  dismissedLlmProviderUsageLimitBannerKey?: string;
  claudeUsageLimitBanner?: LlmProviderUsageLimitBannerState;
  dismissedClaudeUsageLimitBannerKey?: string;
  aiCreditsRouting?: AiCreditsRoutingState;
  aiCreditsRouted?: boolean;
  subscriptionBillingOverride?: boolean;
  pluginSelections?: ChatTabPluginSelections;
  portablePluginSelections?: {
    refs: ShareablePluginRef[];
    mcpServers: Array<{ name: string; catalogId?: string }>;
    unresolved: string[];
  };
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  inheritedPluginDefaultsVersion?: number;
  deferredToolsAllowed?: boolean;
  discovery?: WorktreeDiscovery;
  usage?: ChatTabUsage;
  agentUsage?: Record<string, AgentUsage>;
  turnDiffs?: Record<string, TurnDiffData>;
  turnFeedback?: Record<string, TurnFeedbackEntry>;
  attentionDismissedAt?: number;
  selectedRepoId?: string;
  interfaceMode?: ChatInterfaceMode;
  claudeTerminal?: ClaudeTerminalRuntimeState;
  hookTerminalPrompt?: {
    messageId: string;
    sessionKey: string;
    handedOver: boolean;
  };
}

export interface ChatTabsFile {
  version: 1;
  revision?: number;
  tabs: PersistedChatTab[];
  activeTabId: string;
  lastActiveEditableChatId?: string;
  lastActiveChatProvider?: AgentProviderType;
  pendingQuestions?: PersistedPendingQuestion[];
  pendingApprovals?: PersistedPendingApproval[];
}

export interface PersistedPendingQuestion {
  delivery?: 'async';
  dismissedAt?: number;
  requestId: string;
  chatId: string;
  questions: McpQuestion[];
  answers?: McpQuestionAnswer[];
  answeredAt?: number;
  toolUseId?: string;
  questionOwner?: string;
  remoteAnswerTurnId?: string;
}

export interface ArchivedTurnFence {
  version: 1;
  archiveEpoch: string;
  archivedAtMs: number;
  closedTurnId?: string;
  providerSessionId?: string;
}

export interface ArchivedChatEntry {
  tab: PersistedChatTab;
  archivedAt: string;
  turnFence?: ArchivedTurnFence;
  turnCount: number;
  unread?: boolean;
}

export interface ArchivedChatsFile {
  version: 1;
  revision?: number;
  archived: ArchivedChatEntry[];
}

export interface ArchivedChatSummary {
  chatId: string;
  title: string;
  customTitle?: string;
  description?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  turnCount: number;
  archivedAt: string;
  createdAt: string;
  restorable: boolean;
  unread: boolean;
  archived?: boolean;
}

export interface PersistedChatError {
  code:
    | 'provider_error'
    | 'transport_error'
    | 'empty_completion'
    | 'cancelled'
    | 'interrupted'
    | 'unknown';
  message: string;
  retryable: boolean;
  occurredAt: string;
}

export type ChatRuntimeStatus =
  | 'idle'
  | 'queued'
  | 'starting'
  | 'streaming'
  | 'awaiting_input'
  | 'completing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface EmptyCompletionRecovery {
  turnUserMessageId: string;
  detectedAt: number;
  automaticRetryAllowed: false;
}

export interface PersistedHostQueuedMessage {
  id: string;
  request: ChatSendMessageRequest;
  origin: ChatQueueOrigin;
  enqueuedAtMs: number;
  authenticationAttemptId?: string;
  dispatching?: true;
  admitting?: true;
  remoteCommandId?: string;
  requiredAccountProxyConnectionId?: string;
  revision?: number;
}

export interface ChatRuntimeState {
  steeringCapabilities?: ChatSteeringCapabilities;
  status: ChatRuntimeStatus;
  turn?: PersistedChatTurnState;
  activeTurn?: {
    userMessageId: string;
    startedAt: number;
    sessionId?: string;
  };
  queuedMessageIds: string[];
  queuedMessages?: PersistedHostQueuedMessage[];
  error?: PersistedChatError;
  emptyCompletionRecovery?: EmptyCompletionRecovery;
  deferredToolsReload?: DeferredToolsReloadState;
  lastActivityAt?: number;
  transientRetry?: ChatTransientRetryRuntime;
}

export interface ChatTransientRetryRuntime {
  provider: AgentProviderType;
  active: boolean;
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  exhausted: boolean;
}

export type ChatTabMetadataPatch = {
  [
    K in Exclude<
      keyof PersistedChatTab,
      'id' | 'messages' | 'createdAt' | 'kind' | 'filePath' | 'role'
    >
  ]?: PersistedChatTab[K] | null;
} & { filePath?: string };

export type ChatCoreMutation =
  | {
      type: 'tab.created';
      tab: PersistedChatTab;
      transcriptSourceChatId?: string;
      replaceTranscript?: true;
    }
  | {
      type: 'tab.metadata_patched';
      tabId: string;
      patch: ChatTabMetadataPatch;
    }
  | { type: 'tab.removed'; tabId: string }
  | { type: 'tab.order_changed'; tabIds: string[] }
  | {
      type: 'tab.active_changed';
      activeTabId: string;
      lastActiveEditableChatId?: string;
      lastActiveChatProvider?: AgentProviderType;
    }
  | {
      type: 'message.upserted';
      chatId: string;
      message: PersistedChatMessage;
      afterMessageId?: string;
    }
  | { type: 'message.removed'; chatId: string; messageId: string }
  | {
      type: 'messages.replaced';
      chatId: string;
      messages: PersistedChatMessage[];
      removedMessageIds: string[];
    }
  | {
      type: 'pending_question.upserted';
      question: PersistedPendingQuestion;
    }
  | { type: 'pending_question.removed'; requestId: string; chatId: string }
  | {
      type: 'runtime.patched';
      chatId: string;
      runtime: ChatRuntimeState;
    }
  | {
      type: 'archive.upserted';
      entry: ArchivedChatEntry;
      transcriptSourceChatId?: string;
      replaceTranscript?: true;
    }
  | { type: 'archive.removed'; archiveEntryId: string; chatId: string }
  | {
      type: 'archive.read_state_changed';
      archiveEntryId: string;
      chatId: string;
      unread: boolean;
    };

export type ChatCommandOutcome =
  | 'applied'
  | 'already_applied'
  | 'conflict'
  | 'not_found'
  | 'rejected';

export interface PersistedCommandReceipt {
  commandId: string;
  revision: number;
  outcome: ChatCommandOutcome;
  entityId?: string;
  messageId?: string;
  reason?: string;
  archivedAt?: string;
  workflowClosedChatIds?: string[];
  portalSend?: RemoteControlChatSendIdentity;
  agentSendAcceptance?: AgentSendAcceptanceFacts;
  agentSend?: {
    readonly hiddenContext: {
      readonly kind: 'agent-sender-context';
      readonly text: string;
    };
    readonly provenance: Readonly<Record<string, unknown>>;
  };
  launchReceipt?: CoreChatTurnLaunchReceipt;
  agentSteeringActor?: ChatAgentSentInfo['sender'];
  workflowSteerPending?: true;
  workflowSteerAttempt?: {
    attemptId: string;
    epoch: number;
    queuedMessageId: string;
  };
  workflowSteerRestore?: {
    attemptId: string;
    epoch: number;
    queuedMessageId: string;
    queueRevision: number;
    precedingQueueIds?: string[];
  };
  workflowSteerRefusal?: 'agent_origin_unavailable';
  workflowSteerRefused?: true;
  retryAttempt?: number;
  createRequestFingerprint?: string;
  queueRequestFingerprint?: string;
  lifecycleRequestFingerprint?: string;
  sendRequestFingerprint?: string;
}

export interface RemoteControlChatSendIdentity {
  chatId: string;
  userMessageId: string;
  fingerprint: string;
}

export interface ChatJournalRecord {
  v: 1;
  revision: number;
  mutationId: string;
  occurredAt: string;
  source:
    | 'renderer-command'
    | 'provider'
    | 'terminal'
    | 'automation'
    | 'portal'
    | 'hook'
    | 'import'
    | 'migration';
  mutations: ChatCoreMutation[];
  commandResult?: PersistedCommandReceipt;
}

export interface ChatSendTurnOverride {
  version: 1;
  model?: ChatModel;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  resetRuntime?: true;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  pluginSelections?: ChatTabPluginSelections;
}

export interface ChatSendAutomationDispatch {
  version: 1;
  automationName: string;
  scheduleId?: string;
  executionContext?: string;
  presentation: 'foreground' | 'background';
  packageOverlay?: PipelinePackageCapabilityOverlay;
  sharedConnectionWrites?: Record<string, string[]>;
  artifactRepublishAutomationId?: string;
  initiated?: ChatSendInitiation;
}

export interface ChatSendInitiation {
  origin: OperationOrigin;
  presentation: 'focus' | 'open' | 'none';
}

export type ChatStateChange =
  | {
      type: 'delegation.card_state_updated';
      chatId: string;
      delegationId: string;
      runGeneration: number;
      cardRevision: number;
      streamRevision: number;
      cardState: CardStateV2;
    }
  | {
      type: 'transcript.updated';
      chatId: string;
      transcript: TranscriptDescriptor;
      reset: boolean;
    }
  | { type: 'tab.upserted'; tab: PersistedChatTab }
  | { type: 'tab.removed'; tabId: string }
  | {
      type: 'tab.metadata_patched';
      tabId: string;
      patch: ChatTabMetadataPatch;
    }
  | { type: 'tab.order_changed'; tabIds: string[] }
  | {
      type: 'tab.active_changed';
      activeTabId: string;
      lastActiveEditableChatId?: string;
      lastActiveChatProvider?: AgentProviderType;
    }
  | {
      type: 'message.upserted';
      chatId: string;
      message: PersistedChatMessage;
      afterMessageId?: string;
    }
  | { type: 'message.removed'; chatId: string; messageId: string }
  | {
      type: 'messages.replaced';
      chatId: string;
      messages: PersistedChatMessage[];
      removedMessageIds: string[];
    }
  | {
      type: 'pending_question.upserted';
      question: PersistedPendingQuestion;
    }
  | { type: 'pending_question.removed'; requestId: string; chatId: string }
  | {
      type: 'runtime.patched';
      chatId: string;
      runtime: ChatRuntimeState;
    }
  | { type: 'archive.upserted'; archive: ArchivedChatSummary }
  | { type: 'archive.removed'; archiveEntryId: string; chatId: string }
  | {
      type: 'archive.read_state_changed';
      archiveEntryId: string;
      chatId: string;
      unread: boolean;
    }
  | { type: 'messages.omitted'; chatId: string }
  | {
      type: 'chat.initiated';
      chatId: string;
      userMessageId: string;
      origin: OperationOrigin;
      presentation: 'focus' | 'open' | 'none';
      acceptedAt: string;
    };

export interface ChatGetStateRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatTranscriptPageRequest
  extends ChatGetStateRequest, TranscriptViewRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  cursor?: string;
  before?: number;
  transcriptRevision?: number;
}

export interface ChatTranscriptSearchRequest extends ChatGetStateRequest {
  chatId: string;
  target?: TranscriptTarget;
  query: string;
  requestId: string;
}

export interface ChatTranscriptSearchMatch {
  renderMessageId?: string;
  messageId: string;
  turnId: string;
  count: number;
}

export interface ChatTranscriptSearchResult {
  matches: ChatTranscriptSearchMatch[];
  totalCount: number;
}

export interface ChatToolOutputRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  toolUseId: string;
  requestId: string;
  reference: PersistedToolOutputReference;
  offset: number;
  limit: number;
}

export interface ChatTranscriptContentRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  blockOrdinal: number;
  field: TranscriptContentField;
  fieldSource?: 'stored' | 'logical';
  requestId: string;
  offset: number;
  limit: number;
}

export interface ChatTranscriptBlocksRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  target?: TranscriptTarget;
  messageId: string;
  firstBlockOrdinal?: number;
  cursor?: string;
  limit: number;
}

export interface ChatTranscriptBlocksPage {
  messageId: string;
  firstBlockOrdinal: number;
  blocks: PersistedChatBlock[];
  blockCount: number;
  nextBlockOrdinal?: number;
  cursor?: string;
  transcriptRevision: number;
  runTruncated?: true;
}

export interface ChatToolOutputResponse {
  text: string;
  nextOffset?: number;
  byteLength: number;
}

export interface ChatVisualReadResponse {
  bytes: Uint8Array;
  offset: number;
  length: number;
  byteLength: number;
  sha256: string;
}

export interface ChatStateLoadError {
  name: 'ChatStateLoadError';
  code: 'recovery_error' | 'unavailable' | 'invalid_request';
  message: string;
  retryable: boolean;
}

export type ArchivedContainerKind = 'worktree' | 'work-entry';

export type ArchivedContainerViewerTab =
  | 'changes'
  | 'chats'
  | 'pipelines'
  | 'attachments'
  | 'plans';

export interface StaleSessionInfo {
  droppedMessageText: string;
  droppedFileReferences?: FileReference[];
  droppedInputMode?: 'typed' | 'voice';
}

export interface ApprovalRequestEvent {
  secretInput?: SecretInputApprovalPrompt;
  surface?: 'chat' | 'non-chat';
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: AgentProviderType | 'cursor';
  title: string;
  description?: string;
  details: ApprovalRequestDetails;
  suggestedTarget?: ApprovalRuleTarget;
  offersBotAlwaysAllow?: true;
  toolUseId?: string;
  subagentId?: string;
  timerPauseOwnerId?: string;
  policyRevision?: number;
}

export interface PersistedPendingApproval {
  requestId: string;
  chatId: string;
  event: ApprovalRequestEvent;
}

export interface McpQuestion extends RemoteControlQuestionControl {
  id?: string;
  header?: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  optionDescriptions?: string[];
  allowOther?: boolean;
  secret?: boolean;
  keepTextOnPick?: boolean;
  secretRequest?: McpSecretRequest;
}

export interface McpSecretRequestItem {
  name: string;
  label?: string;
  description?: string;
  kind?: 'password' | 'token' | 'multiline';
  required?: boolean;
  hint?: { prefix?: string; minLength?: number };
  held?: boolean;
}

export interface McpSecretRequest {
  reason: string;
  agentName: string;
  accessMode: 'ask' | 'full' | 'cloud';
  storage: 'encrypted' | 'session';
  secrets: readonly McpSecretRequestItem[];
}

export interface McpQuestionAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
  answeredBy?: 'person' | 'agent';
}

export interface PendingSystemInstruction {
  id: string;
  text: string;
}

export interface ChatActivePlanContext {
  planId: string;
  viewedRevisionNumber?: number;
}

export type CodeGraphUiState =
  | 'missing'
  | 'ready'
  | 'partial'
  | 'stale'
  | 'error';

export type OllamaServerStatus =
  | 'stopped'
  | 'starting'
  | 'running-managed'
  | 'running-external'
  | 'error';

export type OllamaInstallationSource =
  | 'persisted'
  | 'environment'
  | 'auto-detected'
  | 'browse'
  | 'installed'
  | 'not-found';

export type OllamaInstallProgressPhase =
  | 'starting'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'detecting'
  | 'success'
  | 'failure';

export type NavigationPage =
  | 'mcp-account-connections'
  | 'main'
  | 'home'
  | 'chat'
  | 'cloud-chat'
  | 'pipelines'
  | 'plugins'
  | 'audit'
  | 'workflows'
  | 'workflows-schedule'
  | 'workflows-library'
  | 'automations'
  | 'watchers'
  | 'statistics'
  | 'usage'
  | 'environments'
  | 'workers'
  | 'shared-artifacts'
  | 'bots'
  | 'decisions'
  | 'feed'
  | 'hosted-page'
  | 'header-states'
  | 'worktree-states'
  | 'activity-states'
  | 'message-bubble-states'
  | 'change-review'
  | 'notice-states';

export type WorkspaceSettingsTab =
  | 'general'
  | 'details'
  | 'repositories'
  | 'scripts'
  | 'hooks'
  | 'plan-detection'
  | 'claude-md'
  | 'instructions'
  | 'plugins'
  | 'environment'
  | 'code-graph'
  | 'danger';

export const PLUGINS_MANAGEMENT_SECTIONS = [
  'installed',
  'skills',
  'mcp',
  'collections',
  'marketplaces',
] as const;

export type PluginsManagementSectionId =
  (typeof PLUGINS_MANAGEMENT_SECTIONS)[number];

export const APP_ADVISOR_REPO_RULES_MODAL_SOURCES = [
  'settings',
  'checklist',
  'project-settings',
  'import-results',
  'app-advisor',
  'add-project',
  'first-run-import',
] as const;

export type AppAdvisorRepoRulesModalSource =
  (typeof APP_ADVISOR_REPO_RULES_MODAL_SOURCES)[number];

export interface AppAdvisorMemorySyncSettingsState {
  available: boolean;
  signedIn: boolean;
  enabled: boolean;
  userScope: MemorySyncMode | null;
  cloudConsolidation: 'allowed' | 'disallowed' | null;
  scopeState: MemorySyncScopeState | null;
  needsReview: boolean;
  conflicts: number;
  waitingToSend: number;
  keptOnDevice: number;
  restoreBeforeMergeAvailable: boolean;
  saving: boolean;
  failure: string | null;
  review: {
    phase: 'loading' | 'ready' | 'applying' | 'failed';
    kind: 'upload' | 'merge' | 'keep' | null;
    reloadedAfterChange: boolean;
    failure: string | null;
    documentsAfter: number;
    notesSent: number;
    notesKeptOnDevice: number;
    memoriesSkipped: number;
  } | null;
  confirming: 'delete' | 'restore' | null;
}

export interface AppAdvisorUiStateSnapshot {
  scriptActions?: {
    projectId: string;
    worktreeId: string;
    pendingCount: number;
    approvedCount: number;
    dismissedCount: number;
    scanStatus: string;
  };
  scriptActionsReview?: { projectId: string; worktreeId: string };
  activePage: NavigationPage;
  cloudChat?: {
    open: { chatId: string; projectId: string; title: string };
  };
  availablePages?: readonly NavigationPage[];
  archivedContainers: {
    count: number;
    viewerOpen: boolean;
    overviewOpen?: boolean;
    workspaceId?: string;
    emptyTrashConfirmationOpen?: boolean;
    viewerKind?: ArchivedContainerKind;
    viewerTab?: ArchivedContainerViewerTab;
    viewerLocked?: boolean;
    selectedChatId?: string;
    selectedPlanId?: string;
  };
  chatHarnessPickers?: {
    pickerId: string;
    model: string;
    harness: string;
    availableHarnesses: string[];
  }[];
  navigationHistory?: {
    canGoBack: boolean;
    canGoForward: boolean;
  };
  workspaceContext?: {
    kind: 'personal' | 'organization';
    organizationId?: string;
    organizationCount: number;
  };
  orgProjects?: {
    organizationId: string;
    rows: Array<{
      projectId: string;
      name: string;
      state:
        | 'ready-to-set-up'
        | 'choose-folder'
        | 'needs-github-access'
        | 'offline'
        | 'access-changed'
        | 'not-local';
      unfinished?: boolean;
      setupState?: 'claiming' | 'materializing' | 'failed' | 'cancelled';
      setupPercent?: number;
    }>;
  };
  mcpAccountConnections?: {
    available: boolean;
    loading: boolean;
    setupOpen: boolean;
    detailsOpen: boolean;
    detailsRowId?: string;
    promoteDialogOpen?: boolean;
    pendingCount: number;
    rows: Array<{ id: string; serverKey?: string; status?: string }>;
  };
  mcpServerEditor?: {
    mode: 'create' | 'edit';
    serverId?: string;
    cloudOnly: boolean;
    scopeAvailable: boolean;
    scope: 'device' | 'cloud';
    initialScope: 'device' | 'cloud';
    moveToDeviceDialogOpen: boolean;
    moveToCloudDialogOpen?: boolean;
    moveDropsStoredHeaders?: boolean;
    moveWithoutStoredHeaders?: boolean;
    deleteConfirmOpen: boolean;
    saving: boolean;
    errorVisible: boolean;
  };
  settings?: {
    open: boolean;
    hostedSettings?: {
      scope: 'account' | 'organizations' | 'organization';
      page?: string;
      subtab?: string;
    };
    section?: string;
    targetUpdate?: {
      versionPickerOpen: boolean;
      downgradeConfirmationOpen: boolean;
      versionSearch?: string;
      versionCount?: number;
      hasMoreVersions?: boolean;
      loading?: boolean;
      pending?: boolean;
      errorVisible?: boolean;
      selectedVersionTag?: string;
      selectedVersionRelation?: TargetUpdateRelation;
    };
    cursor?: {
      loaded: boolean;
      supported: boolean;
      enabled: boolean;
      installed: boolean;
      busy: boolean;
      phase?: string;
      signedIn?: boolean;
      account?: string;
      errorVisible: boolean;
    };
    cursorApprovalCheck?: {
      available: boolean;
      configured: boolean;
      running: boolean;
      awaitingApproval: boolean;
      outcome?: string;
      errorVisible: boolean;
    };
    ollama?: {
      loaded: boolean;
      mode?: OllamaConnectionMode;
      status?: OllamaServerStatus;
      installationReady: boolean;
      automaticInstallSupported: boolean;
      installationSource?: OllamaInstallationSource;
      installationVersion?: string;
      installing: boolean;
      installPhase?: OllamaInstallProgressPhase;
      errorVisible: boolean;
    };
    codeGraph?: {
      loaded: boolean;
      mode: CodeGraphPreferenceMode;
      selectedWorkspaceIds: string[];
      generationTimeoutMinutes: number;
      timeoutDraftMinutes?: number;
      saving: boolean;
      saveErrorVisible: boolean;
      timeoutErrorVisible: boolean;
    };
    appAdvisorProjectAgentAccess?: {
      loaded: boolean;
      mode: AppAdvisorProjectAgentAccessMode;
      selectedOwners: ProjectOwnerContext[];
      saving: boolean;
      saveErrorVisible: boolean;
    };
    localMemory?: {
      loaded: boolean;
      enabled: boolean;
      learnFromChats?: boolean;
      learningAvailable?: boolean;
    };
    memorySync?: AppAdvisorMemorySyncSettingsState;
    managedDelegation?: {
      loaded: boolean;
      mode: ManagedDelegationMode;
      maxDepth: number;
      lifetimeLimit?: number;
      revocationIncomplete: boolean;
    };
    profileRole?: {
      loaded: boolean;
      role: string | null;
    };
    personalCatalog?: {
      loaded: boolean;
      enabled: boolean;
      signedIn: boolean;
      pending: boolean;
      notice: 'collision' | 'removed' | 'full' | 'failed' | null;
      error: boolean;
    };
    globalFocusShortcut?: {
      loaded: boolean;
      enabled: boolean;
      shortcut: string | null;
      registered: boolean;
      recording: boolean;
    };
    launchAtLogin?: {
      loaded: boolean;
      supported: boolean;
      unsupportedReason: 'platform' | 'development-build' | null;
      enabled: boolean;
      pendingApproval: boolean;
      busy: boolean;
      error: 'refused' | 'failed' | null;
    };
  };
  workspaceSettings?: {
    open: boolean;
    workspaceId?: string;
    workspaceType?: WorkspaceType;
    activeTab?: WorkspaceSettingsTab;
  };
  releaseHighlights?: {
    dialog: {
      open: boolean;
      source: 'automatic' | 'manual';
      version: string;
    };
  };
  overlays: {
    commandPaletteOpen: boolean;
    fileSearchPaletteOpen: boolean;
    prPickerOpen: boolean;
    canopyPortalOpen: boolean;
    appAdvisorOpen: boolean;
    appAdvisorLayout?: AppAdvisorWindowLayout;
  };
  mobileAppCtaBanner?: {
    open: boolean;
    popoverOpen: boolean;
  };
  home?: {
    executionHarness?: ModelHarness;
    variant?: 'page' | 'embedded';
    workspaceSelected: boolean;
    workspaceId?: string;
    workspaceName?: string;
    workspaceType?: WorkspaceType;
    mode?: 'chat' | 'pipeline';
    targetKind?:
      | 'new-worktree'
      | 'worktree'
      | 'branch'
      | 'pr'
      | 'issue'
      | 'cowork';
    branchName?: string;
    worktreeId?: string;
    prNumber?: number;
    issueIdentifier?: string;
    issueProviderId?: string;
    attachmentCount?: number;
    fileReferenceCount?: number;
    scheduledDraft: boolean;
    pluginSelectionsActive: boolean;
    discoveryLoading: boolean;
    fileIndexLoading: boolean;
    sendErrorVisible: boolean;
    inlineSlashMenuOpen: boolean;
    startupResumeOfferVisible: boolean;
    startupResumeOfferKind?: 'worktree' | 'cowork';
    interruptedSessionsBannerVisible: boolean;
    interruptedSessionCount?: number;
    interruptedSessionReadyCount?: number;
    interruptedSessionWaitingCount?: number;
    continueAttention?: {
      questionCount: number;
      toolApprovalCount: number;
      planReviewCount: number;
      unreadCount: number;
      lastViewedVisible: boolean;
    };
    plusMenuOpen: boolean;
    scheduleModalOpen: boolean;
    issuePickerOpen?: boolean;
    linearPickerOpen: boolean;
    scheduleDisabledByAttachments: boolean;
    scheduleDisabledByCursor?: boolean;
    onboardingSuggestions?: string[];
    mcpSignIn?: {
      setupOpen: boolean;
      servers: Array<{
        name: string;
        status: 'not_signed_in' | 'needs_reconnecting';
        pending: boolean;
      }>;
    };
  };
  dirtyFileTabIds?: string[];
  activeCoworkProjectId?: string;
  selectedWorktree?: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    projectName?: string;
    workspaceDisplayName?: string;
    workspaceType?: WorkspaceType;
    workspaceTemporary?: boolean;
    workspaceRepoCount?: number;
    worktreeName?: string;
  };
  fileTreeSearch?: {
    projectId: string;
    worktreeId: string;
    open: boolean;
    filtering: boolean;
  };
  importSessionModal?: {
    open: boolean;
    workspaceId?: string;
  };
  importProjectsModal?: {
    open: boolean;
    phase?: string;
  };
  repoRulesModal?: {
    open: boolean;
    source?: AppAdvisorRepoRulesModalSource;
  };
  baseBranchChangeConfirmationModal?: {
    open: boolean;
    projectId?: string;
    worktreeId?: string;
    repoId?: string;
    baseBranch?: string;
    prNumber?: number;
  };
  splitWorkspaceModal?: {
    open: boolean;
    workspaceId?: string;
    worktreeId?: string;
    repoCount: number;
    splitCount: number;
    archiveCount: number;
    deleteCount: number;
    rootRowVisible: boolean;
    rootSelection?: 'archive' | 'delete';
    destinationsLoaded: boolean;
    errorVisible: boolean;
  };
  exportSessionConfirmationModal?: {
    open: boolean;
  };
  shareSessionStatusModal?: {
    open: boolean;
    phase?: 'sharing' | 'success' | 'error';
  };
  memoryUsedDialog?: {
    open: boolean;
    factCount: number;
  };
  memorySyncView?: {
    surface: 'settings' | 'project-panel';
    view: 'conflicts' | 'history';
    conflicts: number;
  };
  privacyOptIn?: {
    open: boolean;
    feature: DataSharingOptInFeature;
    organizationId: string;
    state:
      | 'loading'
      | 'needs-opt-in'
      | 'saving'
      | 'saved'
      | 'error'
      | 'shared'
      | 'managed'
      | 'unavailable';
    queued: number;
  };
  orgSharingNotice?: {
    open: boolean;
    organizationId: string;
    requiredScopes: TelemetryScopeKey[];
    queued: number;
  };
  codeGraphPanel?: {
    snapshotState?: CodeGraphSnapshotState;
    buildState?: CodeGraphBuildState;
    readFailure?: CodeGraphReadFailure;
    scope: 'worktree' | 'workspace-shadow';
    workspaceId: string;
    worktreeId?: string;
    phase: 'loading' | 'loaded' | 'error';
    state?: CodeGraphUiState;
    enabled?: boolean;
    building: boolean;
    repositoryCount?: number;
    loadErrorVisible: boolean;
    buildErrorVisible: boolean;
  };
  adhocJoinModal?: {
    open: boolean;
    sourceWorkspaceId?: string;
    sourceWorktreeId?: string;
    pickerMode?: 'new-worktrees' | 'existing-worktrees';
    mode?: AdhocMultiRepoMode;
    workspaceOptionCount?: number;
    selectedWorkspaceCount?: number;
    existingWorkspaceGroupCount?: number;
    existingCandidateCount?: number;
    selectedExisting?: {
      workspaceId: string;
      worktreeId: string;
      workspaceName?: string;
      worktreeName?: string;
    };
    loading?: boolean;
    submitting?: boolean;
    errorVisible?: boolean;
    sharedSetupVisible?: boolean;
  };
  worktreeArchiveDialog?: {
    open: boolean;
    workspaceId: string;
    worktreeId: string;
    branchName?: string;
    archiveInProgress: boolean;
    blocked: boolean;
  };
  worktreeBatchRemovalDialog?: {
    open: boolean;
    mode: 'archive' | 'delete';
    count: number;
    phase: 'confirm' | 'running' | 'results';
  };
  workEntryBatchRemovalDialog?: {
    open: boolean;
    mode: 'archive' | 'delete';
    count: number;
    phase: 'confirm' | 'running' | 'results';
  };
  pullRequest?: {
    gitActionInProgress: boolean;
    gitActionCancellationRequested: boolean;
    splitPrEligible: boolean;
    splitPrInProgress: boolean;
    splitPrCompleted: boolean;
    splitWorkflowActive: boolean;
    splitPrFailureModalOpen: boolean;
    splitPrInterruptedModalOpen: boolean;
    splitPrBlockers: SplitPrBlocker[];
  };
  activeChat?: {
    executionHarness?: ModelHarness;
    chatId?: string;
    address?: { projectId: string; taskId: string; chatId: string };
    title?: string;
    status?: string;
    backgroundProcesses?: {
      total: number;
      running: number;
      detailModalOpen: boolean;
      selectedTaskId?: string;
    };
    approvalMode?: ApprovalMode;
    providerType?: AgentProviderType;
    toolApprovalDock?: {
      visible: boolean;
      pendingCount: number;
      selectedIndex: number;
      provider?: AgentProviderType;
      requestKind?: string;
      subagent: boolean;
    };
    model?: ChatModel;
    interfaceMode?: ChatInterfaceMode;
    interfaceSurface?: 'canopy' | 'terminal';
    claudeTerminalTurnState?: ClaudeTerminalTurnState;
    interfaceToggleDisabled?:
      | 'none'
      | 'hidden'
      | 'canopy-native-busy'
      | 'terminal-running';
    modelConfig?: AgentModelConfig;
    stagedSelectionCount?: number;
    usageLimitBannerVisible?: boolean;
    usageResumeScheduled?: boolean;
    transientRetry?: {
      provider: AgentProviderType;
      attempt: number;
      maxAttempts: number;
      nextRetryAt: number | null;
      exhausted: boolean;
    };
    stateRecovery?: {
      phase?: 'refreshing' | 'refresh_error';
      noticeKind?: 'conflict' | 'failure';
      retryAvailable: boolean;
      dismissAvailable: boolean;
    };
    scheduledMessageCount?: number;
    scheduleModalOpen?: boolean;
    scheduledMessageInlineEditOpen?: boolean;
    scheduledMessageEditId?: string;
    automationEditModalOpen?: boolean;
    automationEditId?: string;
    archivedChats?: {
      count: number;
      modalOpen?: boolean;
      viewerOpen?: boolean;
      viewerChatId?: string;
      viewerTitle?: string;
    };
    sharePlanModal?: {
      open: boolean;
      planId?: string;
      planTitle?: string;
      scope?: 'private' | 'team' | 'organization';
      busy?: boolean;
      teamId?: string;
      organizationId?: string;
    };
    importPlanModal?: {
      open: boolean;
      projectId?: string;
      worktreeId?: string;
      selectedGroup?: 'suggestions' | 'files';
      importing?: boolean;
      originChatId?: string;
      detectedEntryCount?: number;
      activeDetectedEntryCount?: number;
      dismissedEntryCount?: number;
    };
  };
  activePipeline?: {
    pipelineId?: string;
    name?: string;
    editorOpen?: boolean;
    dirty?: boolean;
    readonly?: boolean;
    activeView?: 'designer' | 'flow' | 'details';
  };
  curatedPipelinePreview?: {
    open: boolean;
    key?: string;
    loading?: boolean;
    errorVisible?: boolean;
  };
  pipelineChatPanel?: {
    visible: boolean;
    widthPercent?: number;
  };
  pipelineRunDetails?: Array<{
    host: 'panel' | 'compatibility';
    executionId: string;
    pipelineId?: string;
    status?: string;
    selectedJobId?: string;
    ownerKey?: string;
    panelId?: string;
    auxiliaryWindow?: boolean;
    focused: boolean;
  }>;
  activePipelineRun?: {
    executionId?: string;
    pipelineId?: string;
    status?: string;
    selectedJobId?: string;
    inputRequired?: boolean;
    resumable?: boolean;
    transientRetry?: {
      attempt: number;
      maxAttempts: number;
      nextRetryAt: number | null;
      exhausted: boolean;
    };
    resumableStatusReasons?: Array<{
      id: string;
      kind: string;
      code: string;
      jobId: string;
      stepId: string;
    }>;
  };
  activeFile?: {
    path?: string;
    repoId?: string;
    mode?: string;
    dirty?: boolean;
    fileTreeVisible?: boolean;
    previewSearch?: {
      open: boolean;
      queryPresent: boolean;
      currentIndex: number;
      totalCount: number;
    };
    commentsDrawer?: {
      visible: boolean;
      collapsed: boolean;
      heightPercent: number;
      totalCount: number;
      activeCount: number;
      stagedCount: number;
    };
  };
  changedFilesFilter?: {
    hiddenLabelIds: string[];
  };
  terminal?: {
    drawerOpen?: boolean;
    activeSessionId?: string;
    runningCount?: number;
  };
  activePlan?: ChatActivePlanContext;
  panels?: {
    layoutMode: WorkspaceLayoutMode;
    layoutModeStatus: 'unloaded' | 'loading' | 'ready' | 'error';
    groups: Array<{
      groupId: string;
      tabs: Array<{
        panelId: string;
        kind: string;
        title?: string;
        planId?: string;
        chatId?: string;
        paneId?: string;
      }>;
      activePanelId?: string;
      collapsed?: true;
    }>;
    activeGroupId?: string;
    maximizedGroupId?: string;
  };
  ledgerPanels?: Array<{
    projectId: string;
    worktreeId: string;
    listStatus: 'idle' | 'loading' | 'ready' | 'problem';
    entryCount: number;
    hasMore: boolean;
    searching: boolean;
    filtered: boolean;
    selectedEntryId?: string;
    detailStatus?: 'idle' | 'loading' | 'ready' | 'problem';
    draft?: 'shown' | 'set_aside';
  }>;
  costPanels?: Array<{
    kind: 'cost' | 'session-breakdown';
    projectId: string;
    worktreeId: string;
    chatId?: string;
    status: 'idle' | 'loading' | 'ready' | 'problem';
    building?: boolean;
    chatCount?: number;
    pipelineRunCount?: number;
    archived?: boolean;
  }>;
  subagentsLifetimeLimit?: {
    projectId: string;
    worktreeId: string;
    notice: 'none' | 'full' | 'full_at_cap' | 'unavailable';
    atLimit: boolean | null;
    limit: number | null;
    canExtend: boolean;
  };
  browser?: {
    drawerOpen?: boolean;
    activeDrawerTab?: 'terminal' | 'browser';
    browserCount?: number;
    activeBrowserId?: string;
    url?: string;
    title?: string;
    loading?: boolean;
    recentConsoleErrorCount?: number;
    recentFailedRequestCount?: number;
    inspectorTab?: 'console' | 'network' | 'recording' | 'snapshots' | 'files';
    activeTransferCount?: number;
    pendingDialogs?: Array<{
      browserId: string;
      id: string;
      type: BrowserJavaScriptDialogType;
      message: string;
      url: string;
      frameId?: string;
      defaultPrompt?: string;
    }>;
  };
  canopyPortal?: {
    modal?: {
      open: boolean;
      busy?: string;
      errorVisible?: boolean;
      pairingQrVisible?: boolean;
    };
  };
  plugins?: {
    oauthPanel?: { open: boolean; loading: boolean; errorVisible: boolean };
    connection?: {
      pending: boolean;
      browserOpen: boolean;
      connected: boolean;
      authRequired: boolean;
      errorVisible: boolean;
    };
    mcpManagement?: {
      healthStatus: 'connected' | 'auth_required' | 'unreachable' | 'unknown';
      testPending: boolean;
      actionPending: boolean;
      deleteConfirmOpen: boolean;
      promoteDialogOpen: boolean;
      copyDialogOpen?: boolean;
      credentialDialogOpen: boolean;
      deviceServer: boolean;
    };
    page?: {
      view: 'discovery' | 'management';
      managementSection?: PluginsManagementSectionId;
      customizeTab?:
        | 'all'
        | 'workflow'
        | 'sources'
        | 'plugin'
        | 'app'
        | 'skill'
        | 'collection'
        | 'agent'
        | 'blueprint';
      installedStatusFilter?: InstalledItemStatus | 'update-available';
      installedExpanded?: boolean;
      searchActive: boolean;
      resultCount: number;
      selectedEntryId?: string;
      detailHistoryDepth?: number;
      detailBackTarget?: 'entry' | 'pipeline';
      createCollectionOpen?: true;
      skillEditorOpen?: true;
      agentDialog?: 'create' | 'edit' | 'delete';
      agentDialogAgentId?: string;
    };
    managementView?: {
      section: PluginsManagementSectionId;
      installedCount: number;
      removeMarketplaceModal?: {
        marketplaceId: string;
        marketplaceName: string;
        validProviders: PluginProvider[];
      } | null;
    };
    entryDetail?: {
      open: boolean;
      entryId?: string;
      kind?: 'plugin' | 'app' | 'skill';
      state?: 'installed' | 'available' | 'needs-auth';
      refType?:
        | 'curated-plugin'
        | 'marketplace-plugin'
        | 'curated-mcp'
        | 'local-mcp'
        | 'skill'
        | 'shared-skill'
        | 'local-collection'
        | 'shared-collection'
        | 'pipeline'
        | 'local-agent';
      mcpEditorOpen?: boolean;
      editingSharedSkill?: boolean;
      editingCollection?: boolean;
    };
    selectedRow?: {
      kind?: 'collection' | 'bundle' | 'skill' | 'mcp' | 'marketplace';
      id?: string;
      name?: string;
    };
    marketplaceSources?: {
      sourceCount: number;
      invalidCount: number;
      loading: boolean;
      refreshing: boolean;
      listError: boolean;
      selectedSourceId?: string;
      filters: {
        searchActive: boolean;
        categoryActive: boolean;
        authorActive: boolean;
      };
      busySourceIds: string[];
      bulkInstall: {
        running: boolean;
        cancelling: boolean;
        done: number;
        total: number;
      };
    };
    marketplaceModal?: {
      open: boolean;
      marketplaceId?: string;
      marketplaceName?: string;
      pluginCount?: number;
      filteredPluginCount?: number;
      missingPluginCount?: number;
      installingCount?: number;
      errorCount?: number;
      filters?: {
        query?: string;
        category?: string;
        author?: string;
      };
      selectedPlugin?: {
        marketplacePluginName?: string;
        pluginName?: string;
        needsInstall?: boolean;
        installing?: boolean;
      } | null;
      bulkInstall?: {
        installing?: boolean;
        cancelling?: boolean;
        progress?: {
          done: number;
          total: number;
        };
        summary?: string;
      };
    };
    mcpBrowseModal?: {
      open: boolean;
      view?: 'catalog' | 'detail';
      resultCount?: number;
      selectedEntry?: {
        key: string;
        name: string;
        installed: boolean;
      };
    };
    sharedSkills?: {
      filters?: {
        query?: string;
        createdBy?: 'me' | 'anyone';
      };
      shareModalOpen?: boolean;
      detailModal?: {
        mode?: 'view' | 'edit';
        id?: string;
        name?: string;
      } | null;
    };
    sharedCollections?: {
      filters?: {
        query?: string;
        createdBy?: 'me' | 'anyone';
      };
      shareModalOpen?: boolean;
      importing?: boolean;
      detailModal?: {
        mode?: 'view' | 'edit';
        id?: string;
        name?: string;
      } | null;
    };
    skillDetail?: {
      open: boolean;
      sourceId?: string;
      skillName?: string;
      loading?: boolean;
      errorVisible?: boolean;
      fileCount?: number;
      filesTruncated?: boolean;
      treeOpen?: boolean;
      openTabs?: string[];
      activeFile?: string;
    };
  };
  appAdvisor?: {
    activeWorkEntryId?: string | null;
    activeChatId?: string | null;
    navCollapsed?: boolean;
    groupEditorId?: string | null;
    settingsModalOpen?: boolean;
    watchersModal?: {
      open: boolean;
      chatId?: string;
      watcherCount?: number;
      confirmingDelete?: boolean;
    };
    usageLimitResumeModal?: {
      open: boolean;
      origin?:
        | 'authentication'
        | 'account-change'
        | 'usage-review'
        | 'app-restart'
        | 'home';
      provider?: AgentProviderType;
      loading?: boolean;
      submitting?: boolean;
      groupCount?: number;
      chatCount?: number;
      pipelineCount?: number;
      selectedCount?: number;
      readinessPending?: boolean;
      readyCount?: number;
      waitingCount?: number;
    };
    resumeQueueModal?: {
      open: boolean;
      paused?: boolean;
      pending?: boolean;
      processed?: number;
      total?: number;
      active?: boolean;
      errorVisible?: boolean;
    };
    cloneProgressModal?: {
      open: boolean;
      running?: number;
      failed?: number;
      percent?: number;
    };
    authLoginModal?: {
      open: boolean;
      provider?: AuthTerminalProvider;
      snapshotsAvailable?: boolean;
      snapshotsPanelOpen?: boolean;
    };
    branchFromModal?: {
      open: boolean;
      confirmationId?: string;
      projectId?: string;
      worktreeId?: string;
      menuOpen?: boolean;
    };
    baseBranchAlignmentModal?: {
      open: boolean;
      confirmationId?: string;
      projectId?: string;
      worktreeId?: string;
      driftCount?: number;
      repositoryNames?: string[];
    };
    mergeQueuePopover?: {
      open: boolean;
      phase?: 'queued' | 'testing' | 'merging' | 'blocked';
      position?: number;
      etaMinutes?: number;
      queueLength?: number;
      repoCount?: number;
    };
    prMergeModal?: {
      open: boolean;
      mode?: 'unresolved-warning' | 'multi-repo';
      submitting?: boolean;
      prUrl?: string;
      unresolvedReviewThreadCount?: number;
      unknownReviewThreadState?: boolean;
      repoCount?: number;
      mergeableRepoCount?: number;
      blockedRepoCount?: number;
      unresolvedRepoCount?: number;
      repos?: Array<{
        repoId?: string;
        repoName?: string;
        prNumber?: number;
        prUrl?: string;
        mergeable?: boolean;
        blockedReason?: 'not_mergeable' | 'has_conflicts' | 'base_changed';
        unresolvedReviewThreadCount?: number;
        unknownReviewThreadState?: boolean;
      }>;
    };
  };
  addWorkspace?: {
    mode:
      | 'personal'
      | 'organization'
      | 'organization-existing'
      | 'organization-create';
    contextChanged?: boolean;
    organizationId?: string;
    name?: string;
    projectKind?: 'code' | 'cowork';
    folderKind?: 'none' | 'checking' | 'folder' | 'git-repository' | 'refused';
    folderConflict?:
      | {
          status: 'ready' | 'unfinished';
          organizationId: string;
          projectId: string;
        }
      | { status: 'resolving' | 'denied' | 'unknown' };
  };
  orgProjectSetup?: {
    open: boolean;
    projectId?: string;
    name?: string;
    state?: string;
    canStart: boolean;
  };
  moveToOrganization?: {
    open: boolean;
    workspaceId?: string;
    busy: boolean;
    errorCode?: OrgProjectMoveErrorCode;
  };
  codeReview?: {
    open: boolean;
    projectId?: string;
    worktreeId?: string;
    armed?: boolean;
    chatVisible?: boolean;
    chatActive?: boolean;
    commentThreadCount?: number;
  };
  workspaceReadiness?: {
    surface: 'settings' | 'home';
    workspaceId?: string;
    worktreeId?: string;
    status: 'loading' | 'ready' | 'error';
    issueCount: number;
    failedWorkspaceCount?: number;
    launching: boolean;
    errorVisible: boolean;
  };
  workflows?: {
    tab?: 'runs' | 'schedule' | 'library';
    query?: string;
    filters?: Record<string, string | string[]>;
    activeRunCount?: number;
    libraryCount?: number;
  };
  automations?: {
    activeTab?: 'scheduled' | 'watchers';
    activityCount?: number;
    enabledActivityCount?: number;
    previouslyTriggeredCount?: number;
    watcherCount?: number;
    selectedActivityId?: string;
    selectedWatcherId?: string;
    formOpen?: boolean;
    detailsModalOpen?: boolean;
    detailsModalActivityId?: string;
    sharedPipelineReviewModalOpen?: boolean;
    sharedPipelineReviewActivityId?: string;
    shareModalOpen?: boolean;
    shareModalActivityId?: string;
    panels?: Array<{
      panelId?: string;
      variant?: AutomationsPanelVariant;
      projectId?: string;
      worktreeId?: string;
      detailsModalOpen?: boolean;
      detailsModalActivityId?: string;
      sharedPipelineReviewModalOpen?: boolean;
      sharedPipelineReviewActivityId?: string;
      watcherModalOpen?: boolean;
      watcherModalWatcherId?: string;
      formOpen?: boolean;
      formMode?: 'create' | 'edit';
      formActivityId?: string;
    }>;
  };
  agents?: {
    publicShareModal?: {
      open: true;
      localAgentId: string;
      sharedAgentId?: string;
      state: 'unavailable' | 'unpublished' | 'published' | 'stale';
      busy: boolean;
      copied: boolean;
      canUpdate?: boolean;
    };
  };
  sidebar?: {
    hidden: boolean;
    previewing?: boolean;
    previewVisible?: boolean;
    width: number;
    codeSectionCollapsed: boolean;
    chatsSectionCollapsed: boolean;
    customizeModal?: {
      open: boolean;
      itemCount?: number;
    };
  };
}

export interface AppAdvisorUiStateEnvelope {
  version: 1;
  revision: number;
  capturedAt: string;
  digest: string;
  snapshot: AppAdvisorUiStateSnapshot;
}

export type AppAdvisorWindowLayout = 'floating' | 'full' | 'docked';

export type AuthTerminalProvider =
  | 'claude'
  | 'codex'
  | 'github'
  | 'opencode'
  | 'antigravity';

export interface HostQueuedMessageView {
  id: string;
  supersedesUserMessageId?: string;
  promptSource?: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  origin: ChatQueueOrigin;
  enqueuedAtMs: number;
  revision?: number;
  turnPhase?: ChatTurnPhase;
  editLocked?: boolean;
  forceLocked?: true;
  canSteer?: boolean;
  steerBlockedByCapabilityChange?: boolean;
  waitingReason?: QueuedMessageWaitingReason;
  heldRemoteSenderLabel?: string;
  steerRefusal?: QueuedMessageSteerRefusal;
  queueStall?: QueuedMessageQueueStall;
  retryBlockedReason?: QueuedMessageRetryBlockedReason;
  heldUntilRetry?: true;
  retryable?: boolean;
  blockedByBackgroundWork?: true;
  restartHeldChanges?: readonly SettingsHeldChange[];
  watcherFired?: ChatWatcherFiredInfo;
  agentSent?: AgentSentInfo;
}

export interface ChatQueueTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatQueueUpdatedEvent extends ChatQueueTarget {
  queue: HostQueuedMessageView[];
  waitingDelegationIds?: string[];
  restartHeldByBackgroundWork?: true;
}

export interface ChatQueueEntryRequest extends ChatQueueTarget {
  entryId: string;
}

export interface ChatQueueEditRequest extends ChatQueueEntryRequest {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  remoteInput?: true;
  remoteSenderLabel?: string;
  billing?: CoreChatTurnComposerBilling;
}

export interface ChatTabSettingsPatch {
  customTitle?: string | null;
  unread?: boolean;
  description?: string;
  autoArchive?: boolean | null;
  pinned?: boolean;
  fileViewMode?: FileTabViewMode | null;
  fileDiffContext?: FileDiffContext;
  filePath?: string;
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  modelSelectionMode?: 'auto' | null;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
  thinkingLevelExplicit?: boolean;
  sdkSessionId?: string | null;
  globalInstructionsSnapshot?: string;
  modelConfig?: AgentModelConfig;
  thinkingLevel?: ThinkingLevel;
  codexFastModeEnabled?: boolean | null;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode | null;
  selectedRepoId?: string | null;
  attentionDismissedAt?: number | null;
  aiCreditsRouting?: AiCreditsRoutingState | null;
  subscriptionBillingOverride?: boolean;
  sharedRun?: SharedRunMetadata | null;
  scheduledSendDraft?: { runAt: string } | null;
  pendingRevertAttachmentPath?: string | null;
  newChatStartedWatcherPending?: boolean | null;
  newChatStartedWatcherFiredAt?: string | null;
  pendingPlanExit?: Record<string, unknown> | null;
  pendingPlanExitRequestId?: string | null;
  trackedPlanImplementation?: TrackedPlanImplementationInput | null;
  trackedPlanId?: string | null;
  trackedPlanSource?: TrackedPlanSource | null;
  trackedPlanReviewStatus?: TrackedPlanReviewStatus | null;
  hasOutstandingProposal?: boolean;
  latestRevisionNumber?: number | null;
  pendingSystemInstructions?: PendingSystemInstruction[] | null;
  agentArtifactCarryByTurn?: AgentArtifactCarryByTurn | null;
}

export type RemoteControlChatSendReceiptProbe =
  | { outcome: 'missing' | 'conflict' }
  | { outcome: 'matched'; receipt: PersistedCommandReceipt };

export interface ChatCreateTabCommand {
  type: 'chat.create_tab';
  tabId: string;
  activate?: boolean;
  seedTab?: PersistedChatTab;
  starter?: boolean;
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  defaultStampModel?: ChatModel;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode;
  selectedRepoId?: string;
  approvalMode?: ApprovalMode;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
}

export interface ChatCreateFileTabCommand {
  type: 'chat.create_file_tab';
  tabId: string;
  filePath: string;
  activate?: boolean;
  title?: string;
  viewMode?: FileTabViewMode;
  pinned?: boolean;
}

export interface ChatSendMessageCommand {
  trackedPlanImplementation?: TrackedPlanImplementationInput;
  planReviewApproval?: ChatPlanReviewApproval;
  type: 'chat.send_message';
  chatId: string;
  userMessageId: string;
  text: string;
  model?: ChatModel;
  providerType?: ChatSendMessageRequest['providerType'];
  modelSelectionMode?: 'auto';
  selectedRepoId?: string;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  agentSent?: ChatSendMessageRequest['agentSent'];
  remoteInput?: ChatSendMessageRequest['remoteInput'];
  remoteSenderLabel?: ChatSendMessageRequest['remoteSenderLabel'];
  agentSenderProvenance?: ChatSendMessageRequest['agentSenderProvenance'];
  hiddenContext?: ChatSendMessageRequest['hiddenContext'];
  agentSendSetup?: ChatSendMessageRequest['agentSendSetup'];
  turnOverride?: ChatSendTurnOverride;
  quickTurn?: true;
  automationDispatch?: ChatSendAutomationDispatch;
  systemInitiation?: {
    origin: OperationOrigin & { kind: 'system' };
    initiationSource: 'automation';
  };
}

export interface ChatCommitTerminalInitialPromptCommand {
  type: 'chat.commit_terminal_initial_prompt';
  chatId: string;
  userMessageId: string;
  turnTimerMessageId: string;
  text: string;
  inputMode?: 'typed' | 'voice';
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  pendingSystemInstructionIds?: string[];
  watcherFired?: ChatWatcherFiredInfo;
}

export type ChatCommand =
  | ChatCreateTabCommand
  | ChatCreateFileTabCommand
  | { type: 'chat.activate_tab'; tabId: string }
  | { type: 'chat.reorder_tabs'; tabIds: string[] }
  | {
      type: 'chat.close_tab';
      tabId: string;
      mode: 'archive' | 'discard_empty' | 'discard';
      replacementTabId?: string;
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      type: 'chat.close_tabs';
      targets: Array<{
        tabId: string;
        mode: 'archive' | 'discard_empty' | 'discard';
      }>;
      replacementTabId?: string;
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      type: 'chat.patch_tab_settings';
      tabId: string;
      patch: ChatTabSettingsPatch;
      startsUntrackedPlan?: true;
      expectedPendingPlanExitRequestId?: string;
      expectedTrackedPlanRevision?: { planId: string; revisionNumber: number };
      expectedPluginSelections?: ChatTabPluginSelections;
      basedOnChatPlugins?: Pick<
        PersistedChatTab,
        | 'pluginSelections'
        | 'disabledGlobalPluginSelections'
        | 'deferredToolsAllowed'
      >;
    }
  | {
      type: 'chat.set_model';
      executionHarness?: ModelHarness;
      tabId: string;
      model: ChatModel;
      providerType: AgentProviderType;
      settings?: {
        thinkingLevel: ThinkingLevel;
        modelConfig: AgentModelConfig;
        codexFastModeEnabled: boolean;
        interfaceMode: ChatInterfaceMode | null;
      };
      preserveModelSelectionMode?: true;
      autoRoutedMessageId?: string;
      notice?: ChatModelChangeNotice;
    }
  | {
      type: 'chat.set_approval_mode';
      tabId: string;
      approvalMode: ApprovalMode;
    }
  | {
      type: 'chat.mark_read';
      chatId: string;
      attentionVersion?: number;
      transcriptRevision?: number;
    }
  | { type: 'chat.mark_unread'; chatId: string; manual?: true }
  | {
      type: 'chat.dismiss_attention';
      chatId: string;
      attentionVersion?: number;
      transcriptRevision?: number;
    }
  | ChatSendMessageCommand
  | ChatCommitTerminalInitialPromptCommand
  | {
      type: 'chat.reject_plan_implementation_delivery';
      chatId: string;
      userMessageId: string;
    }
  | {
      type: 'chat.edit_queued_message';
      chatId: string;
      queuedMessageId: string;
      text: string;
      inputMode?: 'typed' | 'voice';
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.move_queued_message';
      chatId: string;
      queuedMessageId: string;
      beforeQueuedMessageId: string | null;
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.cancel_queued_message';
      chatId: string;
      queuedMessageId: string;
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.force_queued_message';
      chatId: string;
      queuedMessageId: string;
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.steer_queued_message';
      chatId: string;
      queuedMessageId: string;
      agentSteeringActor?: ChatAgentSentInfo['sender'];
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.set_queued_message_edit_lock';
      chatId: string;
      queuedMessageId: string;
      locked: boolean;
      acquisitionId?: string;
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.input_delivery_action';
      chatId: string;
      rowId: string;
      rowRevision: number;
      action: ChatInputDeliveryAction;
      text?: string;
      editToken?: string;
    }
  | {
      type: 'chat.answer_question';
      chatId: string;
      questionId: string;
      answers: McpQuestionAnswer[];
    }
  | { type: 'chat.dismiss_question'; chatId: string; questionId: string }
  | {
      type: 'chat.archive_tab';
      tabId: string;
      unread?: boolean;
      keepSession?: boolean;
    }
  | {
      type: 'chat.restore_archive';
      archiveEntryId: string;
      targetTabId?: string;
    }
  | {
      type: 'chat.mark_archive_read';
      archiveEntryId: string;
      unread: boolean;
    }
  | { type: 'chat.mark_all_archives_read' }
  | {
      type: 'chat.fork_tab';
      sourceTabId: string;
      targetTabId: string;
      atMessageId?: string;
      sourceSdkSessionId?: string;
      answersOpenCalls?: true;
      syncWarning?: string;
      cloneMode?: 'continuation';
      destinationTab?: PersistedChatTab;
      activate?: boolean;
    }
  | {
      type: 'chat.reset_to_point';
      chatId: string;
      userMessageId: string;
      blockId?: string;
    }
  | {
      type: 'chat.import_session';
      targetChatId: string;
      source:
        | { kind: 'session_export'; exportId: string }
        | {
            kind: 'transcript';
            providerType: AgentProviderType;
            content: string;
          };
    }
  | {
      type: 'chat.set_scheduled_send_draft';
      chatId: string;
      draft: { runAt: string } | null;
      clearPendingRevertAttachment?: boolean;
    };

export interface ChatCommandEnvelope<T extends ChatCommand = ChatCommand> {
  schemaVersion: 1;
  commandId: string;
  projectId: string;
  worktreeId: string;
  origin?: ChatQueueOrigin;
  expectedRevision?: number;
  expectedTabRevision?: number;
  command: T;
}

export interface ChatCommandResult {
  commandId: string;
  revision: number;
  outcome: ChatCommandOutcome;
  reason?: string;
  refusal?: PrimaryChatRefusal;
  entityId?: string;
  messageId?: string;
  archivedAt?: string;
  turnDispatch?: 'failed';
}

export interface ChatStateSnapshot {
  schemaVersion: 1;
  projectId: string;
  worktreeId: string;
  revision: number;
  tabsFile: ChatTabsFile;
  archives: ArchivedChatSummary[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
  queue: ChatQueueUpdatedEvent[];
  recoveryError?: string;
}

export interface ChatStateChangedEvent {
  schemaVersion: 1;
  eventId: string;
  occurredAt: string;
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  changes: ChatStateChange[];
}

export interface ChatTranscriptContentResponse extends ChatToolOutputResponse {
  runTruncated?: true;
}

export interface ChatVisualReadRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  messageId: string;
  toolUseId: string;
  reference: PersistedVisualReference;
  offset: number;
  limit: number;
}

export type ChatCommandRequest = ChatCommandEnvelope<ChatCommand>;

export type PreparedChatCreateTabResult =
  | {
      outcome: 'ready';
      command: Extract<ChatCommand, { type: 'chat.create_tab' }>;
      onCommitted?: () => void;
    }
  | {
      outcome: 'rejected';
      reason: string;
    };

export interface ChatCommandExecutionOptions {
  editBilling?: CoreChatTurnComposerBilling;
  legacyCodexEffort?: true;
  canCommitCreate?: () => boolean;
  verifyCanCommitCreate?: () => Promise<string | null | undefined>;
  canCommitSend?: () => boolean;
  beforeCommit?: () => void;
  queueLiveRowsOnly?: true;
  canCommitSettings?: () => boolean;
  expectedProviderType?: AgentProviderType;
  requireProviderSwitchConfirmation?: true;
  prepareCreateTab?: (
    scope: { projectId: string; worktreeId: string },
    command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
  ) => Promise<PreparedChatCreateTabResult>;
  portalSend?: RemoteControlChatSendIdentity;
  onAgentSendAccepted?: (acceptance: AgentSendAcceptanceFacts) => void;
  preserveActiveTab?: true;
  remoteController?: true;
  oneWindowController?: true;
  remoteInput?: true;
  remoteSenderLabel?: string;
  remoteHoldOwner?: string;
  releaseHold?: true;
}

export interface ChatStateCommandPort {
  getRemoteControlSendReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
    identity: RemoteControlChatSendIdentity;
  }): Promise<RemoteControlChatSendReceiptProbe>;
  getCommandReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
  }): Promise<PersistedCommandReceipt | null>;
  searchTranscript(
    request: ChatTranscriptSearchRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptSearchResult>;
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  getTranscriptPage(
    request: ChatTranscriptPageRequest,
  ): Promise<TranscriptPage>;
  readToolOutput(
    request: ChatToolOutputRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse>;
  readTranscriptContent?(
    request: ChatTranscriptContentRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptContentResponse>;
  getTranscriptBlocks?(
    request: ChatTranscriptBlocksRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptBlocksPage>;
  readVisual(
    request: ChatVisualReadRequest,
    signal?: AbortSignal,
  ): Promise<ChatVisualReadResponse>;
  readMessageAttachmentPaths?(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    messageId: string;
  }): Promise<
    | { readonly kind: 'read'; readonly attachmentPaths?: readonly string[] }
    | { readonly kind: 'unavailable' }
  >;
  command(
    request: ChatCommandRequest,
    options?: ChatCommandExecutionOptions,
  ): Promise<ChatCommandResult>;
  subscribe(listener: (event: ChatStateChangedEvent) => void): () => void;
}

export interface PlanExitRequestEvent {
  turnUserMessageId?: string;
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  toolInput: Record<string, unknown>;
  source?: AgentProviderType;
  reviewMode?: 'manual' | 'proposal';
  planId?: string;
  revisionNumber?: number;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

export interface ChatModelChangeNotice {
  id: string;
  timestamp: number;
  text: string;
}

export type TaskCreator = { kind: 'bot'; botId: BotId };

export interface CoworkWorkEntryData {
  id: string;
  createdBy?: TaskCreator;
  hasUserChanges?: boolean;
  pinned?: boolean;
  title?: string;
  createdAt: string;
  lastTouchedAt?: string;
  status?: 'active' | 'done';
  summary?: CoworkWorkEntrySummary;
}

export type ChatWatcherHeldOutcome = {
  outcome: 'held';
  reason: ChatWatcherAvailability;
};
