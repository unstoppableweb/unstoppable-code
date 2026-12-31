import { setDesktopWorkEntryPinned } from '@/lib/openCoworkWorkEntryFromSidebar';
import {
  GROUP_CHANGE_FAILURE_MESSAGE,
  GROUP_CHANGE_FAILURE_TITLE,
  sidebarFailureMeta,
} from '@/lib/sidebar-failure-toast';
import { checkArchiveSchedules } from '@/lib/archive-schedule-warning';
import { useDesktopBotsSidebarContext } from '@/components/bots/desktopBotsSidebarContext';
import { useDesktopAutoDeleteAttention } from '@/components/worktree/useDesktopAutoDeleteAttention';
import { DesktopBotsProjectUnpinMenuItems } from '@/components/bots/DesktopBotsProjectUnpinMenuItems';
import { DesktopAutoDeleteAttention } from '@/components/worktree/DesktopAutoDeleteAttention';
import { inlineFailureText } from '@/lib/inline-app-error';
import { MoreRow } from '@canopy/ui-shared/components';
import { noteChatIntent, endChatIntent } from '@/stores/chat/chat-prefetch';
import {
  useSidebarItemGroupsStore,
  overlaySidebarItemGroups,
} from '@/stores/sidebarItemGroupsStore';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useShallow } from 'zustand/shallow';
import type {
  CanopyCapabilities,
  CanopyClient,
  SessionViewModel,
  WorktreeCreateOptions,
  WorktreeCreateResult,
} from '@canopy/app-core';
import {
  CHATS_SECTION_VISIBLE_ENTRIES,
  getWorktreeDeleteLabels,
  SidebarSurface,
  snapshotWorkspaceMatchesContext,
  workspaceLayout,
  worktreeRemovalBlockedReason,
  type GetWorkEntryBatchRemovalFacts,
  type GetWorkEntryBulkState,
  type RemoveWorkEntryInBatch,
  type SidebarBatchRemovalUiState,
  type SidebarSelection,
  type SidebarSurfaceTestIds,
  type WorkEntryMultiSelectBinding,
  type WorktreeBatchRemovalFacts,
  type WorktreeBatchRemovalOptions,
  type WorktreeBatchRemovalUiState,
  type WorktreeRemovalMode,
} from '@canopy/ui-app';
import { sidebarPinnedChatsContextKey } from '@canopy/ui-app/sidebar';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { useDesktopSidebarActivityHost } from './desktopSidebarActivityMode';
import {
  openCoworkWorkEntryOnClick,
  selectCoworkWorkspaceFromSidebar,
} from '@/lib/openCoworkWorkEntryFromSidebar';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { useSplitPrGatingPreferences } from '@/hooks/useSplitPrPreferences';
import { useActivityStore } from '@/stores/activityStore';
import {
  usePipelineRunsStore,
  type WorktreePipelineEntry,
} from '@/stores/pipelineRunsStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useSidebarPageHandoffStore } from '@/stores/sidebarPageHandoffStore';
import { isCoworkChatTarget } from '@/lib/cowork';
import { summarizeCommandFailure } from '@canopy/ui-shared';
import { openArchivedOverviewSurface } from '@/lib/archivedContainerNavigation';
import { useNavigationStore } from '@/stores/navigationStore';
import { useDesktopPendingProjects } from './desktopPendingProjects';
import { useDesktopUnavailableProjects } from './desktopUnavailableProjects';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import {
  getAuthoritativeProjectsLoadEpoch,
  requestRemoteRecoveryProjectsReload,
  TeardownFailedError,
  useProjectsStore,
} from '@/stores/projectsStore';
import { finishWorktreeArchive } from '@/components/worktree/finishWorktreeArchive';
import {
  WorktreeArchiveRefusalError,
  WorktreeRemovalRefusedError,
} from '@/lib/worktreeRemovalAdmission';
import {
  worktreeDiscardBatchPointer,
  worktreeRecoveryBatchPointer,
} from '@canopy/ui-shared/lib/worktree-discard-copy';
import type { WorktreeDiscardDescription } from '@canopy/protocol/remote-control/shell/worktree-discard';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { reuseEqualValue, visibleSidebarSections } from '@canopy/app-state';
import {
  desktopSidebarSectionsStore,
  registerDesktopProjectCollapseWriter,
  setDesktopSidebarChatsWorkspace,
  useDesktopSidebarSections,
} from '@/stores/sidebarSectionsStore';
import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';
import {
  getSidebarProjectEntries,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import {
  getWorktreeRemovalBlocker,
  removalBlockedReason,
} from '@/stores/chat/close-guard';
import type {
  CoworkSidebarItem,
  DiffStats,
  SidebarItem,
  WorktreeData,
  WorktreeDiffStatsStyle,
} from '@canopy/desktop-shared/types';
import { defaultCoworkWorkspaceIdForContext } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  ActionMenuRowStyle,
  MenuItem,
  MenuItemIcon,
  Notice,
  NoticeButton,
  type WorktreeMenuItem,
  type WorktreeMenuItemKey,
} from '@canopy/ui-shared/components';
import {
  AssignmentAddIcon,
  BuildingIcon,
  DownloadIcon,
  LinkIcon,
  SettingsIcon,
  SplitIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { getSplitWorkspaceMenuState } from '@/components/worktree/split-workspace-menu';
import {
  indexActiveScriptRuns,
  isWorktreeLaunchActiveInIndex,
  resolveWorktreeLaunchEntry,
  launchWorktreeFresh,
  stopWorktreeScripts,
  worktreesWithStoppableScripts,
} from '@/components/worktree/worktree-launch';
import { WorktreeLaunchIdSlot } from '@/components/worktree/WorktreeLaunchStopControl';
import type { ScriptEntry } from '@/components/activity/script-utils';
import { useScriptsStore } from '@/stores/scriptsStore';
import { worktreeKey } from '@/stores/githubStore';
import {
  SPLIT_PR_BLOCKER_COPY,
  deriveSplitPrEligibilityInputs,
  gatherSplitPrReadinessInputs,
  splitPrReadinessStoreAccessors,
} from '@/lib/splitPrEligibilityInputs';
import {
  canShowStandaloneDeleteButton,
  isWorktreeFresh,
} from '@/components/worktree/worktree-delete-action';
import { WorktreeBranchInfoDialog } from '@/components/worktree/WorktreeBranchInfoDialog';
import {
  WorktreeRemovalConfirmDialog,
  type WorktreeArchiveConfirmationTarget,
} from '@/components/worktree/WorktreeRemovalConfirmDialog';
import {
  getDeleteAction,
  type DeleteAction,
} from '@/components/worktree/worktree-delete-action';
import { resolveArchiveRetentionDays } from '@canopy/desktop-shared/lib/archive-retention';
import { useGitHubStore } from '@/stores/githubStore';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { openImportSessionModal } from '@/stores/importSessionModalStore';
import { DesktopLiveShareDialog } from '@/live-share/DesktopLiveShareDialog';
import { DesktopLiveShareSharedWithYou } from '@/live-share/DesktopLiveShare';
import { openLiveShareDialog } from '@/live-share/live-share-dialog-store';
import { leaveCoveringPages } from '@/lib/mainContentCoverLeave';
import { useLiveShareOwnerAvailable } from '@/live-share/useLiveShareOwnerAvailable';
import {
  canMoveToOrganization,
  openMoveToOrganizationModal,
} from '@/stores/moveToOrganizationModalStore';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { DesktopMoveToOrganizationDialog } from './DesktopMoveToOrganizationDialog';
import { DesktopLinkCloudProjectDialog } from './DesktopLinkCloudProjectDialog';
import {
  canLinkCloudProject,
  openLinkCloudProjectModal,
} from '@/stores/linkCloudProjectModalStore';
import { useCanopyProjectIdentityAvailable } from '@/hooks/useCanopyCloudConnected';
import { openNewCoworkTaskFromSidebar } from '@/lib/openNewCoworkTaskFromSidebar';
import { SidebarCoworkWorkspaceRow } from './SidebarCoworkWorkspaceRow';
import {
  useHoistedPinnedChats,
  type HoistedDesktopPinnedChat,
} from './useHoistedPinnedChats';
import { CloudCoworkOfflineRow } from '@/cloud-chats/CloudCoworkOfflineRow';
import { CloudArchivedNavLink } from '@/cloud-chats/CloudArchivedTasksPage';
import {
  archiveCloudTask,
  CLOUD_TASK_ARCHIVE_FAILED,
  CLOUD_TASK_DELETE_FAILED,
  cloudTaskDeletionRetentionDays,
  deleteCloudTask,
} from '@/cloud-chats/archive-cloud-task';
import {
  CLOUD_PROJECT_DANGER_COPY,
  cloudSidebarRowCapabilities,
  type CloudSidebarRowKind,
} from '@/cloud-chats/cloud-sidebar-capabilities';
import {
  CloudProjectSettingsHost,
  type CloudProjectSettingsTarget,
} from '@/cloud-chats/CloudProjectSettingsDialog';
import { useCloudCoworkSidebar } from '@/cloud-chats/useCloudCoworkSidebar';
import { isWebCoreScope } from '@/lib/chat-authority';
import { appendCloudSidebarRows } from '@/cloud-chats/append-cloud-sidebar-rows';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  authorityOfId,
  isPairedComputerId,
} from '@canopy/protocol/authority-qualified-id';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import {
  appendPairedSidebarRows,
  pairedChatScopeForRow,
  pairedRowForChatScope,
  selectDeferredEmptyWorkspaceIds,
  type PairedChatScope,
  type PairedSidebarRows,
} from '@/paired-computers/paired-sidebar-rows';
import { useChatStore } from '@/stores/chatStore';
import {
  canOpenPairedComputerTask,
  useOneWindowEnabled,
} from '@/stores/oneWindowStore';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { pairedSidebarRowCapabilities } from '@/paired-computers/paired-sidebar-capabilities';
import {
  PairedEditFailure,
  pairedListGroupCommands,
  setPairedWorktreeFlags,
  type PairedOrganizeOptions,
} from '@/paired-computers/paired-sidebar-organize';
import { PairedActionDroppedError } from '@/stores/chat/paired-computer/fenced-paired-invoke';
import { pairedSidebarStore } from '@/paired-computers/paired-computers-sidebar-store';
import { usePairedComputersApi } from '@/stores/oneWindowStore';
import { useStore as useVanillaStore } from 'zustand';
import {
  collectVisiblePairedDeviceIds,
  PairedComputerStatusRows,
  setPairedProjectCollapsed,
  usePairedSidebarRows,
  usePairedWorktreeRowOverrides,
} from '@/paired-computers/usePairedComputersSidebar';
import { sidebarRowPrefetchTarget } from '@/cloud-chats/cloud-sidebar-intent';
import { routeSidebarReorder } from '@/cloud-chats/route-sidebar-reorder';
import { StickyWorkspaceControls } from './StickyWorkspaceControls';
import { DesktopRailPlaceholder } from './DesktopRailPlaceholder';
import {
  SidebarPinMenuItem,
  SidebarSortMenuItems,
} from './SidebarSortMenuItems';
import { canDragSidebarRow } from '@/lib/sidebar-ordering';
import { resolveTrackedBaseBranchFallback } from '@canopy/desktop-shared/lib/worktree-grouping';
import { SidebarProjectCreationMenuItems } from './SidebarProjectCreationMenuItems';
import {
  OrgProjectPlaceholderRow,
  OrgProjectPlaceholderSection,
} from '../worktree/OrgProjectPlaceholderRow';
import { useOrgDefaultChatsWorkspace } from './useOrgDefaultChatsWorkspace';
import {
  useAppAdvisorDockedPageOpen,
  useMorePageOpen,
  useSelectedCoworkEntryId,
} from './useSelectedCoworkEntryId';
import { useSidebarProjects } from './sidebar-projects';
import { useSidebarWorkspaces } from './useSidebarWorkspaces';
import {
  useRemovalDialogGitState,
  useSidebarRowGitFacts,
  useWorktreeBranchFacts,
} from './sidebar-row-git-facts';
import {
  resetDesktopRowLiveKeys,
  setDesktopRowLiveKeys,
  useDesktopWorktreeRowOverrides,
  type DesktopWorktreeRowLiveKeys,
} from './desktopWorktreeRowOverrides';
import { SidebarContextEmptyState } from './SidebarContextEmptyState';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  useWorktreeRowNamings,
  type WorktreeRowNaming,
} from './worktreeChatNames';
import { useSpaceNotificationSidebarProps } from '@/hooks/useSpaceNotificationSidebarProps';
import {
  publishRecoveryShellSnapshot,
  publishRemoteHostNotices,
  registerRecoveryShellSnapshotRefresh,
  useRecoveryShellSnapshotStore,
} from '@/stores/recoveryShellSnapshotStore';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { describeRemoteHostUnavailable } from '@/components/background-service/remoteHostNoticeCopy';

const DEFAULT_ROW_NAMING: WorktreeRowNaming = { title: undefined };

class WorktreeCreationNoticeError extends Error {
  override name = 'WorktreeCreationNoticeError';

  constructor(
    message: string,
    readonly title = "Couldn't create the worktree",
    readonly reason?: unknown,
  ) {
    super(message);
  }
}

const CLOUD_CREATE_FAILED = "Couldn't start the chat";

function rejectAsCreateFailure(title?: string) {
  return (error: unknown): Promise<never> =>
    Promise.reject(
      error instanceof WorktreeCreationNoticeError ||
        error instanceof PairedActionDroppedError
        ? error
        : new WorktreeCreationNoticeError(
            'Try again in a moment.',
            title,
            error,
          ),
    );
}

function DesktopArchivedNavLink({
  workspaceId,
  fallbackCount,
  hiddenCount,
}: {
  readonly workspaceId: string;
  readonly fallbackCount: number;
  readonly hiddenCount: number;
}): JSX.Element | null {
  const count = useArchivedContainersStore(
    (s) =>
      (s.loadedWorkspaces[workspaceId] === true
        ? (s.byWorkspace[workspaceId]?.length ?? 0)
        : fallbackCount) + (s.pendingByWorkspace[workspaceId]?.length ?? 0),
  );
  const selected = useArchivedContainersStore(
    (s) =>
      s.overview?.workspaceId === workspaceId ||
      s.viewer?.workspaceId === workspaceId,
  );
  return (
    <MoreRow
      count={count + hiddenCount}
      selected={selected}
      onOpen={() => openArchivedOverviewSurface(workspaceId)}
      testId={`sidebar-project-${workspaceId}-archived-link`}
    />
  );
}

const EMPTY_PIPELINE_POPOVER_ENTRIES: WorktreePipelineEntry[] = [];

function openActivityPanel(): void {
  useActivityStore.getState().setPanelExpanded(true);
}

export function readDesktopPipelinePopoverEntries(
  worktreeId: string,
  workspaceId: string,
): WorktreePipelineEntry[] {
  return (
    usePipelineRunsStore.getState().pipelineSummariesByWorktree[
      createDiffStatsKey(workspaceId, worktreeId)
    ] ?? EMPTY_PIPELINE_POPOVER_ENTRIES
  );
}

export function subscribeDesktopPipelinePopoverEntries(
  worktreeId: string,
  workspaceId: string,
  onChange: () => void,
): () => void {
  if (!isPairedComputerId(worktreeId)) {
    const store = usePipelineRunsStore.getState();
    const entries =
      store.pipelineSummariesByWorktree[
        createDiffStatsKey(workspaceId, worktreeId)
      ];
    if (
      (!entries || entries.length === 0) &&
      !store.isHydratingGlobalPipelineStatuses
    ) {
      void store.loadGlobalPipelineStatuses();
    }
  }
  return usePipelineRunsStore.subscribe(onChange);
}

export const DESKTOP_SHARED_SIDEBAR_TEST_IDS: SidebarSurfaceTestIds = {
  root: 'sidebar-shared-rail',
  workspacesSection: 'sidebar-section-code',
  workspaceHeader: (workspaceId) => `sidebar-project-header-${workspaceId}`,
  workspaceToggle: (workspaceId, workspaceType) =>
    workspaceType === 'cowork'
      ? `sidebar-cowork-project-${workspaceId}-toggle`
      : `sidebar-project-toggle-${workspaceId}`,
  workspaceSortableHeader: (workspaceId) =>
    `sidebar-project-sortable-header-${workspaceId}`,
  workspaceOptionsButton: 'workspace-project-options-button',
  workspaceContextMenu: 'workspace-session-context-menu',
  workspaceEmpty: (workspaceId) => `sidebar-project-${workspaceId}-empty`,
  workspacesSectionToggle: 'sidebar-section-code-toggle',
  workspacesSectionMenu: 'sidebar-section-code-more',
  workspacesSectionMenuContent: 'sidebar-section-code-menu',
  chatsSection: 'sidebar-section-chats',
  chatsSectionToggle: 'sidebar-section-chats-toggle',
  chatsSectionSettings: 'sidebar-section-chats-settings',
  chatsSectionMenu: 'sidebar-section-chats-more',
  chatsSectionMenuContent: 'workspace-session-context-menu',
  chatsSectionCreateChat: 'sidebar-section-chats-new-chat',
  chatsSectionContent: 'sidebar-section-chats-content',
  scroll: 'sidebar-workspaces-content',
  loading: 'sidebar-section-code-loading',
  workspaceList: 'sidebar-workspaces-list',
  workspaceSection: (workspaceId) => `sidebar-project-${workspaceId}`,
  worktreeRow: () => 'worktree-row',
  hiddenWorkspacesToggle: 'hidden-workspaces-toggle',
  hiddenWorktreesToggle: (workspaceId) =>
    `hidden-worktrees-toggle-${workspaceId}`,
  hiddenWorktreesSection: 'hidden-worktrees-section',
  addWorkspace: 'sidebar-section-code-add',
  worktreeActionsMenuButton: 'worktree-actions-menu-button',
  worktreeActionsMenu: 'worktree-actions-menu',
  worktreeActionSetLabel: 'worktree-actions-menu-set-label',
  worktreeActionBranchInfo: 'worktree-actions-menu-info',
  worktreeActionLaunch: 'worktree-actions-menu-launch',
  worktreeActionDispatchPipeline: 'worktree-actions-menu-dispatch-pipeline',
  worktreeActionSplitPr: 'worktree-actions-menu-split-pr',
  worktreeActionAddRepository: 'worktree-actions-menu-add-repo',
  worktreeActionCreateBranch: 'worktree-actions-menu-create-branch',
  worktreeActionToggleHidden: 'worktree-actions-menu-toggle-hidden',
  worktreeActionTogglePin: 'worktree-actions-menu-toggle-pin',
  worktreeActionMoveToOrganization:
    'worktree-actions-menu-move-to-organization',
  worktreeActionGrouping: 'worktree-actions-menu-toggle-grouping',
  worktreeNotifications: 'worktree-actions-menu-notifications',
  worktreeRemoval: 'worktree-actions-menu-archive',
  worktreeDeletion: 'worktree-actions-menu-delete',
  worktreeDirectRemoval: 'worktree-archive-button',
  worktreeDirectShow: 'worktree-show-button',
  coworkWorkspace: (workspaceId) => `sidebar-cowork-project-${workspaceId}`,
  standaloneChatRow: (chatId) => `sidebar-work-entry-${chatId}`,
};

// eslint-disable-next-line react-refresh/only-export-components
export function insertWorktreeMenuItemAfter(
  items: readonly WorktreeMenuItem[],
  item: WorktreeMenuItem,
  afterKey: WorktreeMenuItemKey,
): readonly WorktreeMenuItem[] {
  const anchor = items.findIndex((candidate) => candidate.key === afterKey);
  const index =
    anchor !== -1
      ? anchor + 1
      : items.findIndex((candidate) => candidate.separatorBefore === true);
  return index === -1
    ? [...items, item]
    : [...items.slice(0, index), item, ...items.slice(index)];
}

function knownPrState(
  state: string | undefined,
): 'open' | 'closed' | 'merged' | 'draft' | undefined {
  switch (state) {
    case 'open':
    case 'closed':
    case 'merged':
    case 'draft':
      return state;
    default:
      return undefined;
  }
}

function pinnedTestId(base: string, pinnedSurface: string | undefined): string {
  return pinnedSurface ? `${base}-${pinnedSurface}` : base;
}

// eslint-disable-next-line react-refresh/only-export-components
export function parseDesktopWorktreeSelection(
  selectionKey: string | null,
): Extract<SidebarSelection, { kind: 'worktree' }> | null {
  if (!selectionKey) return null;
  const separatorIndex = selectionKey.indexOf('/');
  if (separatorIndex < 1 || separatorIndex === selectionKey.length - 1) {
    return null;
  }
  return {
    kind: 'worktree',
    workspaceLocalId: selectionKey.slice(0, separatorIndex),
    worktreeLocalId: selectionKey.slice(separatorIndex + 1),
  };
}

export interface DesktopSelectionActions {
  readonly navigate: (page: 'main' | 'chat') => void;
  readonly openStandaloneChat: (workspaceId: string, chatId: string) => void;
  readonly selectWorkspace: (workspaceId: string) => void;
  readonly selectWorktree: (workspaceId: string, worktreeId: string) => void;
  readonly openPairedComputer: (deviceId: string) => void;
  readonly openPairedChat: ((scope: PairedChatScope) => boolean) | null;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDesktopSidebarRowOverrides(
  context: Parameters<typeof useDesktopWorktreeRowOverrides>[0],
): ReturnType<typeof useDesktopWorktreeRowOverrides> {
  const local = useDesktopWorktreeRowOverrides(context);
  const paired = usePairedWorktreeRowOverrides(context);
  return useMemo(
    () =>
      paired === undefined
        ? local
        : {
            ...(local?.statusModel === undefined
              ? {}
              : { statusModel: local.statusModel }),
            ...paired,
          },
    [local, paired],
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function desktopArchivedCount(
  projects: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly archivedContainerCount?: number;
  }>,
  workspaceId: string,
): number | undefined {
  const project = projects.find((item) => item.id === workspaceId);
  return project?.type === 'cowork'
    ? undefined
    : project?.archivedContainerCount;
}

// eslint-disable-next-line react-refresh/only-export-components
export function deferEmptyWorkspaces(
  snapshot: SessionViewModel,
  deferredEmptyWorkspaceIds: ReadonlySet<string>,
): SessionViewModel {
  if (deferredEmptyWorkspaceIds.size === 0) return snapshot;
  let changed = false;
  const workspaces = (snapshot.workspaces ?? []).map((workspace) => {
    if (
      workspace.hidden === true ||
      !deferredEmptyWorkspaceIds.has(workspace.localId)
    ) {
      return workspace;
    }
    changed = true;
    return { ...workspace, hidden: true };
  });
  return changed ? { ...snapshot, workspaces } : snapshot;
}

interface StoreWorktreeListing {
  readonly id: string;
  readonly type: string;
  readonly worktrees?: ReadonlyArray<{ readonly uuid: string }>;
}

const NON_STORE_ROW_MENU_KEYS: ReadonlySet<string> = new Set([
  'branch-info',
  'debug-info',
]);

const PAIRED_ROW_MENU_KEYS: ReadonlySet<string> = new Set([
  'toggle-pin',
  'toggle-hidden',
  'show',
]);

const CLOUD_ROW_MENU_KEYS: ReadonlySet<string> = new Set([
  ...NON_STORE_ROW_MENU_KEYS,
  'archive',
  'delete',
]);

// eslint-disable-next-line react-refresh/only-export-components
export function isSnapshotWorktreeListed(
  projects: readonly StoreWorktreeListing[],
  worktree: {
    readonly workspaceLocalId: string;
    readonly localId: string;
    readonly backend?: string;
  },
): boolean {
  if (worktree.backend === 'cloud' || isPairedComputerId(worktree.localId))
    return true;
  const project = projects.find(
    (item) => item.id === worktree.workspaceLocalId,
  );
  if (!project || project.type === 'cowork') return true;
  return (project.worktrees ?? []).some(
    (item) => item.uuid === worktree.localId,
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function overlayStorePresentation(
  snapshot: SessionViewModel,
  projects: readonly SidebarItem[],
  pinnedProjectIds?: ReadonlySet<string>,
): SessionViewModel {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  let changed = false;
  const snapshotWorkspaces = snapshot.workspaces ?? [];
  const orderById = new Map<string, number>();
  if (pinnedProjectIds !== undefined && pinnedProjectIds.size > 0) {
    const owned = snapshotWorkspaces
      .filter((workspace) => projectById.has(workspace.localId))
      .sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
    const slots = owned.map((workspace) => workspace.order ?? 0);
    const isPinned = (localId: string): boolean =>
      pinnedProjectIds.has(localId);
    [
      ...owned.filter((workspace) => isPinned(workspace.localId)),
      ...owned.filter((workspace) => !isPinned(workspace.localId)),
    ].forEach((workspace, index) => {
      const slot = slots[index];
      if (slot !== undefined) orderById.set(workspace.localId, slot);
    });
  }
  const workspaces = snapshotWorkspaces.map((workspace) => {
    const project = projectById.get(workspace.localId);
    const order = orderById.get(workspace.localId) ?? workspace.order;
    const collapsed =
      project === undefined
        ? workspace.collapsed === true
        : project.collapsed === true;
    if (
      order === workspace.order &&
      (workspace.collapsed === true) === collapsed
    ) {
      return workspace;
    }
    changed = true;
    return {
      ...workspace,
      ...(order === undefined ? {} : { order }),
      ...(project === undefined ? {} : { collapsed }),
    };
  });
  const worktreeById = new Map<string, WorktreeData>();
  for (const project of projects) {
    if (project.type === 'cowork') continue;
    for (const worktree of project.worktrees) {
      worktreeById.set(`${project.id}/${worktree.uuid}`, worktree);
    }
  }
  const worktrees = (snapshot.worktrees ?? []).map((worktree) => {
    const stored = worktreeById.get(
      `${worktree.workspaceLocalId}/${worktree.localId}`,
    );
    if (!stored) return worktree;
    const pinned = stored.pinned === true;
    const hidden = stored.hidden === true;
    if (
      (worktree.pinned === true) === pinned &&
      (worktree.hidden === true) === hidden
    ) {
      return worktree;
    }
    changed = true;
    return { ...worktree, pinned, hidden };
  });
  return changed ? { ...snapshot, workspaces, worktrees } : snapshot;
}

function storeWorktreeOrderByScope(
  projects: readonly SidebarItem[],
): Record<string, readonly string[]> {
  const orders: Record<string, readonly string[]> = {};
  for (const project of projects) {
    if (project.type === 'cowork') continue;
    orders[`workspace:${project.id}`] = project.worktrees.map(
      (worktree) => worktree.uuid,
    );
  }
  return orders;
}

// eslint-disable-next-line react-refresh/only-export-components
export function routeDesktopSidebarSelection(
  selection: SidebarSelection,
  snapshot: SessionViewModel,
  actions: DesktopSelectionActions,
  pairedRows: Pick<PairedSidebarRows, 'rowRemoteWorkspaceIds'>,
  leaveCoveringPage: () => void = () => undefined,
): void {
  if (!selection) return;
  if (
    selection.kind !== 'worktree' ||
    pairedComputerAddress(selection.worktreeLocalId) === null
  )
    leaveCoveringPage();
  if (selection.kind === 'worktree') {
    const paired = pairedComputerAddress(selection.worktreeLocalId);
    if (paired !== null) {
      const scope =
        actions.openPairedChat === null
          ? null
          : pairedChatScopeForRow(
              pairedRows,
              selection.workspaceLocalId,
              selection.worktreeLocalId,
            );
      if (scope === null || actions.openPairedChat === null) {
        leaveCoveringPage();
        actions.openPairedComputer(paired.deviceId);
        return;
      }
      if (actions.openPairedChat(scope)) {
        leaveCoveringPage();
        actions.navigate('main');
      }
      return;
    }
    if (isWebCoreScope(selection.workspaceLocalId)) {
      actions.openStandaloneChat(
        selection.workspaceLocalId,
        selection.worktreeLocalId,
      );
      return;
    }
    actions.selectWorktree(
      selection.workspaceLocalId,
      selection.worktreeLocalId,
    );
    actions.navigate('main');
    return;
  }
  if (selection.kind === 'workspace') {
    const workspace = snapshot.workspaces?.find(
      (item) => item.localId === selection.workspaceLocalId,
    );
    if (!workspace) {
      reportRendererConsoleError(
        'Sidebar workspace selection had no snapshot row',
        { workspaceLocalId: selection.workspaceLocalId },
      );
      return;
    }
    if (workspaceLayout(workspace) !== 'flat') return;
    actions.selectWorkspace(selection.workspaceLocalId);
    actions.navigate('chat');
    return;
  }
  const chat = snapshot.standaloneChats.find(
    (item) => item.localId === selection.standaloneChatId,
  );
  if (!chat) return;
  actions.openStandaloneChat(chat.projectLocalId, chat.localId);
  actions.navigate('chat');
}

export interface DesktopSharedSidebarHostProps {
  readonly client?: CanopyClient;
  readonly testIds?: SidebarSurfaceTestIds;
  readonly onSnapshot?: (snapshot: SessionViewModel) => void;
  readonly onRefreshMeasured?: (durationMs: number) => void;
  readonly worktreeDiffStatsStyle?: WorktreeDiffStatsStyle;
}

function DesktopChatsSectionRows({
  item,
  collapsed,
  workEntryMultiSelect,
  hoistedPinnedChats,
  selectedHoistedChat,
  pinnedChatsContextKey,
}: {
  item: CoworkSidebarItem | undefined;
  collapsed: boolean;
  workEntryMultiSelect: WorkEntryMultiSelectBinding | undefined;
  hoistedPinnedChats: readonly HoistedDesktopPinnedChat[];
  selectedHoistedChat: HoistedDesktopPinnedChat | undefined;
  pinnedChatsContextKey: string;
}): JSX.Element | null {
  if (!item) return null;
  return (
    <SidebarCoworkWorkspaceRow
      item={item}
      workEntryMultiSelect={workEntryMultiSelect}
      excludePinnedChats
      hoistedPinnedChats={hoistedPinnedChats}
      selectedHoistedChat={selectedHoistedChat}
      pinnedChatsContextKey={pinnedChatsContextKey}
      hideWorkspaceHeader
      sectionCollapsed={collapsed}
      disableDrag
      selectedPinSeat="chats"
      maxEntries={CHATS_SECTION_VISIBLE_ENTRIES}
      excludeFromWorkspaceList
      isTourAnchor
    />
  );
}

export const removeDesktopWorktreeInBatch = async (
  workspaceId: string,
  worktreeId: string,
  {
    mode,
    deleteBranch,
    expectedBranchName,
    onRowHidden,
  }: WorktreeBatchRemovalOptions,
): Promise<void> => {
  if (isWebCoreScope(workspaceId)) {
    await (mode === 'delete'
      ? deleteCloudTask(workspaceId, worktreeId)
      : archiveCloudTask(workspaceId, worktreeId));
    return;
  }
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === workspaceId);
  const worktree =
    project && project.type !== 'cowork'
      ? project.worktrees.find((item) => item.uuid === worktreeId)
      : undefined;
  if (!project || !worktree) throw new Error('Worktree was not found');
  const wasMerged = worktree.status === 'done' && project.type === 'multi-repo';
  try {
    await useProjectsStore.getState().archiveWorktree(workspaceId, worktreeId, {
      deleteBranch: deleteBranch === true,
      expectedBranchName: expectedBranchName ?? worktree.branchName,
      ...(mode === 'archive' ? { lockAfterArchive: true } : {}),
      ...(mode === 'delete' ? { deleteWithoutRetentionIfMissing: true } : {}),
      ...(onRowHidden !== undefined ? { onUiRemoved: onRowHidden } : {}),
    });
  } catch (error) {
    if (error instanceof TeardownFailedError) {
      throw new Error('Teardown script failed. Try again from the row menu.');
    }
    if (error instanceof WorktreeArchiveRefusalError && error.recovery) {
      if (error.recovery.destination.kind === 'journal-review') throw error;
      throw new Error(worktreeRecoveryBatchPointer(error.recovery));
    }
    const discard = await batchDiscardDescription(error, workspaceId);
    if (discard) throw new Error(worktreeDiscardBatchPointer(discard));
    throw error;
  }
  finishWorktreeArchive({
    projectId: workspaceId,
    worktreeId,
    refreshReferenceRepos: wasMerged,
  });
};

async function batchDiscardDescription(
  error: unknown,
  workspaceId: string,
): Promise<WorktreeDiscardDescription | null> {
  if (error instanceof WorktreeArchiveRefusalError)
    return error.discard.status === 'discardable' ? error.discard : null;
  if (!(error instanceof WorktreeRemovalRefusedError)) return null;
  try {
    const description = await window.api.describeWorktreeDiscard({
      projectId: workspaceId,
      worktreeId: error.worktreeId,
    });
    return description.status === 'discardable' ? description : null;
  } catch {
    return null;
  }
}

export const removeDesktopWorkEntryInBatch: RemoveWorkEntryInBatch = async (
  workspaceId,
  entryId,
  { mode },
) =>
  useStandaloneChatStore.getState().deleteWorkEntry(entryId, workspaceId, {
    lockAfterArchive: mode === 'archive',
  });

export const archiveDesktopStandaloneChat = async (chat: {
  readonly localId: string;
  readonly projectLocalId: string;
  readonly workEntryId?: string;
}): Promise<void> => {
  if (!chat.projectLocalId || !chat.workEntryId) {
    throw new Error('This chat has no Work Entry to archive.');
  }
  await removeDesktopWorkEntryInBatch(chat.projectLocalId, chat.workEntryId, {
    mode: 'archive',
  });
};

export const desktopWorkEntryBatchRemovalFacts: GetWorkEntryBatchRemovalFacts =
  (workspaceId, entryId) => {
    const exists = getSidebarProjectEntries(
      useStandaloneChatStore.getState(),
      workspaceId,
    ).some((entry) => entry.id === entryId);
    if (!exists) return undefined;
    const blockedReason = removalBlockedReason(
      getWorktreeRemovalBlocker(workspaceId, entryId),
    );
    return blockedReason === undefined ? {} : { blockedReason };
  };

export const setDesktopWorkEntryStatus = (
  workspaceId: string,
  entryId: string,
  status: 'active' | 'done',
): Promise<void> =>
  useStandaloneChatStore
    .getState()
    .setWorkEntryStatus(entryId, status, workspaceId)
    .catch(() => undefined);

export const desktopWorkEntryBulkState: GetWorkEntryBulkState = (
  workspaceId,
  entryId,
) => {
  const entry = getSidebarProjectEntries(
    useStandaloneChatStore.getState(),
    workspaceId,
  ).find((candidate) => candidate.id === entryId);
  return entry === undefined
    ? undefined
    : { pinned: entry.pinned === true, done: entry.status === 'done' };
};

const CHATS_SECTION_WAIT_CAP_MS = 1500;

function useChatsSectionSettled(hasChatsWorkspace: boolean): boolean {
  const [waitOver, setWaitOver] = useState(false);
  useEffect(() => {
    if (hasChatsWorkspace) return undefined;
    const timer = window.setTimeout(
      () => setWaitOver(true),
      CHATS_SECTION_WAIT_CAP_MS,
    );
    return (): void => window.clearTimeout(timer);
  }, [hasChatsWorkspace]);
  return hasChatsWorkspace || waitOver;
}

export function DesktopSharedSidebarHost({
  client = ipcCanopyClient,
  testIds = DESKTOP_SHARED_SIDEBAR_TEST_IDS,
  onSnapshot,
  onRefreshMeasured,
  worktreeDiffStatsStyle = 'short',
}: DesktopSharedSidebarHostProps): JSX.Element | null {
  const attention = useDesktopAutoDeleteAttention();
  const desktopBots = useDesktopBotsSidebarContext();
  const remoteMode = useRemoteControlStore(
    (state) => state.context.mode === 'remote',
  );
  const organizingDeviceIds = useVanillaStore(
    pairedSidebarStore,
    useShallow((state) =>
      Array.from(state.computers.values())
        .filter((computer) => computer.organize)
        .map((computer) => computer.deviceId),
    ),
  );
  const organizing = useMemo(
    () => new Set(organizingDeviceIds),
    [organizingDeviceIds],
  );
  const groupEditingDeviceIds = useVanillaStore(
    pairedSidebarStore,
    useShallow((state) =>
      Array.from(state.computers.values())
        .filter((computer) => computer.organizeGroups)
        .map((computer) => computer.deviceId),
    ),
  );
  const pairedApi = usePairedComputersApi();
  const remoteNotices = useRecoveryShellSnapshotStore(
    (state) => state.remoteNotices,
  );
  const remoteSnapshotFailed = useRecoveryShellSnapshotStore(
    (state) => state.remoteSnapshotFailed,
  );
  const model = useSidebarWorkspaces();
  const activity = useDesktopSidebarActivityHost(client);
  const groupsByScope = useSidebarItemGroupsStore((state) => state.byScope);
  const orderByScope = useSidebarItemGroupsStore((state) => state.orderByScope);
  useEffect(
    () =>
      window.api.sidebarItemGroups?.onChanged((scope) => {
        void useSidebarItemGroupsStore
          .getState()
          .hydrate(scope)
          .catch((error: unknown) =>
            reportRendererConsoleError('Sidebar item groups refresh failed', {
              error,
            }),
          );
      }),
    [],
  );
  const workspaceContextState = useWorkspaceContextStore(
    useShallow((state) => state.state),
  );
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const projectIdentityAvailable = useCanopyProjectIdentityAvailable();
  const workspaceMoveToOrganization =
    orgProjectsEnabled &&
    workspaceContextState.context.kind === 'personal' &&
    workspaceContextState.organizations.length > 0;
  const scopingContext = model.scopingContext;
  const listedProjects = useSidebarProjects();
  const listedProjectIds = useMemo(
    (): ReadonlySet<string> =>
      new Set(listedProjects.map((project) => project.id)),
    [listedProjects],
  );
  const pendingProjects = useDesktopPendingProjects(
    scopingContext,
    listedProjectIds,
  );
  const unavailableProjects = useDesktopUnavailableProjects(
    scopingContext,
    model.hiddenWorkspaceIds,
  );
  const chatsWorkspaceState = useOrgDefaultChatsWorkspace(scopingContext);
  const chatsWorkspace = chatsWorkspaceState.workspace;
  const sortedChatsWorkspaceId = chatsWorkspace?.id ?? null;
  useEffect(() => {
    setDesktopSidebarChatsWorkspace(sortedChatsWorkspaceId);
  }, [sortedChatsWorkspaceId]);
  const importSession = useCallback((workspaceId: string): void => {
    useCloudConnectGateStore
      .getState()
      .requestConnect({}, () => openImportSessionModal(workspaceId));
  }, []);
  const shareChatsTemplate = useCallback((workspaceId: string): void => {
    useNavigationStore.getState().openWorkspaceSettingsModal({
      workspaceId,
      initialTab: 'share',
    });
  }, []);
  const coworkFolders = useMemo(
    (): readonly CoworkSidebarItem[] =>
      model.sortedProjects.filter(
        (project): project is CoworkSidebarItem =>
          project.type === 'cowork' &&
          project.id !== chatsWorkspace?.id &&
          !isWebCoreScope(project.id),
      ),
    [model.sortedProjects, chatsWorkspace?.id],
  );
  const desktopSectionLayout = useDesktopSidebarSections(
    (state) => state.rendered.layout,
  );
  const chatsSectionShown =
    chatsWorkspace !== undefined &&
    visibleSidebarSections(desktopSectionLayout).includes('chats');
  const pinnedChatsContextKey = sidebarPinnedChatsContextKey(scopingContext);
  const { hoistedPinnedChats, selectedHoistedChat } = useHoistedPinnedChats({
    chatsWorkspace,
    coworkFolders,
    pinnedChatsContextKey,
    enabled: chatsSectionShown,
  });
  const chatsSectionHasSelectedRow =
    useSelectedCoworkEntryId(chatsWorkspace?.id) !== null ||
    selectedHoistedChat !== undefined;
  const [snapshot, setSnapshot] = useState<SessionViewModel | null>(null);
  const [snapshotFailures, setSnapshotFailures] = useState(0);
  const [branchInfoTarget, setBranchInfoTarget] = useState<{
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly labelEdit?: boolean;
  } | null>(null);
  const branchInfoProject = branchInfoTarget
    ? model.sortedProjects.find(
        (project) => project.id === branchInfoTarget.workspaceId,
      )
    : undefined;
  const branchInfoWorktree =
    branchInfoProject && branchInfoProject.type !== 'cowork'
      ? branchInfoProject.worktrees.find(
          (worktree) => worktree.uuid === branchInfoTarget?.worktreeId,
        )
      : undefined;
  const [removalConfirm, setRemovalConfirm] = useState<{
    readonly target: WorktreeArchiveConfirmationTarget;
    readonly mode: WorktreeRemovalMode;
  } | null>(null);
  const splitLockedWorktrees = useGitHubStore(
    (state) => state.splitLockedWorktrees,
  );
  const removalInputs = (
    workspaceId: string,
    worktreeId: string,
  ): {
    readonly project: SidebarItem;
    readonly worktree: WorktreeData;
    readonly deleteAction: DeleteAction;
    readonly stats: DiffStats | undefined;
    readonly hasLocalWork: boolean;
    readonly hasLineChanges: boolean;
    readonly archiveInProgress: boolean;
    readonly splitLocked: boolean;
    readonly retentionDays: number;
  } | null => {
    const project = model.sortedProjects.find(
      (item) => item.id === workspaceId,
    );
    if (!project || project.type === 'cowork') return null;
    const worktree = project.worktrees.find((item) => item.uuid === worktreeId);
    if (!worktree) return null;
    const key = createDiffStatsKey(workspaceId, worktreeId);
    const git = useProjectsStore.getState();
    const stats = git.diffStats[key];
    const hasLineChanges =
      stats !== undefined && stats.insertions + stats.deletions > 0;
    const archiveInProgress = model.archivingWorktrees.has(key);
    return {
      project,
      worktree,
      deleteAction: getDeleteAction({
        isDone: worktree.status === 'done',
        hasActiveSession: model.activeSessionWorktreeKeys.has(key),
        isArchiveInProgress: archiveInProgress,
        isPendingGitSetup: worktree.setupPhase === 'git-pending',
        isRunningSetup: model.setupRunningWorktrees.has(key),
        isTearingDown: model.tearingDownWorktrees.has(key),
        stats,
        hasUncommittedChanges: git.uncommittedChanges[key],
        hasCommitsAhead: git.commitsAhead[key],
        hasUnpushedCommits: git.hasUnpushedCommits[key],
      }),
      stats,
      hasLocalWork:
        git.uncommittedChanges[key] === true ||
        hasLineChanges ||
        git.commitsAhead[key] === true ||
        git.hasUnpushedCommits[key] === true,
      hasLineChanges,
      archiveInProgress,
      splitLocked: splitLockedWorktrees.has(key),
      retentionDays: resolveArchiveRetentionDays(
        project.type,
        project.archiveRetentionDays ?? undefined,
      ),
    };
  };
  const requestRemoval = (
    workspaceId: string,
    worktreeId: string,
    label: string,
    mode: WorktreeRemovalMode,
  ): boolean => {
    const inputs = removalInputs(workspaceId, worktreeId);
    if (!inputs) return false;
    if (inputs.deleteAction === 'disabled' || inputs.archiveInProgress) {
      return true;
    }
    if (mode === 'delete' && inputs.deleteAction === 'delete') {
      const remove = (): void =>
        model.onArchiveWorktree(workspaceId, worktreeId, {
          deleteWithoutRetentionIfMissing: true,
        });
      if (
        !checkArchiveSchedules(
          { projectId: workspaceId, worktreeId },
          remove,
          'delete',
        )
      )
        remove();
      return true;
    }
    setRemovalConfirm({
      target: {
        workspaceId,
        workspaceName: inputs.project.name,
        worktreeId,
        worktreeName: label,
        worktreeCreatedAt: inputs.worktree.createdAt,
        branchName: inputs.worktree.branchName,
      },
      mode,
    });
    return true;
  };
  const worktreeBatchRemovalFacts = (
    workspaceId: string,
    worktreeId: string,
  ): WorktreeBatchRemovalFacts | undefined => {
    const inputs = removalInputs(workspaceId, worktreeId);
    if (!inputs) return undefined;
    const key = createDiffStatsKey(workspaceId, worktreeId);
    const git = useProjectsStore.getState();
    const blockedReason = worktreeRemovalBlockedReason({
      removalInProgress: inputs.archiveInProgress,
      removalLockedBySplitPr: inputs.splitLocked,
      hasActiveSession: inputs.deleteAction === 'disabled',
    });
    return {
      localWork: {
        ...(inputs.hasLineChanges && inputs.stats
          ? {
              insertions: inputs.stats.insertions,
              deletions: inputs.stats.deletions,
            }
          : {}),
        uncommitted: git.uncommittedChanges[key] === true,
        unpushed:
          git.hasUnpushedCommits[key] === true ||
          git.commitsAhead[key] === true,
      },
      isFolderMissing:
        inputs.worktree.healthIssue?.code === 'missing-worktree-path',
      ...(blockedReason === undefined ? {} : { blockedReason }),
    };
  };
  const [batchRemovalState, setBatchRemovalState] =
    useState<WorktreeBatchRemovalUiState | null>(null);
  useCurrentUiStateReporter(
    'worktree.batchRemovalDialog',
    batchRemovalState === null ? null : { ...batchRemovalState },
  );
  const [workEntryBatchState, setWorkEntryBatchState] =
    useState<SidebarBatchRemovalUiState | null>(null);
  useCurrentUiStateReporter(
    'workEntry.batchRemovalDialog',
    workEntryBatchState === null ? null : { ...workEntryBatchState },
  );
  useRemovalDialogGitState(
    removalConfirm !== null || batchRemovalState !== null,
  );
  const removalConfirmInputs = removalConfirm
    ? removalInputs(
        removalConfirm.target.workspaceId,
        removalConfirm.target.worktreeId,
      )
    : null;
  const removalIdentityMatches =
    removalConfirm !== null &&
    removalConfirmInputs !== null &&
    removalConfirmInputs.project.name === removalConfirm.target.workspaceName &&
    removalConfirmInputs.worktree.createdAt ===
      removalConfirm.target.worktreeCreatedAt &&
    removalConfirmInputs.worktree.branchName ===
      removalConfirm.target.branchName;
  const branchInfoKey = branchInfoTarget
    ? createDiffStatsKey(
        branchInfoTarget.workspaceId,
        branchInfoTarget.worktreeId,
      )
    : null;
  const branchInfoFacts = useWorktreeBranchFacts(branchInfoKey);
  const contextMenuWorkspaceIds = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        model.sortedProjects
          .filter((project) => project.type !== 'cowork')
          .map((project) => project.id),
      ),
    [model.sortedProjects],
  );
  const pinnedWorkspaceIds = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        model.sortedProjects
          .filter((project) => project.pinned === true)
          .map((project) => project.id),
      ),
    [model.sortedProjects],
  );
  const pairedRows = usePairedSidebarRows();
  const deferredEmptyWorkspaceIds = useMemo(
    (): ReadonlySet<string> =>
      selectDeferredEmptyWorkspaceIds(
        model.sortedProjects,
        pairedRows.worktrees,
      ),
    [model.sortedProjects, pairedRows.worktrees],
  );
  const storeProjects = useSidebarProjects();
  const earlyAccess = useLabsExperimentEnabled('sidebar');
  const worktreeRowNamings = useWorktreeRowNamings(earlyAccess);
  const rowNamingFor = (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): WorktreeRowNaming =>
    worktreeRowNamings[`${workspaceLocalId}/${worktreeLocalId}`] ??
    DEFAULT_ROW_NAMING;
  const storeWorktreeOrders = useMemo(
    () => storeWorktreeOrderByScope(storeProjects),
    [storeProjects],
  );
  const placedOrders = useMemo(
    () => ({ ...storeWorktreeOrders, ...orderByScope }),
    [storeWorktreeOrders, orderByScope],
  );
  const localSurfaceSnapshot = useMemo((): SessionViewModel | null => {
    if (!snapshot) return snapshot;
    const projected = deferEmptyWorkspaces(
      overlaySidebarItemGroups(
        overlayStorePresentation(snapshot, storeProjects, pinnedWorkspaceIds),
        groupsByScope,
        placedOrders,
      ),
      deferredEmptyWorkspaceIds,
    );
    if (
      !chatsWorkspaceState.pending ||
      !chatsWorkspace ||
      scopingContext?.kind !== 'organization' ||
      projected.workspaces.some(
        (workspace) => workspace.localId === chatsWorkspace?.id,
      )
    ) {
      return projected;
    }
    return {
      ...projected,
      workspaces: [
        {
          localId: chatsWorkspace.id,
          name: chatsWorkspace.name,
          type: 'cowork',
          layout: 'flat',
          color: chatsWorkspace.color,
          order: chatsWorkspace.order,
          owner: {
            type: 'organization',
            organizationId: scopingContext.organizationId,
            projectId: 'pending-default-chats',
          },
        },
        ...projected.workspaces,
      ],
    };
  }, [
    snapshot,
    deferredEmptyWorkspaceIds,
    storeProjects,
    pinnedWorkspaceIds,
    groupsByScope,
    placedOrders,
    chatsWorkspace,
    chatsWorkspaceState.pending,
    scopingContext,
  ]);
  const cloudSidebar = useCloudCoworkSidebar();
  const cloudSetCollapsed =
    cloudSidebar.status === 'disabled' ? null : cloudSidebar.setCollapsed;
  useEffect(
    () =>
      registerDesktopProjectCollapseWriter(
        async (workspaceId, collapsed): Promise<void> => {
          if (isPairedComputerId(workspaceId)) {
            setPairedProjectCollapsed(workspaceId, collapsed);
            return;
          }
          if (isWebCoreScope(workspaceId)) {
            cloudSetCollapsed?.(workspaceId, collapsed);
            return;
          }
          const project = useProjectsStore
            .getState()
            .projects.find((item) => item.id === workspaceId);
          if (project !== undefined && project.collapsed !== collapsed)
            await useProjectsStore.getState().toggleCollapsed(workspaceId);
        },
      ),
    [cloudSetCollapsed],
  );
  const cloudRows =
    cloudSidebar.status === 'disabled' ? null : cloudSidebar.rows;
  const [cloudRemoval, setCloudRemoval] = useState<'archive' | 'delete'>(
    'archive',
  );
  const [cloudSettingsTarget, setCloudSettingsTarget] =
    useState<CloudProjectSettingsTarget | null>(null);
  const surfaceSnapshot = useMemo((): SessionViewModel | null => {
    const local =
      localSurfaceSnapshot &&
      appendPairedSidebarRows(localSurfaceSnapshot, pairedRows);
    return local && cloudRows
      ? { ...local, ...appendCloudSidebarRows(local, cloudRows) }
      : local;
  }, [localSurfaceSnapshot, pairedRows, cloudRows]);
  const chatsWorkspaceId = defaultCoworkWorkspaceIdForContext(scopingContext);
  const chatsSectionSettled = useChatsSectionSettled(
    (surfaceSnapshot ?? snapshot)?.workspaces.some(
      (workspace) => workspace.localId === chatsWorkspaceId,
    ) ?? false,
  );
  const cloudRowKind = useCallback(
    (localId: string): CloudSidebarRowKind => {
      const project = cloudRows?.workspaces.find(
        (workspace) => workspace.localId === localId,
      );
      if (project === undefined) return 'task';
      return project.type === 'cowork' ? 'cowork' : 'git';
    },
    [cloudRows],
  );
  const [renderedWorktreeKeys, setRenderedWorktreeKeys] =
    useState<ReadonlySet<string> | null>(null);
  const pairedDeviceIdsWithVisibleRows = useMemo((): ReadonlySet<string> => {
    if (!surfaceSnapshot || pairedRows.worktrees.length === 0) {
      return new Set<string>();
    }
    return collectVisiblePairedDeviceIds({
      workspaces: surfaceSnapshot.workspaces,
      pairedWorktrees: pairedRows.worktrees,
      hiddenWorkspaceIds: model.hiddenWorkspaceIds,
      renderedWorktreeKeys: renderedWorktreeKeys ?? undefined,
      matchesWorkspaceContext: (workspace) =>
        snapshotWorkspaceMatchesContext(
          workspace,
          scopingContext,
          model.linkedPersonalWorkspaceIds,
        ),
    });
  }, [
    surfaceSnapshot,
    pairedRows.worktrees,
    scopingContext,
    model.linkedPersonalWorkspaceIds,
    model.hiddenWorkspaceIds,
    renderedWorktreeKeys,
  ]);
  const rowLiveKeys = useMemo(
    (): DesktopWorktreeRowLiveKeys => ({
      statusByKey: model.worktreeStatusMap,
      streaming: model.streamingWorktreeKeys,
      awaitingApproval: model.awaitingApprovalKeys,
      pendingQuestion: model.pendingQuestionWorktreeKeys,
      toolApproval: model.toolApprovalWorktreeKeys,
      unread: model.unreadWorktreeKeys,
      pipelineRunning: model.pipelineRunningWorktreeKeys,
      pipelineUnseen: model.unseenPipelineWorktreeKeys,
      pipelineUnseenFailed: model.unseenFailedPipelineWorktreeKeys,
      pipelinePaused: model.pipelinePausedWorktreeKeys,
      backgroundTasks: model.backgroundTaskCounts,
    }),
    [
      model.worktreeStatusMap,
      model.streamingWorktreeKeys,
      model.awaitingApprovalKeys,
      model.pendingQuestionWorktreeKeys,
      model.toolApprovalWorktreeKeys,
      model.unreadWorktreeKeys,
      model.pipelineRunningWorktreeKeys,
      model.unseenPipelineWorktreeKeys,
      model.unseenFailedPipelineWorktreeKeys,
      model.pipelinePausedWorktreeKeys,
      model.backgroundTaskCounts,
    ],
  );
  useEffect(() => {
    setDesktopRowLiveKeys(rowLiveKeys);
  }, [rowLiveKeys]);
  useEffect(() => resetDesktopRowLiveKeys, []);
  const refreshState = useRef<{
    client: CanopyClient;
    active: boolean;
    inFlight: boolean;
    pending: boolean;
    nextAllowedAt: number;
    gapTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const onSnapshotRef = useRef(onSnapshot);
  const onRefreshMeasuredRef = useRef(onRefreshMeasured);
  useEffect(() => {
    onSnapshotRef.current = onSnapshot;
    onRefreshMeasuredRef.current = onRefreshMeasured;
  });
  const activePage = useNavigationStore((state) =>
    state.activePage === 'main' ||
    state.activePage === 'chat' ||
    state.activePage === 'home'
      ? state.activePage
      : 'other',
  );
  const homeWorkspaceId = useHomeComposerStore((state) => state.workspaceId);
  const activeChatProjectId = useStandaloneChatStore(
    (state) => state.activeChatProjectId,
  );
  const activeWorkEntryId = useStandaloneChatStore(
    (state) => state.activeWorkEntryId,
  );
  const pendingReveal = useProjectsStore(
    (state) => state.pendingScrollToWorktree,
  );
  const archivedProjectId = useArchivedContainersStore(
    (state) => state.viewer?.workspaceId ?? state.overview?.workspaceId,
  );
  const { splitPrEnabled, splitPrThresholdLines } =
    useSplitPrGatingPreferences();
  useSidebarRowGitFacts({ splitPrEnabled, splitPrThresholdLines });
  const appliedProjectWorktreeScripts = useProjectsStore(
    (state) => state.appliedProjectWorktreeScripts,
  );
  const activeScriptRuns = useScriptsStore(
    useShallow((state) => indexActiveScriptRuns(state.runs)),
  );
  const stoppableScriptWorktreeKeys = useScriptsStore(
    useShallow((state) => worktreesWithStoppableScripts(state.runs)),
  );
  const stoppableScriptWorktrees = useMemo(
    () => new Set(stoppableScriptWorktreeKeys),
    [stoppableScriptWorktreeKeys],
  );
  const launchEntries = useMemo((): ReadonlyMap<string, ScriptEntry> => {
    const entries = new Map<string, ScriptEntry>();
    for (const project of model.sortedProjects) {
      if (project.type === 'cowork') continue;
      for (const worktree of project.worktrees) {
        const entry = resolveWorktreeLaunchEntry(
          project,
          worktree.uuid,
          appliedProjectWorktreeScripts,
        );
        if (entry) entries.set(worktreeKey(project.id, worktree.uuid), entry);
      }
    }
    return entries;
  }, [model.sortedProjects, appliedProjectWorktreeScripts]);
  const launchEntryFor = (
    workspaceId: string,
    worktreeId: string,
  ): ScriptEntry | undefined =>
    launchEntries.get(worktreeKey(workspaceId, worktreeId));
  const isLaunchRunning = (workspaceId: string, worktreeId: string): boolean =>
    isWorktreeLaunchActiveInIndex(
      launchEntryFor(workspaceId, worktreeId),
      activeScriptRuns,
      worktreeKey(workspaceId, worktreeId),
    );
  const splitPrStores = {
    ...splitPrReadinessStoreAccessors,
    getGatingPreferences: (): {
      splitPrEnabled: boolean;
      splitPrThresholdLines: number;
    } => ({ splitPrEnabled, splitPrThresholdLines }),
  };
  const spaceNotificationProps = useSpaceNotificationSidebarProps();
  const liveShareOwner = useLiveShareOwnerAvailable();
  const capabilities = useMemo<CanopyCapabilities>(
    () => ({
      ...client.capabilities,
      workspaceCreation: 'full',
      workspaceReordering: true,
      worktreeReordering: true,
      itemGrouping: true,
      worktreePinning: true,
      workspaceSettings: 'full',
      worktreeRemoval: 'archive',
      worktreeRetention: 'archive-or-delete',
      worktreeSplitPr: true,
      worktreeBranchGrouping: model.branchGroupingEnabled,
      worktreeRepositoryAttachment: true,
      workspaceMoveToOrganization,
      liveShareOwner,
    }),
    [
      client.capabilities,
      model.branchGroupingEnabled,
      workspaceMoveToOrganization,
      liveShareOwner,
    ],
  );
  const remoteOutageLoadEpochRef = useRef<number | null>(null);
  const refresh = useCallback(
    async function refreshSnapshot(): Promise<void> {
      const state = refreshState.current;
      if (!state?.active || state.client !== client) return;
      state.pending = true;
      if (state.inFlight || state.gapTimer !== null) return;
      const delayMs = state.nextAllowedAt - performance.now();
      if (delayMs > 0) {
        state.gapTimer = setTimeout(() => {
          state.gapTimer = null;
          if (state.active) void refreshSnapshot();
        }, delayMs);
        return;
      }
      state.inFlight = true;
      state.pending = false;
      const startedAt = performance.now();
      try {
        const next = await client.query('session.snapshot', {});
        if (!state.active) return;
        const previousSnapshotFailed =
          useRecoveryShellSnapshotStore.getState().remoteSnapshotFailed;
        const isRemote =
          useRemoteControlStore.getState().context.mode === 'remote';
        const recoveredFromRemoteOutage = isRemote && previousSnapshotFailed;
        setSnapshot((previous) => reuseEqualValue(previous, next));
        onSnapshotRef.current?.(next);
        if (
          isRemote &&
          onSnapshotRef.current !== publishRecoveryShellSnapshot
        ) {
          publishRemoteHostNotices(next, { snapshotFailed: false });
        }
        if (recoveredFromRemoteOutage) {
          const outageEpoch =
            remoteOutageLoadEpochRef.current ??
            getAuthoritativeProjectsLoadEpoch();
          remoteOutageLoadEpochRef.current = null;
          requestRemoteRecoveryProjectsReload(outageEpoch);
        } else {
          remoteOutageLoadEpochRef.current = null;
        }
        onRefreshMeasuredRef.current?.(performance.now() - startedAt);
      } catch (error) {
        if (!state.active) return;
        reportRendererConsoleError('Shared sidebar snapshot refresh failed', {
          error,
        });
        if (useRemoteControlStore.getState().context.mode === 'remote') {
          remoteOutageLoadEpochRef.current ??=
            getAuthoritativeProjectsLoadEpoch();
          try {
            const notices = await client.query('session.snapshot', {
              noticesOnly: true,
            });
            if (!state.active) return;
            publishRemoteHostNotices(notices, { snapshotFailed: true });
          } catch (noticesError) {
            if (!state.active) return;
            reportClientAppError(noticesError);
            reportRendererConsoleError(
              'Shared sidebar notices-only snapshot refresh failed',
              { error: noticesError },
            );
          }
        }
        if (!state.pending) setSnapshotFailures((count) => count + 1);
      } finally {
        const finishedAt = performance.now();
        state.nextAllowedAt =
          finishedAt + Math.max(250, finishedAt - startedAt);
        state.inFlight = false;
        if (state.active && state.pending) void refreshSnapshot();
      }
    },
    [client],
  );

  useEffect(() => {
    const state: NonNullable<typeof refreshState.current> = {
      client,
      active: true,
      inFlight: false,
      pending: false,
      nextAllowedAt: 0,
      gapTimer: null,
    };
    refreshState.current = state;
    const unregisterRefresh = registerRecoveryShellSnapshotRefresh(refresh);
    const unsubscribe = client.subscribe('session.snapshot-stale', () => {
      void refresh();
    });
    void refresh();
    return (): void => {
      state.active = false;
      if (state.gapTimer !== null) clearTimeout(state.gapTimer);
      unregisterRefresh();
      unsubscribe();
    };
  }, [client, refresh]);
  useEffect(() => {
    if (snapshot || snapshotFailures === 0) return;
    const delayMs = Math.min(1_000 * 2 ** (snapshotFailures - 1), 30_000);
    const timer = setTimeout(() => void refresh(), delayMs);
    return (): void => clearTimeout(timer);
  }, [snapshot, snapshotFailures, refresh]);
  const projectsStructureKey = useMemo(
    () =>
      model.sortedProjects
        .map((project) =>
          [
            project.id,
            project.type,
            project.alwaysShow === false ? 'temp' : '',
            project.type === 'cowork'
              ? ''
              : project.worktrees
                  .map(
                    (worktree) =>
                      `${worktree.uuid}${worktree.pinned === true ? '*' : ''}${
                        worktree.hidden === true ? '~' : ''
                      }${worktree.status === 'done' ? '!' : ''}${
                        worktree.branchGroupingOverride ?? ''
                      }>${worktree.branchGroupingParentWorktreeId ?? ''}`,
                  )
                  .join(','),
          ].join(':'),
        )
        .join('|'),
    [model.sortedProjects],
  );
  const projectsStructureKeyRef = useRef(projectsStructureKey);
  useEffect(() => {
    if (projectsStructureKeyRef.current === projectsStructureKey) return;
    projectsStructureKeyRef.current = projectsStructureKey;
    void refresh();
  }, [projectsStructureKey, refresh]);

  const appAdvisorDocked = useAppAdvisorDockedPageOpen();
  const morePageOpen = useMorePageOpen();
  const pairedChatSelection = useChatStore((s) => s.pairedChatSelection);
  const selection = useMemo<SidebarSelection>(() => {
    if (appAdvisorDocked) return null;
    if (activePage === 'main') {
      if (morePageOpen) return null;
      const pairedRow =
        pairedChatSelection === null
          ? null
          : pairedRowForChatScope(pairedRows, pairedChatSelection);
      if (pairedRow !== null)
        return {
          kind: 'worktree',
          workspaceLocalId: pairedRow.workspaceLocalId,
          worktreeLocalId: pairedRow.localId,
        };
      return parseDesktopWorktreeSelection(model.selectedWorktreeKey);
    }
    if (activePage === 'chat' && morePageOpen) return null;
    if (activePage === 'chat' && activeWorkEntryId) {
      return isWebCoreScope(activeChatProjectId)
        ? {
            kind: 'worktree',
            workspaceLocalId: activeChatProjectId,
            worktreeLocalId: activeWorkEntryId,
          }
        : { kind: 'standalone-chat', standaloneChatId: activeWorkEntryId };
    }
    return activeChatProjectId
      ? { kind: 'workspace', workspaceLocalId: activeChatProjectId }
      : null;
  }, [
    activeChatProjectId,
    activePage,
    activeWorkEntryId,
    appAdvisorDocked,
    model.selectedWorktreeKey,
    morePageOpen,
    pairedChatSelection,
    pairedRows,
  ]);
  const oneWindowEnabled = useOneWindowEnabled();
  const selectionActions = useMemo<DesktopSelectionActions>(
    () => ({
      navigate: useNavigationStore.getState().navigate,
      openStandaloneChat: (workspaceId, chatId): void => {
        openCoworkWorkEntryOnClick(workspaceId, chatId);
      },
      selectWorkspace: (workspaceId): void => {
        selectCoworkWorkspaceFromSidebar(workspaceId);
      },
      selectWorktree: model.onSelectWorktree,
      openPairedComputer: (deviceId): void => {
        void useRemoteControlStore
          .getState()
          .openMachine(deviceId)
          .catch(reportClientAppError);
      },
      openPairedChat: oneWindowEnabled
        ? (scope): boolean => {
            if (!canOpenPairedComputerTask(scope.projectId)) return false;
            dismissPageLikeViewers();
            useChatStore
              .getState()
              .openPairedChat(scope.projectId, scope.worktreeId);
            return true;
          }
        : null,
    }),
    [model.onSelectWorktree, oneWindowEnabled],
  );
  const cloudWorktreeKeys = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        (surfaceSnapshot?.worktrees ?? [])
          .filter((worktree) => worktree.backend === 'cloud')
          .map(
            (worktree) => `${worktree.workspaceLocalId}/${worktree.localId}`,
          ),
      ),
    [surfaceSnapshot?.worktrees],
  );
  const isStoreWorktree = (workspaceId: string, worktreeId: string): boolean =>
    model.sortedProjects.some(
      (project) =>
        project.id === workspaceId &&
        project.type !== 'cowork' &&
        project.worktrees.some((worktree) => worktree.uuid === worktreeId),
    );
  const nonStoreWorktreeIds = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        (snapshot?.worktrees ?? [])
          .filter(
            (worktree) =>
              !model.sortedProjects.some(
                (project) =>
                  project.id === worktree.workspaceLocalId &&
                  project.type !== 'cowork' &&
                  project.worktrees.some(
                    (item) => item.uuid === worktree.localId,
                  ),
              ),
          )
          .map((worktree) => worktree.localId),
      ),
    [snapshot?.worktrees, model.sortedProjects],
  );
  const reportSidebarError = (
    error: unknown,
    title?: string,
    message = GROUP_CHANGE_FAILURE_MESSAGE,
  ): void => {
    if (error instanceof PairedActionDroppedError) return;
    const navigation = useNavigationStore.getState();
    const archive = useArchivedContainersStore.getState();
    const archiveCoversNotice = [archive.viewer, archive.overview].some(
      (entry) =>
        entry !== null &&
        !isBotProjectId(entry.workspaceId) &&
        !isCoworkChatTarget(entry.workspaceId),
    );
    if (
      error instanceof WorktreeCreationNoticeError &&
      inlineFailureText(useProjectsStore.getState().worktreeError) ===
        error.message &&
      !navigation.settingsOpen &&
      !useSidebarPageHandoffStore.getState().coversMainShell &&
      !archiveCoversNotice
    )
      return;
    useGitHubStore.getState().addToast(
      error instanceof WorktreeCreationNoticeError ||
        error instanceof PairedEditFailure
        ? error.message
        : message,
      'error',
      undefined,
      sidebarFailureMeta({
        title:
          error instanceof PairedEditFailure
            ? "Couldn't save the change"
            : (title ??
              (error instanceof WorktreeCreationNoticeError
                ? error.title
                : GROUP_CHANGE_FAILURE_TITLE)),
        caught:
          error instanceof WorktreeCreationNoticeError
            ? (error.reason ?? error)
            : error,
      }),
    );
  };
  const pairedOrganize: PairedOrganizeOptions | null =
    pairedApi === null
      ? null
      : {
          api: pairedApi,
          report: (message, error): void =>
            reportSidebarError(new PairedEditFailure(message, error)),
        };
  const reportLateCreateError = (error: unknown): void =>
    reportSidebarError(
      error,
      "Couldn't finish creating the worktree",
      'It may not be ready to use.',
    );
  const runLocalWorktreeCreate = async (
    workspaceId: string,
    groupId: string | undefined,
    options: WorktreeCreateOptions | undefined,
    onRegistered: (worktree: { readonly uuid: string }) => void,
  ): Promise<WorktreeCreateResult | undefined> => {
    const claim = {
      ...(options?.worktreeId === undefined
        ? {}
        : { worktreeId: options.worktreeId }),
      ...(options?.worktreeName === undefined
        ? {}
        : { worktreeName: options.worktreeName }),
    };
    const created = groupId
      ? await useProjectsStore.getState().createWorktree(workspaceId, {
          ...claim,
          sidebarItemGroupId: groupId,
          onRegistered: (worktree): void => {
            model.onSelectWorktree(workspaceId, worktree.uuid);
            onRegistered(worktree);
          },
        })
      : await model.onCreateWorktree(workspaceId, { ...claim, onRegistered });
    if (
      !created &&
      useProjectsStore.getState().pendingWorkspaceRepair?.workspaceId ===
        workspaceId
    )
      return undefined;
    if (!created) {
      const error = inlineFailureText(
        useProjectsStore.getState().worktreeError,
      );
      if (error && summarizeCommandFailure(error).summary !== '')
        throw new WorktreeCreationNoticeError(error);
      throw new WorktreeCreationNoticeError('Try again in a moment.');
    }
    return { status: 'completed', worktreeId: created.id };
  };
  const createLocalWorktree = async (
    workspaceId: string,
    groupId: string | undefined,
    options: WorktreeCreateOptions | undefined,
  ): Promise<WorktreeCreateResult | undefined> => {
    let registered = false;
    let reportRegistered: (result: WorktreeCreateResult) => void = () => {};
    const atRegistration = new Promise<WorktreeCreateResult>((resolve) => {
      reportRegistered = resolve;
    });
    const run = runLocalWorktreeCreate(
      workspaceId,
      groupId,
      options,
      (worktree) => {
        if (registered) return;
        registered = true;
        reportRegistered({ status: 'completed', worktreeId: worktree.uuid });
      },
    );
    const outcome = await Promise.race([atRegistration, run]);
    if (registered) void run.catch(reportLateCreateError);
    return outcome;
  };
  const handleSelect = useCallback(
    (next: SidebarSelection): void => {
      if (snapshot) {
        routeDesktopSidebarSelection(
          next,
          snapshot,
          selectionActions,
          pairedRows,
          leaveCoveringPages,
        );
      } else {
        leaveCoveringPages();
      }
    },
    [pairedRows, selectionActions, snapshot],
  );

  const additionalRows = (
    <>
      {model.setupDialog}
      {model.placeholderRows.length > 0 && (
        <OrgProjectPlaceholderSection>
          {model.placeholderRows.map(
            ({ project, state, progress, unfinished, relationship }) => (
              <OrgProjectPlaceholderRow
                key={project.id}
                project={project}
                state={state}
                progress={progress}
                unfinished={unfinished}
                relationship={relationship}
                onSetup={model.startPlaceholderSetup}
                onCancel={model.cancelPlaceholderSetup}
              />
            ),
          )}
        </OrgProjectPlaceholderSection>
      )}
      <CloudCoworkOfflineRow model={cloudSidebar} />
      <PairedComputerStatusRows
        visibleDeviceIds={pairedDeviceIdsWithVisibleRows}
      />
    </>
  );

  if (!snapshot) {
    const remoteUnavailable =
      remoteMode && remoteSnapshotFailed
        ? describeRemoteHostUnavailable(remoteNotices)
        : null;
    if (remoteUnavailable) {
      return (
        <div
          className="group/section min-h-px px-2 py-2"
          data-testid="sidebar-section-code"
        >
          <Notice
            data-testid="sidebar-remote-host-unavailable"
            intent="attention"
            title={remoteUnavailable.title}
            actionsPlacement="below"
            actions={
              <NoticeButton
                data-testid="sidebar-remote-host-retry"
                onClick={() => {
                  void refresh();
                }}
              >
                Refresh
              </NoticeButton>
            }
          >
            {remoteUnavailable.includesCommand ? (
              <span className={REPLAY_BLOCK_CLASS}>
                {remoteUnavailable.message}
              </span>
            ) : (
              remoteUnavailable.message
            )}
          </Notice>
        </div>
      );
    }
    return <DesktopRailPlaceholder />;
  }
  return (
    <>
      <SidebarSurface
        footerCallout={
          attention.length > 0 ? (
            <DesktopAutoDeleteAttention attention={attention} />
          ) : undefined
        }
        variant="drawer"
        context={scopingContext}
        renderContextEmptyState={() => (
          <SidebarContextEmptyState
            catalogUnavailable={model.catalogUnavailable}
          />
        )}
        additionalRows={additionalRows}
        pendingProjects={pendingProjects}
        unavailableProjects={unavailableProjects}
        linkedPersonalWorkspaceIds={model.linkedPersonalWorkspaceIds}
        pointer="fine"
        chrome="navigation-only"
        scrollOwner="host"
        snapshot={surfaceSnapshot ?? snapshot}
        selection={selection}
        activity={activity}
        projectListRetainedWorkspaceIds={[
          archivedProjectId,
          activePage === 'chat' ? activeChatProjectId : null,
          activePage === 'home' ? homeWorkspaceId : null,
          ...Array.from(model.recentlyAddedProjectIds),
        ]}
        capabilities={capabilities}
        contentState={
          (surfaceSnapshot ?? snapshot).workspaces.length ||
          scopingContext?.kind === 'organization'
            ? 'ready'
            : 'empty'
        }
        chatsSectionRowsLoading={!chatsSectionSettled}
        worktreeDiffStatsStyle={worktreeDiffStatsStyle}
        useWorktreeRowOverrides={useDesktopSidebarRowOverrides}
        getPipelinePopoverEntries={readDesktopPipelinePopoverEntries}
        subscribePipelinePopoverEntries={subscribeDesktopPipelinePopoverEntries}
        onPipelineBadgeClick={openActivityPanel}
        onSelect={handleSelect}
        onWorktreeIntent={(projectId, worktreeId, phase, source): void => {
          if (isPairedComputerId(worktreeId)) return;
          const target = sidebarRowPrefetchTarget(
            projectId,
            worktreeId,
            cloudWorktreeKeys,
          );
          if (target === null) return;
          if (phase === 'start') noteChatIntent(target, source);
          else endChatIntent(target);
        }}
        {...spaceNotificationProps}
        onOpenCreateWorkspaceOverride={(sidebarAnchor) => {
          useNavigationStore
            .getState()
            .openAddWorkspaceModal({ sidebarAnchor });
          return true;
        }}
        onOpenWorkspaceSettingsOverride={(workspaceId, initialTab) => {
          if (isWebCoreScope(workspaceId)) {
            if (
              cloudSidebar.status !== 'online' ||
              !cloudSidebar.rows.workspaces.some(
                (workspace) => workspace.localId === workspaceId,
              )
            )
              return false;
            setCloudSettingsTarget({
              projectId: workspaceId,
              ...(initialTab === undefined ? {} : { initialTab }),
            });
            return true;
          }
          model.onOpenSettings(workspaceId);
          return true;
        }}
        onUpdateWorkspace={async (workspaceId, patch) => {
          if (!isWebCoreScope(workspaceId) || cloudSidebar.status !== 'online')
            throw new Error("Couldn't save the project. Try again.");
          await cloudSidebar.updateProject(workspaceId, patch);
        }}
        onDeleteWorkspace={async (workspaceId) => {
          if (!isWebCoreScope(workspaceId) || cloudSidebar.status !== 'online')
            throw new Error("Couldn't delete the project. Try again.");
          await cloudSidebar.deleteProject(workspaceId);
        }}
        workspaceDangerCopy={(workspaceId) =>
          isWebCoreScope(workspaceId) ? CLOUD_PROJECT_DANGER_COPY : undefined
        }
        onConfirmWorktreeRemovalOverride={(
          workspaceId,
          worktreeId,
          label,
          mode,
        ) => requestRemoval(workspaceId, worktreeId, label, mode ?? 'delete')}
        getBranchGrouping={(workspace) => {
          const project = model.sortedProjects.find(
            (item) => item.id === workspace.localId,
          );
          if (!project || project.type === 'cowork') return undefined;
          const baseBranchByWorktreeId = new Map<
            string,
            string | null | undefined
          >();
          const defaultBranches = new Set<string>();
          for (const worktree of project.worktrees) {
            const key = createDiffStatsKey(project.id, worktree.uuid);
            baseBranchByWorktreeId.set(
              worktree.uuid,
              key in model.baseBranches
                ? model.baseBranches[key]
                : resolveTrackedBaseBranchFallback(project.type, worktree),
            );
            const defaultBranch = model.defaultBranches[key]?.trim();
            if (defaultBranch) defaultBranches.add(defaultBranch);
          }
          const overrideByWorktreeId = new Map<
            string,
            'group' | 'ungroup' | null | undefined
          >();
          const retainedParentByWorktreeId = new Map<
            string,
            string | null | undefined
          >();
          for (const worktree of project.worktrees) {
            retainedParentByWorktreeId.set(
              worktree.uuid,
              worktree.branchGroupingParentWorktreeId,
            );
            overrideByWorktreeId.set(
              worktree.uuid,
              worktree.branchGroupingOverride,
            );
          }
          return {
            defaultBranches,
            groupingEnabled: model.branchGroupingEnabled,
            baseBranchByWorktreeId,
            overrideByWorktreeId,
            retainedParentByWorktreeId,
          };
        }}
        isWorkspacePinned={(workspaceId) => pinnedWorkspaceIds.has(workspaceId)}
        onBranchInfoRequestedOverride={(workspaceId, worktreeId) => {
          if (!isStoreWorktree(workspaceId, worktreeId)) return false;
          setBranchInfoTarget({ workspaceId, worktreeId });
          return true;
        }}
        isWorktreeListed={(workspaceId, worktreeId) =>
          isSnapshotWorktreeListed(model.sortedProjects, {
            workspaceLocalId: workspaceId,
            localId: worktreeId,
            backend: cloudWorktreeKeys.has(`${workspaceId}/${worktreeId}`)
              ? 'cloud'
              : undefined,
          })
        }
        getWorktreeSetupPhase={(workspaceId, worktreeId) => {
          const key = createDiffStatsKey(workspaceId, worktreeId);
          if (model.tearingDownWorktrees.has(key)) return 'running-teardown';
          if (model.setupRunningWorktrees.has(key)) return 'running-setup';
          return undefined;
        }}
        isWorktreeRemovalInProgress={(workspaceId, worktreeId) => {
          const key = createDiffStatsKey(workspaceId, worktreeId);
          return (
            model.archivingWorktrees.has(key) ||
            model.tearingDownWorktrees.has(key)
          );
        }}
        worktreeRetentionDaysFor={(workspaceId) => {
          if (isWebCoreScope(workspaceId))
            return cloudTaskDeletionRetentionDays(workspaceId);
          const project = model.sortedProjects.find(
            (item) => item.id === workspaceId,
          );
          return project && project.type !== 'cowork'
            ? resolveArchiveRetentionDays(
                project.type,
                project.archiveRetentionDays ?? undefined,
              )
            : undefined;
        }}
        isLaunchAvailable={(worktreeId, workspaceId) =>
          launchEntryFor(workspaceId, worktreeId) !== undefined
        }
        isLaunchRunning={(worktreeId, workspaceId) =>
          isLaunchRunning(workspaceId, worktreeId)
        }
        onLaunchWorktree={(workspaceId, worktreeId) => {
          if (isLaunchRunning(workspaceId, worktreeId)) return;
          void launchWorktreeFresh(workspaceId, worktreeId);
        }}
        onWorktreeMenuOpened={(workspaceId, worktreeId) => {
          if (isPairedComputerId(worktreeId)) return;
          void useProjectsStore
            .getState()
            .ensureWorktreeEffective(workspaceId, [worktreeId]);
        }}
        hasRunningScripts={(worktreeId, workspaceId) =>
          stoppableScriptWorktrees.has(worktreeKey(workspaceId, worktreeId))
        }
        onStopRunningScripts={(workspaceId, worktreeId) => {
          void stopWorktreeScripts(workspaceId, worktreeId);
        }}
        renderWorktreeIdSlot={({ workspace, worktree, pinnedSurface }) => {
          const paired = pairedComputerAddress(worktree.localId);
          if (paired !== null) return worktree.displayName ?? paired.localId;
          return contextMenuWorkspaceIds.has(workspace.localId) ? (
            <WorktreeLaunchIdSlot
              projectId={workspace.localId}
              worktreeId={worktree.localId}
              worktreeName={worktree.displayName ?? worktree.localId}
              testId={pinnedTestId('worktree-row-stop-launch', pinnedSurface)}
            />
          ) : undefined;
        }}
        deriveWorktreeRowLabel={({ workspace, worktree }) =>
          contextMenuWorkspaceIds.has(workspace.localId)
            ? rowNamingFor(workspace.localId, worktree.localId).title
            : undefined
        }
        onDispatchPipelineRequested={model.onDispatchPipeline}
        transformWorktreeMenuItems={(
          { workspace, worktree, pinnedSurface },
          incomingItems,
        ) => {
          if (isPairedComputerId(worktree.localId)) {
            const deviceId = pairedComputerAddress(worktree.localId)?.deviceId;
            return deviceId !== undefined && organizing.has(deviceId)
              ? incomingItems.filter(
                  (item) =>
                    PAIRED_ROW_MENU_KEYS.has(item.key) ||
                    item.key.startsWith('sidebar-group-'),
                )
              : [];
          }
          const kept = isWebCoreScope(workspace.localId)
            ? CLOUD_ROW_MENU_KEYS
            : NON_STORE_ROW_MENU_KEYS;
          const items = isStoreWorktree(workspace.localId, worktree.localId)
            ? incomingItems
            : incomingItems.filter((item) => kept.has(item.key));
          const project = model.sortedProjects.find(
            (item) => item.id === workspace.localId,
          );
          if (project?.type !== 'multi-repo' || project.temporary !== true) {
            return items;
          }
          const stored = project.worktrees.find(
            (item) => item.uuid === worktree.localId,
          );
          if (!stored) return items;
          const key = createDiffStatsKey(project.id, stored.uuid);
          const { disabled, tooltip } = getSplitWorkspaceMenuState({
            hasActiveSession: model.activeSessionWorktreeKeys.has(key),
            hasActivePipelines:
              model.pipelineRunningWorktreeKeys.has(key) ||
              model.pipelinePausedWorktreeKeys.has(key),
            isDone: stored.status === 'done',
            isPendingGitSetup: stored.setupPhase === 'git-pending',
            isRunningSetup: model.setupRunningWorktrees.has(key),
          });
          return insertWorktreeMenuItemAfter(
            items,
            {
              key: 'split-workspace',
              label: 'Split project',
              icon: <SplitIcon />,
              onSelect: (): void =>
                model.onSplitTemporaryWorkspace(project.id, stored.uuid),
              disabled,
              tooltip,
              testId: pinnedTestId(
                'worktree-actions-menu-split-workspace',
                pinnedSurface,
              ),
            },
            'add-repository',
          );
        }}
        onSetLabelRequestedOverride={(workspaceId, worktreeId) => {
          if (!isStoreWorktree(workspaceId, worktreeId)) return false;
          setBranchInfoTarget({ workspaceId, worktreeId, labelEdit: true });
          return true;
        }}
        capabilitiesFor={(localId) =>
          isPairedComputerId(localId)
            ? pairedSidebarRowCapabilities(capabilities, {
                organize: organizing.has(
                  pairedComputerAddress(localId)?.deviceId ?? '',
                ),
              })
            : isWebCoreScope(localId)
              ? cloudSidebarRowCapabilities(
                  capabilities,
                  cloudRowKind(localId),
                  {
                    taskDelete:
                      cloudSidebar.status === 'online' &&
                      cloudSidebar.taskDelete,
                    offline: cloudSidebar.status === 'offline',
                  },
                )
              : nonStoreWorktreeIds.has(localId)
                ? {
                    ...capabilities,
                    worktreeReordering: false,
                    itemGrouping: false,
                  }
                : capabilities
        }
        pairedItemGroupCommandsFor={(workspaceId, computerId) => {
          const authority = authorityOfId(computerId);
          return pairedOrganize !== null &&
            authority?.kind === 'paired-computer' &&
            organizing.has(authority.deviceId)
            ? pairedListGroupCommands(
                workspaceId,
                authority.deviceId,
                pairedOrganize,
                groupEditingDeviceIds.includes(authority.deviceId),
              )
            : undefined;
        }}
        itemGroupCommandsFor={(workspaceId) => {
          const project = model.sortedProjects.find(
            (project) => project.id === workspaceId,
          );
          if (!project || project.type === 'cowork') return undefined;
          const scope = { workspaceLocalId: workspaceId };
          const store = useSidebarItemGroupsStore.getState();
          const report = (error: unknown): false => {
            useGitHubStore.getState().addToast(
              GROUP_CHANGE_FAILURE_MESSAGE,
              'error',
              undefined,
              sidebarFailureMeta({
                title: GROUP_CHANGE_FAILURE_TITLE,
                caught: error,
              }),
            );
            return false;
          };
          return {
            create: (itemId): ReturnType<typeof store.create> =>
              store.create({ scope, itemId }),
            update: (groupId, patch): Promise<void | false> =>
              store.update({ scope, groupId, ...patch }).catch(report),
            ungroup: (groupId): void => {
              void store.ungroup({ scope, groupId }).catch(report);
            },
            moveItem: (itemId, drop): void => {
              const latest = useProjectsStore
                .getState()
                .projects.find((project) => project.id === workspaceId);
              if (
                !drop.membershipOnly &&
                latest &&
                latest.type !== 'cowork' &&
                latest.worktrees.find((row) => row.uuid === itemId)?.pinned
              ) {
                const pins = latest.worktrees.filter(
                  (row) => row.pinned && !row.hidden,
                );
                const remainder = pins.filter((row) => row.uuid !== itemId);
                const index = drop.before
                  ? remainder.findIndex((row) => row.uuid === drop.before)
                  : drop.after
                    ? remainder.findIndex((row) => row.uuid === drop.after) + 1
                    : -1;
                const target = index >= 0 ? pins[index]?.uuid : undefined;
                if (target)
                  void useProjectsStore
                    .getState()
                    .reorderWorktrees(workspaceId, itemId, target)
                    .catch(report);
                return;
              }
              void store
                .moveItem(
                  {
                    scope,
                    itemId,
                    groupId: drop.groupId,
                    ...(drop.before
                      ? { before: drop.before }
                      : drop.after
                        ? { after: drop.after }
                        : {}),
                  },
                  drop.membershipOnly,
                )
                .catch(report);
            },
            moveGroup: (groupId, drop): void => {
              void store
                .moveGroup({
                  scope,
                  groupId,
                  ...(drop.before
                    ? { before: drop.before }
                    : drop.after
                      ? { after: drop.after }
                      : {}),
                })
                .catch(report);
            },
          };
        }}
        onGroupError={(_workspaceId, error): void => reportSidebarError(error)}
        onCreateWorktree={(workspaceId, groupId, options) => {
          if (isWebCoreScope(workspaceId))
            return cloudSidebar.status === 'online'
              ? cloudSidebar
                  .createTask(workspaceId)
                  .catch(rejectAsCreateFailure(CLOUD_CREATE_FAILED))
              : Promise.reject(
                  new WorktreeCreationNoticeError(
                    'Cloud chats are offline.',
                    CLOUD_CREATE_FAILED,
                  ),
                );
          return createLocalWorktree(workspaceId, groupId, options).catch(
            rejectAsCreateFailure(),
          );
        }}
        onCreateBranchWorktree={model.onCreateBranchWorktree}
        onArchiveWorktree={(workspaceId, worktreeId, mode) => {
          if (isWebCoreScope(workspaceId)) {
            setCloudRemoval(mode === 'delete' ? 'delete' : 'archive');
            return mode === 'delete'
              ? deleteCloudTask(workspaceId, worktreeId)
              : archiveCloudTask(workspaceId, worktreeId);
          }
          model.onArchiveWorktree(workspaceId, worktreeId);
          return undefined;
        }}
        removalFailedMessage={
          cloudRemoval === 'delete'
            ? CLOUD_TASK_DELETE_FAILED
            : CLOUD_TASK_ARCHIVE_FAILED
        }
        onRemoveWorktreeInBatch={removeDesktopWorktreeInBatch}
        getWorktreeBatchRemovalFacts={worktreeBatchRemovalFacts}
        worktreeBatchBranchChoice
        onWorktreeBatchRemovalStateChange={setBatchRemovalState}
        onRemoveWorkEntryInBatch={removeDesktopWorkEntryInBatch}
        onArchiveStandaloneChat={archiveDesktopStandaloneChat}
        getWorkEntryBatchRemovalFacts={desktopWorkEntryBatchRemovalFacts}
        getWorkEntryBulkState={desktopWorkEntryBulkState}
        onSetWorkEntryPinned={setDesktopWorkEntryPinned}
        onSetWorkEntryStatus={setDesktopWorkEntryStatus}
        workEntryRetentionDaysFor={(workspaceId) =>
          resolveArchiveRetentionDays(
            'cowork',
            model.sortedProjects.find((project) => project.id === workspaceId)
              ?.archiveRetentionDays ?? undefined,
          )
        }
        onWorkEntryBatchRemovalStateChange={setWorkEntryBatchState}
        onUpdateWorktree={(workspaceId, worktreeId, patch) => {
          if (isPairedComputerId(worktreeId)) {
            if (pairedOrganize !== null)
              setPairedWorktreeFlags(
                workspaceId,
                worktreeId,
                { pinned: patch.pinned, hidden: patch.hidden },
                pairedOrganize,
              );
            return;
          }
          if (patch.hidden !== undefined) {
            model.onSetWorktreeHidden(workspaceId, worktreeId, patch.hidden);
          }
          if (patch.pinned !== undefined) {
            void useProjectsStore
              .getState()
              .setWorktreePinned(workspaceId, worktreeId, patch.pinned);
          }
        }}
        chatsRowStatusPlacement={earlyAccess ? 'leading' : 'trailing'}
        hideWorkspaceCounts={earlyAccess}
        worktreeRowGap={earlyAccess ? 'hairline' : undefined}
        compactWorktreeHoverActions={earlyAccess}
        sentenceCaseMenuLabels={earlyAccess}
        worktreeHoverPreview={earlyAccess}
        onRenderedWorktreeKeysChange={setRenderedWorktreeKeys}
        workspaceNameTogglesCollapse
        renderProjectsBand={(header) => (
          <StickyWorkspaceControls workspaceHeader={header} />
        )}
        onReorderWorkspaces={(activeId, overId) =>
          routeSidebarReorder(activeId, overId, {
            local: model.onReorderProjects,
            ...(cloudSidebar.status === 'online'
              ? {
                  cloud: (active: string, over: string): void =>
                    cloudSidebar.reorder(
                      active,
                      over,
                      cloudSidebar.rows.workspaces
                        .filter((workspace) =>
                          snapshotWorkspaceMatchesContext(
                            workspace,
                            scopingContext,
                          ),
                        )
                        .map((workspace) => workspace.localId),
                    ),
                }
              : {}),
          })
        }
        onReorderWorktrees={model.onReorderWorktrees}
        branchGroupingEnabled={model.branchGroupingEnabled}
        onSetBranchGroupingOverride={model.onSetBranchGroupingOverride}
        getSplitPrEligibilityInputs={(workspaceId, worktreeId) => {
          const workspace = model.sortedProjects.find(
            (item) => item.id === workspaceId,
          );
          const inputs = deriveSplitPrEligibilityInputs({
            prStatus: splitPrStores.getPrStatus(workspaceId, worktreeId),
            diffStats: splitPrStores.getDiffStats(workspaceId, worktreeId),
            splitPrEnabled,
            thresholdLines: splitPrThresholdLines,
            isSingleRepo: workspace?.type === 'single-repo',
          });
          return { ...inputs, prState: knownPrState(inputs.prState) };
        }}
        getSplitPrBlockers={(workspaceId, worktreeId) => {
          const workspace = model.sortedProjects.find(
            (item) => item.id === workspaceId,
          );
          return gatherSplitPrReadinessInputs(
            workspaceId,
            worktreeId,
            workspace?.type === 'single-repo',
            splitPrStores,
          ).blockers.map((blocker) => SPLIT_PR_BLOCKER_COPY[blocker]);
        }}
        onSplitPrRequested={(workspaceId, worktreeId) => {
          model.onSelectWorktree(workspaceId, worktreeId);
          useActivityStore
            .getState()
            .openSplitPreflight(workspaceId, worktreeId);
        }}
        isAddRepositoryAvailable={() => true}
        onMoveWorkspaceToOrganizationRequested={openMoveToOrganizationModal}
        onShareWorktreeRequested={openLiveShareDialog}
        sharedWithYouSection={<DesktopLiveShareSharedWithYou />}
        botsSection={desktopBots?.section}
        isWorkspaceMoveToOrganizationAvailable={canMoveToOrganization}
        hasActiveWorktreeSession={(workspaceId, worktreeId) =>
          model.activeSessionWorktreeKeys.has(`${workspaceId}/${worktreeId}`)
        }
        isDirectRemovalAvailable={(workspaceId, worktreeId) => {
          const key = createDiffStatsKey(workspaceId, worktreeId);
          if (model.archivingWorktrees?.has(key)) return false;
          const project = model.sortedProjects.find(
            (item) => item.id === workspaceId,
          );
          if (!project || project.type === 'cowork') return false;
          const worktree = project.worktrees.find(
            (item) => item.uuid === worktreeId,
          );
          if (!worktree) return false;
          const git = useProjectsStore.getState();
          return canShowStandaloneDeleteButton({
            isDone: worktree.status === 'done',
            isPendingGitSetup: worktree.setupPhase === 'git-pending',
            isRunningSetup: model.setupRunningWorktrees.has(key),
            isTearingDown: model.tearingDownWorktrees.has(key),
            stats: git.diffStats[key],
            hasUncommittedChanges: git.uncommittedChanges[key],
            hasCommitsAhead: git.commitsAhead[key],
            hasUnpushedCommits: git.hasUnpushedCommits[key],
            isFreshWorktree: isWorktreeFresh(worktree.createdAt),
          });
        }}
        isWorkspaceContextMenuAvailable={(workspaceId) =>
          contextMenuWorkspaceIds.has(workspaceId)
        }
        renderWorkspaceContextMenuItems={({ workspace, close }) => {
          const project = model.sortedProjects.find(
            (item) => item.id === workspace.localId,
          );
          if (!project || project.type === 'cowork') return null;
          const createWorktreeDisabled =
            project.type === 'multi-repo' && project.repos.length === 0;
          return (
            <>
              <ActionMenuRowStyle>
                <SidebarPinMenuItem
                  testId="workspace-toggle-pin-menu-item"
                  pinned={project.pinned === true}
                  onToggle={(pinned): void => {
                    close();
                    void useProjectsStore
                      .getState()
                      .setWorkspacePinned(project.id, pinned);
                  }}
                />
                <MenuItem
                  data-testid="workspace-new-task-menu-item"
                  disabled={createWorktreeDisabled}
                  title={createWorktreeDisabled ? 'Add repos first' : undefined}
                  onClick={(): void => {
                    if (createWorktreeDisabled) return;
                    close();
                    void model.onCreateWorktree(project.id);
                  }}
                >
                  <MenuItemIcon>
                    <AssignmentAddIcon />
                  </MenuItemIcon>
                  <span className="truncate">New task</span>
                </MenuItem>
                <MenuItem
                  data-testid="workspace-settings-menu-item"
                  onClick={(): void => {
                    close();
                    model.onOpenSettings(project.id);
                  }}
                >
                  <MenuItemIcon>
                    <SettingsIcon />
                  </MenuItemIcon>
                  <span className="truncate">Project settings</span>
                </MenuItem>
                <MenuItem
                  data-testid="workspace-import-session-menu-item"
                  onClick={(): void => {
                    close();
                    useCloudConnectGateStore
                      .getState()
                      .requestConnect({}, () => {
                        openImportSessionModal(project.id);
                      });
                  }}
                >
                  <MenuItemIcon>
                    <DownloadIcon />
                  </MenuItemIcon>
                  <span className="truncate">Import session…</span>
                </MenuItem>
                {workspaceMoveToOrganization &&
                canMoveToOrganization(project.id) ? (
                  <MenuItem
                    data-testid="workspace-move-to-organization-menu-item"
                    onClick={(): void => {
                      close();
                      openMoveToOrganizationModal(project.id);
                    }}
                  >
                    <MenuItemIcon>
                      <BuildingIcon size="xl" />
                    </MenuItemIcon>
                    <span className="truncate">Move to org…</span>
                  </MenuItem>
                ) : null}
                {projectIdentityAvailable === true &&
                canLinkCloudProject(project.id) ? (
                  <MenuItem
                    data-testid="workspace-link-cloud-project-menu-item"
                    onClick={(): void => {
                      close();
                      void openLinkCloudProjectModal(project.id);
                    }}
                  >
                    <MenuItemIcon>
                      <LinkIcon size="xl" />
                    </MenuItemIcon>
                    <span className="truncate">Link to cloud…</span>
                  </MenuItem>
                ) : null}
                <DesktopBotsProjectUnpinMenuItems
                  projectId={project.id}
                  onSelect={(item): void => {
                    if (item.disabled === true || !item.onSelect) return;
                    close();
                    item.onSelect();
                  }}
                />
              </ActionMenuRowStyle>
              <SidebarSortMenuItems
                mode={project.itemSortMode}
                testIdPrefix="workspace-item-sort"
                label="Sort tasks by"
                onSelect={(mode): void => {
                  close();
                  void useProjectsStore
                    .getState()
                    .setWorkspaceItemSortMode(project.id, mode);
                }}
              />
            </>
          );
        }}
        onAddRepositoryRequested={model.onAddRepoToWorktreeAdhoc}
        onCreateChatsSectionChat={() => {
          openNewCoworkTaskFromSidebar(
            defaultCoworkWorkspaceIdForContext(scopingContext),
            { pending: chatsWorkspaceState.pending },
          );
        }}
        sections={desktopSidebarSectionsStore}
        projectRecencyMs={model.projectRecencyMs}
        isProjectPinned={model.isProjectPinned}
        onImportSession={importSession}
        onShareChatsTemplate={shareChatsTemplate}
        workspacesSectionCollapsible
        addWorkspaceRevealed={model.hiddenWorkspaceIds.length > 0}
        addWorkspaceButtonDataAttrs={{
          'data-onboarding-anchor': 'workspace-add',
        }}
        renderProjectCreationMenuItems={(closeMenu) => (
          <SidebarProjectCreationMenuItems
            organizationId={
              scopingContext?.kind === 'organization'
                ? scopingContext.organizationId
                : null
            }
            projects={model.sortedProjects}
            closeMenu={closeMenu}
          />
        )}
        chatsSectionPending={chatsWorkspaceState.pending}
        renderChatsSectionRows={({ collapsed, workEntryMultiSelect }) => (
          <DesktopChatsSectionRows
            item={chatsWorkspace}
            collapsed={collapsed}
            workEntryMultiSelect={workEntryMultiSelect}
            hoistedPinnedChats={hoistedPinnedChats}
            selectedHoistedChat={selectedHoistedChat}
            pinnedChatsContextKey={pinnedChatsContextKey}
          />
        )}
        chatsSectionHasSelectedRow={chatsSectionHasSelectedRow}
        chatsSectionEmpty={
          (chatsWorkspace?.workEntryCount ?? 0) === 0 &&
          hoistedPinnedChats.length === 0
        }
        renderCoworkWorkspace={({ workspace, workEntryMultiSelect }) => {
          const item = model.sortedProjects.find(
            (project) => project.id === workspace.localId,
          );
          return item?.type === 'cowork' ? (
            <SidebarCoworkWorkspaceRow
              item={item}
              workEntryMultiSelect={workEntryMultiSelect}
              excludePinnedChats={chatsSectionShown}
              disableDrag={
                !canDragSidebarRow(model.projectSortMode, item.pinned === true)
              }
              isTourAnchor={
                model.visibleProjects.find(
                  (project) => project.type === 'cowork',
                )?.id === item.id
              }
              onMoveToOrganizationRequested={
                workspaceMoveToOrganization && canMoveToOrganization(item.id)
                  ? openMoveToOrganizationModal
                  : undefined
              }
            />
          ) : null;
        }}
        archivedCount={(workspaceId) =>
          desktopArchivedCount(model.sortedProjects, workspaceId)
        }
        renderArchivedSection={(workspaceId, { hiddenWorktreeCount }) =>
          isPairedComputerId(workspaceId) ? null : isWebCoreScope(
              workspaceId,
            ) ? (
            <CloudArchivedNavLink
              projectId={workspaceId}
              hiddenCount={hiddenWorktreeCount}
            />
          ) : (
            <DesktopArchivedNavLink
              workspaceId={workspaceId}
              fallbackCount={
                desktopArchivedCount(model.sortedProjects, workspaceId) ?? 0
              }
              hiddenCount={hiddenWorktreeCount}
            />
          )
        }
        hiddenWorktreesPlacement={(workspaceId) =>
          isPairedComputerId(workspaceId) ? 'inline' : 'more'
        }
        pendingRevealTarget={
          pendingReveal
            ? {
                workspaceLocalId: pendingReveal.projectId,
                worktreeLocalId: pendingReveal.worktreeId,
              }
            : null
        }
        onWorktreeRowElement={(workspaceId, worktreeId, element) => {
          if (
            element &&
            pendingReveal?.projectId === workspaceId &&
            pendingReveal.worktreeId === worktreeId
          ) {
            useProjectsStore.getState().clearPendingScrollToWorktree();
          }
        }}
        testIds={testIds}
      />
      {branchInfoTarget &&
        branchInfoProject &&
        branchInfoProject.type !== 'cowork' &&
        branchInfoWorktree &&
        branchInfoKey && (
          <WorktreeBranchInfoDialog
            open
            worktree={branchInfoWorktree}
            projectId={branchInfoProject.id}
            isMultiRepo={branchInfoProject.type === 'multi-repo'}
            repoBranches={branchInfoFacts?.repoBranches}
            configRepos={
              branchInfoProject.type === 'multi-repo'
                ? branchInfoProject.repos
                : undefined
            }
            hasBranchBeenPushed={branchInfoFacts?.hasBranchBeenPushed}
            baseBranch={
              branchInfoProject.type === 'multi-repo'
                ? undefined
                : model.baseBranches[branchInfoKey]
            }
            baseBranchExistsLocally={
              branchInfoProject.type === 'multi-repo'
                ? undefined
                : branchInfoFacts?.baseBranchExistsLocally
            }
            baseBranchExistsInRemote={
              branchInfoProject.type === 'multi-repo'
                ? undefined
                : branchInfoFacts?.baseBranchExistsInRemote
            }
            branchMutationsDisabled={
              branchInfoWorktree.setupPhase === 'git-pending' ||
              model.setupRunningWorktrees.has(branchInfoKey)
            }
            onAddRepoToWorktree={(worktreeId, repoId): void | Promise<void> =>
              model.onAddRepoToWorktree(
                branchInfoProject.id,
                worktreeId,
                repoId,
              )
            }
            onRemoveRepoFromWorktree={(
              worktreeId,
              repoId,
            ): void | Promise<void> =>
              model.onRemoveRepoFromWorktree(
                branchInfoProject.id,
                worktreeId,
                repoId,
              )
            }
            onClose={(): void => setBranchInfoTarget(null)}
            pendingLabelEdit={branchInfoTarget.labelEdit === true}
            onPendingLabelEditConsumed={(): void =>
              setBranchInfoTarget((current) =>
                current ? { ...current, labelEdit: false } : current,
              )
            }
          />
        )}
      {cloudSettingsTarget !== null && (
        <CloudProjectSettingsHost
          key={cloudSettingsTarget.projectId}
          target={cloudSettingsTarget}
          sidebar={cloudSidebar}
          onClose={(): void => setCloudSettingsTarget(null)}
        />
      )}
      <DesktopMoveToOrganizationDialog />
      <DesktopLiveShareDialog />
      <DesktopLinkCloudProjectDialog />
      {removalConfirm && removalConfirmInputs && (
        <WorktreeRemovalConfirmDialog
          target={removalConfirm.target}
          labels={getWorktreeDeleteLabels(
            removalConfirm.mode,
            removalConfirmInputs.retentionDays,
            removalConfirm.target.branchName,
            removalConfirmInputs.worktree.healthIssue?.code ===
              'missing-worktree-path',
          )}
          hasLocalWork={removalConfirmInputs.hasLocalWork}
          hasLineChanges={removalConfirmInputs.hasLineChanges}
          stats={removalConfirmInputs.stats}
          archiveInProgress={removalConfirmInputs.archiveInProgress}
          blocked={
            removalConfirmInputs.deleteAction === 'disabled' ||
            removalConfirmInputs.splitLocked ||
            !removalIdentityMatches
          }
          onCancel={(): void => setRemovalConfirm(null)}
          onConfirm={(deleteBranch): void => {
            const { target, mode } = removalConfirm;
            setRemovalConfirm(null);
            model.onArchiveWorktree(target.workspaceId, target.worktreeId, {
              deleteBranch,
              expectedBranchName: target.branchName,
              ...(mode === 'archive' ? { lockAfterArchive: true } : {}),
              ...(mode === 'delete'
                ? { deleteWithoutRetentionIfMissing: true }
                : {}),
            });
          }}
        />
      )}
    </>
  );
}
