import {
  useSidebarOrgProjectPlaceholders,
  type SidebarOrgProjectPlaceholder,
} from './useSidebarOrgProjectPlaceholders';
import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  type CoworkWorkEntryMeta,
  type SidebarItem,
  type SidebarSortMode,
  type WorkspaceContext,
} from '@canopy/desktop-shared/types';
import type { WorktreeUiStatus } from '@/lib/worktree-status';
import {
  useProjectsStore,
  type ArchiveWorktreeOptions,
  type CreateWorktreeOptions,
} from '@/stores/projectsStore';
import { useChatStore } from '@/stores/chatStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useActivityStore } from '@/stores/activityStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useScriptsStore } from '@/stores/scriptsStore';
import {
  indexActiveScriptRuns,
  worktreesWithActiveRun,
} from '@/components/worktree/worktree-launch';
import { useBranchGroupingPreferenceStore } from '@/stores/branchGroupingPreferenceStore';
import { useLinkedPersonalWorkspacesStore } from '@/stores/linkedPersonalWorkspacesStore';
import {
  isListedChatProject,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  resolveSidebarSortMode,
  workEntryRecencyMs,
  workspaceRecencyMs,
} from '@/lib/sidebar-ordering';
import {
  desktopSidebarSectionsStore,
  useDesktopSidebarSections,
} from '@/stores/sidebarSectionsStore';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarProjects } from './sidebar-projects';
import { useSidebarScopingContext } from './useSidebarScopingContext';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { prepareBranchFromWorktree } from '@/lib/prepareBranchFromWorktree';
import { beginPendingWorktreeTabFork } from '@/stores/chat/pending-worktree-tab-forks';
import {
  buildWorktreeStatusMap,
  partitionSidebarWorkspaces,
} from './sidebarWorkspacesDerivation';
import { useChatBadgeKeys } from './useChatBadgeKeys';
import { parseBackgroundTaskCounts } from './chatBadgeKeys';
import { useLiveTaskSnapshots } from '@/hooks/useBackgroundTaskCounts';
import { addPlanExploreOriginWorktreeKeys } from '@/lib/planExploreWorktreeKeys';
import { refreshPrivateMemoryRows } from '@/lib/privateMemory';

export interface SidebarWorkspacesModel {
  setupDialog?: ReactNode;
  placeholderRows: SidebarOrgProjectPlaceholder[];
  catalogUnavailable: boolean;
  linkedPersonalWorkspaceIds: readonly string[];
  startPlaceholderSetup: (
    projectId: string,
    restoreFocusTarget?: HTMLElement | null,
  ) => Promise<void>;
  cancelPlaceholderSetup: (projectId: string) => Promise<void>;
  scopingContext: WorkspaceContext | undefined;
  sortedProjects: SidebarItem[];
  visibleProjects: SidebarItem[];
  hiddenProjects: SidebarItem[];
  hiddenWorkspaceIds: string[];
  recentlyAddedProjectIds: ReadonlySet<string>;
  worktreeStatusMap: Map<string, WorktreeUiStatus>;

  projectSortMode: SidebarSortMode;
  onSetProjectSortMode: (mode: SidebarSortMode) => void;
  projectRecencyMs: (workspaceId: string) => number | undefined;
  isProjectPinned: (workspaceId: string) => boolean;
  onToggleWorkspacePinned: (workspaceId: string, pinned: boolean) => void;
  onSetWorkspaceItemSortMode: (
    workspaceId: string,
    mode: SidebarSortMode,
  ) => void;
  onToggleWorktreePinned: (
    projectId: string,
    worktreeId: string,
    pinned: boolean,
  ) => void;

  baseBranches: Record<string, string | null>;
  defaultBranches: Record<string, string | null>;
  branchGroupingEnabled: boolean;
  selectedWorktreeKey: string | null;
  streamingWorktreeKeys: Set<string>;
  backgroundTaskCounts: ReadonlyMap<string, number>;
  activeSessionWorktreeKeys: Set<string>;
  awaitingApprovalKeys: Set<string>;
  pendingQuestionWorktreeKeys: Set<string>;
  toolApprovalWorktreeKeys: Set<string>;
  unreadWorktreeKeys: Set<string>;
  setupRunningWorktrees: Set<string>;
  runRunningWorktrees: Set<string>;
  tearingDownWorktrees: Set<string>;
  archivingWorktrees: Set<string>;
  pipelineRunningWorktreeKeys: Set<string>;
  unseenPipelineWorktreeKeys: Set<string>;
  unseenFailedPipelineWorktreeKeys: Set<string>;
  pipelinePausedWorktreeKeys: Set<string>;

  onSelectWorktree: (projectId: string, worktreeId: string) => void;
  onToggleCollapsed: (projectId: string) => void;
  onCreateWorktree: (
    projectId: string,
    options?: Pick<
      CreateWorktreeOptions,
      'worktreeId' | 'worktreeName' | 'onRegistered'
    >,
  ) => ReturnType<
    ReturnType<typeof useProjectsStore.getState>['createWorktree']
  >;
  onCreateBranchWorktree: (projectId: string, worktreeId: string) => void;
  onReorderProjects: (activeId: string, overId: string) => void;
  onReorderWorktrees: (
    projectId: string,
    activeWorktreeId: string,
    overWorktreeId: string,
  ) => void;
  onSetBranchGroupingOverride: (
    projectId: string,
    worktreeId: string,
    override: 'group' | 'ungroup' | null,
  ) => Promise<void>;
  onArchiveWorktree: (
    projectId: string,
    worktreeId: string,
    options?: ArchiveWorktreeOptions,
  ) => void;
  onAddRepoToWorktree: (
    workspaceId: string,
    worktreeId: string,
    repoId: string,
  ) => void | Promise<void>;
  onRemoveRepoFromWorktree: (
    workspaceId: string,
    worktreeId: string,
    repoId: string,
  ) => void | Promise<void>;
  onSetWorktreeHidden: (
    projectId: string,
    worktreeId: string,
    nextHidden: boolean,
  ) => void;
  onOpenSettings: (workspaceId: string) => void;
  onDispatchPipeline: (projectId: string, worktreeId: string) => void;
  onAddRepoToWorktreeAdhoc: (projectId: string, worktreeId: string) => void;
  onSplitTemporaryWorkspace: (projectId: string, worktreeId: string) => void;
  onOpenDriftDetails: (projectId: string, worktreeId: string) => void;
}

export function useSidebarWorkspaces(): SidebarWorkspacesModel {
  const projects = useSidebarProjects();
  const hiddenWorkspaceIds = useProjectsStore(
    (state) => state.hiddenWorkspaceIds,
  );
  const baseBranches = useProjectsStore((state) => state.baseBranches);
  const defaultBranches = useProjectsStore((state) => state.defaultBranches);
  const tearingDownWorktrees = useProjectsStore(
    (state) => state.tearingDownWorktrees,
  );
  const archivingWorktrees = useProjectsStore(
    (state) => state.archivingWorktrees,
  );
  const toggleCollapsed = useProjectsStore((state) => state.toggleCollapsed);
  const createWorktree = useProjectsStore((state) => state.createWorktree);
  const reorderProjects = useProjectsStore((state) => state.reorderProjects);
  const reorderWorktrees = useProjectsStore((state) => state.reorderWorktrees);
  const setWorktreePinned = useProjectsStore(
    (state) => state.setWorktreePinned,
  );
  const setWorkspacePinned = useProjectsStore(
    (state) => state.setWorkspacePinned,
  );
  const setWorkspaceItemSortMode = useProjectsStore(
    (state) => state.setWorkspaceItemSortMode,
  );
  const projectSortMode = useDesktopSidebarSections((state) =>
    resolveSidebarSortMode(state.rendered.sort.projects),
  );
  const sidebarEntriesByProject = useStandaloneChatStore(
    (state) => state.sidebarEntriesByProject,
  );
  const activeChatProjectId = useStandaloneChatStore(
    (state) => state.activeChatProjectId,
  );
  const activeChatWorkEntries = useStandaloneChatStore(
    (state) => state.workEntries,
  );
  const chatProjectsLoaded = useStandaloneChatStore(
    (state) => state.chatProjectsLoaded,
  );
  const loadChatProjects = useStandaloneChatStore(
    (state) => state.loadChatProjects,
  );
  useEffect(() => {
    return window.api?.onWorkspacePrivateMemoryChanged?.(() => {
      void refreshPrivateMemoryRows().catch(() => {});
    });
  }, []);
  const chatInitialized = useStandaloneChatStore((state) => state.initialized);
  const refreshWorkEntries = useStandaloneChatStore(
    (state) => state.refreshWorkEntries,
  );
  useEffect(() => {
    if (chatProjectsLoaded) return;
    void loadChatProjects().catch(() => {});
  }, [chatProjectsLoaded, loadChatProjects]);
  useEffect(() => {
    if (!chatProjectsLoaded || chatInitialized) return;
    const { chatProjects } = useStandaloneChatStore.getState();
    if (
      !isWebCoreScope(activeChatProjectId) &&
      !isListedChatProject(chatProjects, activeChatProjectId)
    )
      return;
    void refreshWorkEntries(activeChatProjectId).catch(() => {});
  }, [
    activeChatProjectId,
    chatProjectsLoaded,
    chatInitialized,
    refreshWorkEntries,
  ]);

  const addRepoToWorktree = useProjectsStore(
    (state) => state.addRepoToWorktree,
  );
  const removeRepoFromWorktree = useProjectsStore(
    (state) => state.removeRepoFromWorktree,
  );
  const setWorktreeHidden = useProjectsStore(
    (state) => state.setWorktreeHidden,
  );
  const setWorktreeBranchGroupingOverride = useProjectsStore(
    (state) => state.setWorktreeBranchGroupingOverride,
  );
  const recentlyAddedProjectIds = useProjectsStore(
    (state) => state.recentlyAddedProjectIds,
  );

  const branchGroupingEnabled = useBranchGroupingPreferenceStore(
    (state) => state.enabled,
  );

  const openWorkspaceSettings = useNavigationStore(
    (state) => state.openWorkspaceSettings,
  );
  const navigate = useNavigationStore((state) => state.navigate);
  const requestDispatchPipeline = useNavigationStore(
    (state) => state.requestDispatchPipeline,
  );
  const requestAddRepoAdhoc = useNavigationStore(
    (state) => state.requestAddRepoAdhoc,
  );
  const requestSplitWorkspace = useNavigationStore(
    (state) => state.requestSplitWorkspace,
  );
  const requestDriftDetails = useNavigationStore(
    (state) => state.requestDriftDetails,
  );
  const requestArchiveWorktree = useNavigationStore(
    (state) => state.requestArchiveWorktree,
  );
  const onMainPage = useNavigationStore((state) => state.activePage === 'main');

  const selectedWorktree = useChatStore((state) => state.selectedWorktree);
  const selectWorktree = useChatStore((state) => state.selectWorktree);
  const unreadWorktreeKeys = useChatSidebarStore(
    (state) => state.unreadWorktreeKeys,
  );

  const runningExecutionsByWorktree = usePipelineRunsStore(
    (state) => state.runningExecutionsByWorktree,
  );
  const pausedExecutionsByWorktree = usePipelineRunsStore(
    (state) => state.pausedExecutionsByWorktree,
  );
  const unseenPipelineWorktreeKeys = usePipelineRunsStore(
    (state) => state.unseenPipelineWorktreeKeys,
  );
  const unseenFailedPipelineWorktreeKeys = usePipelineRunsStore(
    (state) => state.unseenFailedPipelineWorktreeKeys,
  );

  const activeScriptRuns = useScriptsStore(
    useShallow((state) => indexActiveScriptRuns(state.runs)),
  );
  const trackedPlans = useActivityStore((state) => state.trackedPlans);

  const selectedWorktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;
  const visibleSelectedWorktreeKey = onMainPage ? selectedWorktreeKey : null;

  const badgeKeys = useChatBadgeKeys();

  const streamingWorktreeKeys = useMemo(() => {
    const streamingKeys = badgeKeys.streaming
      ? badgeKeys.streaming.split(',')
      : [];
    return addPlanExploreOriginWorktreeKeys(streamingKeys, trackedPlans);
  }, [badgeKeys.streaming, trackedPlans]);
  const backgroundTaskCounts = useMemo(
    () => parseBackgroundTaskCounts(badgeKeys.background),
    [badgeKeys.background],
  );

  const activeSessionWorktreeKeys = useMemo(() => {
    const activeKeys = badgeKeys.active ? badgeKeys.active.split(',') : [];
    return addPlanExploreOriginWorktreeKeys(activeKeys, trackedPlans);
  }, [badgeKeys.active, trackedPlans]);
  const awaitingApprovalKeys = useMemo(
    () => new Set(badgeKeys.awaiting ? badgeKeys.awaiting.split(',') : []),
    [badgeKeys.awaiting],
  );
  const pendingQuestionWorktreeKeys = useMemo(
    () => new Set(badgeKeys.question ? badgeKeys.question.split(',') : []),
    [badgeKeys.question],
  );
  const toolApprovalWorktreeKeys = useMemo(
    () =>
      new Set(badgeKeys.toolApproval ? badgeKeys.toolApproval.split(',') : []),
    [badgeKeys.toolApproval],
  );

  const pipelineRunningWorktreeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const [key, ids] of Object.entries(runningExecutionsByWorktree)) {
      if (ids.size > 0) keys.add(key);
    }
    return keys;
  }, [runningExecutionsByWorktree]);

  const pipelinePausedWorktreeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const [key, ids] of Object.entries(pausedExecutionsByWorktree)) {
      if (ids.size > 0) keys.add(key);
    }
    return keys;
  }, [pausedExecutionsByWorktree]);

  const setupRunningWorktrees = useMemo(() => {
    const keys = worktreesWithActiveRun(activeScriptRuns, 'setup');
    tearingDownWorktrees.forEach((worktreeKey) => keys.delete(worktreeKey));
    return keys;
  }, [activeScriptRuns, tearingDownWorktrees]);

  const runRunningWorktrees = useMemo(
    () => worktreesWithActiveRun(activeScriptRuns, 'launch'),
    [activeScriptRuns],
  );

  const scopingContext = useSidebarScopingContext();
  const {
    setupDialog,
    placeholderRows,
    catalogUnavailable,
    linkedPersonalWorkspaceIds,
    linkedProjectIds,
    linksResolvedOrganizationId,
    startPlaceholderSetup,
    cancelPlaceholderSetup,
  } = useSidebarOrgProjectPlaceholders(projects, scopingContext);
  useEffect(() => {
    useLinkedPersonalWorkspacesStore
      .getState()
      .setIds(
        linkedPersonalWorkspaceIds,
        scopingContext?.kind === 'organization'
          ? scopingContext.organizationId
          : null,
      );
  }, [linkedPersonalWorkspaceIds, scopingContext]);
  useEffect(() => {
    useLinkedPersonalWorkspacesStore
      .getState()
      .setProjectIds(linkedProjectIds, linksResolvedOrganizationId);
  }, [linkedProjectIds, linksResolvedOrganizationId]);
  const coworkRecencyOverrides = useMemo((): ReadonlyMap<string, number> => {
    const overrides = new Map<string, number>();
    const record = (
      workspaceId: string,
      entries: readonly CoworkWorkEntryMeta[],
    ): void => {
      let latest: number | undefined;
      for (const entry of entries) {
        const recency = workEntryRecencyMs(entry);
        if (
          recency !== undefined &&
          (latest === undefined || recency > latest)
        ) {
          latest = recency;
        }
      }
      if (latest !== undefined) {
        overrides.set(workspaceId, latest);
      }
    };
    for (const [workspaceId, entries] of Object.entries(
      sidebarEntriesByProject,
    )) {
      record(workspaceId, entries);
    }
    record(activeChatProjectId, activeChatWorkEntries);
    return overrides;
  }, [sidebarEntriesByProject, activeChatProjectId, activeChatWorkEntries]);

  const { sortedProjects, visibleProjects, hiddenProjects } = useMemo(
    () =>
      partitionSidebarWorkspaces(
        projects,
        hiddenWorkspaceIds,
        {
          sortMode: projectSortMode,
          recencyOverrides: coworkRecencyOverrides,
        },
        scopingContext,
        linkedPersonalWorkspaceIds,
      ),
    [
      projects,
      hiddenWorkspaceIds,
      projectSortMode,
      coworkRecencyOverrides,
      scopingContext,
      linkedPersonalWorkspaceIds,
    ],
  );

  useLiveTaskSnapshots(
    visibleProjects.flatMap((project) =>
      project.type === 'cowork'
        ? []
        : project.worktrees.map((worktree) => ({
            projectId: project.id,
            worktreeId: worktree.uuid,
          })),
    ),
  );

  const worktreeStatusMap = useMemo(
    () =>
      buildWorktreeStatusMap([...visibleProjects, ...hiddenProjects], {
        unreadWorktreeKeys,
        unseenPipelineWorktreeKeys,
        unseenFailedPipelineWorktreeKeys,
        streamingWorktreeKeys,
        pipelineRunningWorktreeKeys,
        awaitingApprovalKeys,
        pipelinePausedWorktreeKeys,
      }),
    [
      visibleProjects,
      hiddenProjects,
      unreadWorktreeKeys,
      unseenPipelineWorktreeKeys,
      unseenFailedPipelineWorktreeKeys,
      streamingWorktreeKeys,
      pipelineRunningWorktreeKeys,
      awaitingApprovalKeys,
      pipelinePausedWorktreeKeys,
    ],
  );

  const onSelectWorktree = useCallback(
    (projectId: string, worktreeId: string): void => {
      dismissPageLikeViewers();
      selectWorktree(projectId, worktreeId, { attentionLanding: true });
    },
    [selectWorktree],
  );

  const onToggleCollapsed = useCallback(
    (projectId: string): void => {
      void toggleCollapsed(projectId);
    },
    [toggleCollapsed],
  );

  const onCreateWorktree = useCallback(
    (
      projectId: string,
      options?: Pick<
        CreateWorktreeOptions,
        'worktreeId' | 'worktreeName' | 'onRegistered'
      >,
    ): ReturnType<typeof createWorktree> => {
      return createWorktree(projectId, {
        ...(options?.worktreeId === undefined
          ? {}
          : { worktreeId: options.worktreeId }),
        ...(options?.worktreeName === undefined
          ? {}
          : { worktreeName: options.worktreeName }),
        onRegistered: (worktree) => {
          navigate('main');
          options?.onRegistered?.(worktree);
        },
      });
    },
    [createWorktree, navigate],
  );

  const onCreateBranchWorktree = useCallback(
    (projectId: string, worktreeId: string): void => {
      void (async (): Promise<void> => {
        const preparation = await prepareBranchFromWorktree(
          projectId,
          worktreeId,
        );
        if (preparation.status !== 'ready') return;

        await createWorktree(projectId, {
          baseWorktreeId: worktreeId,
          select: false,
          onRegistered: (created): void => {
            const finishPendingFork = beginPendingWorktreeTabFork(
              projectId,
              created.uuid,
            );
            navigate('main');
            void (async (): Promise<void> => {
              try {
                const { forkOpenWorktreeState } =
                  await import('@/lib/worktree-state-fork');
                await forkOpenWorktreeState({
                  projectId,
                  sourceWorktreeId: worktreeId,
                  destinationWorktreeId: created.uuid,
                });
              } catch (error: unknown) {
                reportRendererConsoleError(
                  'Failed to carry open tabs to branched worktree',
                  { error },
                );
              } finally {
                finishPendingFork();
                useChatStore.getState().selectWorktree(projectId, created.uuid);
              }
            })();
          },
        });
      })();
    },
    [createWorktree, navigate],
  );

  const onSetProjectSortMode = useCallback((mode: SidebarSortMode): void => {
    void desktopSidebarSectionsStore.setSortMode('projects', mode);
  }, []);
  const projectRecencyMs = useCallback(
    (workspaceId: string): number | undefined => {
      const project = projects.find((item) => item.id === workspaceId);
      return project === undefined
        ? undefined
        : workspaceRecencyMs(project, coworkRecencyOverrides);
    },
    [projects, coworkRecencyOverrides],
  );
  const isProjectPinned = useCallback(
    (workspaceId: string): boolean =>
      projects.some((item) => item.id === workspaceId && item.pinned === true),
    [projects],
  );

  const onToggleWorkspacePinned = useCallback(
    (workspaceId: string, pinned: boolean): void => {
      void setWorkspacePinned(workspaceId, pinned);
    },
    [setWorkspacePinned],
  );

  const onSetWorkspaceItemSortMode = useCallback(
    (workspaceId: string, mode: SidebarSortMode): void => {
      void setWorkspaceItemSortMode(workspaceId, mode);
    },
    [setWorkspaceItemSortMode],
  );

  const onToggleWorktreePinned = useCallback(
    (projectId: string, worktreeId: string, pinned: boolean): void => {
      void setWorktreePinned(projectId, worktreeId, pinned);
    },
    [setWorktreePinned],
  );

  const onReorderProjects = useCallback(
    (activeId: string, overId: string): void => {
      void reorderProjects(activeId, overId);
    },
    [reorderProjects],
  );

  const onReorderWorktrees = useCallback(
    (
      projectId: string,
      activeWorktreeId: string,
      overWorktreeId: string,
    ): void => {
      void reorderWorktrees(projectId, activeWorktreeId, overWorktreeId);
    },
    [reorderWorktrees],
  );

  const onSetBranchGroupingOverride = useCallback(
    (
      projectId: string,
      worktreeId: string,
      override: 'group' | 'ungroup' | null,
    ): Promise<void> =>
      setWorktreeBranchGroupingOverride(projectId, worktreeId, override),
    [setWorktreeBranchGroupingOverride],
  );

  const onArchiveWorktree = useCallback(
    (
      projectId: string,
      worktreeId: string,
      options?: ArchiveWorktreeOptions,
    ): void => {
      requestArchiveWorktree({
        projectId,
        worktreeId,
        deleteBranch: options?.deleteBranch,
        expectedBranchName: options?.expectedBranchName,
        lockAfterArchive: options?.lockAfterArchive,
        deleteWithoutRetentionIfMissing:
          options?.deleteWithoutRetentionIfMissing,
      });
    },
    [requestArchiveWorktree],
  );

  const onOpenSettings = useCallback(
    (workspaceId: string): void => {
      openWorkspaceSettings({ workspaceId });
    },
    [openWorkspaceSettings],
  );

  const onAddRepoToWorktree = useCallback(
    (
      workspaceId: string,
      worktreeId: string,
      repoId: string,
    ): void | Promise<void> =>
      addRepoToWorktree(workspaceId, worktreeId, repoId),
    [addRepoToWorktree],
  );

  const onRemoveRepoFromWorktree = useCallback(
    (
      workspaceId: string,
      worktreeId: string,
      repoId: string,
    ): void | Promise<void> =>
      removeRepoFromWorktree(workspaceId, worktreeId, repoId),
    [removeRepoFromWorktree],
  );

  const onSetWorktreeHidden = useCallback(
    (projectId: string, worktreeId: string, nextHidden: boolean): void => {
      void setWorktreeHidden(projectId, worktreeId, nextHidden);
    },
    [setWorktreeHidden],
  );

  const onDispatchPipeline = useCallback(
    (projectId: string, worktreeId: string): void => {
      requestDispatchPipeline({ projectId, worktreeId });
    },
    [requestDispatchPipeline],
  );

  const onAddRepoToWorktreeAdhoc = useCallback(
    (projectId: string, worktreeId: string): void => {
      requestAddRepoAdhoc({ projectId, worktreeId });
    },
    [requestAddRepoAdhoc],
  );

  const onSplitTemporaryWorkspace = useCallback(
    (projectId: string, worktreeId: string): void => {
      requestSplitWorkspace({ projectId, worktreeId });
    },
    [requestSplitWorkspace],
  );

  const onOpenDriftDetails = useCallback(
    (projectId: string, worktreeId: string): void => {
      requestDriftDetails({ projectId, worktreeId });
    },
    [requestDriftDetails],
  );

  return {
    setupDialog,
    placeholderRows,
    catalogUnavailable,
    linkedPersonalWorkspaceIds,
    startPlaceholderSetup,
    cancelPlaceholderSetup,
    scopingContext,
    sortedProjects,
    visibleProjects,
    hiddenProjects,
    projectSortMode,
    onSetProjectSortMode,
    projectRecencyMs,
    isProjectPinned,
    onToggleWorkspacePinned,
    onSetWorkspaceItemSortMode,
    onToggleWorktreePinned,
    hiddenWorkspaceIds,
    recentlyAddedProjectIds,
    worktreeStatusMap,
    baseBranches,
    defaultBranches,
    branchGroupingEnabled,
    selectedWorktreeKey: visibleSelectedWorktreeKey,
    streamingWorktreeKeys,
    backgroundTaskCounts,
    activeSessionWorktreeKeys,
    awaitingApprovalKeys,
    pendingQuestionWorktreeKeys,
    toolApprovalWorktreeKeys,
    unreadWorktreeKeys,
    setupRunningWorktrees,
    runRunningWorktrees,
    tearingDownWorktrees,
    archivingWorktrees,
    pipelineRunningWorktreeKeys,
    unseenPipelineWorktreeKeys,
    unseenFailedPipelineWorktreeKeys,
    pipelinePausedWorktreeKeys,
    onSelectWorktree,
    onToggleCollapsed,
    onCreateWorktree,
    onCreateBranchWorktree,
    onReorderProjects,
    onReorderWorktrees,
    onSetBranchGroupingOverride,
    onArchiveWorktree,
    onAddRepoToWorktree,
    onRemoveRepoFromWorktree,
    onSetWorktreeHidden,
    onOpenSettings,
    onDispatchPipeline,
    onAddRepoToWorktreeAdhoc,
    onSplitTemporaryWorkspace,
    onOpenDriftDetails,
  };
}
