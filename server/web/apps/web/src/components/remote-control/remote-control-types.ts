import { readPullRequestActivity } from '@canopy/protocol/pull-requests';
import { readChatSendRefusal } from '@/lib/remote-control/chat-send-refusal';
import {
  AutoDeleteAttentionListSchema,
  type AutoDeleteAttention,
} from '@canopy/protocol/remote-control/shell/auto-delete-attention';
import type { WorkerPipelineSurvivalAssessment } from '@canopy/protocol/canopy-core';
import {
  projectRemoteW5Recovery,
  readClaudeConnectorAvailability,
  type ClaudeConnectorAvailability,
  readRemoteBackgroundService,
  readRemoteControlProviderSetupStatuses,
  W5RecoveryStatusSchema,
  type BackgroundServiceStatus,
  type W5RecoveryStatus,
  isQueuedMessageStallReason,
  queuedMessageStallAllowsStartNow,
  type QueuedMessageQueueStall,
} from '@canopy/protocol/remote-control/shell';
import {
  isQueuedMessageSteerRefusal,
  parseRemoteControlWatcher,
  type RemoteControlChatSettingApplication,
  type RemoteControlChatTurnSettings,
  type RemoteControlWatcherEntity,
} from '@canopy/protocol/remote-control/shell';
import { isTurnFileRecord } from '@canopy/protocol/turn-files';
import { mergeRemoteControlChatPartLists } from '@canopy/protocol/remote-control/shell';
import { pickPlanReview } from '@/lib/remote-control/plan-review';
import {
  REMOTE_CONTROL_PROVIDER_USAGE_LOCAL_ID,
  type RemoteControlChatPlanReview,
  type RemoteControlProviderUsageProjection,
} from '@canopy/protocol/remote-control/shell';
import {
  parseOpenCodeReportedUsage,
  parseReportedTurnUsage,
} from '@canopy/protocol/remote-control/shell';
import type {
  AutoResumeMetadata,
  RemoteControlAppAdvisorWorkEntry,
} from '@canopy/protocol/remote-control/shell';
import { readRemoteControlProviderUsage } from '@canopy/protocol/remote-control/shell/provider-usage-reader';
import {
  readProjectedSidebarItemGroups,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import {
  parseInputDeliveryViews,
  parseSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import { CHAT_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  readRemoteControlChatMessageAttachments,
  readRemoteControlPrMergeQueuePhase,
  readRemoteControlWorkspaceAvatarUrl,
  worktreeLocalIdFromParent,
  worktreeScopedParentLocalId,
} from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlChangedFilesNotice,
  RemoteControlPrActionPayload,
  RemoteControlWorktreePrActionsState,
} from '@canopy/protocol/remote-control/shell';
import type { ModelCatalog } from '@canopy/protocol/models';
import type {
  RemoteControlChangedFilesGroup,
  RemoteControlChangedFilesGroupPage,
  RemoteControlChangedFilesPageResult,
} from '@/lib/remote-control/types';
import type { CloudWorktreeFirstMessageDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  parseAgentSentInfo,
  type AgentSentInfo,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import {
  isChatThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import { isCodexSpeed, type CodexSpeed } from '@canopy/protocol/automations';
import { readModelCatalogPayload } from '@canopy/protocol/models';
import { parseMcpHttpAuthPreferences } from '@/lib/capabilities/cloud-chat-capabilities';
import type {
  RemoteControlChatUsageLimit,
  RemoteControlChatUsage,
  RemoteControlChatStreamingStatus,
  RemoteControlChatMessageAttachment,
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
  RemoteControlAskUserQuestionState,
  RemoteControlChatProviderAvailability,
  RemoteControlChatSummaryPluginSelections,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatTodoProjection,
  RemoteControlChatTranscriptWindow,
  RemoteControlConnectionStatus,
  RemoteControlEntityEnvelope,
  RemoteControlEventEnvelope,
  RemoteControlPipelineMetadata,
  RemoteControlPipelinePauseCheckpoint,
  RemoteControlPipelineRunVariant,
  RemoteControlPipelineRunStatusReason,
  RemoteControlPrCreationProgress,
  RemoteControlPrMergeQueuePhase,
  RemoteControlPrCreationStep,
  RemoteControlPrCreationStepPhase,
  RemoteControlPullRequestLabel,
  RemoteControlPullRequestRepo,
  RemoteControlPullRequestRepoStatus,
  RemoteControlRowBackend,
  RemoteControlShellState as RemoteControlShellStateWire,
  RemoteControlSessionShellState as RemoteControlSessionShellStateWire,
  RemoteControlStateScope,
  RemoteControlWorkspaceLayout,
  RemoteControlWorktreeSetupFailure,
} from '@canopy/protocol/remote-control/shell';
import {
  projectRemoteControlPipelineMetadata,
  type RemoteControlFileRoot,
} from '@canopy/protocol/remote-control/shell';
import { parseRemoteControlTodoItems } from '../../lib/remote-control/todo-items';
import { parseRemoteControlSecretRequest } from '../../lib/remote-control/paired-secret-request';
import { parseRemoteControlBackgroundProcess } from '../../lib/remote-control/background-processes';
import { mergeDelegationParts } from '../../lib/remote-control/delegation-part-version';
import {
  projectRemoteControlPipelinePendingPauses,
  projectRemoteControlPipelineSurvival,
  projectRemoteControlPipelineOwnerKind,
  projectRemoteControlPipelineRunJobs,
  projectRemoteControlPipelineRunStatusReasons,
} from '../../lib/remote-control/pipeline-projection';

export interface RemoteControlWorkspaceLanding {
  readonly localId: string;
  readonly requestId: number;
}

export interface RemoteControlWorktreeLanding {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly requestId: number;
}

export type RemoteControlWorkspaceWarningState =
  | 'missing-scripts'
  | 'mismatch'
  | null;

export interface RemoteControlWorkspaceEntity {
  readonly defaultModelDefinitionId?: string | null;
  chatsHome?: true;
  itemGroups?: SidebarItemGroup[];
  itemGroupsRevision?: number;
  itemGroupingAvailable?: boolean;
  localId: string;
  name: string;
  rootPath?: string;
  type?: 'single-repo' | 'multi-repo' | 'cowork';
  layout?: RemoteControlWorkspaceLayout;
  backend?: RemoteControlRowBackend;
  color?: string;
  avatarUrl?: string;
  temporary?: boolean;
  hidden?: boolean;
  sharedFrom?: true;
  owner?: RemoteControlSessionShellStateWire['workspaces'][number]['owner'];
  alwaysShow?: boolean;
  order?: number;
  collapsed?: boolean;
  itemSortMode?: 'manual' | 'last-updated';
  activitySectionOrder?: string[];
  autoArchiveDays?: number | null;
  archiveRetentionDays?: number;
  archivedContainerCount?: number;
  warningState?: RemoteControlWorkspaceWarningState;
  repos?: Array<{ id: string; name: string; repoPath: string }>;
}

export type RemoteControlWorktreePipelineStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure'
  | 'paused';

export type RemoteControlWorktreeTerminalStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure';

export type RemoteControlWorktreeSetupPhase =
  | 'idle'
  | 'git-pending'
  | 'running-setup'
  | 'running-teardown'
  | 'running-archive';

export type RemoteControlViewMode = 'worktrees' | 'standalone-chats';

export interface RemoteControlWorktreeEntity {
  localId: string;
  workspaceLocalId: string;
  branch: string;
  label?: string;
  displayName?: string;
  backend?: RemoteControlRowBackend;
  hidden?: boolean;
  pinned?: boolean;
  order?: number;
  branchGroupingParentWorktreeId?: string;
  trackedBaseBranch?: string;
  status?: string;
  busy?: boolean;
  createdAt?: string;
  cloudWorktreeRevision?: number;
  cloudFirstMessage?: CloudWorktreeFirstMessageDto;
  pausedHookKeys?: string[];
  notificationSpaceId?: string;
  pipelineStatus?: RemoteControlWorktreePipelineStatus;
  terminalStatus?: RemoteControlWorktreeTerminalStatus;
  isStreaming?: boolean;
  backgroundTasks?: number;
  isRunningRun?: boolean;
  isDiscovering?: boolean;
  setupPhase?: RemoteControlWorktreeSetupPhase;
  awaitingApproval?: boolean;
  hasUnread?: boolean;
  healthIssue?: { status: 'broken' | 'mismatch'; reason?: string };
  lastActivityAt?: string;
  availableModels?: ModelCatalog;
  modelRoutingSupported?: true;
  providerAvailability?: RemoteControlChatProviderAvailability;
  diffStats?: { insertions: number; deletions: number };
  lastKnownPrStatus?: {
    repos: Array<{
      repoId: string;
      repoName: string;
      status: {
        prNumber: number;
        prUrl: string;
        state: 'open' | 'merged' | 'closed' | 'draft';
        title: string;
        checkStatus: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
        reviewStatus: 'approved' | 'changes_requested' | 'pending' | 'none';
        hasConflicts: boolean;
        commentCount: number;
        unresolvedReviewThreadCount?: number;
        mergeQueue?: {
          inQueue: boolean;
          position?: number | null;
          phase?: RemoteControlPrMergeQueuePhase;
        };
        updatedAt: string;
      } | null;
    }>;
    lastCheckedAt: string;
  } | null;
}

export interface RemoteControlStandaloneChatEntity {
  usage?: RemoteControlChatUsage;
  pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  settingApplication?: RemoteControlChatSettingApplication;
  turnSettings?: RemoteControlChatTurnSettings;
  runningTurnId?: string;
  workEntryId?: string;
  workEntryTitle?: string;
  workEntryCreatedAt?: string;
  workEntryLastMessageAt?: string;
  workEntryLastTouchedAt?: string;
  workEntryOrder?: number;
  workEntryPinned?: boolean;
  workEntryStatus?: 'done';
  workEntryNotificationSpaceId?: string;
  hasActiveChat?: boolean;
  awaitingApproval?: boolean;
  lastTurnEnd?: import('@canopy/protocol/remote-control/shell').RemoteControlChatTurnEnd;
  backgroundTasks?: number;
  hasUnread?: boolean;
  lastMessageAt?: string;
  waitingDelegationIds?: string[];
  lastMessageRole?: 'user' | 'assistant';
  queuedMessages?: import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[];
  inputDelivery?: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  localId: string;
  projectLocalId?: string;
  title: string;
  customTitle?: string;
  description?: string;
  modelLabel?: string;
  createdAt?: string;
  archived?: boolean;
  providerType?: AgentExecutionHarness;
  executionHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  model?: string;
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
  pendingQuestions?: RemoteControlAskUserQuestionState[];
}

export { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

export interface RemoteControlScriptDescriptorEntity {
  localId: string;
  name: string;
  scriptKey?: string;
  scriptName?: string;
  target?: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  source?: string;
  command?: string;
  runDisabled?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  lifecycle?: 'before' | 'setup' | 'after' | 'teardown' | null;
}

export interface RemoteControlWorktreeSummaryEntity {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  title: string;
  description: string;
  highlights?: string[];
  repos?: Array<{ name: string; description: string }>;
  generatedAt?: string;
  lastFullRefreshAt?: string;
  generating?: boolean;
}

export type RemoteControlRunStatus =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'paused'
  | 'completed'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export interface RemoteControlScriptRunEntity {
  localId: string;
  name: string;
  scriptKey?: string;
  scriptName?: string;
  target?: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: RemoteControlRunStatus;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  durationMs?: number;
  exitCode?: number;
  command?: string;
  timedOut?: boolean;
  cancelable?: boolean;
  startError?: string;
  lifecycle?: 'before' | 'setup' | 'after' | 'teardown' | null;
}

export interface RemoteControlHookDescriptorEntity {
  localId: string;
  name: string;
  triggerName?: string;
  hookKey?: string;
  target?: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  paused?: boolean;
  runDisabled?: boolean;
  runDisabledReason?: string;
}

export interface RemoteControlHookRunEntity {
  localId: string;
  name: string;
  hookKey?: string;
  triggerName?: string;
  target?: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: RemoteControlRunStatus;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  durationMs?: number;
  exitCode?: number;
}

export interface RemoteControlPlanEntity {
  localId: string;
  title: string;
  status: string;
  source?: string;
  sourceFilePath?: string;
  content?: string;
  reviewStatus?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  steps?: Array<{ id: string; label: string; status: string }>;
  latestRevisionNumber?: number;
  revisionNumber?: number;
}

export interface RemoteControlPipelineDescriptorEntity extends RemoteControlPipelineMetadata {
  localId: string;
  pipelineId?: string;
  name: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}

export interface RemoteControlPipelineRunStepEntity {
  stepId: string;
  name: string;
  status: RemoteControlRunStatus | string;
  attempt?: number;
  iteration?: number;
  outputTail?: string;
}

export interface RemoteControlPipelineRunJobEntity {
  jobId: string;
  name: string;
  status: RemoteControlRunStatus | string;
  steps: RemoteControlPipelineRunStepEntity[];
  variants?: RemoteControlPipelineRunVariant[];
  expansion?: 'pending' | 'expanded' | 'failure';
  expansionError?: string;
}

export type RemoteControlPipelineRunTriggerSource =
  | 'hook'
  | 'chat'
  | 'plan'
  | 'manual';

export interface RemoteControlPipelineRunEntity {
  survival?: WorkerPipelineSurvivalAssessment;
  pausedAt?: string;
  ownerKind?: 'personal' | 'organization';
  localId: string;
  commandId?: string;
  pipelineId?: string;
  pipelineLocalId?: string;
  pipelineName: string;
  status: RemoteControlRunStatus;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  truncated?: boolean;
  outputTail?: string;
  triggerSource?: RemoteControlPipelineRunTriggerSource;
  progress?: { completedSteps: number; totalSteps: number };
  statusReasons?: RemoteControlPipelineRunStatusReason[];
  pendingPauses?: RemoteControlPipelinePauseCheckpoint[];
  jobs?: RemoteControlPipelineRunJobEntity[];
}

export interface RemoteControlChatMessageView {
  optimisticUserMessageId?: string;
  resumedTurnTimer?: true;
  continuesTurn?: boolean;
  scope: 'worktree' | 'standalone' | 'app_advisor';
  localChatId: string;
  localMessageId: string;
  presentationOrder?: number;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: string;
  status: string;
  author?: { userId: string; name: string; image?: string };
  content: string;
  clientRequestId?: string;
  sourceKey?: string;
  occurredAt: string;
  parts?: unknown;
  hasAgentActivity?: true;
  attachments?: RemoteControlChatMessageAttachment[];
  agentSent?: AgentSentInfo;
  silent?: true;
  silentInput?: 'person' | 'background';
  contextProjectId?: string;
  autoResume?: AutoResumeMetadata;
}

export interface RemoteControlChangedFileEntry {
  filePath: string;
  status: string;
  repoId?: string;
  repoName?: string;
  insertions?: number;
  deletions?: number;
  previousPath?: string;
  staged?: boolean;
  binary?: boolean;
}

export interface RemoteControlChangedFilesEntity {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  uncommitted: RemoteControlChangedFileEntry[];
  committed: RemoteControlChangedFileEntry[];
  notices?: RemoteControlChangedFilesNotice[];
  page?: {
    revision: string;
    uncommitted: RemoteControlChangedFilesGroupPage;
    committed: RemoteControlChangedFilesGroupPage;
  };
  refetch?: Partial<
    Record<RemoteControlChangedFilesGroup, { cursor: string; count: number }>
  >;
}

export interface RemoteControlDiffSnapshotEntity {
  filePath?: string;
  repoId?: string;
  patch: string;
  rangeLabel: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}

export interface RemoteControlTerminalSessionEntity {
  localId: string;
  terminalLocalId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  title?: string;
  cwd?: string;
  running?: boolean;
  exited?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  buffer?: string;
}

export interface RemoteControlChatSummaryEntity {
  worktreeReadAt?: number;
  localId: string;
  chatId: string;
  scope: 'worktree' | 'standalone';
  waitingDelegationIds?: string[];
  queuedMessages?: import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[];
  inputDelivery?: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  cloudWorktreeExternalId?: string;
  cloudWorktreeRoot?: true;
  coreAgentSessionId?: string;
  cloudTitleIsPlaceholder?: true;
  title: string;
  customTitle?: string;
  description?: string;
  order?: number;
  createdAt?: string;
  lastMessageAt?: string;
  messageCount?: number;
  modelLabel?: string;
  modelSelectionMode?: 'auto';
  modelRoutingSupported?: true;
  providerType?: string;
  executionHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  selectedRepoId?: string;
  active?: boolean;
  turnActive?: boolean;
  hasUnread?: boolean;
  lastMessageRole?: 'user' | 'assistant';
  lastTurnEnd?: import('@canopy/protocol/remote-control/shell').RemoteControlChatTurnEnd;
  awaitingApproval?: boolean;
  turnElapsedMs?: number;
  settingApplication?: RemoteControlChatSettingApplication;
  turnSettings?: RemoteControlChatTurnSettings;
  backgroundTasks?: number;
  backgroundDelegations?: number;
  usageLimit?: RemoteControlChatUsageLimit;
  usage?: RemoteControlChatUsage;
  streamingStatus?: RemoteControlChatStreamingStatus;
  planMode?: boolean;
  planReview?: RemoteControlChatPlanReview | null;
  planExitPending?: boolean;
  forkContext?: 'fresh' | 'visible-transcript' | null;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  speed?: CodexSpeed;
  model?: string;
  pluginSelections?: RemoteControlChatSummaryPluginSelections;
  pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  pluginSelectionsUnread?: true;
  deferredToolsAllowed?: boolean;
  inheritedPluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  pluginDefaultsRevision?: string;
  capabilityBundles?: {
    activeDigest?: string;
    pendingDigest?: string;
    warnings?: string[];
    unavailable?: CapabilityUnavailable[];
  };
  providerAvailability?: RemoteControlChatProviderAvailability;
  availableModels?: ModelCatalog;
  chatTurnGroups?: RemoteControlChatTurnGroupEntity[];
  pendingQuestions?: RemoteControlAskUserQuestionState[];
}

export type RemoteControlAppAdvisorChatSummary = Omit<
  RemoteControlChatSummaryEntity,
  'scope'
> & {
  workEntryId?: string;
  workEntryTitle?: string;
  workEntryCreatedAt?: string;
  workEntryLastMessageAt?: string;
  workEntryOrder?: number;
  desktopCurrent?: boolean;
  turnActive?: boolean;
  turnElapsedMs?: number;
  hasUnread?: boolean;
  armedWatcherCount?: number;
  role?: 'primary';
};

export type RemoteControlChatToolFamily =
  | 'read'
  | 'edit'
  | 'write'
  | 'plan'
  | 'bash'
  | 'grep'
  | 'glob'
  | 'todo'
  | 'web'
  | 'agent'
  | 'ask-user'
  | 'script-output'
  | 'skill'
  | 'monitor'
  | 'claude'
  | 'watcher'
  | 'canopy'
  | 'app-advisor'
  | 'pipeline-editor'
  | 'computer-use'
  | 'unknown';

export interface RemoteControlChatTurnGroupEntity {
  files?: import('@canopy/protocol/turn-files').TurnFileRecord[];
  userMessageId: string;
  intermediateMessageIds: string[];
  finalMessageIds: string[];
  expandedMessageIds?: string[];
  complete?: boolean;
  revertedAt?: string;
  revertedPreview?: string;
  summary?: {
    thinkingCount?: number;
    messageCount?: number;
    bashCount?: number;
    readCount?: number;
    editCount?: number;
    writeCount?: number;
    planCount?: number;
    grepCount?: number;
    globCount?: number;
    todoCount?: number;
    webCount?: number;
    agentCount?: number;
    askUserCount?: number;
    scriptOutputCount?: number;
    claudeCount?: number;
    watcherCount?: number;
    canopyCount?: number;
    graphCount?: number;
    computerUseCount?: number;
    otherCount?: number;
  };
}

export function diffSnapshotCacheKey(input: {
  worktreeLocalId?: string;
  repoId?: string;
  filePath: string;
  rangeLabel?: string;
}): string {
  return `${input.worktreeLocalId ?? 'diff'}:${input.repoId ?? ''}:${input.filePath}:${input.rangeLabel ?? 'current'}`;
}

export interface RemoteControlPullRequestCheckDetailEntity {
  name: string;
  status: 'success' | 'failure' | 'pending' | 'neutral';
  detailsUrl?: string | null;
}

export type RemoteControlPrCreationPhase =
  | 'gathering'
  | 'summarizing'
  | 'pushing'
  | 'creating';

export interface RemoteControlPrStatusEntity {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  number?: number | null;
  url?: string;
  state?: string;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  checkStatus?: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
  checkDetails?: RemoteControlPullRequestCheckDetailEntity[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  hasConflicts?: boolean;
  commentCount?: number;
  updatedAt?: string;
  creationPhase?: RemoteControlPrCreationPhase | null;
  labels?: RemoteControlPullRequestLabel[];
  mergeReady?: boolean;
  repos?: RemoteControlPullRequestRepo[];
  creationProgress?: RemoteControlPrCreationProgress;
  refreshError?: string;
}

export interface RemoteControlPrActionRowEntity {
  repo: RemoteControlWorktreePrActionsState['repos'][number] | null;
  repos?: readonly RemoteControlWorktreePrActionsState['repos'][number][];
  pendingPayload: RemoteControlPrActionPayload | null;
  plannedSteps: readonly ('pull' | 'commit' | 'push' | 'create')[];
  pendingStep: 'pull' | 'commit' | 'push' | 'create' | null;
  operationId: string | null;
  cancellationRequested: boolean;
  error: string | null;
  errorSeq: number;
}

export interface RemoteControlFileRootEntity {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  fileRootLocalId?: string;
  label: string;
  rootKind?: NonNullable<RemoteControlFileRoot['rootKind']>;
  absolutePath: string;
}

export interface RemoteControlFileTreeNode {
  name: string;
  isDir: boolean;
  relativePath?: string;
  savedCopy?: true;
  currentSession?: true;
  secondaryLabel?: string;
}

export interface RemoteControlFilePreviewEntity {
  fileRootLocalId: string;
  relativePath: string;
  contents: string;
  truncated: boolean;
  modifiedAtMs?: number;
  unsupported?: boolean;
  diffMode?: 'unchanged' | 'modified';
}

export interface RemoteControlWorkspaceProvisioning {
  readonly status: 'pending' | 'error' | 'declined';
  readonly onRetry: () => void;
}

export type RemoteControlSavedCopiesStatus =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly hasSavedCopies: boolean }
  | { readonly status: 'error' };

export interface RemoteControlSessionShellState {
  overviewReadAt?: number;
  autoDeleteAttention?: AutoDeleteAttention[];
  w5Recovery?: W5RecoveryStatus;
  backgroundService?: BackgroundServiceStatus;
  providerUsage?: RemoteControlProviderUsageProjection;
  workspaces: RemoteControlWorkspaceEntity[];
  worktrees: RemoteControlWorktreeEntity[];
  standaloneChats: RemoteControlStandaloneChatEntity[];
  scriptDescriptors: RemoteControlScriptDescriptorEntity[];
  scriptRuns: RemoteControlScriptRunEntity[];
  hookDescriptors: RemoteControlHookDescriptorEntity[];
  hookRuns: RemoteControlHookRunEntity[];
  plans: RemoteControlPlanEntity[];
  pipelines: RemoteControlPipelineDescriptorEntity[];
  pipelineRuns: RemoteControlPipelineRunEntity[];
  chatMessages: RemoteControlChatMessageView[];
  cloudChatHasOlderMessages?: Readonly<Record<string, boolean>>;
  loadedChatTranscripts?: Readonly<Record<string, true>>;
  worktreeChatLists?: Readonly<Record<string, 'loaded' | 'failed'>>;
  chatSummaries: RemoteControlChatSummaryEntity[];
  appAdvisorChats?: RemoteControlAppAdvisorChatSummary[];
  appAdvisorWorkEntries?: RemoteControlAppAdvisorWorkEntry[];
  appAdvisorItemGroups?: SidebarItemGroup[];
  todoLists: RemoteControlChatTodoProjection[];
  backgroundProcesses: import('@canopy/protocol/remote-control/shell').RemoteControlBackgroundProcessEntity[];
  watchers?: RemoteControlWatcherEntity[];
  chatTranscripts?: Record<string, RemoteControlChatTranscriptWindow>;
  terminalSessions: RemoteControlTerminalSessionEntity[];
  terminalBuffers: Record<string, string>;
  diffSnapshots: Record<string, RemoteControlDiffSnapshotEntity>;
  changedFiles: Record<string, RemoteControlChangedFilesEntity>;
  prStatuses: Record<string, RemoteControlPrStatusEntity>;
  prActionRows?: Record<string, RemoteControlPrActionRowEntity>;
  fileRoots: RemoteControlFileRootEntity[];
  fileRootsLoading?: Record<string, true>;
  filePreviews: Record<string, RemoteControlFilePreviewEntity>;
  fileTree: Record<string, RemoteControlFileTreeNode[]>;
  fileTreeByScope?: Record<string, Record<string, RemoteControlFileTreeNode[]>>;
  fileTreeTruncated?: Record<string, boolean>;
  fileTreeRevisionByRoot?: Record<string, number>;
  fileSavedCopies?: Readonly<Record<string, RemoteControlSavedCopiesStatus>>;
  worktreeSummaries: RemoteControlWorktreeSummaryEntity[];
  viewMode?: RemoteControlViewMode;
  completedCommandIds: string[];
  completedCommandResults: Record<string, Record<string, unknown>>;
  failedCommandErrors: Record<string, string>;
  failedCommandRefusals?: Record<string, { code: string; message: string }>;
  worktreeSetupFailure?: RemoteControlWorktreeSetupFailure;
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
  refreshing: boolean;
  connectionStatus: RemoteControlConnectionStatus;
}

export function worktreeChatListKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}|${worktreeLocalId}`;
}

export function emptyRemoteControlShellState(
  connectionStatus: RemoteControlConnectionStatus = 'inactive',
): RemoteControlSessionShellState {
  return {
    workspaces: [],
    worktrees: [],
    standaloneChats: [],
    scriptDescriptors: [],
    scriptRuns: [],
    hookDescriptors: [],
    hookRuns: [],
    plans: [],
    pipelines: [],
    pipelineRuns: [],
    chatMessages: [],
    chatSummaries: [],
    appAdvisorChats: [],
    appAdvisorItemGroups: [],
    todoLists: [],
    backgroundProcesses: [],
    watchers: [],
    chatTranscripts: {},
    terminalSessions: [],
    terminalBuffers: {},
    diffSnapshots: {},
    changedFiles: {},
    prStatuses: {},
    fileRoots: [],
    filePreviews: {},
    fileTree: {},
    fileTreeRevisionByRoot: {},
    worktreeSummaries: [],
    completedCommandIds: [],
    completedCommandResults: {},
    failedCommandErrors: {},
    refreshing: false,
    connectionStatus,
  };
}

export const EMPTY_REMOTE_CONTROL_SHELL_STATE: RemoteControlSessionShellState =
  emptyRemoteControlShellState();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EPOCH_ISO = new Date(0).toISOString();

function pickString(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!obj) return undefined;
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function pickNumber(
  obj: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  if (!obj) return undefined;
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function pickWorkspaceOwner(
  payload: Record<string, unknown>,
): RemoteControlWorkspaceEntity['owner'] {
  const value = payload['owner'];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  if ('type' in value && value.type === 'personal') {
    return { type: 'personal' };
  }
  if (
    'type' in value &&
    value.type === 'organization' &&
    'organizationId' in value &&
    typeof value.organizationId === 'string' &&
    value.organizationId.length > 0 &&
    'projectId' in value &&
    typeof value.projectId === 'string' &&
    value.projectId.length > 0
  ) {
    return {
      type: 'organization',
      organizationId: value.organizationId,
      projectId: value.projectId,
    };
  }
  if (
    'type' in value &&
    value.type === 'cloud-organization' &&
    'organizationId' in value &&
    typeof value.organizationId === 'string' &&
    value.organizationId.length > 0
  ) {
    return {
      type: 'cloud-organization',
      organizationId: value.organizationId,
    };
  }
  return undefined;
}

function pickBoolean(
  obj: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  if (!obj) return undefined;
  const value = obj[key];
  return typeof value === 'boolean' ? value : undefined;
}

function pickScriptTarget(
  obj: Record<string, unknown> | undefined,
): 'project' | 'workspace-root' | 'workspace-repo' | undefined {
  const raw = pickString(obj, 'target');
  if (
    raw === 'project' ||
    raw === 'workspace-root' ||
    raw === 'workspace-repo'
  ) {
    return raw;
  }
  return undefined;
}

function pickChatScope(
  obj: Record<string, unknown> | undefined,
): 'worktree' | 'standalone' {
  const raw = pickString(obj, 'scope');
  return raw === 'standalone' || raw === 'STANDALONE'
    ? 'standalone'
    : 'worktree';
}

function pickRunStatus(
  obj: Record<string, unknown> | undefined,
): RemoteControlRunStatus {
  const raw = pickString(obj, 'status');
  if (
    raw === 'queued' ||
    raw === 'running' ||
    raw === 'stopping' ||
    raw === 'paused' ||
    raw === 'completed' ||
    raw === 'success' ||
    raw === 'failed' ||
    raw === 'cancelled' ||
    raw === 'timed_out'
  ) {
    return raw;
  }
  return 'queued';
}

function isStringArray(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((value) => typeof value === 'string');
}

function pickStringArray(
  obj: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  if (!obj) return undefined;
  const raw = obj[key];
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value === 'string' && value.length > 0) out.push(value);
  }
  return out.length > 0 ? out : undefined;
}

function pickWaitingDelegationIds(
  obj: Record<string, unknown> | undefined,
): string[] | undefined {
  const raw = obj?.waitingDelegationIds;
  if (!Array.isArray(raw)) {
    return obj !== undefined && Array.isArray(obj.queuedMessages)
      ? []
      : undefined;
  }
  const ids = new Set<string>();
  for (const value of raw) {
    if (typeof value === 'string' && value.length > 0) ids.add(value);
  }
  return [...ids];
}

function pickSummaryRepos(
  payload: Record<string, unknown>,
): Array<{ name: string; description: string }> | undefined {
  const value = payload['repos'];
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    if (!isObject(entry)) return [];
    const name = pickString(entry, 'name');
    const description = pickString(entry, 'description');
    return name && description ? [{ name, description }] : [];
  });
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function hasValidOptionalString(
  obj: Record<string, unknown>,
  key: string,
): boolean {
  return !hasOwn(obj, key) || pickString(obj, key) !== undefined;
}

function hasValidOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean {
  return !hasOwn(obj, key) || typeof obj[key] === 'boolean';
}

export function parseAskUserQuestion(
  raw: unknown,
): RemoteControlAskUserQuestion | null {
  if (!isObject(raw)) return null;
  const question = pickString(raw, 'question');
  const control =
    raw.control === 'buttons' ||
    raw.control === 'select' ||
    raw.control === 'text' ||
    raw.control === 'textarea' ||
    raw.control === 'number' ||
    raw.control === 'date'
      ? raw.control
      : undefined;
  if (
    !question ||
    !isStringArray(raw.options) ||
    !hasValidOptionalString(raw, 'id') ||
    !hasValidOptionalString(raw, 'header') ||
    !hasValidOptionalBoolean(raw, 'multiSelect') ||
    !hasValidOptionalBoolean(raw, 'allowOther') ||
    !hasValidOptionalBoolean(raw, 'secret') ||
    !hasValidOptionalBoolean(raw, 'keepTextOnPick') ||
    !hasValidOptionalBoolean(raw, 'required') ||
    !hasValidOptionalString(raw, 'placeholder') ||
    (hasOwn(raw, 'control') && control === undefined) ||
    (hasOwn(raw, 'optionDescriptions') &&
      !isStringArray(raw.optionDescriptions))
  ) {
    return null;
  }
  const id = pickString(raw, 'id');
  const header = pickString(raw, 'header');
  const multiSelect = pickBoolean(raw, 'multiSelect');
  const allowOther = pickBoolean(raw, 'allowOther');
  const secret = pickBoolean(raw, 'secret');
  const keepTextOnPick = pickBoolean(raw, 'keepTextOnPick');
  const required = pickBoolean(raw, 'required');
  const placeholder = pickString(raw, 'placeholder');
  const optionDescriptions = isStringArray(raw.optionDescriptions)
    ? raw.optionDescriptions
    : undefined;
  return {
    question,
    options: raw.options,
    ...(id ? { id } : {}),
    ...(header ? { header } : {}),
    ...(multiSelect !== undefined ? { multiSelect } : {}),
    ...(optionDescriptions ? { optionDescriptions } : {}),
    ...(allowOther !== undefined ? { allowOther } : {}),
    ...(secret !== undefined ? { secret } : {}),
    ...(keepTextOnPick !== undefined ? { keepTextOnPick } : {}),
    ...(control ? { control } : {}),
    ...(required !== undefined ? { required } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(hasOwn(raw, 'secretRequest')
      ? { secretRequest: parseRemoteControlSecretRequest(raw.secretRequest) }
      : {}),
  };
}

function parseAskUserAnswer(
  raw: unknown,
): RemoteControlAskUserQuestionAnswer | null {
  if (!isObject(raw)) return null;
  const question = pickString(raw, 'question');
  if (
    !question ||
    !isStringArray(raw.selectedOptions) ||
    !hasValidOptionalString(raw, 'questionId') ||
    !hasValidOptionalString(raw, 'freeformText')
  ) {
    return null;
  }
  const questionId = pickString(raw, 'questionId');
  const freeformText = pickString(raw, 'freeformText');
  return {
    question,
    selectedOptions: raw.selectedOptions,
    ...(questionId ? { questionId } : {}),
    ...(freeformText ? { freeformText } : {}),
  };
}

function parseAskUserQuestionState(
  raw: unknown,
): RemoteControlAskUserQuestionState | null {
  if (!isObject(raw)) return null;
  const requestId = pickString(raw, 'requestId');
  if (
    !requestId ||
    typeof raw.answered !== 'boolean' ||
    !hasValidOptionalString(raw, 'toolUseId') ||
    (hasOwn(raw, 'answers') && !Array.isArray(raw.answers))
  ) {
    return null;
  }
  const rawQuestions = raw.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const questions: RemoteControlAskUserQuestion[] = [];
  for (const q of rawQuestions) {
    const parsed = parseAskUserQuestion(q);
    if (!parsed) return null;
    questions.push(parsed);
  }
  const answered = raw.answered;
  const toolUseId = pickString(raw, 'toolUseId');
  let answers: RemoteControlAskUserQuestionAnswer[] | undefined;
  if (Array.isArray(raw.answers)) {
    const parsedAnswers: RemoteControlAskUserQuestionAnswer[] = [];
    for (const a of raw.answers) {
      const parsed = parseAskUserAnswer(a);
      if (!parsed) return null;
      parsedAnswers.push(parsed);
    }
    answers = parsedAnswers;
  }
  return {
    requestId,
    questions,
    answered,
    ...(toolUseId ? { toolUseId } : {}),
    ...(answers ? { answers } : {}),
  };
}

function parsePendingQuestions(
  obj: Record<string, unknown> | undefined,
): RemoteControlAskUserQuestionState[] | undefined {
  const raw = obj?.pendingQuestions;
  if (!Array.isArray(raw)) return undefined;
  const states: RemoteControlAskUserQuestionState[] = [];
  for (const entry of raw) {
    const parsed = parseAskUserQuestionState(entry);
    if (parsed) states.push(parsed);
  }
  return states;
}

function readQueuedMessageQueueStall(value: unknown): {
  queueStall?: QueuedMessageQueueStall;
} {
  if (typeof value !== 'object' || value === null) return {};
  const reason: unknown = Reflect.get(value, 'reason');
  if (!isQueuedMessageStallReason(reason)) return {};
  const canStartNow =
    Reflect.get(value, 'canStartNow') === true &&
    queuedMessageStallAllowsStartNow(reason);
  return {
    queueStall: canStartNow ? { reason, canStartNow: true } : { reason },
  };
}

type QueuedMessageWaitingReason = NonNullable<
  import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage['waitingReason']
>;

const QUEUED_MESSAGE_WAITING_REASONS: Readonly<
  Record<QueuedMessageWaitingReason, true>
> = {
  policy_unavailable: true,
  approval_unavailable: true,
  voice_approval: true,
  pairing_unavailable: true,
  steer_unavailable: true,
  background_work: true,
  settings_change: true,
  remote_held: true,
  desktop_app: true,
  settings_variables: true,
  gateway_settings: true,
  sign_in_check: true,
  model_needed: true,
  terminal_view: true,
  terminal_turn: true,
  plan_mode: true,
  usage_limit: true,
  memory: true,
  billing_check: true,
};

function isQueuedMessageWaitingReason(
  value: unknown,
): value is QueuedMessageWaitingReason {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(QUEUED_MESSAGE_WAITING_REASONS, value)
  );
}

function pickQueuedMessages(
  obj: Record<string, unknown> | undefined,
):
  | import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[]
  | undefined {
  const raw = obj?.queuedMessages;
  if (!Array.isArray(raw)) return undefined;
  const messages: import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[] =
    [];
  for (const value of raw) {
    if (!isObject(value)) continue;
    if (
      hasOwn(value, 'managedDelegationDeliveryId') ||
      hasOwn(value, 'internalRow')
    ) {
      continue;
    }
    const id = pickString(value, 'id');
    const text = typeof value.text === 'string' ? value.text : undefined;
    const hasAttachments = pickBoolean(value, 'hasAttachments') === true;
    const origin = pickString(value, 'origin');
    const enqueuedAtMs = pickNumber(value, 'enqueuedAtMs');
    if (
      !id ||
      text === undefined ||
      (text.length === 0 && !hasAttachments) ||
      (origin !== 'desktop' && origin !== 'portal') ||
      enqueuedAtMs === undefined
    ) {
      continue;
    }
    const turnPhase =
      value.turnPhase === 'idle' ||
      value.turnPhase === 'background' ||
      value.turnPhase === 'foreground'
        ? value.turnPhase
        : undefined;
    const waitingReason = isQueuedMessageWaitingReason(value.waitingReason)
      ? value.waitingReason
      : undefined;
    const promptSource = value.promptSource;
    messages.push({
      id,
      text,
      origin,
      ...(promptSource === 'human' || promptSource === 'automated'
        ? { promptSource }
        : {}),
      enqueuedAtMs,
      ...(turnPhase === undefined ? {} : { turnPhase }),
      ...(waitingReason === undefined ? {} : { waitingReason }),
      ...(waitingReason === 'remote_held' &&
      typeof value.heldRemoteSenderLabel === 'string' &&
      value.heldRemoteSenderLabel.trim()
        ? { heldRemoteSenderLabel: value.heldRemoteSenderLabel.slice(0, 64) }
        : {}),
      ...(waitingReason === 'steer_unavailable' &&
      isQueuedMessageSteerRefusal(value.steerRefusal)
        ? { steerRefusal: value.steerRefusal }
        : {}),
      ...readQueuedMessageQueueStall(value.queueStall),
      ...(pickBoolean(value, 'retryable') === true ? { retryable: true } : {}),
      ...(value.retryBlockedReason === 'insufficient_credits'
        ? { retryBlockedReason: 'insufficient_credits' as const }
        : {}),
      ...(pickBoolean(value, 'heldUntilRetry') === true
        ? { heldUntilRetry: true as const }
        : {}),
      ...(pickString(value, 'supersedesUserMessageId')
        ? {
            supersedesUserMessageId: pickString(
              value,
              'supersedesUserMessageId',
            ),
          }
        : {}),
      ...(pickBoolean(value, 'editLocked') === true
        ? { editLocked: true }
        : {}),
      ...(pickBoolean(value, 'forceLocked') === true
        ? { forceLocked: true }
        : {}),
      ...(hasAttachments ? { hasAttachments: true } : {}),
      ...(pickBoolean(value, 'attachmentEditsPreservePayload') === true
        ? { attachmentEditsPreservePayload: true }
        : {}),
      ...(pickBoolean(value, 'canSteer') === true ? { canSteer: true } : {}),
      ...(pickBoolean(value, 'steerBlockedByCapabilityChange') === true
        ? { steerBlockedByCapabilityChange: true }
        : {}),
      ...(() => {
        const agentSent = parseAgentSentInfo(value.agentSent);
        return agentSent ? { agentSent } : {};
      })(),
    });
  }
  return messages;
}

type RemoteControlChatThinkingLevel = ThinkingLevel;

function pickReportedUsage(
  raw: Record<string, unknown>,
): RemoteControlChatUsage | undefined {
  if (!isObject(raw.usage)) return undefined;
  if ('reportedTurnUsage' in raw.usage) {
    const value = raw.usage.reportedTurnUsage;
    const reported = parseReportedTurnUsage(value);
    if (value !== null && !reported) return undefined;
    return {
      model: pickString(raw.usage, 'model'),
      reportedTurnUsage: reported ?? null,
    };
  }
  const value = raw.usage.opencodeReportedUsage;
  const reported = parseOpenCodeReportedUsage(value);
  if (value !== null && !reported) return undefined;
  return {
    model: pickString(raw.usage, 'model'),
    opencodeReportedUsage: reported ?? null,
  };
}

function pickUsageLimit(
  raw: Record<string, unknown>,
): RemoteControlChatUsageLimit | undefined {
  const value = raw.usageLimit;
  if (!isObject(value)) return undefined;
  const provider = value.provider;
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  const dismissKey = value.dismissKey;
  if (typeof dismissKey !== 'string' || dismissKey.length === 0) {
    return undefined;
  }
  const message = typeof value.message === 'string' ? value.message : undefined;
  const resetsAt =
    typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt)
      ? value.resetsAt
      : undefined;
  return {
    provider,
    ...(message !== undefined ? { message } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    dismissKey,
  };
}

function pickThinkingLevel(
  obj: Record<string, unknown> | undefined,
  key: string,
): RemoteControlChatThinkingLevel | undefined {
  const raw = pickString(obj, key);
  return isChatThinkingLevel(raw) ? raw : undefined;
}

function pickSettingApplication(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatSettingApplication | undefined {
  const raw = obj?.settingApplication;
  if (!isObject(raw)) return undefined;
  const model = pickString(raw, 'model');
  const thinkingLevel = pickString(raw, 'thinkingLevel');
  return (model === 'live' || model === 'next_turn') &&
    (thinkingLevel === 'live' || thinkingLevel === 'next_turn')
    ? { model, thinkingLevel }
    : undefined;
}

function pickTurnSettings(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatTurnSettings | undefined {
  const raw = obj?.turnSettings;
  if (!isObject(raw)) return undefined;
  const model = pickString(raw, 'model');
  const thinkingLevel = pickThinkingLevel(raw, 'thinkingLevel');
  if (model === undefined && thinkingLevel === undefined) return undefined;
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}

function pickCodexSpeed(
  obj: Record<string, unknown> | undefined,
  key: string,
): CodexSpeed | undefined {
  const raw = obj?.[key];
  return isCodexSpeed(raw) ? raw : undefined;
}

function pickSummaryPluginSelections(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatSummaryPluginSelections | undefined {
  if (!obj) return undefined;
  const raw = obj.pluginSelections;
  if (!isObject(raw)) return undefined;
  return {
    collectionIds: pickCollectionIds(raw),
    skillCount: pickNumber(raw, 'skillCount') ?? 0,
    pluginCount: pickNumber(raw, 'pluginCount') ?? 0,
    mcpServerCount: pickNumber(raw, 'mcpServerCount') ?? 0,
  };
}

function pickCollectionIds(raw: Record<string, unknown>): string[] {
  return Array.from(
    new Set([
      ...(pickStringArray(raw, 'collectionIds') ?? []),
      ...(pickStringArray(raw, 'bundleIds') ?? []),
    ]),
  );
}

function pickSkillRefs(
  raw: Record<string, unknown>,
): { sourceId: string; skillName: string }[] {
  const value = raw.skillRefs;
  if (!Array.isArray(value)) return [];
  const refs: { sourceId: string; skillName: string }[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const sourceId = pickString(item, 'sourceId');
    const skillName = pickString(item, 'skillName');
    if (sourceId && skillName) refs.push({ sourceId, skillName });
  }
  return refs;
}

function pickPluginRefs(
  raw: Record<string, unknown>,
): { marketplaceId: string; pluginName: string }[] {
  const value = raw.pluginRefs;
  if (!Array.isArray(value)) return [];
  const refs: { marketplaceId: string; pluginName: string }[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const marketplaceId = pickString(item, 'marketplaceId');
    const pluginName = pickString(item, 'pluginName');
    if (marketplaceId && pluginName) refs.push({ marketplaceId, pluginName });
  }
  return refs;
}

function pickMcpServerRefs(
  raw: Record<string, unknown>,
): { serverId: string; configId: string }[] {
  const value = raw.mcpServerRefs;
  if (!Array.isArray(value)) return [];
  const refs: { serverId: string; configId: string }[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const serverId = pickString(item, 'serverId');
    const configId = pickString(item, 'configId');
    if (serverId && configId) refs.push({ serverId, configId });
  }
  return refs;
}

export function pickPluginSelectionsDetail(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatTabPluginSelections | undefined {
  if (!obj) return undefined;
  const raw = obj.pluginSelectionsDetail;
  if (!isObject(raw)) return undefined;
  const mcpServerRefs = pickMcpServerRefs(raw);
  const authPreferences = parseMcpHttpAuthPreferences(
    raw.mcpHttpAuthPreferences,
  );
  const mcpHttpAuthPreferences = authPreferences.ok
    ? (authPreferences.values ?? [])
    : [];
  return {
    collectionIds: pickCollectionIds(raw),
    skillRefs: pickSkillRefs(raw),
    pluginRefs: pickPluginRefs(raw),
    ...(mcpServerRefs.length > 0 ? { mcpServerRefs } : {}),
    ...(mcpHttpAuthPreferences.length > 0 ? { mcpHttpAuthPreferences } : {}),
  };
}

function pickProviderAvailability(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatProviderAvailability | undefined {
  if (!obj) return undefined;
  const raw = obj.providerAvailability;
  if (!isObject(raw)) return undefined;
  const availability: RemoteControlChatProviderAvailability = {};
  const claude = pickBoolean(raw, 'claude');
  const codex = pickBoolean(raw, 'codex');
  const ollama = pickBoolean(raw, 'ollama');
  const cursor = pickBoolean(raw, 'cursor');
  const copilot = pickBoolean(raw, 'copilot');
  const opencode = pickBoolean(raw, 'opencode');
  const antigravity = pickBoolean(raw, 'antigravity');
  if (claude !== undefined) availability.claude = claude;
  if (codex !== undefined) availability.codex = codex;
  if (ollama !== undefined) availability.ollama = ollama;
  if (cursor !== undefined) availability.cursor = cursor;
  if (copilot !== undefined) availability.copilot = copilot;
  if (opencode !== undefined) availability.opencode = opencode;
  if (antigravity !== undefined) availability.antigravity = antigravity;
  const setup = readRemoteControlProviderSetupStatuses(raw.setup);
  if (setup && Object.keys(setup).length > 0) availability.setup = setup;
  return availability;
}

function pickExecutionHarness(
  raw: Record<string, unknown>,
): AgentExecutionHarness | undefined {
  const value = pickString(raw, 'executionHarness');
  return value === 'claude' ||
    value === 'codex' ||
    value === 'cursor' ||
    value === 'copilot' ||
    value === 'opencode' ||
    value === 'antigravity'
    ? value
    : undefined;
}

export function pickModelCatalog(
  obj: Record<string, unknown> | undefined,
): ModelCatalog | undefined {
  if (!obj) return undefined;
  return readModelCatalogPayload(obj);
}

function pickWorkspaceRepos(
  obj: Record<string, unknown> | undefined,
): Array<{ id: string; name: string; repoPath: string }> | undefined {
  if (!obj) return undefined;
  const raw = obj.repos;
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ id: string; name: string; repoPath: string }> = [];
  for (const value of raw) {
    if (!isObject(value)) continue;
    const id = pickString(value, 'id');
    const name = pickString(value, 'name');
    const repoPath = pickString(value, 'repoPath');
    if (id && name && repoPath) out.push({ id, name, repoPath });
  }
  return out;
}

function pickCheckStatus(
  obj: Record<string, unknown> | undefined,
): 'passing' | 'failing' | 'pending' | 'neutral' | 'none' | undefined {
  const raw = pickString(obj, 'checkStatus');
  if (
    raw === 'passing' ||
    raw === 'failing' ||
    raw === 'pending' ||
    raw === 'neutral' ||
    raw === 'none'
  ) {
    return raw;
  }
  return undefined;
}

function pickPrReviewStatus(
  obj: Record<string, unknown> | undefined,
): 'approved' | 'changes-requested' | 'pending' | 'none' | undefined {
  const raw = pickString(obj, 'reviewStatus');
  if (raw === 'approved' || raw === 'pending' || raw === 'none') return raw;
  if (raw === 'changes-requested' || raw === 'changes_requested') {
    return 'changes-requested';
  }
  return undefined;
}

function pickChatProviderType(
  obj: Record<string, unknown> | undefined,
): AgentExecutionHarness | undefined {
  const raw = pickString(obj, 'providerType');
  if (
    raw === 'claude' ||
    raw === 'codex' ||
    raw === 'cursor' ||
    raw === 'copilot' ||
    raw === 'opencode' ||
    raw === 'antigravity'
  )
    return raw;
  return undefined;
}

function pickWorktreePipelineStatus(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorktreePipelineStatus | undefined {
  const raw = pickString(obj, 'pipelineStatus');
  if (
    raw === 'running' ||
    raw === 'unseen' ||
    raw === 'unseen-failure' ||
    raw === 'paused'
  ) {
    return raw;
  }
  return undefined;
}

function pickWorktreeTerminalStatus(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorktreeTerminalStatus | undefined {
  const raw = pickString(obj, 'terminalStatus');
  if (raw === 'running' || raw === 'unseen' || raw === 'unseen-failure') {
    return raw;
  }
  return undefined;
}

function pickWorktreeSetupPhase(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorktreeSetupPhase | undefined {
  const raw = pickString(obj, 'setupPhase');
  if (
    raw === 'idle' ||
    raw === 'git-pending' ||
    raw === 'running-setup' ||
    raw === 'running-teardown' ||
    raw === 'running-archive'
  ) {
    return raw;
  }
  return undefined;
}

function pickWorkspaceWarningState(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorkspaceWarningState | undefined {
  if (!obj) return undefined;
  const raw = obj.warningState;
  if (raw === null) return null;
  if (raw === 'missing-scripts' || raw === 'mismatch') return raw;
  return undefined;
}

function pickHealthIssue(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorktreeEntity['healthIssue'] | undefined {
  if (!obj) return undefined;
  const raw = obj.healthIssue;
  if (!isObject(raw)) return undefined;
  const status = pickString(raw, 'status');
  if (status !== 'broken' && status !== 'mismatch') return undefined;
  const reason = pickString(raw, 'reason');
  return reason !== undefined ? { status, reason } : { status };
}

function pickViewMode(
  obj: Record<string, unknown> | undefined,
): RemoteControlViewMode | undefined {
  const raw = pickString(obj, 'viewMode');
  if (raw === 'worktrees' || raw === 'standalone-chats') return raw;
  return undefined;
}

function pickScriptLifecycle(
  obj: Record<string, unknown> | undefined,
): 'before' | 'setup' | 'after' | 'teardown' | null | undefined {
  if (!obj) return undefined;
  const raw = obj.lifecycle;
  if (raw === null) return null;
  if (
    raw === 'before' ||
    raw === 'setup' ||
    raw === 'after' ||
    raw === 'teardown'
  ) {
    return raw;
  }
  return undefined;
}

function pickPipelineTriggerSource(
  obj: Record<string, unknown> | undefined,
): RemoteControlPipelineRunTriggerSource | undefined {
  const raw = pickString(obj, 'triggerSource');
  if (raw === 'hook' || raw === 'chat' || raw === 'plan' || raw === 'manual') {
    return raw;
  }
  return undefined;
}

function pickPipelineProgress(
  obj: Record<string, unknown> | undefined,
): { completedSteps: number; totalSteps: number } | undefined {
  if (!obj) return undefined;
  const raw = obj.progress;
  if (!isObject(raw)) return undefined;
  const completedSteps = pickNumber(raw, 'completedSteps');
  const totalSteps = pickNumber(raw, 'totalSteps');
  if (typeof completedSteps !== 'number' || typeof totalSteps !== 'number') {
    return undefined;
  }
  return { completedSteps, totalSteps };
}

function pickPrCheckDetails(
  obj: Record<string, unknown> | undefined,
): RemoteControlPullRequestCheckDetailEntity[] | undefined {
  if (!obj) return undefined;
  const raw = obj.checkDetails;
  if (!Array.isArray(raw)) return undefined;
  const out: RemoteControlPullRequestCheckDetailEntity[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const name = pickString(entry, 'name');
    const status = pickString(entry, 'status');
    if (
      !name ||
      (status !== 'success' &&
        status !== 'failure' &&
        status !== 'pending' &&
        status !== 'neutral')
    ) {
      continue;
    }
    out.push({
      name,
      status,
      detailsUrl: pickString(entry, 'detailsUrl') ?? null,
    });
  }
  return out.length > 0 ? out : undefined;
}

function pickPrLabels(
  obj: Record<string, unknown> | undefined,
): RemoteControlPullRequestLabel[] | undefined {
  if (!obj) return undefined;
  const raw = obj.labels;
  if (!Array.isArray(raw)) return undefined;
  const out: RemoteControlPullRequestLabel[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const name = pickString(entry, 'name');
    if (!name) continue;
    out.push({
      name,
      color: pickString(entry, 'color') ?? '',
      description: pickString(entry, 'description') ?? null,
    });
  }
  return out.length > 0 ? out : undefined;
}

function pickPrCreationStepPhase(
  value: unknown,
): RemoteControlPrCreationStepPhase | undefined {
  return value === 'gathering_changes' ||
    value === 'summarizing' ||
    value === 'pushing' ||
    value === 'creating_pr' ||
    value === 'skipped' ||
    value === 'done' ||
    value === 'error'
    ? value
    : undefined;
}

function pickPrCreationProgress(
  obj: Record<string, unknown> | undefined,
): RemoteControlPrCreationProgress | undefined {
  if (!obj) return undefined;
  const raw = obj.creationProgress;
  if (!isObject(raw)) return undefined;
  const currentPhase = pickPrCreationStepPhase(raw.currentPhase);
  if (currentPhase === undefined || !Array.isArray(raw.steps)) {
    return undefined;
  }
  const steps: RemoteControlPrCreationStep[] = [];
  for (const entry of raw.steps) {
    if (!isObject(entry)) continue;
    const phase = pickPrCreationStepPhase(entry.phase);
    if (phase === undefined) continue;
    const step: RemoteControlPrCreationStep = { phase };
    const repoName = pickString(entry, 'repoName');
    if (repoName !== undefined) step.repoName = repoName;
    const error = pickString(entry, 'error');
    if (error !== undefined) step.error = error;
    steps.push(step);
  }
  return { steps, currentPhase };
}

function pickPrRepoStatus(
  raw: unknown,
): RemoteControlPullRequestRepoStatus | null {
  if (!isObject(raw)) return null;
  return {
    number: pickNumber(raw, 'number') ?? null,
    url: pickString(raw, 'url') ?? null,
    state: pickString(raw, 'state'),
    baseRefName: pickString(raw, 'baseRefName'),
    title: pickString(raw, 'title'),
    checkStatus: pickCheckStatus(raw),
    checkDetails: pickPrCheckDetails(raw),
    reviewStatus: pickPrReviewStatus(raw),
    labels: pickPrLabels(raw),
    hasConflicts: pickBoolean(raw, 'hasConflicts'),
    commentCount: pickNumber(raw, 'commentCount'),
    updatedAt: pickString(raw, 'updatedAt'),
    ...readPullRequestActivity(raw, pickNumber(raw, 'number')),
    mergeReady: pickBoolean(raw, 'mergeReady'),
  };
}

function pickPrRepos(
  obj: Record<string, unknown> | undefined,
): RemoteControlPullRequestRepo[] | undefined {
  if (!obj) return undefined;
  const raw = obj.repos;
  if (!Array.isArray(raw)) return undefined;
  const out: RemoteControlPullRequestRepo[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const repoId = pickString(entry, 'repoId');
    const repoName = pickString(entry, 'repoName');
    if (!repoId || repoName === undefined) continue;
    out.push({
      repoId,
      repoName,
      status: entry.status == null ? null : pickPrRepoStatus(entry.status),
    });
  }
  return out.length > 0 ? out : undefined;
}

function pickPrCreationPhase(
  obj: Record<string, unknown> | undefined,
): RemoteControlPrCreationPhase | null | undefined {
  if (!obj) return undefined;
  const raw = obj.creationPhase;
  if (raw === null) return null;
  if (
    raw === 'gathering' ||
    raw === 'summarizing' ||
    raw === 'pushing' ||
    raw === 'creating'
  ) {
    return raw;
  }
  return undefined;
}

function pickDiffMode(
  obj: Record<string, unknown> | undefined,
): 'unchanged' | 'modified' | undefined {
  const raw = pickString(obj, 'diffMode');
  if (raw === 'unchanged' || raw === 'modified') return raw;
  return undefined;
}

function pickChatTurnGroups(
  obj: Record<string, unknown> | undefined,
): RemoteControlChatTurnGroupEntity[] | undefined {
  if (!obj) return undefined;
  const raw = obj.chatTurnGroups;
  if (!Array.isArray(raw)) return undefined;
  const out: RemoteControlChatTurnGroupEntity[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const userMessageId = pickString(entry, 'userMessageId');
    if (!userMessageId) continue;
    const intermediateMessageIds =
      pickStringArray(entry, 'intermediateMessageIds') ?? [];
    const finalMessageIds = pickStringArray(entry, 'finalMessageIds') ?? [];
    const expandedMessageIds = pickStringArray(entry, 'expandedMessageIds');
    const summaryRaw = isObject(entry.summary) ? entry.summary : undefined;
    const summary: RemoteControlChatTurnGroupEntity['summary'] = summaryRaw
      ? {
          thinkingCount: pickNumber(summaryRaw, 'thinkingCount'),
          messageCount: pickNumber(summaryRaw, 'messageCount'),
          bashCount: pickNumber(summaryRaw, 'bashCount'),
          readCount: pickNumber(summaryRaw, 'readCount'),
          editCount: pickNumber(summaryRaw, 'editCount'),
          writeCount: pickNumber(summaryRaw, 'writeCount'),
          planCount: pickNumber(summaryRaw, 'planCount'),
          grepCount: pickNumber(summaryRaw, 'grepCount'),
          globCount: pickNumber(summaryRaw, 'globCount'),
          todoCount: pickNumber(summaryRaw, 'todoCount'),
          webCount: pickNumber(summaryRaw, 'webCount'),
          agentCount: pickNumber(summaryRaw, 'agentCount'),
          askUserCount: pickNumber(summaryRaw, 'askUserCount'),
          scriptOutputCount: pickNumber(summaryRaw, 'scriptOutputCount'),
          claudeCount: pickNumber(summaryRaw, 'claudeCount'),
          watcherCount: pickNumber(summaryRaw, 'watcherCount'),
          canopyCount: pickNumber(summaryRaw, 'canopyCount'),
          graphCount: pickNumber(summaryRaw, 'graphCount'),
          computerUseCount: pickNumber(summaryRaw, 'computerUseCount'),
          otherCount: pickNumber(summaryRaw, 'otherCount'),
        }
      : undefined;
    out.push({
      userMessageId,
      intermediateMessageIds,
      finalMessageIds,
      ...(Array.isArray(entry.files)
        ? { files: entry.files.filter(isTurnFileRecord) }
        : {}),
      ...(expandedMessageIds ? { expandedMessageIds } : {}),
      complete: pickBoolean(entry, 'complete'),
      revertedAt: pickString(entry, 'revertedAt'),
      revertedPreview: pickString(entry, 'revertedPreview'),
      ...(summary ? { summary } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function pickDiffStats(
  obj: Record<string, unknown> | undefined,
): { insertions: number; deletions: number } | undefined {
  if (!obj) return undefined;
  const raw = obj.diffStats;
  if (!isObject(raw)) return undefined;
  const insertions = pickNumber(raw, 'insertions');
  const deletions = pickNumber(raw, 'deletions');
  if (typeof insertions !== 'number' || typeof deletions !== 'number') {
    return undefined;
  }
  return { insertions, deletions };
}

function pickPrMergeQueue(statusRaw: Record<string, unknown>):
  | {
      inQueue: boolean;
      position?: number | null;
      phase?: RemoteControlPrMergeQueuePhase;
    }
  | undefined {
  const raw = statusRaw.mergeQueue;
  if (!isObject(raw)) return undefined;
  const inQueue = pickBoolean(raw, 'inQueue');
  if (inQueue === undefined) return undefined;
  const position = pickNumber(raw, 'position');
  const phase = readRemoteControlPrMergeQueuePhase(inQueue, raw.phase);
  return {
    inQueue,
    ...(position !== undefined ? { position } : {}),
    ...(phase ? { phase } : {}),
  };
}

function pickLastKnownPrStatus(
  obj: Record<string, unknown> | undefined,
): RemoteControlWorktreeEntity['lastKnownPrStatus'] | undefined {
  if (!obj) return undefined;
  const raw = obj.lastKnownPrStatus;
  if (raw === null) return null;
  if (!isObject(raw)) return undefined;
  const reposRaw = raw.repos;
  if (!Array.isArray(reposRaw)) return undefined;
  const lastCheckedAt = pickString(raw, 'lastCheckedAt');
  if (!lastCheckedAt) return undefined;
  type RepoEntry = NonNullable<
    RemoteControlWorktreeEntity['lastKnownPrStatus']
  >['repos'][number];
  const repos: RepoEntry[] = [];
  for (const entry of reposRaw) {
    if (!isObject(entry)) continue;
    const repoId = pickString(entry, 'repoId');
    const repoName = pickString(entry, 'repoName');
    if (!repoId || !repoName) continue;
    const statusRaw = entry.status;
    let status: RepoEntry['status'] = null;
    if (isObject(statusRaw)) {
      const prNumber = pickNumber(statusRaw, 'prNumber');
      const prUrl = pickString(statusRaw, 'prUrl');
      const stateRaw = pickString(statusRaw, 'state');
      const state: 'open' | 'merged' | 'closed' | 'draft' =
        stateRaw === 'open' ||
        stateRaw === 'merged' ||
        stateRaw === 'closed' ||
        stateRaw === 'draft'
          ? stateRaw
          : 'open';
      const title = pickString(statusRaw, 'title') ?? '';
      const checkStatusRaw = pickString(statusRaw, 'checkStatus');
      const checkStatus:
        | 'passing'
        | 'failing'
        | 'pending'
        | 'neutral'
        | 'none' =
        checkStatusRaw === 'passing' ||
        checkStatusRaw === 'failing' ||
        checkStatusRaw === 'pending' ||
        checkStatusRaw === 'neutral' ||
        checkStatusRaw === 'none'
          ? checkStatusRaw
          : 'none';
      const reviewStatusRaw = pickString(statusRaw, 'reviewStatus');
      const reviewStatus:
        | 'approved'
        | 'changes_requested'
        | 'pending'
        | 'none' =
        reviewStatusRaw === 'approved' ||
        reviewStatusRaw === 'changes_requested' ||
        reviewStatusRaw === 'pending' ||
        reviewStatusRaw === 'none'
          ? reviewStatusRaw
          : 'none';
      const hasConflicts = pickBoolean(statusRaw, 'hasConflicts') ?? false;
      const commentCount = pickNumber(statusRaw, 'commentCount') ?? 0;
      const unresolvedReviewThreadCount = pickNumber(
        statusRaw,
        'unresolvedReviewThreadCount',
      );
      const mergeQueue = pickPrMergeQueue(statusRaw);
      const updatedAt = pickString(statusRaw, 'updatedAt') ?? '';
      if (typeof prNumber === 'number' && prUrl) {
        status = {
          prNumber,
          prUrl,
          state,
          title,
          checkStatus,
          reviewStatus,
          hasConflicts,
          commentCount,
          ...(unresolvedReviewThreadCount !== undefined
            ? { unresolvedReviewThreadCount }
            : {}),
          ...(mergeQueue ? { mergeQueue } : {}),
          updatedAt,
        };
      }
    }
    repos.push({ repoId, repoName, status });
  }
  return { repos, lastCheckedAt };
}

function upsertById<T extends { localId: string }>(
  list: readonly T[],
  next: T,
): T[] {
  const idx = list.findIndex((item) => item.localId === next.localId);
  if (idx === -1) return [...list, next];
  const merged = { ...list[idx], ...next };
  const copy = list.slice();
  copy[idx] = merged;
  return copy;
}

type ParentScopedEntity = {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
};

function upsertByParentScopedId<T extends ParentScopedEntity>(
  list: readonly T[],
  next: T,
): T[] {
  const idx = list.findIndex(
    (item) =>
      item.localId === next.localId &&
      item.workspaceLocalId === next.workspaceLocalId &&
      item.worktreeLocalId === next.worktreeLocalId,
  );
  if (idx === -1) return [...list, next];
  const copy = list.slice();
  copy[idx] = { ...list[idx], ...next };
  return copy;
}

function hasSameTodoIdentity(
  left: RemoteControlChatTodoProjection,
  right: RemoteControlChatTodoProjection,
): boolean {
  return (
    left.workspaceLocalId === right.workspaceLocalId &&
    left.worktreeLocalId === right.worktreeLocalId &&
    left.chatId === right.chatId
  );
}

function upsertTodoList(
  list: readonly RemoteControlChatTodoProjection[],
  next: RemoteControlChatTodoProjection,
): RemoteControlChatTodoProjection[] {
  const idx = list.findIndex((item) => hasSameTodoIdentity(item, next));
  if (idx === -1) return [...list, next];
  const copy = list.slice();
  copy[idx] = { ...list[idx], ...next };
  return copy;
}

function upsertFileRoot(
  list: readonly RemoteControlFileRootEntity[],
  next: RemoteControlFileRootEntity,
): RemoteControlFileRootEntity[] {
  const idx = list.findIndex(
    (root) =>
      root.localId === next.localId &&
      root.workspaceLocalId === next.workspaceLocalId &&
      root.worktreeLocalId === next.worktreeLocalId,
  );
  if (idx === -1) return [...list, next];
  const copy = list.slice();
  copy[idx] = { ...list[idx], ...next };
  return copy;
}

function upsertChatSummary(
  list: readonly RemoteControlChatSummaryEntity[],
  next: RemoteControlChatSummaryEntity,
): RemoteControlChatSummaryEntity[] {
  const idx = list.findIndex((item) => item.chatId === next.chatId);
  if (idx === -1) return [...list, next];
  const merged = { ...list[idx], ...next };
  const copy = list.slice();
  copy[idx] = merged;
  return copy;
}

function upsertAppAdvisorChat(
  list: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
  next: RemoteControlAppAdvisorChatSummary,
): RemoteControlAppAdvisorChatSummary[] {
  const rows = list ?? [];
  const idx = rows.findIndex((item) => item.chatId === next.chatId);
  if (idx === -1) return [...rows, next];
  const merged = { ...rows[idx], ...next };
  const copy = rows.slice();
  copy[idx] = merged;
  return copy;
}

function removeById<T extends { localId: string }>(
  list: readonly T[],
  localId: string,
): T[] {
  return list.filter((item) => item.localId !== localId);
}

export interface RemoteControlEntityLike {
  entityType: string;
  localId: string;
  parentLocalId?: string | null;
  payload?: unknown;
}

function asPayload(entity: RemoteControlEntityLike): Record<string, unknown> {
  if (isObject(entity.payload)) return entity.payload;
  return {};
}

function worktreeIdFromEntityParent(
  payload: Record<string, unknown>,
  parentLocalId: string | undefined,
): string | undefined {
  return worktreeLocalIdFromParent(
    parentLocalId,
    pickString(payload, 'workspaceLocalId'),
  );
}

export function applyRemoteControlEntity(
  state: RemoteControlSessionShellState,
  entity: RemoteControlEntityLike,
): RemoteControlSessionShellState {
  const payload = asPayload(entity);
  const parentLocalId = entity.parentLocalId ?? undefined;

  switch (entity.entityType) {
    case 'activity_summary': {
      const attention = AutoDeleteAttentionListSchema.safeParse(
        payload.autoDeleteAttention,
      );
      const recovery = W5RecoveryStatusSchema.safeParse(payload.w5Recovery);
      return {
        ...state,
        autoDeleteAttention:
          state.connectionStatus === 'ended'
            ? []
            : hasOwn(payload, 'autoDeleteAttention')
              ? attention.success
                ? attention.data
                : []
              : state.autoDeleteAttention,
        w5Recovery: recovery.success
          ? projectRemoteW5Recovery(recovery.data)
          : undefined,
        backgroundService:
          state.connectionStatus === 'ended'
            ? undefined
            : readRemoteBackgroundService(payload.backgroundService),
      };
    }
    case 'provider_usage':
      return entity.localId === REMOTE_CONTROL_PROVIDER_USAGE_LOCAL_ID
        ? { ...state, providerUsage: readRemoteControlProviderUsage(payload) }
        : state;
    case 'workspace': {
      const owner = pickWorkspaceOwner(payload);
      const next: RemoteControlWorkspaceEntity = {
        localId: entity.localId,
        name: pickString(payload, 'name') ?? entity.localId,
        rootPath: pickString(payload, 'rootPath'),
        type: pickWorkspaceType(payload),
        layout: pickWorkspaceLayout(payload),
        color: pickString(payload, 'color'),
        avatarUrl: readRemoteControlWorkspaceAvatarUrl(payload['avatarUrl']),
        temporary: pickBoolean(payload, 'temporary'),
        hidden: pickBoolean(payload, 'hidden'),
        ...(owner === undefined ? {} : { owner }),
        alwaysShow: pickBoolean(payload, 'alwaysShow'),
        order: pickNumber(payload, 'order'),
        collapsed: pickBoolean(payload, 'collapsed'),
        itemSortMode: pickItemSortMode(payload),
        itemGroups:
          payload.itemGroups === undefined
            ? undefined
            : readProjectedSidebarItemGroups(payload.itemGroups),
        autoArchiveDays: pickNumber(payload, 'autoArchiveDays'),
        archiveRetentionDays: pickNumber(payload, 'archiveRetentionDays'),
        archivedContainerCount: pickNumber(payload, 'archivedContainerCount'),
        activitySectionOrder: pickStringArray(payload, 'activitySectionOrder'),
        warningState: pickWorkspaceWarningState(payload),
        repos: pickWorkspaceRepos(payload),
      };
      return { ...state, workspaces: upsertById(state.workspaces, next) };
    }
    case 'worktree': {
      const next: RemoteControlWorktreeEntity = {
        localId: entity.localId,
        workspaceLocalId:
          pickString(payload, 'workspaceLocalId') ?? parentLocalId ?? '',
        branch: pickString(payload, 'branch') ?? '',
        label: pickString(payload, 'label'),
        displayName: pickString(payload, 'displayName'),
        hidden: pickBoolean(payload, 'hidden'),
        pinned: pickBoolean(payload, 'pinned'),
        order: pickNumber(payload, 'order'),
        branchGroupingParentWorktreeId: pickString(
          payload,
          'branchGroupingParentWorktreeId',
        ),
        trackedBaseBranch: pickString(payload, 'trackedBaseBranch'),
        status: pickString(payload, 'status'),
        busy: pickBoolean(payload, 'busy'),
        pausedHookKeys: pickStringArray(payload, 'pausedHookKeys'),
        notificationSpaceId: pickString(payload, 'notificationSpaceId'),
        pipelineStatus: pickWorktreePipelineStatus(payload),
        terminalStatus: pickWorktreeTerminalStatus(payload),
        isStreaming: pickBoolean(payload, 'isStreaming'),
        backgroundTasks: pickNumber(payload, 'backgroundTasks'),
        isRunningRun: pickBoolean(payload, 'isRunningRun'),
        isDiscovering: pickBoolean(payload, 'isDiscovering'),
        setupPhase: pickWorktreeSetupPhase(payload),
        awaitingApproval: pickBoolean(payload, 'awaitingApproval'),
        hasUnread: pickBoolean(payload, 'hasUnread'),
        healthIssue: pickHealthIssue(payload),
        lastActivityAt: pickString(payload, 'lastActivityAt'),
        availableModels: pickModelCatalog(payload),
        ...(pickBoolean(payload, 'modelRoutingSupported') === true
          ? { modelRoutingSupported: true as const }
          : {}),
        providerAvailability: pickProviderAvailability(payload),
        diffStats: pickDiffStats(payload),
        lastKnownPrStatus: pickLastKnownPrStatus(payload),
      };
      return {
        ...state,
        worktrees: upsertByParentScopedId(state.worktrees, next),
      };
    }
    case 'worktree_summary': {
      const worktreeLocalId =
        pickString(payload, 'worktreeLocalId') ??
        worktreeIdFromEntityParent(payload, parentLocalId) ??
        entity.localId;
      const next: RemoteControlWorktreeSummaryEntity = {
        localId: entity.localId,
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId,
        title: pickString(payload, 'title') ?? '',
        description: pickString(payload, 'description') ?? '',
        highlights: pickStringArray(payload, 'highlights'),
        repos: pickSummaryRepos(payload),
        generatedAt: pickString(payload, 'generatedAt'),
        lastFullRefreshAt: pickString(payload, 'lastFullRefreshAt'),
        generating: pickBoolean(payload, 'generating'),
      };
      return {
        ...state,
        worktreeSummaries: upsertByParentScopedId(
          state.worktreeSummaries,
          next,
        ),
      };
    }
    case 'standalone_chat': {
      const previous = state.standaloneChats.find(
        (chat) => chat.localId === entity.localId,
      );
      const waitingDelegationIds = pickWaitingDelegationIds(payload);
      const previousUsage =
        previous &&
        (pickString(payload, 'projectLocalId') ??
          parentLocalId ??
          previous.projectLocalId) === previous.projectLocalId &&
        (pickString(payload, 'workEntryId') ?? previous.workEntryId) ===
          previous.workEntryId
          ? previous.usage
          : undefined;
      const next: RemoteControlStandaloneChatEntity = {
        ...previous,
        usage:
          payload.usage !== undefined
            ? pickReportedUsage(payload)
            : previousUsage,
        localId: entity.localId,
        ...(pickString(payload, 'workEntryId') !== undefined
          ? pickStandaloneChatWorkEntryFields(payload)
          : {}),
        ...(waitingDelegationIds === undefined ? {} : { waitingDelegationIds }),
        ...(payload.queuedMessages !== undefined
          ? { queuedMessages: pickQueuedMessages(payload) }
          : {}),
        ...(payload.inputDelivery !== undefined
          ? { inputDelivery: parseInputDeliveryViews(payload.inputDelivery) }
          : {}),
        ...(payload.steeringCapabilities !== undefined ||
        payload.inputDelivery !== undefined
          ? {
              steeringCapabilities: parseSteeringCapabilities(
                payload.steeringCapabilities,
              ),
            }
          : {}),
        projectLocalId: pickString(payload, 'projectLocalId') ?? parentLocalId,
        title: pickString(payload, 'title') ?? `Standalone ${CHAT_LABEL}`,
        ...(payload.customTitle !== undefined || payload.title !== undefined
          ? { customTitle: pickString(payload, 'customTitle') }
          : {}),
        ...(payload.description !== undefined || payload.title !== undefined
          ? { description: pickString(payload, 'description') }
          : {}),
        modelLabel: pickString(payload, 'modelLabel'),
        createdAt: pickString(payload, 'createdAt'),
        lastMessageAt:
          pickString(payload, 'lastMessageAt') ?? previous?.lastMessageAt,
        lastMessageRole:
          pickLastMessageRole(payload) ?? previous?.lastMessageRole,
        archived: pickBoolean(payload, 'archived'),
        hasActiveChat:
          pickBoolean(payload, 'hasActiveChat') ?? previous?.hasActiveChat,
        awaitingApproval:
          pickBoolean(payload, 'awaitingApproval') ??
          previous?.awaitingApproval,
        lastTurnEnd: pickTurnEnd(payload) ?? previous?.lastTurnEnd,
        backgroundTasks:
          pickNumber(payload, 'backgroundTasks') ?? previous?.backgroundTasks,
        hasUnread: pickBoolean(payload, 'hasUnread') ?? previous?.hasUnread,
        providerType: pickChatProviderType(payload),
        executionHarness: pickExecutionHarness(payload),
        settingApplication: pickSettingApplication(payload),
        turnSettings: pickTurnSettings(payload),
        runningTurnId: pickString(payload, 'runningTurnId'),
        modelHarnessLocked: pickBoolean(payload, 'modelHarnessLocked'),
        claudeConnectorAvailability: readClaudeConnectorAvailability(
          payload.claudeConnectorAvailability,
        ),
        model: pickString(payload, 'model'),
        availableModels: pickModelCatalog(payload),
        providerAvailability: pickProviderAvailability(payload),
        ...(payload.pluginSelectionsDetail !== undefined
          ? { pluginSelectionsDetail: pickPluginSelectionsDetail(payload) }
          : {}),
        ...(payload.deferredToolsAllowed !== undefined
          ? {
              deferredToolsAllowed: pickBoolean(
                payload,
                'deferredToolsAllowed',
              ),
            }
          : {}),
        ...(payload.pendingQuestions !== undefined
          ? { pendingQuestions: parsePendingQuestions(payload) }
          : {}),
      };
      return {
        ...state,
        standaloneChats: upsertById(state.standaloneChats, next),
      };
    }
    case 'script_descriptor': {
      const next: RemoteControlScriptDescriptorEntity = {
        localId: entity.localId,
        name: pickString(payload, 'name') ?? entity.localId,
        scriptKey: pickString(payload, 'scriptKey'),
        scriptName: pickString(payload, 'scriptName'),
        target: pickScriptTarget(payload),
        repoId: pickString(payload, 'repoId'),
        repoName: pickString(payload, 'repoName'),
        source: pickString(payload, 'source'),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        lifecycle: pickScriptLifecycle(payload),
        command: pickString(payload, 'command'),
        runDisabled: pickBoolean(payload, 'runDisabled'),
      };
      return {
        ...state,
        scriptDescriptors: upsertByParentScopedId(
          state.scriptDescriptors,
          next,
        ),
      };
    }
    case 'script_run': {
      const next: RemoteControlScriptRunEntity = {
        localId: entity.localId,
        name: pickString(payload, 'name') ?? entity.localId,
        scriptKey: pickString(payload, 'scriptKey'),
        scriptName: pickString(payload, 'scriptName'),
        target: pickScriptTarget(payload),
        repoId: pickString(payload, 'repoId'),
        repoName: pickString(payload, 'repoName'),
        status: pickRunStatus(payload),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        startedAt: pickString(payload, 'startedAt'),
        finishedAt: pickString(payload, 'finishedAt'),
        outputTail:
          pickString(payload, 'outputTail') ?? pickString(payload, 'logTail'),
        durationMs: pickNumber(payload, 'durationMs'),
        exitCode: pickNumber(payload, 'exitCode'),
        lifecycle: pickScriptLifecycle(payload),
        command: pickString(payload, 'command'),
        timedOut: pickBoolean(payload, 'timedOut'),
        cancelable: pickBoolean(payload, 'cancelable'),
        startError: pickString(payload, 'startError'),
      };
      return {
        ...state,
        scriptRuns: upsertByParentScopedId(state.scriptRuns, next),
      };
    }
    case 'hook_descriptor': {
      const next: RemoteControlHookDescriptorEntity = {
        localId: entity.localId,
        name: pickString(payload, 'name') ?? entity.localId,
        triggerName: pickString(payload, 'triggerName'),
        hookKey: pickString(payload, 'hookKey'),
        target: pickScriptTarget(payload),
        repoId: pickString(payload, 'repoId'),
        repoName: pickString(payload, 'repoName'),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        paused: pickBoolean(payload, 'paused'),
        runDisabled: pickBoolean(payload, 'runDisabled'),
        runDisabledReason: pickString(payload, 'runDisabledReason'),
      };
      return {
        ...state,
        hookDescriptors: upsertByParentScopedId(state.hookDescriptors, next),
      };
    }
    case 'hook_run': {
      const next: RemoteControlHookRunEntity = {
        localId: entity.localId,
        name: pickString(payload, 'name') ?? entity.localId,
        hookKey: pickString(payload, 'hookKey'),
        triggerName: pickString(payload, 'triggerName'),
        target: pickScriptTarget(payload),
        repoId: pickString(payload, 'repoId'),
        repoName: pickString(payload, 'repoName'),
        status: pickRunStatus(payload),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        startedAt: pickString(payload, 'startedAt'),
        finishedAt: pickString(payload, 'finishedAt'),
        outputTail: pickString(payload, 'outputTail'),
        durationMs: pickNumber(payload, 'durationMs'),
        exitCode: pickNumber(payload, 'exitCode'),
      };
      return {
        ...state,
        hookRuns: upsertByParentScopedId(state.hookRuns, next),
      };
    }
    case 'plan': {
      const stepsRaw = Array.isArray(payload.steps) ? payload.steps : [];
      const steps: Array<{ id: string; label: string; status: string }> = [];
      for (const step of stepsRaw) {
        if (!isObject(step)) continue;
        const id = pickString(step, 'id');
        const label = pickString(step, 'label');
        const status = pickString(step, 'status');
        if (id && label && status) steps.push({ id, label, status });
      }
      const next: RemoteControlPlanEntity = {
        localId: entity.localId,
        title: pickString(payload, 'title') ?? 'Untitled plan',
        status: pickString(payload, 'status') ?? 'unknown',
        source: pickString(payload, 'source'),
        sourceFilePath: pickString(payload, 'sourceFilePath'),
        content: pickString(payload, 'content') ?? pickString(payload, 'body'),
        reviewStatus: pickString(payload, 'reviewStatus'),
        approvedAt: pickString(payload, 'approvedAt') ?? null,
        dismissedAt: pickString(payload, 'dismissedAt') ?? null,
        hidden: pickBoolean(payload, 'hidden'),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        steps: steps.length > 0 ? steps : undefined,
        latestRevisionNumber: pickNumber(payload, 'latestRevisionNumber'),
        revisionNumber:
          pickNumber(payload, 'revisionNumber') ??
          pickNumber(payload, 'latestRevisionNumber'),
      };
      return { ...state, plans: upsertByParentScopedId(state.plans, next) };
    }
    case 'pipeline': {
      const next: RemoteControlPipelineDescriptorEntity = {
        localId: entity.localId,
        pipelineId: pickString(payload, 'pipelineId'),
        name: pickString(payload, 'name') ?? entity.localId,
        ...projectRemoteControlPipelineMetadata(payload),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
      };
      return {
        ...state,
        pipelines: upsertByParentScopedId(state.pipelines, next),
      };
    }
    case 'pipeline_run': {
      const jobs = projectRemoteControlPipelineRunJobs(payload);
      const statusReasons =
        projectRemoteControlPipelineRunStatusReasons(payload);
      const pendingPauses = projectRemoteControlPipelinePendingPauses(payload);
      const ownerKind = projectRemoteControlPipelineOwnerKind(payload);
      const next: RemoteControlPipelineRunEntity = {
        localId: entity.localId,
        survival: projectRemoteControlPipelineSurvival(payload),
        pausedAt: pickString(payload, 'pausedAt'),
        ...(ownerKind ? { ownerKind } : {}),
        ...(pickString(payload, 'commandId')
          ? { commandId: pickString(payload, 'commandId') }
          : {}),
        pipelineId: pickString(payload, 'pipelineId'),
        pipelineLocalId: pickString(payload, 'pipelineLocalId'),
        pipelineName:
          pickString(payload, 'pipelineName') ??
          pickString(payload, 'name') ??
          entity.localId,
        status: pickRunStatus(payload),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        startedAt: pickString(payload, 'startedAt'),
        finishedAt: pickString(payload, 'finishedAt'),
        parentExecutionId: pickString(payload, 'parentExecutionId'),
        hidden: pickBoolean(payload, 'hidden'),
        truncated: pickBoolean(payload, 'truncated'),
        outputTail: pickString(payload, 'outputTail'),
        triggerSource: pickPipelineTriggerSource(payload),
        progress: pickPipelineProgress(payload),
        ...(statusReasons !== undefined ? { statusReasons } : {}),
        ...(pendingPauses !== undefined ? { pendingPauses } : {}),
        ...(jobs !== undefined ? { jobs } : {}),
      };
      return {
        ...state,
        pipelineRuns: upsertByParentScopedId(state.pipelineRuns, next),
      };
    }
    case 'changed_files': {
      const uncommitted = parseChangedFileList(payload.uncommitted);
      const committed = parseChangedFileList(payload.committed);
      const notices = parseChangedFilesNotices(payload.notices);
      const page = parseChangedFilesPage(payload.page);
      const worktreeLocalId =
        pickString(payload, 'worktreeLocalId') ??
        parentLocalId ??
        entity.localId;
      const next: RemoteControlChangedFilesEntity = {
        localId: entity.localId,
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId,
        uncommitted,
        committed,
        ...(notices.length > 0 ? { notices } : {}),
        ...(page === undefined ? {} : { page }),
      };
      return {
        ...state,
        changedFiles: {
          ...state.changedFiles,
          [worktreeLocalId]: keepLoadedChangedFilesPages(
            state.changedFiles[worktreeLocalId],
            next,
          ),
        },
      };
    }
    case 'diff_snapshot': {
      const filePath = pickString(payload, 'filePath') ?? entity.localId;
      const rangeLabel = pickString(payload, 'rangeLabel') ?? '';
      const worktreeLocalId =
        pickString(payload, 'worktreeLocalId') ??
        worktreeIdFromEntityParent(payload, parentLocalId);
      const next: RemoteControlDiffSnapshotEntity = {
        filePath,
        repoId: pickString(payload, 'repoId'),
        patch: pickString(payload, 'patch') ?? '',
        rangeLabel,
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId,
      };
      const cacheKey = diffSnapshotCacheKey({
        worktreeLocalId,
        repoId: next.repoId,
        filePath,
        rangeLabel: rangeLabel.length > 0 ? rangeLabel : undefined,
      });
      return {
        ...state,
        diffSnapshots: { ...state.diffSnapshots, [cacheKey]: next },
      };
    }
    case 'chat_summary': {
      const chatId = pickString(payload, 'chatId') ?? entity.localId;
      const pendingQuestions = parsePendingQuestions(payload);
      const waitingDelegationIds = pickWaitingDelegationIds(payload);
      const planReview = pickPlanReview(payload);
      const forkContext = pickForkContext(payload);
      const next: RemoteControlChatSummaryEntity = {
        localId: entity.localId,
        chatId,
        scope: pickChatScope(payload),
        ...(waitingDelegationIds === undefined ? {} : { waitingDelegationIds }),
        queuedMessages: pickQueuedMessages(payload),
        inputDelivery: parseInputDeliveryViews(payload.inputDelivery),
        steeringCapabilities: parseSteeringCapabilities(
          payload.steeringCapabilities,
        ),
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        title: pickString(payload, 'title') ?? 'Untitled chat',
        customTitle: pickString(payload, 'customTitle'),
        description: pickString(payload, 'description'),
        order: pickNumber(payload, 'order'),
        createdAt: pickString(payload, 'createdAt'),
        lastMessageAt: pickString(payload, 'lastMessageAt'),
        messageCount: pickNumber(payload, 'messageCount'),
        modelLabel: pickString(payload, 'modelLabel'),
        ...(pickString(payload, 'modelSelectionMode') === 'auto'
          ? { modelSelectionMode: 'auto' as const }
          : {}),
        ...(pickBoolean(payload, 'modelRoutingSupported') === true
          ? { modelRoutingSupported: true as const }
          : {}),
        providerType: pickString(payload, 'providerType'),
        executionHarness: pickExecutionHarness(payload),
        modelHarnessLocked: pickBoolean(payload, 'modelHarnessLocked'),
        claudeConnectorAvailability: readClaudeConnectorAvailability(
          payload.claudeConnectorAvailability,
        ),
        selectedRepoId: pickString(payload, 'selectedRepoId'),
        active: pickBoolean(payload, 'active'),
        turnActive: pickBoolean(payload, 'turnActive'),
        hasUnread: pickBoolean(payload, 'hasUnread'),
        lastMessageRole: pickLastMessageRole(payload),
        lastTurnEnd: pickTurnEnd(payload),
        awaitingApproval: pickBoolean(payload, 'awaitingApproval'),
        turnElapsedMs: pickNumber(payload, 'turnElapsedMs'),
        settingApplication: pickSettingApplication(payload),
        turnSettings: pickTurnSettings(payload),
        backgroundTasks: pickNumber(payload, 'backgroundTasks'),
        backgroundDelegations: pickNumber(payload, 'backgroundDelegations'),
        usageLimit: pickUsageLimit(payload),
        usage: pickReportedUsage(payload),
        planMode: pickBoolean(payload, 'planMode'),
        ...(planReview !== undefined ? { planReview } : {}),
        planExitPending: pickBoolean(payload, 'planExitPending'),
        ...(forkContext !== undefined ? { forkContext } : {}),
        thinkingLevel: pickThinkingLevel(payload, 'thinkingLevel'),
        fastMode: pickBoolean(payload, 'fastMode'),
        speed: pickCodexSpeed(payload, 'speed'),
        model: pickString(payload, 'model'),
        pluginSelections: pickSummaryPluginSelections(payload),
        pluginSelectionsDetail: pickPluginSelectionsDetail(payload),
        pluginSelectionsUnread:
          payload.pluginSelectionsUnread === true ? true : undefined,
        deferredToolsAllowed: pickBoolean(payload, 'deferredToolsAllowed'),
        providerAvailability: pickProviderAvailability(payload),
        availableModels: pickModelCatalog(payload),
        chatTurnGroups: pickChatTurnGroups(payload),
        ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
      };
      return {
        ...state,
        chatSummaries: upsertChatSummary(state.chatSummaries, next),
      };
    }
    case 'app_advisor_item_groups':
      return {
        ...state,
        appAdvisorItemGroups: readProjectedSidebarItemGroups(payload.groups),
      };
    case 'app_advisor_chat': {
      const chatId = pickString(payload, 'chatId') ?? entity.localId;
      const pendingQuestions = parsePendingQuestions(payload);
      const waitingDelegationIds = pickWaitingDelegationIds(payload);
      const workEntryId = pickString(payload, 'workEntryId');
      const workEntryTitle = pickString(payload, 'workEntryTitle');
      const workEntryCreatedAt = pickString(payload, 'workEntryCreatedAt');
      const workEntryLastMessageAt = pickString(
        payload,
        'workEntryLastMessageAt',
      );
      const workEntryOrder = pickNumber(payload, 'workEntryOrder');
      const next: RemoteControlAppAdvisorChatSummary = {
        localId: entity.localId,
        chatId,
        ...(workEntryId !== undefined ? { workEntryId } : {}),
        ...(workEntryTitle !== undefined ? { workEntryTitle } : {}),
        ...(workEntryCreatedAt !== undefined ? { workEntryCreatedAt } : {}),
        ...(workEntryLastMessageAt !== undefined
          ? { workEntryLastMessageAt }
          : {}),
        ...(workEntryOrder !== undefined ? { workEntryOrder } : {}),
        ...(waitingDelegationIds === undefined ? {} : { waitingDelegationIds }),
        queuedMessages: pickQueuedMessages(payload),
        inputDelivery: parseInputDeliveryViews(payload.inputDelivery),
        steeringCapabilities: parseSteeringCapabilities(
          payload.steeringCapabilities,
        ),
        title: pickString(payload, 'title') ?? 'Untitled chat',
        customTitle: pickString(payload, 'customTitle'),
        description: pickString(payload, 'description'),
        order: pickNumber(payload, 'order'),
        createdAt: pickString(payload, 'createdAt'),
        lastMessageAt: pickString(payload, 'lastMessageAt'),
        messageCount: pickNumber(payload, 'messageCount'),
        modelLabel: pickString(payload, 'modelLabel'),
        providerType: pickString(payload, 'providerType'),
        executionHarness: pickExecutionHarness(payload),
        modelHarnessLocked: pickBoolean(payload, 'modelHarnessLocked'),
        claudeConnectorAvailability: readClaudeConnectorAvailability(
          payload.claudeConnectorAvailability,
        ),
        active: pickBoolean(payload, 'active'),
        desktopCurrent: pickBoolean(payload, 'desktopCurrent'),
        hasUnread: pickBoolean(payload, 'hasUnread'),
        turnActive: pickBoolean(payload, 'turnActive'),
        turnElapsedMs: pickNumber(payload, 'turnElapsedMs'),
        usageLimit: pickUsageLimit(payload),
        usage: pickReportedUsage(payload),
        armedWatcherCount: pickNumber(payload, 'armedWatcherCount'),
        planMode: pickBoolean(payload, 'planMode'),
        thinkingLevel: pickThinkingLevel(payload, 'thinkingLevel'),
        fastMode: pickBoolean(payload, 'fastMode'),
        speed: pickCodexSpeed(payload, 'speed'),
        model: pickString(payload, 'model'),
        pluginSelections: pickSummaryPluginSelections(payload),
        pluginSelectionsDetail: pickPluginSelectionsDetail(payload),
        pluginSelectionsUnread:
          payload.pluginSelectionsUnread === true ? true : undefined,
        deferredToolsAllowed: pickBoolean(payload, 'deferredToolsAllowed'),
        providerAvailability: pickProviderAvailability(payload),
        availableModels: pickModelCatalog(payload),
        chatTurnGroups: pickChatTurnGroups(payload),
        ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
      };
      return {
        ...state,
        appAdvisorChats: upsertAppAdvisorChat(state.appAdvisorChats, next),
      };
    }
    case 'watcher': {
      const next = parseRemoteControlWatcher(payload);
      if (!next || next.id !== entity.localId) return state;
      return {
        ...state,
        watchers: [
          ...(state.watchers ?? []).filter((row) => row.id !== next.id),
          next,
        ],
      };
    }
    case 'background_process': {
      const next = parseRemoteControlBackgroundProcess(payload, entity.localId);
      if (!next) return state;
      return {
        ...state,
        backgroundProcesses: upsertByParentScopedId(
          state.backgroundProcesses,
          next,
        ),
      };
    }
    case 'chat_todo': {
      const workspaceLocalId = pickString(payload, 'workspaceLocalId');
      const worktreeLocalId = pickString(payload, 'worktreeLocalId');
      const chatId = pickString(payload, 'chatId');
      if (!workspaceLocalId || !worktreeLocalId || !chatId) return state;
      const next: RemoteControlChatTodoProjection = {
        localId: entity.localId,
        workspaceLocalId,
        worktreeLocalId,
        chatId,
        items: parseRemoteControlTodoItems(payload.items),
      };
      return { ...state, todoLists: upsertTodoList(state.todoLists, next) };
    }
    case 'terminal_session': {
      const terminalLocalId =
        pickString(payload, 'terminalLocalId') ?? entity.localId;
      const next: RemoteControlTerminalSessionEntity = {
        localId: entity.localId,
        terminalLocalId,
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
        title: pickString(payload, 'title'),
        cwd: pickString(payload, 'cwd'),
        running: pickBoolean(payload, 'running'),
        exited: pickBoolean(payload, 'exited'),
        exitCode: pickNumber(payload, 'exitCode') ?? null,
        signal: pickString(payload, 'signal') ?? null,
        buffer: pickString(payload, 'buffer'),
      };
      const buffer = next.buffer;
      const terminalBuffers =
        typeof buffer === 'string'
          ? { ...state.terminalBuffers, [terminalLocalId]: buffer }
          : state.terminalBuffers;
      return {
        ...state,
        terminalSessions: upsertById(state.terminalSessions, next),
        terminalBuffers,
      };
    }
    case 'pr_status': {
      const worktreeLocalId =
        pickString(payload, 'worktreeLocalId') ??
        worktreeIdFromEntityParent(payload, parentLocalId) ??
        entity.localId;
      const next: RemoteControlPrStatusEntity = {
        localId: entity.localId,
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId,
        number: pickNumber(payload, 'number') ?? null,
        url: pickString(payload, 'url'),
        state: pickString(payload, 'state'),
        baseBranch: pickString(payload, 'baseBranch'),
        headBranch: pickString(payload, 'headBranch'),
        title: pickString(payload, 'title'),
        checkStatus: pickCheckStatus(payload),
        checkDetails: pickPrCheckDetails(payload),
        reviewStatus: pickPrReviewStatus(payload),
        hasConflicts: pickBoolean(payload, 'hasConflicts'),
        commentCount: pickNumber(payload, 'commentCount'),
        updatedAt: pickString(payload, 'updatedAt'),
        creationPhase: pickPrCreationPhase(payload),
        labels: pickPrLabels(payload),
        ...readPullRequestActivity(payload, pickNumber(payload, 'number')),
        mergeReady: pickBoolean(payload, 'mergeReady'),
        repos: pickPrRepos(payload),
        creationProgress: pickPrCreationProgress(payload),
      };
      return {
        ...state,
        prStatuses: { ...state.prStatuses, [worktreeLocalId]: next },
      };
    }
    case 'file_root': {
      const next: RemoteControlFileRootEntity = {
        localId: entity.localId,
        label: pickString(payload, 'label') ?? entity.localId,
        rootKind: pickFileRootKind(payload),
        absolutePath: pickString(payload, 'absolutePath') ?? '',
        workspaceLocalId: pickString(payload, 'workspaceLocalId'),
        worktreeLocalId:
          pickString(payload, 'worktreeLocalId') ??
          worktreeIdFromEntityParent(payload, parentLocalId),
      };
      return { ...state, fileRoots: upsertFileRoot(state.fileRoots, next) };
    }
    case 'file_tree': {
      const fileRootLocalId =
        pickString(payload, 'fileRootLocalId') ?? parentLocalId ?? '';
      const rawFilePath = payload.filePath ?? payload.dirPath;
      const dirPath = typeof rawFilePath === 'string' ? rawFilePath : '';
      if (fileRootLocalId === '' && dirPath === '') {
        return state;
      }
      const cacheKey = fileRootLocalId
        ? `${fileRootLocalId}:${dirPath}`
        : entity.localId;
      const tree = Array.isArray(payload.tree)
        ? payload.tree
            .map((node) =>
              isObject(node)
                ? {
                    name: pickString(node, 'name') ?? '',
                    isDir: pickBoolean(node, 'isDir') === true,
                    ...(pickString(node, 'relativePath') === undefined
                      ? {}
                      : { relativePath: pickString(node, 'relativePath') }),
                  }
                : null,
            )
            .filter(
              (node): node is RemoteControlFileTreeNode =>
                node !== null && node.name.length > 0,
            )
        : [];
      const workspaceLocalId = pickString(payload, 'workspaceLocalId');
      const worktreeLocalId = pickString(payload, 'worktreeLocalId');
      const scopeKey = JSON.stringify([workspaceLocalId, worktreeLocalId]);
      return {
        ...state,
        fileTree: { ...state.fileTree, [cacheKey]: tree },
        ...(workspaceLocalId && worktreeLocalId
          ? {
              fileTreeByScope: {
                ...state.fileTreeByScope,
                [scopeKey]: {
                  ...state.fileTreeByScope?.[scopeKey],
                  [cacheKey]: tree,
                },
              },
            }
          : {}),
      };
    }
    case 'file_preview': {
      const fileRootLocalId =
        pickString(payload, 'fileRootLocalId') ?? parentLocalId ?? '';
      const relativePath =
        pickString(payload, 'relativePath') ??
        pickString(payload, 'filePath') ??
        pickString(payload, 'absolutePath') ??
        entity.localId;
      const next: RemoteControlFilePreviewEntity = {
        fileRootLocalId,
        relativePath,
        contents: pickString(payload, 'contents') ?? '',
        truncated: pickBoolean(payload, 'truncated') === true,
        modifiedAtMs: pickNumber(payload, 'modifiedAtMs'),
        unsupported: pickBoolean(payload, 'unsupported'),
        diffMode: pickDiffMode(payload),
      };
      const cacheKey = fileRootLocalId
        ? `${fileRootLocalId}:${relativePath}`
        : relativePath;
      return {
        ...state,
        filePreviews: { ...state.filePreviews, [cacheKey]: next },
      };
    }
    default:
      return state;
  }
}

function parseChangedFileList(value: unknown): RemoteControlChangedFileEntry[] {
  if (!Array.isArray(value)) return [];
  const out: RemoteControlChangedFileEntry[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const filePath = pickString(entry, 'filePath');
    const status = pickString(entry, 'status') ?? 'modified';
    if (filePath) {
      const repoId = pickString(entry, 'repoId');
      const repoName = pickString(entry, 'repoName');
      out.push({
        filePath,
        status,
        ...(repoId ? { repoId } : {}),
        ...(repoName ? { repoName } : {}),
        insertions: pickNumber(entry, 'insertions'),
        deletions: pickNumber(entry, 'deletions'),
        previousPath:
          pickString(entry, 'previousPath') ?? pickString(entry, 'renamedFrom'),
      });
    }
  }
  return out;
}

function parseChangedFilesNotices(
  value: unknown,
): RemoteControlChangedFilesNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: RemoteControlChangedFilesNotice[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const kind = pickString(entry, 'kind');
    if (
      kind !== 'truncated' &&
      kind !== 'base_unavailable' &&
      kind !== 'unavailable' &&
      kind !== 'sleeping'
    ) {
      continue;
    }
    if (
      (Object.prototype.hasOwnProperty.call(entry, 'repoId') &&
        typeof entry.repoId !== 'string') ||
      (Object.prototype.hasOwnProperty.call(entry, 'repoName') &&
        typeof entry.repoName !== 'string')
    ) {
      continue;
    }
    const repoId = pickString(entry, 'repoId');
    const repoName = pickString(entry, 'repoName');
    notices.push({
      kind,
      ...(repoId === undefined ? {} : { repoId }),
      ...(repoName === undefined ? {} : { repoName }),
    });
  }
  return notices;
}

function parseChangedFilesGroupPage(
  value: unknown,
): RemoteControlChangedFilesGroupPage | undefined {
  if (
    !isObject(value) ||
    typeof value.total !== 'number' ||
    !Number.isInteger(value.total) ||
    value.total < 0 ||
    (Object.prototype.hasOwnProperty.call(value, 'nextCursor') &&
      typeof value.nextCursor !== 'string')
  ) {
    return undefined;
  }
  return {
    total: value.total,
    ...(typeof value.nextCursor === 'string'
      ? { nextCursor: value.nextCursor }
      : {}),
  };
}

function parseChangedFilesPage(
  value: unknown,
): RemoteControlChangedFilesEntity['page'] | undefined {
  if (!isObject(value)) return undefined;
  const revision = pickString(value, 'revision');
  const uncommitted = parseChangedFilesGroupPage(value.uncommitted);
  const committed = parseChangedFilesGroupPage(value.committed);
  if (!revision || !uncommitted || !committed) return undefined;
  return { revision, uncommitted, committed };
}

function clearSnapshotScope(
  state: RemoteControlSessionShellState,
  scope: string | undefined,
  target: Record<string, unknown> | undefined,
): RemoteControlSessionShellState {
  if (!scope) {
    return {
      ...state,
      providerUsage: undefined,
      workspaces: [],
      worktrees: [],
      standaloneChats: [],
      chatSummaries: [],
      todoLists: [],
      backgroundProcesses: [],
      watchers: [],
    };
  }
  if (scope === 'overview') {
    return {
      ...state,
      providerUsage: undefined,
      workspaces: [],
      worktrees: [],
      standaloneChats: [],
    };
  }
  if (scope === 'app_advisor') {
    const targetChat = pickString(target, 'chatLocalId');
    return {
      ...state,
      watchers: (state.watchers ?? []).filter(
        (row) =>
          row.projectId !== APP_ADVISOR_PROJECT_ID ||
          (targetChat !== undefined && row.chatId !== targetChat),
      ),
      appAdvisorItemGroups: targetChat ? state.appAdvisorItemGroups : [],
      appAdvisorChats: targetChat
        ? (state.appAdvisorChats ?? []).filter(
            (summary) => summary.chatId !== targetChat,
          )
        : [],
    };
  }
  const targetWorktree = pickString(target, 'worktreeLocalId');
  const targetWorkspace = pickString(target, 'workspaceLocalId');
  const targetChat = pickString(target, 'chatLocalId');
  if (targetWorktree === undefined) {
    switch (scope) {
      case 'worktree_actions':
        return {
          ...state,
          scriptDescriptors: [],
          scriptRuns: [],
          pipelines: [],
          pipelineRuns: [],
        };
      case 'worktree_chat_summaries':
        return {
          ...state,
          chatSummaries: state.chatSummaries.filter(
            (summary) => summary.scope !== 'worktree',
          ),
        };
      case 'scripts':
        return { ...state, scriptDescriptors: [], scriptRuns: [] };
      case 'hooks':
        return { ...state, hookDescriptors: [], hookRuns: [] };
      case 'plans':
        return { ...state, plans: [] };
      case 'pipelines':
        return { ...state, pipelines: [], pipelineRuns: [] };
      case 'diff':
        return { ...state, diffSnapshots: {}, changedFiles: {} };
      case 'pr':
        return { ...state, prStatuses: {} };
      case 'files':
        return {
          ...state,
          fileRoots: [],
          fileTree: {},
          fileTreeByScope: {},
          filePreviews: {},
        };
      default:
        return state;
    }
  }
  const inTarget = (row: {
    workspaceLocalId?: string;
    worktreeLocalId?: string;
  }): boolean =>
    row.worktreeLocalId === targetWorktree &&
    (targetWorkspace === undefined ||
      row.workspaceLocalId === undefined ||
      row.workspaceLocalId === targetWorkspace);
  const keepRows = <
    T extends {
      workspaceLocalId?: string;
      worktreeLocalId?: string;
    },
  >(
    rows: T[],
  ): T[] => rows.filter((row) => !inTarget(row));
  const keepTodoRows = (
    rows: RemoteControlChatTodoProjection[],
  ): RemoteControlChatTodoProjection[] =>
    rows.filter(
      (row) =>
        row.worktreeLocalId !== targetWorktree ||
        (targetWorkspace !== undefined &&
          row.workspaceLocalId !== targetWorkspace),
    );
  const keepRecord = <T extends { worktreeLocalId?: string }>(
    record: Record<string, T>,
  ): Record<string, T> =>
    Object.fromEntries(
      Object.entries(record).filter(([, value]) => !inTarget(value)),
    );
  switch (scope) {
    case 'worktree_actions':
      return {
        ...state,
        scriptDescriptors: keepRows(state.scriptDescriptors),
        scriptRuns: keepRows(state.scriptRuns),
        pipelines: keepRows(state.pipelines),
        pipelineRuns: keepRows(state.pipelineRuns),
      };
    case 'worktree':
      return {
        ...state,
        todoLists: keepTodoRows(state.todoLists),
        backgroundProcesses: keepRows(state.backgroundProcesses),
        watchers: (state.watchers ?? []).filter(
          (row) =>
            row.worktreeId !== targetWorktree ||
            (targetWorkspace !== undefined &&
              row.projectId !== targetWorkspace),
        ),
      };
    case 'chat':
      return {
        ...state,
        watchers: (state.watchers ?? []).filter(
          (row) =>
            (targetChat !== undefined && row.chatId !== targetChat) ||
            row.worktreeId !== targetWorktree ||
            (targetWorkspace !== undefined &&
              row.projectId !== targetWorkspace),
        ),
        todoLists: state.todoLists.filter(
          (row) =>
            row.chatId !== targetChat ||
            row.worktreeLocalId !== targetWorktree ||
            (targetWorkspace !== undefined &&
              row.workspaceLocalId !== targetWorkspace),
        ),
      };
    case 'scripts':
      return {
        ...state,
        scriptDescriptors: keepRows(state.scriptDescriptors),
        scriptRuns: keepRows(state.scriptRuns),
      };
    case 'hooks':
      return {
        ...state,
        hookDescriptors: keepRows(state.hookDescriptors),
        hookRuns: keepRows(state.hookRuns),
      };
    case 'plans':
      return { ...state, plans: keepRows(state.plans) };
    case 'pipelines':
      return {
        ...state,
        pipelines: keepRows(state.pipelines),
        pipelineRuns: keepRows(state.pipelineRuns),
      };
    case 'diff':
      return {
        ...state,
        diffSnapshots: keepRecord(state.diffSnapshots),
        changedFiles: keepRecord(state.changedFiles),
      };
    case 'pr':
      return { ...state, prStatuses: keepRecord(state.prStatuses) };
    case 'files': {
      const removedRoots = state.fileRoots.filter((root) => inTarget(root));
      const removedRootIds = new Set(removedRoots.map((root) => root.localId));
      const removedRootPaths = removedRoots
        .map((root) => root.absolutePath)
        .filter((rootPath) => rootPath.length > 0);
      const underRemovedRoot = (dirPath: string): boolean =>
        removedRootPaths.some(
          (rootPath) =>
            dirPath === rootPath ||
            dirPath.startsWith(`${rootPath}/`) ||
            dirPath.startsWith(`${rootPath}\\`),
        );
      return {
        ...state,
        fileRoots: keepRows(state.fileRoots),
        fileTree: Object.fromEntries(
          Object.entries(state.fileTree).filter(
            ([dirPath]) => !underRemovedRoot(dirPath),
          ),
        ),
        filePreviews: Object.fromEntries(
          Object.entries(state.filePreviews).filter(
            ([, preview]) => !removedRootIds.has(preview.fileRootLocalId),
          ),
        ),
      };
    }
    default:
      return state;
  }
}

function placeArrivedStandaloneChats(
  previous: readonly RemoteControlStandaloneChatEntity[],
  current: RemoteControlStandaloneChatEntity[],
): RemoteControlStandaloneChatEntity[] {
  const known = new Set(previous.map((chat) => chat.localId));
  const arrived = current.filter((chat) => !known.has(chat.localId));
  if (arrived.length === 0) return current;
  const placed = current.filter((chat) => known.has(chat.localId));
  let leading = 0;
  for (const chat of arrived) {
    const activity = chat.lastMessageAt;
    if (activity === undefined) {
      placed.splice(leading, 0, chat);
      leading += 1;
      continue;
    }
    const index = placed.findIndex(
      (other, position) =>
        position >= leading &&
        other.lastMessageAt !== undefined &&
        other.lastMessageAt < activity,
    );
    placed.splice(index === -1 ? placed.length : index, 0, chat);
  }
  return placed;
}

function worktreeComposerCache(
  worktrees: readonly RemoteControlWorktreeEntity[],
): Map<string, RemoteControlWorktreeEntity> {
  return new Map(
    worktrees.map((worktree) => [
      JSON.stringify([worktree.workspaceLocalId, worktree.localId]),
      worktree,
    ]),
  );
}

function retainWorktreeComposerControls(
  payload: Record<string, unknown>,
  previous: RemoteControlWorktreeEntity | undefined,
): Record<string, unknown> {
  if (!previous) return payload;
  return {
    availableModels: previous.availableModels,
    providerAvailability: previous.providerAvailability,
    modelRoutingSupported: previous.modelRoutingSupported,
    ...payload,
  };
}

export function applyRemoteControlStatePayload(
  state: RemoteControlSessionShellState,
  payload: unknown,
  mode: 'snapshot' | 'delta',
): RemoteControlSessionShellState {
  const obj = isObject(payload) ? payload : undefined;
  const scope = pickString(obj, 'scope');
  const entitiesRaw = obj && Array.isArray(obj.entities) ? obj.entities : [];
  const removedRaw = obj && Array.isArray(obj.removed) ? obj.removed : [];
  const setupFailureRaw =
    obj && isObject(obj.worktreeSetupFailure)
      ? obj.worktreeSetupFailure
      : undefined;

  const composerCache =
    mode === 'snapshot' && scope === 'overview'
      ? worktreeComposerCache(state.worktrees)
      : undefined;
  const snapshotTarget = obj && isObject(obj.target) ? obj.target : undefined;
  let next =
    mode === 'snapshot'
      ? clearSnapshotScope(state, scope, snapshotTarget)
      : state;
  if (
    mode === 'snapshot' &&
    scope === 'overview' &&
    obj?.chatSummariesComplete === true
  ) {
    next = {
      ...next,
      chatSummaries: next.chatSummaries.filter(
        (chat) => chat.scope !== 'worktree',
      ),
    };
  }
  if (mode === 'snapshot' && (scope === undefined || scope === 'overview')) {
    next = { ...next, refreshing: false };
  }
  if (mode === 'delta') {
    for (const raw of removedRaw) {
      if (!isObject(raw)) continue;
      const entityType = pickString(raw, 'entityType');
      const localId = pickString(raw, 'localId');
      if (!entityType || !localId) continue;
      next = removeEntityReference(next, {
        entityType,
        localId,
        parentLocalId: pickString(raw, 'parentLocalId'),
      });
    }
  }
  for (const raw of entitiesRaw) {
    if (!isObject(raw)) continue;
    const entityType = pickString(raw, 'entityType') ?? pickString(raw, 'type');
    const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
    if (!entityType || !localId) continue;
    let entityPayload = raw.payload ?? raw;
    if (composerCache && entityType === 'worktree' && isObject(entityPayload)) {
      const workspaceId =
        pickString(entityPayload, 'workspaceLocalId') ??
        pickString(raw, 'parentLocalId') ??
        '';
      entityPayload = retainWorktreeComposerControls(
        entityPayload,
        composerCache.get(JSON.stringify([workspaceId, localId])),
      );
    }
    if (
      mode === 'snapshot' &&
      entityType === 'standalone_chat' &&
      isObject(entityPayload)
    ) {
      const projectId =
        pickString(entityPayload, 'projectLocalId') ??
        pickString(raw, 'parentLocalId');
      const entryId = pickString(entityPayload, 'workEntryId');
      const previous = state.standaloneChats.find(
        (chat) =>
          chat.localId === localId &&
          chat.projectLocalId === projectId &&
          (entryId === undefined || chat.workEntryId === entryId),
      );
      if (previous) {
        entityPayload = {
          ...(entityPayload.usage === undefined
            ? { usage: previous.usage }
            : {}),
          ...(entityPayload.inputDelivery === undefined
            ? {
                inputDelivery: previous.inputDelivery,
                steeringCapabilities: previous.steeringCapabilities,
              }
            : {}),
          ...(entityPayload.queuedMessages === undefined
            ? { queuedMessages: previous.queuedMessages }
            : {}),
          ...(entityPayload.waitingDelegationIds === undefined &&
          entityPayload.queuedMessages === undefined
            ? { waitingDelegationIds: previous.waitingDelegationIds }
            : {}),
          ...entityPayload,
        };
      }
    }
    next = applyRemoteControlEntity(next, {
      entityType,
      localId,
      parentLocalId: pickString(raw, 'parentLocalId') ?? null,
      payload: entityPayload,
    });
  }
  if (!(mode === 'snapshot' && (scope === undefined || scope === 'overview'))) {
    next = {
      ...next,
      standaloneChats: placeArrivedStandaloneChats(
        state.standaloneChats,
        next.standaloneChats,
      ),
    };
  }
  if (mode === 'delta' && setupFailureRaw) {
    const workspaceLocalId = pickString(setupFailureRaw, 'workspaceLocalId');
    const worktreeLocalId = pickString(setupFailureRaw, 'worktreeLocalId');
    const error = pickString(setupFailureRaw, 'error');
    if (workspaceLocalId && worktreeLocalId && error) {
      next = {
        ...next,
        worktreeSetupFailure: {
          workspaceLocalId,
          worktreeLocalId,
          error,
        },
      };
    }
  }
  if (mode === 'snapshot' && obj && Array.isArray(obj.chatMessages)) {
    const incoming: RemoteControlChatMessageView[] = [];
    for (const raw of obj.chatMessages) {
      if (!isObject(raw)) continue;
      const message = projectSnapshotChatMessage(raw, obj);
      if (message) {
        const existing = next.chatMessages.find(
          (candidate) =>
            candidate.scope === message.scope &&
            candidate.localChatId === message.localChatId &&
            candidate.localMessageId === message.localMessageId,
        );
        incoming.push(mergeRemoteControlChatMessageView(existing, message));
      }
    }
    incoming.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const standaloneId = pickString(snapshotTarget, 'standaloneChatLocalId');
    const worktreeChatId = pickString(snapshotTarget, 'chatLocalId');
    const workspaceId = pickString(snapshotTarget, 'workspaceLocalId');
    const worktreeId = pickString(snapshotTarget, 'worktreeLocalId');
    const standaloneParent =
      pickString(snapshotTarget, 'projectLocalId') ??
      (next.standaloneChats.filter((chat) => chat.localId === standaloneId)
        .length === 1
        ? next.standaloneChats.find((chat) => chat.localId === standaloneId)
            ?.projectLocalId
        : undefined);
    const loadedKey =
      standaloneId && standaloneParent
        ? JSON.stringify(['standalone', standaloneParent, standaloneId])
        : worktreeChatId && workspaceId && worktreeId
          ? JSON.stringify([
              'worktree',
              workspaceId,
              worktreeId,
              worktreeChatId,
            ])
          : undefined;
    next = {
      ...next,
      ...(loadedKey
        ? {
            loadedChatTranscripts: {
              ...next.loadedChatTranscripts,
              [loadedKey]: true,
            },
          }
        : {}),
      chatMessages: [
        ...filterMessagesForSnapshotReplacement(
          next.chatMessages,
          obj,
          incoming,
        ),
        ...incoming,
      ],
    };
  }
  if (mode === 'snapshot' && scope === 'diff') {
    const changedFiles: Record<string, RemoteControlChangedFilesEntity> = {};
    for (const [worktreeLocalId, entity] of Object.entries(next.changedFiles)) {
      changedFiles[worktreeLocalId] = keepLoadedChangedFilesPages(
        state.changedFiles[worktreeLocalId],
        entity,
      );
    }
    next = { ...next, changedFiles };
  }
  return next;
}

export function hydrateShellStateFromStateResponse(
  previous: RemoteControlSessionShellState,
  response: {
    state:
      | Partial<RemoteControlShellStateWire>
      | {
          entities?: unknown;
          chatMessages?: unknown;
          chatSummaries?: unknown;
        }
      | null
      | undefined;
    refreshing?: boolean;
    connectionStatus?: RemoteControlConnectionStatus;
    scope?: RemoteControlStateScope;
    preserveLazyState?: boolean;
  },
): RemoteControlSessionShellState {
  const preserveOverview =
    response.scope === 'overview' && response.preserveLazyState;
  const base = preserveOverview
    ? previous
    : emptyRemoteControlShellState(
        response.connectionStatus ?? previous.connectionStatus,
      );
  const streaming = response.scope === 'overview' ? base : previous;
  let next: RemoteControlSessionShellState = {
    ...base,
    autoDeleteAttention:
      response.preserveLazyState === false ||
      response.connectionStatus === 'ended'
        ? []
        : previous.autoDeleteAttention,
    w5Recovery:
      response.scope && response.scope !== 'overview'
        ? previous.w5Recovery
        : undefined,
    backgroundService:
      response.scope && response.scope !== 'overview'
        ? previous.backgroundService
        : undefined,
    providerUsage:
      response.scope && response.scope !== 'overview'
        ? previous.providerUsage
        : undefined,
    terminalBuffers: streaming.terminalBuffers,
    terminalSessions: streaming.terminalSessions,
    completedCommandIds: streaming.completedCommandIds,
    completedCommandResults: streaming.completedCommandResults,
    failedCommandErrors: streaming.failedCommandErrors,
    failedCommandRefusals: streaming.failedCommandRefusals,
    worktreeSetupFailure: streaming.worktreeSetupFailure,
    refreshing: response.refreshing === true,
    connectionStatus: response.connectionStatus ?? previous.connectionStatus,
  };

  const fullStateObj = (response.state ?? {}) as Record<string, unknown>;
  const stateObj =
    response.scope === 'overview'
      ? {
          workspaces: fullStateObj.workspaces,
          worktrees: fullStateObj.worktrees,
          standaloneChats: fullStateObj.standaloneChats,
          chatSummaries: fullStateObj.chatSummaries,
          pipelineRuns: fullStateObj.pipelineRuns,
          providerUsage: fullStateObj.providerUsage,
          w5Recovery: fullStateObj.w5Recovery,
          backgroundService: fullStateObj.backgroundService,
          viewMode: fullStateObj.viewMode,
          entities: fullStateObj.entities,
        }
      : fullStateObj;

  if (hasOwn(fullStateObj, 'autoDeleteAttention')) {
    const attention = AutoDeleteAttentionListSchema.safeParse(
      fullStateObj.autoDeleteAttention,
    );
    next.autoDeleteAttention = attention.success ? attention.data : [];
  }
  if (!response.scope || response.scope === 'overview') {
    const recovery = W5RecoveryStatusSchema.safeParse(stateObj.w5Recovery);
    next = {
      ...next,
      w5Recovery: recovery.success
        ? projectRemoteW5Recovery(recovery.data)
        : undefined,
      backgroundService:
        response.connectionStatus === 'ended'
          ? undefined
          : readRemoteBackgroundService(stateObj.backgroundService),
      providerUsage: readRemoteControlProviderUsage(stateObj.providerUsage),
    };
  }
  if (Array.isArray(stateObj.workspaces)) {
    next = {
      ...next,
      workspaces: stateObj.workspaces
        .map((raw) => projectWorkspaceField(raw))
        .filter((w): w is RemoteControlWorkspaceEntity => w !== null),
    };
  }
  if (Array.isArray(stateObj.worktrees)) {
    const composerCache = preserveOverview
      ? worktreeComposerCache(previous.worktrees)
      : undefined;
    next = {
      ...next,
      worktrees: stateObj.worktrees
        .map((raw) => {
          if (!composerCache || !isObject(raw))
            return projectWorktreeField(raw);
          const key = JSON.stringify([
            pickString(raw, 'workspaceLocalId') ?? '',
            pickString(raw, 'localId') ?? pickString(raw, 'id'),
          ]);
          return projectWorktreeField(
            retainWorktreeComposerControls(raw, composerCache.get(key)),
          );
        })
        .filter((w): w is RemoteControlWorktreeEntity => w !== null),
    };
  }
  if (Array.isArray(stateObj.standaloneChats)) {
    const priorStandaloneChats = new Map(
      previous.standaloneChats.map((chat) => [
        `${chat.projectLocalId ?? ''}/${chat.workEntryId ?? ''}/${chat.localId}`,
        chat,
      ]),
    );
    next = {
      ...next,
      standaloneChats: stateObj.standaloneChats
        .map((raw) => {
          const chat = projectStandaloneChatField(raw);
          if (!chat || !isObject(raw)) return chat;
          const prior = priorStandaloneChats.get(
            `${chat.projectLocalId ?? ''}/${chat.workEntryId ?? ''}/${chat.localId}`,
          );
          return {
            ...chat,
            ...(raw.usage === undefined ? { usage: prior?.usage } : {}),
            ...(raw.inputDelivery === undefined
              ? {
                  inputDelivery: prior?.inputDelivery,
                  steeringCapabilities: prior?.steeringCapabilities,
                }
              : {}),
            ...(raw.queuedMessages === undefined
              ? { queuedMessages: prior?.queuedMessages }
              : {}),
            ...(raw.waitingDelegationIds === undefined &&
            raw.queuedMessages === undefined
              ? { waitingDelegationIds: prior?.waitingDelegationIds }
              : {}),
          };
        })
        .filter((c): c is RemoteControlStandaloneChatEntity => c !== null),
    };
  }
  if (Array.isArray(stateObj.scriptDescriptors)) {
    next = {
      ...next,
      scriptDescriptors: stateObj.scriptDescriptors
        .map((raw) => projectScriptDescriptorField(raw))
        .filter((d): d is RemoteControlScriptDescriptorEntity => d !== null),
    };
  }
  if (Array.isArray(stateObj.scriptRuns)) {
    next = {
      ...next,
      scriptRuns: stateObj.scriptRuns
        .map((raw) => projectScriptRunField(raw))
        .filter((r): r is RemoteControlScriptRunEntity => r !== null),
    };
  }
  if (Array.isArray(stateObj.hookDescriptors)) {
    next = {
      ...next,
      hookDescriptors: stateObj.hookDescriptors
        .map((raw) => projectHookDescriptorField(raw))
        .filter((d): d is RemoteControlHookDescriptorEntity => d !== null),
    };
  }
  if (Array.isArray(stateObj.hookRuns)) {
    next = {
      ...next,
      hookRuns: stateObj.hookRuns
        .map((raw) => projectHookRunField(raw))
        .filter((r): r is RemoteControlHookRunEntity => r !== null),
    };
  }
  if (Array.isArray(stateObj.plans)) {
    next = {
      ...next,
      plans: stateObj.plans
        .map((raw) => projectPlanField(raw))
        .filter((p): p is RemoteControlPlanEntity => p !== null),
    };
  }
  if (Array.isArray(stateObj.pipelines)) {
    next = {
      ...next,
      pipelines: stateObj.pipelines
        .map((raw) => projectPipelineDescriptorField(raw))
        .filter((p): p is RemoteControlPipelineDescriptorEntity => p !== null),
    };
  }
  if (Array.isArray(stateObj.pipelineRuns)) {
    next = {
      ...next,
      pipelineRuns: stateObj.pipelineRuns
        .map((raw) => projectPipelineRunField(raw))
        .filter((r): r is RemoteControlPipelineRunEntity => r !== null),
    };
  }
  if (Array.isArray(stateObj.chatSummaries)) {
    next = {
      ...next,
      chatSummaries: stateObj.chatSummaries
        .map((raw) => projectChatSummaryField(raw))
        .filter((c): c is RemoteControlChatSummaryEntity => c !== null),
    };
  }
  if (Array.isArray(stateObj.appAdvisorItemGroups)) {
    next = {
      ...next,
      appAdvisorItemGroups: readProjectedSidebarItemGroups(
        stateObj.appAdvisorItemGroups,
      ),
    };
  }
  if (Array.isArray(stateObj.appAdvisorChats)) {
    next = {
      ...next,
      appAdvisorChats: stateObj.appAdvisorChats
        .map((raw) => projectAppAdvisorChatField(raw))
        .filter((c): c is RemoteControlAppAdvisorChatSummary => c !== null),
    };
  }
  if (Array.isArray(stateObj.todoLists)) {
    next = {
      ...next,
      todoLists: stateObj.todoLists
        .map((raw) => projectChatTodoField(raw))
        .filter(
          (todo): todo is RemoteControlChatTodoProjection => todo !== null,
        ),
    };
  }
  if (Array.isArray(stateObj.watchers)) {
    next = {
      ...next,
      watchers: stateObj.watchers
        .map(parseRemoteControlWatcher)
        .filter((row): row is RemoteControlWatcherEntity => row !== null),
    };
  }
  if (Array.isArray(stateObj.backgroundProcesses)) {
    next = {
      ...next,
      backgroundProcesses: stateObj.backgroundProcesses
        .map((raw) => parseRemoteControlBackgroundProcess(raw))
        .filter((row): row is NonNullable<typeof row> => row !== null),
    };
  }
  if (Array.isArray(stateObj.terminalSessions)) {
    next = {
      ...next,
      terminalSessions: stateObj.terminalSessions
        .map((raw) => projectTerminalSessionField(raw))
        .filter((t): t is RemoteControlTerminalSessionEntity => t !== null),
    };
  }
  if (Array.isArray(stateObj.fileRoots)) {
    next = {
      ...next,
      fileRoots: stateObj.fileRoots
        .map((raw) => projectFileRootField(raw))
        .filter((r): r is RemoteControlFileRootEntity => r !== null),
    };
  }
  if (isObject(stateObj.changedFiles)) {
    const out: Record<string, RemoteControlChangedFilesEntity> = {};
    for (const [key, value] of Object.entries(stateObj.changedFiles)) {
      const projected = projectChangedFilesField(value, key);
      if (projected) out[projected.worktreeLocalId ?? key] = projected;
    }
    next = { ...next, changedFiles: out };
  }
  if (isObject(stateObj.diffSnapshots)) {
    const out: Record<string, RemoteControlDiffSnapshotEntity> = {};
    for (const [key, value] of Object.entries(stateObj.diffSnapshots)) {
      const projected = projectDiffSnapshotField(value);
      if (!projected) continue;
      const filePath = projected.filePath ?? key;
      const rangeLabel =
        projected.rangeLabel.length > 0 ? projected.rangeLabel : undefined;
      const cacheKey = diffSnapshotCacheKey({
        worktreeLocalId: projected.worktreeLocalId,
        repoId: projected.repoId,
        filePath,
        rangeLabel,
      });
      out[cacheKey] = { ...projected, filePath };
    }
    next = { ...next, diffSnapshots: out };
  }
  if (isObject(stateObj.prStatuses)) {
    const out: Record<string, RemoteControlPrStatusEntity> = {};
    for (const [key, value] of Object.entries(stateObj.prStatuses)) {
      const projected = projectPrStatusField(value, key);
      if (projected) out[key] = projected;
    }
    next = { ...next, prStatuses: out };
  }
  if (isObject(stateObj.fileTree)) {
    const out: Record<string, RemoteControlFileTreeNode[]> = {};
    for (const [key, value] of Object.entries(stateObj.fileTree)) {
      if (Array.isArray(value)) {
        const tree = value
          .map((node) =>
            isObject(node)
              ? {
                  name: pickString(node, 'name') ?? '',
                  isDir: pickBoolean(node, 'isDir') === true,
                  ...(pickString(node, 'relativePath') === undefined
                    ? {}
                    : { relativePath: pickString(node, 'relativePath') }),
                }
              : null,
          )
          .filter(
            (node): node is RemoteControlFileTreeNode =>
              node !== null && node.name.length > 0,
          );
        out[key] = tree;
      }
    }
    next = { ...next, fileTree: out };
  }
  if (isObject(stateObj.filePreviews)) {
    const out: Record<string, RemoteControlFilePreviewEntity> = {};
    for (const [key, value] of Object.entries(stateObj.filePreviews)) {
      const projected = projectFilePreviewField(value);
      if (projected) out[key] = projected;
    }
    next = { ...next, filePreviews: out };
  }
  if (isObject(stateObj.terminalBuffers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(stateObj.terminalBuffers)) {
      if (typeof value === 'string') out[key] = value;
    }
    next = { ...next, terminalBuffers: out };
  }
  if (Array.isArray(stateObj.worktreeSummaries)) {
    next = {
      ...next,
      worktreeSummaries: stateObj.worktreeSummaries
        .map((raw) => projectWorktreeSummaryField(raw))
        .filter((s): s is RemoteControlWorktreeSummaryEntity => s !== null),
    };
  }
  const viewMode = pickViewMode(stateObj);
  if (viewMode !== undefined) {
    next = { ...next, viewMode };
  }

  const entitiesRaw = stateObj.entities;
  if (Array.isArray(entitiesRaw)) {
    for (const raw of entitiesRaw) {
      if (!isObject(raw)) continue;
      const entityType =
        pickString(raw, 'entityType') ?? pickString(raw, 'type');
      const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
      if (!entityType || !localId) continue;
      next = applyRemoteControlEntity(next, {
        entityType,
        localId,
        parentLocalId: pickString(raw, 'parentLocalId') ?? null,
        payload: raw.payload ?? raw,
      });
    }
  }

  const chatMessagesRaw = stateObj.chatMessages;
  if (Array.isArray(chatMessagesRaw)) {
    const messages: RemoteControlChatMessageView[] = [];
    for (const raw of chatMessagesRaw) {
      if (!isObject(raw)) continue;
      const view = projectChatMessage(raw);
      if (view) messages.push(view);
    }
    messages.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    next = { ...next, chatMessages: messages };
  }

  return next.connectionStatus === 'ended'
    ? { ...next, autoDeleteAttention: [] }
    : next;
}

function pickWorkspaceType(
  raw: Record<string, unknown>,
): RemoteControlWorkspaceEntity['type'] {
  const value = raw['type'];
  return value === 'multi-repo' || value === 'single-repo' || value === 'cowork'
    ? value
    : undefined;
}

function pickWorkspaceLayout(
  raw: Record<string, unknown>,
): RemoteControlWorkspaceEntity['layout'] {
  const value = raw['layout'];
  return value === 'tree' || value === 'flat' ? value : undefined;
}

function projectWorkspaceField(
  raw: unknown,
): RemoteControlWorkspaceEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  const owner = pickWorkspaceOwner(raw);
  return {
    localId,
    name: pickString(raw, 'name') ?? localId,
    ...(typeof raw.defaultModelDefinitionId === 'string'
      ? { defaultModelDefinitionId: raw.defaultModelDefinitionId }
      : {}),
    rootPath: pickString(raw, 'rootPath'),
    type: pickWorkspaceType(raw),
    layout: pickWorkspaceLayout(raw),
    color: pickString(raw, 'color'),
    avatarUrl: readRemoteControlWorkspaceAvatarUrl(raw['avatarUrl']),
    temporary: pickBoolean(raw, 'temporary'),
    hidden: pickBoolean(raw, 'hidden'),
    ...(owner === undefined ? {} : { owner }),
    alwaysShow: pickBoolean(raw, 'alwaysShow'),
    order: pickNumber(raw, 'order'),
    collapsed: pickBoolean(raw, 'collapsed'),
    itemSortMode: pickItemSortMode(raw),
    itemGroups:
      raw.itemGroups === undefined
        ? undefined
        : readProjectedSidebarItemGroups(raw.itemGroups),
    archiveRetentionDays: pickNumber(raw, 'archiveRetentionDays'),
    archivedContainerCount: pickNumber(raw, 'archivedContainerCount'),
    activitySectionOrder: pickStringArray(raw, 'activitySectionOrder'),
    warningState: pickWorkspaceWarningState(raw),
    repos: pickWorkspaceRepos(raw),
  };
}

function projectWorktreeField(
  raw: unknown,
): RemoteControlWorktreeEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId') ?? '',
    branch: pickString(raw, 'branch') ?? '',
    label: pickString(raw, 'label'),
    displayName: pickString(raw, 'displayName'),
    hidden: pickBoolean(raw, 'hidden'),
    pinned: pickBoolean(raw, 'pinned'),
    order: pickNumber(raw, 'order'),
    branchGroupingParentWorktreeId: pickString(
      raw,
      'branchGroupingParentWorktreeId',
    ),
    trackedBaseBranch: pickString(raw, 'trackedBaseBranch'),
    status: pickString(raw, 'status'),
    busy: pickBoolean(raw, 'busy'),
    pausedHookKeys: pickStringArray(raw, 'pausedHookKeys'),
    notificationSpaceId: pickString(raw, 'notificationSpaceId'),
    pipelineStatus: pickWorktreePipelineStatus(raw),
    terminalStatus: pickWorktreeTerminalStatus(raw),
    isStreaming: pickBoolean(raw, 'isStreaming'),
    backgroundTasks: pickNumber(raw, 'backgroundTasks'),
    isRunningRun: pickBoolean(raw, 'isRunningRun'),
    isDiscovering: pickBoolean(raw, 'isDiscovering'),
    setupPhase: pickWorktreeSetupPhase(raw),
    awaitingApproval: pickBoolean(raw, 'awaitingApproval'),
    hasUnread: pickBoolean(raw, 'hasUnread'),
    healthIssue: pickHealthIssue(raw),
    lastActivityAt: pickString(raw, 'lastActivityAt'),
    availableModels: pickModelCatalog(raw),
    providerAvailability: pickProviderAvailability(raw),
    ...(pickBoolean(raw, 'modelRoutingSupported') === true
      ? { modelRoutingSupported: true as const }
      : {}),
    diffStats: pickDiffStats(raw),
    lastKnownPrStatus: pickLastKnownPrStatus(raw),
  };
}

function projectWorktreeSummaryField(
  raw: unknown,
): RemoteControlWorktreeSummaryEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  const worktreeLocalId = pickString(raw, 'worktreeLocalId') ?? localId;
  if (!localId || !worktreeLocalId) return null;
  return {
    localId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId,
    title: pickString(raw, 'title') ?? '',
    description: pickString(raw, 'description') ?? '',
    highlights: pickStringArray(raw, 'highlights'),
    repos: pickSummaryRepos(raw),
    generatedAt: pickString(raw, 'generatedAt'),
    lastFullRefreshAt: pickString(raw, 'lastFullRefreshAt'),
    generating: pickBoolean(raw, 'generating'),
  };
}

type RemoteControlStandaloneChatWorkEntryFields = Pick<
  RemoteControlStandaloneChatEntity,
  | 'workEntryId'
  | 'workEntryTitle'
  | 'workEntryCreatedAt'
  | 'workEntryLastMessageAt'
  | 'workEntryLastTouchedAt'
  | 'workEntryOrder'
  | 'workEntryPinned'
  | 'workEntryStatus'
  | 'workEntryNotificationSpaceId'
>;

function pickTurnEnd(
  raw: Record<string, unknown>,
):
  | import('@canopy/protocol/remote-control/shell').RemoteControlChatTurnEnd
  | undefined {
  const value = raw.lastTurnEnd;
  if (!isObject(value)) return undefined;
  const userMessageId = pickString(value, 'userMessageId');
  const endedAt = pickString(value, 'endedAt');
  const outcome = value.outcome;
  if (
    userMessageId === undefined ||
    endedAt === undefined ||
    (outcome !== 'completed' && outcome !== 'failed' && outcome !== 'cancelled')
  ) {
    return undefined;
  }
  return { userMessageId, outcome, endedAt };
}

function pickLastMessageRole(
  raw: Record<string, unknown>,
): 'user' | 'assistant' | undefined {
  const role = raw.lastMessageRole;
  return role === 'user' || role === 'assistant' ? role : undefined;
}

function pickStandaloneChatWorkEntryFields(
  raw: Record<string, unknown>,
): RemoteControlStandaloneChatWorkEntryFields {
  const status = pickString(raw, 'workEntryStatus');
  return {
    workEntryId: pickString(raw, 'workEntryId'),
    workEntryTitle: pickString(raw, 'workEntryTitle'),
    workEntryCreatedAt: pickString(raw, 'workEntryCreatedAt'),
    workEntryLastMessageAt: pickString(raw, 'workEntryLastMessageAt'),
    workEntryLastTouchedAt: pickString(raw, 'workEntryLastTouchedAt'),
    workEntryOrder: pickNumber(raw, 'workEntryOrder'),
    workEntryPinned: pickBoolean(raw, 'workEntryPinned') === true || undefined,
    workEntryStatus: status === 'done' ? status : undefined,
    workEntryNotificationSpaceId: pickString(
      raw,
      'workEntryNotificationSpaceId',
    ),
  };
}

function pickItemSortMode(
  raw: Record<string, unknown>,
): RemoteControlWorkspaceEntity['itemSortMode'] {
  const mode = pickString(raw, 'itemSortMode');
  return mode === 'manual' || mode === 'last-updated' ? mode : undefined;
}

function projectStandaloneChatField(
  raw: unknown,
): RemoteControlStandaloneChatEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    usage: pickReportedUsage(raw),
    ...pickStandaloneChatWorkEntryFields(raw),
    waitingDelegationIds: pickWaitingDelegationIds(raw),
    queuedMessages: pickQueuedMessages(raw),
    inputDelivery: parseInputDeliveryViews(raw.inputDelivery),
    steeringCapabilities: parseSteeringCapabilities(raw.steeringCapabilities),
    projectLocalId: pickString(raw, 'projectLocalId'),
    title: pickString(raw, 'title') ?? `Standalone ${CHAT_LABEL}`,
    customTitle: pickString(raw, 'customTitle'),
    description: pickString(raw, 'description'),
    modelLabel: pickString(raw, 'modelLabel'),
    createdAt: pickString(raw, 'createdAt'),
    lastMessageAt: pickString(raw, 'lastMessageAt'),
    lastMessageRole: pickLastMessageRole(raw),
    archived: pickBoolean(raw, 'archived'),
    hasActiveChat: pickBoolean(raw, 'hasActiveChat'),
    lastTurnEnd: pickTurnEnd(raw),
    awaitingApproval: pickBoolean(raw, 'awaitingApproval'),
    backgroundTasks: pickNumber(raw, 'backgroundTasks'),
    hasUnread: pickBoolean(raw, 'hasUnread'),
    providerType: pickChatProviderType(raw),
    executionHarness: pickExecutionHarness(raw),
    settingApplication: pickSettingApplication(raw),
    turnSettings: pickTurnSettings(raw),
    runningTurnId: pickString(raw, 'runningTurnId'),
    modelHarnessLocked: pickBoolean(raw, 'modelHarnessLocked'),
    claudeConnectorAvailability: readClaudeConnectorAvailability(
      raw.claudeConnectorAvailability,
    ),
    model: pickString(raw, 'model'),
    availableModels: pickModelCatalog(raw),
    providerAvailability: pickProviderAvailability(raw),
    pluginSelectionsDetail: pickPluginSelectionsDetail(raw),
    deferredToolsAllowed: pickBoolean(raw, 'deferredToolsAllowed'),
    pendingQuestions: parsePendingQuestions(raw),
  };
}

function projectScriptDescriptorField(
  raw: unknown,
): RemoteControlScriptDescriptorEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    name: pickString(raw, 'name') ?? localId,
    scriptKey: pickString(raw, 'scriptKey'),
    scriptName: pickString(raw, 'scriptName'),
    target: pickScriptTarget(raw),
    repoId: pickString(raw, 'repoId'),
    repoName: pickString(raw, 'repoName'),
    command: pickString(raw, 'command'),
    lifecycle: pickScriptLifecycle(raw),
    runDisabled: pickBoolean(raw, 'runDisabled'),
    source: pickString(raw, 'source'),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
  };
}

function projectScriptRunField(
  raw: unknown,
): RemoteControlScriptRunEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    name: pickString(raw, 'name') ?? localId,
    scriptKey: pickString(raw, 'scriptKey'),
    scriptName: pickString(raw, 'scriptName'),
    target: pickScriptTarget(raw),
    repoId: pickString(raw, 'repoId'),
    repoName: pickString(raw, 'repoName'),
    command: pickString(raw, 'command'),
    lifecycle: pickScriptLifecycle(raw),
    durationMs: pickNumber(raw, 'durationMs'),
    exitCode: pickNumber(raw, 'exitCode'),
    timedOut: pickBoolean(raw, 'timedOut'),
    cancelable: pickBoolean(raw, 'cancelable'),
    startError: pickString(raw, 'startError'),
    status: pickRunStatus(raw),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    startedAt: pickString(raw, 'startedAt'),
    finishedAt: pickString(raw, 'finishedAt'),
    outputTail: pickString(raw, 'outputTail') ?? pickString(raw, 'logTail'),
  };
}

function projectHookDescriptorField(
  raw: unknown,
): RemoteControlHookDescriptorEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    name: pickString(raw, 'name') ?? localId,
    triggerName: pickString(raw, 'triggerName'),
    hookKey: pickString(raw, 'hookKey'),
    target: pickScriptTarget(raw),
    repoId: pickString(raw, 'repoId'),
    repoName: pickString(raw, 'repoName'),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    paused: pickBoolean(raw, 'paused'),
    runDisabled: pickBoolean(raw, 'runDisabled'),
    runDisabledReason: pickString(raw, 'runDisabledReason'),
  };
}

function projectHookRunField(raw: unknown): RemoteControlHookRunEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    name: pickString(raw, 'name') ?? localId,
    hookKey: pickString(raw, 'hookKey'),
    triggerName: pickString(raw, 'triggerName'),
    target: pickScriptTarget(raw),
    repoId: pickString(raw, 'repoId'),
    status: pickRunStatus(raw),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    startedAt: pickString(raw, 'startedAt'),
    finishedAt: pickString(raw, 'finishedAt'),
    outputTail: pickString(raw, 'outputTail'),
  };
}

function projectPlanField(raw: unknown): RemoteControlPlanEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  const stepsRaw = Array.isArray(raw.steps) ? raw.steps : [];
  const steps: Array<{ id: string; label: string; status: string }> = [];
  for (const step of stepsRaw) {
    if (!isObject(step)) continue;
    const id = pickString(step, 'id');
    const label = pickString(step, 'label');
    const status = pickString(step, 'status');
    if (id && label && status) steps.push({ id, label, status });
  }
  return {
    localId,
    title: pickString(raw, 'title') ?? 'Untitled plan',
    status: pickString(raw, 'status') ?? 'unknown',
    source: pickString(raw, 'source'),
    sourceFilePath: pickString(raw, 'sourceFilePath'),
    content: pickString(raw, 'content') ?? pickString(raw, 'body'),
    reviewStatus: pickString(raw, 'reviewStatus'),
    approvedAt: pickString(raw, 'approvedAt') ?? null,
    dismissedAt: pickString(raw, 'dismissedAt') ?? null,
    hidden: pickBoolean(raw, 'hidden'),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    steps: steps.length > 0 ? steps : undefined,
    latestRevisionNumber: pickNumber(raw, 'latestRevisionNumber'),
    revisionNumber: pickNumber(raw, 'revisionNumber'),
  };
}

function projectPipelineDescriptorField(
  raw: unknown,
): RemoteControlPipelineDescriptorEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    pipelineId: pickString(raw, 'pipelineId'),
    name: pickString(raw, 'name') ?? localId,
    ...projectRemoteControlPipelineMetadata(raw),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
  };
}

function projectPipelineRunField(
  raw: unknown,
): RemoteControlPipelineRunEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  const jobs = projectRemoteControlPipelineRunJobs(raw);
  const statusReasons = projectRemoteControlPipelineRunStatusReasons(raw);
  const pendingPauses = projectRemoteControlPipelinePendingPauses(raw);
  const ownerKind = projectRemoteControlPipelineOwnerKind(raw);
  return {
    localId,
    survival: projectRemoteControlPipelineSurvival(raw),
    pausedAt: pickString(raw, 'pausedAt'),
    ...(ownerKind ? { ownerKind } : {}),
    pipelineId: pickString(raw, 'pipelineId'),
    pipelineLocalId: pickString(raw, 'pipelineLocalId'),
    pipelineName:
      pickString(raw, 'pipelineName') ?? pickString(raw, 'name') ?? localId,
    status: pickRunStatus(raw),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    startedAt: pickString(raw, 'startedAt'),
    finishedAt: pickString(raw, 'finishedAt'),
    parentExecutionId: pickString(raw, 'parentExecutionId'),
    hidden: pickBoolean(raw, 'hidden'),
    truncated: pickBoolean(raw, 'truncated'),
    outputTail: pickString(raw, 'outputTail'),
    ...(statusReasons !== undefined ? { statusReasons } : {}),
    ...(pendingPauses !== undefined ? { pendingPauses } : {}),
    ...(jobs !== undefined ? { jobs } : {}),
  };
}

function pickFileRootKind(
  obj: Record<string, unknown>,
): RemoteControlFileRootEntity['rootKind'] {
  const kind = obj.rootKind;
  return kind === 'git-repo' ||
    kind === 'workspace-root' ||
    kind === 'attachments' ||
    kind === 'standalone'
    ? kind
    : undefined;
}

function projectFileRootField(
  raw: unknown,
): RemoteControlFileRootEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  return {
    localId,
    label: pickString(raw, 'label') ?? localId,
    rootKind: pickFileRootKind(raw),
    absolutePath: pickString(raw, 'absolutePath') ?? '',
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
  };
}

function projectChangedFilesField(
  raw: unknown,
  fallbackKey: string,
): RemoteControlChangedFilesEntity | null {
  if (!isObject(raw)) return null;
  const localId =
    pickString(raw, 'localId') ?? pickString(raw, 'id') ?? fallbackKey;
  const notices = parseChangedFilesNotices(raw.notices);
  const page = parseChangedFilesPage(raw.page);
  return {
    localId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId') ?? fallbackKey,
    uncommitted: parseChangedFileList(raw.uncommitted),
    committed: parseChangedFileList(raw.committed),
    ...(notices.length > 0 ? { notices } : {}),
    ...(page === undefined ? {} : { page }),
  };
}

function projectDiffSnapshotField(
  raw: unknown,
): RemoteControlDiffSnapshotEntity | null {
  if (!isObject(raw)) return null;
  return {
    filePath: pickString(raw, 'filePath'),
    repoId: pickString(raw, 'repoId'),
    patch: pickString(raw, 'patch') ?? '',
    rangeLabel: pickString(raw, 'rangeLabel') ?? '',
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
  };
}

function pickForkContext(
  raw: Record<string, unknown>,
): 'fresh' | 'visible-transcript' | null | undefined {
  return raw.forkContext === undefined
    ? undefined
    : raw.forkContext === 'fresh' || raw.forkContext === 'visible-transcript'
      ? raw.forkContext
      : null;
}

function projectChatSummaryField(
  raw: unknown,
): RemoteControlChatSummaryEntity | null {
  if (!isObject(raw)) return null;
  const chatId = pickString(raw, 'chatId') ?? pickString(raw, 'localId');
  if (!chatId) return null;
  const pendingQuestions = parsePendingQuestions(raw);
  return {
    localId: pickString(raw, 'localId') ?? chatId,
    chatId,
    scope: pickChatScope(raw),
    waitingDelegationIds: pickWaitingDelegationIds(raw),
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    title: pickString(raw, 'title') ?? 'Untitled chat',
    customTitle: pickString(raw, 'customTitle'),
    description: pickString(raw, 'description'),
    order: pickNumber(raw, 'order'),
    createdAt: pickString(raw, 'createdAt'),
    lastMessageAt: pickString(raw, 'lastMessageAt'),
    messageCount: pickNumber(raw, 'messageCount'),
    modelLabel: pickString(raw, 'modelLabel'),
    ...(pickString(raw, 'modelSelectionMode') === 'auto'
      ? { modelSelectionMode: 'auto' as const }
      : {}),
    ...(pickBoolean(raw, 'modelRoutingSupported') === true
      ? { modelRoutingSupported: true as const }
      : {}),
    providerType: pickString(raw, 'providerType'),
    executionHarness: pickExecutionHarness(raw),
    modelHarnessLocked: pickBoolean(raw, 'modelHarnessLocked'),
    claudeConnectorAvailability: readClaudeConnectorAvailability(
      raw.claudeConnectorAvailability,
    ),
    model: pickString(raw, 'model'),
    availableModels: pickModelCatalog(raw),
    providerAvailability: pickProviderAvailability(raw),
    selectedRepoId: pickString(raw, 'selectedRepoId'),
    active: pickBoolean(raw, 'active'),
    turnActive: pickBoolean(raw, 'turnActive'),
    lastTurnEnd: pickTurnEnd(raw),
    awaitingApproval: pickBoolean(raw, 'awaitingApproval'),
    hasUnread: pickBoolean(raw, 'hasUnread'),
    lastMessageRole: pickLastMessageRole(raw),
    turnElapsedMs: pickNumber(raw, 'turnElapsedMs'),
    settingApplication: pickSettingApplication(raw),
    turnSettings: pickTurnSettings(raw),
    backgroundTasks: pickNumber(raw, 'backgroundTasks'),
    backgroundDelegations: pickNumber(raw, 'backgroundDelegations'),
    usageLimit: pickUsageLimit(raw),
    usage: pickReportedUsage(raw),
    planMode: pickBoolean(raw, 'planMode'),
    planReview: pickPlanReview(raw),
    planExitPending: pickBoolean(raw, 'planExitPending'),
    forkContext: pickForkContext(raw),
    queuedMessages: pickQueuedMessages(raw),
    inputDelivery: parseInputDeliveryViews(raw.inputDelivery),
    steeringCapabilities: parseSteeringCapabilities(raw.steeringCapabilities),
    ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
  };
}

function projectAppAdvisorChatField(
  raw: unknown,
): RemoteControlAppAdvisorChatSummary | null {
  if (!isObject(raw)) return null;
  const chatId = pickString(raw, 'chatId') ?? pickString(raw, 'localId');
  if (!chatId) return null;
  const pendingQuestions = parsePendingQuestions(raw);
  return {
    localId: pickString(raw, 'localId') ?? chatId,
    chatId,
    workEntryId: pickString(raw, 'workEntryId'),
    workEntryTitle: pickString(raw, 'workEntryTitle'),
    workEntryCreatedAt: pickString(raw, 'workEntryCreatedAt'),
    workEntryLastMessageAt: pickString(raw, 'workEntryLastMessageAt'),
    workEntryOrder: pickNumber(raw, 'workEntryOrder'),
    title: pickString(raw, 'title') ?? 'Untitled chat',
    customTitle: pickString(raw, 'customTitle'),
    description: pickString(raw, 'description'),
    order: pickNumber(raw, 'order'),
    createdAt: pickString(raw, 'createdAt'),
    lastMessageAt: pickString(raw, 'lastMessageAt'),
    messageCount: pickNumber(raw, 'messageCount'),
    modelLabel: pickString(raw, 'modelLabel'),
    providerType: pickString(raw, 'providerType'),
    active: pickBoolean(raw, 'active'),
    desktopCurrent: pickBoolean(raw, 'desktopCurrent'),
    hasUnread: pickBoolean(raw, 'hasUnread'),
    turnActive: pickBoolean(raw, 'turnActive'),
    turnElapsedMs: pickNumber(raw, 'turnElapsedMs'),
    usageLimit: pickUsageLimit(raw),
    usage: pickReportedUsage(raw),
    armedWatcherCount: pickNumber(raw, 'armedWatcherCount'),
    planMode: pickBoolean(raw, 'planMode'),
    thinkingLevel: pickThinkingLevel(raw, 'thinkingLevel'),
    fastMode: pickBoolean(raw, 'fastMode'),
    speed: pickCodexSpeed(raw, 'speed'),
    model: pickString(raw, 'model'),
    waitingDelegationIds: pickWaitingDelegationIds(raw),
    queuedMessages: pickQueuedMessages(raw),
    inputDelivery: parseInputDeliveryViews(raw.inputDelivery),
    steeringCapabilities: parseSteeringCapabilities(raw.steeringCapabilities),
    ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
  };
}

function projectChatTodoField(
  raw: unknown,
): RemoteControlChatTodoProjection | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  const workspaceLocalId = pickString(raw, 'workspaceLocalId');
  const worktreeLocalId = pickString(raw, 'worktreeLocalId');
  const chatId = pickString(raw, 'chatId');
  if (!localId || !workspaceLocalId || !worktreeLocalId || !chatId) {
    return null;
  }
  return {
    localId,
    workspaceLocalId,
    worktreeLocalId,
    chatId,
    items: parseRemoteControlTodoItems(raw.items),
  };
}

function projectTerminalSessionField(
  raw: unknown,
): RemoteControlTerminalSessionEntity | null {
  if (!isObject(raw)) return null;
  const localId = pickString(raw, 'localId') ?? pickString(raw, 'id');
  if (!localId) return null;
  const terminalLocalId = pickString(raw, 'terminalLocalId') ?? localId;
  return {
    localId,
    terminalLocalId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    title: pickString(raw, 'title'),
    cwd: pickString(raw, 'cwd'),
    running: pickBoolean(raw, 'running'),
    exited: pickBoolean(raw, 'exited'),
    exitCode: pickNumber(raw, 'exitCode') ?? null,
    signal: pickString(raw, 'signal') ?? null,
    buffer: pickString(raw, 'buffer'),
  };
}

function projectPrStatusField(
  raw: unknown,
  fallbackKey: string,
): RemoteControlPrStatusEntity | null {
  if (!isObject(raw)) return null;
  const localId =
    pickString(raw, 'localId') ?? pickString(raw, 'id') ?? fallbackKey;
  return {
    localId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId') ?? fallbackKey,
    number: pickNumber(raw, 'number') ?? null,
    url: pickString(raw, 'url'),
    state: pickString(raw, 'state'),
    baseBranch: pickString(raw, 'baseBranch'),
    headBranch: pickString(raw, 'headBranch'),
    title: pickString(raw, 'title'),
    checkStatus: pickCheckStatus(raw),
    checkDetails: pickPrCheckDetails(raw),
    reviewStatus: pickPrReviewStatus(raw),
    hasConflicts: pickBoolean(raw, 'hasConflicts'),
    commentCount: pickNumber(raw, 'commentCount'),
    updatedAt: pickString(raw, 'updatedAt'),
    labels: pickPrLabels(raw),
    ...readPullRequestActivity(raw, pickNumber(raw, 'number')),
    mergeReady: pickBoolean(raw, 'mergeReady'),
    repos: pickPrRepos(raw),
    creationProgress: pickPrCreationProgress(raw),
  };
}

function projectFilePreviewField(
  raw: unknown,
): RemoteControlFilePreviewEntity | null {
  if (!isObject(raw)) return null;
  return {
    fileRootLocalId: pickString(raw, 'fileRootLocalId') ?? '',
    relativePath:
      pickString(raw, 'relativePath') ??
      pickString(raw, 'filePath') ??
      pickString(raw, 'absolutePath') ??
      '',
    contents: pickString(raw, 'contents') ?? '',
    truncated: pickBoolean(raw, 'truncated') === true,
    modifiedAtMs: pickNumber(raw, 'modifiedAtMs'),
    unsupported: pickBoolean(raw, 'unsupported'),
  };
}

function normalizeRawChatScope(
  scopeRaw: string | undefined,
): 'worktree' | 'standalone' | 'app_advisor' {
  if (
    scopeRaw === 'standalone' ||
    scopeRaw === 'STANDALONE' ||
    scopeRaw === 'standalone_chat'
  ) {
    return 'standalone';
  }
  if (scopeRaw === 'app_advisor' || scopeRaw === 'APP_ADVISOR') {
    return 'app_advisor';
  }
  return 'worktree';
}

function pickAgentSent(raw: Record<string, unknown>): {
  agentSent?: AgentSentInfo;
} {
  const agentSent =
    raw.role === 'user' ? parseAgentSentInfo(raw.agentSent) : null;
  return agentSent ? { agentSent } : {};
}

function projectChatMessage(
  raw: Record<string, unknown>,
): RemoteControlChatMessageView | null {
  const localChatId = pickString(raw, 'localChatId');
  const localMessageId = pickString(raw, 'localMessageId');
  if (!localChatId || !localMessageId) return null;
  const scope = normalizeRawChatScope(pickString(raw, 'scope'));
  return {
    scope,
    localChatId,
    localMessageId,
    workspaceLocalId: pickString(raw, 'workspaceLocalId'),
    worktreeLocalId: pickString(raw, 'worktreeLocalId'),
    role: pickString(raw, 'role') ?? 'assistant',
    ...(raw.role === 'user' && raw.continuesTurn === true
      ? { continuesTurn: true }
      : {}),
    status: pickString(raw, 'status') ?? 'completed',
    clientRequestId: pickString(raw, 'clientRequestId'),
    author: isObject(raw.author)
      ? {
          userId: pickString(raw.author, 'userId') ?? '',
          name: pickString(raw.author, 'name') ?? '',
          image: pickString(raw.author, 'image'),
        }
      : undefined,
    content: pickString(raw, 'content') ?? '',
    occurredAt:
      pickString(raw, 'occurredAt') ??
      (raw.occurredAt instanceof Date
        ? raw.occurredAt.toISOString()
        : new Date(0).toISOString()),
    parts: raw.parts,
    ...pickAgentSent(raw),
    ...(() => {
      const attachments = readRemoteControlChatMessageAttachments(
        raw.attachments,
      );
      return attachments === undefined ? {} : { attachments };
    })(),
  };
}

function resolveChatMessageOccurredAtMs(
  updatedAtMs: number | undefined,
  createdAtMs: number | undefined,
): number | undefined {
  if (typeof updatedAtMs === 'number' && updatedAtMs > 0) return updatedAtMs;
  if (typeof createdAtMs === 'number' && createdAtMs > 0) return createdAtMs;
  return updatedAtMs ?? createdAtMs;
}

function snapshotChatMessageScope(
  snapshot: Record<string, unknown>,
): 'worktree' | 'standalone' | 'app_advisor' {
  const scope = pickString(snapshot, 'scope');
  const target = isObject(snapshot.target) ? snapshot.target : {};
  if (scope === 'chat' && pickString(target, 'standaloneChatLocalId')) {
    return 'standalone';
  }
  return normalizeRawChatScope(scope);
}

function projectSnapshotChatMessage(
  raw: Record<string, unknown>,
  snapshot: Record<string, unknown>,
): RemoteControlChatMessageView | null {
  const dbProjected = projectChatMessage(raw);
  if (dbProjected) return dbProjected;

  const target = isObject(snapshot.target) ? snapshot.target : {};
  const localChatId =
    pickString(raw, 'chatId') ??
    pickString(target, 'chatLocalId') ??
    pickString(target, 'standaloneChatLocalId');
  const localMessageId =
    pickString(raw, 'messageId') ?? pickString(raw, 'localMessageId');
  if (!localChatId || !localMessageId) return null;

  const rawScope = pickString(raw, 'scope');
  const scope = rawScope
    ? normalizeRawChatScope(rawScope)
    : snapshotChatMessageScope(snapshot);
  const occurredAtMs = resolveChatMessageOccurredAtMs(
    pickNumber(raw, 'updatedAtMs'),
    pickNumber(raw, 'createdAtMs'),
  );
  const occurredAt =
    typeof occurredAtMs === 'number'
      ? new Date(occurredAtMs).toISOString()
      : (pickString(raw, 'occurredAt') ?? new Date(0).toISOString());

  return {
    scope,
    localChatId,
    localMessageId,
    workspaceLocalId:
      pickString(raw, 'workspaceLocalId') ??
      pickString(target, 'workspaceLocalId'),
    worktreeLocalId:
      pickString(raw, 'worktreeLocalId') ??
      pickString(target, 'worktreeLocalId'),
    role: pickString(raw, 'role') ?? 'assistant',
    ...(raw.role === 'user' && raw.continuesTurn === true
      ? { continuesTurn: true }
      : {}),
    status: pickString(raw, 'status') ?? 'complete',
    clientRequestId: pickString(raw, 'clientRequestId'),
    author: isObject(raw.author)
      ? {
          userId: pickString(raw.author, 'userId') ?? '',
          name: pickString(raw.author, 'name') ?? '',
          image: pickString(raw.author, 'image'),
        }
      : undefined,
    content: pickString(raw, 'text') ?? pickString(raw, 'content') ?? '',
    occurredAt,
    parts: raw.parts,
    ...pickAgentSent(raw),
    ...(() => {
      const attachments = readRemoteControlChatMessageAttachments(
        raw.attachments,
      );
      return attachments ? { attachments } : {};
    })(),
  };
}

function filterMessagesForSnapshotReplacement(
  messages: readonly RemoteControlChatMessageView[],
  snapshot: Record<string, unknown>,
  incoming: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessageView[] {
  const incomingMessageKeys = new Set(
    incoming.map(
      (message) =>
        `${message.scope}:${message.localChatId}:${message.localMessageId}`,
    ),
  );
  const removeIncomingMessageRows = (
    message: RemoteControlChatMessageView,
  ): boolean =>
    !incomingMessageKeys.has(
      `${message.scope}:${message.localChatId}:${message.localMessageId}`,
    );

  const scope = pickString(snapshot, 'scope');
  const target = isObject(snapshot.target) ? snapshot.target : {};
  const worktreeLocalId = pickString(target, 'worktreeLocalId');
  if (scope === 'worktree' && worktreeLocalId) {
    return messages.filter(
      (message) =>
        message.scope !== 'worktree' ||
        message.worktreeLocalId !== worktreeLocalId,
    );
  }

  const standaloneChatLocalId = pickString(target, 'standaloneChatLocalId');
  if (scope === 'standalone_chat' && standaloneChatLocalId) {
    return messages.filter(
      (message) =>
        message.scope !== 'standalone' ||
        message.localChatId !== standaloneChatLocalId,
    );
  }

  const chatLocalId =
    pickString(target, 'chatLocalId') ?? standaloneChatLocalId;
  if (scope === 'chat' && chatLocalId) {
    const messageScope = snapshotChatMessageScope(snapshot);
    return messages.filter(
      (message) =>
        message.localChatId !== chatLocalId || message.scope !== messageScope,
    );
  }

  return messages.filter(removeIncomingMessageRows);
}

function projectChatEventPayload(
  payload: Record<string, unknown>,
): RemoteControlChatMessageView | null {
  const message = isObject(payload.message) ? payload.message : null;
  if (!message) {
    return projectChatMessage(payload);
  }
  const localChatId =
    pickString(payload, 'chatId') ?? pickString(message, 'chatId');
  const localMessageId = pickString(message, 'messageId');
  if (!localChatId || !localMessageId) return null;
  const scope = normalizeRawChatScope(pickString(payload, 'scope'));
  const occurredAtMs = resolveChatMessageOccurredAtMs(
    pickNumber(message, 'updatedAtMs'),
    pickNumber(message, 'createdAtMs'),
  );
  const occurredAt =
    typeof occurredAtMs === 'number'
      ? new Date(occurredAtMs).toISOString()
      : new Date(0).toISOString();
  return {
    scope,
    localChatId,
    localMessageId,
    workspaceLocalId: pickString(payload, 'workspaceLocalId'),
    worktreeLocalId: pickString(payload, 'worktreeLocalId'),
    role: pickString(message, 'role') ?? 'assistant',
    ...(message.role === 'user' && message.continuesTurn === true
      ? { continuesTurn: true }
      : {}),
    status: pickString(message, 'status') ?? 'complete',
    clientRequestId: pickString(message, 'clientRequestId'),
    author: isObject(message.author)
      ? {
          userId: pickString(message.author, 'userId') ?? '',
          name: pickString(message.author, 'name') ?? '',
          image: pickString(message.author, 'image'),
        }
      : undefined,
    content: pickString(message, 'text') ?? '',
    occurredAt,
    parts: message.parts,
    ...pickAgentSent(message),
    ...(() => {
      const attachments = readRemoteControlChatMessageAttachments(
        message.attachments,
      );
      return attachments === undefined ? {} : { attachments };
    })(),
  };
}

function remoteControlChatPartKey(part: unknown): string {
  if (!isObject(part)) return JSON.stringify(part);
  const kind = pickString(part, 'kind') ?? pickString(part, 'type') ?? 'part';
  if (kind === 'turn_timer') return kind;
  const data = isObject(part.data) ? part.data : {};
  const delegation = isObject(data.delegation) ? data.delegation : {};
  const delegationId = pickString(delegation, 'delegationId');
  if (kind === 'agent' && delegationId)
    return `${kind}:delegation:${delegationId}`;
  const toolUseId =
    pickString(data, 'toolUseId') ??
    pickString(data, 'tool_use_id') ??
    pickString(part, 'toolUseId') ??
    pickString(part, 'tool_use_id');
  if (toolUseId) return `${kind}:${toolUseId}`;
  const toolName = pickString(data, 'toolName') ?? pickString(part, 'toolName');
  return `${kind}:${toolName ?? JSON.stringify(part)}`;
}

function turnTimerPartCompletedAt(part: unknown): number | null {
  if (!isObject(part)) return null;
  const kind = pickString(part, 'kind') ?? pickString(part, 'type');
  if (kind !== 'turn_timer') return null;
  const data = isObject(part.data) ? part.data : {};
  return typeof data.completedAt === 'number' ? data.completedAt : null;
}

function mergeRemoteControlChatMessageParts(
  existing: unknown,
  incoming: unknown,
): unknown {
  if (incoming === undefined) return existing;
  if (!Array.isArray(existing) || existing.length === 0) return incoming;
  if (!Array.isArray(incoming) || incoming.length === 0) return existing;

  return mergeRemoteControlChatPartLists(existing, incoming, {
    legacyKey: remoteControlChatPartKey,
    mergeMatched: (existingPart, incomingPart): unknown => {
      if (
        remoteControlChatPartKey(incomingPart) === 'turn_timer' &&
        turnTimerPartCompletedAt(existingPart) !== null &&
        turnTimerPartCompletedAt(incomingPart) === null
      ) {
        return existingPart;
      }
      return mergeDelegationParts(existingPart, incomingPart);
    },
  });
}

function mergeRemoteControlChatMessageView(
  existing: RemoteControlChatMessageView | undefined,
  incoming: RemoteControlChatMessageView,
): RemoteControlChatMessageView {
  if (!existing) return incoming;
  const parts = mergeRemoteControlChatMessageParts(
    existing.parts,
    incoming.parts,
  );
  const agentSent = existing.agentSent ?? incoming.agentSent;
  return {
    ...existing,
    ...incoming,
    ...(parts === undefined ? {} : { parts }),
    ...(agentSent ? { agentSent } : {}),
  };
}

const COMPLETED_COMMAND_ID_LIMIT = 50;

function recordCompletedCommand(
  state: RemoteControlSessionShellState,
  commandId: string | undefined,
  result?: Record<string, unknown>,
  error?: string,
  refusal?: { code: string; message: string } | null,
): RemoteControlSessionShellState {
  if (!commandId) return state;
  const appended = [
    ...state.completedCommandIds.filter((id) => id !== commandId),
    commandId,
  ];
  const completedCommandIds =
    appended.length > COMPLETED_COMMAND_ID_LIMIT
      ? appended.slice(-COMPLETED_COMMAND_ID_LIMIT)
      : appended;
  const retainedIds = new Set(completedCommandIds);
  const nextResults = { ...state.completedCommandResults };
  const nextErrors = { ...state.failedCommandErrors };
  const nextRefusals = { ...state.failedCommandRefusals };
  if (refusal) nextRefusals[commandId] = refusal;
  else delete nextRefusals[commandId];
  if (result) nextResults[commandId] = result;
  else delete nextResults[commandId];
  if (error) nextErrors[commandId] = error;
  else delete nextErrors[commandId];
  const completedCommandResults = Object.fromEntries(
    Object.entries(nextResults).filter(([id]) => retainedIds.has(id)),
  );
  const failedCommandErrors = Object.fromEntries(
    Object.entries(nextErrors).filter(([id]) => retainedIds.has(id)),
  );
  return {
    ...state,
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    failedCommandRefusals: Object.fromEntries(
      Object.entries(nextRefusals).filter(([id]) => retainedIds.has(id)),
    ),
  };
}

function completedCommandResult(
  payload: unknown,
): Record<string, unknown> | undefined {
  if (!isObject(payload)) return undefined;
  if (isObject(payload.result)) return payload.result;
  if (isObject(payload.response)) return payload.response;
  return undefined;
}

function isChangedFilesGroup(
  value: unknown,
): value is RemoteControlChangedFilesGroup {
  return value === 'uncommitted' || value === 'committed';
}

function parseChangedFilesPageResult(
  value: unknown,
): RemoteControlChangedFilesPageResult | undefined {
  if (!isObject(value) || !isObject(value.changedFilesPage)) {
    return undefined;
  }
  const raw = value.changedFilesPage;
  const workspaceLocalId = pickString(raw, 'workspaceLocalId');
  const worktreeLocalId = pickString(raw, 'worktreeLocalId');
  const group = isChangedFilesGroup(raw.group) ? raw.group : undefined;
  if (!workspaceLocalId || !worktreeLocalId || !group) return undefined;

  if (raw.error === 'stale_cursor' || raw.error === 'invalid_cursor') {
    const cursor = pickString(raw, 'cursor');
    if (cursor === undefined) return undefined;
    return {
      changedFilesPage: {
        workspaceLocalId,
        worktreeLocalId,
        group,
        cursor,
        error: raw.error,
      },
    };
  }

  const revision = pickString(raw, 'revision');
  const total = raw.total;
  if (
    !revision ||
    !Array.isArray(raw.files) ||
    typeof total !== 'number' ||
    !Number.isInteger(total) ||
    total < 0 ||
    (Object.prototype.hasOwnProperty.call(raw, 'nextCursor') &&
      typeof raw.nextCursor !== 'string')
  ) {
    return undefined;
  }
  return {
    changedFilesPage: {
      workspaceLocalId,
      worktreeLocalId,
      group,
      revision,
      files: parseChangedFileList(raw.files),
      total,
      ...(typeof raw.nextCursor === 'string'
        ? { nextCursor: raw.nextCursor }
        : {}),
    },
  };
}

function keepLoadedChangedFilesPages(
  previous: RemoteControlChangedFilesEntity | undefined,
  next: RemoteControlChangedFilesEntity,
): RemoteControlChangedFilesEntity {
  const previousPage = previous?.page;
  const nextPage = next.page;
  if (
    previous === undefined ||
    previousPage === undefined ||
    nextPage === undefined ||
    previousPage.revision !== nextPage.revision
  ) {
    return next;
  }
  const loadedMore = (group: RemoteControlChangedFilesGroup): boolean => {
    const incompleteWithoutCursor =
      previousPage[group].nextCursor === undefined &&
      previous[group].length < previousPage[group].total;
    return (
      !incompleteWithoutCursor && previous[group].length > next[group].length
    );
  };
  if (!loadedMore('uncommitted') && !loadedMore('committed')) return next;
  const files = (
    group: RemoteControlChangedFilesGroup,
  ): RemoteControlChangedFileEntry[] =>
    loadedMore(group)
      ? [...next[group], ...previous[group].slice(next[group].length)]
      : next[group];
  const refetch: NonNullable<RemoteControlChangedFilesEntity['refetch']> = {};
  for (const group of ['uncommitted', 'committed'] as const) {
    const cursor = nextPage[group].nextCursor;
    if (loadedMore(group) && cursor !== undefined) {
      refetch[group] = {
        cursor,
        count: previous[group].length - next[group].length,
      };
    }
  }
  return {
    ...next,
    uncommitted: files('uncommitted'),
    committed: files('committed'),
    ...(Object.keys(refetch).length > 0 ? { refetch } : {}),
    page: {
      ...nextPage,
      uncommitted: loadedMore('uncommitted')
        ? previousPage.uncommitted
        : nextPage.uncommitted,
      committed: loadedMore('committed')
        ? previousPage.committed
        : nextPage.committed,
    },
  };
}

function clearChangedFilesRefetch(
  refetch: RemoteControlChangedFilesEntity['refetch'],
  group: RemoteControlChangedFilesGroup,
): RemoteControlChangedFilesEntity['refetch'] {
  if (refetch === undefined || refetch[group] === undefined) return refetch;
  const next = { ...refetch };
  delete next[group];
  return next;
}

function appendChangedFilesPage(
  state: RemoteControlSessionShellState,
  result: RemoteControlChangedFilesPageResult,
): RemoteControlSessionShellState {
  const pageResult = result.changedFilesPage;
  const entity = state.changedFiles[pageResult.worktreeLocalId];
  if (!entity || !entity.page) return state;

  const groupPage = entity.page[pageResult.group];
  if ('error' in pageResult) {
    if (groupPage.nextCursor !== pageResult.cursor) {
      if (entity.refetch?.[pageResult.group]?.cursor !== pageResult.cursor) {
        return state;
      }
      return {
        ...state,
        changedFiles: {
          ...state.changedFiles,
          [pageResult.worktreeLocalId]: {
            ...entity,
            refetch: clearChangedFilesRefetch(entity.refetch, pageResult.group),
          },
        },
      };
    }
    const page = {
      ...entity.page,
      [pageResult.group]: { total: groupPage.total },
    };
    return {
      ...state,
      changedFiles: {
        ...state.changedFiles,
        [pageResult.worktreeLocalId]: {
          ...entity,
          page,
          refetch: clearChangedFilesRefetch(entity.refetch, pageResult.group),
        },
      },
    };
  }

  if (pageResult.revision !== entity.page.revision) return state;
  const files = entity[pageResult.group];
  const fileIndexes = new Map<string, number>();
  files.forEach((file, index): void => {
    fileIndexes.set(JSON.stringify([file.repoId ?? '', file.filePath]), index);
  });
  const appended = [...files];
  let appendedNewFile = false;
  for (const file of pageResult.files) {
    const key = JSON.stringify([file.repoId ?? '', file.filePath]);
    const existingIndex = fileIndexes.get(key);
    if (existingIndex !== undefined) {
      appended[existingIndex] = file;
      continue;
    }
    fileIndexes.set(key, appended.length);
    appended.push(file);
    appendedNewFile = true;
  }
  const nextCursor = appendedNewFile
    ? pageResult.nextCursor
    : groupPage.nextCursor;
  const refetch = entity.refetch?.[pageResult.group];
  let nextRefetch = entity.refetch;
  if (!appendedNewFile && refetch !== undefined) {
    const remaining = refetch.count - pageResult.files.length;
    if (remaining > 0 && pageResult.nextCursor !== undefined) {
      nextRefetch = {
        ...entity.refetch,
        [pageResult.group]: {
          cursor: pageResult.nextCursor,
          count: remaining,
        },
      };
    } else {
      nextRefetch = clearChangedFilesRefetch(entity.refetch, pageResult.group);
    }
  }
  const page = {
    ...entity.page,
    [pageResult.group]: {
      total: groupPage.total,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  };
  return {
    ...state,
    changedFiles: {
      ...state.changedFiles,
      [pageResult.worktreeLocalId]: {
        ...entity,
        [pageResult.group]: appended,
        page,
        refetch: nextRefetch,
      },
    },
  };
}

function failedCommandError(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  if (typeof payload.error === 'string') return payload.error;
  if (isObject(payload.error) && typeof payload.error.message === 'string') {
    return payload.error.message;
  }
  if (typeof payload.message === 'string') return payload.message;
  return undefined;
}

export function applyRemoteControlEvent(
  state: RemoteControlSessionShellState,
  envelope: RemoteControlEventEnvelope,
): RemoteControlSessionShellState {
  switch (envelope.type) {
    case 'portal.state.snapshot':
      return applyRemoteControlStatePayload(
        state,
        envelope.payload,
        'snapshot',
      );
    case 'portal.state.delta':
      return applyRemoteControlStatePayload(state, envelope.payload, 'delta');
    case 'portal.command.completed': {
      const result = completedCommandResult(envelope.payload);
      const carriesChangedFilesPage =
        result !== undefined &&
        Object.prototype.hasOwnProperty.call(result, 'changedFilesPage');
      const pageResult = carriesChangedFilesPage
        ? parseChangedFilesPageResult(result)
        : undefined;
      const next = pageResult
        ? appendChangedFilesPage(state, pageResult)
        : state;
      return recordCompletedCommand(
        next,
        envelope.commandId,
        carriesChangedFilesPage ? undefined : result,
      );
    }
    case 'portal.command.failed': {
      const refusal = isObject(envelope.payload)
        ? readChatSendRefusal(envelope.payload.response)
        : null;
      return recordCompletedCommand(
        state,
        envelope.commandId,
        undefined,
        refusal?.message ??
          failedCommandError(envelope.payload) ??
          'The command failed.',
        refusal,
      );
    }
    case 'portal.app_advisor.event':
    case 'portal.chat.event': {
      const rawPayload = isObject(envelope.payload)
        ? (envelope.payload as Record<string, unknown>)
        : null;
      const payload =
        rawPayload && envelope.type === 'portal.app_advisor.event'
          ? { ...rawPayload, scope: 'app_advisor' }
          : rawPayload;
      const projected = payload ? projectChatEventPayload(payload) : null;
      if (!projected) return state;
      const filtered = state.chatMessages.filter(
        (m) =>
          !(
            m.scope === projected.scope &&
            m.localChatId === projected.localChatId &&
            m.localMessageId === projected.localMessageId
          ),
      );
      const existing = state.chatMessages.find(
        (m) =>
          m.scope === projected.scope &&
          m.localChatId === projected.localChatId &&
          m.localMessageId === projected.localMessageId,
      );
      const projectedOccurredAt =
        projected.occurredAt && projected.occurredAt !== EPOCH_ISO
          ? projected.occurredAt
          : envelope.occurredAt || projected.occurredAt;
      return {
        ...state,
        chatMessages: [
          ...filtered,
          mergeRemoteControlChatMessageView(existing, {
            ...projected,
            occurredAt: projectedOccurredAt,
          }),
        ],
      };
    }
    case 'portal.terminal.output': {
      const payload = isObject(envelope.payload)
        ? (envelope.payload as Record<string, unknown>)
        : undefined;
      const terminalId =
        pickString(payload, 'terminalLocalId') ??
        pickString(payload, 'terminalId');
      const chunk = payload?.chunk;
      if (!terminalId || typeof chunk !== 'string') return state;
      const prior = state.terminalBuffers[terminalId] ?? '';
      const merged = (prior + chunk).slice(-65_536);
      const terminalBuffers = {
        ...state.terminalBuffers,
        [terminalId]: merged,
      };
      const sessionIdx = state.terminalSessions.findIndex(
        (s) => s.terminalLocalId === terminalId,
      );
      let terminalSessions = state.terminalSessions;
      if (sessionIdx !== -1) {
        terminalSessions = state.terminalSessions.slice();
        terminalSessions[sessionIdx] = {
          ...terminalSessions[sessionIdx],
          buffer: merged,
        };
      }
      return {
        ...state,
        terminalBuffers,
        terminalSessions,
      };
    }
    case 'portal.diff.snapshot': {
      const payload = isObject(envelope.payload)
        ? (envelope.payload as Record<string, unknown>)
        : undefined;
      const filePath = pickString(payload, 'filePath');
      const patch = pickString(payload, 'patch') ?? '';
      if (!filePath) return state;
      const rangeLabel = pickString(payload, 'rangeLabel') ?? '';
      const workspaceLocalId = pickString(payload, 'workspaceLocalId');
      const worktreeLocalId = pickString(payload, 'worktreeLocalId');
      const repoId = pickString(payload, 'repoId');
      const cacheKey = diffSnapshotCacheKey({
        worktreeLocalId,
        repoId,
        filePath,
        rangeLabel: rangeLabel.length > 0 ? rangeLabel : undefined,
      });
      return {
        ...state,
        diffSnapshots: {
          ...state.diffSnapshots,
          [cacheKey]: {
            filePath,
            repoId,
            patch,
            rangeLabel,
            workspaceLocalId,
            worktreeLocalId,
          },
        },
      };
    }
    case 'portal.file.snapshot': {
      const payload = isObject(envelope.payload)
        ? (envelope.payload as Record<string, unknown>)
        : undefined;
      const rawFilePath = payload?.filePath;
      const filePath =
        typeof rawFilePath === 'string' ? rawFilePath : undefined;
      if (filePath === undefined) return state;
      const fileRootLocalId = pickString(payload, 'fileRootLocalId') ?? '';
      if (fileRootLocalId === '' && filePath === '') return state;
      const cacheKey = fileRootLocalId
        ? `${fileRootLocalId}:${filePath}`
        : filePath;
      let next = state;
      if (typeof payload?.contents === 'string') {
        next = {
          ...next,
          filePreviews: {
            ...next.filePreviews,
            [cacheKey]: {
              fileRootLocalId,
              relativePath: filePath,
              contents: payload.contents,
              truncated: pickBoolean(payload, 'truncated') === true,
              modifiedAtMs: pickNumber(payload, 'modifiedAtMs'),
              unsupported: pickBoolean(payload, 'unsupported'),
            },
          },
        };
      }
      if (Array.isArray(payload?.tree)) {
        next = applyRemoteControlEntity(next, {
          entityType: 'file_tree',
          localId: cacheKey,
          payload,
        });
      }
      return next;
    }
    case 'portal.script.event': {
      return applyFeatureEvent(state, envelope.payload, 'script');
    }
    case 'portal.hook.event': {
      return applyFeatureEvent(state, envelope.payload, 'hook');
    }
    case 'portal.plan.event': {
      return applyFeatureEvent(state, envelope.payload, 'plan');
    }
    case 'portal.pipeline.event': {
      return applyFeatureEvent(
        state,
        envelope.payload,
        'pipeline',
        envelope.commandId,
      );
    }
    default:
      return state;
  }
}

function applyFeatureEvent(
  state: RemoteControlSessionShellState,
  payload: unknown,
  feature: 'script' | 'hook' | 'plan' | 'pipeline',
  commandId?: string,
): RemoteControlSessionShellState {
  if (!isObject(payload)) return state;

  const kind = pickString(payload, 'kind') ?? 'upsert';
  if (kind === 'remove') {
    const entityType = pickString(payload, 'entityType');
    const localId = pickString(payload, 'localId');
    if (!entityType || !localId) return state;
    return removeEntityReference(state, {
      entityType,
      localId,
      parentLocalId: pickString(payload, 'parentLocalId'),
    });
  }

  const entityRaw = isObject(payload.entity)
    ? (payload.entity as Record<string, unknown>)
    : payload;
  const entityType =
    pickString(entityRaw, 'entityType') ??
    pickString(entityRaw, 'type') ??
    defaultFeatureEntityType(feature, entityRaw);
  const localId =
    pickString(entityRaw, 'localId') ?? pickString(entityRaw, 'id');
  if (!entityType || !localId) return state;

  const entityPayload = isObject(entityRaw.payload)
    ? entityRaw.payload
    : entityRaw;
  return applyRemoteControlEntity(state, {
    entityType,
    localId,
    parentLocalId: pickString(entityRaw, 'parentLocalId') ?? null,
    payload:
      feature === 'pipeline' && entityType === 'pipeline_run' && commandId
        ? { ...entityPayload, commandId }
        : entityPayload,
  });
}

function defaultFeatureEntityType(
  feature: 'script' | 'hook' | 'plan' | 'pipeline',
  raw: Record<string, unknown>,
): string | undefined {
  const looksLikeRun = typeof raw.status === 'string';
  switch (feature) {
    case 'script':
      return looksLikeRun ? 'script_run' : 'script_descriptor';
    case 'hook':
      return looksLikeRun ? 'hook_run' : 'hook_descriptor';
    case 'plan':
      return 'plan';
    case 'pipeline':
      return looksLikeRun ? 'pipeline_run' : 'pipeline';
  }
}

function removeEntity(
  state: RemoteControlSessionShellState,
  entityType: string,
  localId: string,
): RemoteControlSessionShellState {
  switch (entityType) {
    case 'provider_usage':
      return localId === REMOTE_CONTROL_PROVIDER_USAGE_LOCAL_ID
        ? { ...state, providerUsage: undefined }
        : state;
    case 'workspace':
      return { ...state, workspaces: removeById(state.workspaces, localId) };
    case 'worktree':
      return { ...state, worktrees: removeById(state.worktrees, localId) };
    case 'worktree_summary':
      return {
        ...state,
        worktreeSummaries: removeById(state.worktreeSummaries, localId),
      };
    case 'standalone_chat':
      return {
        ...state,
        standaloneChats: removeById(state.standaloneChats, localId),
      };
    case 'script_descriptor':
      return {
        ...state,
        scriptDescriptors: removeById(state.scriptDescriptors, localId),
      };
    case 'script_run':
      return { ...state, scriptRuns: removeById(state.scriptRuns, localId) };
    case 'hook_descriptor':
      return {
        ...state,
        hookDescriptors: removeById(state.hookDescriptors, localId),
      };
    case 'hook_run':
      return { ...state, hookRuns: removeById(state.hookRuns, localId) };
    case 'plan':
      return { ...state, plans: removeById(state.plans, localId) };
    case 'pipeline':
      return { ...state, pipelines: removeById(state.pipelines, localId) };
    case 'pipeline_run':
      return {
        ...state,
        pipelineRuns: removeById(state.pipelineRuns, localId),
      };
    case 'file_root':
      return { ...state, fileRoots: removeById(state.fileRoots, localId) };
    case 'terminal_session':
      return {
        ...state,
        terminalSessions: removeById(state.terminalSessions, localId),
      };
    case 'chat_summary':
      return {
        ...state,
        chatSummaries: state.chatSummaries.filter(
          (s) => s.localId !== localId && s.chatId !== localId,
        ),
      };
    case 'app_advisor_item_groups':
      return { ...state, appAdvisorItemGroups: [] };
    case 'app_advisor_chat':
      return {
        ...state,
        appAdvisorChats: (state.appAdvisorChats ?? []).filter(
          (s) => s.localId !== localId && s.chatId !== localId,
        ),
      };
    case 'chat_todo':
      return state;
    default:
      return state;
  }
}

function removeRecordKeys<T>(
  record: Record<string, T>,
  keys: Array<string | undefined>,
): Record<string, T> {
  const next = { ...record };
  for (const key of keys) {
    if (key) delete next[key];
  }
  return next;
}

function removeEntityReference(
  state: RemoteControlSessionShellState,
  removal: {
    entityType: string;
    localId: string;
    parentLocalId?: string;
  },
): RemoteControlSessionShellState {
  const { entityType, localId, parentLocalId } = removal;
  if (entityType === 'watcher')
    return {
      ...state,
      watchers: (state.watchers ?? []).filter(
        (row) =>
          row.id !== localId ||
          (parentLocalId !== undefined &&
            worktreeScopedParentLocalId(row.projectId, row.worktreeId) !==
              parentLocalId),
      ),
    };
  const matchesParent = (row: ParentScopedEntity): boolean =>
    parentLocalId === undefined ||
    (row.worktreeLocalId ?? row.workspaceLocalId) === parentLocalId ||
    (row.workspaceLocalId !== undefined &&
      row.worktreeLocalId !== undefined &&
      worktreeScopedParentLocalId(row.workspaceLocalId, row.worktreeLocalId) ===
        parentLocalId);
  const removeScopedRows = <T extends ParentScopedEntity>(rows: T[]): T[] =>
    rows.filter((row) => row.localId !== localId || !matchesParent(row));
  switch (entityType) {
    case 'worktree':
      return {
        ...state,
        worktrees: removeScopedRows(state.worktrees),
      };
    case 'background_process':
      return {
        ...state,
        backgroundProcesses: removeScopedRows(state.backgroundProcesses),
      };
    case 'file_root':
      return {
        ...state,
        fileRoots: removeScopedRows(state.fileRoots),
      };
    case 'terminal_session':
      return {
        ...state,
        terminalSessions: removeById(state.terminalSessions, localId),
        terminalBuffers: removeRecordKeys(state.terminalBuffers, [localId]),
      };
    case 'chat_summary':
      return {
        ...state,
        chatSummaries: state.chatSummaries.filter(
          (s) => s.localId !== localId && s.chatId !== localId,
        ),
      };
    case 'app_advisor_chat':
      return {
        ...state,
        appAdvisorChats: (state.appAdvisorChats ?? []).filter(
          (s) => s.localId !== localId && s.chatId !== localId,
        ),
      };
    case 'worktree_summary':
      return {
        ...state,
        worktreeSummaries: removeScopedRows(state.worktreeSummaries),
      };
    case 'script_descriptor':
      return {
        ...state,
        scriptDescriptors: removeScopedRows(state.scriptDescriptors),
      };
    case 'script_run':
      return { ...state, scriptRuns: removeScopedRows(state.scriptRuns) };
    case 'hook_descriptor':
      return {
        ...state,
        hookDescriptors: removeScopedRows(state.hookDescriptors),
      };
    case 'hook_run':
      return { ...state, hookRuns: removeScopedRows(state.hookRuns) };
    case 'plan':
      return { ...state, plans: removeScopedRows(state.plans) };
    case 'pipeline':
      return { ...state, pipelines: removeScopedRows(state.pipelines) };
    case 'pipeline_run':
      return {
        ...state,
        pipelineRuns: removeScopedRows(state.pipelineRuns),
      };
    case 'chat_todo':
      return {
        ...state,
        todoLists: state.todoLists.filter(
          (todo) =>
            (todo.localId !== localId && todo.chatId !== localId) ||
            (parentLocalId !== undefined &&
              `${todo.workspaceLocalId}:${todo.worktreeLocalId}` !==
                parentLocalId),
        ),
      };
    case 'changed_files':
      return {
        ...state,
        changedFiles: removeRecordKeys(state.changedFiles, [
          localId,
          parentLocalId,
        ]),
      };
    case 'diff_snapshot':
      return {
        ...state,
        diffSnapshots: removeRecordKeys(state.diffSnapshots, [
          localId,
          parentLocalId,
        ]),
      };
    case 'pr_status':
      return {
        ...state,
        prStatuses: removeRecordKeys(state.prStatuses, [
          localId,
          parentLocalId,
        ]),
      };
    case 'file_tree':
      return {
        ...state,
        fileTree: removeRecordKeys(state.fileTree, [localId, parentLocalId]),
      };
    case 'file_preview':
      return {
        ...state,
        filePreviews: removeRecordKeys(state.filePreviews, [
          localId,
          parentLocalId,
        ]),
      };
    default:
      return removeEntity(state, entityType, localId);
  }
}

export type { RemoteControlEntityEnvelope };
