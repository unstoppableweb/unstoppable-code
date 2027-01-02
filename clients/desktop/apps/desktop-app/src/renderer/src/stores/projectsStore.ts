import { registeredHostedSettingsClient } from '@/client/hosted-settings-client-registry';
import type { OnBackgroundTurnNeedsPerson } from '@/lib/app-actions/request-presentation';
import { recommendationAudience } from '@/lib/organizationRecommendations';
import {
  resolveClientAppError,
  reportClientAppError,
} from '@canopy/desktop-instrumentation/client';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import { createWorktreeCreationActions } from './projectsStore.worktreeCreation';
import {
  takeHeldWorkspaceRevision,
  withRevisionRefresh,
} from './workspace-revision-edits';
import type {
  ProjectsLoadResult,
  WorkspaceReadRevisions,
} from '@canopy/desktop-shared/workspace-read-revisions';
import {
  AppErrorSchema,
  createAppError,
  toAppError,
  type AppError,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { formatWorktreePrepareFailure } from '@canopy/ui-shared';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { isRetiredTemporaryWorkspace } from '@canopy/desktop-shared/lib/workspace-visibility';
import {
  mergeWorkspaceDriftReads,
  type WorkspaceDriftRead,
} from '@canopy/desktop-shared/lib/workspace-drift-reads';
import {
  sameJsonValue,
  offerLifecycleJournalQuarantine,
} from '@canopy/app-state';
import { purgeTerminalWorktree } from '@canopy/app-state/terminal';
import { worktreeNameFromId } from '@canopy/protocol/worktree-branch-names';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { create } from 'zustand';
import { arrayMove } from '@dnd-kit/sortable';
import {
  getScriptCommand,
  getScriptDevServerPattern,
  getScriptInteractive,
  getScriptShellDefinition,
  shouldRefreshDiscoveryAfterScriptLifecycle,
} from '@canopy/desktop-shared/scripts';
import type {
  ProjectLifecycleScriptName,
  ScriptOverrides,
} from '@canopy/desktop-shared/scripts';
import type { HookOverrides } from '@canopy/desktop-shared/hooks';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/desktop-shared/types';
import type {
  ActivitySectionId,
  AdhocExistingWorktreeCombineRequest,
  AdhocExistingWorktreeCombineResponse,
  AdhocMultiRepoCombineRequest,
  AdhocMultiRepoCombineResponse,
  ApplyRecommendedPluginsResponse,
  ChatTabPluginSelections,
  CreateOrgMemberCodeProjectRequest,
  CreateOrgMemberCodeProjectResult,
  CreateOrgMemberMultiRepoProjectRequest,
  CreateOrgMemberMultiRepoProjectResult,
  DependentBaseBranchUpdate,
  DiffStats,
  DiffStatsBatchResponseItem,
  HookChatPluginDependencyItem,
  InspectRecommendedPluginsResponse,
  MultiRepoSidebarItem,
  RecommendedPluginItem,
  RepoBranchInfo,
  RepoSelection,
  ScriptRunResponse,
  SidebarItem,
  SidebarSortMode,
  SidebarItemsLoadWarning,
  SidebarItemsSaveOptions,
  SingleRepoSidebarItem,
  SplitTemporaryWorkspaceCompleteEvent,
  SplitTemporaryWorkspaceResponse,
  SplitTemporaryWorkspaceSelection,
  WorkspaceDriftSummary,
  WorkspaceType,
  WorkspaceReferenceRepoStatus,
  WorkspaceReferenceRepoStatusEvent,
  WorkspaceRepoData,
  WorkspaceWorktreeRepairIssue,
  WorktreeData,
  WorktreeBranchChangedEvent,
  WorkspaceWorktreesUpdatedEvent,
  WorktreeDiscoveryEvent,
  WorktreeEffectiveOverrides,
  WorktreeGitFailedEvent,
  WorktreeGitReadyEvent,
  WorktreeNeedsRepairEvent,
  WorktreeHealthCheckResponse,
  WorktreeHealthIssue,
  WorktreePrStatus,
  RelayedActionReference,
} from '@canopy/desktop-shared/types';
import { useChatStore } from './chatStore';
import { useOllamaConnectionBannerStore } from './ollamaConnectionBannerStore';
import { markStartPageSuppressed } from '@/lib/panels/start-page-suppression';
import { makeWorktreePanelKey } from './panelLayoutStore';
import { rebindPromptStashScope } from '@/lib/promptStashStorage';
import { notifyWorktreeRemoved } from '@/lib/worktree-removal-listeners';
import {
  awaitPendingRemovalHoldForE2e,
  useArchivedContainersStore,
} from './archivedContainersStore';
import {
  requestChangedFilesRefresh,
  clearWorktreeActivity,
  reconcileChangedFilesAfterStats,
} from './changedFilesRefreshRuntime';
import { useFileListStore } from './fileListStore';
import { shareUnchangedProjects } from './projects-structural-sharing';
import { failureDetails, raiseActivityFailure } from './actionFailureStore';
import {
  pinFailureCopy,
  sidebarFailureMeta,
} from '@/lib/sidebar-failure-toast';
import { useGitHubStore } from './githubStore';
import { clearFailureToast } from './toastStore';
import { useHooksStore } from './hooksStore';
import { usePipelineRunsStore } from './pipelineRunsStore';
import {
  resetWorktreeIncarnationRendererState,
  trackWorktreeIncarnations,
} from './worktreeIncarnations';
import {
  applyProjectMetadataChanges,
  buildDiffStatsChangeSignature,
  buildDiffStatsState,
  collectRefreshableWorktrees,
  collectRemoteCleanDiffStatTransitions,
  computeNextDiffStatsPollState,
  createDiffStatsKey,
  createDiffStatsRequests,
  detectProjectMetadataChanges,
  DIFF_STATS_BACKGROUND_BATCH_LIMIT,
  DIFF_STATS_RECENT_ACTIVITY_WINDOW_MS,
  emptyDiffStatsState,
  getSidebarStatsRequestMode,
  invalidateChangedFileLists,
  planScheduledDiffStatsBatch,
  pruneDiffStatsState,
  registerPrPolling,
  stabilizeDiffStatsState,
  type DiffStatsRequest,
  type DiffStatsState,
  type RefreshableWorktreeRef,
} from './projectsStore.diffStats';
import {
  getWorktreeDiffStatsActivityAtMs,
  initialPersistedDiffStatsState,
  markWorktreeDiffStatsActivityKey,
  pruneWorktreeDiffStatsRuntime,
  updatePersistedDiffStatsState,
  worktreeDiffStatsActivityAtMs,
  worktreeDiffStatsPollStates,
} from './projectsStore.diffStatsRuntime';
import {
  createFastDiffStatsQueue,
  type FastDiffStatsEnqueueOptions,
} from './projectsStore.fastDiffStatsQueue';
import {
  hasActiveWorkspaceLifecycleRun,
  isScriptRunActive,
  useScriptsStore,
} from './scriptsStore';
import {
  createProjectScriptDescriptor,
  createWorkspaceRootScriptDescriptor,
  createWorkspaceRepoScriptDescriptor,
} from '@/lib/scriptDescriptors';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { nonBlankName, worktreeNameForId } from '@/lib/worktreeNameForId';
import { registerWorkspaceIds } from '@/lib/cowork-registry';
import { isWebCoreScope } from '@/lib/chat-authority';
import { resolveSidebarSortMode } from '@/lib/sidebar-ordering';
import {
  assertWorktreeRemovalAdmitted,
  throwIfArchiveRefused,
} from '@/lib/worktreeRemovalAdmission';
import {
  computeWorktreeGroups,
  flattenVisibleWorktreeGroupOrder,
  resolveTrackedBaseBranchFallback,
} from '@/components/worktree/worktree-grouping';
import { useBranchGroupingPreferenceStore } from './branchGroupingPreferenceStore';
import {
  applySingleRepoWorktreeSourceScripts,
  createAppliedProjectWorktreeScriptsKey,
  getSingleRepoWorktreeEffectiveScripts,
  type AppliedProjectWorktreeScripts,
} from '@/lib/projectWorktreeScripts';
import {
  applySingleRepoWorktreeSourceHooks,
  createAppliedProjectWorktreeHooksKey,
  type AppliedProjectWorktreeHooks,
} from '@/lib/projectWorktreeHooks';
import type { EditableScripts } from '@/lib/editableScripts';
import type { EditableHooks } from '@/lib/editableHooks';

interface PendingTaskBranchNaming {
  text: string;
  chatId?: string;
  selectedRepoId?: string;
}

export class TeardownFailedError extends Error {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly repoName?: string;
  readonly output: string;
  readonly timedOut: boolean;
  deleteBranch?: boolean;
  expectedBranchName?: string;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;

  constructor(fields: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    repoName?: string;
    output: string;
    timedOut: boolean;
  }) {
    super('Teardown script failed');
    this.name = 'TeardownFailedError';
    this.projectId = fields.projectId;
    this.worktreeId = fields.worktreeId;
    this.repoId = fields.repoId;
    this.repoName = fields.repoName;
    this.output = fields.output;
    this.timedOut = fields.timedOut;
  }
}

interface PendingWorkspaceRepair {
  workspaceId: string;
  workspaceName: string;
  id: string;
  displayName: string;
  branchName: string;
  repairIssues: WorkspaceWorktreeRepairIssue[];
  existingBranch?: string;
  trackedRepoBaseBranches?: Record<string, string>;
}

export interface ArchiveWorktreeOptions {
  deleteBranch?: boolean;
  expectedBranchName?: string;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
  onUiRemoved?: () => void;
}

export interface PendingHookChatPluginInstallPrompt {
  projectId: string;
  worktreeId: string;
  worktreeLabel: string;
  items: HookChatPluginDependencyItem[];
}

export interface PendingRecommendedPluginPrompt {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  scopeLabel: string;
  items: RecommendedPluginItem[];
  requirements: InspectRecommendedPluginsResponse['requirements'];
  organization?: { readonly setupProjectId: string };
}

function normalizePausedHookKeys(keys: string[]): string[] {
  return Array.from(new Set(keys.filter((key) => key.length > 0))).sort();
}

function areStringArraysEqual(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function getCurrentDiffStatsState(
  state: Pick<
    ProjectsState,
    | 'diffStats'
    | 'commitsAhead'
    | 'baseBranches'
    | 'defaultBranches'
    | 'uncommittedChanges'
    | 'hasRemoteTracking'
    | 'hasOriginRemote'
    | 'hasBranchBeenPushed'
    | 'hasUnpushedCommits'
    | 'hasUnpulledCommits'
    | 'repoBranches'
    | 'baseBranchExistsLocally'
    | 'baseBranchExistsInRemote'
  >,
): DiffStatsState {
  return {
    diffStats: state.diffStats,
    commitsAhead: state.commitsAhead,
    baseBranches: state.baseBranches,
    defaultBranches: state.defaultBranches,
    uncommittedChanges: state.uncommittedChanges,
    hasRemoteTracking: state.hasRemoteTracking,
    hasOriginRemote: state.hasOriginRemote,
    hasBranchBeenPushed: state.hasBranchBeenPushed,
    hasUnpushedCommits: state.hasUnpushedCommits,
    hasUnpulledCommits: state.hasUnpulledCommits,
    repoBranches: state.repoBranches,
    baseBranchExistsLocally: state.baseBranchExistsLocally,
    baseBranchExistsInRemote: state.baseBranchExistsInRemote,
  };
}

function diffStatsStateHasEntries(state: DiffStatsState): boolean {
  return (
    Object.keys(state.diffStats).length > 0 ||
    Object.keys(state.commitsAhead).length > 0 ||
    Object.keys(state.baseBranches).length > 0 ||
    Object.keys(state.defaultBranches).length > 0 ||
    Object.keys(state.uncommittedChanges).length > 0 ||
    Object.keys(state.hasRemoteTracking).length > 0 ||
    Object.keys(state.hasOriginRemote).length > 0 ||
    Object.keys(state.hasBranchBeenPushed).length > 0 ||
    Object.keys(state.hasUnpushedCommits).length > 0 ||
    Object.keys(state.hasUnpulledCommits).length > 0 ||
    Object.keys(state.repoBranches).length > 0 ||
    Object.keys(state.baseBranchExistsLocally).length > 0 ||
    Object.keys(state.baseBranchExistsInRemote).length > 0
  );
}

function mergeDiffStatsStateForKeys(
  previous: DiffStatsState,
  partial: DiffStatsState,
  keys: Set<string>,
  diffOnlyKeys: ReadonlySet<string> = new Set(),
): DiffStatsState {
  const next: DiffStatsState = {
    diffStats: { ...previous.diffStats },
    commitsAhead: { ...previous.commitsAhead },
    baseBranches: { ...previous.baseBranches },
    defaultBranches: { ...previous.defaultBranches },
    uncommittedChanges: { ...previous.uncommittedChanges },
    hasRemoteTracking: { ...previous.hasRemoteTracking },
    hasOriginRemote: { ...previous.hasOriginRemote },
    hasBranchBeenPushed: { ...previous.hasBranchBeenPushed },
    hasUnpushedCommits: { ...previous.hasUnpushedCommits },
    hasUnpulledCommits: { ...previous.hasUnpulledCommits },
    repoBranches: { ...previous.repoBranches },
    baseBranchExistsLocally: { ...previous.baseBranchExistsLocally },
    baseBranchExistsInRemote: { ...previous.baseBranchExistsInRemote },
  };

  keys.forEach((key) => {
    delete next.diffStats[key];
    if (diffOnlyKeys.has(key)) {
      return;
    }
    delete next.commitsAhead[key];
    delete next.baseBranches[key];
    delete next.defaultBranches[key];
    delete next.uncommittedChanges[key];
    delete next.hasRemoteTracking[key];
    delete next.hasOriginRemote[key];
    delete next.hasBranchBeenPushed[key];
    delete next.hasUnpushedCommits[key];
    delete next.hasUnpulledCommits[key];
    delete next.repoBranches[key];
    delete next.baseBranchExistsLocally[key];
    delete next.baseBranchExistsInRemote[key];
  });

  return {
    diffStats: { ...next.diffStats, ...partial.diffStats },
    commitsAhead: { ...next.commitsAhead, ...partial.commitsAhead },
    baseBranches: { ...next.baseBranches, ...partial.baseBranches },
    defaultBranches: { ...next.defaultBranches, ...partial.defaultBranches },
    uncommittedChanges: {
      ...next.uncommittedChanges,
      ...partial.uncommittedChanges,
    },
    hasRemoteTracking: {
      ...next.hasRemoteTracking,
      ...partial.hasRemoteTracking,
    },
    hasOriginRemote: { ...next.hasOriginRemote, ...partial.hasOriginRemote },
    hasBranchBeenPushed: {
      ...next.hasBranchBeenPushed,
      ...partial.hasBranchBeenPushed,
    },
    hasUnpushedCommits: {
      ...next.hasUnpushedCommits,
      ...partial.hasUnpushedCommits,
    },
    hasUnpulledCommits: {
      ...next.hasUnpulledCommits,
      ...partial.hasUnpulledCommits,
    },
    repoBranches: { ...next.repoBranches, ...partial.repoBranches },
    baseBranchExistsLocally: {
      ...next.baseBranchExistsLocally,
      ...partial.baseBranchExistsLocally,
    },
    baseBranchExistsInRemote: {
      ...next.baseBranchExistsInRemote,
      ...partial.baseBranchExistsInRemote,
    },
  };
}

export type PendingWorktreeScrollReason = 'created' | 'selected';

export interface PendingWorktreeScroll {
  projectId: string;
  worktreeId: string;
  reason: PendingWorktreeScrollReason;
}

interface WorktreeFailure extends InlineFailure {
  displayErrorCode?: AppErrorCode;
  recordedError?: AppError;
}

export interface ProjectsState {
  projects: SidebarItem[];
  projectsLoadCount: number;
  workspaceRevisions: WorkspaceReadRevisions | null;
  isLoading: boolean;
  hasHydratedProjects: boolean;
  projectInventoryStatus: 'unhydrated' | 'loading' | 'ready' | 'error';
  projectInventorySnapshot: {
    projects: readonly SidebarItem[];
    startedAt: number;
  } | null;
  projectLoadWarningKeys: Set<string>;
  failedWorkspaceIds: Set<string>;
  projectLoadWarnings: readonly SidebarItemsLoadWarning[];
  appliedProjectWorktreeScripts: AppliedProjectWorktreeScripts;
  appliedProjectWorktreeHooks: AppliedProjectWorktreeHooks;
  diffStats: Record<string, DiffStats>;
  commitsAhead: Record<string, boolean>;
  baseBranches: Record<string, string | null>;
  defaultBranches: Record<string, string | null>;
  uncommittedChanges: Record<string, boolean>;
  hasRemoteTracking: Record<string, boolean>;
  hasOriginRemote: Record<string, boolean>;
  hasBranchBeenPushed: Record<string, boolean>;
  hasUnpushedCommits: Record<string, boolean>;
  hasUnpulledCommits: Record<string, boolean>;
  repoBranches: Record<string, RepoBranchInfo[]>;
  baseBranchExistsLocally: Record<string, boolean>;
  baseBranchExistsInRemote: Record<string, boolean>;
  workspaceDrift: Record<string, WorkspaceDriftSummary>;
  discoveryLoading: Set<string>;
  creatingWorktreeForProject: Set<string>;
  hiddenWorkspaceIds: string[];
  temporaryHiddenWorkspaceId: string | null;
  hydrateHiddenWorkspaceIds: (ids: string[]) => void;
  recentlyAddedProjectIds: ReadonlySet<string>;
  detectRecentlyAddedProjects: () => void;
  clearRecentlyAddedProjectTimers: () => void;
  setHiddenWorkspaceIds: (ids: string[]) => void;
  pendingScrollToWorktree: PendingWorktreeScroll | null;
  requestScrollToWorktree: (
    projectId: string,
    worktreeId: string,
    reason?: PendingWorktreeScrollReason,
  ) => void;
  clearPendingScrollToWorktree: () => void;
  tearingDownWorktrees: Set<string>;
  archivingWorktrees: Set<string>;
  pendingWorkspaceRepair: PendingWorkspaceRepair | null;
  workspaceRepairPending: boolean;
  pendingHookChatPluginInstallPrompt: PendingHookChatPluginInstallPrompt | null;
  inspectHookChatPluginDependencies: (
    projectId: string,
    worktreeId: string,
    worktreeLabel?: string,
  ) => Promise<void>;
  dismissPendingHookChatPluginInstallPrompt: () => void;
  pendingRecommendedPluginPrompt: PendingRecommendedPluginPrompt | null;
  inspectRecommendedPlugins: (
    projectId: string,
    worktreeId: string,
    options?: { repoId?: string; label?: string; force?: boolean },
  ) => Promise<void>;
  applyRecommendedPlugins: (args: {
    projectId: string;
    worktreeId: string;
    repoId?: string;
    selectedKeys: string[];
    optOutKeys: string[];
    clearOptOutKeys?: string[];
    dismissPromptOnSuccess?: boolean;
  }) => Promise<ApplyRecommendedPluginsResponse>;
  dismissPendingRecommendedPluginPrompt: (options?: {
    remember?: boolean;
  }) => void;
  worktreeError: WorktreeFailure | null;
  clearWorktreeError: () => void;
  branchRenameRequest: { projectId: string; worktreeId: string } | null;
  requestBranchRename: (projectId: string, worktreeId: string) => void;
  clearBranchRenameRequest: () => void;
  ensureWorktreeEffective: (
    projectId: string,
    worktreeIds: readonly string[],
  ) => Promise<boolean>;
  loadProjects: (options?: {
    silent?: boolean;
    requireSuccess?: boolean;
    onSettled?: (settledBy: ProjectsLoadResult) => void;
  }) => Promise<void>;
  branchInfoRequest: { projectId: string; worktreeId: string } | null;
  requestBranchInfo: (projectId: string, worktreeId: string) => void;
  clearBranchInfoRequest: () => void;
  saveProjects: (
    items?: SidebarItem[],
    options?: SidebarItemsSaveOptions,
  ) => Promise<void>;
  browseForRepo: () => Promise<RepoSelection | null>;
  addLocalRepo: (
    repoPath: string,
    options?: { activate?: boolean },
  ) => Promise<{ id: string; type: WorkspaceType } | null>;
  addRemoteRepo: (
    remoteUrl: string,
    destinationDir: string,
    options?: {
      privateMemory?: boolean;
      jobId?: string;
    },
  ) => Promise<string | null>;
  initLocalRepo: (name: string) => Promise<string | null>;
  createOrgMemberCodeProject: (
    request: CreateOrgMemberCodeProjectRequest,
  ) => Promise<CreateOrgMemberCodeProjectResult>;
  createOrgMemberMultiRepoProject: (
    request: CreateOrgMemberMultiRepoProjectRequest,
  ) => Promise<CreateOrgMemberMultiRepoProjectResult>;
  removeProject: (projectId: string) => Promise<void>;
  createWorktree: (
    projectId: string,
    options?: CreateWorktreeOptions,
  ) => Promise<
    | {
        id: string;
        setupPhase?: 'git-pending' | 'git-ready';
        botHold?: true;
      }
    | undefined
  >;
  registerCreatedWorkspaceWorktree: (
    projectId: string,
    created: CreatedWorktreeRegistration,
    options?: Pick<CreateWorktreeOptions, 'select' | 'onRegistered'>,
  ) => Promise<WorktreeData | null>;
  archiveWorktree: (
    projectId: string,
    worktreeId: string,
    options?: ArchiveWorktreeOptions,
  ) => Promise<void>;
  reconcileArchivedWorktree: (
    projectId: string,
    worktreeId: string,
    options?: { removedTemporaryWorkspaceId?: string },
  ) => Promise<void>;
  forceArchiveWorktree: (
    projectId: string,
    worktreeId: string,
    options?: ArchiveWorktreeOptions,
  ) => Promise<void>;
  toggleCollapsed: (projectId: string) => Promise<void>;
  reorderProjects: (
    activeProjectId: string,
    overProjectId: string,
  ) => Promise<void>;
  reorderWorktrees: (
    projectId: string,
    activeWorktreeId: string,
    overWorktreeId: string,
  ) => Promise<void>;
  reorderActivitySections: (
    projectId: string,
    newOrder: ActivitySectionId[],
  ) => Promise<void>;
  getBaseBranch: (
    projectId: string,
    worktreeId: string,
  ) => string | null | undefined;
  refreshDiffStats: () => Promise<void>;
  refreshDiffStatsScheduled: () => Promise<void>;
  refreshWorktreeDiffStats: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  refreshWorktreeDiffStatsVerified: (
    projectId: string,
    worktreeId: string,
  ) => Promise<boolean>;
  refreshWorktreeDiffStatsFromRemote: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  refreshWorktreesDiffStatsFromRemote: (
    worktrees: RefreshableWorktreeRef[],
  ) => Promise<void>;
  fastRefreshWorktreeDiffStats: (
    projectId: string,
    worktreeId: string,
    options?: FastDiffStatsEnqueueOptions,
  ) => void;
  retryWorktreeHealthCheck: (
    projectId: string,
    worktreeId: string,
  ) => Promise<WorktreeHealthCheckResponse>;
  refreshWorkspaceDrift: (items?: SidebarItem[]) => Promise<void>;
  workspaceReferenceRepoStatus: Record<
    string,
    WorkspaceReferenceRepoStatus | null
  >;
  pendingTaskBranchNamings: Record<string, PendingTaskBranchNaming>;
  enqueuePendingTaskBranchNaming: (
    projectId: string,
    worktreeId: string,
    text: string,
    options?: { chatId?: string; selectedRepoId?: string },
  ) => void;
  clearPendingTaskBranchNaming: (projectId: string, worktreeId: string) => void;
  subscribeToWorktreeGitLifecycleEvents: () => () => void;
  subscribeToWorkspaceReferenceRepoEvents: () => () => void;
  setWorktreeStatus: (
    projectId: string,
    worktreeId: string,
    status?: WorktreeData['status'],
  ) => void;
  setAppliedProjectWorktreeScripts: (
    projectId: string,
    worktreeId: string,
    loadedSourceScripts: EditableScripts,
    sourceScripts: EditableScripts,
  ) => void;
  setAppliedProjectWorktreeHooks: (
    projectId: string,
    worktreeId: string,
    loadedSourceHooks: EditableHooks,
    sourceHooks: EditableHooks,
  ) => void;
  subscribeToDiscoveryEvents: () => () => void;
  retriggerDiscovery: (
    projectId: string,
    worktreeId: string,
    pluginSelections?: ChatTabPluginSelections,
  ) => Promise<void>;
  createWorkspace: (name: string, privateMemory?: boolean) => Promise<string>;
  importWorkspaceFromRepo: (repoPath: string) => Promise<string>;
  repairPendingWorkspaceWorktree: (restoreClaudeMd: boolean) => Promise<void>;
  cancelPendingWorkspaceRepair: () => Promise<void>;
  setupWorkspace: (workspaceId: string, worktreeId: string) => Promise<void>;
  launchWorkspace: (workspaceId: string, worktreeId: string) => Promise<void>;
  teardownWorkspace: (workspaceId: string, worktreeId: string) => Promise<void>;
  addRepoToWorkspace: (
    workspaceId: string,
    repoPath: string,
    addToSourceControl?: boolean,
  ) => Promise<void>;
  removeRepoFromWorkspace: (
    workspaceId: string,
    repoId: string,
  ) => Promise<void>;
  addRepoToWorktree: (
    workspaceId: string,
    worktreeId: string,
    repoId: string,
  ) => Promise<void>;
  removeRepoFromWorktree: (
    workspaceId: string,
    worktreeId: string,
    repoId: string,
  ) => Promise<void>;
  combineWorktreeWithWorkspace: (
    request: AdhocMultiRepoCombineRequest,
  ) => Promise<AdhocMultiRepoCombineResponse | undefined>;
  combineWorktreeWithExistingWorktree: (
    request: AdhocExistingWorktreeCombineRequest,
  ) => Promise<AdhocExistingWorktreeCombineResponse | undefined>;
  splitTemporaryWorkspaceWorktree: (
    projectId: string,
    worktreeId: string,
    selections: Record<string, SplitTemporaryWorkspaceSelection>,
    rootAction?: 'archive' | 'delete',
    destructiveApprovalToken?: string,
    previewRevision?: string,
  ) => Promise<SplitTemporaryWorkspaceResponse>;
  updateBranchName: (
    projectId: string,
    worktreeId: string,
    newBranchName: string,
    repoId?: string,
  ) => void;
  setTrackedBaseBranch: (
    projectId: string,
    worktreeId: string,
    baseBranch: string | null,
    repoId?: string,
    presence?: { existsLocally: boolean; existsInRemote: boolean },
  ) => Promise<void>;
  setWorktreeLastKnownPrStatus: (
    projectId: string,
    worktreeId: string,
    status: WorktreePrStatus | null,
  ) => void;
  applyDependentBaseBranchUpdates: (
    updates: DependentBaseBranchUpdate[],
  ) => void;
  markWorktreePipelineExecutionsSeen: (
    projectId: string,
    worktreeId: string,
    executionIds: string[],
  ) => Promise<void>;
  pruneStaleSeenPipelineExecutionIds: (
    activeExecutionIdsByWorktree: Record<string, Set<string>>,
  ) => Promise<void>;
  clearWorktreeSeenPipelineExecutions: (
    projectId: string,
    worktreeId: string,
    executionIds: string[],
  ) => Promise<void>;
  setWorktreePausedHookKeys: (
    projectId: string,
    worktreeId: string,
    pausedHookKeys: string[],
  ) => Promise<void>;
  setWorktreeHidden: (
    projectId: string,
    worktreeId: string,
    hidden: boolean,
  ) => Promise<void>;
  setWorktreeLabel: (
    projectId: string,
    worktreeId: string,
    label: string | undefined,
  ) => Promise<void>;
  setWorktreeBranchGroupingOverride: (
    projectId: string,
    worktreeId: string,
    override: 'group' | 'ungroup' | null,
  ) => Promise<void>;
  setWorktreePinned: (
    projectId: string,
    worktreeId: string,
    pinned: boolean,
  ) => Promise<void>;
  setWorkspacePinned: (workspaceId: string, pinned: boolean) => Promise<void>;
  setWorkspaceItemSortMode: (
    workspaceId: string,
    mode: SidebarSortMode,
  ) => Promise<void>;
  setWorkspaceIssueTracker: (
    workspaceId: string,
    issueTracker: IssueTrackerConnection | null,
  ) => Promise<void>;
}

export function isSameIssueTracker(
  a: IssueTrackerConnection | null,
  b: IssueTrackerConnection | null,
): boolean {
  return a?.providerId === b?.providerId && a?.site === b?.site;
}

const registeredForPrPolling = new Set<string>();
const prevCanopyJsonHash = new Map<string, string | undefined>();
const inFlightArchives = new Map<string, Promise<void>>();
const archiveSuppressedWorktreeKeys = new Set<string>();
const archiveSuppressedChatActivityKeys = new Set<string>();
const activeArchiveSuppressedLoadFilters = new Set<Set<string>>();
let projectsLoadGeneration = 0;
const projectsLoadCompletionResolvers = new Map<
  number,
  (error?: Error, settledBy?: ProjectsLoadResult) => void
>();

interface E2eProjectsLoadBarrier {
  claimed: boolean;
  reached: Promise<void>;
  resolveReached: () => void;
  release: Promise<void>;
  resolveRelease: () => void;
  completed: Promise<void>;
  resolveCompleted: () => void;
}

interface E2eProjectsTestApi {
  holdNextLoadAfterRead: () => void;
  loadProjects: (options?: { requireSuccess?: boolean }) => Promise<void>;
  waitForHeldLoad: () => Promise<void>;
  releaseHeldLoad: () => Promise<void>;
}

type FirstProjectsLoadErrorKind =
  | 'error'
  | 'type-error'
  | 'range-error'
  | 'syntax-error'
  | 'non-error'
  | 'unknown';

declare global {
  interface Window {
    __canopyProjectsTestApi?: E2eProjectsTestApi;
  }
}

let firstProjectsLoadDocumentId: string | undefined;
let firstProjectsLoadRendererSequence = 0;

function classifyFirstProjectsLoadRendererError(error: unknown): {
  errorKind: FirstProjectsLoadErrorKind;
  errorCode?: string;
} {
  try {
    const errorKind: FirstProjectsLoadErrorKind =
      error instanceof TypeError
        ? 'type-error'
        : error instanceof RangeError
          ? 'range-error'
          : error instanceof SyntaxError
            ? 'syntax-error'
            : error instanceof Error
              ? 'error'
              : error === null ||
                  [
                    'string',
                    'number',
                    'boolean',
                    'bigint',
                    'undefined',
                  ].includes(typeof error)
                ? 'non-error'
                : 'unknown';
    if (!error || (typeof error !== 'object' && typeof error !== 'function')) {
      return { errorKind };
    }
    const code: unknown = 'code' in error ? error.code : undefined;
    const allowedCodes = new Set([
      'ENOENT',
      'EACCES',
      'EPERM',
      'EIO',
      'ETIMEDOUT',
      'ECONNRESET',
      'ERR_IPC_CHANNEL_CLOSED',
    ]);
    return {
      errorKind,
      ...(typeof code === 'string'
        ? { errorCode: allowedCodes.has(code) ? code : 'unknown' }
        : {}),
    };
  } catch {
    return { errorKind: 'unknown' };
  }
}

function observeFirstProjectsLoadRenderer(
  stage: string,
  details: () => Record<string, unknown>,
): void {
  if (!__CANOPY_E2E__) return;
  try {
    const api = window.api;
    const report: unknown = Reflect.get(api, 'e2eReportFirstProjectsLoad');
    const isActive: unknown = Reflect.get(api, 'e2eIsFirstProjectsLoadActive');
    const isReporter = (
      value: unknown,
    ): value is (stage: string, details: Record<string, unknown>) => unknown =>
      typeof value === 'function';
    const isActivityReader = (value: unknown): value is () => boolean =>
      typeof value === 'function';
    const isThenable = (value: unknown): value is PromiseLike<unknown> =>
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      'then' in value &&
      typeof value.then === 'function';
    if (!isReporter(report) || !isActivityReader(isActive) || !isActive())
      return;
    firstProjectsLoadDocumentId ??=
      globalThis.crypto?.randomUUID?.() ?? 'document-unavailable';
    const result = report(stage, {
      documentId: firstProjectsLoadDocumentId,
      rendererSequence: ++firstProjectsLoadRendererSequence,
      rendererTimeMs: globalThis.performance?.now?.(),
      ...details(),
    });
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {}
}

function projectFirstProjectsLoadLists(
  groups: ReadonlyArray<readonly SidebarItem[]>,
): Array<Record<string, unknown>> {
  let remainingWorkspaceIds = 8;
  let remainingWorktreeIds = 32;
  let remainingWorkspaceInspections = 16;
  let remainingWorktreeInspections = 64;
  return groups.map((items) => {
    const workspaceIds: string[] = [];
    const worktreeIds: string[] = [];
    let invalidIdCount = 0;
    let workspaceInspectedCount = 0;
    let worktreeInspectedCount = 0;
    let worktreeOmittedCount = 0;
    let worktreeOmittedCountAvailable = true;
    const safeId = (value: unknown): value is string =>
      typeof value === 'string' &&
      value.length <= 128 &&
      /^[a-z0-9._-]+$/i.test(value);
    try {
      for (
        let index = 0;
        index < items.length &&
        remainingWorkspaceIds > 0 &&
        remainingWorkspaceInspections > 0;
        index++
      ) {
        workspaceInspectedCount++;
        remainingWorkspaceInspections--;
        let item: SidebarItem | undefined;
        try {
          item = items[index];
        } catch {
          invalidIdCount++;
          continue;
        }
        if (!item) continue;
        if (safeId(item.id)) {
          workspaceIds.push(item.id);
          remainingWorkspaceIds--;
        } else {
          invalidIdCount++;
        }
        const worktrees = 'worktrees' in item ? item.worktrees : [];
        const inspectedBeforeItem = worktreeInspectedCount;
        for (
          let worktreeIndex = 0;
          worktreeIndex < worktrees.length &&
          remainingWorktreeIds > 0 &&
          remainingWorktreeInspections > 0;
          worktreeIndex++
        ) {
          worktreeInspectedCount++;
          remainingWorktreeInspections--;
          let id: unknown;
          try {
            id = worktrees[worktreeIndex]?.uuid;
          } catch {
            invalidIdCount++;
            continue;
          }
          if (safeId(id)) {
            worktreeIds.push(id);
            remainingWorktreeIds--;
          } else {
            invalidIdCount++;
          }
        }
        worktreeOmittedCount += Math.max(
          0,
          worktrees.length - (worktreeInspectedCount - inspectedBeforeItem),
        );
      }
    } catch {
      invalidIdCount++;
      worktreeOmittedCountAvailable = false;
    }
    const workspaceOmittedCount = Math.max(
      0,
      items.length - workspaceInspectedCount,
    );
    if (workspaceOmittedCount > 0) worktreeOmittedCountAvailable = false;
    return {
      itemCount: items.length,
      workspaceIds,
      worktreeIds,
      invalidIdCount,
      workspaceInspectedCount,
      workspaceOmittedCount,
      worktreeInspectedCount,
      ...(worktreeOmittedCountAvailable ? { worktreeOmittedCount } : {}),
      worktreeOmittedCountAvailable,
      worktreeCountAvailable: false,
      truncated:
        workspaceOmittedCount > 0 ||
        worktreeOmittedCount > 0 ||
        remainingWorkspaceIds === 0 ||
        remainingWorktreeIds === 0,
    };
  });
}

function projectFirstProjectsLoadWarnings(
  warnings: SidebarItemsLoadWarning[] | undefined,
  remainingWorkspaceIds: number,
): Record<string, unknown> {
  const warningIdentities: Array<{
    workspaceId?: string;
    code: SidebarItemsLoadWarning['code'];
  }> = [];
  const allowedCodes = new Set<SidebarItemsLoadWarning['code']>([
    'invalid-canopy-json',
    'workspace-load-failed',
  ]);
  const safeId = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[a-z0-9._-]+$/i.test(value);
  let warningInspectedCount = 0;
  let invalidIdCount = 0;
  const warningCount = warnings?.length ?? 0;
  try {
    for (
      let index = 0;
      index < warningCount &&
      warningInspectedCount < 16 &&
      warningIdentities.length < 8;
      index++
    ) {
      warningInspectedCount++;
      const warning = warnings?.[index];
      if (!warning || !allowedCodes.has(warning.code)) continue;
      const identity: {
        workspaceId?: string;
        code: SidebarItemsLoadWarning['code'];
      } = { code: warning.code };
      if (remainingWorkspaceIds > 0 && safeId(warning.workspaceId)) {
        identity.workspaceId = warning.workspaceId;
        remainingWorkspaceIds--;
      } else if (!safeId(warning.workspaceId)) {
        invalidIdCount++;
      }
      warningIdentities.push(identity);
    }
  } catch {
    invalidIdCount++;
  }
  return {
    warningCount,
    warningIdentities,
    warningInspectedCount,
    warningOmittedCount: Math.max(0, warningCount - warningInspectedCount),
    invalidWarningIdCount: invalidIdCount,
    warningTruncated:
      warningCount > warningInspectedCount || warningIdentities.length >= 8,
  };
}

let e2eProjectsLoadBarrier: E2eProjectsLoadBarrier | null = null;

async function waitAtE2eProjectsLoadBarrier(): Promise<E2eProjectsLoadBarrier | null> {
  if (!__CANOPY_E2E__) return null;
  const barrier = e2eProjectsLoadBarrier;
  if (!barrier || barrier.claimed) return null;
  barrier.claimed = true;
  barrier.resolveReached();
  await barrier.release;
  return barrier;
}

function resolveProjectsLoadsThrough(
  generation: number,
  error?: Error,
  settledBy?: ProjectsLoadResult,
): void {
  projectsLoadCompletionResolvers.forEach((resolve, pendingGeneration) => {
    if (pendingGeneration > generation) return;
    projectsLoadCompletionResolvers.delete(pendingGeneration);
    resolve(error, settledBy);
  });
}

const RECENTLY_ADDED_PULSE_MS = 4000;
let recentlyAddedBaselineIds = new Set<string>();
let recentlyAddedBaselineCaptured = false;
const recentlyAddedHighlightTimers = new Map<string, number>();

const dismissedRecommendedPluginScopeKeys = new Set<string>();

function buildRecommendedPluginScopeKey(
  projectId: string,
  worktreeId: string,
  repoId?: string,
): string {
  return repoId
    ? `${projectId}:${worktreeId}:${repoId}`
    : `${projectId}:${worktreeId}`;
}

function clearDismissedRecommendedPluginScopesForWorktree(
  projectId: string,
  worktreeId: string,
): void {
  const rootScopeKey = buildRecommendedPluginScopeKey(projectId, worktreeId);
  const repoScopePrefix = `${rootScopeKey}:`;
  dismissedRecommendedPluginScopeKeys.forEach((scopeKey: string): void => {
    if (scopeKey === rootScopeKey || scopeKey.startsWith(repoScopePrefix)) {
      dismissedRecommendedPluginScopeKeys.delete(scopeKey);
    }
  });
}

function normalizeItemOrder(items: SidebarItem[]): SidebarItem[] {
  return items.map((item, index) => ({
    ...item,
    order: index,
  }));
}

function createArchiveSuppressedWorktreeKey(
  projectId: string,
  worktreeId: string,
  createdAt?: string,
): string {
  return `${projectId}/${worktreeId}/${createdAt ?? '*'}`;
}

function markArchiveSuppressedWorktree(
  projectId: string,
  worktreeId: string,
  createdAt?: string,
): void {
  const key = createArchiveSuppressedWorktreeKey(
    projectId,
    worktreeId,
    createdAt,
  );
  archiveSuppressedWorktreeKeys.add(key);
  archiveSuppressedChatActivityKeys.add(key);
  activeArchiveSuppressedLoadFilters.forEach((filterKeys) => {
    filterKeys.add(key);
  });
}

function unmarkArchiveSuppressedWorktree(
  projectId: string,
  worktreeId: string,
  createdAt?: string,
  options: { clearActiveLoadFilters?: boolean } = {},
): void {
  const key = createArchiveSuppressedWorktreeKey(
    projectId,
    worktreeId,
    createdAt,
  );
  archiveSuppressedWorktreeKeys.delete(key);
  archiveSuppressedChatActivityKeys.delete(key);
  if (options.clearActiveLoadFilters) {
    activeArchiveSuppressedLoadFilters.forEach((filterKeys) => {
      filterKeys.delete(key);
    });
  }
}

function clearArchiveSuppressedChatActivity(
  projectId: string,
  worktreeId: string,
  createdAt?: string,
): void {
  archiveSuppressedChatActivityKeys.delete(
    createArchiveSuppressedWorktreeKey(projectId, worktreeId, createdAt),
  );
}

function isArchiveSuppressedWorktree(
  projectId: string,
  worktree: WorktreeData,
  suppressedKeys: Set<string>,
): boolean {
  return (
    suppressedKeys.has(
      createArchiveSuppressedWorktreeKey(
        projectId,
        worktree.uuid,
        worktree.createdAt,
      ),
    ) ||
    suppressedKeys.has(
      createArchiveSuppressedWorktreeKey(projectId, worktree.uuid),
    )
  );
}

export function isWorktreeArchiveSuppressedForChatActivity(
  projectId: string,
  worktreeId: string,
): boolean {
  const prefix = `${projectId}/${worktreeId}/`;
  return Array.from(archiveSuppressedChatActivityKeys).some((key) =>
    key.startsWith(prefix),
  );
}

function filterArchiveSuppressedWorktrees(
  items: SidebarItem[],
  suppressedKeys: Set<string>,
): SidebarItem[] {
  if (suppressedKeys.size === 0) {
    return items;
  }

  let changed = false;
  const filtered = items.map((item) => {
    if (item.type === 'cowork') {
      return item;
    }

    const worktrees = item.worktrees.filter(
      (worktree) =>
        !isArchiveSuppressedWorktree(item.id, worktree, suppressedKeys),
    );
    if (worktrees.length === item.worktrees.length) {
      return item;
    }
    changed = true;
    return { ...item, worktrees };
  });

  return changed ? filtered : items;
}

export function filterVisibleWorkspaceItems(
  items: SidebarItem[],
): SidebarItem[] {
  return items.filter((item) => !isRetiredTemporaryWorkspace(item));
}

function reorderVisibleWorktrees(
  worktrees: WorktreeData[],
  activeWorktreeId: string,
  overWorktreeId: string,
): WorktreeData[] {
  const visibleWorktrees = worktrees.filter((worktree) => !worktree.hidden);
  const oldIndex = visibleWorktrees.findIndex(
    (worktree) => worktree.uuid === activeWorktreeId,
  );
  const newIndex = visibleWorktrees.findIndex(
    (worktree) => worktree.uuid === overWorktreeId,
  );

  if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) {
    return worktrees;
  }

  const reorderedVisibleWorktrees = arrayMove(
    visibleWorktrees,
    oldIndex,
    newIndex,
  );
  let visibleIndex = 0;

  return worktrees.map((worktree) => {
    if (worktree.hidden) {
      return worktree;
    }

    const nextWorktree = reorderedVisibleWorktrees[visibleIndex];
    visibleIndex += 1;

    return nextWorktree ?? worktree;
  });
}

function flattenCurrentWorktreeGrouping(
  project: SingleRepoSidebarItem | MultiRepoSidebarItem,
  state: Pick<ProjectsState, 'baseBranches' | 'defaultBranches'>,
): WorktreeData[] {
  const visibleWorktrees = project.worktrees.filter(
    (worktree) => !worktree.hidden,
  );
  const flattenHiddenWorktrees =
    project.alwaysShow === false &&
    visibleWorktrees.length === 0 &&
    project.worktrees.length > 0;
  const renderedWorktrees = flattenHiddenWorktrees
    ? project.worktrees
    : visibleWorktrees;
  const baseBranchByWorktreeId = new Map<string, string | null | undefined>();
  const defaultBranchNames = new Set<string>();

  for (const worktree of project.worktrees) {
    const key = createDiffStatsKey(project.id, worktree.uuid);
    baseBranchByWorktreeId.set(
      worktree.uuid,
      key in state.baseBranches
        ? state.baseBranches[key]
        : resolveTrackedBaseBranchFallback(project.type, worktree),
    );
    const defaultBranch = state.defaultBranches[key]?.trim();
    if (defaultBranch) {
      defaultBranchNames.add(defaultBranch);
    }
  }

  const grouping = computeWorktreeGroups({
    worktrees: renderedWorktrees,
    baseBranchByWorktreeId,
    defaultBranchNames,
    groupingEnabled: useBranchGroupingPreferenceStore.getState().enabled,
  });
  return flattenVisibleWorktreeGroupOrder(project.worktrees, grouping, {
    includeHidden: flattenHiddenWorktrees,
  });
}

function createWorkspaceDriftKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

function createProjectLoadWarningKey(warning: SidebarItemsLoadWarning): string {
  return JSON.stringify([
    warning.code,
    warning.workspaceId,
    warning.code === 'invalid-canopy-json' ? warning.filePath : null,
    warning.reason,
  ]);
}

const worktreeEffectiveReads = new Map<
  string,
  Promise<Record<string, WorktreeEffectiveOverrides>>
>();

function readWorktreeEffective(
  projectId: string,
  worktreeIds: readonly string[],
): Promise<Record<string, WorktreeEffectiveOverrides>> {
  const local = worktreeIds.filter((id) => !isWebCoreScope(id));
  if (isWebCoreScope(projectId) || local.length === 0)
    return Promise.resolve({});
  if (window.api.remoteControl?.getContext().mode === 'remote')
    return tunneledWorktreeEffective(projectId, local);
  const key = `${projectId}\0${[...local].sort().join('\0')}`;
  const pending = worktreeEffectiveReads.get(key);
  if (pending) return pending;
  const read = window.api
    .getWorktreeEffective({ projectId, worktreeIds: local })
    .finally(() => worktreeEffectiveReads.delete(key));
  worktreeEffectiveReads.set(key, read);
  return read;
}

function tunneledWorktreeEffective(
  projectId: string,
  worktreeIds: readonly string[],
): Promise<Record<string, WorktreeEffectiveOverrides>> {
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  const loaded =
    project && project.type !== 'cowork'
      ? project.worktreeEffective
      : undefined;
  const entries = worktreeIds.flatMap((id) => {
    const entry = loaded?.[id];
    return entry ? [[id, entry] as const] : [];
  });
  return Promise.resolve(Object.fromEntries(entries));
}

function recordWorktreeEffectiveFailure(error: unknown): null {
  reportClientAppError(error);
  return null;
}

export const WORKTREE_SCRIPTS_UNREADABLE =
  "Couldn't read this worktree's scripts. Try again.";

async function withFreshWorktreeEffective<T extends SidebarItem>(
  item: T,
  worktreeId: string,
): Promise<T> {
  if (item.type === 'cowork') return item;
  let read: Record<string, WorktreeEffectiveOverrides>;
  try {
    read = await readWorktreeEffective(item.id, [worktreeId]);
  } catch (error) {
    recordWorktreeEffectiveFailure(error);
    throw new Error(WORKTREE_SCRIPTS_UNREADABLE);
  }
  const entry = read[worktreeId];
  if (!entry) return item;
  return {
    ...item,
    worktreeEffective: {
      ...(item.worktreeEffective ?? {}),
      [worktreeId]: entry,
    },
  };
}

function carryWorktreeEffective(
  loaded: SidebarItem[],
  previous: SidebarItem[],
): SidebarItem[] {
  const previousById = new Map(previous.map((item) => [item.id, item]));
  return loaded.map((item) => {
    if (item.type === 'cowork' || item.worktreeEffective) return item;
    const before = previousById.get(item.id);
    if (!before || before.type === 'cowork' || !before.worktreeEffective)
      return item;
    const listed = new Set(item.worktrees.map((worktree) => worktree.uuid));
    const kept = Object.fromEntries(
      Object.entries(before.worktreeEffective).filter(([id]) => listed.has(id)),
    );
    return Object.keys(kept).length > 0
      ? { ...item, worktreeEffective: kept }
      : item;
  });
}

function mergeLoadedProjectsWithLastGoodState(
  loadedProjects: SidebarItem[],
  previousProjects: SidebarItem[],
  warnings: SidebarItemsLoadWarning[],
): SidebarItem[] {
  const failedWorkspaceIds = new Set(
    warnings.map((warning) => warning.workspaceId),
  );
  if (failedWorkspaceIds.size === 0 || previousProjects.length === 0) {
    return loadedProjects;
  }

  const loadedWorkspaceIds = new Set(
    loadedProjects.map((project) => project.id),
  );
  const preservedProjects = previousProjects.filter(
    (project) =>
      failedWorkspaceIds.has(project.id) && !loadedWorkspaceIds.has(project.id),
  );
  if (preservedProjects.length === 0) {
    return loadedProjects;
  }

  const previousOrderById = new Map(
    [...previousProjects]
      .sort((left, right) => left.order - right.order)
      .map((project, index) => [project.id, index]),
  );
  const newProjectOrderOffset = previousOrderById.size;

  return [...loadedProjects, ...preservedProjects].sort((left, right) => {
    const leftOrder =
      previousOrderById.get(left.id) ?? newProjectOrderOffset + left.order;
    const rightOrder =
      previousOrderById.get(right.id) ?? newProjectOrderOffset + right.order;
    return leftOrder - rightOrder;
  });
}

function updateWorktreeLastKnownPrStatus(
  items: SidebarItem[],
  projectId: string,
  worktreeId: string,
  status: WorktreePrStatus | null,
): SidebarItem[] {
  const project = items.find((item) => item.id === projectId);
  const stored =
    project === undefined || project.type === 'cowork'
      ? undefined
      : project.worktrees.find((worktree) => worktree.uuid === worktreeId);
  if (
    stored?.lastKnownPrStatus !== undefined &&
    sameJsonValue(
      stored.lastKnownPrStatus?.repos ?? null,
      status?.repos ?? null,
    )
  ) {
    return items;
  }
  return items.map((item) => {
    if (item.id !== projectId || item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) =>
        worktree.uuid === worktreeId
          ? { ...worktree, lastKnownPrStatus: status }
          : worktree,
      ),
    };
  });
}

function clearWorktreePrStateForBranchChange(
  items: SidebarItem[],
  projectId: string,
  worktreeId: string,
  branchName?: string,
): SidebarItem[] {
  return items.map((item) => {
    if (item.id !== projectId || item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) => {
        if (worktree.uuid !== worktreeId) {
          return worktree;
        }

        const nextWorktree = {
          ...worktree,
          ...(branchName !== undefined ? { branchName } : {}),
          lastKnownPrStatus: null,
        };
        delete nextWorktree.status;
        return nextWorktree;
      }),
    };
  });
}

function applyDependentBaseBranchUpdatesToItems(
  items: SidebarItem[],
  updates: DependentBaseBranchUpdate[],
): SidebarItem[] {
  if (updates.length === 0) {
    return items;
  }

  const updatesByWorktree = new Map<string, DependentBaseBranchUpdate[]>();
  for (const update of updates) {
    const key = createDiffStatsKey(update.projectId, update.worktreeId);
    updatesByWorktree.set(key, [...(updatesByWorktree.get(key) ?? []), update]);
  }

  return items.map((item) => {
    if (item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) => {
        const worktreeUpdates = updatesByWorktree.get(
          createDiffStatsKey(item.id, worktree.uuid),
        );
        if (!worktreeUpdates || worktreeUpdates.length === 0) {
          return worktree;
        }

        let nextWorktree = worktree;
        for (const update of worktreeUpdates) {
          if (update.repoId) {
            const currentBase =
              nextWorktree.trackedRepoBaseBranches?.[update.repoId];
            if (currentBase === update.nextBaseBranch) {
              continue;
            }
            if (currentBase !== update.previousBaseBranch) {
              continue;
            }
            nextWorktree = {
              ...nextWorktree,
              trackedRepoBaseBranches: {
                ...(nextWorktree.trackedRepoBaseBranches ?? {}),
                [update.repoId]: update.nextBaseBranch,
              },
              ...(update.branchGroupingParentWorktreeId
                ? {
                    branchGroupingParentWorktreeId:
                      update.branchGroupingParentWorktreeId,
                  }
                : {}),
            };
            continue;
          }

          if (nextWorktree.trackedBaseBranch === update.nextBaseBranch) {
            continue;
          }
          if (nextWorktree.trackedBaseBranch !== update.previousBaseBranch) {
            continue;
          }
          nextWorktree = {
            ...nextWorktree,
            trackedBaseBranch: update.nextBaseBranch,
            ...(update.branchGroupingParentWorktreeId
              ? {
                  branchGroupingParentWorktreeId:
                    update.branchGroupingParentWorktreeId,
                }
              : {}),
          };
        }

        return nextWorktree;
      }),
    };
  });
}

function applyDependentBaseBranchUpdatesToDiffStatsState(
  state: Pick<
    ProjectsState,
    | 'baseBranches'
    | 'repoBranches'
    | 'baseBranchExistsLocally'
    | 'baseBranchExistsInRemote'
  >,
  updates: DependentBaseBranchUpdate[],
): Pick<
  ProjectsState,
  | 'baseBranches'
  | 'repoBranches'
  | 'baseBranchExistsLocally'
  | 'baseBranchExistsInRemote'
> {
  let nextBaseBranches = state.baseBranches;
  let nextRepoBranches = state.repoBranches;
  let nextBaseBranchExistsLocally = state.baseBranchExistsLocally;
  let nextBaseBranchExistsInRemote = state.baseBranchExistsInRemote;

  const ensureBaseBranchesCopy = (): Record<string, string | null> => {
    if (nextBaseBranches === state.baseBranches) {
      nextBaseBranches = { ...state.baseBranches };
    }
    return nextBaseBranches;
  };
  const ensureRepoBranchesCopy = (): Record<string, RepoBranchInfo[]> => {
    if (nextRepoBranches === state.repoBranches) {
      nextRepoBranches = { ...state.repoBranches };
    }
    return nextRepoBranches;
  };
  const ensureBaseBranchExistsLocallyCopy = (): Record<string, boolean> => {
    if (nextBaseBranchExistsLocally === state.baseBranchExistsLocally) {
      nextBaseBranchExistsLocally = { ...state.baseBranchExistsLocally };
    }
    return nextBaseBranchExistsLocally;
  };
  const ensureBaseBranchExistsInRemoteCopy = (): Record<string, boolean> => {
    if (nextBaseBranchExistsInRemote === state.baseBranchExistsInRemote) {
      nextBaseBranchExistsInRemote = { ...state.baseBranchExistsInRemote };
    }
    return nextBaseBranchExistsInRemote;
  };

  for (const update of updates) {
    const key = createDiffStatsKey(update.projectId, update.worktreeId);

    if (update.repoId) {
      const repoBranches = nextRepoBranches[key];
      if (!repoBranches) {
        continue;
      }

      let changed = false;
      const patchedRepoBranches = repoBranches.map((repoBranch) => {
        if (repoBranch.repoId !== update.repoId) {
          return repoBranch;
        }
        if (
          repoBranch.baseBranch !== update.previousBaseBranch &&
          repoBranch.baseBranch !== update.nextBaseBranch
        ) {
          return repoBranch;
        }
        const nextRepoBranch = {
          ...repoBranch,
          baseBranch: update.nextBaseBranch,
          baseBranchExistsInRemote: true,
        };
        changed =
          changed ||
          nextRepoBranch.baseBranch !== repoBranch.baseBranch ||
          nextRepoBranch.baseBranchExistsInRemote !==
            repoBranch.baseBranchExistsInRemote;
        return nextRepoBranch;
      });

      if (changed) {
        ensureRepoBranchesCopy()[key] = patchedRepoBranches;
      }
      continue;
    }

    const currentBaseBranch = nextBaseBranches[key];
    if (
      currentBaseBranch !== undefined &&
      currentBaseBranch !== update.previousBaseBranch &&
      currentBaseBranch !== update.nextBaseBranch
    ) {
      continue;
    }

    if (currentBaseBranch !== update.nextBaseBranch) {
      ensureBaseBranchesCopy()[key] = update.nextBaseBranch;
    }
    if (nextBaseBranchExistsInRemote[key] !== true) {
      ensureBaseBranchExistsInRemoteCopy()[key] = true;
    }
    if (nextBaseBranchExistsLocally[key] !== true) {
      ensureBaseBranchExistsLocallyCopy()[key] = false;
    }
  }

  return {
    baseBranches: nextBaseBranches,
    repoBranches: nextRepoBranches,
    baseBranchExistsLocally: nextBaseBranchExistsLocally,
    baseBranchExistsInRemote: nextBaseBranchExistsInRemote,
  };
}

function mergePersistedPrStatuses(
  items: SidebarItem[],
  prStatuses: Record<string, WorktreePrStatus | null>,
): SidebarItem[] {
  return items.map((item) => {
    if (item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) => {
        const key = createDiffStatsKey(item.id, worktree.uuid);
        if (!Object.prototype.hasOwnProperty.call(prStatuses, key)) {
          return worktree;
        }

        return {
          ...worktree,
          lastKnownPrStatus: prStatuses[key] ?? null,
        };
      }),
    };
  });
}

function updateWorktreeSeenPipelineExecutionIds(
  items: SidebarItem[],
  projectId: string,
  worktreeId: string,
  executionIds: string[],
  mode: 'add' | 'remove',
): SidebarItem[] {
  if (executionIds.length === 0) {
    return items;
  }

  const executionIdSet = new Set(
    executionIds.filter((executionId) => executionId.length > 0),
  );
  if (executionIdSet.size === 0) {
    return items;
  }

  let changed = false;
  const updatedItems = items.map((item) => {
    if (item.id !== projectId || item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) => {
        if (worktree.uuid !== worktreeId) {
          return worktree;
        }

        const currentIds = worktree.seenPipelineExecutionIds ?? [];
        if (mode === 'add') {
          const nextIds = Array.from(
            new Set([...currentIds, ...Array.from(executionIdSet)]),
          );
          if (
            nextIds.length === currentIds.length &&
            nextIds.every((id, index) => id === currentIds[index])
          ) {
            return worktree;
          }
          changed = true;
          return {
            ...worktree,
            seenPipelineExecutionIds: nextIds,
          };
        }

        if (currentIds.length === 0) {
          return worktree;
        }

        const nextIds = currentIds.filter((id) => !executionIdSet.has(id));
        if (nextIds.length === currentIds.length) {
          return worktree;
        }
        if (nextIds.length === 0) {
          changed = true;
          const nextWorktree = { ...worktree };
          delete nextWorktree.seenPipelineExecutionIds;
          return nextWorktree;
        }
        changed = true;
        return {
          ...worktree,
          seenPipelineExecutionIds: nextIds,
        };
      }),
    };
  });

  return changed ? updatedItems : items;
}

function pruneStaleSeenPipelineExecutionIds(
  items: SidebarItem[],
  activeExecutionIdsByWorktree: Record<string, Set<string>>,
): SidebarItem[] {
  let changed = false;

  const updatedItems = items.map((item) => {
    if (item.type === 'cowork') {
      return item;
    }

    return {
      ...item,
      worktrees: item.worktrees.map((worktree) => {
        const currentIds = worktree.seenPipelineExecutionIds ?? [];
        if (currentIds.length === 0) {
          return worktree;
        }

        const activeIds =
          activeExecutionIdsByWorktree[`${item.id}/${worktree.uuid}`] ??
          new Set<string>();
        const nextIds = currentIds.filter((id) => activeIds.has(id));
        if (
          nextIds.length === currentIds.length &&
          nextIds.every((id, index) => id === currentIds[index])
        ) {
          return worktree;
        }

        changed = true;
        if (nextIds.length === 0) {
          const nextWorktree = { ...worktree };
          delete nextWorktree.seenPipelineExecutionIds;
          return nextWorktree;
        }

        return {
          ...worktree,
          seenPipelineExecutionIds: nextIds,
        };
      }),
    };
  });

  return changed ? updatedItems : items;
}

function formatProjectLoadWarningMessage(
  warning: SidebarItemsLoadWarning,
): string {
  if (warning.code === 'invalid-canopy-json') {
    return `Could not refresh project "${warning.workspaceName}" because ${warning.filePath} is invalid: ${warning.reason}. Fix canopy.json and reload projects. Showing the last loaded data when available.`;
  }
  return `Could not refresh project "${warning.workspaceName}": ${warning.reason}. Showing the last loaded data when available.`;
}

function omitAppliedProjectWorktreeScriptsForPrefix(
  entries: AppliedProjectWorktreeScripts,
  prefix: string,
): AppliedProjectWorktreeScripts {
  const nextEntries: AppliedProjectWorktreeScripts = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(prefix)) {
      nextEntries[key] = value;
    }
  }
  return nextEntries;
}

function omitAppliedProjectWorktreeScriptsForKey(
  entries: AppliedProjectWorktreeScripts,
  keyToRemove: string,
): AppliedProjectWorktreeScripts {
  const nextEntries: AppliedProjectWorktreeScripts = {};
  for (const [key, value] of Object.entries(entries)) {
    if (key !== keyToRemove) {
      nextEntries[key] = value;
    }
  }
  return nextEntries;
}

function omitAppliedProjectWorktreeHooksForPrefix(
  entries: AppliedProjectWorktreeHooks,
  prefix: string,
): AppliedProjectWorktreeHooks {
  const nextEntries: AppliedProjectWorktreeHooks = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(prefix)) {
      nextEntries[key] = value;
    }
  }
  return nextEntries;
}

function omitAppliedProjectWorktreeHooksForKey(
  entries: AppliedProjectWorktreeHooks,
  keyToRemove: string,
): AppliedProjectWorktreeHooks {
  const nextEntries: AppliedProjectWorktreeHooks = {};
  for (const [key, value] of Object.entries(entries)) {
    if (key !== keyToRemove) {
      nextEntries[key] = value;
    }
  }
  return nextEntries;
}

type CreatedWorktreeRegistration = {
  id: string;
  displayName: string;
  branchName: string;
  createdAt?: string;
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Record<string, string>;
  effectiveScripts?: ScriptOverrides;
  effectiveHooks?: HookOverrides;
  worktreeEffective?: WorktreeEffectiveOverrides;
  setupPhase?: 'git-pending' | 'git-ready';
};

export interface CreateWorktreeOptions {
  sidebarItemGroupId?: string;
  relayedAction?: RelayedActionReference;
  failureToCaller?: (failure: InlineFailure) => void;
  worktreeId?: string;
  worktreeName?: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  select?: boolean;
  background?: boolean;
  onNeedsPerson?: OnBackgroundTurnNeedsPerson;
  existingBranch?: string;
  branchName?: string;
  suggestedBranch?: string;
  suppressStartPage?: boolean;
  onRegistered?: (worktree: WorktreeData) => void;
}

export async function finalizeCreatedWorktree(
  projectId: string,
  created: CreatedWorktreeRegistration,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
  options: Pick<
    CreateWorktreeOptions,
    'select' | 'background' | 'onRegistered' | 'suppressStartPage'
  > & {
    eagerChat?: boolean;
  } = {},
): Promise<WorktreeData | null> {
  if (options.suppressStartPage) {
    markStartPageSuppressed(`${projectId}/${created.id}`);
  }
  const lifecycleKey = createWorktreeLifecycleKey(projectId, created.id);
  const bufferedFailedEvent = bufferedWorktreeGitFailedEvents.get(lifecycleKey);
  if (bufferedFailedEvent) {
    bufferedWorktreeGitFailedEvents.delete(lifecycleKey);
  }

  const bufferedReadyEvent = bufferedWorktreeGitReadyEvents.get(lifecycleKey);
  if (bufferedReadyEvent) {
    bufferedWorktreeGitReadyEvents.delete(lifecycleKey);
  }

  const existingProject = get().projects.find(
    (project) => project.id === projectId,
  );
  const existingWorktree =
    existingProject && existingProject.type !== 'cowork'
      ? existingProject.worktrees.find(
          (candidate) => candidate.uuid === created.id,
        )
      : undefined;
  const existingWorktreeEffective =
    existingProject && existingProject.type !== 'cowork'
      ? existingProject.worktreeEffective?.[created.id]
      : undefined;
  const worktree: WorktreeData = {
    ...existingWorktree,
    uuid: created.id,
    displayName: created.displayName,
    branchName:
      bufferedReadyEvent?.branchName ??
      existingWorktree?.branchName ??
      created.branchName,
    createdAt:
      created.createdAt ??
      existingWorktree?.createdAt ??
      new Date().toISOString(),
    setupPhase:
      bufferedReadyEvent || bufferedFailedEvent
        ? 'git-ready'
        : (existingWorktree?.setupPhase ?? created.setupPhase ?? 'git-ready'),
    ...(bufferedFailedEvent?.healthIssue
      ? { healthIssue: bufferedFailedEvent.healthIssue }
      : {}),
    ...(created.trackedBaseBranch != null
      ? { trackedBaseBranch: created.trackedBaseBranch }
      : {}),
    ...(created.trackedRepoBaseBranches
      ? { trackedRepoBaseBranches: created.trackedRepoBaseBranches }
      : {}),
  };
  if (bufferedReadyEvent) {
    delete worktree.healthIssue;
  }

  const updatedProjects = get().projects.map((project) => {
    if (project.id !== projectId || project.type === 'cowork') {
      return project;
    }

    const worktreeEffective =
      bufferedReadyEvent?.worktreeEffective ??
      getCreatedWorktreeEffective(created) ??
      existingWorktreeEffective;
    const nextWorktrees = project.worktrees.some(
      (candidate) => candidate.uuid === worktree.uuid,
    )
      ? project.worktrees.map((candidate) =>
          candidate.uuid === worktree.uuid ? worktree : candidate,
        )
      : [worktree, ...project.worktrees];

    if (worktreeEffective) {
      return {
        ...project,
        collapsed: options.background ? project.collapsed : false,
        worktrees: nextWorktrees,
        worktreeEffective: {
          ...(project.worktreeEffective ?? {}),
          [worktree.uuid]: worktreeEffective,
        },
      };
    }

    return {
      ...project,
      collapsed: options.background ? project.collapsed : false,
      worktrees: nextWorktrees,
    };
  });

  const seededBaseBranch = worktree.trackedBaseBranch;
  set({
    projects: updatedProjects,
    ...(options.background
      ? {}
      : {
          pendingScrollToWorktree: {
            projectId,
            worktreeId: worktree.uuid,
            reason: 'created',
          },
        }),
    ...(seededBaseBranch
      ? {
          baseBranches: {
            ...get().baseBranches,
            [createDiffStatsKey(projectId, worktree.uuid)]: seededBaseBranch,
          },
        }
      : {}),
  });
  if (!options.background && options.select !== false) {
    if (options.eagerChat && !existingWorktree && !bufferedFailedEvent) {
      useChatStore
        .getState()
        .selectWorktree(projectId, worktree.uuid, { newlyCreated: true });
    } else {
      useChatStore.getState().selectWorktree(projectId, worktree.uuid);
    }
  }
  options.onRegistered?.(worktree);
  if (bufferedFailedEvent) {
    set({
      worktreeError: worktreeGitFailedNotice(
        bufferedFailedEvent,
        get().projects,
      ),
    });
  }
  await get().saveProjects(updatedProjects);
  if (worktree.setupPhase !== 'git-pending') {
    await get().refreshWorktreeDiffStatsFromRemote(projectId, worktree.uuid);
  }
  if (worktree.setupPhase !== 'git-pending') {
    void get().inspectHookChatPluginDependencies(
      projectId,
      worktree.uuid,
      worktree.branchName,
    );
    void get().inspectRecommendedPlugins(projectId, worktree.uuid);
  }
  const trailingFailedEvent = bufferedWorktreeGitFailedEvents.get(lifecycleKey);
  if (trailingFailedEvent) {
    bufferedWorktreeGitFailedEvents.delete(lifecycleKey);
    applyWorktreeGitFailedEvent(trailingFailedEvent, get, set);
    const finalProject = get().projects.find(
      (project) => project.id === projectId,
    );
    return (
      (finalProject && finalProject.type !== 'cowork'
        ? finalProject.worktrees.find(
            (candidate) => candidate.uuid === worktree.uuid,
          )
        : undefined) ?? null
    );
  }

  const trailingReadyEvent = bufferedWorktreeGitReadyEvents.get(lifecycleKey);
  if (trailingReadyEvent) {
    bufferedWorktreeGitReadyEvents.delete(lifecycleKey);
    void applyWorktreeGitReadyEvent(trailingReadyEvent, get, set);
  }
  return worktree;
}

function markWorktreeGitReady(
  worktree: WorktreeData,
  branchName: string,
): WorktreeData {
  const nextWorktree = {
    ...worktree,
    setupPhase: 'git-ready' as const,
    branchName,
  };
  delete nextWorktree.healthIssue;
  return nextWorktree;
}

function markWorktreeGitFailed(
  worktree: WorktreeData,
  healthIssue: WorktreeHealthIssue | undefined,
): WorktreeData {
  return {
    ...worktree,
    setupPhase: 'git-ready',
    ...(healthIssue ? { healthIssue } : {}),
  };
}

function hasWorktreeRow(
  projects: SidebarItem[],
  projectId: string,
  worktreeId: string,
): boolean {
  return projects.some(
    (project) =>
      project.id === projectId &&
      project.type !== 'cowork' &&
      project.worktrees.some((worktree) => worktree.uuid === worktreeId),
  );
}

function getCreatedWorktreeEffective(created: {
  effectiveScripts?: ScriptOverrides;
  effectiveHooks?: HookOverrides;
  worktreeEffective?: WorktreeEffectiveOverrides;
}): WorktreeEffectiveOverrides | undefined {
  if (created.worktreeEffective) {
    return created.worktreeEffective;
  }

  if (
    created.effectiveScripts === undefined &&
    created.effectiveHooks === undefined
  ) {
    return undefined;
  }

  return {
    ...(created.effectiveScripts !== undefined
      ? { effectiveScripts: created.effectiveScripts }
      : {}),
    ...(created.effectiveHooks !== undefined
      ? { effectiveHooks: created.effectiveHooks }
      : {}),
  };
}

function applyWorktreeGitReadyEvent(
  event: WorktreeGitReadyEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): boolean {
  const { projectId, worktreeId, branchName } = event;
  const heldKey = heldRepairKey(projectId, worktreeId);
  if (heldWorkspaceRepairs.has(heldKey)) releaseHeldWorkspaceRepair(heldKey);
  if (!hasWorktreeRow(get().projects, projectId, worktreeId)) {
    void usePipelineRunsStore
      .getState()
      .flushPendingForWorktree(projectId, worktreeId);
    return false;
  }

  set({
    projects: get().projects.map((project) => {
      if (project.id !== projectId || project.type === 'cowork') {
        return project;
      }
      const updatedProject = {
        ...project,
        worktrees: project.worktrees.map((wt) =>
          wt.uuid === worktreeId ? markWorktreeGitReady(wt, branchName) : wt,
        ),
      };

      if (!event.worktreeEffective) {
        return updatedProject;
      }

      return {
        ...updatedProject,
        worktreeEffective: {
          ...(project.worktreeEffective ?? {}),
          [worktreeId]: event.worktreeEffective,
        },
      };
    }),
  });
  useChatStore.getState().refreshWorktreeTabDiscoveries(projectId, worktreeId);
  void get().refreshWorktreeDiffStats(projectId, worktreeId);
  void get().inspectHookChatPluginDependencies(
    projectId,
    worktreeId,
    branchName,
  );
  void get().inspectRecommendedPlugins(projectId, worktreeId);

  drainPendingTaskBranchNaming(projectId, worktreeId, get);

  usePipelineRunsStore
    .getState()
    .releaseSetupFailedForWorktree(projectId, worktreeId);
  void usePipelineRunsStore
    .getState()
    .flushPendingForWorktree(projectId, worktreeId);
  return true;
}

function applyWorktreeBranchChangedEvent(
  event: WorktreeBranchChangedEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const key = createDiffStatsKey(event.projectId, event.worktreeId);
  if (event.repoId) {
    const currentRepoBranches = get().repoBranches[key];
    if (currentRepoBranches) {
      set({
        repoBranches: {
          ...get().repoBranches,
          [key]: currentRepoBranches.map((repoBranch) =>
            repoBranch.repoId === event.repoId
              ? { ...repoBranch, branch: event.branchName }
              : repoBranch,
          ),
        },
      });
    }
  }

  if (!event.repoId || event.repoId === WORKSPACE_ROOT_REPO_ID) {
    set({
      projects: clearWorktreePrStateForBranchChange(
        get().projects,
        event.projectId,
        event.worktreeId,
        event.branchName,
      ),
    });
  } else {
    set({
      projects: clearWorktreePrStateForBranchChange(
        get().projects,
        event.projectId,
        event.worktreeId,
      ),
    });
  }

  useGitHubStore
    .getState()
    .clearWorktreePrStatus(event.projectId, event.worktreeId);
  void get().refreshWorktreeDiffStatsFromRemote(
    event.projectId,
    event.worktreeId,
  );
  void useGitHubStore
    .getState()
    .requestFastRefresh(event.projectId, event.worktreeId);
}

function applyWorkspaceWorktreeUpdatedEvent(
  event: WorkspaceWorktreesUpdatedEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): boolean {
  const updatedWorktrees = event.worktrees;
  if (updatedWorktrees) {
    let applied = false;
    const projects = filterArchiveSuppressedWorktrees(
      get().projects.map((project) => {
        if (project.id !== event.workspaceId || project.type === 'cowork') {
          return project;
        }
        applied = true;
        return { ...project, worktrees: updatedWorktrees };
      }),
      archiveSuppressedWorktreeKeys,
    );
    if (applied) {
      setSharedProjects(projects, get, set);
    }
    return applied;
  }

  const updatedWorktree = event.worktree;
  if (!updatedWorktree) {
    return false;
  }

  let applied = false;
  const projects = get().projects.map((project) => {
    if (project.id !== event.workspaceId || project.type === 'cowork') {
      return project;
    }

    let projectApplied = false;
    const worktrees = project.worktrees.map((worktree) => {
      if (worktree.uuid !== updatedWorktree.uuid) {
        return worktree;
      }
      applied = true;
      projectApplied = true;
      return updatedWorktree;
    });

    return projectApplied ? { ...project, worktrees } : project;
  });

  if (applied) {
    setSharedProjects(projects, get, set);
  }
  return applied;
}

function setSharedProjects(
  next: SidebarItem[],
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const previous = get().projects;
  const projects = shareUnchangedProjects(previous, next);
  if (projects !== previous) set({ projects });
}

function worktreeGitFailedNotice(
  event: WorktreeGitFailedEvent,
  projects: SidebarItem[],
): WorktreeFailure {
  const details = event.error.trim();
  const project = projects.find((item) => item.id === event.projectId);
  const sourceName =
    project?.type === 'multi-repo' && event.sourceRepoId
      ? project.repos.find((repo) => repo.id === event.sourceRepoId)?.name
      : project?.name;
  const error =
    event.failureReason === 'storage-unavailable' &&
    event.storageFailure === 'overloaded'
      ? createAppError('external.service_unavailable')
      : formatWorktreePrepareFailure({
          ...(event.failureReason === 'source-no-commits'
            ? { reason: event.failureReason }
            : {}),
          ...(sourceName ? { sourceName } : {}),
          hasDetails: details !== '',
        });
  const recorded = AppErrorSchema.safeParse(event.recordedError);
  const recordedError =
    recorded.success && recorded.data.recordedBy !== undefined
      ? recorded.data
      : undefined;
  return {
    error,
    ...(recordedError ? { recordedError } : {}),
    ...(details === '' ? {} : { details: event.error }),
    ...(event.failureReason === 'source-no-commits'
      ? { displayErrorCode: 'external.state_changed' }
      : {}),
  };
}

function applyWorktreeGitFailedEvent(
  event: WorktreeGitFailedEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): boolean {
  const { projectId, worktreeId } = event;

  usePipelineRunsStore
    .getState()
    .failPendingForWorktree(
      projectId,
      worktreeId,
      'Worktree setup failed before the workflow could start.',
    );
  get().clearPendingTaskBranchNaming(projectId, worktreeId);

  if (!hasWorktreeRow(get().projects, projectId, worktreeId)) {
    set({ worktreeError: worktreeGitFailedNotice(event, get().projects) });
    return false;
  }

  set({
    projects: get().projects.map((project) => {
      if (project.id !== projectId || project.type === 'cowork') {
        return project;
      }
      return {
        ...project,
        worktrees: project.worktrees.map((worktree) =>
          worktree.uuid === worktreeId
            ? markWorktreeGitFailed(worktree, event.healthIssue)
            : worktree,
        ),
      };
    }),
    worktreeError: worktreeGitFailedNotice(event, get().projects),
  });
  return true;
}

function applyWorktreeNeedsRepairEvent(
  event: WorktreeNeedsRepairEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const key = heldRepairKey(event.projectId, event.worktreeId);
  releaseHeldWorkspaceRepair(key);
  bufferedWorktreeGitReadyEvents.delete(
    createWorktreeLifecycleKey(event.projectId, event.worktreeId),
  );
  if (
    event.presentation === 'background' &&
    !worktreeIsSelected(event.projectId, event.worktreeId)
  ) {
    heldWorkspaceRepairs.set(key, {
      event,
      rowSeen: heldRepairRowRemains(get().projects, event),
    });
    const project = get().projects.find(
      (candidate) => candidate.id === event.projectId,
    );
    const worktreeName = heldRepairWorktreeName(project, event);
    useGitHubStore
      .getState()
      .addToast(
        worktreeName === undefined
          ? 'Worktree needs repair before setup can finish. Select it to repair.'
          : `Worktree “${worktreeName}” needs repair before setup can finish. Select it to repair.`,
        'warning',
        undefined,
        {
          workspaceName: project
            ? getWorkspaceDisplayName(project)
            : event.projectId,
          key: heldRepairToastKey(key),
          ...(worktreeName === undefined
            ? {}
            : { blockMessageFromReplay: true }),
        },
      );
    return;
  }
  openWorkspaceRepair(event, get, set);
}

const heldWorkspaceRepairs = new Map<
  string,
  { event: WorktreeNeedsRepairEvent; rowSeen: boolean }
>();

function heldRepairKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function heldRepairToastKey(key: string): string {
  return `worktree-needs-repair/${key}`;
}

function releaseHeldWorkspaceRepair(key: string): void {
  heldWorkspaceRepairs.delete(key);
  clearFailureToast(heldRepairToastKey(key));
}

function worktreeIsSelected(projectId: string, worktreeId: string): boolean {
  const selection = useChatStore.getState().selectedWorktree;
  return (
    selection?.projectId === projectId && selection.worktreeId === worktreeId
  );
}

function heldRepairWorktreeName(
  project: SidebarItem | undefined,
  event: WorktreeNeedsRepairEvent,
): string | undefined {
  const row =
    project && project.type !== 'cowork'
      ? project.worktrees.find(
          (candidate) => candidate.uuid === event.worktreeId,
        )
      : undefined;
  const name =
    row?.label?.trim() ||
    (row ? worktreeNameOf(row).trim() : '') ||
    row?.branchName.trim() ||
    event.branchName.trim();
  return name.length > 0 ? name : undefined;
}

function heldRepairRow(
  projects: ProjectsState['projects'],
  held: WorktreeNeedsRepairEvent,
): WorktreeData | undefined {
  for (const project of projects) {
    if (project.id !== held.projectId || project.type === 'cowork') continue;
    const row = project.worktrees.find(
      (worktree) => worktree.uuid === held.worktreeId,
    );
    if (row) return row;
  }
  return undefined;
}

function heldRepairRowRemains(
  projects: ProjectsState['projects'],
  held: WorktreeNeedsRepairEvent,
): boolean {
  return heldRepairRow(projects, held) !== undefined;
}

function promoteHeldWorkspaceRepair(
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const selection = useChatStore.getState().selectedWorktree;
  if (!selection) return;
  const key = heldRepairKey(selection.projectId, selection.worktreeId);
  const held = heldWorkspaceRepairs.get(key);
  if (!held || get().pendingWorkspaceRepair) return;
  const row = heldRepairRow(get().projects, held.event);
  if (!row && !held.rowSeen) return;
  releaseHeldWorkspaceRepair(key);
  if (row?.setupPhase === 'git-pending')
    openWorkspaceRepair(held.event, get, set, false);
}

function reconcileHeldWorkspaceRepairs(
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const { projects } = get();
  for (const [key, held] of heldWorkspaceRepairs) {
    if (heldRepairRowRemains(projects, held.event)) held.rowSeen = true;
    else if (held.rowSeen) releaseHeldWorkspaceRepair(key);
  }
  promoteHeldWorkspaceRepair(get, set);
}

function openWorkspaceRepair(
  event: WorktreeNeedsRepairEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
  announce = true,
): void {
  const { projectId, worktreeId, branchName, repairIssues } = event;

  const project = get().projects.find(
    (candidate) => candidate.id === projectId,
  );
  const workspaceName = project ? getWorkspaceDisplayName(project) : projectId;
  const worktree =
    project && project.type !== 'cowork'
      ? project.worktrees.find((candidate) => candidate.uuid === worktreeId)
      : undefined;

  const selection = useChatStore.getState().selectedWorktree;
  if (
    selection?.projectId === projectId &&
    selection.worktreeId === worktreeId
  ) {
    useChatStore.getState().deselectWorktree();
  }

  set({
    projects: get().projects.map((candidate) => {
      if (candidate.id !== projectId || candidate.type === 'cowork') {
        return candidate;
      }
      return {
        ...candidate,
        worktrees: candidate.worktrees.filter((wt) => wt.uuid !== worktreeId),
      };
    }),
    pendingWorkspaceRepair: {
      workspaceId: projectId,
      workspaceName,
      id: worktreeId,
      displayName: worktree?.displayName ?? branchName,
      branchName,
      repairIssues,
      ...(event.existingBranch ? { existingBranch: event.existingBranch } : {}),
      ...(event.trackedRepoBaseBranches
        ? { trackedRepoBaseBranches: event.trackedRepoBaseBranches }
        : {}),
    },
  });

  if (announce)
    useGitHubStore
      .getState()
      .addToast(
        'Worktree needs repair before setup can finish.',
        'warning',
        undefined,
        { workspaceName },
      );
}

async function runTeardown(
  item: SidebarItem,
  projectId: string,
  worktreeId: string,
  appliedProjectWorktreeScripts: AppliedProjectWorktreeScripts,
): Promise<void> {
  if (item.type === 'single-repo') {
    const effectiveScripts = getSingleRepoDisplayScripts(
      item,
      worktreeId,
      appliedProjectWorktreeScripts,
    );
    const command = getScriptCommand(effectiveScripts, 'teardown');
    if (command) {
      const script = createProjectScriptDescriptor(
        'teardown',
        command,
        getScriptDevServerPattern(effectiveScripts, 'teardown'),
        getScriptShellDefinition(effectiveScripts, 'teardown'),
        getScriptInteractive(effectiveScripts, 'teardown'),
      );
      const result = await runTrackedScript(
        projectId,
        worktreeId,
        script,
        window.api.runScript({
          target: 'project',
          scriptName: 'teardown',
          projectId,
          worktreeId,
        }),
      );
      if (!result.success) {
        throw new TeardownFailedError({
          projectId,
          worktreeId,
          output: result.output,
          timedOut: result.timedOut,
        });
      }
    }
  } else {
    if (item.type === 'cowork') {
      throw new TeardownFailedError({
        projectId,
        worktreeId,
        output: 'Cowork projects have no teardown script to run.',
        timedOut: false,
      });
    }
    await runWorkspaceLifecycle({
      item,
      workspaceId: projectId,
      worktreeId,
      lifecycle: 'teardown',
      alreadyRunningMessage: 'Project teardown is already running',
      createRootFailure: (response): Error =>
        new TeardownFailedError({
          projectId,
          worktreeId,
          repoName: WORKSPACE_ROOT_REPO_NAME,
          output: response.output,
          timedOut: response.timedOut,
        }),
      createRepoFailure: (repo, response): Error =>
        new TeardownFailedError({
          projectId,
          worktreeId,
          repoId: repo.id,
          repoName: repo.name,
          output: response.output,
          timedOut: response.timedOut,
        }),
    });
  }
}

async function runTrackedScript(
  projectId: string,
  worktreeId: string,
  script: ReturnType<
    | typeof createProjectScriptDescriptor
    | typeof createWorkspaceRootScriptDescriptor
    | typeof createWorkspaceRepoScriptDescriptor
  >,
  request: Promise<ScriptRunResponse>,
): Promise<ScriptRunResponse> {
  const scriptsState = useScriptsStore.getState();
  scriptsState.startRun(projectId, worktreeId, script);

  try {
    const result = await request;
    scriptsState.completeRun(projectId, worktreeId, script.scriptKey, result);
    if (result.success) {
      useFileListStore.getState().invalidate(projectId, worktreeId);
      if (shouldRefreshDiscoveryAfterScriptLifecycle(script.lifecycle)) {
        useChatStore
          .getState()
          .queueWorktreeTabDiscoveryRefresh(projectId, worktreeId);
      }
    }
    return result;
  } catch (error) {
    const failure: ScriptRunResponse = {
      success: false,
      exitCode: null,
      output: error instanceof Error ? error.message : String(error),
      timedOut: false,
      durationMs: 0,
    };
    scriptsState.completeRun(projectId, worktreeId, script.scriptKey, failure);
    throw error;
  }
}

function getDisplayScripts(
  baseEffectiveScripts: ScriptOverrides | undefined,
  worktreeEffectiveScripts: ScriptOverrides | undefined,
): ScriptOverrides | undefined {
  if (
    worktreeEffectiveScripts &&
    Object.keys(worktreeEffectiveScripts).length > 0
  ) {
    return worktreeEffectiveScripts;
  }

  return baseEffectiveScripts;
}

function getSingleRepoDisplayScripts(
  item: SingleRepoSidebarItem,
  worktreeId: string,
  appliedProjectWorktreeScripts: AppliedProjectWorktreeScripts,
): ScriptOverrides | undefined {
  const worktreeEffective = item.worktreeEffective?.[worktreeId];
  return getDisplayScripts(
    getSingleRepoWorktreeEffectiveScripts(
      item,
      worktreeId,
      appliedProjectWorktreeScripts,
    ),
    worktreeEffective?.effectiveScripts,
  );
}

export function drainPendingTaskBranchNaming(
  projectId: string,
  worktreeId: string,
  get: () => ProjectsState,
): void {
  const branchKey = createWorktreeLifecycleKey(projectId, worktreeId);
  const pending = get().pendingTaskBranchNamings[branchKey];
  if (pending === undefined) {
    return;
  }

  void window.api.scheduleTaskBranchNaming({
    projectId,
    worktreeId,
    text: pending.text,
    ...(pending.chatId ? { chatId: pending.chatId } : {}),
    ...(pending.selectedRepoId
      ? { selectedRepoId: pending.selectedRepoId }
      : {}),
  });
  get().clearPendingTaskBranchNaming(projectId, worktreeId);
}

function getWorkspaceBeforeScriptName(
  lifecycle: ProjectLifecycleScriptName,
): string {
  return `before-${lifecycle}`;
}

function getWorkspaceAfterScriptName(
  lifecycle: ProjectLifecycleScriptName,
): string {
  return `after-${lifecycle}`;
}

function createWorkspaceLifecycleError(
  lifecycle: ProjectLifecycleScriptName,
  response: ScriptRunResponse,
): Error {
  return new Error(response.output || `Project ${lifecycle} failed`);
}

function createRejectedWorkspaceLifecycleError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function hasWorkspaceLifecycleScripts(
  item: MultiRepoSidebarItem,
  worktreeId: string,
  lifecycle: ProjectLifecycleScriptName,
): boolean {
  const worktreeEffective = item.worktreeEffective?.[worktreeId];
  const rootScripts = getDisplayScripts(
    item.effectiveScripts,
    worktreeEffective?.effectiveScripts,
  );
  if (
    getScriptCommand(rootScripts, getWorkspaceBeforeScriptName(lifecycle)) ||
    getScriptCommand(rootScripts, getWorkspaceAfterScriptName(lifecycle))
  ) {
    return true;
  }

  return item.repos.some((repo) => {
    const repoScripts = getDisplayScripts(
      repo.effectiveScripts,
      worktreeEffective?.repos?.[repo.id]?.effectiveScripts,
    );
    return Boolean(getScriptCommand(repoScripts, lifecycle));
  });
}

function getSettledWorkspaceLifecycleFailure(
  results: PromiseSettledResult<{
    repo: WorkspaceRepoData;
    response: ScriptRunResponse;
  }>[],
  createRepoFailure: (
    repo: WorkspaceRepoData,
    response: ScriptRunResponse,
  ) => Error,
): Error | null {
  for (const result of results) {
    if (result.status === 'rejected') {
      return createRejectedWorkspaceLifecycleError(result.reason);
    }

    if (!result.value.response.success) {
      return createRepoFailure(result.value.repo, result.value.response);
    }
  }

  return null;
}

const pendingWorkspaceLifecycles = new Set<string>();

async function runWorkspaceLifecycle(
  options: Parameters<typeof runWorkspaceLifecycleScripts>[0],
): Promise<void> {
  const key = `${options.workspaceId}/${options.worktreeId}/${options.lifecycle}`;
  if (pendingWorkspaceLifecycles.has(key))
    throw new Error(options.alreadyRunningMessage);
  pendingWorkspaceLifecycles.add(key);
  try {
    await runWorkspaceLifecycleScripts(options);
  } finally {
    pendingWorkspaceLifecycles.delete(key);
  }
}

async function runWorkspaceLifecycleScripts(options: {
  item: MultiRepoSidebarItem;
  workspaceId: string;
  worktreeId: string;
  lifecycle: ProjectLifecycleScriptName;
  alreadyRunningMessage: string;
  createRootFailure: (response: ScriptRunResponse) => Error;
  createRepoFailure: (
    repo: WorkspaceRepoData,
    response: ScriptRunResponse,
  ) => Error;
}): Promise<void> {
  const worktreeRuns =
    useScriptsStore.getState().runs[
      `${options.workspaceId}/${options.worktreeId}`
    ];
  if (hasActiveWorkspaceLifecycleRun(worktreeRuns, options.lifecycle)) {
    throw new Error(options.alreadyRunningMessage);
  }

  const item = await withFreshWorktreeEffective(
    options.item,
    options.worktreeId,
  );
  const worktreeEffective = item.worktreeEffective?.[options.worktreeId];
  const rootScripts = getDisplayScripts(
    item.effectiveScripts,
    worktreeEffective?.effectiveScripts,
  );

  const beforeScriptName = getWorkspaceBeforeScriptName(options.lifecycle);
  const beforeScript = getScriptCommand(rootScripts, beforeScriptName);
  if (beforeScript) {
    const result = await runTrackedScript(
      options.workspaceId,
      options.worktreeId,
      createWorkspaceRootScriptDescriptor(
        beforeScriptName,
        beforeScript,
        getScriptDevServerPattern(rootScripts, beforeScriptName),
        getScriptShellDefinition(rootScripts, beforeScriptName),
        getScriptInteractive(rootScripts, beforeScriptName),
      ),
      window.api.runScript({
        target: 'workspace-root',
        scriptName: beforeScriptName,
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
      }),
    );
    if (!result.success) {
      throw options.createRootFailure(result);
    }
  }

  const childRuns: Array<
    Promise<{ repo: WorkspaceRepoData; response: ScriptRunResponse }>
  > = [];
  for (const repo of item.repos) {
    const repoScripts = getDisplayScripts(
      repo.effectiveScripts,
      worktreeEffective?.repos?.[repo.id]?.effectiveScripts,
    );
    const command = getScriptCommand(repoScripts, options.lifecycle);
    if (!command) {
      continue;
    }

    childRuns.push(
      runTrackedScript(
        options.workspaceId,
        options.worktreeId,
        createWorkspaceRepoScriptDescriptor(
          repo.id,
          repo.name,
          options.lifecycle,
          command,
          getScriptDevServerPattern(repoScripts, options.lifecycle),
          getScriptShellDefinition(repoScripts, options.lifecycle),
          getScriptInteractive(repoScripts, options.lifecycle),
        ),
        window.api.runScript({
          target: 'workspace-repo',
          scriptName: options.lifecycle,
          workspaceId: options.workspaceId,
          worktreeId: options.worktreeId,
          repoId: repo.id,
        }),
      ).then((response) => ({ repo, response })),
    );
  }

  const childResults = await Promise.allSettled(childRuns);
  const childFailure = getSettledWorkspaceLifecycleFailure(
    childResults,
    options.createRepoFailure,
  );
  if (childFailure) {
    throw childFailure;
  }

  const afterScriptName = getWorkspaceAfterScriptName(options.lifecycle);
  const afterScript = getScriptCommand(rootScripts, afterScriptName);
  if (afterScript) {
    const result = await runTrackedScript(
      options.workspaceId,
      options.worktreeId,
      createWorkspaceRootScriptDescriptor(
        afterScriptName,
        afterScript,
        getScriptDevServerPattern(rootScripts, afterScriptName),
        getScriptShellDefinition(rootScripts, afterScriptName),
        getScriptInteractive(rootScripts, afterScriptName),
      ),
      window.api.runScript({
        target: 'workspace-root',
        scriptName: afterScriptName,
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
      }),
    );
    if (!result.success) {
      throw options.createRootFailure(result);
    }
  }
}

async function cancelWorktreeSetup(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await window.api.cancelWorktreeSetup({ projectId, worktreeId });
  } catch {}
}

async function stopRunningScripts(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const worktreeRuns =
    useScriptsStore.getState().runs[`${projectId}/${worktreeId}`];
  if (!worktreeRuns) return;

  const runningScriptKeys = Object.entries(worktreeRuns)
    .filter(([, run]) => isScriptRunActive(run.status))
    .map(([scriptKey]) => scriptKey);

  if (runningScriptKeys.length === 0) return;

  await Promise.all(
    runningScriptKeys.map(async (scriptKey) => {
      try {
        const response = await window.api.stopScript({
          projectId,
          worktreeId,
          scriptKey,
        });
        const scriptsState = useScriptsStore.getState();
        if (response) {
          scriptsState.completeRun(projectId, worktreeId, scriptKey, response);
        } else {
          scriptsState.completeStaleRun(projectId, worktreeId, scriptKey);
        }
      } catch {
        useScriptsStore
          .getState()
          .completeStaleRun(projectId, worktreeId, scriptKey);
      }
    }),
  );
}

async function stopRunningHooks(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const worktreeRuns =
    useHooksStore.getState().runs[`${projectId}/${worktreeId}`];
  if (!worktreeRuns) return;

  const runningHookKeys = Object.entries(worktreeRuns)
    .filter(([, run]) => run.status === 'running')
    .map(([hookKey]) => hookKey);

  if (runningHookKeys.length === 0) return;

  await Promise.all(
    runningHookKeys.map(async (hookKey) => {
      const response = await window.api.stopHook({
        projectId,
        worktreeId,
        hookKey,
      });
      if (response) {
        useHooksStore
          .getState()
          .completeRun(projectId, worktreeId, hookKey, response);
      }
    }),
  );
}

function refreshRestoredWorktreeActivity(
  projectId: string,
  worktreeId: string,
): void {
  void requestChangedFilesRefresh(projectId, worktreeId, {
    kind: 'mutation',
  }).catch((error: unknown) => {
    reportClientAppError(error);
  });
}

async function markArchivingAndAdmitSource(
  archiveKey: string,
  projectId: string,
  worktreeId: string,
  kind: 'single-repo' | 'multi-repo',
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): Promise<void> {
  set({
    archivingWorktrees: new Set(get().archivingWorktrees).add(archiveKey),
  });
  try {
    await assertWorktreeRemovalAdmitted(projectId, worktreeId, kind);
  } catch (error) {
    const archivingWorktrees = new Set(get().archivingWorktrees);
    archivingWorktrees.delete(archiveKey);
    set({ archivingWorktrees });
    throw error;
  }
  clearWorktreeActivity(projectId, worktreeId);
}

function deselectIfSelectedWorktree(
  projectId: string,
  worktreeId: string,
): void {
  const selected = useChatStore.getState().selectedWorktree;
  if (selected?.projectId === projectId && selected.worktreeId === worktreeId) {
    useChatStore.getState().deselectWorktree();
  }
}

interface ArchiveUiSnapshot {
  projectId: string;
  worktreeId: string;
  createdAt?: string;
  previousProjects: SidebarItem[];
  previousDiffStats: Record<string, DiffStats>;
  previousCommitsAhead: Record<string, boolean>;
  previousBaseBranches: Record<string, string | null>;
  previousDefaultBranches: Record<string, string | null>;
  previousUncommittedChanges: Record<string, boolean>;
  previousHasRemoteTracking: Record<string, boolean>;
  previousHasOriginRemote: Record<string, boolean>;
  previousHasBranchBeenPushed: Record<string, boolean>;
  previousHasUnpushedCommits: Record<string, boolean>;
  previousHasUnpulledCommits: Record<string, boolean>;
  previousRepoBranches: Record<string, RepoBranchInfo[]>;
  previousBaseBranchExistsLocally: Record<string, boolean>;
  previousBaseBranchExistsInRemote: Record<string, boolean>;
  previousWorkspaceDrift: Record<string, WorkspaceDriftSummary>;
  previousPendingTaskBranchNamings: Record<string, PendingTaskBranchNaming>;
  wasRegisteredForPrPolling: boolean;
  remainingWorktreeOrder: string[];
  expectedRemainingWorktreeOrder: string[];
}

async function beginArchiveUiRemoval(
  projectId: string,
  worktreeId: string,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): Promise<ArchiveUiSnapshot> {
  await useChatStore.getState().flushWorktreeTabs(projectId, worktreeId);
  useChatStore.getState().suppressWorktreePersistence(projectId, worktreeId);

  const archiveKey = createDiffStatsKey(projectId, worktreeId);
  const driftKey = createWorkspaceDriftKey(projectId, worktreeId);

  const previousProjects = get().projects;
  const previousDiffStats = get().diffStats;
  const previousCommitsAhead = get().commitsAhead;
  const previousBaseBranches = get().baseBranches;
  const previousDefaultBranches = get().defaultBranches;
  const previousUncommittedChanges = get().uncommittedChanges;
  const previousHasRemoteTracking = get().hasRemoteTracking;
  const previousHasOriginRemote = get().hasOriginRemote;
  const previousHasBranchBeenPushed = get().hasBranchBeenPushed;
  const previousHasUnpushedCommits = get().hasUnpushedCommits;
  const previousHasUnpulledCommits = get().hasUnpulledCommits;
  const previousRepoBranches = get().repoBranches;
  const previousBaseBranchExistsLocally = get().baseBranchExistsLocally;
  const previousBaseBranchExistsInRemote = get().baseBranchExistsInRemote;
  const previousWorkspaceDrift = get().workspaceDrift;
  const previousPendingTaskBranchNamings = get().pendingTaskBranchNamings;
  const wasRegisteredForPrPolling = registeredForPrPolling.has(archiveKey);
  const archivedProject = previousProjects.find(
    (project) => project.id === projectId,
  );
  const createdAt =
    archivedProject && archivedProject.type !== 'cowork'
      ? archivedProject.worktrees.find(
          (worktree) => worktree.uuid === worktreeId,
        )?.createdAt
      : undefined;
  markArchiveSuppressedWorktree(projectId, worktreeId, createdAt);

  const updatedProjects = previousProjects.flatMap((p) => {
    if (p.id !== projectId || p.type === 'cowork') return p;
    const worktrees = flattenCurrentWorktreeGrouping(p, get()).filter(
      (wt) => wt.uuid !== worktreeId,
    );
    return {
      ...p,
      worktrees,
    };
  });

  const nextDiffStats = { ...previousDiffStats };
  delete nextDiffStats[archiveKey];
  const nextCommitsAhead = { ...previousCommitsAhead };
  delete nextCommitsAhead[archiveKey];
  const nextBaseBranches = { ...previousBaseBranches };
  delete nextBaseBranches[archiveKey];
  const nextDefaultBranches = { ...previousDefaultBranches };
  delete nextDefaultBranches[archiveKey];
  const nextUncommittedChanges = { ...previousUncommittedChanges };
  delete nextUncommittedChanges[archiveKey];
  const nextHasRemoteTracking = { ...previousHasRemoteTracking };
  delete nextHasRemoteTracking[archiveKey];
  const nextHasOriginRemote = { ...previousHasOriginRemote };
  delete nextHasOriginRemote[archiveKey];
  const nextHasBranchBeenPushed = { ...previousHasBranchBeenPushed };
  delete nextHasBranchBeenPushed[archiveKey];
  const nextHasUnpushedCommits = { ...previousHasUnpushedCommits };
  delete nextHasUnpushedCommits[archiveKey];
  const nextHasUnpulledCommits = { ...previousHasUnpulledCommits };
  delete nextHasUnpulledCommits[archiveKey];
  const nextRepoBranches = { ...previousRepoBranches };
  delete nextRepoBranches[archiveKey];
  const nextBaseBranchExistsLocally = { ...previousBaseBranchExistsLocally };
  delete nextBaseBranchExistsLocally[archiveKey];
  const nextBaseBranchExistsInRemote = { ...previousBaseBranchExistsInRemote };
  delete nextBaseBranchExistsInRemote[archiveKey];
  const nextWorkspaceDrift = { ...previousWorkspaceDrift };
  delete nextWorkspaceDrift[driftKey];
  const nextPendingTaskBranchNamings = { ...previousPendingTaskBranchNamings };
  delete nextPendingTaskBranchNamings[archiveKey];
  registeredForPrPolling.delete(archiveKey);

  set({
    projects: updatedProjects,
    diffStats: nextDiffStats,
    commitsAhead: nextCommitsAhead,
    baseBranches: nextBaseBranches,
    defaultBranches: nextDefaultBranches,
    uncommittedChanges: nextUncommittedChanges,
    hasRemoteTracking: nextHasRemoteTracking,
    hasOriginRemote: nextHasOriginRemote,
    hasBranchBeenPushed: nextHasBranchBeenPushed,
    hasUnpushedCommits: nextHasUnpushedCommits,
    hasUnpulledCommits: nextHasUnpulledCommits,
    repoBranches: nextRepoBranches,
    baseBranchExistsLocally: nextBaseBranchExistsLocally,
    baseBranchExistsInRemote: nextBaseBranchExistsInRemote,
    workspaceDrift: nextWorkspaceDrift,
    pendingTaskBranchNamings: nextPendingTaskBranchNamings,
  });

  const updatedProject = updatedProjects.find(
    (project) => project.id === projectId,
  );
  return {
    projectId,
    worktreeId,
    createdAt,
    previousProjects,
    previousDiffStats,
    previousCommitsAhead,
    previousBaseBranches,
    previousDefaultBranches,
    previousUncommittedChanges,
    previousHasRemoteTracking,
    previousHasOriginRemote,
    previousHasBranchBeenPushed,
    previousHasUnpushedCommits,
    previousHasUnpulledCommits,
    previousRepoBranches,
    previousBaseBranchExistsLocally,
    previousBaseBranchExistsInRemote,
    previousWorkspaceDrift,
    previousPendingTaskBranchNamings,
    wasRegisteredForPrPolling,
    remainingWorktreeOrder:
      !updatedProject || updatedProject.type === 'cowork'
        ? []
        : updatedProject.worktrees.map((worktree) => worktree.uuid),
    expectedRemainingWorktreeOrder:
      !archivedProject || archivedProject.type === 'cowork'
        ? []
        : archivedProject.worktrees
            .filter((worktree) => worktree.uuid !== worktreeId)
            .map((worktree) => worktree.uuid),
  };
}

function projectsWithRestoredWorktree(
  current: SidebarItem[],
  snapshot: ArchiveUiSnapshot,
): SidebarItem[] {
  const { projectId, worktreeId } = snapshot;
  const previousIndex = snapshot.previousProjects.findIndex(
    (project) => project.id === projectId,
  );
  const previous = snapshot.previousProjects[previousIndex];
  if (!previous || previous.type === 'cowork') return current;
  const restored = previous.worktrees.find(
    (worktree) => worktree.uuid === worktreeId,
  );
  if (!restored) return current;
  const currentProject = current.find((project) => project.id === projectId);
  if (!currentProject) {
    const next = [...current];
    next.splice(Math.min(previousIndex, next.length), 0, previous);
    return next;
  }
  if (
    currentProject.type === 'cowork' ||
    currentProject.worktrees.some((worktree) => worktree.uuid === worktreeId)
  ) {
    return current;
  }
  const previousAt = previous.worktrees.findIndex(
    (worktree) => worktree.uuid === worktreeId,
  );
  const earlierIds = new Set(
    previous.worktrees.slice(0, previousAt).map((worktree) => worktree.uuid),
  );
  const laterIds = new Set(
    previous.worktrees.slice(previousAt + 1).map((worktree) => worktree.uuid),
  );
  let insertAt = -1;
  currentProject.worktrees.forEach((worktree, index) => {
    if (earlierIds.has(worktree.uuid)) insertAt = index + 1;
  });
  if (insertAt < 0) {
    const laterAt = currentProject.worktrees.findIndex((worktree) =>
      laterIds.has(worktree.uuid),
    );
    insertAt = laterAt < 0 ? currentProject.worktrees.length : laterAt;
  }
  const worktrees = [...currentProject.worktrees];
  worktrees.splice(insertAt, 0, restored);
  return current.map((project) =>
    project === currentProject ? { ...currentProject, worktrees } : project,
  );
}

function withRestoredKey<V>(
  current: Record<string, V>,
  previous: Record<string, V>,
  key: string,
): Record<string, V> {
  if (!(key in previous)) return current;
  return { ...current, [key]: previous[key] };
}

function rollbackArchiveUiRemoval(
  snapshot: ArchiveUiSnapshot,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  unmarkArchiveSuppressedWorktree(
    snapshot.projectId,
    snapshot.worktreeId,
    snapshot.createdAt,
    {
      clearActiveLoadFilters: true,
    },
  );
  useChatStore
    .getState()
    .resumeWorktreePersistence(snapshot.projectId, snapshot.worktreeId);
  if (snapshot.wasRegisteredForPrPolling) {
    registeredForPrPolling.add(
      createDiffStatsKey(snapshot.projectId, snapshot.worktreeId),
    );
  }
  const key = createDiffStatsKey(snapshot.projectId, snapshot.worktreeId);
  const driftKey = createWorkspaceDriftKey(
    snapshot.projectId,
    snapshot.worktreeId,
  );
  const state = get();
  set({
    projects: projectsWithRestoredWorktree(state.projects, snapshot),
    diffStats: withRestoredKey(
      state.diffStats,
      snapshot.previousDiffStats,
      key,
    ),
    commitsAhead: withRestoredKey(
      state.commitsAhead,
      snapshot.previousCommitsAhead,
      key,
    ),
    baseBranches: withRestoredKey(
      state.baseBranches,
      snapshot.previousBaseBranches,
      key,
    ),
    defaultBranches: withRestoredKey(
      state.defaultBranches,
      snapshot.previousDefaultBranches,
      key,
    ),
    uncommittedChanges: withRestoredKey(
      state.uncommittedChanges,
      snapshot.previousUncommittedChanges,
      key,
    ),
    hasRemoteTracking: withRestoredKey(
      state.hasRemoteTracking,
      snapshot.previousHasRemoteTracking,
      key,
    ),
    hasOriginRemote: withRestoredKey(
      state.hasOriginRemote,
      snapshot.previousHasOriginRemote,
      key,
    ),
    hasBranchBeenPushed: withRestoredKey(
      state.hasBranchBeenPushed,
      snapshot.previousHasBranchBeenPushed,
      key,
    ),
    hasUnpushedCommits: withRestoredKey(
      state.hasUnpushedCommits,
      snapshot.previousHasUnpushedCommits,
      key,
    ),
    hasUnpulledCommits: withRestoredKey(
      state.hasUnpulledCommits,
      snapshot.previousHasUnpulledCommits,
      key,
    ),
    repoBranches: withRestoredKey(
      state.repoBranches,
      snapshot.previousRepoBranches,
      key,
    ),
    baseBranchExistsLocally: withRestoredKey(
      state.baseBranchExistsLocally,
      snapshot.previousBaseBranchExistsLocally,
      key,
    ),
    baseBranchExistsInRemote: withRestoredKey(
      state.baseBranchExistsInRemote,
      snapshot.previousBaseBranchExistsInRemote,
      key,
    ),
    workspaceDrift: withRestoredKey(
      state.workspaceDrift,
      snapshot.previousWorkspaceDrift,
      driftKey,
    ),
    pendingTaskBranchNamings: withRestoredKey(
      state.pendingTaskBranchNamings,
      snapshot.previousPendingTaskBranchNamings,
      key,
    ),
  });
}

function cleanupArchivedWorktreeRendererState(
  projectId: string,
  worktreeId: string,
  get: () => ProjectsState,
): void {
  notifyWorktreeRemoved(makeWorktreePanelKey(projectId, worktreeId));
  deselectIfSelectedWorktree(projectId, worktreeId);
  purgeTerminalWorktree(projectId, worktreeId);
  useChatStore.getState().cleanupWorktree(projectId, worktreeId);
  useChatStore.getState().dropWorktreeQueuedState(projectId, worktreeId);
  usePipelineRunsStore.getState().dropPendingForWorktree(projectId, worktreeId);
  usePipelineRunsStore.getState().releaseDetailOwner(projectId, worktreeId);
  get().clearPendingTaskBranchNaming(projectId, worktreeId);
  useScriptsStore.getState().cleanupWorktree(projectId, worktreeId);
  useHooksStore.getState().cleanupWorktree(projectId, worktreeId);
}

export function isWorktreeGone(projectId: string, worktreeId: string): boolean {
  const state = useProjectsStore.getState();
  const loaded = state.projectInventorySnapshot?.projects ?? [];
  return (
    state.workspaceRevisions !== null &&
    !state.failedWorkspaceIds.has(projectId) &&
    loaded.some(({ id }) => id === projectId) &&
    [...loaded, ...state.projects].every(
      (project) =>
        project.id !== projectId ||
        (project.type !== 'cowork' &&
          !project.worktrees.some(({ uuid }) => uuid === worktreeId)),
    )
  );
}

export function cleanupUnlistedWorktreeRendererState(
  projectId: string,
  worktreeId: string,
): boolean {
  const get = useProjectsStore.getState;
  const state = get();
  if (
    state.projectInventoryStatus !== 'ready' ||
    !state.projectInventorySnapshot ||
    state.failedWorkspaceIds.has(projectId)
  )
    return false;
  const hasOwner = (projects: readonly SidebarItem[]): boolean =>
    projects.some(
      (project) =>
        project.id === projectId &&
        (project.type === 'cowork' ||
          project.worktrees.some((row) => row.uuid === worktreeId)),
    );
  if (
    hasOwner(state.projects) ||
    hasOwner(state.projectInventorySnapshot.projects)
  )
    return false;
  cleanupArchivedWorktreeRendererState(projectId, worktreeId, get);
  return true;
}

function finalizeArchiveUiRemoval(
  snapshot: ArchiveUiSnapshot,
  get: () => ProjectsState,
): void {
  clearArchiveSuppressedChatActivity(
    snapshot.projectId,
    snapshot.worktreeId,
    snapshot.createdAt,
  );
  cleanupArchivedWorktreeRendererState(
    snapshot.projectId,
    snapshot.worktreeId,
    get,
  );
}

export async function discardWorkspaceRepairReservation(
  workspaceId: string,
  worktreeId: string,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): Promise<void> {
  const response = await window.api.archiveWorkspaceWorktree({
    workspaceId,
    worktreeId,
  });
  useChatStore.getState().cleanupWorktree(workspaceId, worktreeId);
  useChatStore.getState().dropWorktreeQueuedState(workspaceId, worktreeId);
  removeTemporaryWorkspaceFromUi(
    response.removedTemporaryWorkspaceId,
    get,
    set,
  );
}

export function removeTemporaryWorkspaceFromUi(
  workspaceId: string | undefined,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  if (!workspaceId) {
    return;
  }

  const projects = get().projects;
  if (!projects.some((project) => project.id === workspaceId)) {
    return;
  }

  set({
    projects: projects.filter((project) => project.id !== workspaceId),
  });
}

interface PendingSplitCompletion {
  createdAt?: string;
  awaitingFastResponse: boolean;
  bufferedEvent?: SplitTemporaryWorkspaceCompleteEvent;
}

const pendingSplitCompletions = new Map<string, PendingSplitCompletion>();

function formatQuotedNameList(names: string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  if (quoted.length === 1) return quoted[0];
  return `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

function buildSplitCompletionToastMessage(
  results: SplitTemporaryWorkspaceCompleteEvent['results'],
  rootDisposition?: SplitTemporaryWorkspaceCompleteEvent['rootDisposition'],
): string {
  const splitNames = results
    .filter((entry) => entry.disposition === 'split')
    .map((entry) => entry.repoName);
  const archivedNames = results
    .filter((entry) => entry.disposition === 'archived')
    .map((entry) => entry.repoName);
  const deletedNames = results
    .filter((entry) => entry.disposition === 'deleted')
    .map((entry) => entry.repoName);

  const parts: string[] = [];
  if (splitNames.length > 0) {
    parts.push(
      `moved ${formatQuotedNameList(splitNames)} to ${
        splitNames.length === 1 ? 'its own project' : 'their own projects'
      }`,
    );
  }
  if (archivedNames.length > 0) {
    parts.push(`archived ${formatQuotedNameList(archivedNames)}`);
  }
  if (deletedNames.length > 0) {
    parts.push(`deleted ${formatQuotedNameList(deletedNames)}`);
  }
  if (rootDisposition === 'archived') {
    parts.push('archived the project root items');
  } else if (rootDisposition === 'deleted') {
    parts.push('deleted the project root items');
  }
  if (parts.length === 0) {
    return 'Project split';
  }
  const detail = parts.join(', ');
  return `Project split: ${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
}

function injectReservedSplitWorktrees(
  response: SplitTemporaryWorkspaceResponse,
  sourceWorktree: WorktreeData | undefined,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): boolean {
  const splitResults = response.results.filter(
    (
      entry,
    ): entry is SplitTemporaryWorkspaceResponse['results'][number] & {
      destinationWorkspaceId: string;
      destinationWorktreeId: string;
    } =>
      entry.disposition === 'split' &&
      entry.destinationWorkspaceId !== undefined &&
      entry.destinationWorktreeId !== undefined,
  );
  if (splitResults.length === 0) {
    return true;
  }

  const projects = get().projects;
  let changed = false;
  const next = projects.map((project) => {
    if (project.type === 'cowork') {
      return project;
    }
    const hits = splitResults.filter(
      (entry) => entry.destinationWorkspaceId === project.id,
    );
    if (hits.length === 0) {
      return project;
    }
    const existingIds = new Set(project.worktrees.map((wt) => wt.uuid));
    const additions: WorktreeData[] = hits
      .filter((entry) => !existingIds.has(entry.destinationWorktreeId))
      .map((entry) => ({
        uuid: entry.destinationWorktreeId,
        displayName: sourceWorktree
          ? worktreeNameOf(sourceWorktree)
          : entry.repoName,
        branchName: sourceWorktree?.branchName ?? entry.repoName,
        createdAt: sourceWorktree?.createdAt ?? new Date().toISOString(),
        setupPhase: 'git-pending',
      }));
    if (additions.length === 0) {
      return project;
    }
    changed = true;
    return { ...project, worktrees: [...project.worktrees, ...additions] };
  });
  if (changed) {
    set({ projects: next });
  }

  const target = response.navigationTarget;
  if (target.kind !== 'worktree') {
    return true;
  }
  return next.some((project) => project.id === target.workspaceId);
}

function handleSplitTemporaryWorkspaceComplete(
  event: SplitTemporaryWorkspaceCompleteEvent,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
): void {
  const key = `${event.workspaceId}/${event.worktreeId}`;
  const pending = pendingSplitCompletions.get(key);
  if (pending?.awaitingFastResponse) {
    pending.bufferedEvent = event;
    return;
  }
  pendingSplitCompletions.delete(key);
  rebindPromptStashScope(event.workspaceId, event.worktreeId, null);

  for (const warning of event.warnings) {
    useGitHubStore.getState().addToast(warning, 'error', undefined, {
      projectId: event.workspaceId,
      worktreeId: event.worktreeId,
    });
  }

  if (event.success) {
    useGitHubStore
      .getState()
      .addToast(
        buildSplitCompletionToastMessage(event.results, event.rootDisposition),
        'success',
      );
    removeTemporaryWorkspaceFromUi(event.removedTemporaryWorkspaceId, get, set);
    void get().loadProjects({ silent: true });
    return;
  }

  unmarkArchiveSuppressedWorktree(
    event.workspaceId,
    event.worktreeId,
    pending?.createdAt,
    { clearActiveLoadFilters: true },
  );
  useChatStore
    .getState()
    .resumeWorktreePersistence(event.workspaceId, event.worktreeId);
  useGitHubStore
    .getState()
    .addToast(event.error ?? 'Failed to split project.', 'error', undefined, {
      projectId: event.workspaceId,
      worktreeId: event.worktreeId,
    });
  void get()
    .loadProjects({ silent: true })
    .then(() => {
      const chatStore = useChatStore.getState();
      const selected = chatStore.selectedWorktree;
      if (!selected) {
        return;
      }
      const projects = get().projects;
      const selectedStillExists = projects.some(
        (project) =>
          project.id === selected.projectId &&
          project.type !== 'cowork' &&
          project.worktrees.some(
            (worktree) => worktree.uuid === selected.worktreeId,
          ),
      );
      if (selectedStillExists) {
        return;
      }
      const restoredSource = projects.find(
        (project) =>
          project.id === event.workspaceId &&
          project.type !== 'cowork' &&
          project.worktrees.some(
            (worktree) => worktree.uuid === event.worktreeId,
          ),
      );
      if (restoredSource) {
        chatStore.selectWorktree(event.workspaceId, event.worktreeId);
      } else {
        chatStore.deselectWorktree();
      }
    });
}

async function performArchive(
  projectId: string,
  worktreeId: string,
  item: SingleRepoSidebarItem | MultiRepoSidebarItem,
  snapshot: ArchiveUiSnapshot,
  get: () => ProjectsState,
  set: (state: Partial<ProjectsState>) => void,
  options?: ArchiveWorktreeOptions,
): Promise<void> {
  const archiveResponse =
    item.type === 'multi-repo'
      ? await window.api.archiveWorkspaceWorktree({
          workspaceId: projectId,
          worktreeId,
          expectedCreatedAt: snapshot.createdAt,
          ...(options?.expectedBranchName
            ? { expectedBranchName: options.expectedBranchName }
            : {}),
          remainingWorktreeOrder: snapshot.remainingWorktreeOrder,
          expectedRemainingWorktreeOrder:
            snapshot.expectedRemainingWorktreeOrder,
          ...(options?.deleteBranch !== undefined
            ? { deleteBranch: options.deleteBranch }
            : {}),
          ...(options?.lockAfterArchive !== undefined
            ? { lockAfterArchive: options.lockAfterArchive }
            : {}),
          ...(options?.deleteWithoutRetentionIfMissing !== undefined
            ? {
                deleteWithoutRetentionIfMissing:
                  options.deleteWithoutRetentionIfMissing,
              }
            : {}),
          typedRefusal: true,
        })
      : await window.api.archiveWorktree({
          repoPath: item.repoPath,
          projectId,
          worktreeId,
          expectedCreatedAt: snapshot.createdAt,
          ...(options?.expectedBranchName
            ? { expectedBranchName: options.expectedBranchName }
            : {}),
          remainingWorktreeOrder: snapshot.remainingWorktreeOrder,
          expectedRemainingWorktreeOrder:
            snapshot.expectedRemainingWorktreeOrder,
          ...(options?.deleteBranch !== undefined
            ? { deleteBranch: options.deleteBranch }
            : {}),
          ...(options?.lockAfterArchive !== undefined
            ? { lockAfterArchive: options.lockAfterArchive }
            : {}),
          ...(options?.deleteWithoutRetentionIfMissing !== undefined
            ? {
                deleteWithoutRetentionIfMissing:
                  options.deleteWithoutRetentionIfMissing,
              }
            : {}),
          typedRefusal: true,
        });
  throwIfArchiveRefused(archiveResponse, {
    ...(options?.expectedBranchName !== undefined
      ? { expectedBranchName: options.expectedBranchName }
      : {}),
    ...(options?.deleteBranch !== undefined
      ? { deleteBranch: options.deleteBranch }
      : {}),
    ...(options?.deleteWithoutRetentionIfMissing !== undefined
      ? {
          deleteWithoutRetentionIfMissing:
            options.deleteWithoutRetentionIfMissing,
        }
      : {}),
  });

  for (const warning of archiveResponse.warnings) {
    useGitHubStore.getState().addToast(warning, 'warning', undefined, {
      category: 'Worktree',
      projectId,
      worktreeId,
    });
  }

  if (archiveResponse.removedTemporaryWorkspaceId) {
    useGitHubStore
      .getState()
      .addToast(
        'Hidden after archiving its last worktree.',
        'info',
        undefined,
        {
          workspaceName: getWorkspaceDisplayName(item),
        },
      );
  }

  finalizeArchiveUiRemoval(snapshot, get);
  removeTemporaryWorkspaceFromUi(
    archiveResponse.removedTemporaryWorkspaceId,
    get,
    set,
  );
  await Promise.all([
    useArchivedContainersStore
      .getState()
      .loadForWorkspace(projectId, { trailing: true }),
    get().loadProjects({ silent: true }),
  ]);
}

const diffStatsRequests = createDiffStatsRequests();

let diffStatsRefreshPromise: Promise<void> | null = null;
let diffStatsRefreshQueued = false;
let targetedDiffStatsRefreshTail: Promise<void> = Promise.resolve();

const bufferedWorktreeGitReadyEvents = new Map<string, WorktreeGitReadyEvent>();
const bufferedWorktreeGitFailedEvents = new Map<
  string,
  WorktreeGitFailedEvent
>();

function createWorktreeLifecycleKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

const WORKSPACE_WORKTREES_RELOAD_DEBOUNCE_MS = 400;
let workspaceWorktreesReloadTimeout: ReturnType<typeof setTimeout> | null =
  null;
let workspaceWorktreesReloadIsEventDriven = false;

function clearScheduledWorkspaceWorktreesReload(): void {
  if (workspaceWorktreesReloadTimeout !== null) {
    clearTimeout(workspaceWorktreesReloadTimeout);
    workspaceWorktreesReloadTimeout = null;
  }
  workspaceWorktreesReloadIsEventDriven = false;
}

function scheduleWorkspaceWorktreesReload(
  reload: () => void,
  eventDriven = true,
): void {
  clearScheduledWorkspaceWorktreesReload();
  workspaceWorktreesReloadIsEventDriven = eventDriven;
  workspaceWorktreesReloadTimeout = setTimeout(() => {
    workspaceWorktreesReloadTimeout = null;
    workspaceWorktreesReloadIsEventDriven = false;
    reload();
  }, WORKSPACE_WORKTREES_RELOAD_DEBOUNCE_MS);
}

let authoritativeProjectsLoadEpoch = 0;
let authoritativelyLoadedWorkspaceIds: ReadonlySet<string> = new Set();
let activeProjectsLoadPromise: Promise<void> | null = null;

export function getAuthoritativeProjectsLoadEpoch(): number {
  return authoritativeProjectsLoadEpoch;
}

export function wasLoadedAuthoritatively(workspaceId: string): boolean {
  return authoritativelyLoadedWorkspaceIds.has(workspaceId);
}

function worktreeNameIn(
  projects: readonly SidebarItem[],
  projectId: string,
  worktreeId: string,
): string | undefined {
  const project = projects.find((candidate) => candidate.id === projectId);
  if (project === undefined || project.type === 'cowork') return undefined;
  return project.worktrees.find((candidate) => candidate.uuid === worktreeId)
    ?.displayName;
}

function worktreeSubject(
  projects: readonly SidebarItem[],
  projectId: string,
  worktreeId: string,
): string {
  const name = worktreeNameIn(projects, projectId, worktreeId)?.trim();
  return name ? `“${name}”` : 'The worktree';
}

export function requestRemoteRecoveryProjectsReload(
  outageStartedLoadEpoch: number,
): void {
  if (authoritativeProjectsLoadEpoch > outageStartedLoadEpoch) {
    return;
  }
  if (workspaceWorktreesReloadIsEventDriven) {
    return;
  }
  scheduleWorkspaceWorktreesReload(() => {
    if (authoritativeProjectsLoadEpoch > outageStartedLoadEpoch) {
      return;
    }
    const inFlight = activeProjectsLoadPromise;
    if (inFlight) {
      void inFlight.finally(() => {
        if (authoritativeProjectsLoadEpoch <= outageStartedLoadEpoch) {
          void useProjectsStore.getState().loadProjects({ silent: true });
        }
      });
      return;
    }
    void useProjectsStore.getState().loadProjects({ silent: true });
  }, false);
}

/* eslint-disable @typescript-eslint/explicit-function-return-type */
export const useProjectsStore = create<ProjectsState>((set, get) => {
  const applyDiffStatsResponse = async (params: {
    response: DiffStatsBatchResponseItem[];
    pendingWorktreeKeys: Set<string>;
    mergeKeys?: Set<string>;
  }): Promise<void> => {
    const previousDiffStatsState = getCurrentDiffStatsState(get());
    const previousDiffStats = previousDiffStatsState.diffStats;
    const previousHasOriginRemote = previousDiffStatsState.hasOriginRemote;
    const previousBaseBranchExistsInRemote =
      previousDiffStatsState.baseBranchExistsInRemote;
    const previousRepoBranches = previousDiffStatsState.repoBranches;
    const built = buildDiffStatsState(
      params.response,
      params.pendingWorktreeKeys,
    );
    const {
      branchUpdates,
      healthUpdates,
      brokenKeys,
      diffOnlyKeys,
      ...builtNextState
    } = built;
    const responseKeys = new Set(
      params.response.map((item) =>
        createDiffStatsKey(item.projectId, item.worktreeId),
      ),
    );
    const stateForStabilization =
      params.mergeKeys || diffOnlyKeys.size > 0
        ? mergeDiffStatsStateForKeys(
            previousDiffStatsState,
            builtNextState,
            params.mergeKeys ?? responseKeys,
            diffOnlyKeys,
          )
        : builtNextState;
    const { state: nextState, changed: diffStatsChanged } =
      stabilizeDiffStatsState(previousDiffStatsState, stateForStabilization);

    for (const item of params.response) {
      if (item.mode !== 'diff_only' && !item.healthIssue)
        usePipelineRunsStore
          .getState()
          .releaseSetupFailedForWorktree(item.projectId, item.worktreeId);
    }
    const currentProjects = get().projects;
    const { hasBranchChange, hasHealthChange } = detectProjectMetadataChanges(
      currentProjects,
      branchUpdates,
      healthUpdates,
    );

    if (hasBranchChange || hasHealthChange) {
      const updatedProjects = applyProjectMetadataChanges(
        currentProjects,
        branchUpdates,
        healthUpdates,
      );
      set({
        projects: updatedProjects,
        ...nextState,
      });
      if (hasBranchChange) {
        await get().saveProjects(updatedProjects);
      }
    } else if (diffStatsChanged) {
      set({ ...nextState });
    }

    invalidateChangedFileLists(
      previousDiffStats,
      nextState.diffStats,
      (projectId, worktreeId) => {
        useFileListStore.getState().invalidate(projectId, worktreeId);
      },
    );

    const cleanRemoteDiffTransitions = collectRemoteCleanDiffStatTransitions(
      previousDiffStats,
      nextState.diffStats,
      previousHasOriginRemote,
      previousBaseBranchExistsInRemote,
      previousRepoBranches,
      nextState.hasOriginRemote,
      nextState.baseBranchExistsInRemote,
      nextState.repoBranches,
    );

    let canopyContentChanged = false;
    for (const item of params.response) {
      if (item.mode === 'diff_only') continue;
      const key = createDiffStatsKey(item.projectId, item.worktreeId);
      if (brokenKeys.has(key)) continue;
      const hadPrev = prevCanopyJsonHash.has(key);
      const prev = prevCanopyJsonHash.get(key);
      const curr = item.canopyJsonHash;
      if (hadPrev && prev !== curr) {
        canopyContentChanged = true;
        clearDismissedRecommendedPluginScopesForWorktree(
          item.projectId,
          item.worktreeId,
        );
      }
      prevCanopyJsonHash.set(key, curr);
    }
    if (canopyContentChanged) {
      void get().loadProjects({ silent: true });
    }

    const githubState = useGitHubStore.getState();
    for (const { projectId, worktreeId } of cleanRemoteDiffTransitions) {
      void githubState.requestFastRefresh(projectId, worktreeId, false);
    }
    registerPrPolling(
      nextState.commitsAhead,
      registeredForPrPolling,
      (projectId, worktreeId) => {
        void githubState.requestRefresh(projectId, worktreeId);
      },
    );
    updatePersistedDiffStatsState(getCurrentDiffStatsState(get()));
  };

  const getForegroundDiffStatsKey = (): string | null => {
    const selected = useChatStore.getState().selectedWorktree;
    if (!selected) {
      return null;
    }
    const key = createDiffStatsKey(selected.projectId, selected.worktreeId);
    markWorktreeDiffStatsActivityKey(key);
    return key;
  };

  const recordLiveWorktreeActivity = (nowMs: number): void => {
    const chatState = useChatStore.getState();
    for (const key of Array.from(chatState.unreadWorktreeKeys)) {
      markWorktreeDiffStatsActivityKey(key, nowMs);
    }
    for (const [key, worktreeChat] of Object.entries(chatState.worktreeChats)) {
      if (
        worktreeChat.tabs.some(
          (tab) => tab.status === 'streaming' || tab.unread === true,
        )
      ) {
        markWorktreeDiffStatsActivityKey(key, nowMs);
      }
    }

    const pipelineState = usePipelineRunsStore.getState();
    const activePipelineMaps = [
      pipelineState.runningExecutionsByWorktree,
      pipelineState.pausedExecutionsByWorktree,
      pipelineState.pendingExecutions,
      pipelineState.queuedExecutionsByWorktree,
    ];
    for (const entriesByWorktree of activePipelineMaps) {
      for (const [key, entries] of Object.entries(entriesByWorktree)) {
        if (
          (entries instanceof Set && entries.size > 0) ||
          (Array.isArray(entries) && entries.length > 0)
        ) {
          markWorktreeDiffStatsActivityKey(key, nowMs);
        }
      }
    }
    for (const key of Array.from(pipelineState.unseenPipelineWorktreeKeys)) {
      markWorktreeDiffStatsActivityKey(key, nowMs);
    }
    for (const key of Array.from(
      pipelineState.unseenFailedPipelineWorktreeKeys,
    )) {
      markWorktreeDiffStatsActivityKey(key, nowMs);
    }
  };

  const applyPollStatesFromResponse = (
    response: DiffStatsBatchResponseItem[],
    foregroundKey: string | null,
    forceReset: boolean,
  ): void => {
    const nowMs = Date.now();
    for (const item of response) {
      const key = createDiffStatsKey(item.projectId, item.worktreeId);
      const previous = worktreeDiffStatsPollStates.get(key);
      const signature = buildDiffStatsChangeSignature(item);
      if (
        previous !== undefined &&
        previous.lastChangeSignature !== null &&
        previous.lastChangeSignature !== signature
      ) {
        markWorktreeDiffStatsActivityKey(key, nowMs);
      }
      if (forceReset) {
        markWorktreeDiffStatsActivityKey(key, nowMs);
      }
      const activityAt = getWorktreeDiffStatsActivityAtMs(key) ?? 0;
      worktreeDiffStatsPollStates.set(
        key,
        computeNextDiffStatsPollState({
          previous,
          signature,
          isForeground: key === foregroundKey,
          isRecentlyActive:
            nowMs - activityAt <= DIFF_STATS_RECENT_ACTIVITY_WINDOW_MS,
          forceReset,
          nowMs,
        }),
      );
    }
  };

  const applyOwnedDiffStatsResponse = async (params: {
    request: DiffStatsRequest;
    response: DiffStatsBatchResponseItem[];
    pendingWorktreeKeys: Set<string>;
    mergeKeys: Set<string> | undefined;
    foregroundKey: string | null;
  }): Promise<void> => {
    const { request, mergeKeys, foregroundKey } = params;
    const response = params.response.filter((item) =>
      request.owns(createDiffStatsKey(item.projectId, item.worktreeId)),
    );
    const pendingWorktreeKeys = new Set(
      Array.from(params.pendingWorktreeKeys).filter(request.owns),
    );
    if (mergeKeys?.size === 0 && pendingWorktreeKeys.size === 0) return;
    applyPollStatesFromResponse(response, foregroundKey, false);
    await applyDiffStatsResponse({ response, pendingWorktreeKeys, mergeKeys });
  };

  const runRefreshDiffStatsOnce = async (): Promise<void> => {
    const { refreshableWorktrees, pendingWorktreeKeys, totalCount } =
      collectRefreshableWorktrees(get().projects);

    if (totalCount === 0) {
      diffStatsRequests.dropAll();
      worktreeDiffStatsPollStates.clear();
      const currentDiffStatsState = getCurrentDiffStatsState(get());
      if (diffStatsStateHasEntries(currentDiffStatsState)) {
        const emptyState = emptyDiffStatsState();
        set(emptyState);
        updatePersistedDiffStatsState(emptyState);
      }
      return;
    }

    const refreshedKeys = refreshableWorktrees.map((worktree) =>
      createDiffStatsKey(worktree.projectId, worktree.worktreeId),
    );
    const request = diffStatsRequests.begin([
      ...refreshedKeys,
      ...pendingWorktreeKeys,
    ]);
    try {
      const response =
        refreshableWorktrees.length === 0
          ? []
          : await window.api.getDiffStatsBatch({
              worktrees: refreshableWorktrees.map((wt) => ({
                projectId: wt.projectId,
                worktreeId: wt.worktreeId,
              })),
              source: 'renderer-global-poll',
            });
      const mergeKeys = request.isLatest()
        ? undefined
        : new Set(refreshedKeys.filter(request.owns));
      await applyOwnedDiffStatsResponse({
        request,
        response,
        pendingWorktreeKeys,
        mergeKeys,
        foregroundKey: getForegroundDiffStatsKey(),
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to refresh diff stats:', error);
    } finally {
      request.finish();
    }
  };

  const runScheduledDiffStatsTickOnce = async (): Promise<void> => {
    const { refreshableWorktrees, pendingWorktreeKeys, totalCount } =
      collectRefreshableWorktrees(get().projects);

    if (totalCount === 0) {
      diffStatsRequests.dropAll();
      worktreeDiffStatsPollStates.clear();
      const currentDiffStatsState = getCurrentDiffStatsState(get());
      if (diffStatsStateHasEntries(currentDiffStatsState)) {
        const emptyState = emptyDiffStatsState();
        set(emptyState);
        updatePersistedDiffStatsState(emptyState);
      }
      return;
    }

    const foregroundKey = getForegroundDiffStatsKey();
    const nowMs = Date.now();
    recordLiveWorktreeActivity(nowMs);
    const validKeys = new Set(
      refreshableWorktrees.map((worktree) =>
        createDiffStatsKey(worktree.projectId, worktree.worktreeId),
      ),
    );
    pruneWorktreeDiffStatsRuntime(validKeys);
    const currentDiffStatsState = getCurrentDiffStatsState(get());
    const prunedDiffStats = stabilizeDiffStatsState(
      currentDiffStatsState,
      pruneDiffStatsState(currentDiffStatsState, validKeys),
    );
    if (prunedDiffStats.changed) {
      set(prunedDiffStats.state);
      updatePersistedDiffStatsState(prunedDiffStats.state);
    }
    const plan = planScheduledDiffStatsBatch({
      worktrees: refreshableWorktrees,
      pollStates: worktreeDiffStatsPollStates,
      activityAtMs: worktreeDiffStatsActivityAtMs,
      foregroundKey,
      nowMs,
      batchLimit: DIFF_STATS_BACKGROUND_BATCH_LIMIT,
    });
    for (const key of plan.prunedKeys) {
      worktreeDiffStatsPollStates.delete(key);
    }
    if (plan.batch.length === 0) {
      return;
    }

    const batchKeys = plan.batch.map((wt) =>
      createDiffStatsKey(wt.projectId, wt.worktreeId),
    );
    const request = diffStatsRequests.begin([
      ...batchKeys,
      ...pendingWorktreeKeys,
    ]);
    try {
      const response = await window.api.getDiffStatsBatch({
        worktrees: plan.batch.map((wt) => {
          const key = createDiffStatsKey(wt.projectId, wt.worktreeId);
          return {
            projectId: wt.projectId,
            worktreeId: wt.worktreeId,
            mode: getSidebarStatsRequestMode(
              key,
              foregroundKey,
              Object.prototype.hasOwnProperty.call(
                currentDiffStatsState.hasOriginRemote,
                key,
              ),
            ),
          };
        }),
        source: 'renderer-global-poll',
      });
      await applyOwnedDiffStatsResponse({
        request,
        response,
        pendingWorktreeKeys,
        mergeKeys: new Set(batchKeys.filter(request.owns)),
        foregroundKey,
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to refresh scheduled diff stats:', error);
    } finally {
      request.finish();
    }
  };

  const fastDiffStatsQueue = createFastDiffStatsQueue({
    refresh: (projectId, worktreeId) =>
      get().refreshWorktreeDiffStats(projectId, worktreeId),
  });

  const runTargetedDiffStatsRefresh = async (
    worktrees: RefreshableWorktreeRef[],
    options?: { skipFetch?: boolean },
  ): Promise<boolean> => {
    const refreshableWorktrees = worktrees.filter((candidate) => {
      const project = get().projects.find(
        (item) => item.id === candidate.projectId,
      );
      if (!project || project.type === 'cowork') {
        return true;
      }
      const worktree = project.worktrees.find(
        (item) => item.uuid === candidate.worktreeId,
      );
      return worktree?.setupPhase !== 'git-pending';
    });
    if (refreshableWorktrees.length === 0) {
      return false;
    }
    const mergeKeys = new Set(
      refreshableWorktrees.map((worktree) =>
        createDiffStatsKey(worktree.projectId, worktree.worktreeId),
      ),
    );
    const activityAt = Date.now();
    for (const key of Array.from(mergeKeys)) {
      markWorktreeDiffStatsActivityKey(key, activityAt);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const request = diffStatsRequests.begin(mergeKeys);
      try {
        const response = await window.api.getDiffStatsBatch({
          worktrees: refreshableWorktrees,
          skipFetch: options?.skipFetch,
          source: 'renderer-targeted',
        });
        if (!Array.from(mergeKeys).every(request.owns)) {
          continue;
        }
        const responseByKey = new Map(
          response.map((item) => [
            createDiffStatsKey(item.projectId, item.worktreeId),
            item,
          ]),
        );
        const hasFreshStatusForEveryWorktree = refreshableWorktrees.every(
          (worktree) => {
            const item = responseByKey.get(
              createDiffStatsKey(worktree.projectId, worktree.worktreeId),
            );
            return (
              item !== undefined &&
              item.healthIssue === undefined &&
              typeof item.hasUncommittedChanges === 'boolean'
            );
          },
        );
        applyPollStatesFromResponse(
          response,
          getForegroundDiffStatsKey(),
          true,
        );
        await applyDiffStatsResponse({
          response,
          pendingWorktreeKeys: new Set(),
          mergeKeys,
        });
        return hasFreshStatusForEveryWorktree;
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('Failed to refresh targeted diff stats:', error);
        return false;
      } finally {
        request.finish();
      }
    }
    return false;
  };

  const refreshDiffStatsForWorktrees = (
    worktrees: RefreshableWorktreeRef[],
    options?: { skipFetch?: boolean },
  ): Promise<boolean> => {
    const refresh = reconcileChangedFilesAfterStats(worktrees, () =>
      targetedDiffStatsRefreshTail.then(() =>
        runTargetedDiffStatsRefresh(worktrees, options),
      ),
    );
    targetedDiffStatsRefreshTail = refresh.then(
      () => undefined,
      () => undefined,
    );
    return refresh;
  };

  return {
    projects: [],
    projectsLoadCount: 0,
    workspaceRevisions: null,
    isLoading: false,
    hasHydratedProjects: false,
    projectInventoryStatus: 'unhydrated',
    projectInventorySnapshot: null,
    projectLoadWarningKeys: new Set<string>(),
    failedWorkspaceIds: new Set<string>(),
    projectLoadWarnings: [],
    appliedProjectWorktreeScripts: {},
    appliedProjectWorktreeHooks: {},
    ...initialPersistedDiffStatsState,
    workspaceDrift: {},
    workspaceReferenceRepoStatus: {},
    discoveryLoading: new Set<string>(),
    creatingWorktreeForProject: new Set<string>(),
    hiddenWorkspaceIds: [],
    temporaryHiddenWorkspaceId: null,
    hydrateHiddenWorkspaceIds: (ids): void => {
      set((state) =>
        sameJsonValue(state.hiddenWorkspaceIds, ids)
          ? state
          : { hiddenWorkspaceIds: ids },
      );
    },
    setHiddenWorkspaceIds: (ids): void => {
      const { temporaryHiddenWorkspaceId } = get();
      set({ hiddenWorkspaceIds: ids });
      void window.api
        .savePreferences({
          worktreeFilterHiddenWorkspaceIds: ids.filter(
            (id) => id !== temporaryHiddenWorkspaceId,
          ),
        })
        .catch(() => {});
    },
    recentlyAddedProjectIds: new Set<string>(),
    detectRecentlyAddedProjects: (): void => {
      const state = get();
      const currentIds = new Set(state.projects.map((p) => p.id));

      if (!recentlyAddedBaselineCaptured) {
        if (state.hasHydratedProjects) {
          recentlyAddedBaselineCaptured = true;
          recentlyAddedBaselineIds = currentIds;
        }
        return;
      }

      const newIds = Array.from(currentIds).filter(
        (id) => !recentlyAddedBaselineIds.has(id),
      );
      for (const project of state.projects) {
        recentlyAddedBaselineIds.add(project.id);
      }

      if (newIds.length === 0) {
        return;
      }

      set((prev) => {
        const next = new Set(prev.recentlyAddedProjectIds);
        for (const id of newIds) {
          next.add(id);
        }
        return { recentlyAddedProjectIds: next };
      });

      for (const id of newIds) {
        const existing = recentlyAddedHighlightTimers.get(id);
        if (existing !== undefined) {
          window.clearTimeout(existing);
        }
        const timer = window.setTimeout(() => {
          recentlyAddedHighlightTimers.delete(id);
          set((prev) => {
            if (!prev.recentlyAddedProjectIds.has(id)) {
              return {};
            }
            const next = new Set(prev.recentlyAddedProjectIds);
            next.delete(id);
            return { recentlyAddedProjectIds: next };
          });
        }, RECENTLY_ADDED_PULSE_MS);
        recentlyAddedHighlightTimers.set(id, timer);
      }
    },
    clearRecentlyAddedProjectTimers: (): void => {
      recentlyAddedHighlightTimers.forEach((timer) =>
        window.clearTimeout(timer),
      );
      recentlyAddedHighlightTimers.clear();
    },
    pendingScrollToWorktree: null,
    requestScrollToWorktree: (
      projectId,
      worktreeId,
      reason = 'selected',
    ): void => {
      const current = get().pendingScrollToWorktree;
      if (
        reason === 'selected' &&
        current?.projectId === projectId &&
        current.worktreeId === worktreeId &&
        current.reason === 'created'
      ) {
        return;
      }
      if (
        current?.projectId === projectId &&
        current.worktreeId === worktreeId &&
        current.reason === reason
      ) {
        return;
      }
      set({
        pendingScrollToWorktree: { projectId, worktreeId, reason },
      });
    },
    clearPendingScrollToWorktree: (): void => {
      if (get().pendingScrollToWorktree !== null) {
        set({ pendingScrollToWorktree: null });
      }
    },
    tearingDownWorktrees: new Set<string>(),
    archivingWorktrees: new Set<string>(),
    pendingWorkspaceRepair: null,
    workspaceRepairPending: false,
    pendingHookChatPluginInstallPrompt: null,
    pendingRecommendedPluginPrompt: null,
    pendingTaskBranchNamings: {},

    enqueuePendingTaskBranchNaming: (
      projectId,
      worktreeId,
      text,
      options,
    ): void => {
      const enqueueProject = get().projects.find(
        (project) => project.id === projectId,
      );
      const worktree =
        enqueueProject && enqueueProject.type !== 'cowork'
          ? enqueueProject.worktrees.find(
              (candidate) => candidate.uuid === worktreeId,
            )
          : undefined;
      if (worktree && worktree.setupPhase !== 'git-pending') {
        void window.api.scheduleTaskBranchNaming({
          projectId,
          worktreeId,
          text,
          ...(options?.chatId ? { chatId: options.chatId } : {}),
          ...(options?.selectedRepoId
            ? { selectedRepoId: options.selectedRepoId }
            : {}),
        });
        return;
      }

      const key = `${projectId}/${worktreeId}`;
      set({
        pendingTaskBranchNamings: {
          ...get().pendingTaskBranchNamings,
          [key]: {
            text,
            ...(options?.chatId ? { chatId: options.chatId } : {}),
            ...(options?.selectedRepoId
              ? { selectedRepoId: options.selectedRepoId }
              : {}),
          },
        },
      });
    },

    clearPendingTaskBranchNaming: (projectId, worktreeId): void => {
      const key = `${projectId}/${worktreeId}`;
      const current = get().pendingTaskBranchNamings;
      if (!(key in current)) return;
      const next = { ...current };
      delete next[key];
      set({ pendingTaskBranchNamings: next });
    },

    subscribeToWorktreeGitLifecycleEvents: () => {
      const unsubReady = window.api.onWorktreeGitReady(
        (event: WorktreeGitReadyEvent): void => {
          if (applyWorktreeGitReadyEvent(event, get, set)) {
            return;
          }
          const key = createWorktreeLifecycleKey(
            event.projectId,
            event.worktreeId,
          );
          bufferedWorktreeGitFailedEvents.delete(key);
          bufferedWorktreeGitReadyEvents.set(key, event);
          void get().loadProjects({ silent: true });
        },
      );

      const unsubFailed = window.api.onWorktreeGitFailed(
        (event: WorktreeGitFailedEvent): void => {
          if (applyWorktreeGitFailedEvent(event, get, set)) {
            return;
          }
          const key = createWorktreeLifecycleKey(
            event.projectId,
            event.worktreeId,
          );
          bufferedWorktreeGitReadyEvents.delete(key);
          bufferedWorktreeGitFailedEvents.set(key, event);
          void get().loadProjects({ silent: true });
        },
      );

      const unsubNeedsRepair = window.api.onWorktreeNeedsRepair(
        (event: WorktreeNeedsRepairEvent): void => {
          applyWorktreeNeedsRepairEvent(event, get, set);
        },
      );
      const unsubHeldRepairSelection = useChatStore.subscribe(
        (state, previous): void => {
          if (
            heldWorkspaceRepairs.size > 0 &&
            state.selectedWorktree !== previous.selectedWorktree
          )
            promoteHeldWorkspaceRepair(get, set);
        },
      );
      const unsubHeldRepairProjects = useProjectsStore.subscribe(
        (state, previous): void => {
          if (
            heldWorkspaceRepairs.size > 0 &&
            (state.projects !== previous.projects ||
              (previous.pendingWorkspaceRepair !== null &&
                state.pendingWorkspaceRepair === null))
          )
            reconcileHeldWorkspaceRepairs(get, set);
        },
      );

      const unsubBranchChanged = window.api.onWorktreeBranchChanged(
        (event: WorktreeBranchChangedEvent): void => {
          applyWorktreeBranchChangedEvent(event, get, set);
        },
      );

      const unsubWorkspaceWorktrees = window.api.onWorkspaceWorktreesUpdated(
        (event: WorkspaceWorktreesUpdatedEvent): void => {
          if (!event.workspaceId) {
            return;
          }
          if (applyWorkspaceWorktreeUpdatedEvent(event, get, set)) {
            return;
          }
          scheduleWorkspaceWorktreesReload(() => {
            void get().loadProjects({ silent: true });
          });
        },
      );

      const unsubWorktreesFileChanged = window.api.onWorktreesFileChanged(
        (): void => {
          scheduleWorkspaceWorktreesReload(() => {
            void get().loadProjects({ silent: true });
          });
        },
      );

      const unsubOwnership = window.api.orgProjects.onOwnershipChanged(
        (): void => {
          scheduleWorkspaceWorktreesReload(() => {
            void get().loadProjects({ silent: true });
          });
        },
      );

      const unsubSplitComplete = window.api.onWorkspaceSplitTemporaryComplete(
        (event: SplitTemporaryWorkspaceCompleteEvent): void => {
          handleSplitTemporaryWorkspaceComplete(event, get, set);
        },
      );

      return (): void => {
        unsubReady();
        unsubFailed();
        unsubNeedsRepair();
        unsubHeldRepairSelection();
        unsubHeldRepairProjects();
        unsubBranchChanged();
        unsubWorkspaceWorktrees();
        unsubWorktreesFileChanged();
        unsubOwnership();
        unsubSplitComplete();
        clearScheduledWorkspaceWorktreesReload();
      };
    },

    inspectHookChatPluginDependencies: async (
      projectId,
      worktreeId,
      worktreeLabel,
    ) => {
      let response;
      try {
        response = await window.api.inspectHookChatPluginDependencies({
          projectId,
          worktreeId,
        });
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          'Failed to inspect hook chat plugin dependencies:',
          error,
        );
        return;
      }

      if (!response?.items || response.items.length === 0) {
        return;
      }

      const fallbackLabel = worktreeNameForId({
        projects: get().projects,
        projectId,
        worktreeId,
        liveName: (row) => row.branchName,
      });

      set({
        pendingHookChatPluginInstallPrompt: {
          projectId,
          worktreeId,
          worktreeLabel: worktreeLabel ?? fallbackLabel,
          items: response.items,
        },
      });
    },

    dismissPendingHookChatPluginInstallPrompt: () => {
      set({ pendingHookChatPluginInstallPrompt: null });
    },

    inspectRecommendedPlugins: async (
      projectId,
      worktreeId,
      options,
    ): Promise<void> => {
      const scopeKey = buildRecommendedPluginScopeKey(
        projectId,
        worktreeId,
        options?.repoId,
      );
      if (
        !options?.force &&
        dismissedRecommendedPluginScopeKeys.has(scopeKey)
      ) {
        return;
      }

      let response;
      try {
        response = await window.api.inspectRecommendedPlugins({
          workspaceId: projectId,
          worktreeId,
          repoId: options?.repoId,
        });
      } catch {
        return;
      }

      if (!response) return;
      const audience = await recommendationAudience(
        registeredHostedSettingsClient(),
        get().projects.find((project) => project.id === projectId)?.owner,
        response.items ?? [],
      );
      const items =
        audience.kind === 'organization'
          ? audience.items
          : (response.promptItems ?? []);
      if (items.length === 0 && (response.requirements?.length ?? 0) === 0) {
        return;
      }

      set({
        pendingRecommendedPluginPrompt: {
          projectId,
          worktreeId,
          repoId: options?.repoId,
          scopeLabel: options?.label ?? response.scopeLabel,
          items,
          requirements: response.requirements ?? [],
          ...(audience.kind === 'organization' && items.length > 0
            ? { organization: { setupProjectId: audience.setupProjectId } }
            : {}),
        },
      });
    },

    applyRecommendedPlugins: async ({
      projectId,
      worktreeId,
      repoId,
      selectedKeys,
      optOutKeys,
      clearOptOutKeys,
      dismissPromptOnSuccess,
    }): Promise<ApplyRecommendedPluginsResponse> => {
      const response = await window.api.applyRecommendedPlugins({
        workspaceId: projectId,
        worktreeId,
        repoId,
        selectedKeys,
        optOutKeys,
        clearOptOutKeys,
      });

      await get().loadProjects({ silent: true });

      const acceptedAny = response.results.some(
        (result) =>
          result.status === 'selected' ||
          result.status === 'installed-and-selected',
      );
      if (acceptedAny) {
        await useChatStore
          .getState()
          .syncEmptyChatPluginSelections(
            projectId,
            worktreeId,
            response.defaultPluginSelections,
            { repoId },
          );
      }

      const allSucceeded = response.results.every(
        (result) => result.status !== 'error',
      );
      if (allSucceeded) {
        const scopeKey = buildRecommendedPluginScopeKey(
          projectId,
          worktreeId,
          repoId,
        );
        dismissedRecommendedPluginScopeKeys.delete(scopeKey);

        if (dismissPromptOnSuccess) {
          set({ pendingRecommendedPluginPrompt: null });
        }
      }

      return response;
    },

    dismissPendingRecommendedPluginPrompt: (options): void => {
      const current = get().pendingRecommendedPluginPrompt;
      if (current && options?.remember) {
        const scopeKey = buildRecommendedPluginScopeKey(
          current.projectId,
          current.worktreeId,
          current.repoId,
        );
        dismissedRecommendedPluginScopeKeys.add(scopeKey);
      }
      set({ pendingRecommendedPluginPrompt: null });
    },

    worktreeError: null,
    clearWorktreeError: () => set({ worktreeError: null }),

    branchRenameRequest: null,

    requestBranchRename: (projectId: string, worktreeId: string): void => {
      set({ branchRenameRequest: { projectId, worktreeId } });
    },

    clearBranchRenameRequest: (): void => {
      set({ branchRenameRequest: null });
    },

    branchInfoRequest: null,

    requestBranchInfo: (projectId: string, worktreeId: string): void => {
      set({ branchInfoRequest: { projectId, worktreeId } });
    },

    clearBranchInfoRequest: (): void => {
      set({ branchInfoRequest: null });
    },

    ensureWorktreeEffective: async (projectId, worktreeIds) => {
      if (worktreeIds.length === 0) return true;
      const read = await readWorktreeEffective(projectId, worktreeIds).catch(
        recordWorktreeEffectiveFailure,
      );
      if (!read) return false;
      if (Object.keys(read).length === 0) return true;
      const known = get().projects.find((project) => project.id === projectId);
      const knownEffective =
        known && known.type !== 'cowork' ? known.worktreeEffective : undefined;
      if (
        knownEffective &&
        Object.entries(read).every(
          ([worktreeId, effective]) =>
            knownEffective[worktreeId] !== undefined &&
            stableStringify(knownEffective[worktreeId]) ===
              stableStringify(effective),
        )
      ) {
        return true;
      }
      set({
        projects: get().projects.map((project) =>
          project.id !== projectId || project.type === 'cowork'
            ? project
            : {
                ...project,
                worktreeEffective: {
                  ...(project.worktreeEffective ?? {}),
                  ...read,
                },
              },
        ),
      });
      return true;
    },
    loadProjects: (options) => {
      clearScheduledWorkspaceWorktreesReload();
      const generation = ++projectsLoadGeneration;
      const inventoryStartedAt = Date.now();
      const completionPromise = new Promise<void>((resolve, reject) => {
        projectsLoadCompletionResolvers.set(generation, (error, settledBy) => {
          if (options?.requireSuccess && error) {
            reject(error);
            return;
          }
          try {
            if (!error && settledBy) options?.onSettled?.(settledBy);
          } catch (callbackError) {
            reportClientAppError(callbackError);
          }
          resolve();
        });
      });
      let resolveActiveProjectsLoad: () => void = () => undefined;
      const activeLoadSettled = new Promise<void>((resolve) => {
        resolveActiveProjectsLoad = resolve;
      });
      activeProjectsLoadPromise = activeLoadSettled;
      if (__CANOPY_E2E__)
        observeFirstProjectsLoadRenderer(
          'projects-load-renderer-entered',
          () => {
            const state = get();
            return {
              generation,
              silent: options?.silent === true,
              isLoading: state.isLoading,
              hasHydratedProjects: state.hasHydratedProjects,
              priorProjectCount: state.projects.length,
            };
          },
        );
      void (async (): Promise<void> => {
        let heldE2eBarrier: E2eProjectsLoadBarrier | null = null;
        let settlementStage = 'ipc';
        let loadFailure: Error | undefined;
        let appliedFile: ProjectsLoadResult | undefined;
        const archiveSuppressedFilterKeys = new Set(
          archiveSuppressedWorktreeKeys,
        );
        set({
          projectInventoryStatus: 'loading',
          ...(!options?.silent ? { isLoading: true } : {}),
        });

        try {
          activeArchiveSuppressedLoadFilters.add(archiveSuppressedFilterKeys);
          const file = await window.api.loadProjects();
          settlementStage = 'post-ipc';
          if (__CANOPY_E2E__)
            observeFirstProjectsLoadRenderer(
              'projects-load-renderer-ipc-resolved',
              () => {
                const [loaded] = projectFirstProjectsLoadLists([file.items]);
                const remainingWorkspaceIds = Math.max(
                  0,
                  8 -
                    (Array.isArray(loaded.workspaceIds)
                      ? loaded.workspaceIds.length
                      : 0),
                );
                return {
                  generation,
                  ...loaded,
                  ...projectFirstProjectsLoadWarnings(
                    file.warnings,
                    remainingWorkspaceIds,
                  ),
                };
              },
            );
          heldE2eBarrier = await waitAtE2eProjectsLoadBarrier();
          if (generation !== projectsLoadGeneration) {
            if (__CANOPY_E2E__)
              observeFirstProjectsLoadRenderer(
                'projects-load-renderer-superseded',
                () => ({
                  generation,
                  latestGeneration: projectsLoadGeneration,
                  settlement: 'resolved',
                }),
              );
            return;
          }
          const loadWarnings = file.warnings ?? [];
          const loadedProjects = carryWorktreeEffective(
            mergeLoadedProjectsWithLastGoodState(
              file.items,
              get().projects,
              loadWarnings,
            ),
            get().projects,
          );
          const visibleItems = filterVisibleWorkspaceItems(
            filterArchiveSuppressedWorktrees(
              loadedProjects,
              archiveSuppressedFilterKeys,
            ),
          );
          const sorted = [...visibleItems].sort((a, b) => a.order - b.order);
          const normalized = mergePersistedPrStatuses(
            normalizeItemOrder(sorted),
            useGitHubStore.getState().prStatuses,
          );
          const nextWarningKeys = new Set<string>();
          const previousWarningKeys = get().projectLoadWarningKeys;

          for (const warning of loadWarnings) {
            const warningKey = createProjectLoadWarningKey(warning);
            nextWarningKeys.add(warningKey);
            if (!previousWarningKeys.has(warningKey)) {
              useGitHubStore
                .getState()
                .addToast(
                  formatProjectLoadWarningMessage(warning),
                  'error',
                  undefined,
                  { category: 'Pipeline' },
                );
            }
          }

          if (file.stale !== true)
            authoritativelyLoadedWorkspaceIds = new Set(
              file.items.map((item) => item.id),
            );
          set({
            projects: shareUnchangedProjects(get().projects, normalized),
            projectsLoadCount: get().projectsLoadCount + 1,
            workspaceRevisions:
              file.stale === true ? null : (file.revisions ?? null),
            isLoading: false,
            hasHydratedProjects: true,
            projectInventoryStatus: 'ready',
            projectInventorySnapshot: {
              projects: filterVisibleWorkspaceItems(loadedProjects),
              startedAt: inventoryStartedAt,
            },
            projectLoadWarningKeys: nextWarningKeys,
            failedWorkspaceIds: new Set(
              loadWarnings.map((warning) => warning.workspaceId),
            ),
            projectLoadWarnings: loadWarnings,
          });
          if (file.stale !== true) {
            authoritativeProjectsLoadEpoch += 1;
          }
          appliedFile = file;
          settlementStage = 'post-apply';
          if (__CANOPY_E2E__)
            observeFirstProjectsLoadRenderer(
              'projects-load-renderer-applied',
              () => {
                const projections = projectFirstProjectsLoadLists([
                  file.items,
                  loadedProjects,
                  visibleItems,
                  normalized,
                ]);
                return {
                  generation,
                  loaded: projections[0],
                  merged: projections[1],
                  visible: projections[2],
                  applied: projections[3],
                  isLoading: get().isLoading,
                  hasHydratedProjects: get().hasHydratedProjects,
                };
              },
            );
          useGitHubStore.getState().hydratePersistedPrStatuses(normalized);
        } catch (error) {
          loadFailure =
            error instanceof Error
              ? error
              : new Error('Failed to load projects.');
          const superseded = generation !== projectsLoadGeneration;
          if (__CANOPY_E2E__)
            observeFirstProjectsLoadRenderer(
              'projects-load-renderer-error',
              () => ({
                generation,
                latestGeneration: projectsLoadGeneration,
                phase: 'caught',
                settlementStage,
                superseded,
                ...classifyFirstProjectsLoadRendererError(error),
              }),
            );
          if (generation !== projectsLoadGeneration) {
            if (__CANOPY_E2E__)
              observeFirstProjectsLoadRenderer(
                'projects-load-renderer-superseded',
                () => ({
                  generation,
                  latestGeneration: projectsLoadGeneration,
                  settlement: 'rejected',
                }),
              );
            return;
          }
          // eslint-disable-next-line no-console
          console.error('Failed to load projects:', error);
          if (settlementStage !== 'ipc')
            reportClientAppError(error, { source: 'projects.load_settlement' });
          const current = get();
          set({
            isLoading: false,
            hasHydratedProjects: true,
            projectInventoryStatus: 'error',
            failedWorkspaceIds: new Set([
              ...Array.from(current.failedWorkspaceIds),
              ...current.projects.map((project) => project.id),
            ]),
          });
          if (__CANOPY_E2E__)
            observeFirstProjectsLoadRenderer(
              'projects-load-renderer-error',
              () => {
                const state = get();
                const [preserved] = projectFirstProjectsLoadLists([
                  state.projects,
                ]);
                return {
                  generation,
                  phase: 'state-preserved',
                  isLoading: state.isLoading,
                  hasHydratedProjects: state.hasHydratedProjects,
                  preserved,
                };
              },
            );
        } finally {
          activeArchiveSuppressedLoadFilters.delete(
            archiveSuppressedFilterKeys,
          );
          heldE2eBarrier?.resolveCompleted();
          if (e2eProjectsLoadBarrier === heldE2eBarrier) {
            e2eProjectsLoadBarrier = null;
          }
          resolveActiveProjectsLoad();
          if (activeProjectsLoadPromise === activeLoadSettled) {
            activeProjectsLoadPromise = null;
          }
          if (generation === projectsLoadGeneration) {
            resolveProjectsLoadsThrough(generation, loadFailure, appliedFile);
          }
          if (__CANOPY_E2E__)
            observeFirstProjectsLoadRenderer(
              'projects-load-renderer-completed',
              () => ({
                generation,
                latestGeneration: projectsLoadGeneration,
                resolvedThrough: generation === projectsLoadGeneration,
              }),
            );
        }
      })();
      return completionPromise;
    },

    saveProjects: async (items, options) => {
      const payload = mergePersistedPrStatuses(
        items ?? get().projects,
        useGitHubStore.getState().prStatuses,
      );
      const preserveWorkspaceIds = Array.from(get().failedWorkspaceIds);
      const saveOptions =
        preserveWorkspaceIds.length > 0
          ? { ...options, preserveWorkspaceIds }
          : options;
      try {
        if (saveOptions) {
          await window.api.saveProjects(payload, saveOptions);
        } else {
          await window.api.saveProjects(payload);
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('Failed to save projects:', error);
      }
    },

    refreshWorkspaceDrift: async (items) => {
      const sourceItems = items ?? get().projects;
      const entries = await Promise.all(
        sourceItems.flatMap((item) =>
          item.type === 'cowork'
            ? []
            : item.worktrees.map(async (worktree) => {
                const summary = await window.api
                  .readWorkspaceDriftSummary({
                    workspaceId: item.id,
                    worktreeId: worktree.uuid,
                  })
                  .catch((): null => null);
                const entry: WorkspaceDriftRead = {
                  key: createWorkspaceDriftKey(item.id, worktree.uuid),
                  summary,
                };
                return entry;
              }),
        ),
      );

      set({
        workspaceDrift: mergeWorkspaceDriftReads(get().workspaceDrift, entries),
      });
    },

    browseForRepo: async () => {
      return window.api.browseForRepo({ allowNonGit: true });
    },

    addLocalRepo: async (repoPath, options) => {
      const workspace = await window.api.addWorkspaceFromFolder({ repoPath });
      await get().loadProjects();
      if (workspace.type === 'cowork' && options?.activate !== false) {
        const { useStandaloneChatStore } =
          await import('./standaloneChatStore');
        await useStandaloneChatStore
          .getState()
          .activateCreatedCoworkWorkspace(workspace.id);
      }
      return { id: workspace.id, type: workspace.type };
    },

    addRemoteRepo: async (remoteUrl, destinationDir, options) => {
      const workspace = await window.api.addWorkspaceFromRemote({
        remoteUrl,
        destinationDir,
        ...(options?.jobId ? { jobId: options.jobId } : {}),
        ...(options?.privateMemory ? { privateMemory: true } : {}),
      });
      await get().loadProjects();
      return workspace.id;
    },

    initLocalRepo: async (name) => {
      const workspace = await window.api.createNewWorkspace({ name });
      await get().loadProjects();
      return workspace.id;
    },

    createOrgMemberCodeProject: async (request) => {
      const result =
        await window.api.orgProjects.createMemberCodeProject(request);
      if (result.ok) {
        await get()
          .loadProjects({ silent: true })
          .catch((): undefined => undefined);
      }
      return result;
    },

    createOrgMemberMultiRepoProject: async (request) => {
      const result =
        await window.api.orgProjects.createMemberMultiRepoProject(request);
      if (result.ok || result.code === 'setup-failed')
        await get()
          .loadProjects({ silent: true })
          .catch((): undefined => undefined);
      return result;
    },

    removeProject: async (projectId) => {
      const updated = normalizeItemOrder(
        get().projects.filter((item) => item.id !== projectId),
      );
      set({ projects: updated });
      await get().saveProjects(updated);

      const existingDiffs = get().diffStats;
      const filteredDiffs: Record<string, DiffStats> = {};
      const existingCommitsAhead = get().commitsAhead;
      const filteredCommitsAhead: Record<string, boolean> = {};
      const existingBaseBranches = get().baseBranches;
      const filteredBaseBranches: Record<string, string | null> = {};
      const existingDefaultBranches = get().defaultBranches;
      const filteredDefaultBranches: Record<string, string | null> = {};

      for (const [key, value] of Object.entries(existingDiffs)) {
        if (!key.startsWith(`${projectId}/`)) {
          filteredDiffs[key] = value;
        }
      }

      for (const [key, value] of Object.entries(existingCommitsAhead)) {
        if (!key.startsWith(`${projectId}/`)) {
          filteredCommitsAhead[key] = value;
        }
      }

      for (const [key, value] of Object.entries(existingBaseBranches)) {
        if (!key.startsWith(`${projectId}/`)) {
          filteredBaseBranches[key] = value;
        }
      }

      for (const [key, value] of Object.entries(existingDefaultBranches)) {
        if (!key.startsWith(`${projectId}/`)) {
          filteredDefaultBranches[key] = value;
        }
      }

      const filteredWorkspaceDrift: Record<string, WorkspaceDriftSummary> = {};
      for (const [key, value] of Object.entries(get().workspaceDrift)) {
        if (!key.startsWith(`${projectId}/`)) {
          filteredWorkspaceDrift[key] = value;
        }
      }

      set({
        appliedProjectWorktreeScripts:
          omitAppliedProjectWorktreeScriptsForPrefix(
            get().appliedProjectWorktreeScripts,
            `${projectId}/`,
          ),
        appliedProjectWorktreeHooks: omitAppliedProjectWorktreeHooksForPrefix(
          get().appliedProjectWorktreeHooks,
          `${projectId}/`,
        ),
        diffStats: filteredDiffs,
        commitsAhead: filteredCommitsAhead,
        baseBranches: filteredBaseBranches,
        defaultBranches: filteredDefaultBranches,
        workspaceDrift: filteredWorkspaceDrift,
      });
    },

    registerCreatedWorkspaceWorktree: async (projectId, created, options) =>
      finalizeCreatedWorktree(projectId, created, get, set, options),

    ...createWorktreeCreationActions({
      get,
      set,
      finalizeCreatedWorktree,
      drainPendingTaskBranchNaming,
      removeTemporaryWorkspaceFromUi,
      discardWorkspaceRepairReservation,
      refreshDiffStatsForWorktrees,
    }),

    cancelPendingWorkspaceRepair: async () => {
      const pending = get().pendingWorkspaceRepair;
      if (!pending) {
        return;
      }

      set({
        workspaceRepairPending: true,
        worktreeError: null,
      });

      try {
        await discardWorkspaceRepairReservation(
          pending.workspaceId,
          pending.id,
          get,
          set,
        );
        set({
          pendingWorkspaceRepair: null,
        });
      } catch (error) {
        const appError = toAppError(resolveClientAppError(error));
        if (appError)
          set({
            worktreeError: inlineFailure(
              appError,
              "Couldn't cancel the repair.",
            ),
          });
      } finally {
        set({ workspaceRepairPending: false });
      }
    },

    setupWorkspace: async (workspaceId, worktreeId) => {
      const item = get().projects.find(
        (project): project is MultiRepoSidebarItem =>
          project.type === 'multi-repo' && project.id === workspaceId,
      );
      if (!item) {
        throw new Error(`Project ${workspaceId} not found`);
      }

      await runWorkspaceLifecycle({
        item,
        workspaceId,
        worktreeId,
        lifecycle: 'setup',
        alreadyRunningMessage: 'Project setup is already running',
        createRootFailure: (response): Error =>
          createWorkspaceLifecycleError('setup', response),
        createRepoFailure: (_repo, response): Error =>
          createWorkspaceLifecycleError('setup', response),
      });
    },

    launchWorkspace: async (workspaceId, worktreeId) => {
      const item = get().projects.find(
        (project): project is MultiRepoSidebarItem =>
          project.type === 'multi-repo' && project.id === workspaceId,
      );
      if (!item) {
        throw new Error(`Project ${workspaceId} not found`);
      }

      await runWorkspaceLifecycle({
        item,
        workspaceId,
        worktreeId,
        lifecycle: 'launch',
        alreadyRunningMessage: 'Project launch is already running',
        createRootFailure: (response): Error =>
          createWorkspaceLifecycleError('launch', response),
        createRepoFailure: (_repo, response): Error =>
          createWorkspaceLifecycleError('launch', response),
      });
    },

    teardownWorkspace: async (workspaceId, worktreeId) => {
      const item = get().projects.find(
        (project): project is MultiRepoSidebarItem =>
          project.type === 'multi-repo' && project.id === workspaceId,
      );
      if (!item) {
        throw new Error(`Project ${workspaceId} not found`);
      }

      await runWorkspaceLifecycle({
        item,
        workspaceId,
        worktreeId,
        lifecycle: 'teardown',
        alreadyRunningMessage: 'Project teardown is already running',
        createRootFailure: (response): Error =>
          createWorkspaceLifecycleError('teardown', response),
        createRepoFailure: (_repo, response): Error =>
          createWorkspaceLifecycleError('teardown', response),
      });
    },

    archiveWorktree: async (projectId, worktreeId, options) => {
      const archiveKey = createDiffStatsKey(projectId, worktreeId);
      const existingArchive = inFlightArchives.get(archiveKey);
      if (existingArchive) return existingArchive;

      const item = get().projects.find((p) => p.id === projectId);
      if (!item || item.type === 'cowork') return;

      const archiveOperation = (async (): Promise<void> => {
        await markArchivingAndAdmitSource(
          archiveKey,
          projectId,
          worktreeId,
          item.type,
          get,
          set,
        );

        const targetWorktree = item.worktrees.find(
          (wt) => wt.uuid === worktreeId,
        );
        const isPendingGitSetup = targetWorktree?.setupPhase === 'git-pending';

        const archivedContainersStore = useArchivedContainersStore.getState();
        archivedContainersStore.registerPendingContainer({
          workspaceId: projectId,
          containerId: worktreeId,
          kind: 'worktree',
          name:
            nonBlankName(targetWorktree?.label) ??
            nonBlankName(targetWorktree?.branchName) ??
            nonBlankName(targetWorktree?.displayName) ??
            worktreeNameFromId(worktreeId),
          ...(targetWorktree?.branchName !== undefined
            ? { branchName: targetWorktree.branchName }
            : {}),
          state: options?.lockAfterArchive === true ? 'archived' : 'deleted',
        });
        await awaitPendingRemovalHoldForE2e();

        deselectIfSelectedWorktree(projectId, worktreeId);
        const teardownKey = `${projectId}/${worktreeId}`;
        let archiveSnapshot: ArchiveUiSnapshot | null = null;

        try {
          await cancelWorktreeSetup(projectId, worktreeId);
          if (isPendingGitSetup) {
            archiveSnapshot = await beginArchiveUiRemoval(
              projectId,
              worktreeId,
              get,
              set,
            );
            options?.onUiRemoved?.();
            await performArchive(
              projectId,
              worktreeId,
              item,
              archiveSnapshot,
              get,
              set,
              options,
            );
          } else {
            const teardownItem = await withFreshWorktreeEffective(
              item,
              worktreeId,
            );
            const hasTeardown =
              teardownItem.type === 'single-repo'
                ? Boolean(
                    getScriptCommand(
                      getSingleRepoDisplayScripts(
                        teardownItem,
                        worktreeId,
                        get().appliedProjectWorktreeScripts,
                      ),
                      'teardown',
                    ),
                  )
                : hasWorkspaceLifecycleScripts(
                    teardownItem,
                    worktreeId,
                    'teardown',
                  );

            await stopRunningScripts(projectId, worktreeId);
            await stopRunningHooks(projectId, worktreeId);

            if (hasTeardown) {
              const next = new Set(get().tearingDownWorktrees);
              next.add(teardownKey);
              set({ tearingDownWorktrees: next });
              try {
                await runTeardown(
                  teardownItem,
                  projectId,
                  worktreeId,
                  get().appliedProjectWorktreeScripts,
                );
              } finally {
                const done = new Set(get().tearingDownWorktrees);
                done.delete(teardownKey);
                set({ tearingDownWorktrees: done });
              }
            }

            archiveSnapshot = await beginArchiveUiRemoval(
              projectId,
              worktreeId,
              get,
              set,
            );
            options?.onUiRemoved?.();
            await performArchive(
              projectId,
              worktreeId,
              item,
              archiveSnapshot,
              get,
              set,
              options,
            );
          }
        } catch (error) {
          if (archiveSnapshot) {
            rollbackArchiveUiRemoval(archiveSnapshot, get, set);
            if (options?.expectedBranchName)
              void get().loadProjects({ silent: true });
          }
          archivedContainersStore.clearPendingContainer(projectId, worktreeId);
          offerLifecycleJournalQuarantine(error);
          throw error;
        } finally {
          const archivingWorktrees = new Set(get().archivingWorktrees);
          archivingWorktrees.delete(archiveKey);
          set({
            archivingWorktrees,
            appliedProjectWorktreeScripts:
              omitAppliedProjectWorktreeScriptsForKey(
                get().appliedProjectWorktreeScripts,
                createAppliedProjectWorktreeScriptsKey(projectId, worktreeId),
              ),
            appliedProjectWorktreeHooks: omitAppliedProjectWorktreeHooksForKey(
              get().appliedProjectWorktreeHooks,
              createAppliedProjectWorktreeHooksKey(projectId, worktreeId),
            ),
          });
          if (
            get().projects.some(
              (project) =>
                project.id === projectId &&
                project.type !== 'cowork' &&
                project.worktrees.some((row) => row.uuid === worktreeId),
            )
          )
            refreshRestoredWorktreeActivity(projectId, worktreeId);
        }
      })();

      const trackedArchive = archiveOperation.finally(() => {
        if (inFlightArchives.get(archiveKey) === trackedArchive) {
          inFlightArchives.delete(archiveKey);
        }
      });
      inFlightArchives.set(archiveKey, trackedArchive);
      await trackedArchive;
    },

    reconcileArchivedWorktree: async (projectId, worktreeId, options) => {
      cleanupArchivedWorktreeRendererState(projectId, worktreeId, get);
      const removeDeletedWorktree = (): void => {
        set((state) => ({
          projects: state.projects.map((project) =>
            project.id === projectId && project.type !== 'cowork'
              ? {
                  ...project,
                  worktrees: project.worktrees.filter(
                    (worktree) => worktree.uuid !== worktreeId,
                  ),
                }
              : project,
          ),
        }));
        const emptied = get().projects.find(
          (project) => project.id === options?.removedTemporaryWorkspaceId,
        );
        if (emptied && isRetiredTemporaryWorkspace(emptied))
          removeTemporaryWorkspaceFromUi(emptied.id, get, set);
      };
      removeDeletedWorktree();
      await get().loadProjects({ silent: true });
      removeDeletedWorktree();
    },

    forceArchiveWorktree: async (projectId, worktreeId, options) => {
      const archiveKey = createDiffStatsKey(projectId, worktreeId);
      const existingArchive = inFlightArchives.get(archiveKey);
      if (existingArchive) return existingArchive;

      const item = get().projects.find((p) => p.id === projectId);
      if (!item || item.type === 'cowork') return;

      const archiveOperation = (async (): Promise<void> => {
        await markArchivingAndAdmitSource(
          archiveKey,
          projectId,
          worktreeId,
          item.type,
          get,
          set,
        );

        const targetWorktree = item.worktrees.find(
          (wt) => wt.uuid === worktreeId,
        );
        const isPendingGitSetup = targetWorktree?.setupPhase === 'git-pending';

        deselectIfSelectedWorktree(projectId, worktreeId);
        let archiveSnapshot: ArchiveUiSnapshot | null = null;

        try {
          await cancelWorktreeSetup(projectId, worktreeId);
          if (!isPendingGitSetup) {
            await stopRunningScripts(projectId, worktreeId);
            await stopRunningHooks(projectId, worktreeId);
          }
          archiveSnapshot = await beginArchiveUiRemoval(
            projectId,
            worktreeId,
            get,
            set,
          );
          await performArchive(
            projectId,
            worktreeId,
            item,
            archiveSnapshot,
            get,
            set,
            options,
          );
        } catch (error) {
          if (archiveSnapshot) {
            rollbackArchiveUiRemoval(archiveSnapshot, get, set);
            if (options?.expectedBranchName)
              void get().loadProjects({ silent: true });
          }
          offerLifecycleJournalQuarantine(error);
          throw error;
        } finally {
          const archivingWorktrees = new Set(get().archivingWorktrees);
          archivingWorktrees.delete(archiveKey);
          set({
            archivingWorktrees,
            appliedProjectWorktreeScripts:
              omitAppliedProjectWorktreeScriptsForKey(
                get().appliedProjectWorktreeScripts,
                createAppliedProjectWorktreeScriptsKey(projectId, worktreeId),
              ),
            appliedProjectWorktreeHooks: omitAppliedProjectWorktreeHooksForKey(
              get().appliedProjectWorktreeHooks,
              createAppliedProjectWorktreeHooksKey(projectId, worktreeId),
            ),
          });
          if (
            get().projects.some(
              (project) =>
                project.id === projectId &&
                project.type !== 'cowork' &&
                project.worktrees.some((row) => row.uuid === worktreeId),
            )
          )
            refreshRestoredWorktreeActivity(projectId, worktreeId);
        }
      })();

      const trackedArchive = archiveOperation.finally(() => {
        if (inFlightArchives.get(archiveKey) === trackedArchive) {
          inFlightArchives.delete(archiveKey);
        }
      });
      inFlightArchives.set(archiveKey, trackedArchive);
      await trackedArchive;
    },

    toggleCollapsed: async (projectId) => {
      const updatedProjects = get().projects.map((item) => {
        if (item.id !== projectId) return item;

        return {
          ...item,
          collapsed: !item.collapsed,
        };
      });

      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
    },

    reorderProjects: async (activeProjectId, overProjectId) => {
      const current = [...get().projects].sort((a, b) => a.order - b.order);
      const oldIndex = current.findIndex((item) => item.id === activeProjectId);
      const newIndex = current.findIndex((item) => item.id === overProjectId);

      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) {
        return;
      }

      const reordered = normalizeItemOrder(
        arrayMove(current, oldIndex, newIndex),
      );
      set({ projects: reordered });
      await get().saveProjects(reordered, { replaceWorkspaceOrder: true });
    },

    reorderWorktrees: async (projectId, activeWorktreeId, overWorktreeId) => {
      const previousProjects = get().projects;
      let changed = false;
      const updatedProjects = previousProjects.map((item) => {
        if (item.id !== projectId || item.type === 'cowork') return item;
        const worktrees = reorderVisibleWorktrees(
          item.worktrees,
          activeWorktreeId,
          overWorktreeId,
        );
        if (worktrees === item.worktrees) return item;
        changed = true;
        return {
          ...item,
          worktrees,
        };
      });
      if (!changed) return;
      const loadsBefore = projectsLoadGeneration;
      const loadingBefore = activeProjectsLoadPromise !== null;
      set({ projects: updatedProjects });
      try {
        await window.api.reorderWorktrees({
          workspaceId: projectId,
          activeWorktreeId,
          overWorktreeId,
        });
      } catch (error) {
        if (get().projects === updatedProjects) {
          set({ projects: previousProjects });
        }
        useGitHubStore.getState().addToast(
          `${worktreeSubject(previousProjects, projectId, activeWorktreeId)} is back in its old place.`,
          'error',
          undefined,
          sidebarFailureMeta({
            title: "Couldn't move the worktree",
            caught: error,
            retry: () =>
              get().reorderWorktrees(
                projectId,
                activeWorktreeId,
                overWorktreeId,
              ),
            projectId,
            worktreeId: activeWorktreeId,
          }),
        );
        await get().loadProjects({ silent: true });
        return;
      }
      if (
        loadingBefore ||
        activeProjectsLoadPromise !== null ||
        projectsLoadGeneration !== loadsBefore
      )
        await get().loadProjects({ silent: true });
    },

    reorderActivitySections: async (projectId, newOrder) => {
      const updatedProjects = get().projects.map((item) => {
        if (item.id !== projectId) return item;
        return { ...item, activitySectionOrder: newOrder };
      });
      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
    },

    getBaseBranch: (projectId, worktreeId) => {
      return get().baseBranches[createDiffStatsKey(projectId, worktreeId)];
    },

    refreshDiffStats: () => {
      if (diffStatsRefreshPromise) {
        diffStatsRefreshQueued = true;
        return diffStatsRefreshPromise;
      }

      const run = async (): Promise<void> => {
        do {
          diffStatsRefreshQueued = false;
          await runRefreshDiffStatsOnce();
        } while (diffStatsRefreshQueued);
      };

      diffStatsRefreshPromise = run().finally(() => {
        diffStatsRefreshPromise = null;
        diffStatsRefreshQueued = false;
      });

      return diffStatsRefreshPromise;
    },

    refreshDiffStatsScheduled: () => {
      if (diffStatsRefreshPromise) {
        return diffStatsRefreshPromise;
      }

      const run = async (): Promise<void> => {
        await runScheduledDiffStatsTickOnce();
        while (diffStatsRefreshQueued) {
          diffStatsRefreshQueued = false;
          await runRefreshDiffStatsOnce();
        }
      };

      diffStatsRefreshPromise = run().finally(() => {
        diffStatsRefreshPromise = null;
        diffStatsRefreshQueued = false;
      });

      return diffStatsRefreshPromise;
    },

    refreshWorktreeDiffStats: (projectId, worktreeId) =>
      refreshDiffStatsForWorktrees([{ projectId, worktreeId }], {
        skipFetch: true,
      }).then(() => undefined),

    refreshWorktreeDiffStatsVerified: (projectId, worktreeId) =>
      refreshDiffStatsForWorktrees([{ projectId, worktreeId }], {
        skipFetch: true,
      }),

    refreshWorktreeDiffStatsFromRemote: (projectId, worktreeId) =>
      refreshDiffStatsForWorktrees([{ projectId, worktreeId }]).then(
        () => undefined,
      ),

    refreshWorktreesDiffStatsFromRemote: (worktrees) =>
      refreshDiffStatsForWorktrees(worktrees).then(() => undefined),

    fastRefreshWorktreeDiffStats: (projectId, worktreeId, options): void => {
      fastDiffStatsQueue.enqueue(projectId, worktreeId, options);
    },

    retryWorktreeHealthCheck: async (
      projectId,
      worktreeId,
    ): Promise<WorktreeHealthCheckResponse> => {
      const response = await window.api.retryWorktreeHealthCheck({
        projectId,
        worktreeId,
      });

      const currentProjects = get().projects;
      const updatedProjects = currentProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        return {
          ...project,
          worktrees: project.worktrees.map((wt) =>
            wt.uuid === worktreeId ? response.worktree : wt,
          ),
        };
      });
      set({ projects: updatedProjects });

      void get().refreshWorktreeDiffStatsFromRemote(projectId, worktreeId);

      return response;
    },

    updateBranchName: (projectId, worktreeId, newBranchName, repoId): void => {
      const key = createDiffStatsKey(projectId, worktreeId);
      const updatesSidebarBranch = !repoId || repoId === WORKSPACE_ROOT_REPO_ID;

      if (repoId) {
        const currentRepoBranches = get().repoBranches[key];
        if (currentRepoBranches) {
          set({
            repoBranches: {
              ...get().repoBranches,
              [key]: currentRepoBranches.map((rb) =>
                rb.repoId === repoId ? { ...rb, branch: newBranchName } : rb,
              ),
            },
          });
        }
      }

      set({
        projects: clearWorktreePrStateForBranchChange(
          get().projects,
          projectId,
          worktreeId,
          updatesSidebarBranch ? newBranchName : undefined,
        ),
      });
      useGitHubStore.getState().clearWorktreePrStatus(projectId, worktreeId);
      void useGitHubStore.getState().requestFastRefresh(projectId, worktreeId);
    },

    setTrackedBaseBranch: async (
      projectId,
      worktreeId,
      baseBranch,
      repoId,
      presence,
    ): Promise<void> => {
      const key = createDiffStatsKey(projectId, worktreeId);
      await window.api.setTrackedBaseBranch({
        workspaceId: projectId,
        worktreeId,
        repoId,
        baseBranch,
      });
      const nextBaseBranchExistsLocally =
        presence !== undefined
          ? {
              ...get().baseBranchExistsLocally,
              [key]: presence.existsLocally,
            }
          : get().baseBranchExistsLocally;
      const nextBaseBranchExistsInRemote =
        presence !== undefined
          ? {
              ...get().baseBranchExistsInRemote,
              [key]: presence.existsInRemote,
            }
          : get().baseBranchExistsInRemote;

      const nextBaseBranches = !repoId
        ? { ...get().baseBranches, [key]: baseBranch }
        : get().baseBranches;

      let nextRepoBranches = get().repoBranches;
      if (repoId) {
        const current = nextRepoBranches[key];
        if (current) {
          nextRepoBranches = {
            ...nextRepoBranches,
            [key]: current.map((rb) =>
              rb.repoId === repoId
                ? {
                    ...rb,
                    baseBranch: baseBranch ?? undefined,
                    ...(presence
                      ? {
                          baseBranchExistsLocally: presence.existsLocally,
                          baseBranchExistsInRemote: presence.existsInRemote,
                        }
                      : {}),
                  }
                : rb,
            ),
          };
        }
      }

      set({
        projects: get().projects.map((project) => {
          if (project.id !== projectId || project.type === 'cowork') {
            return project;
          }
          return {
            ...project,
            worktrees: project.worktrees.map((wt) => {
              if (wt.uuid !== worktreeId) return wt;
              const retargetedWorktree = { ...wt };
              delete retargetedWorktree.branchGroupingParentWorktreeId;
              if (repoId) {
                const existing =
                  retargetedWorktree.trackedRepoBaseBranches ?? {};
                if (baseBranch !== null) {
                  return {
                    ...retargetedWorktree,
                    trackedRepoBaseBranches: {
                      ...existing,
                      [repoId]: baseBranch,
                    },
                  };
                } else {
                  const rest = Object.fromEntries(
                    Object.entries(existing).filter(([k]) => k !== repoId),
                  );
                  return {
                    ...retargetedWorktree,
                    trackedRepoBaseBranches:
                      Object.keys(rest).length > 0 ? rest : undefined,
                  };
                }
              } else {
                return {
                  ...retargetedWorktree,
                  trackedBaseBranch: baseBranch,
                };
              }
            }),
          };
        }),
        baseBranches: nextBaseBranches,
        baseBranchExistsLocally: nextBaseBranchExistsLocally,
        baseBranchExistsInRemote: nextBaseBranchExistsInRemote,
        repoBranches: nextRepoBranches,
      });
      await get().refreshWorktreeDiffStatsFromRemote(projectId, worktreeId);
    },

    setWorktreeLastKnownPrStatus: (projectId, worktreeId, status): void => {
      set((state) => {
        const projects = updateWorktreeLastKnownPrStatus(
          state.projects,
          projectId,
          worktreeId,
          status,
        );
        return projects === state.projects ? state : { projects };
      });
    },

    applyDependentBaseBranchUpdates: (updates): void => {
      const state = get();
      const nextDiffStatsState =
        applyDependentBaseBranchUpdatesToDiffStatsState(state, updates);
      set({
        projects: applyDependentBaseBranchUpdatesToItems(
          state.projects,
          updates,
        ),
        ...nextDiffStatsState,
      });
    },

    markWorktreePipelineExecutionsSeen: async (
      projectId,
      worktreeId,
      executionIds,
    ): Promise<void> => {
      const updatedProjects = updateWorktreeSeenPipelineExecutionIds(
        get().projects,
        projectId,
        worktreeId,
        executionIds,
        'add',
      );
      if (updatedProjects === get().projects) {
        return;
      }
      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
    },

    pruneStaleSeenPipelineExecutionIds: async (
      activeExecutionIdsByWorktree,
    ): Promise<void> => {
      const updatedProjects = pruneStaleSeenPipelineExecutionIds(
        get().projects,
        activeExecutionIdsByWorktree,
      );
      if (updatedProjects === get().projects) {
        return;
      }
      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
    },

    clearWorktreeSeenPipelineExecutions: async (
      projectId,
      worktreeId,
      executionIds,
    ): Promise<void> => {
      const updatedProjects = updateWorktreeSeenPipelineExecutionIds(
        get().projects,
        projectId,
        worktreeId,
        executionIds,
        'remove',
      );
      if (updatedProjects === get().projects) {
        return;
      }
      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
    },

    setWorktreePausedHookKeys: async (
      projectId,
      worktreeId,
      pausedHookKeys,
    ): Promise<void> => {
      const uniqueKeys = normalizePausedHookKeys(pausedHookKeys);
      const previousProjects = get().projects;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        return {
          ...project,
          worktrees: project.worktrees.map((worktree) => {
            if (worktree.uuid !== worktreeId) {
              return worktree;
            }
            const current = normalizePausedHookKeys(
              worktree.pausedHookKeys ?? [],
            );
            if (areStringArraysEqual(current, uniqueKeys)) {
              return worktree;
            }
            changed = true;
            if (uniqueKeys.length === 0) {
              const next = { ...worktree };
              delete next.pausedHookKeys;
              return next;
            }
            return { ...worktree, pausedHookKeys: uniqueKeys };
          }),
        };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await window.api.setWorktreePausedHooks({
          projectId,
          worktreeId,
          pausedHookKeys: uniqueKeys,
        });
      } catch (error) {
        if (get().projects === nextProjects) {
          set({ projects: previousProjects });
        }
        raiseActivityFailure(
          { projectId, worktreeId },
          {
            source: 'activity-hooks-pause',
            message: "Couldn't change which hooks are paused.",
            ...failureDetails(error),
          },
        );
      }
    },

    setWorktreeHidden: async (projectId, worktreeId, hidden): Promise<void> => {
      const previousProjects = get().projects;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        return {
          ...project,
          worktrees: project.worktrees.map((worktree) => {
            if (worktree.uuid !== worktreeId) {
              return worktree;
            }
            const current = worktree.hidden === true;
            if (current === hidden) {
              return worktree;
            }
            changed = true;
            if (hidden) {
              return { ...worktree, hidden: true };
            }
            const next = { ...worktree };
            delete next.hidden;
            return next;
          }),
        };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await window.api.setWorktreeHidden({
          projectId,
          worktreeId,
          hidden,
        });
      } catch (error) {
        set((state) => ({
          projects: state.projects.map((project) => {
            if (project.id !== projectId || project.type === 'cowork') {
              return project;
            }
            let rolledBack = false;
            const worktrees = project.worktrees.map((worktree) => {
              if (
                worktree.uuid !== worktreeId ||
                (worktree.hidden === true) !== hidden
              ) {
                return worktree;
              }
              rolledBack = true;
              if (!hidden) {
                return { ...worktree, hidden: true };
              }
              const next = { ...worktree };
              delete next.hidden;
              return next;
            });
            return rolledBack ? { ...project, worktrees } : project;
          }),
        }));
        useGitHubStore.getState().addToast(
          `${worktreeSubject(previousProjects, projectId, worktreeId)} is still ${hidden ? 'showing' : 'hidden'}.`,
          'error',
          undefined,
          sidebarFailureMeta({
            title: hidden
              ? "Couldn't hide the worktree"
              : "Couldn't show the worktree",
            caught: error,
            retry: () => get().setWorktreeHidden(projectId, worktreeId, hidden),
            projectId,
            worktreeId,
          }),
        );
      }
    },

    setWorktreeLabel: async (projectId, worktreeId, label): Promise<void> => {
      const trimmed = label?.trim() ?? '';
      const nextLabel = trimmed.length > 0 ? trimmed : undefined;
      const previousProjects = get().projects;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        return {
          ...project,
          worktrees: project.worktrees.map((worktree) => {
            if (worktree.uuid !== worktreeId) {
              return worktree;
            }
            if ((worktree.label ?? undefined) === nextLabel) {
              return worktree;
            }
            changed = true;
            if (nextLabel === undefined) {
              const next = { ...worktree };
              delete next.label;
              return next;
            }
            return { ...worktree, label: nextLabel };
          }),
        };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await window.api.setWorktreeLabel({
          projectId,
          worktreeId,
          ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        });
      } catch (error) {
        if (get().projects === nextProjects) {
          set({ projects: previousProjects });
        }
        useGitHubStore.getState().addToast(
          `${worktreeSubject(previousProjects, projectId, worktreeId)} keeps its old name.`,
          'error',
          undefined,
          sidebarFailureMeta({
            title: "Couldn't rename the worktree",
            caught: error,
            retry: () => get().setWorktreeLabel(projectId, worktreeId, label),
            projectId,
            worktreeId,
          }),
        );
      }
    },

    setWorktreePinned: async (projectId, worktreeId, pinned): Promise<void> => {
      const previousProjects = get().projects;
      let previousPinned = false;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        return {
          ...project,
          worktrees: project.worktrees.map((worktree) => {
            if (worktree.uuid !== worktreeId) {
              return worktree;
            }
            if ((worktree.pinned === true) === pinned) {
              return worktree;
            }
            previousPinned = worktree.pinned === true;
            changed = true;
            if (!pinned) {
              const next = { ...worktree };
              delete next.pinned;
              return next;
            }
            return { ...worktree, pinned: true };
          }),
        };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await window.api.setWorktreePinned({ projectId, worktreeId, pinned });
      } catch (error) {
        set((state) => ({
          projects: state.projects.map((project) => {
            if (project.id !== projectId || project.type === 'cowork') {
              return project;
            }
            let rolledBack = false;
            const worktrees = project.worktrees.map((worktree) => {
              if (
                worktree.uuid !== worktreeId ||
                (worktree.pinned === true) !== pinned
              ) {
                return worktree;
              }
              rolledBack = true;
              if (previousPinned) {
                return { ...worktree, pinned: true };
              }
              const next = { ...worktree };
              delete next.pinned;
              return next;
            });
            return rolledBack ? { ...project, worktrees } : project;
          }),
        }));
        const copy = pinFailureCopy(
          'worktree',
          pinned,
          worktreeNameIn(previousProjects, projectId, worktreeId),
        );
        useGitHubStore.getState().addToast(
          copy.message,
          'error',
          undefined,
          sidebarFailureMeta({
            title: copy.title,
            caught: error,
            retry: () => get().setWorktreePinned(projectId, worktreeId, pinned),
            projectId,
            worktreeId,
          }),
        );
      }
    },

    setWorkspacePinned: async (workspaceId, pinned): Promise<void> => {
      const previousProjects = get().projects;
      let previousPinned = false;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== workspaceId) {
          return project;
        }
        if ((project.pinned === true) === pinned) {
          return project;
        }
        previousPinned = project.pinned === true;
        changed = true;
        if (!pinned) {
          const next = { ...project };
          delete next.pinned;
          return next;
        }
        return { ...project, pinned: true };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await withRevisionRefresh(
          () =>
            window.api.updateWorkspaceMetadata({
              workspaceId,
              pinned,
              ...takeHeldWorkspaceRevision(get, set, workspaceId),
            }),
          () => get().loadProjects({ silent: true }),
        );
      } catch (error) {
        set((state) => ({
          projects: state.projects.map((project) => {
            if (
              project.id !== workspaceId ||
              (project.pinned === true) !== pinned
            ) {
              return project;
            }
            if (previousPinned) {
              return { ...project, pinned: true };
            }
            const next = { ...project };
            delete next.pinned;
            return next;
          }),
        }));
        const copy = pinFailureCopy(
          'project',
          pinned,
          previousProjects.find((project) => project.id === workspaceId)?.name,
        );
        useGitHubStore.getState().addToast(
          copy.message,
          'error',
          undefined,
          sidebarFailureMeta({
            title: copy.title,
            caught: error,
            retry: () => get().setWorkspacePinned(workspaceId, pinned),
          }),
        );
      }
    },

    setWorkspaceItemSortMode: async (workspaceId, mode): Promise<void> => {
      const previousProjects = get().projects;
      let previousMode: SidebarSortMode | undefined;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== workspaceId) {
          return project;
        }
        if (resolveSidebarSortMode(project.itemSortMode) === mode) {
          return project;
        }
        previousMode = project.itemSortMode;
        changed = true;
        return { ...project, itemSortMode: mode };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        await withRevisionRefresh(
          () =>
            window.api.updateWorkspaceMetadata({
              workspaceId,
              itemSortMode: mode,
              ...takeHeldWorkspaceRevision(get, set, workspaceId),
            }),
          () => get().loadProjects({ silent: true }),
        );
      } catch (error) {
        set((state) => ({
          projects: state.projects.map((project) => {
            if (
              project.id !== workspaceId ||
              resolveSidebarSortMode(project.itemSortMode) !== mode
            ) {
              return project;
            }
            if (previousMode !== undefined) {
              return { ...project, itemSortMode: previousMode };
            }
            const next = { ...project };
            delete next.itemSortMode;
            return next;
          }),
        }));
        useGitHubStore.getState().addToast(
          "Your change wasn't saved.",
          'error',
          undefined,
          sidebarFailureMeta({
            title: "Couldn't change the order",
            caught: error,
            retry: () => get().setWorkspaceItemSortMode(workspaceId, mode),
          }),
        );
      }
    },

    setWorkspaceIssueTracker: async (
      workspaceId,
      issueTracker,
    ): Promise<void> => {
      const previous =
        get().projects.find((project) => project.id === workspaceId)
          ?.issueTracker ?? null;
      if (isSameIssueTracker(previous, issueTracker)) return;
      const show = (
        shown: IssueTrackerConnection | null,
        replacing: IssueTrackerConnection | null,
      ): void =>
        set((state) => ({
          projects: state.projects.map((project) =>
            project.id === workspaceId &&
            isSameIssueTracker(project.issueTracker ?? null, replacing)
              ? { ...project, issueTracker: shown ?? undefined }
              : project,
          ),
        }));
      show(issueTracker, previous);
      try {
        await withRevisionRefresh(
          () =>
            window.api.updateWorkspaceMetadata({
              workspaceId,
              issueTracker,
              ...takeHeldWorkspaceRevision(get, set, workspaceId),
            }),
          () => get().loadProjects({ silent: true }),
        );
      } catch (error) {
        show(previous, issueTracker);
        throw error;
      }
    },

    setWorktreeBranchGroupingOverride: async (
      projectId,
      worktreeId,
      override,
    ): Promise<void> => {
      const previousProjects = get().projects;
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        if (project.id !== projectId || project.type === 'cowork') {
          return project;
        }
        const flattenedWorktrees = flattenCurrentWorktreeGrouping(
          project,
          get(),
        );
        return {
          ...project,
          worktrees: flattenedWorktrees.map((worktree) => {
            if (worktree.uuid !== worktreeId) {
              return worktree;
            }
            const current = worktree.branchGroupingOverride;
            const next = override ?? undefined;
            if (current === next) {
              return worktree;
            }
            changed = true;
            if (next === undefined) {
              const updated = { ...worktree };
              delete updated.branchGroupingOverride;
              return updated;
            }
            return { ...worktree, branchGroupingOverride: next };
          }),
        };
      });
      if (!changed) {
        return;
      }
      set({ projects: nextProjects });
      try {
        const updatedProject = nextProjects.find(
          (project) => project.id === projectId,
        );
        await window.api.setWorktreeBranchGrouping({
          projectId,
          worktreeId,
          override,
          worktreeOrder:
            updatedProject?.type === 'single-repo' ||
            updatedProject?.type === 'multi-repo'
              ? updatedProject.worktrees.map((worktree) => worktree.uuid)
              : undefined,
        });
        await get().loadProjects({ silent: true });
      } catch (error) {
        if (get().projects === nextProjects) {
          set({ projects: previousProjects });
        }
        useGitHubStore.getState().addToast(
          `${worktreeSubject(previousProjects, projectId, worktreeId)} is still in its old place.`,
          'error',
          undefined,
          sidebarFailureMeta({
            title: "Couldn't move the worktree",
            caught: error,
            retry: () =>
              get().setWorktreeBranchGroupingOverride(
                projectId,
                worktreeId,
                override,
              ),
            projectId,
            worktreeId,
          }),
        );
      }
    },

    setWorktreeStatus: (projectId, worktreeId, status): void => {
      const changes = get().projects.some(
        (project) =>
          project.id === projectId &&
          project.type !== 'cowork' &&
          project.worktrees.some(
            (wt) => wt.uuid === worktreeId && wt.status !== status,
          ),
      );
      if (!changes) return;
      set((state) => ({
        projects: state.projects.map((project) => {
          if (project.id !== projectId || project.type === 'cowork') {
            return project;
          }
          return {
            ...project,
            worktrees: project.worktrees.map((wt) => {
              if (wt.uuid !== worktreeId) {
                return wt;
              }

              if (status) {
                return { ...wt, status };
              }

              const nextWorktree = { ...wt };
              delete nextWorktree.status;
              return nextWorktree;
            }),
          };
        }),
      }));
    },

    setAppliedProjectWorktreeScripts: (
      projectId,
      worktreeId,
      loadedSourceScripts,
      sourceScripts,
    ): void => {
      const project = get().projects.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.id === projectId,
      );
      if (!project) {
        return;
      }

      const effectiveScripts = applySingleRepoWorktreeSourceScripts(
        project.effectiveScripts,
        project.scripts,
        loadedSourceScripts,
        sourceScripts,
      );

      const worktreeKey = createAppliedProjectWorktreeScriptsKey(
        projectId,
        worktreeId,
      );
      set({
        appliedProjectWorktreeScripts: {
          ...get().appliedProjectWorktreeScripts,
          [worktreeKey]: effectiveScripts ?? {},
        },
      });
    },

    setAppliedProjectWorktreeHooks: (
      projectId,
      worktreeId,
      loadedSourceHooks,
      sourceHooks,
    ): void => {
      const project = get().projects.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.id === projectId,
      );
      if (!project) {
        return;
      }

      const effectiveHooks = applySingleRepoWorktreeSourceHooks(
        project.effectiveHooks,
        project.hooks,
        loadedSourceHooks,
        sourceHooks,
      );

      const hookWorktreeKey = createAppliedProjectWorktreeHooksKey(
        projectId,
        worktreeId,
      );
      set({
        appliedProjectWorktreeHooks: {
          ...get().appliedProjectWorktreeHooks,
          [hookWorktreeKey]: effectiveHooks ?? {},
        },
      });
    },

    subscribeToDiscoveryEvents: () => {
      return window.api.onWorktreeDiscoveryEvent(
        (event: WorktreeDiscoveryEvent) => {
          if (event.chatId) {
            useChatStore.getState().handleTabDiscoveryEvent(event);
            return;
          }

          const key = createDiffStatsKey(event.projectId, event.worktreeId);

          if (event.discovery === null) {
            const next = new Set(get().discoveryLoading);
            next.add(key);
            set({ discoveryLoading: next });
            return;
          }

          const { discovery } = event;
          const nextLoading = new Set(get().discoveryLoading);
          nextLoading.delete(key);

          const updatedProjects = get().projects.map((project) => {
            if (project.id !== event.projectId || project.type === 'cowork') {
              return project;
            }
            return {
              ...project,
              worktrees: project.worktrees.map((wt) =>
                wt.uuid === event.worktreeId ? { ...wt, discovery } : wt,
              ),
            };
          });

          set({ projects: updatedProjects, discoveryLoading: nextLoading });
        },
      );
    },

    subscribeToWorkspaceReferenceRepoEvents: () => {
      return window.api.onWorkspaceReferenceRepoStatus(
        (event: WorkspaceReferenceRepoStatusEvent) => {
          const next = { ...get().workspaceReferenceRepoStatus };
          if (event.status) {
            next[event.workspaceId] = event.status;
          } else {
            delete next[event.workspaceId];
          }
          set({ workspaceReferenceRepoStatus: next });

          if (event.didUpdateReferenceRepo) {
            void get().loadProjects();
          }
        },
      );
    },

    retriggerDiscovery: async (projectId, worktreeId, pluginSelections) => {
      await window.api.discoverWorktreeEnv({
        projectId,
        worktreeId,
        pluginSelections,
      });
    },

    createWorkspace: async (name, privateMemory) => {
      const result = await window.api.createWorkspace({
        name,
        ...(privateMemory ? { privateMemory: true } : {}),
      });
      await get().loadProjects();

      return result.id;
    },

    importWorkspaceFromRepo: async (repoPath) => {
      const response = await window.api.importWorkspaceFromRepo({ repoPath });
      await get().loadProjects();

      return response.workspace.id;
    },

    addRepoToWorkspace: async (workspaceId, repoPath, addToSourceControl) => {
      const response = await window.api.addRepoToWorkspace({
        workspaceId,
        repoPath,
        addToSourceControl,
      });

      const projectsWithWorkspaceRepo = get().projects.map((item) => {
        if (item.id !== workspaceId || item.type !== 'multi-repo') {
          return item;
        }

        return {
          ...item,
          repos: [...item.repos, response.repo],
          sourceRepoPath: response.sourceRepoPath ?? item.sourceRepoPath,
        };
      });

      const updatedProjects = normalizeItemOrder(projectsWithWorkspaceRepo);

      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
      await get().refreshWorkspaceDrift(updatedProjects);
    },

    removeRepoFromWorkspace: async (workspaceId, repoId) => {
      await window.api.removeRepoFromWorkspace({ workspaceId, repoId });

      const updatedProjects = get().projects.map((item) => {
        if (item.id !== workspaceId || item.type !== 'multi-repo') return item;

        return {
          ...item,
          repos: item.repos.filter((r) => r.id !== repoId),
        };
      });

      set({ projects: updatedProjects });
      await get().saveProjects(updatedProjects);
      await get().refreshWorkspaceDrift(updatedProjects);
    },

    addRepoToWorktree: async (workspaceId, worktreeId, repoId) => {
      await window.api.addRepoToWorktree({ workspaceId, worktreeId, repoId });
      await get().retryWorktreeHealthCheck(workspaceId, worktreeId);
      await get().refreshWorktreeDiffStatsFromRemote(workspaceId, worktreeId);
    },

    removeRepoFromWorktree: async (workspaceId, worktreeId, repoId) => {
      await window.api.removeRepoFromWorktree({
        workspaceId,
        worktreeId,
        repoId,
      });
      await get().retryWorktreeHealthCheck(workspaceId, worktreeId);
      await get().refreshWorktreeDiffStatsFromRemote(workspaceId, worktreeId);
    },

    splitTemporaryWorkspaceWorktree: async (
      projectId,
      worktreeId,
      selections,
      rootAction,
      destructiveApprovalToken,
      previewRevision,
    ) => {
      const item = get().projects.find((p) => p.id === projectId);
      if (!item || item.type !== 'multi-repo' || item.temporary !== true) {
        throw new Error(
          'Split project is only available for temporary multi-repo projects',
        );
      }
      const sourceWorktree = item.worktrees.find(
        (wt) => wt.uuid === worktreeId,
      );

      deselectIfSelectedWorktree(projectId, worktreeId);
      await stopRunningScripts(projectId, worktreeId);
      await stopRunningHooks(projectId, worktreeId);
      await useChatStore.getState().flushWorktreeTabs(projectId, worktreeId);

      const snapshot = await beginArchiveUiRemoval(
        projectId,
        worktreeId,
        get,
        set,
      );
      const completionKey = `${projectId}/${worktreeId}`;
      const pendingCompletion: PendingSplitCompletion = {
        createdAt: snapshot.createdAt,
        awaitingFastResponse: true,
      };
      pendingSplitCompletions.set(completionKey, pendingCompletion);
      try {
        const response = await window.api.splitTemporaryWorkspace({
          workspaceId: projectId,
          worktreeId,
          selections,
          ...(rootAction ? { rootAction } : {}),
          ...(destructiveApprovalToken ? { destructiveApprovalToken } : {}),
          ...(previewRevision ? { previewRevision } : {}),
        });

        pendingCompletion.awaitingFastResponse = false;
        const bufferedEvent = pendingCompletion.bufferedEvent;
        if (bufferedEvent && !bufferedEvent.success) {
          handleSplitTemporaryWorkspaceComplete(bufferedEvent, get, set);
          throw new Error(bufferedEvent.error ?? 'Failed to split project.');
        }

        finalizeArchiveUiRemoval(snapshot, get);
        if (injectReservedSplitWorktrees(response, sourceWorktree, get, set)) {
          void get().loadProjects({ silent: true });
        } else {
          await get().loadProjects({ silent: true });
        }
        set({ worktreeError: null });
        if (bufferedEvent) {
          handleSplitTemporaryWorkspaceComplete(bufferedEvent, get, set);
        }
        return response;
      } catch (error) {
        pendingSplitCompletions.delete(completionKey);
        rollbackArchiveUiRemoval(snapshot, get, set);
        throw error;
      } finally {
        set({
          appliedProjectWorktreeScripts:
            omitAppliedProjectWorktreeScriptsForKey(
              get().appliedProjectWorktreeScripts,
              createAppliedProjectWorktreeScriptsKey(projectId, worktreeId),
            ),
          appliedProjectWorktreeHooks: omitAppliedProjectWorktreeHooksForKey(
            get().appliedProjectWorktreeHooks,
            createAppliedProjectWorktreeHooksKey(projectId, worktreeId),
          ),
        });
      }
    },
  };
});

useProjectsStore.subscribe((state, previousState) => {
  if (state.projects === previousState.projects) {
    return;
  }
  registerWorkspaceIds({
    cowork: state.projects
      .filter((project) => project.type === 'cowork')
      .map((project) => project.id),
    code: state.projects
      .filter(
        (project) =>
          project.type === 'single-repo' || project.type === 'multi-repo',
      )
      .map((project) => project.id),
  });
  for (const returned of trackWorktreeIncarnations(state.projects)) {
    resetWorktreeIncarnationRendererState(returned);
  }
  const retainedIds = new Set(state.projects.map((project) => project.id));
  for (const project of previousState.projects) {
    if (!retainedIds.has(project.id))
      useOllamaConnectionBannerStore.getState().clearProject(project.id);
  }
});

if (__CANOPY_E2E__) {
  window.__canopyProjectsTestApi = {
    holdNextLoadAfterRead: (): void => {
      if (e2eProjectsLoadBarrier !== null) {
        throw new Error('A projects load is already held for E2E automation.');
      }
      let resolveReached = (): void => undefined;
      let resolveRelease = (): void => undefined;
      let resolveCompleted = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      const completed = new Promise<void>((resolve) => {
        resolveCompleted = resolve;
      });
      e2eProjectsLoadBarrier = {
        claimed: false,
        reached,
        resolveReached,
        release,
        resolveRelease,
        completed,
        resolveCompleted,
      };
    },
    loadProjects: async (options): Promise<void> => {
      await useProjectsStore.getState().loadProjects({
        silent: true,
        requireSuccess: options?.requireSuccess === true,
      });
    },
    waitForHeldLoad: async (): Promise<void> => {
      const barrier = e2eProjectsLoadBarrier;
      if (!barrier) {
        throw new Error('No projects load is held for E2E automation.');
      }
      await barrier.reached;
    },
    releaseHeldLoad: async (): Promise<void> => {
      const barrier = e2eProjectsLoadBarrier;
      if (!barrier?.claimed) {
        throw new Error('No projects load has reached the E2E hold point.');
      }
      barrier.resolveRelease();
      await barrier.completed;
    },
  };
}
