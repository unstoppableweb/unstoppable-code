import { localSendOwner, ownsLocalSend } from '@/stores/chat/local-send-owner';
import { Surface } from '@canopy/ui-shared/components';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { inlineFailure, inlineFailureText } from '@/lib/inline-app-error';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
  type AgentModelConfig,
  type CoworkSidebarItem,
  type MultiRepoSidebarItem,
  type SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PipelineRepoChoice } from '@/components/activity/PipelineTriggerModal';
import { AddRepoToWorktreeModal } from './AddRepoToWorktreeModal';
import { SplitWorkspaceModal } from './SplitWorkspaceModal';
import { CreateTaskModal } from './CreateTaskModal';
import type { CreateFromOptions } from '@/lib/createFromSource';
import { TaskReadyPipelineModal } from './TaskReadyPipelineModal';
import { useWatcherRecipientGroups } from '@/components/watchers/useWatcherRecipientGroups';
import type { PipelineWatcherSelection } from '@/components/activity/usePipelineRunWatcher';
import { TeardownFailureDialog } from './TeardownFailureDialog';
import { WorktreePart } from '../panels/WorktreePart';
import { isWorktreeSurfaceVisible } from './worktreeSurfaceVisibility';
import { ArchivedContainerView } from '../archive/ArchivedContainerView';
import { MoreWorktreesOverviewPage } from '../archive/MoreWorktreesOverviewPage';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { getWorktreeChatSelection } from '../chat/useWorktreeChatSurfaceState';
import { finishWorktreeArchive } from './finishWorktreeArchive';
import { startWorktreeSummaryHydration } from './worktree-summary-hydration';
import { useDispatchPipelineModal } from '../activity/useDispatchPipelineModal';
import { LazyLoadErrorBoundary } from '../shared/LazyLoadErrorBoundary';
import {
  useNavigationStore,
  type WorkspaceSettingsDeepLink,
} from '@/stores/navigationStore';
import { useNavigationHistoryStore } from '@/stores/navigationHistoryStore';
import { useDesktopSidebarSections } from '@/stores/sidebarSectionsStore';
import { sortProjectsForSidebar } from '../sidebar/sidebarWorkspacesDerivation';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  resolveStartupResumeTarget,
  type StartupResumePreferences,
} from '@/lib/startup-resume';
import { useStartupResumeStore } from '@/stores/startupResumeStore';
import { retryDynamicImport } from '@/lib/retryDynamicImport';
import type {
  PipelineData,
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import type { ProjectSettingsModal as ProjectSettingsModalComponent } from './ProjectSettingsModal';
import type { WorkspaceSettingsModal as WorkspaceSettingsModalComponent } from './WorkspaceSettingsModal';
import type { ChatProjectSettingsModal as ChatProjectSettingsModalComponent } from '../standalone-chat/ChatProjectSettingsModal';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { withStartPageSuppressed } from '@/lib/panels/start-page-suppression';

const HomeSurface = lazy(async () => {
  const mod = await import('@/components/home/HomeSurface');
  return { default: mod.HomeSurface };
});

const loadProjectSettingsModal = (): Promise<{
  default: typeof ProjectSettingsModalComponent;
}> =>
  retryDynamicImport(() =>
    import('./ProjectSettingsModal').then((m) => ({
      default: m.ProjectSettingsModal,
    })),
  );

const loadWorkspaceSettingsModal = (): Promise<{
  default: typeof WorkspaceSettingsModalComponent;
}> =>
  retryDynamicImport(() =>
    import('./WorkspaceSettingsModal').then((m) => ({
      default: m.WorkspaceSettingsModal,
    })),
  );

const loadChatProjectSettingsModal = (): Promise<{
  default: typeof ChatProjectSettingsModalComponent;
}> =>
  retryDynamicImport(() =>
    import('../standalone-chat/ChatProjectSettingsModal').then((m) => ({
      default: m.ChatProjectSettingsModal,
    })),
  );

const WorkspaceRepairDialog = lazy(() =>
  import('./WorkspaceRepairDialog').then((m) => ({
    default: m.WorkspaceRepairDialog,
  })),
);
const HookChatPluginInstallDialog = lazy(() =>
  import('./HookChatPluginInstallDialog').then((m) => ({
    default: m.HookChatPluginInstallDialog,
  })),
);
const RecommendedPluginsPromptDialog = lazy(() =>
  import('./RecommendedPluginsPromptDialog').then((m) => ({
    default: m.RecommendedPluginsPromptDialog,
  })),
);
const SplitWorkflowView = lazy(() =>
  import('./SplitWorkflowView').then((m) => ({
    default: m.SplitWorkflowView,
  })),
);
import {
  useProjectsStore,
  TeardownFailedError,
  type ArchiveWorktreeOptions,
} from '@/stores/projectsStore';
import { shouldPollSidebarStats } from '@/stores/projectsStore.diffStats';
import { offerDiscardForRefusal } from './offerDiscardForRefusal';
import { useChatStore } from '@/stores/chatStore';
import { useActivityStore } from '@/stores/activityStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useTerminalActivityStore } from '@/stores/terminalActivityStore';
import { useShallow } from 'zustand/react/shallow';
import { useGitHubStore } from '@/stores/githubStore';
import { hasActiveSetupRun, useScriptsStore } from '@/stores/scriptsStore';
import { useScriptEventSubscriptions } from '@/hooks/useScriptEventSubscriptions';
import { useHookEventSubscriptions } from '@/hooks/useHookEventSubscriptions';
import { useCodeGraphBuildEventSubscriptions } from '@/hooks/useCodeGraphBuildEventSubscriptions';
import { usePipelineRunsBridge } from '@/hooks/usePipelineRunsBridge';
import {
  isOpenWorktreeSettingsEventDetail,
  OPEN_WORKTREE_SETTINGS_EVENT,
} from '@/lib/keyboardShortcuts';
import { requestChangedFilesRefresh } from '@/stores/changedFilesRefreshRuntime';

interface PipelinePluginCollectionContext {
  preferences: Record<string, PipelinePluginCollectionPreference>;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  modelConfig?: AgentModelConfig;
}
const SELECTED_WORKTREE_POLL_INTERVAL_MS = 10_000;
const GLOBAL_DIFF_STATS_POLL_INTERVAL_MS = 30_000;

function showWorktreeLifecycleFailure(appError: AppError, copy: string): void {
  useProjectsStore.setState({ worktreeError: inlineFailure(appError, copy) });
}
export function WorktreeManager(): JSX.Element {
  useScriptEventSubscriptions();
  useHookEventSubscriptions();
  useCodeGraphBuildEventSubscriptions();
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) {
      void store.hydrate();
    }
    return unsubscribe;
  }, []);
  const projects = useProjectsStore((state) => state.projects);
  const isLoading = useProjectsStore((state) => state.isLoading);
  const hasHydratedProjects = useProjectsStore(
    (state) => state.hasHydratedProjects,
  );
  const pendingWorkspaceRepair = useProjectsStore(
    (state) => state.pendingWorkspaceRepair,
  );
  const workspaceRepairPending = useProjectsStore(
    (state) => state.workspaceRepairPending,
  );
  const pendingHookChatPluginInstallPrompt = useProjectsStore(
    (state) => state.pendingHookChatPluginInstallPrompt,
  );
  const dismissPendingHookChatPluginInstallPrompt = useProjectsStore(
    (state) => state.dismissPendingHookChatPluginInstallPrompt,
  );
  const pendingRecommendedPluginPrompt = useProjectsStore(
    (state) => state.pendingRecommendedPluginPrompt,
  );
  const requestScrollToWorktree = useProjectsStore(
    (state) => state.requestScrollToWorktree,
  );

  const loadProjects = useProjectsStore((state) => state.loadProjects);
  const refreshDiffStatsScheduled = useProjectsStore(
    (state) => state.refreshDiffStatsScheduled,
  );
  const subscribeToDiscoveryEvents = useProjectsStore(
    (state) => state.subscribeToDiscoveryEvents,
  );
  const repairPendingWorkspaceWorktree = useProjectsStore(
    (state) => state.repairPendingWorkspaceWorktree,
  );
  const cancelPendingWorkspaceRepair = useProjectsStore(
    (state) => state.cancelPendingWorkspaceRepair,
  );
  const archiveWorktree = useProjectsStore((state) => state.archiveWorktree);
  const forceArchiveWorktree = useProjectsStore(
    (state) => state.forceArchiveWorktree,
  );
  const subscribeToWorkspaceReferenceRepoEvents = useProjectsStore(
    (state) => state.subscribeToWorkspaceReferenceRepoEvents,
  );
  const worktreeRefsSignature = useMemo(
    () =>
      projects
        .flatMap((p) =>
          p.type === 'cowork'
            ? []
            : p.worktrees.map((w) => `${p.id}/${w.uuid}`),
        )
        .join('|'),
    [projects],
  );
  const summaryHydratedKeysRef = useRef<Set<string>>(new Set());
  const summaryHydratingKeysRef = useRef<Set<string>>(new Set());

  const detectRecentlyAddedProjects = useProjectsStore(
    (state) => state.detectRecentlyAddedProjects,
  );
  const clearRecentlyAddedProjectTimers = useProjectsStore(
    (state) => state.clearRecentlyAddedProjectTimers,
  );

  const archivedWorktreeViewer = useArchivedContainersStore(
    useShallow((state) => {
      const viewer = state.viewer;
      if (
        viewer === null ||
        isBotProjectId(viewer.workspaceId) ||
        isCoworkChatTarget(viewer.workspaceId)
      ) {
        return null;
      }
      return viewer;
    }),
  );
  const archivedOverviewWorkspaceId = useArchivedContainersStore((state) => {
    const overview = state.overview;
    if (
      overview === null ||
      isBotProjectId(overview.workspaceId) ||
      isCoworkChatTarget(overview.workspaceId)
    ) {
      return null;
    }
    return overview.workspaceId;
  });
  const closeArchivedViewerToOverview = useArchivedContainersStore(
    (state) => state.closeViewerToOverview,
  );
  const closeArchivedOverview = useArchivedContainersStore(
    (state) => state.closeOverview,
  );

  const selectedWorktree = useChatStore((state) => state.selectedWorktree);
  const selectWorktree = useChatStore((state) => state.selectWorktree);
  const activityPanelExpanded = useActivityStore(
    (state) => state.panelExpanded,
  );
  const setActivityPanelExpanded = useActivityStore(
    (state) => state.setPanelExpanded,
  );
  const setWorktreeSummaryEnabled = useActivityStore(
    (state) => state.setWorktreeSummaryEnabled,
  );
  const loadWorktreeSummaries = useActivityStore(
    (state) => state.loadWorktreeSummaries,
  );

  const markWorktreePipelineSeen = usePipelineRunsStore(
    (state) => state.markWorktreePipelineSeen,
  );
  const loadGlobalPipelineStatuses = usePipelineRunsStore(
    (state) => state.loadGlobalPipelineStatuses,
  );
  const markWorktreeTerminalSeen = useTerminalActivityStore(
    (state) => state.markWorktreeTerminalSeen,
  );

  const selectedWorktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;
  const selectedWorktreeProjectId = selectedWorktree?.projectId ?? null;
  const selectedWorktreeId = selectedWorktree?.worktreeId ?? null;
  const worktreeChatSelection = getWorktreeChatSelection(selectedWorktree);
  const pairedChatSelection = useChatStore(
    (state) => state.pairedChatSelection,
  );
  const shownChatSelection = worktreeChatSelection ?? pairedChatSelection;
  const selectedWorktreeSplitLocked = useGitHubStore((state) =>
    selectedWorktreeKey
      ? state.splitLockedWorktrees.has(selectedWorktreeKey) ||
        state.splitWorkflowSessions.has(selectedWorktreeKey)
      : false,
  );
  const activePage = useNavigationStore((state) => state.activePage);
  const settingsOpen = useNavigationStore((state) => state.settingsOpen);
  const pendingWorkspaceSettings = useNavigationStore(
    (state) => state.pendingWorkspaceSettings,
  );
  const consumeWorkspaceSettings = useNavigationStore(
    (state) => state.consumeWorkspaceSettings,
  );
  const pendingDispatchPipeline = useNavigationStore(
    (state) => state.pendingDispatchPipeline,
  );
  const consumeDispatchPipelineRequest = useNavigationStore(
    (state) => state.consumeDispatchPipelineRequest,
  );
  const pendingAddRepoAdhoc = useNavigationStore(
    (state) => state.pendingAddRepoAdhoc,
  );
  const consumeAddRepoAdhocRequest = useNavigationStore(
    (state) => state.consumeAddRepoAdhocRequest,
  );
  const pendingSplitWorkspace = useNavigationStore(
    (state) => state.pendingSplitWorkspace,
  );
  const consumeSplitWorkspaceRequest = useNavigationStore(
    (state) => state.consumeSplitWorkspaceRequest,
  );
  const pendingDriftDetails = useNavigationStore(
    (state) => state.pendingDriftDetails,
  );
  const consumeDriftDetailsRequest = useNavigationStore(
    (state) => state.consumeDriftDetailsRequest,
  );
  const pendingArchiveWorktree = useNavigationStore(
    (state) => state.pendingArchiveWorktree,
  );
  const consumeArchiveWorktreeRequest = useNavigationStore(
    (state) => state.consumeArchiveWorktreeRequest,
  );

  const previousActivePageRef = useRef(activePage);
  useEffect(() => {
    const previous = previousActivePageRef.current;
    previousActivePageRef.current = activePage;
    if (activePage === 'main' && previous !== 'main' && selectedWorktree) {
      requestScrollToWorktree(
        selectedWorktree.projectId,
        selectedWorktree.worktreeId,
      );
    }
  }, [activePage, selectedWorktree, requestScrollToWorktree]);

  useEffect(() => {
    if (activePage === 'main' && selectedWorktreeKey) {
      markWorktreeTerminalSeen(selectedWorktreeKey);
    }
  }, [activePage, selectedWorktreeKey, markWorktreeTerminalSeen]);

  useEffect(() => {
    if (activePage === 'main' && selectedWorktreeKey && activityPanelExpanded) {
      markWorktreePipelineSeen(selectedWorktreeKey);
    }
  }, [
    activePage,
    selectedWorktreeKey,
    activityPanelExpanded,
    markWorktreePipelineSeen,
  ]);

  const [teardownError, setTeardownError] =
    useState<TeardownFailedError | null>(null);
  const [isTeardownRetrying, setIsTeardownRetrying] = useState(false);
  const [addRepoAdhocContext, setAddRepoAdhocContext] = useState<{
    workspaceId: string;
    worktreeId: string;
  } | null>(null);
  const [splitWorkspaceContext, setSplitWorkspaceContext] = useState<{
    workspaceId: string;
    worktreeId: string;
  } | null>(null);
  const { openDispatchPipelineModal, dispatchPipelineModal } =
    useDispatchPipelineModal();
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [sharedTaskWorkspaceId, setSharedTaskWorkspaceId] = useState<
    string | undefined
  >();
  const [taskReadyPipelineCtx, setTaskReadyPipelineCtx] = useState<{
    workspaceId: string;
    taskText: string;
    cwd: string;
    repoChoices: PipelineRepoChoice[];
    createOptions?: CreateFromOptions;
  } | null>(null);
  const [taskPipelineRunning, setTaskPipelineRunning] = useState(false);
  const [taskPipelineRunError, setTaskPipelineRunError] = useState<
    string | null
  >(null);
  const taskWatcherGroups = useWatcherRecipientGroups();
  const [taskWatcherSelection, setTaskWatcherSelection] =
    useState<PipelineWatcherSelection | null>(null);
  const [settingsContext, setSettingsContext] =
    useState<WorkspaceSettingsDeepLink | null>(null);
  const setWorkspaceSettingsModalOpen = useNavigationStore(
    (state) => state.setWorkspaceSettingsModalOpen,
  );
  const [settingsLazyRetryKey, setSettingsLazyRetryKey] = useState(0);
  const [ProjectSettingsModal, setProjectSettingsModal] = useState(() =>
    lazy(loadProjectSettingsModal),
  );
  const [WorkspaceSettingsModal, setWorkspaceSettingsModal] = useState(() =>
    lazy(loadWorkspaceSettingsModal),
  );
  const [ChatProjectSettingsModal, setChatProjectSettingsModal] = useState(() =>
    lazy(loadChatProjectSettingsModal),
  );
  const chatProjects = useStandaloneChatStore((state) => state.chatProjects);
  const updateChatProject = useStandaloneChatStore(
    (state) => state.updateChatProject,
  );
  const deleteChatProject = useStandaloneChatStore(
    (state) => state.deleteChatProject,
  );
  const [viewModeReady, setViewModeReady] = useState(false);
  const hiddenWorkspaceIds = useProjectsStore(
    (state) => state.hiddenWorkspaceIds,
  );
  const setHiddenWorkspaceIds = useProjectsStore(
    (state) => state.setHiddenWorkspaceIds,
  );
  const hydrateHiddenWorkspaceIds = useProjectsStore(
    (state) => state.hydrateHiddenWorkspaceIds,
  );

  const splitLayoutRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    detectRecentlyAddedProjects();
  }, [projects, hasHydratedProjects, detectRecentlyAddedProjects]);

  useEffect(() => {
    return (): void => {
      clearRecentlyAddedProjectTimers();
    };
  }, [clearRecentlyAddedProjectTimers]);

  useEffect(() => {
    if (!selectedWorktree) {
      return;
    }
    if (!hiddenWorkspaceIds.includes(selectedWorktree.projectId)) {
      return;
    }
    const next = hiddenWorkspaceIds.filter(
      (id) => id !== selectedWorktree.projectId,
    );
    setHiddenWorkspaceIds(next);
  }, [selectedWorktree, hiddenWorkspaceIds, setHiddenWorkspaceIds]);

  const projectSortMode = useDesktopSidebarSections(
    (state) => state.rendered.sort.projects,
  );
  const sortedProjects = useMemo(
    () => sortProjectsForSidebar(projects, { sortMode: projectSortMode }),
    [projects, projectSortMode],
  );

  const hasAnyCodeWorkspaces = sortedProjects.some((p) => p.type !== 'cowork');
  const showEmptyState =
    !isLoading && !hasAnyCodeWorkspaces && pairedChatSelection === null;

  const selectedWorktreeRef = useRef(selectedWorktree);
  useEffect(() => {
    selectedWorktreeRef.current = selectedWorktree;
  }, [selectedWorktree]);

  const refreshSelectedChangedFiles = useCallback(async (): Promise<void> => {
    const wt = selectedWorktreeRef.current;
    if (!wt) {
      return;
    }
    if (
      hasActiveSetupRun(
        useScriptsStore.getState().runs[`${wt.projectId}/${wt.worktreeId}`],
      )
    ) {
      return;
    }

    try {
      await requestChangedFilesRefresh(wt.projectId, wt.worktreeId, {
        kind: 'automatic',
      });
    } catch (error) {
      reportClientAppError(error);
    }
  }, []);

  useEffect(() => {
    let canceled = false;

    const initialize = async (): Promise<void> => {
      let resumePreferences: StartupResumePreferences | null = null;

      try {
        const preferences = await window.api.loadPreferences();
        if (!canceled) {
          setActivityPanelExpanded(preferences.activityPanelExpanded);
          setWorktreeSummaryEnabled(preferences.worktreeSummaryEnabled);
          hydrateHiddenWorkspaceIds(
            preferences.worktreeFilterHiddenWorkspaceIds,
          );
          useChatStore.setState({
            modelDefaults: {
              chatProvider: preferences.defaultChatProvider,
              chatModelByProvider: preferences.defaultChatModelByProvider,
              worktreeProvider: preferences.defaultWorktreeProvider,
              worktreeModelByProvider:
                preferences.defaultWorktreeModelByProvider,
              defaultChatInterfaceMode: preferences.defaultChatInterfaceMode,
              defaultStandaloneChatInterfaceMode:
                preferences.defaultStandaloneChatInterfaceMode,
              defaultAppAdvisorInterfaceMode:
                preferences.defaultAppAdvisorInterfaceMode,
              codexFastModeDefaultEnabled:
                preferences.codexFastModeDefaultEnabled,
              modelConfigDefaultsByProvider:
                preferences.providerModelConfigDefaults,
            },
          });
          resumePreferences = {
            lastActiveContext: preferences.lastActiveContext,
            lastSelectedWorktreeProjectId:
              preferences.lastSelectedWorktreeProjectId,
            lastSelectedWorktreeId: preferences.lastSelectedWorktreeId,
          };
        }
      } catch (error) {
        reportClientAppError(error);
      }

      if (!canceled) {
        setViewModeReady(true);
      }

      await loadProjects();
      if (!canceled) {
        const resumeTarget = resumePreferences
          ? resolveStartupResumeTarget(
              resumePreferences,
              useProjectsStore.getState().projects,
            )
          : null;
        if (
          resumeTarget &&
          !useChatStore.getState().selectedWorktree &&
          useNavigationStore.getState().activePage !== 'chat'
        ) {
          useStartupResumeStore.getState().setOffer(resumeTarget);
        }

        useNavigationHistoryStore.getState().replaceInitialLocation();

        await loadGlobalPipelineStatuses();
        if (
          shouldPollSidebarStats({
            visibilityState: document.visibilityState,
            hasFocus: document.hasFocus(),
          })
        ) {
          await refreshDiffStatsScheduled();
          await refreshSelectedChangedFiles();
        }
      }
    };

    void initialize();

    return (): void => {
      canceled = true;
    };
  }, [
    hydrateHiddenWorkspaceIds,
    loadProjects,
    loadGlobalPipelineStatuses,
    refreshDiffStatsScheduled,
    refreshSelectedChangedFiles,
    selectWorktree,
    setActivityPanelExpanded,
    setWorktreeSummaryEnabled,
  ]);

  useEffect(() => {
    const readCodeWorktrees = (): Array<{
      projectId: string;
      worktreeId: string;
    }> =>
      useProjectsStore.getState().projects.flatMap((project) =>
        project.type === 'cowork'
          ? []
          : project.worktrees.map((worktree) => ({
              projectId: project.id,
              worktreeId: worktree.uuid,
            })),
      );
    return startWorktreeSummaryHydration({
      allWorktrees: readCodeWorktrees(),
      loadWorktreeSummaries,
      getLiveKeys: () =>
        new Set(
          readCodeWorktrees().map(
            (worktree) => `${worktree.projectId}/${worktree.worktreeId}`,
          ),
        ),
      hydratedKeys: summaryHydratedKeysRef.current,
      hydratingKeys: summaryHydratingKeysRef.current,
    });
  }, [worktreeRefsSignature, loadWorktreeSummaries]);

  useEffect(() => {
    const unsubDiscovery = subscribeToDiscoveryEvents();
    const unsubGitHub = useGitHubStore.getState().subscribeToEvents();
    const unsubReferenceRepo = subscribeToWorkspaceReferenceRepoEvents();
    const unsubGitLifecycle = useProjectsStore
      .getState()
      .subscribeToWorktreeGitLifecycleEvents();
    return (): void => {
      unsubDiscovery();
      unsubGitHub();
      unsubReferenceRepo();
      unsubGitLifecycle();
    };
  }, [subscribeToDiscoveryEvents, subscribeToWorkspaceReferenceRepoEvents]);

  usePipelineRunsBridge({ trackGlobalStatus: true });

  useEffect(() => {
    if (!selectedWorktree || isCoworkChatTarget(selectedWorktree.projectId)) {
      void window.api.github.setForegroundWorktree({
        projectId: null,
        worktreeId: null,
      });
      return;
    }

    void window.api.github.setForegroundWorktree({
      projectId: selectedWorktree.projectId,
      worktreeId: selectedWorktree.worktreeId,
    });
  }, [selectedWorktree]);

  useEffect(() => {
    let interval: number | undefined;
    let lastGlobalDiffStatsRefreshAt = Date.now();

    const isSidebarPollingActive = (): boolean =>
      shouldPollSidebarStats({
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
      });

    const refreshSelectedGitHubStatus = (): void => {
      const selected = useChatStore.getState().selectedWorktree;
      if (!selected || isCoworkChatTarget(selected.projectId)) {
        return;
      }

      void window.api.github.setForegroundWorktree({
        projectId: selected.projectId,
        worktreeId: selected.worktreeId,
      });
      void useGitHubStore
        .getState()
        .requestFastRefresh(selected.projectId, selected.worktreeId);
    };

    const startPolling = (): void => {
      if (interval != null) return;
      interval = window.setInterval(() => {
        if (!isSidebarPollingActive()) {
          stopPolling();
          return;
        }
        const selected = useChatStore.getState().selectedWorktree;
        if (
          selected &&
          hasActiveSetupRun(
            useScriptsStore.getState().runs[
              `${selected.projectId}/${selected.worktreeId}`
            ],
          )
        ) {
          return;
        }
        const now = Date.now();
        if (
          now - lastGlobalDiffStatsRefreshAt >=
          GLOBAL_DIFF_STATS_POLL_INTERVAL_MS
        ) {
          lastGlobalDiffStatsRefreshAt = now;
          void refreshDiffStatsScheduled().then(() =>
            refreshSelectedChangedFiles(),
          );
          return;
        }

        void refreshSelectedChangedFiles();
      }, SELECTED_WORKTREE_POLL_INTERVAL_MS);
    };

    const stopPolling = (): void => {
      if (interval != null) {
        window.clearInterval(interval);
        interval = undefined;
      }
    };

    const handleVisibilityChange = (): void => {
      if (isSidebarPollingActive()) {
        lastGlobalDiffStatsRefreshAt = Date.now();
        void refreshDiffStatsScheduled().then(() =>
          refreshSelectedChangedFiles(),
        );
        startPolling();
        refreshSelectedGitHubStatus();
      } else {
        stopPolling();
      }
    };

    const handleWindowFocus = (): void => {
      if (!isSidebarPollingActive()) {
        return;
      }
      lastGlobalDiffStatsRefreshAt = Date.now();
      void refreshDiffStatsScheduled().then(() =>
        refreshSelectedChangedFiles(),
      );
      startPolling();
      refreshSelectedGitHubStatus();
    };

    const handleWindowBlur = (): void => {
      stopPolling();
    };

    if (isSidebarPollingActive()) {
      startPolling();
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('blur', handleWindowBlur);

    return (): void => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('blur', handleWindowBlur);
      stopPolling();
    };
  }, [refreshDiffStatsScheduled, refreshSelectedChangedFiles]);

  useEffect(() => {
    void refreshSelectedChangedFiles();

    if (
      !selectedWorktreeProjectId ||
      !selectedWorktreeId ||
      isCoworkChatTarget(selectedWorktreeProjectId)
    ) {
      return;
    }

    if (
      shouldPollSidebarStats({
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
      })
    ) {
      void useProjectsStore
        .getState()
        .refreshWorktreeDiffStats(
          selectedWorktreeProjectId,
          selectedWorktreeId,
        );
    }
  }, [
    selectedWorktreeProjectId,
    selectedWorktreeId,
    refreshSelectedChangedFiles,
  ]);

  const handleOpenDriftDetails = useCallback(
    (workspaceId: string, worktreeId: string): void => {
      setSettingsContext({
        workspaceId,
        initialTab: 'details',
        worktreeId,
      });
    },
    [],
  );

  const handleOpenSettingsTab = useCallback(
    (tab: 'scripts' | 'hooks' | 'environment'): void => {
      const wt = useChatStore.getState().selectedWorktree;
      if (!wt) return;
      setSettingsContext({
        workspaceId: wt.projectId,
        initialTab: tab,
        worktreeId: wt.worktreeId,
      });
    },
    [],
  );

  useEffect(() => {
    if (!pendingWorkspaceSettings) return;
    setSettingsContext({
      workspaceId: pendingWorkspaceSettings.workspaceId,
      initialTab: pendingWorkspaceSettings.initialTab,
      worktreeId: pendingWorkspaceSettings.worktreeId,
      startPage: pendingWorkspaceSettings.startPage,
    });
    consumeWorkspaceSettings();
  }, [consumeWorkspaceSettings, pendingWorkspaceSettings]);

  useEffect(() => {
    if (settingsContext) {
      setWorkspaceSettingsModalOpen(true);
    } else if (!pendingWorkspaceSettings) {
      setWorkspaceSettingsModalOpen(false);
    }
  }, [
    pendingWorkspaceSettings,
    setWorkspaceSettingsModalOpen,
    settingsContext,
  ]);

  useEffect(() => {
    return (): void => {
      useNavigationStore.getState().setWorkspaceSettingsModalOpen(false);
    };
  }, []);

  useEffect(() => {
    if (!pendingDispatchPipeline) return;
    openDispatchPipelineModal({
      projectId: pendingDispatchPipeline.projectId,
      worktreeId: pendingDispatchPipeline.worktreeId,
    });
    consumeDispatchPipelineRequest();
  }, [
    pendingDispatchPipeline,
    openDispatchPipelineModal,
    consumeDispatchPipelineRequest,
  ]);

  useEffect(() => {
    if (!pendingAddRepoAdhoc) return;
    setAddRepoAdhocContext({
      workspaceId: pendingAddRepoAdhoc.projectId,
      worktreeId: pendingAddRepoAdhoc.worktreeId,
    });
    consumeAddRepoAdhocRequest();
  }, [pendingAddRepoAdhoc, consumeAddRepoAdhocRequest]);

  useEffect(() => {
    if (!pendingSplitWorkspace) return;
    setSplitWorkspaceContext({
      workspaceId: pendingSplitWorkspace.projectId,
      worktreeId: pendingSplitWorkspace.worktreeId,
    });
    consumeSplitWorkspaceRequest();
  }, [pendingSplitWorkspace, consumeSplitWorkspaceRequest]);

  useEffect(() => {
    if (!pendingDriftDetails) return;
    handleOpenDriftDetails(
      pendingDriftDetails.projectId,
      pendingDriftDetails.worktreeId,
    );
    consumeDriftDetailsRequest();
  }, [pendingDriftDetails, handleOpenDriftDetails, consumeDriftDetailsRequest]);

  useEffect(() => {
    function handleOpenWorktreeSettings(event: Event): void {
      if (!(event instanceof CustomEvent)) {
        return;
      }

      const detail: unknown = event.detail;
      if (!isOpenWorktreeSettingsEventDetail(detail)) {
        return;
      }

      handleOpenSettingsTab(detail.tab);
    }

    window.addEventListener(
      OPEN_WORKTREE_SETTINGS_EVENT,
      handleOpenWorktreeSettings,
    );

    return (): void => {
      window.removeEventListener(
        OPEN_WORKTREE_SETTINGS_EVENT,
        handleOpenWorktreeSettings,
      );
    };
  }, [handleOpenSettingsTab]);

  const requestArchiveWorktree = useCallback(
    async (
      projectId: string,
      worktreeId: string,
      options?: ArchiveWorktreeOptions,
    ): Promise<void> => {
      const project = useProjectsStore
        .getState()
        .projects.find((p) => p.id === projectId);
      const worktree =
        project && project.type !== 'cowork'
          ? project.worktrees.find((wt) => wt.uuid === worktreeId)
          : undefined;
      const wasMerged =
        worktree?.status === 'done' && project?.type === 'multi-repo';

      try {
        await archiveWorktree(projectId, worktreeId, options);
      } catch (err) {
        if (err instanceof TeardownFailedError) {
          err.deleteBranch = options?.deleteBranch;
          err.expectedBranchName = options?.expectedBranchName;
          err.lockAfterArchive = options?.lockAfterArchive;
          err.deleteWithoutRetentionIfMissing =
            options?.deleteWithoutRetentionIfMissing;
          setTeardownError(err);
          return;
        }
        if (
          offerDiscardForRefusal(err, {
            projectId,
            worktreeId,
            worktreeName:
              worktree?.label ??
              worktree?.branchName ??
              worktree?.displayName ??
              worktreeId,
            retry: () =>
              void requestArchiveWorktreeRef.current(
                projectId,
                worktreeId,
                options,
              ),
          })
        )
          return;
        const appError = toAppError(resolveClientAppError(err));
        if (appError)
          showWorktreeLifecycleFailure(
            appError,
            "Couldn't archive the worktree.",
          );
        return;
      }

      finishWorktreeArchive({
        projectId,
        worktreeId,
        refreshReferenceRepos: wasMerged,
      });
    },
    [archiveWorktree],
  );
  const requestArchiveWorktreeRef = useRef(requestArchiveWorktree);
  useEffect(() => {
    requestArchiveWorktreeRef.current = requestArchiveWorktree;
  }, [requestArchiveWorktree]);

  const requestArchiveWithoutTeardown = useCallback(
    function retryWithoutTeardown(
      projectId: string,
      worktreeId: string,
      options: ArchiveWorktreeOptions,
    ): void {
      const project = projects.find((p) => p.id === projectId);
      const worktree =
        project && project.type !== 'cowork'
          ? project.worktrees.find((wt) => wt.uuid === worktreeId)
          : undefined;
      forceArchiveWorktree(projectId, worktreeId, options)
        .then(() => {
          finishWorktreeArchive({
            projectId,
            worktreeId,
            refreshReferenceRepos: false,
          });
        })
        .catch((err: unknown) => {
          if (
            offerDiscardForRefusal(err, {
              projectId,
              worktreeId,
              worktreeName:
                worktree?.label ??
                worktree?.branchName ??
                worktree?.displayName ??
                worktreeId,
              retry: () => retryWithoutTeardown(projectId, worktreeId, options),
            })
          )
            return;
          const appError = toAppError(resolveClientAppError(err));
          if (appError)
            showWorktreeLifecycleFailure(
              appError,
              "Couldn't delete the worktree.",
            );
        });
    },
    [forceArchiveWorktree, projects],
  );

  useEffect(() => {
    if (!pendingArchiveWorktree) return;
    void requestArchiveWorktree(
      pendingArchiveWorktree.projectId,
      pendingArchiveWorktree.worktreeId,
      {
        deleteBranch: pendingArchiveWorktree.deleteBranch,
        expectedBranchName: pendingArchiveWorktree.expectedBranchName,
        lockAfterArchive: pendingArchiveWorktree.lockAfterArchive,
        deleteWithoutRetentionIfMissing:
          pendingArchiveWorktree.deleteWithoutRetentionIfMissing,
      },
    );
    consumeArchiveWorktreeRequest();
  }, [
    pendingArchiveWorktree,
    requestArchiveWorktree,
    consumeArchiveWorktreeRequest,
  ]);

  const handleChooseChat = useCallback(
    async (
      workspaceId: string,
      taskText: string,
      createOptions?: CreateFromOptions,
    ): Promise<void> => {
      const localAccountEpoch = localSendOwner(workspaceId);
      setCreateTaskOpen(false);
      useNavigationStore.getState().navigate('main');

      const created = await useProjectsStore
        .getState()
        .createWorktree(workspaceId, {
          ...createOptions,
          suppressStartPage: taskText.trim().length > 0,
        });
      if (!created || !ownsLocalSend(localAccountEpoch)) return;

      await useChatStore
        .getState()
        .loadAllWorktreeTabs([
          { projectId: workspaceId, worktreeId: created.id },
        ]);

      const wcKey = `${workspaceId}/${created.id}`;
      const wc = useChatStore.getState().worktreeChats[wcKey];
      const chatId = wc?.activeTabId;
      if (!chatId || !ownsLocalSend(localAccountEpoch)) return;
      if (taskText.trim().length === 0) return;

      await useChatStore.getState().sendMessage(
        taskText,
        undefined,
        {
          projectId: workspaceId,
          worktreeId: created.id,
          chatId,
        },
        undefined,
        { localAccountEpoch },
      );
    },
    [],
  );

  const handleChoosePlan = useCallback(
    async (
      workspaceId: string,
      taskText: string,
      createOptions?: CreateFromOptions,
    ): Promise<void> => {
      const localAccountEpoch = localSendOwner(workspaceId);
      setCreateTaskOpen(false);
      useNavigationStore.getState().navigate('main');

      const created = await useProjectsStore
        .getState()
        .createWorktree(workspaceId, {
          ...createOptions,
          suppressStartPage: taskText.trim().length > 0,
        });
      if (!created || !ownsLocalSend(localAccountEpoch)) return;

      await useChatStore
        .getState()
        .loadAllWorktreeTabs([
          { projectId: workspaceId, worktreeId: created.id },
        ]);

      const wcKey = `${workspaceId}/${created.id}`;
      const wc = useChatStore.getState().worktreeChats[wcKey];
      const chatId = wc?.activeTabId;
      if (!chatId || !ownsLocalSend(localAccountEpoch)) return;
      if (taskText.trim().length === 0) return;

      useChatStore.getState().togglePlanMode({
        projectId: workspaceId,
        worktreeId: created.id,
        chatId,
      });
      await useChatStore.getState().sendMessage(
        taskText,
        undefined,
        {
          projectId: workspaceId,
          worktreeId: created.id,
          chatId,
        },
        undefined,
        { localAccountEpoch },
      );
    },
    [],
  );

  const handleChoosePipeline = useCallback(
    (
      workspaceId: string,
      taskText: string,
      createOptions?: CreateFromOptions,
    ): void => {
      const workspace = projects.find((p) => p.id === workspaceId);
      if (!workspace) return;

      let cwd: string | undefined;
      const repoChoices: PipelineRepoChoice[] = [];
      if (workspace.type === 'single-repo') {
        cwd = workspace.repoPath;
      } else if (workspace.type === 'multi-repo') {
        cwd = workspace.sourceRepoPath;
        if (workspace.sourceRepoPath) {
          repoChoices.push({
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoName: WORKSPACE_ROOT_REPO_NAME,
          });
        }
        for (const repo of workspace.repos) {
          repoChoices.push({ repoId: repo.id, repoName: repo.name });
        }
      }
      if (!cwd) return;

      setCreateTaskOpen(false);
      setTaskPipelineRunError(null);
      setTaskReadyPipelineCtx({
        workspaceId,
        taskText,
        cwd,
        repoChoices,
        createOptions,
      });
    },
    [projects],
  );

  const handleTaskPipelineClose = useCallback((): void => {
    if (taskPipelineRunning) return;
    setTaskReadyPipelineCtx(null);
    setTaskPipelineRunError(null);
    setTaskWatcherSelection(null);
  }, [taskPipelineRunning]);

  const handleTaskPipelineRun = useCallback(
    async (
      pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionContext,
    ): Promise<void> => {
      const ctx = taskReadyPipelineCtx;
      if (!ctx) return;

      setTaskPipelineRunning(true);
      setTaskPipelineRunError(null);

      try {
        useNavigationStore.getState().navigate('main');

        const created = await useProjectsStore
          .getState()
          .createWorktree(
            ctx.workspaceId,
            withStartPageSuppressed(ctx.createOptions),
          );
        if (!created) {
          setTaskPipelineRunning(false);
          setTaskPipelineRunError("Couldn't create the worktree.");
          return;
        }

        useProjectsStore
          .getState()
          .enqueuePendingTaskBranchNaming(
            ctx.workspaceId,
            created.id,
            ctx.taskText,
          );

        usePipelineRunsStore.getState().enqueuePendingExecution({
          projectId: ctx.workspaceId,
          worktreeId: created.id,
          pipelineId,
          pipelineContent: pipeline.content,
          ...(selectedRepoId ? { selectedRepoId } : {}),
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: ctx.taskText } },
          ...(inputs && Object.keys(inputs).length > 0 ? { inputs } : {}),
          pluginCollectionPreferences: pluginCollectionContext.preferences,
          ...(pluginCollectionContext.modelAliasPreferences
            ? {
                modelAliasPreferences:
                  pluginCollectionContext.modelAliasPreferences,
              }
            : {}),
          modelConfig: pluginCollectionContext.modelConfig,
          ...(pluginCollectionContext.pipelinePreferenceLocator
            ? {
                pipelinePreferenceLocator:
                  pluginCollectionContext.pipelinePreferenceLocator,
              }
            : {}),
          ...(pipeline.info.source === 'shared' &&
          pipeline.info.serverId &&
          pipeline.info.remoteId
            ? {
                sharedPipeline: {
                  serverId: pipeline.info.serverId,
                  remoteId: pipeline.info.remoteId,
                },
              }
            : {}),
          pipelineName: pipeline.info.name,
          taskText: ctx.taskText,
          ...(taskWatcherSelection
            ? {
                watcherDestination: taskWatcherSelection.destination,
                ...(taskWatcherSelection.followUpInstruction
                  ? {
                      watcherFollowUpInstruction:
                        taskWatcherSelection.followUpInstruction,
                    }
                  : {}),
              }
            : {}),
        });

        setTaskPipelineRunning(false);
        setTaskReadyPipelineCtx(null);
        setTaskWatcherSelection(null);
      } catch (err: unknown) {
        setTaskPipelineRunning(false);
        const appError = toAppError(resolveClientAppError(err));
        if (appError)
          setTaskPipelineRunError(
            inlineFailureText(
              inlineFailure(appError, "Couldn't start the workflow."),
            ),
          );
      }
    },
    [taskReadyPipelineCtx, taskWatcherSelection],
  );

  const settingsWorkspace = settingsContext
    ? (projects.find(
        (p) => p.id === settingsContext.workspaceId && p.type === 'multi-repo',
      ) as MultiRepoSidebarItem | undefined)
    : undefined;

  const settingsProject = settingsContext
    ? (projects.find(
        (p) => p.id === settingsContext.workspaceId && p.type === 'single-repo',
      ) as SingleRepoSidebarItem | undefined)
    : undefined;
  const settingsCowork = settingsContext
    ? projects.find(
        (p): p is CoworkSidebarItem =>
          p.id === settingsContext.workspaceId && p.type === 'cowork',
      )
    : undefined;
  const settingsChatProject = settingsCowork
    ? (chatProjects.find((project) => project.id === settingsCowork.id) ?? null)
    : null;
  const retrySettingsLazyModals = useCallback(() => {
    setProjectSettingsModal(() => lazy(loadProjectSettingsModal));
    setWorkspaceSettingsModal(() => lazy(loadWorkspaceSettingsModal));
    setChatProjectSettingsModal(() => lazy(loadChatProjectSettingsModal));
    setSettingsLazyRetryKey((key) => key + 1);
  }, []);
  const settingsLazyBoundaryKey = settingsContext
    ? `${settingsLazyRetryKey}:${settingsContext.workspaceId}:${
        settingsContext.worktreeId ?? ''
      }:${settingsContext.initialTab ?? ''}`
    : settingsLazyRetryKey;

  const modalLayer = (
    <>
      {addRepoAdhocContext && (
        <AddRepoToWorktreeModal
          sourceWorkspaceId={addRepoAdhocContext.workspaceId}
          sourceWorktreeId={addRepoAdhocContext.worktreeId}
          onOpenSharedDestination={(workspaceId) => {
            setAddRepoAdhocContext(null);
            setSharedTaskWorkspaceId(workspaceId);
            setCreateTaskOpen(true);
          }}
          onClose={() => setAddRepoAdhocContext(null)}
        />
      )}

      {splitWorkspaceContext && (
        <SplitWorkspaceModal
          workspaceId={splitWorkspaceContext.workspaceId}
          worktreeId={splitWorkspaceContext.worktreeId}
          onClose={() => setSplitWorkspaceContext(null)}
        />
      )}

      {createTaskOpen && (
        <CreateTaskModal
          initialWorkspaceId={sharedTaskWorkspaceId}
          onClose={() => {
            setCreateTaskOpen(false);
            setSharedTaskWorkspaceId(undefined);
          }}
          onChooseChat={(workspaceId, taskText, createOptions) => {
            void handleChooseChat(workspaceId, taskText, createOptions);
          }}
          onChoosePlan={(workspaceId, taskText, createOptions) => {
            void handleChoosePlan(workspaceId, taskText, createOptions);
          }}
          onChoosePipeline={handleChoosePipeline}
        />
      )}

      {taskReadyPipelineCtx && (
        <TaskReadyPipelineModal
          cwd={taskReadyPipelineCtx.cwd}
          repoChoices={taskReadyPipelineCtx.repoChoices}
          onClose={handleTaskPipelineClose}
          onRun={handleTaskPipelineRun}
          isRunning={taskPipelineRunning}
          runError={taskPipelineRunError}
          watcherRecipientGroups={taskWatcherGroups}
          onWatcherSelectionChange={setTaskWatcherSelection}
        />
      )}

      {dispatchPipelineModal}

      {settingsWorkspace && (
        <LazyLoadErrorBoundary
          label="Project settings"
          message="Couldn't load project settings."
          onClose={() => setSettingsContext(null)}
          onRetry={retrySettingsLazyModals}
          resetKey={settingsLazyBoundaryKey}
        >
          <Suspense fallback={null}>
            <WorkspaceSettingsModal
              isOpen
              onClose={() => setSettingsContext(null)}
              workspace={settingsWorkspace}
              onOpenSharedDestination={(workspaceId) =>
                setSettingsContext({ workspaceId, initialTab: 'repositories' })
              }
              initialTab={
                settingsContext?.initialTab === 'share'
                  ? undefined
                  : settingsContext?.initialTab
              }
              driftWorktreeId={settingsContext?.worktreeId}
              startPageIntent={settingsContext?.startPage}
              onDelete={() => setSettingsContext(null)}
            />
          </Suspense>
        </LazyLoadErrorBoundary>
      )}

      {settingsProject && (
        <LazyLoadErrorBoundary
          label="Project settings"
          message="Couldn't load project settings."
          onClose={() => setSettingsContext(null)}
          onRetry={retrySettingsLazyModals}
          resetKey={settingsLazyBoundaryKey}
        >
          <Suspense fallback={null}>
            <ProjectSettingsModal
              isOpen
              onClose={() => setSettingsContext(null)}
              project={settingsProject}
              onOpenSharedDestination={(workspaceId) =>
                setSettingsContext({ workspaceId, initialTab: 'repositories' })
              }
              initialTab={
                settingsContext?.initialTab === 'details' ||
                settingsContext?.initialTab === 'scripts' ||
                settingsContext?.initialTab === 'hooks' ||
                settingsContext?.initialTab === 'environment' ||
                settingsContext?.initialTab === 'code-graph' ||
                settingsContext?.initialTab === 'start-page'
                  ? settingsContext.initialTab
                  : undefined
              }
              driftWorktreeId={settingsContext?.worktreeId}
              startPageIntent={settingsContext?.startPage}
            />
          </Suspense>
        </LazyLoadErrorBoundary>
      )}

      {settingsCowork && settingsChatProject && (
        <LazyLoadErrorBoundary
          label="Cowork project settings"
          message="Couldn't load Cowork project settings."
          onClose={() => setSettingsContext(null)}
          onRetry={retrySettingsLazyModals}
          resetKey={settingsLazyBoundaryKey}
        >
          <Suspense fallback={null}>
            <ChatProjectSettingsModal
              isOpen
              project={settingsChatProject}
              externalPath={settingsCowork.externalPath}
              initialTab={
                settingsContext?.initialTab === 'environment' ||
                settingsContext?.initialTab === 'share'
                  ? settingsContext.initialTab
                  : 'general'
              }
              onClose={() => setSettingsContext(null)}
              onSave={updateChatProject}
              onDelete={deleteChatProject}
            />
          </Suspense>
        </LazyLoadErrorBoundary>
      )}

      {teardownError && (
        <TeardownFailureDialog
          error={teardownError}
          isRetrying={isTeardownRetrying}
          onRetry={() => {
            setIsTeardownRetrying(true);
            setTeardownError(null);
            void requestArchiveWorktree(
              teardownError.projectId,
              teardownError.worktreeId,
              {
                deleteBranch: teardownError.deleteBranch,
                expectedBranchName: teardownError.expectedBranchName,
                lockAfterArchive: teardownError.lockAfterArchive,
                deleteWithoutRetentionIfMissing:
                  teardownError.deleteWithoutRetentionIfMissing,
              },
            )
              .catch((err: unknown) => {
                if (err instanceof TeardownFailedError) {
                  setTeardownError(err);
                  return;
                }
                const appError = toAppError(resolveClientAppError(err));
                if (appError)
                  showWorktreeLifecycleFailure(
                    appError,
                    "Couldn't archive the worktree.",
                  );
              })
              .finally(() => setIsTeardownRetrying(false));
          }}
          onSkipTeardown={() => {
            setTeardownError(null);
            requestArchiveWithoutTeardown(
              teardownError.projectId,
              teardownError.worktreeId,
              {
                deleteBranch: teardownError.deleteBranch,
                expectedBranchName: teardownError.expectedBranchName,
                lockAfterArchive: teardownError.lockAfterArchive,
                deleteWithoutRetentionIfMissing:
                  teardownError.deleteWithoutRetentionIfMissing,
              },
            );
          }}
          onCancel={() => setTeardownError(null)}
        />
      )}

      {pendingWorkspaceRepair && (
        <Suspense fallback={null}>
          <WorkspaceRepairDialog
            workspaceName={pendingWorkspaceRepair.workspaceName}
            worktreeId={pendingWorkspaceRepair.id}
            branchName={pendingWorkspaceRepair.branchName}
            issues={pendingWorkspaceRepair.repairIssues}
            isPending={workspaceRepairPending}
            onRepair={(restoreClaudeMd) => {
              void repairPendingWorkspaceWorktree(restoreClaudeMd);
            }}
            onCancel={() => {
              void cancelPendingWorkspaceRepair();
            }}
          />
        </Suspense>
      )}

      {pendingHookChatPluginInstallPrompt && (
        <Suspense fallback={null}>
          <HookChatPluginInstallDialog
            worktreeLabel={pendingHookChatPluginInstallPrompt.worktreeLabel}
            items={pendingHookChatPluginInstallPrompt.items}
            onClose={dismissPendingHookChatPluginInstallPrompt}
          />
        </Suspense>
      )}

      {pendingRecommendedPluginPrompt &&
        !pendingHookChatPluginInstallPrompt && (
          <Suspense fallback={null}>
            <RecommendedPluginsPromptDialog
              prompt={pendingRecommendedPluginPrompt}
            />
          </Suspense>
        )}
    </>
  );

  return (
    <div className="relative h-full">
      {showEmptyState ? (
        <Suspense fallback={null}>
          <HomeSurface variant="embedded" />
        </Suspense>
      ) : (
        <div
          ref={splitLayoutRef}
          className="flex h-full min-h-0 flex-col lg:flex-row"
        >
          <div
            className={selectedWorktreeSplitLocked ? 'hidden' : 'contents'}
            data-main-page-hidden={
              selectedWorktreeSplitLocked ? 'true' : undefined
            }
            data-testid="worktree-central-panels"
          >
            <WorktreePart
              projectId={shownChatSelection?.projectId ?? null}
              worktreeId={shownChatSelection?.worktreeId ?? null}
              viewModeReady={viewModeReady}
              visible={isWorktreeSurfaceVisible({
                activePage,
                settingsOpen,
                splitLocked: selectedWorktreeSplitLocked,
                archivedViewerOpen: archivedWorktreeViewer !== null,
                archivedOverviewOpen: archivedOverviewWorkspaceId !== null,
              })}
              pageShown={activePage === 'main'}
              topBarShown={
                archivedWorktreeViewer === null &&
                archivedOverviewWorkspaceId === null
              }
              onOpenSettingsTab={handleOpenSettingsTab}
            />
          </div>

          {selectedWorktreeSplitLocked && worktreeChatSelection && (
            <Suspense fallback={null}>
              <SplitWorkflowView
                projectId={worktreeChatSelection.projectId}
                worktreeId={worktreeChatSelection.worktreeId}
              />
            </Suspense>
          )}
        </div>
      )}

      {archivedWorktreeViewer !== null ? (
        <Surface
          variant="pane"
          dragRegion={false}
          className="absolute inset-0 z-30"
        >
          <ArchivedContainerView
            workspaceId={archivedWorktreeViewer.workspaceId}
            containerId={archivedWorktreeViewer.containerId}
            onClose={closeArchivedViewerToOverview}
          />
        </Surface>
      ) : archivedOverviewWorkspaceId !== null ? (
        <Surface
          variant="pane"
          dragRegion={false}
          className="absolute inset-0 z-30"
        >
          <MoreWorktreesOverviewPage
            key={archivedOverviewWorkspaceId}
            workspaceId={archivedOverviewWorkspaceId}
            onClose={closeArchivedOverview}
          />
        </Surface>
      ) : null}

      {modalLayer}
    </div>
  );
}
