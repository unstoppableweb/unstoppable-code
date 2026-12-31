import type { OnBackgroundTurnNeedsPerson } from '@/lib/app-actions/request-presentation';
import type { FileDiffContext } from '@canopy/desktop-shared/types/code-review';
import type { Descendant } from 'slate';
import type {
  AdhocMultiRepoCombineResponse,
  AgentModelConfig,
  AgentProviderType,
  ApprovalMode,
  ApprovalPromptDecision,
  ApprovalAutoResolvedEvent,
  ApprovalRequestEvent,
  ApprovalRuleAddedEvent,
  ArchivedChatSummary,
  AttachmentMeta,
  ChatAttachmentPromptContext,
  ChatBillingFramework,
  ChatEvent,
  ChatQueueUpdatedEvent,
  ChatInterfaceMode,
  ChatModel,
  ChatModelChangeNotice,
  ModelHarness,
  ChatSessionImportedEvent,
  ChatTabPluginSelections,
  CodexSpeed,
  PluginSelectionTombstones,
  ClaudeTerminalScheduledPromptEvent,
  FileReference,
  FileTabViewMode,
  HandoffSummaryModelUnavailable,
  HookChatTabStartedEvent,
  HookChatQueueRemovedEvent,
  McpAskUserEvent,
  McpQuestionAnswer,
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
  ChatRuntimeState,
  ChatStateChangedEvent,
  ModelDefaultsByProvider,
  ModelRegistrySnapshot,
  PlanExitRequestEvent,
  SharedRunMetadata,
  ThinkingLevel,
  WorktreeDiscoveryEvent,
  WorktreeSelection,
  DeferredToolsReloadEvent,
  DeferredToolsReloadScopeKey,
  PreferencesData,
  WorktreeChatBadgesSummary,
  RelayedActionReference,
} from '@canopy/desktop-shared/types';
import type { CodexContextWindowSetting } from '@canopy/execution-engine/lib/codex-context-window';
import type {
  TurnFeedbackRating,
  TurnFeedbackReason,
  TurnFeedbackSummary,
} from '@canopy/protocol/turn-feedback';
import type { AgentArtifactCarryReceiptV1 } from '@canopy/desktop-shared/types/agent-artifacts';
import type { AgentArtifactCarryRecord } from './agent-artifact-carry';
import type { BillingLane } from '@canopy/desktop-shared/lib/default-model-lane';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ClaudeTerminalClientState } from '@/stores/claudeTerminalStore';
import type { ForkedPanelTabBinding } from '@canopy/desktop-shared/panels/fork-layout';
import type {
  AddEditorSelectionDetail,
  EditorSelectionContext,
} from '@/lib/editorSelectionContext';
import type { InlineFailure } from '@/lib/inline-app-error';
import type {
  ChatActionTarget,
  ChatTab,
  ClaudeTerminalLaunchOptions,
  CreateTabTarget,
  DelegationStreamScopeHints,
  PendingPlanExit,
  PendingQuestion,
  ProvisionalFirstSendFailure,
  QueuedChatMessage,
  SendMessageDispatchOptions,
  WorktreeChatState,
} from './types';
import type { ChatScopeSyncStatus } from './revisioned-sync';
import type { ChatCommandDisposition } from './revisioned-commands';
import type { ProvisionalFirstSendInput } from './provisional-first-send';
import type { PairedFenceToken } from './paired-computer/account-generation';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';

export interface ChatStateNotice {
  kind: 'conflict' | 'command_failed' | 'unavailable' | 'unconfirmed';
  message: string;
  title?: string;
  chatId?: string;
  failedCreateId?: string;
}

export interface ChatCommandFailureNotice {
  title: string;
  scope: 'chat' | 'worktree';
  failedCreateId?: string;
}

export type ChatCommandFailureReporting =
  | {
      failureNotice: ChatCommandFailureNotice;
      callerReportsFailure?: never;
    }
  | {
      failureNotice?: never;
      callerReportsFailure?: boolean;
    };

export type ChatCommandDispatchOptions = {
  localAccountEpoch?: number;
  recoveryOrder?: true;
  rollback?: () => void;
  reconcile?: (result: ChatCommandResult) => void;
  expectedRevision?: number;
  commandId?: string;
  onResult?: (result: ChatCommandResult) => void;
  onSubmit?: (request: ChatCommandRequest) => Promise<ChatCommandResult> | void;
  acceptNotFound?: boolean;
  quietIfUnavailable?: boolean;
} & ChatCommandFailureReporting;

export interface ChatRevisionedSlice {
  delegationStreamHints: Record<string, DelegationStreamScopeHints>;
  chatStateSync: Record<string, ChatScopeSyncStatus>;
  runtimeByChatId: Record<string, ChatRuntimeState>;
  chatStateNotices: Record<string, ChatStateNotice>;
  handleChatStateChanged: (event: ChatStateChangedEvent) => void;
  hydrateChatScopeRevisioned: (
    projectId: string,
    worktreeId: string,
    options?: { speculative?: boolean; stillCurrent?: () => boolean },
  ) => Promise<'installed' | 'unavailable' | 'failed'>;
  retryChatStateRefresh: (projectId: string, worktreeId: string) => void;
  recoverChatScopeAfterReconnect: (
    projectId: string,
    worktreeId: string,
  ) => void;
  refreshChatScopeRevisioned: (projectId: string, worktreeId: string) => void;
  releaseChatScopeRevisioned: (projectId: string, worktreeId: string) => void;
  dismissChatStateNotice: (
    projectId: string,
    worktreeId: string,
    chatId?: string,
    reason?: 'command_succeeded',
  ) => void;
  dispatchChatCommand: (
    scope: { projectId: string; worktreeId: string },
    command: ChatCommand,
    options?: ChatCommandDispatchOptions,
  ) => Promise<ChatCommandDisposition>;
}

export interface ModelRegistryOwnerScope {
  owner: WorkOwner | undefined;
  organizationName?: string;
  gatewayEnforced?: boolean;
  gatewayEnforcingOrganizationIds?: readonly string[];
  isTabInOwnerScope: (
    projectId: string,
    executionContext: string | undefined,
    hasConversationContent: boolean,
  ) => boolean;
}

export interface ChatModelsSlice {
  pendingModelChanges: Record<
    string,
    { requestId: string; model: ChatModel; repair?: boolean }
  >;
  pendingModelSelectionModes: Record<string, { requestId: string }>;
  modelDefaults: {
    chatProvider: AgentProviderType;
    chatModelByProvider: ModelDefaultsByProvider;
    worktreeProvider: AgentProviderType;
    worktreeModelByProvider: ModelDefaultsByProvider;
    defaultChatInterfaceMode?: ChatInterfaceMode;
    defaultStandaloneChatInterfaceMode?: ChatInterfaceMode;
    defaultAppAdvisorInterfaceMode?: ChatInterfaceMode;
    appAdvisorModel?: ChatModel;
    appAdvisorThinkingLevel?: ThinkingLevel;
    defaultBotProvider?: PreferencesData['defaultBotProvider'];
    defaultBotModelByProvider?: PreferencesData['defaultBotModelByProvider'];
    codexFastModeDefaultEnabled?: boolean;
    modelConfigDefaultsByProvider?: Partial<
      Record<AgentProviderType, AgentModelConfig>
    >;
    billingFramework?: ChatBillingFramework;
    lastResolvedLaneByScope?: {
      chat?: BillingLane;
      worktree?: BillingLane;
    };
  } | null;
  loadModelDefaults: () => Promise<void>;
  applyModelDefaults: (preferences: PreferencesData) => void;
  ensureModelDefaultsLoaded: () => Promise<ChatState['modelDefaults']>;
  settleAntigravityDefault: (projectId: string) => Promise<boolean | null>;
  setModel: (
    model: ChatModel,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  syncPersistedTabModel: (
    projectId: string,
    chatId: string,
  ) => Promise<boolean>;
  setModelSelectionMode: (
    mode: 'auto' | 'manual',
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  setPairedChatPluginSelections: (
    target: { projectId: string; worktreeId: string; chatId: string },
    selections: RemoteControlChatTabPluginSelections,
    shown: RemoteControlChatTabPluginSelections,
  ) => Promise<void>;
  setModelAndWait: (
    model: ChatModel,
    target?: { projectId: string; worktreeId: string; chatId: string },
    executionHarness?: ModelHarness,
    billingFramework?: ChatBillingFramework,
    options?: {
      switchesProvider?: boolean;
      notice?: ChatModelChangeNotice;
      isStillWanted?: (pendingRequestId?: string) => boolean;
      onUnconfirmed?: () => void;
    },
  ) => Promise<boolean>;
  reconcileModelRegistry: (
    snapshot: ModelRegistrySnapshot,
    modelPolicy?: ReadonlySet<string>,
    ownerScope?: ModelRegistryOwnerScope,
  ) => void;
  reconcileLoadedTabsWithModelRegistry: () => void;
  applyModelConfigDefaults: (
    defaults: Partial<Record<AgentProviderType, AgentModelConfig>>,
  ) => void;
  setSpeed: (
    speed: CodexSpeed,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  setContextWindow: (
    contextWindow: CodexContextWindowSetting,
    target: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  setFastMode: (
    enabled: boolean,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  toggleFastMode: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  setCodexFastMode: (
    enabled: boolean,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  toggleCodexFastMode: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  cycleThinkingLevel: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  setThinkingLevel: (
    level: ThinkingLevel,
    target?: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
  ) => Promise<void>;
}

export interface ChatDeferredToolsSlice {
  deferredToolsDefaults: Pick<
    PreferencesData,
    | 'deferredToolsWorktreeChatsEnabled'
    | 'deferredToolsStandaloneChatsEnabled'
    | 'deferredToolsAppAdvisorEnabled'
    | 'deferredToolsPipelineAssistantEnabled'
  > | null;
  handleDeferredToolsReloadEvent: (event: DeferredToolsReloadEvent) => void;
  cancelDeferredToolsReload: (
    scope: DeferredToolsReloadScopeKey,
    request: { requestId: string; toolCallId: string },
  ) => void;
  applyDeferredToolsDefaults: (preferences: PreferencesData) => void;
}

export type BranchTabResult =
  | { status: 'created'; projectId: string; worktreeId: string }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string; retryable: boolean };

export type ContinueTabOnProviderResult =
  | { status: 'created'; chatId: string }
  | { status: 'refused'; message: string }
  | { status: 'failed'; message: string; recorded: boolean }
  | {
      status: 'handoff-model-unavailable';
      unavailable: HandoffSummaryModelUnavailable;
    };

export interface HandoffSummaryRunOptions {
  readonly useDefaultModel?: boolean;
}

export type ChatTabDropTarget = {
  readonly tabId: string;
  readonly side: 'before' | 'after';
};

export interface ChatTabsSlice {
  selectedWorktree: WorktreeSelection | null;
  selectedWorktreeBeforeStandaloneChat: WorktreeSelection | null;
  pairedChatSelection: WorktreeSelection | null;
  worktreeChats: Record<string, WorktreeChatState>;
  closingChatTabs: Readonly<Record<string, ReadonlyMap<string, symbol>>>;
  hiddenChatTabIds: ReadonlySet<string>;
  setHiddenChatTabIds: (ids: ReadonlySet<string>) => void;
  recordAgentArtifactCarry: (
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
    receipts: readonly AgentArtifactCarryReceiptV1[],
  ) => void;
  recordAgentArtifactCarryForTurns: (
    target: { projectId: string; worktreeId: string; chatId: string },
    records: readonly AgentArtifactCarryRecord[],
  ) => void;
  selectWorktree: (
    projectId: string,
    worktreeId: string,
    options?: {
      deferTabLoad?: boolean;
      newlyCreated?: boolean;
      attentionLanding?: boolean;
    },
  ) => void;
  deselectWorktree: () => void;
  openPairedChat: (projectId: string, worktreeId: string) => void;
  loadTabs: () => Promise<void>;
  loadTabsForTarget: (
    projectId: string,
    worktreeId: string,
    defaults?: {
      model?: ChatModel;
      thinkingLevel?: ThinkingLevel;
      defaultChatInterfaceMode?: ChatInterfaceMode;
      modelConfig?: AgentModelConfig;
      pluginSelections?: ChatTabPluginSelections;
      deferredToolsAllowed?: boolean;
      skipActiveSessions?: boolean;
    },
  ) => Promise<void>;
  ensureSelectedWorktreeTabsLoaded: (timeoutMs?: number) => Promise<boolean>;
  loadAllWorktreeTabs: (
    worktrees: { projectId: string; worktreeId: string }[],
    options?: { forBadges?: boolean },
  ) => Promise<void>;
  unloadIdleWorktreeChats: (now?: number) => Promise<void>;
  createTab: (target?: CreateTabTarget) => void;
  createTabWithId: (id: string) => void;
  ensureWorktreeHasChatTab: (
    target: ChatActionTarget,
    options?: {
      preserveActiveTab?: boolean;
      eager?: boolean;
      approvalMode?: ApprovalMode;
      approvalModeProvisional?: boolean;
    },
  ) => Promise<void>;
  forkTab: (
    sourceTabId: string,
    target?: ChatActionTarget,
    options?: {
      forkAfterUserMessageId?: string;
      includeActiveTurn?: boolean;
      sourceSdkSessionId?: string;
      syncWarning?: string;
      activate?: false;
    },
  ) => void;
  continueTabOnProvider: (
    sourceTabId: string,
    targetModel: ChatModel,
    target?: ChatActionTarget,
    billingFramework?: ChatBillingFramework,
    isStillWanted?: () => boolean,
    handoffOptions?: HandoffSummaryRunOptions,
  ) => Promise<ContinueTabOnProviderResult>;
  branchTab: (
    sourceTabId: string,
    target?: ChatActionTarget,
    options?: {
      forkAfterUserMessageId?: string;
      cancelled?: () => boolean;
      onCommitted?: () => void;
      background?: true;
      onNeedsPerson?: OnBackgroundTurnNeedsPerson;
      relayedAction?: RelayedActionReference;
    },
  ) => Promise<BranchTabResult>;
  openFileTab: (
    params: {
      absolutePath: string;
      filename: string;
      initialViewMode?: FileTabViewMode;
    },
    target?: { projectId: string; worktreeId: string },
    options?: { activate?: boolean },
  ) => string | null;
  createEmptyFileTab: (target?: {
    projectId: string;
    worktreeId: string;
  }) => string | null;
  assignFileTab: (
    tabId: string,
    params: {
      absolutePath: string;
      filename: string;
    },
    target?: { projectId: string; worktreeId: string },
  ) => string | null;
  retargetFileTab: (
    tabId: string,
    params: {
      absolutePath: string;
      filename: string;
      fileDiffContext?: FileDiffContext;
    },
    target: { projectId: string; worktreeId: string },
  ) => Promise<boolean>;
  setFileTabViewMode: (
    tabId: string,
    mode: FileTabViewMode,
    target?: { projectId: string; worktreeId: string },
    diffContext?: FileDiffContext,
  ) => void;
  closeTab: (
    tabId: string,
    options?: {
      force?: boolean;
      projectId?: string;
      worktreeId?: string;
    },
  ) => void;
  closeTabs: (
    targetIds: string[],
    target?: { projectId: string; worktreeId: string },
  ) => void;
  switchTab: (
    tabId: string,
    target?: { projectId: string; worktreeId: string },
  ) => void;
  reorderTabs: (
    fromTabId: string,
    dropTarget: ChatTabDropTarget | null,
    target?: { projectId: string; worktreeId: string },
  ) => void;
  setTabPinned: (
    tabId: string,
    pinned: boolean,
    target?: { projectId: string; worktreeId: string },
  ) => void;
  renameTab: (
    tabId: string,
    customTitle: string | null,
    target?: { projectId: string; worktreeId: string },
  ) => Promise<boolean>;
  suppressWorktreePersistence: (projectId: string, worktreeId: string) => void;
  resumeWorktreePersistence: (projectId: string, worktreeId: string) => void;
  flushWorktreeTabs: (projectId: string, worktreeId: string) => Promise<void>;
  reloadWorktreeTabs: (projectId: string, worktreeId: string) => Promise<void>;
  forkOpenTabsToWorktree: (target: {
    projectId: string;
    sourceWorktreeId: string;
    destinationWorktreeId: string;
  }) => Promise<ReadonlyMap<string, ForkedPanelTabBinding>>;
  migrateWorktreeTabsToAdhocWorkspace: (
    response: AdhocMultiRepoCombineResponse,
  ) => Promise<void>;
  cleanupWorktree: (projectId: string, worktreeId: string) => void;
  insertClonedStandaloneTab: (
    workspaceId: string,
    entryId: string,
    tab: ChatTab,
    makeActive?: boolean,
    replaceActiveEmpty?: boolean,
  ) => Promise<void>;
}

export interface ChatArchiveSlice {
  archivedChats: Record<string, ArchivedChatSummary[]>;
  loadArchivedChats: (projectId: string, worktreeId: string) => Promise<void>;
  restoreArchivedChat: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => Promise<void>;
  summarizeArchivedChat: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => Promise<void>;
  setAutoArchiveForActiveTurn: (
    target: { projectId: string; worktreeId: string; chatId: string },
    enabled: boolean,
  ) => void;
  unarchiveChatForNewResponse: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => Promise<void>;
  markArchivedChatRead: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => Promise<void>;
  markAllArchivedChatsRead: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
}

export interface ChatMessagingSlice {
  sendMessage: (
    text: string,
    fileReferences?: FileReference[],
    target?: { projectId: string; worktreeId: string; chatId: string },
    inputMode?: 'typed' | 'voice',
    options?: SendMessageDispatchOptions,
  ) => Promise<void>;
  presentProvisionalFirstSend: (
    target: { projectId: string; worktreeId: string; chatId: string },
    input: ProvisionalFirstSendInput,
  ) => boolean;
  showSendRefusal: (
    target: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    reason: string,
  ) => void;
  dismissSendRefusal: (target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  withdrawProvisionalFirstSend: (
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
  ) => void;
  failProvisionalFirstSend: (
    target: { projectId: string; worktreeId: string; chatId: string },
    input: {
      userMessageId: string;
      attemptId: string;
      failure: ProvisionalFirstSendFailure;
      refusedBeforeDispatch?: boolean;
    },
  ) => boolean;
  retryProvisionalFirstSend: (
    target: { projectId: string; worktreeId: string; chatId: string },
    input: { userMessageId: string; failureId: string; attemptId: string },
  ) => boolean;
  handOffProvisionalFirstSend: (
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
  ) => void;
  setChatInterfaceMode: (
    tabId: string,
    mode: ChatInterfaceMode,
    target?: { projectId: string; worktreeId: string },
  ) => Promise<ChatCommandDisposition | undefined>;
  ensureClaudeTerminal: (
    tabId: string,
    target?: { projectId: string; worktreeId: string },
    dimensions?: { cols: number; rows: number },
    initialPrompt?: string,
    options?: ClaudeTerminalLaunchOptions & {
      initialPromptIdempotencyKey?: string;
      mayLaunch?: () => boolean;
    },
  ) => Promise<ClaudeTerminalClientState | undefined>;
  cleanupClaudeTerminalForNativeSend: (
    tabId: string,
    target?: { projectId: string; worktreeId: string },
  ) => Promise<void>;
  cancelSession: (
    target?: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    localStopId?: string,
  ) => Promise<void>;
  resumeStoppedTurn: (target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => Promise<void>;
  resetToPoint: (
    userMessageId: string,
    target: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  setSelectedRepoId: (
    selectedRepoId: string | undefined,
    target?: ChatActionTarget & { chatId: string },
  ) => void;
  handleScheduledTerminalPrompt: (
    event: ClaudeTerminalScheduledPromptEvent,
  ) => void;
}

export interface QueuedMessageEditFailure extends InlineFailure {
  worktreeKey: string;
  chatId: string;
  text: string;
}

export interface UnsavedQueuedEdit {
  localAccountEpoch?: number;
  editedAsEpoch?: number;
  worktreeKey: string;
  chatId: string;
  id: string;
  text: string;
  unconfirmed?: true;
  resumable?: true;
  fileReferences?: FileReference[];
  attachments?: AttachmentMeta[];
}

export interface ChatQueueSlice {
  queuedMessageEditFailures: Readonly<Record<string, QueuedMessageEditFailure>>;
  dismissQueuedMessageEditFailure: (entryKey: string) => void;
  unsavedQueuedEdits: readonly UnsavedQueuedEdit[];
  keepUnsavedQueuedEdit: (edit: UnsavedQueuedEdit) => void;
  dismissUnsavedQueuedEdit: (edit: UnsavedQueuedEdit) => void;
  keepQueuedEditIfRowLeft: (
    openedIn: {
      worktreeKey: string;
      chatId: string;
      localAccountEpoch?: number;
      editedAsEpoch?: number;
    },
    message: QueuedChatMessage,
    text: string,
    fileReferences?: FileReference[],
    attachments?: AttachmentMeta[],
  ) => void;
  clearQueuedMessage: (
    index: number,
    target?: { projectId: string; worktreeId: string; chatId: string },
    expected?: QueuedChatMessage,
  ) => void;
  steerQueuedMessage: (
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    entryId: string,
  ) => void;
  forceQueuedMessage: (
    index: number,
    target?: { projectId: string; worktreeId: string; chatId: string },
    options?: { releaseHold?: true },
  ) => void;
  setEditingQueuedMessage: (
    index: number | null,
    target?: { projectId: string; worktreeId: string; chatId: string },
    expected?: QueuedChatMessage,
  ) => Promise<void>;
  saveEditedQueuedMessage: (
    index: number,
    text: string,
    fileReferences?: FileReference[],
    attachmentPaths?: string[],
    attachmentPromptContexts?: ChatAttachmentPromptContext[],
    inputMode?: 'typed' | 'voice',
    scheduledSendDraft?: { runAt: string },
    target?: { projectId: string; worktreeId: string; chatId: string },
    expected?: QueuedChatMessage,
  ) => void;
  dropWorktreeQueuedState: (projectId: string, worktreeId: string) => void;
}

export interface ChatEventsSlice {
  handleChatQueueUpdated: (event: ChatQueueUpdatedEvent) => void;
  handleChatEvent: (event: ChatEvent) => void;
  handleHookQueueRemoved: (event: HookChatQueueRemovedEvent) => void;
  handleHookTabStarted: (event: HookChatTabStartedEvent) => void;
  handleSessionImported: (event: ChatSessionImportedEvent) => void;
  handleTabDescriptionUpdated: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    description: string,
  ) => void;
  verifyStreamingTabs: () => Promise<void>;
}

export interface ChatQuestionsSlice {
  pendingQuestions: Record<string, PendingQuestion>;
  handleMcpAskUser: (event: McpAskUserEvent) => void;
  answerMcpQuestion: (requestId: string, answers: McpQuestionAnswer[]) => void;
  dismissMcpQuestion: (requestId: string) => void;
  expireMcpQuestion: (requestId: string) => void;
  answerMcpQuestionAndWait: (
    requestId: string,
    answers: McpQuestionAnswer[],
    pairedFence?: PairedFenceToken,
  ) => Promise<void>;
  dismissMcpQuestionAndWait: (requestId: string) => Promise<void>;
}

export interface ChatPlanSlice {
  pendingPlanExits: Record<string, PendingPlanExit>;
  togglePlanMode: (
    target?: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    onActivated?: (enabled: boolean) => void,
  ) => void;
  handlePlanExitRequest: (
    event: PlanExitRequestEvent,
    mode?: 'recover',
  ) => void;
  approvePlanExit: (
    requestId: string,
    expected?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  denyPlanExit: (requestId: string) => Promise<void>;
  dismissPlanForPipeline: (requestId: string) => Promise<void>;
  markTrackedPlanExecuted: (options: {
    projectId: string;
    worktreeId: string;
    planId: string;
  }) => void;
  dismissRestoredPlanExit: (options?: { keepPlanMode?: boolean }) => void;
  setCodeReviewChatVisible: (scopeKey: string, visible: boolean) => void;
  registerCodeReviewOrigin: (
    scopeKey: string,
    projectId: string,
    worktreeId: string,
  ) => void;
}

export interface ChatApprovalsSlice {
  pendingApprovals: Record<string, ApprovalRequestEvent>;
  approvalDefaultsCache: Record<string, ApprovalMode>;
  handleApprovalRequest: (event: ApprovalRequestEvent) => void;
  handleApprovalCancelled: (requestId: string) => void;
  handleApprovalAutoResolved: (event: ApprovalAutoResolvedEvent) => void;
  respondToApproval: (
    requestId: string,
    decision: ApprovalPromptDecision,
    pairedFence?: PairedFenceToken,
  ) => Promise<void>;
  respondToSecretApproval: (
    requestId: string,
    bindingId: string,
    secret: string,
  ) => Promise<void>;
  dismissApproval: (requestId: string) => Promise<void>;
  handleApprovalRuleAdded: (event: ApprovalRuleAddedEvent) => void;
  setTabApprovalMode: (
    target:
      | { projectId: string; worktreeId: string; chatId: string }
      | undefined,
    mode: ApprovalMode,
    source?: 'restore',
  ) => Promise<void>;
  fetchApprovalDefault: (
    projectId: string,
    worktreeId?: string,
    options?: { forceFresh?: boolean; rejectOnFailure?: boolean },
  ) => Promise<ApprovalMode>;
}

export interface ChatStaleSessionSlice {
  handleStaleSessionStartNew: () => Promise<void>;
  handleStaleSessionHandOff: (
    options?: HandoffSummaryRunOptions,
    send?: Pick<
      SendMessageDispatchOptions,
      'initiationSource' | 'routedBotModeOrigins'
    >,
  ) => Promise<void>;
  dismissStaleSession: () => void;
}

export interface ChatDiscoverySlice {
  worktreeDefaultPlugins: Record<string, ChatTabPluginSelections>;
  tabDiscoveryLoading: Set<string>;
  setWorktreeDefaultPlugins: (
    projectId: string,
    worktreeId: string,
    selections?: ChatTabPluginSelections,
  ) => void;
  handleTabDiscoveryEvent: (event: WorktreeDiscoveryEvent) => void;
  retriggerTabDiscovery: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    pluginSelections?: ChatTabPluginSelections,
    providerType?: AgentProviderType,
    selectedRepoId?: string,
  ) => void;
  refreshWorktreeTabDiscoveries: (
    projectId: string,
    worktreeId: string,
  ) => void;
  queueWorktreeTabDiscoveryRefresh: (
    projectId: string,
    worktreeId: string,
  ) => void;
  syncEmptyChatPluginSelections: (
    projectId: string,
    worktreeId: string,
    selections: ChatTabPluginSelections,
    options?: { repoId?: string },
  ) => Promise<void>;
  syncActiveEmptyTabToDefaults: (
    target?: ChatActionTarget & { chatId: string },
    options?: { presentedUserMessageId?: string },
  ) => Promise<void>;
  setPluginSelections: (
    selections: ChatTabPluginSelections,
    target?: { projectId: string; worktreeId: string; chatId: string },
    deferredToolsAllowed?: boolean,
    options?: {
      runtimeAlreadyUpdated?: boolean;
      sdkSessionId?: string;
      disabledGlobalPluginSelections?: PluginSelectionTombstones;
    },
  ) => ChatTabPluginSelections | undefined;
}

export interface ChatUsageSlice {
  dismissLlmProviderUsageLimitBanner: (
    dismissKey: string,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  routeCreditsContinuation: (
    owner: number,
    target: { projectId: string; worktreeId: string; chatId: string },
    scope: 'session' | 'persistent',
    resetsAt?: number,
  ) => Promise<number | undefined>;
  enableAiCreditsRouting: (
    input: {
      scope: 'session' | 'persistent';
      committedAt?: number;
      resetsAt?: number;
      modelId?: string;
    },
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => number | undefined;
  clearAiCreditsRouting: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  setAiCreditsRoutingResetsAt: (
    input: { resetsAt: number; activatedAt: number },
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  rememberBillingFramework: (
    framework: ChatBillingFramework,
    composerOwner?: number,
  ) => void;
  selectBillingFramework: (
    framework: 'subscription' | 'ai-credits',
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  setSharedRun: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    sharedRun: SharedRunMetadata | undefined,
  ) => Promise<void>;
}

export interface ChatAttentionSlice {
  unreadWorktreeKeys: Set<string>;
  persistedWorktreeBadges: Record<string, WorktreeChatBadgesSummary>;
  seedPersistedWorktreeBadges: (
    byKey: Record<string, WorktreeChatBadgesSummary>,
  ) => void;
  acknowledgeSelectedWorktreeAttention: () => void;
  acknowledgeShownPairedChat: (target?: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => void;
  markTargetRead: (
    projectId: string,
    worktreeId: string,
    options?: {
      allTabs?: boolean;
      tabId?: string;
      manual?: boolean;
    },
  ) => void;
  setChatUnread: (
    projectId: string,
    worktreeId: string,
    chatId: string,
    unread: boolean,
  ) => void;
}

export interface ChatComposerSlice {
  tabDrafts: Record<string, Descendant[]>;
  composerTextPresent: Record<string, boolean>;
  setComposerTextPresent: (tabId: string, present: boolean) => void;
  saveTabDraft: (tabId: string, content: Descendant[]) => void;
  commitTabDraft: (tabId: string, content: Descendant[]) => boolean;
  scheduleTabDraftWrite: (tabId: string, content: Descendant[]) => void;
  getTabDraft: (tabId: string) => Descendant[] | undefined;
  clearTabDraft: (tabId: string) => void;
  tabDraftRestoreFailures: Record<string, true>;
  dismissTabDraftRestoreFailure: (tabId: string) => void;
  tabDraftSaveFailure: string | null;
  dismissTabDraftSaveFailure: () => void;
  scheduledSendModalOpen: boolean;
  setScheduledSendModalOpen: (open: boolean) => void;
  setScheduledSendDraft: (
    draft: { runAt: string } | null,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  clearScheduledSendComposerState: (
    target?: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    scheduled?: {
      readonly attachments: NonNullable<ChatTab['pendingAttachments']>;
      readonly revertAttachmentPath: string | undefined;
    },
  ) => void;
  pendingEditorSelections: Record<string, readonly EditorSelectionContext[]>;
  addPendingEditorSelection: (
    tabId: string,
    selection: AddEditorSelectionDetail,
    owner?: number,
  ) => void;
  removePendingEditorSelection: (tabId: string, selectionId: string) => void;
  clearPendingEditorSelections: (tabId: string) => void;
  reservePendingRevertAttachment: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => string | undefined;
  restorePendingRevertAttachment: (
    absolutePath: string,
    target?: { projectId: string; worktreeId: string; chatId: string },
    owner?: number,
  ) => void;
  addPendingAttachments: (
    attachments: AttachmentMeta[],
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  removePendingAttachment: (
    absolutePath: string,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  clearPendingAttachments: () => void;
}

export interface ChatTurnFeedbackSlice {
  setTurnFeedback: (
    userMessageId: string,
    rating: TurnFeedbackRating | null,
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  submitTurnFeedbackDetail: (
    userMessageId: string,
    detail: { reason?: TurnFeedbackReason; comment?: string },
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => Promise<void>;
  mergeServerTurnFeedback: (
    summaries: readonly TurnFeedbackSummary[],
    target?: { projectId: string; worktreeId: string; chatId: string },
  ) => void;
  loadTurnFeedback: (target?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => Promise<void>;
}

export type ChatState = ChatRevisionedSlice &
  ChatModelsSlice &
  ChatDeferredToolsSlice &
  ChatTabsSlice &
  ChatArchiveSlice &
  ChatMessagingSlice &
  ChatQueueSlice &
  ChatEventsSlice &
  ChatQuestionsSlice &
  ChatPlanSlice &
  ChatApprovalsSlice &
  ChatStaleSessionSlice &
  ChatDiscoverySlice &
  ChatUsageSlice &
  ChatAttentionSlice &
  ChatComposerSlice &
  ChatTurnFeedbackSlice;
