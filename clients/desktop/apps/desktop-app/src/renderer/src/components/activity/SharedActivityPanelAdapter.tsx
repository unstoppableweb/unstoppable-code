import { countActivityPullRequests } from '@canopy/protocol/pull-requests';
import {
  ActivitySectionChromeContext,
  PanelSection,
} from '@/components/shared/panel-section';
import { useActivityEventSubscriptions } from '@/hooks/useActivityEventSubscriptions';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import {
  OPT_IN_ACTIVITY_SECTION_IDS,
  partialScopeActivityCardEmptyTitle,
  projectServesActivitySection,
  scopeServesActivitySection,
} from '@/lib/panels/scope-panel-kinds';
import { requestComposerAction } from '@/lib/composerShortcutRequests';
import { isCoworkChatTarget } from '@/lib/cowork';
import { earlyAccessTitle } from '@/lib/earlyAccessTitles';
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import { useWorkspaceAccess } from '@/lib/workspace-access';
import { useActivitySectionRevealStore } from '@/stores/activitySectionRevealStore';
import { useActivityStore } from '@/stores/activityStore';
import {
  isActivityCardOpen,
  useActivityCardStore,
} from '@/stores/activityCardStore';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import {
  useActiveChatTabRenderState,
  useChatStore,
  useWorktreeChatRenderState,
} from '@/stores/chatStore';
import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import {
  activityFailurePlace,
  raiseActivityFailure,
} from '@/stores/actionFailureStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useHooksStore } from '@/stores/hooksStore';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useScriptsStore } from '@/stores/scriptsStore';
import {
  DEFAULT_ACTIVITY_SECTION_ORDER,
  isActivitySectionId,
  resolveActivitySectionOrder,
} from '@canopy/desktop-shared/constants/activity';
import type {
  ActivitySectionId,
  ActivitySurface,
  WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { usePanelVisible } from '@canopy/ui-app/panel-contexts';
import { isActivitySectionVisibleForTarget } from '@canopy/app-state';
import type {
  RemoteControlChatTodoProjection,
  RemoteControlWorktreeSummaryEntity,
} from '@canopy/protocol/remote-control/shell';
import {
  changedFilesHeaderHasContent,
  ActivityPanel as SharedActivityPanel,
  type ActivityPanelExtraSection,
  type ActivityPanelHostActions,
  type ActivityPanelSectionOverride,
} from '@canopy/ui-app';
import {
  HeaderActionButton,
  RefreshButton,
} from '@canopy/ui-shared/components';
import { RefreshSpinnerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { formatRelativeTime } from '@canopy/ui-shared/lib';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/shallow';
import { CloudMcpServersSectionBody } from './CloudMcpServersSection';
import {
  useCloudMcpServersHeaderChrome,
  useCloudMcpServersModel,
} from './cloud-mcp-servers-model';
import {
  getActivitySectionsForSurface,
  McpServersActivitySectionBody,
  useAttachmentsHeaderChrome,
  useCloudWorkspaceFilesHeaderChrome,
  useBackgroundProcessesHeaderChrome,
  useHooksHeaderChrome,
  useMcpServersActivityModel,
  useMcpServersHeaderChrome,
  useNotesHeaderChrome,
  usePipelineRunsHeaderChrome,
  usePlansHeaderChrome,
  usePromptsHeaderChrome,
  usePullRequestHeaderChrome,
  useScriptsHeaderChrome,
  useSummaryHeaderChrome,
  useTodoHeaderChrome,
} from './activity-sections';
import { useBackgroundProcessesSectionHostModel } from './BackgroundProcessesSection';
import { usePairedSummaryLoad } from './SummarySection';
import { usePairedPlansLoad, usePairedPlansRead } from './PlansSection';
import { useChangedFilesSectionHostModel } from './ChangedFilesSection';
import { useChatPluginsHasContent } from './ChatPluginsSection';
import { CostActivityScopeContext } from './cost/CostActivityScopeContext';
import { CostActivityScopeHost } from './cost/CostActivityScopeHost';
import { useHooksSectionHostModel } from './HooksSection';
import {
  recallMcpSectionContent,
  rememberMcpSectionContent,
} from './mcpSectionContentMemory';
import { MemorySection } from './MemorySection';
import { SettingsGearButton } from './RunOutputControls';
import { useScriptsSectionHostModel } from './ScriptsSection';
import { startScriptRunsHydration } from './script-runs-hydration';
import { useAutoExpandActivityRail } from './useAutoExpandActivityRail';
import { useActivitySectionOrder } from './useActivitySectionOrder';
import {
  usePairedActivityReads,
  usePairedPullRequestReads,
  usePairedSummaryRefresh,
} from './usePairedActivityReads';
import { PairedActivityUpdateNotice } from './PairedActivityUpdateNotice';
import { usePairedPullRequestLoad } from './PullRequestSection';
import { useHiddenRailContentMounted } from './useHiddenRailContentMounted';

const LazyCostActivityPreviewSection = lazy(() =>
  import('./cost/CostActivityPreviewSection').then((module) => ({
    default: module.CostActivityPreviewSection,
  })),
);
const LazyCostActivityTotalLabel = lazy(() =>
  import('./cost/CostActivityHeaderParts').then((module) => ({
    default: module.CostActivityTotalLabel,
  })),
);
const LazyCostActivityRefreshAction = lazy(() =>
  import('./cost/CostActivityHeaderParts').then((module) => ({
    default: module.CostActivityRefreshAction,
  })),
);

const OUTPUT_UNLOAD_DEBOUNCE_MS = 5000;
const outputUnloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
const EMPTY_PROCESSES = [] as const;

const NO_LOCAL_MCP = { servers: [], sharedConnections: [], loading: false };

function parseWorktreeKey(
  key: string,
): { projectId: string; worktreeId: string } | null {
  const separator = key.indexOf('/');
  if (separator <= 0 || separator === key.length - 1) return null;
  return {
    projectId: key.slice(0, separator),
    worktreeId: key.slice(separator + 1),
  };
}

function cancelOutputUnload(key: string): void {
  const timer = outputUnloadTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  outputUnloadTimers.delete(key);
}

function scheduleOutputUnload(key: string): void {
  cancelOutputUnload(key);
  outputUnloadTimers.set(
    key,
    setTimeout(() => {
      outputUnloadTimers.delete(key);
      const parsed = parseWorktreeKey(key);
      if (!parsed) return;
      useScriptsStore
        .getState()
        .unloadWorktreeRuns(parsed.projectId, parsed.worktreeId);
      useHooksStore
        .getState()
        .unloadWorktreeRuns(parsed.projectId, parsed.worktreeId);
    }, OUTPUT_UNLOAD_DEBOUNCE_MS),
  );
}

function NativeBody({ body }: { readonly body: ReactNode }): JSX.Element {
  return (
    <ActivitySectionChromeContext.Provider value="body-only">
      {body}
    </ActivitySectionChromeContext.Provider>
  );
}

function PairedActivityUpdateRow({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element {
  return (
    <NativeBody body={<PairedActivityUpdateNotice projectId={projectId} />} />
  );
}

const EXTRA_SECTION_IDS = new Set<ActivitySectionId>([
  'plugins',
  'memory',
  'notes',
  'prompts',
  'attachments',
  'workspace-files',
]);

const SECTION_CONTAINER_TEST_IDS: Partial<Record<ActivitySectionId, string>> = {
  summary: 'activity-summary-section',
  'changed-files': 'changed-files-section',
  plans: 'activity-plans-section',
  cost: 'activity-section-cost',
};

export interface SharedActivityPanelAdapterProps {
  readonly worktreeSelection?: WorktreeSelection | null;
  readonly layout?: 'stack' | 'card';
}

export function SharedActivityPanelAdapter({
  worktreeSelection,
  layout = 'stack',
}: SharedActivityPanelAdapterProps = {}): JSX.Element {
  useActivityEventSubscriptions();
  const storedSelection = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree =
    worktreeSelection !== undefined ? worktreeSelection : storedSelection;

  const scopeCapabilities = useScopeCapabilities({
    projectId: selectedWorktree?.projectId ?? '',
  });
  const { costInsights } = scopeCapabilities;
  const costEntry =
    selectedWorktree &&
    !isBotProjectId(selectedWorktree.projectId) &&
    costInsights === true
      ? selectedWorktree
      : null;

  const railShown = usePanelVisible();
  const contentMounted = useHiddenRailContentMounted(
    railShown || layout === 'card',
    selectedWorktree
      ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
      : null,
  );
  if (!contentMounted) {
    return <div data-testid="activity-panel" data-activity-pending="" />;
  }

  return (
    <CostActivityScopeHost
      projectId={costEntry?.projectId ?? null}
      worktreeId={costEntry?.worktreeId ?? null}
    >
      {scopeServesActivitySection(scopeCapabilities, 'mcp-servers') ? (
        <SharedActivityPanelAdapterWithLocalMcp
          worktreeSelection={worktreeSelection}
          layout={layout}
          mcpScope={{
            projectId: selectedWorktree?.projectId ?? '',
            worktreeId: selectedWorktree?.worktreeId ?? '',
          }}
        />
      ) : (
        <SharedActivityPanelAdapterContents
          worktreeSelection={worktreeSelection}
          layout={layout}
          detectedMcp={null}
        />
      )}
    </CostActivityScopeHost>
  );
}

type LocalMcpModel = ReturnType<typeof useMcpServersActivityModel>;

function SharedActivityPanelAdapterWithLocalMcp({
  mcpScope,
  ...props
}: SharedActivityPanelAdapterProps & {
  readonly mcpScope: {
    readonly projectId: string;
    readonly worktreeId: string;
  };
}): JSX.Element {
  const detectedMcp = useMcpServersActivityModel(mcpScope);
  return (
    <SharedActivityPanelAdapterContents {...props} detectedMcp={detectedMcp} />
  );
}

function ActivityActionFailure({
  projectId,
  worktreeId,
  card,
}: WorktreeSelection & { readonly card: boolean }): JSX.Element {
  const panelVisible = usePanelVisible();
  const cardOpen = useActivityCardStore(
    (state) =>
      card &&
      isActivityCardOpen(state, makeWorktreePanelKey(projectId, worktreeId)),
  );
  return (
    <ActionFailureBanner
      place={activityFailurePlace({ projectId, worktreeId })}
      shown={card ? cardOpen : panelVisible}
      inset="sections"
    />
  );
}

function SharedActivityPanelAdapterContents({
  worktreeSelection,
  layout = 'stack',
  detectedMcp,
}: SharedActivityPanelAdapterProps & {
  readonly detectedMcp: LocalMcpModel | null;
}): JSX.Element {
  const access = useWorkspaceAccess();

  const costActivity = useContext(CostActivityScopeContext);

  const storedSelection = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree =
    worktreeSelection !== undefined ? worktreeSelection : storedSelection;
  const selectedWorktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;

  const lastOutputWorktreeKeyRef = useRef<string | null>(null);
  const scopeCapabilities = useScopeCapabilities({
    projectId: selectedWorktree?.projectId ?? '',
  });
  const loadsScripts = isActivitySectionVisibleForTarget(
    'scripts',
    undefined,
    scopeCapabilities,
  );
  const loadsHooks = isActivitySectionVisibleForTarget(
    'hooks',
    undefined,
    scopeCapabilities,
  );

  useEffect(() => {
    const previousKey = lastOutputWorktreeKeyRef.current;
    if (previousKey && previousKey !== selectedWorktreeKey) {
      scheduleOutputUnload(previousKey);
    }
    lastOutputWorktreeKeyRef.current = selectedWorktreeKey;
    if (!selectedWorktree || !selectedWorktreeKey) return;

    cancelOutputUnload(selectedWorktreeKey);
    const stopScriptsHydration = loadsScripts
      ? startScriptRunsHydration({
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
          loadWorktreeRuns: (pId, wtId) =>
            useScriptsStore.getState().loadWorktreeRuns(pId, wtId),
        })
      : undefined;
    if (loadsHooks) {
      void useHooksStore
        .getState()
        .loadWorktreeRuns(
          selectedWorktree.projectId,
          selectedWorktree.worktreeId,
        )
        .catch(() => undefined);
    }
    return (): void => {
      stopScriptsHydration?.();
      scheduleOutputUnload(selectedWorktreeKey);
    };
  }, [selectedWorktree, selectedWorktreeKey, loadsScripts, loadsHooks]);

  const projectId = selectedWorktree?.projectId ?? null;
  const [memoryState, setMemoryState] = useState<{
    projectId: string | null;
    empty: boolean;
  } | null>(null);
  const onMemoryEmptyChange = useCallback(
    (empty: boolean) => {
      setMemoryState((current) => {
        const known =
          current !== null && current.projectId === projectId
            ? current.empty
            : true;
        return known === empty ? current : { projectId, empty };
      });
    },
    [projectId],
  );
  const memoryEmpty =
    memoryState && memoryState.projectId === projectId
      ? memoryState.empty
      : true;

  const chromeScope = {
    projectId: selectedWorktree?.projectId ?? '',
    worktreeId: selectedWorktree?.worktreeId ?? '',
  };
  const selectedChromeScope = selectedWorktree ? chromeScope : undefined;
  const worktreeKey = `${chromeScope.projectId}/${chromeScope.worktreeId}`;
  const summary = useActivityStore(
    (state) => state.worktreeSummaries[worktreeKey],
  );
  const summaryGenerating = useActivityStore(
    (state) => state.summaryGenerating[worktreeKey] === true,
  );
  const sectionExpandRequests = useActivitySectionRevealStore(
    (state) => state.expandRequests[worktreeKey],
  );
  const pairedReads = usePairedActivityReads(chromeScope.projectId);
  const pairedNeedsUpdate = pairedReads === 'update';
  const plansSkipped = useActivityStore(
    (state) =>
      (state.trackedPlanSkipped[
        `${chromeScope.projectId}/${chromeScope.worktreeId}`
      ] ?? 0) > 0,
  );
  const plansUnread = usePairedPlansRead(chromeScope) === 'unread';
  const worktreeSummaryEnabled = useActivityStore(
    (state) => state.worktreeSummaryEnabled,
  );
  const summaryRefreshable = usePairedSummaryRefresh(chromeScope.projectId);
  const summaryRefreshEnabled =
    pairedReads === 'local' ? worktreeSummaryEnabled : summaryRefreshable;
  const summaryGenerationFailed = useObservabilityStore((state) => {
    if (layout !== 'card' || !summaryRefreshEnabled || pairedReads !== 'local')
      return false;
    const latest = state.recentEntries.find(
      (entry) =>
        entry.eventType === 'worktree_summary' &&
        entry.projectId === chromeScope.projectId &&
        entry.worktreeId === chromeScope.worktreeId,
    );
    return (
      latest?.status === 'failure' &&
      (!summary || latest.startedAt > summary.generatedAt)
    );
  });
  usePairedSummaryLoad(chromeScope.projectId, chromeScope.worktreeId);
  usePairedPullRequestLoad(chromeScope.projectId, chromeScope.worktreeId);
  usePairedPlansLoad(chromeScope.projectId, chromeScope.worktreeId);
  const refreshWorktreeSummary = useActivityStore(
    (state) => state.refreshWorktreeSummary,
  );
  const activeChatTabId = useWorktreeChatRenderState(
    worktreeKey,
    (chat) => chat?.activeTabId,
  );
  const activeChatTab = useActiveChatTabRenderState(
    worktreeKey,
    useShallow(({ tab }) => ({
      readOnly: tab?.readOnly,
      status: tab?.status,
      currentTodos: tab?.currentTodos,
      currentTaskTodos: tab?.currentTaskTodos,
    })),
  );
  const activeChat = useMemo(
    () => ({ activeTabId: activeChatTabId, ...activeChatTab }),
    [activeChatTabId, activeChatTab],
  );
  const worktreeSummaries = useMemo<
    readonly RemoteControlWorktreeSummaryEntity[]
  >(() => {
    if (!selectedWorktree || !summary) return [];
    return [
      {
        localId: selectedWorktree.worktreeId,
        workspaceLocalId: selectedWorktree.projectId,
        worktreeLocalId: selectedWorktree.worktreeId,
        title: summary.title,
        description: summary.description,
        highlights: summary.highlights,
        repos: summary.repos,
        generatedAt: summary.generatedAt,
        lastFullRefreshAt: summary.lastFullRefreshAt,
        generating: summaryGenerating,
      },
    ];
  }, [selectedWorktree, summary, summaryGenerating]);
  const todoLists = useMemo<readonly RemoteControlChatTodoProjection[]>(() => {
    if (!selectedWorktree || !activeChat.activeTabId) return [];
    const ordinaryTodos = (activeChat.currentTodos ?? []).map((item) => ({
      ...item,
      id: `todo:${item.id}`,
    }));
    return [
      {
        localId: activeChat.activeTabId,
        workspaceLocalId: selectedWorktree.projectId,
        worktreeLocalId: selectedWorktree.worktreeId,
        chatId: activeChat.activeTabId,
        items: [...ordinaryTodos, ...(activeChat.currentTaskTodos ?? [])],
      },
    ];
  }, [activeChat, selectedWorktree]);
  const hostActions = useMemo<ActivityPanelHostActions>(
    () =>
      !summaryRefreshable
        ? {}
        : {
            onRefreshSummary: (): void => {
              if (!selectedWorktree) return;
              void refreshWorktreeSummary(
                selectedWorktree.projectId,
                selectedWorktree.worktreeId,
              );
            },
          },
    [summaryRefreshable, refreshWorktreeSummary, selectedWorktree],
  );
  const processes = useActivityStore(
    (state) => state.bgProcesses[worktreeKey] ?? EMPTY_PROCESSES,
  );
  const backgroundTasksSection = useBackgroundProcessesSectionHostModel({
    ...chromeScope,
    processes,
  });
  const mcpDetectedContent =
    detectedMcp !== null &&
    (detectedMcp.notice !== undefined ||
      detectedMcp.error != null ||
      detectedMcp.servers.length > 0 ||
      detectedMcp.sharedConnections.length > 0 ||
      (detectedMcp.warnings?.length ?? 0) > 0);
  const runsLocalMcp = detectedMcp !== null;
  const mcpInitializing = detectedMcp?.initializing ?? false;
  useEffect(() => {
    if (!runsLocalMcp || mcpInitializing) return;
    rememberMcpSectionContent(worktreeKey, mcpDetectedContent);
  }, [runsLocalMcp, mcpInitializing, mcpDetectedContent, worktreeKey]);
  const cloudMcp = useCloudMcpServersModel(chromeScope);
  const mcpHasContent = cloudMcp.active
    ? cloudMcp.loading || cloudMcp.servers.length > 0 || cloudMcp.error !== null
    : detectedMcp?.initializing
      ? detectedMcp.sharedConnections.length > 0 ||
        (recallMcpSectionContent(worktreeKey) ?? true)
      : mcpDetectedContent;
  const mcpRefreshAction = (
    <RefreshButton
      onClick={(): void => {
        void (cloudMcp.active ? cloudMcp.refresh() : detectedMcp?.refresh());
      }}
      busy={
        cloudMcp.active ? cloudMcp.loading : (detectedMcp?.loading ?? false)
      }
      ariaLabel="Refresh MCP servers"
      dataTestId="mcp-servers-card-refresh"
    />
  );
  const scriptsSection = useScriptsSectionHostModel(chromeScope);
  const {
    headerAction: changedFilesHeaderAction,
    headerSubtitle: changedFilesHeaderSubtitle,
    totalFileCount: changedFilesTotalFileCount,
    ...changedFilesSection
  } = useChangedFilesSectionHostModel({
    ...chromeScope,
    card: layout === 'card',
  });
  const {
    hasProject: _hooksHasProject,
    headerAction: hooksPauseAllAction,
    ...hooksSection
  } = useHooksSectionHostModel({ ...chromeScope, active: loadsHooks });
  void _hooksHasProject;
  const { onOpenSettingsTab } = usePanelHostState();
  const scriptsHeaderAction = onOpenSettingsTab ? (
    <SettingsGearButton
      onClick={(): void => onOpenSettingsTab('scripts')}
      label="Open scripts settings"
    />
  ) : null;
  const hooksGearAction = onOpenSettingsTab ? (
    <SettingsGearButton
      onClick={(): void => onOpenSettingsTab('hooks')}
      label="Open hooks settings"
    />
  ) : null;
  const hooksHeaderAction =
    hooksPauseAllAction || hooksGearAction ? (
      <div
        className={
          layout === 'card' ? 'flex flex-col' : 'flex items-center gap-0.5'
        }
      >
        {hooksPauseAllAction}
        {hooksGearAction}
      </div>
    ) : null;
  const costHeaderSubtitle =
    costActivity !== null && costActivity.value !== null ? (
      <Suspense fallback={null}>
        <LazyCostActivityTotalLabel store={costActivity.store} />
      </Suspense>
    ) : null;
  const localMcpChrome = useMcpServersHeaderChrome(detectedMcp ?? NO_LOCAL_MCP);
  const cloudMcpChrome = useCloudMcpServersHeaderChrome(cloudMcp);
  const backgroundProcessesChrome = useBackgroundProcessesHeaderChrome(
    processes,
    chromeScope.projectId,
  );
  const headerChrome = {
    summary: useSummaryHeaderChrome(selectedChromeScope),
    'changed-files': {
      subtitle: changedFilesHeaderSubtitle,
      collapsedIconColor:
        (changedFilesTotalFileCount ?? 0) > 0 ? 'amber' : 'muted',
    },
    'pull-request': usePullRequestHeaderChrome(chromeScope),
    'background-processes': backgroundProcessesChrome,
    'mcp-servers': cloudMcp.active ? cloudMcpChrome : localMcpChrome,
    plans: usePlansHeaderChrome(selectedChromeScope),
    'pipeline-runs': usePipelineRunsHeaderChrome(selectedChromeScope),
    cost: {
      subtitle: costHeaderSubtitle,
      collapsedIconColor: costActivity?.hasContent ? 'blue' : 'muted',
    },
    scripts: useScriptsHeaderChrome(chromeScope),
    hooks: useHooksHeaderChrome(chromeScope),
    todo: useTodoHeaderChrome(selectedChromeScope),
    plugins: { subtitle: undefined, collapsedIconColor: 'muted' as const },
    memory: { subtitle: undefined, collapsedIconColor: 'muted' as const },
    notes: useNotesHeaderChrome(chromeScope.projectId),
    prompts: usePromptsHeaderChrome(chromeScope.projectId),
    attachments: useAttachmentsHeaderChrome(chromeScope),
    'workspace-files': useCloudWorkspaceFilesHeaderChrome(
      chromeScope.projectId,
    ),
    terminals: { subtitle: undefined, collapsedIconColor: 'muted' as const },
  } as const;
  const sectionHasContent: Partial<Record<ActivitySectionId, boolean>> = {
    summary:
      summary !== undefined ||
      summaryGenerationFailed ||
      pairedNeedsUpdate ||
      (summaryGenerating && pairedReads !== 'local'),
    'changed-files': changedFilesHeaderHasContent({
      totalCount: changedFilesTotalFileCount ?? 0,
      notices: changedFilesSection.changedFiles?.notices,
    }),
    'pull-request': headerChrome['pull-request'].hasContent,
    'background-processes': processes.length > 0 || pairedNeedsUpdate,
    'mcp-servers': mcpHasContent,
    plans:
      headerChrome.plans.collapsedIconColor !== 'muted' ||
      pairedNeedsUpdate ||
      plansSkipped ||
      plansUnread,
    'pipeline-runs': headerChrome['pipeline-runs'].hasContent,
    cost: costActivity?.hasContent === true,
    scripts: headerChrome.scripts.collapsedIconColor !== 'muted',
    hooks: headerChrome.hooks.collapsedIconColor !== 'muted',
    todo: headerChrome.todo.collapsedIconColor !== 'muted',
    plugins: useChatPluginsHasContent(
      chromeScope.projectId,
      chromeScope.worktreeId,
    ),
    memory: !memoryEmpty,
    notes: headerChrome.notes.collapsedIconColor !== 'muted',
    prompts: headerChrome.prompts.collapsedIconColor !== 'muted',
    attachments: headerChrome.attachments.hasContent,
    'workspace-files': headerChrome['workspace-files'].hasContent,
    terminals: false,
  };
  const sectionHasAction: Partial<Record<ActivitySectionId, boolean>> = {
    summary:
      summaryRefreshEnabled || (summaryGenerating && pairedReads === 'local'),
    'mcp-servers': true,
    plans: pairedReads === 'local',
    'pipeline-runs': true,
    cost: true,
    scripts: scriptsHeaderAction != null,
    hooks: hooksHeaderAction != null,
    notes: true,
    prompts: true,
    attachments: true,
    'workspace-files': scopeCapabilities.cloudWorkspaceFileWrite === true,
    memory: true,
    plugins: true,
  };
  const surface: ActivitySurface =
    projectId !== null && isCoworkChatTarget(projectId) ? 'cowork' : 'worktree';
  useAutoExpandActivityRail({
    surface,
    sectionHasContent: {
      ...sectionHasContent,
      plans: headerChrome.plans.collapsedIconColor !== 'muted',
    },
  });
  const isWorkWorkspace = projectId !== null && isCoworkChatTarget(projectId);
  const workSectionOrder = useActivityCardStore(
    (state) => state.workSectionOrder,
  );
  const setWorkSectionOrder = useActivityCardStore(
    (state) => state.setWorkSectionOrder,
  );
  const projectSectionOrder = useProjectsStore(
    useShallow((state): ActivitySectionId[] => {
      if (!projectId) return DEFAULT_ACTIVITY_SECTION_ORDER;
      const project = state.projects.find((item) => item.id === projectId);
      return resolveActivitySectionOrder(
        project && project.type !== 'cowork'
          ? project.activitySectionOrder
          : undefined,
      );
    }),
  );
  const savedWorkOrder = useMemo(
    () =>
      resolveActivitySectionOrder(workSectionOrder.filter(isActivitySectionId)),
    [workSectionOrder],
  );
  const sectionOrder = isWorkWorkspace ? savedWorkOrder : projectSectionOrder;
  const reorderActivitySections = useProjectsStore(
    (state) => state.reorderActivitySections,
  );

  const projectServedOptIn = [...OPT_IN_ACTIVITY_SECTION_IDS]
    .filter((id) => projectServesActivitySection(projectId ?? '', id))
    .join(',');
  const sections = useMemo(
    () =>
      getActivitySectionsForSurface(surface).filter(
        (section) =>
          (!OPT_IN_ACTIVITY_SECTION_IDS.has(section.id) ||
            (scopeServesActivitySection(scopeCapabilities, section.id) &&
              projectServedOptIn.split(',').includes(section.id))) &&
          !(
            section.id === 'cost' &&
            typeof projectId === 'string' &&
            isBotProjectId(projectId)
          ),
      ),
    [projectId, projectServedOptIn, scopeCapabilities, surface],
  );
  const cardEmptyTitle = useMemo(
    () => partialScopeActivityCardEmptyTitle(scopeCapabilities, sections),
    [scopeCapabilities, sections],
  );
  const renderedSections = useMemo(
    () =>
      selectedWorktree
        ? sections.map((section) => ({
            definition: section,
            body: (
              <NativeBody
                body={
                  section.id === 'cost' ? (
                    costActivity ? (
                      <Suspense fallback={null}>
                        <LazyCostActivityPreviewSection
                          scope={costActivity.scope}
                          store={costActivity.store}
                          expandedCard={layout === 'card'}
                        />
                      </Suspense>
                    ) : null
                  ) : section.id === 'memory' ? (
                    <MemorySection
                      projectId={selectedWorktree.projectId}
                      worktreeId={selectedWorktree.worktreeId}
                      onEmptyChange={onMemoryEmptyChange}
                    />
                  ) : section.id === 'mcp-servers' ? (
                    cloudMcp.active ? (
                      <CloudMcpServersSectionBody model={cloudMcp} />
                    ) : detectedMcp !== null ? (
                      <McpServersActivitySectionBody model={detectedMcp} />
                    ) : null
                  ) : (
                    section.render({
                      projectId: selectedWorktree.projectId,
                      worktreeId: selectedWorktree.worktreeId,
                    })
                  )
                }
              />
            ),
          }))
        : [],
    [
      cloudMcp,
      costActivity,
      detectedMcp,
      layout,
      onMemoryEmptyChange,
      sections,
      selectedWorktree,
    ],
  );
  const mcpAddEnabled =
    Boolean(activeChat.activeTabId) &&
    activeChat.readOnly !== true &&
    activeChat.status !== 'streaming';
  const openMcpAdd = (): void => {
    if (!selectedWorktree || !activeChat.activeTabId) return;
    const opened = requestComposerAction(
      {
        scope: 'chat',
        projectId: selectedWorktree.projectId,
        worktreeId: selectedWorktree.worktreeId,
        chatId: activeChat.activeTabId,
      },
      'plugins',
    );
    if (!opened) {
      raiseActivityFailure(selectedWorktree, {
        source: 'activity-add-mcp',
        message: 'Open this chat to add an MCP server.',
      });
    }
  };
  const sectionActions: Partial<Record<ActivitySectionId, () => void>> = {
    ...(summaryRefreshEnabled && !summaryGenerating
      ? { summary: hostActions.onRefreshSummary }
      : {}),
    ...(mcpAddEnabled ? { 'mcp-servers': openMcpAdd } : {}),
    ...(onOpenSettingsTab && access.mode !== 'read-only'
      ? {
          hooks: (): void => onOpenSettingsTab('hooks'),
          scripts: (): void => onOpenSettingsTab('scripts'),
        }
      : {}),
  };
  const pairedPrReads = usePairedPullRequestReads(chromeScope.projectId);
  const prCount = useGitHubStore((state) =>
    countActivityPullRequests(state.prStatuses[worktreeKey]?.repos ?? []),
  );
  const diffStats = useProjectsStore((state) =>
    layout === 'card' ? state.diffStats[worktreeKey] : undefined,
  );
  const hasLineCounts =
    diffStats !== undefined &&
    (diffStats.insertions > 0 || diffStats.deletions > 0);
  const sectionCardValues: Partial<Record<ActivitySectionId, ReactNode>> =
    layout === 'card'
      ? {
          ...(summary
            ? { summary: formatRelativeTime(summary.generatedAt) }
            : {}),
          'changed-files': changedFilesSection.changedFiles?.notices?.length ? (
            changedFilesHeaderSubtitle
          ) : diffStats && hasLineCounts ? (
            <>
              {diffStats.insertions > 0 ? (
                <span className="fg-success">+{diffStats.insertions}</span>
              ) : null}
              {diffStats.insertions > 0 && diffStats.deletions > 0 ? ' ' : null}
              {diffStats.deletions > 0 ? (
                <span className="fg-destructive">-{diffStats.deletions}</span>
              ) : null}
            </>
          ) : (
            (changedFilesTotalFileCount?.toString() ?? '')
          ),
          'pull-request':
            pairedPrReads === 'update' ? 'Update needed' : String(prCount),
          'mcp-servers': String(
            cloudMcp.active
              ? cloudMcp.servers.length
              : (detectedMcp?.servers.length ?? 0) +
                  (detectedMcp?.sharedConnections.length ?? 0),
          ),
          scripts: String(scriptsSection.entries.length),
          hooks: String(hooksSection.entries.length),
          ...(costActivity?.hasContent === true &&
          costActivity.totalText !== null
            ? { cost: costActivity.totalText }
            : {}),
        }
      : {};
  const sectionActionLabels: Partial<Record<ActivitySectionId, string>> =
    access.mode === 'read-only'
      ? {}
      : {
          summary: summaryGenerating
            ? 'Generating summary…'
            : 'Generate summary',
          'mcp-servers': 'Add MCP server',
          plans: 'Import plan',
          'pipeline-runs': 'Dispatch workflow',
          ...(onOpenSettingsTab
            ? { hooks: 'Add hook', scripts: 'Add script' }
            : {}),
          plugins: 'Add plugins',
          notes: 'Add note',
          prompts: 'Add prompt',
          attachments: 'Add attachments',
        };
  const sectionOverrides: Readonly<
    Record<string, ActivityPanelSectionOverride>
  > = ((): Readonly<Record<string, ActivityPanelSectionOverride>> => {
    const result: Record<string, ActivityPanelSectionOverride> = {
      terminals: { hidden: true },
    };
    const visibleIds = new Set(sections.map((section) => section.id));
    for (const id of DEFAULT_ACTIVITY_SECTION_ORDER) {
      if (!visibleIds.has(id)) result[id] = { hidden: true };
    }
    const emptyTitles: Partial<Record<ActivitySectionId, string>> = {
      summary: summaryGenerating ? 'Generating summary…' : 'Generate summary',
      'mcp-servers': 'Add MCP server',
    };
    for (const rendered of renderedSections) {
      if (EXTRA_SECTION_IDS.has(rendered.definition.id)) continue;
      const emptyTitle =
        sectionHasContent[rendered.definition.id] === false
          ? emptyTitles[rendered.definition.id]
          : undefined;
      result[rendered.definition.id] = {
        keepBodyMountedWhenCollapsed:
          rendered.definition.id === 'pipeline-runs',
        expandRequest: sectionExpandRequests?.[rendered.definition.id],
        hidden:
          layout === 'card' &&
          rendered.definition.id === 'cost' &&
          costActivity?.value != null &&
          !costActivity.hasContent,
        hasContent: sectionHasContent[rendered.definition.id],
        hasAction: sectionHasAction[rendered.definition.id],
        onAction: sectionActions[rendered.definition.id],
        actionLabel: sectionActionLabels[rendered.definition.id],
        cardValue: sectionCardValues[rendered.definition.id],
        actionCard:
          (rendered.definition.id === 'summary' ||
            rendered.definition.id === 'mcp-servers' ||
            rendered.definition.id === 'plans' ||
            rendered.definition.id === 'pipeline-runs' ||
            (rendered.definition.id === 'hooks' &&
              onOpenSettingsTab != null)) &&
          sectionHasContent[rendered.definition.id] === false,
        title:
          emptyTitle ??
          (rendered.definition.id === 'pull-request'
            ? 'Pull requests'
            : earlyAccessTitle(rendered.definition.title)),
        icon: rendered.definition.icon,
        subtitleInline:
          rendered.definition.id === 'summary' ||
          rendered.definition.id === 'cost',
        subtitle: emptyTitle
          ? null
          : headerChrome[rendered.definition.id]?.subtitle,
        subtitleGap:
          rendered.definition.id === 'todo'
            ? headerChrome.todo.subtitleGap
            : undefined,
        collapsedIconColor:
          headerChrome[rendered.definition.id]?.collapsedIconColor,
        headerAction:
          rendered.definition.id === 'changed-files' ? (
            changedFilesHeaderAction
          ) : rendered.definition.id === 'mcp-servers' ? (
            mcpHasContent ? (
              mcpRefreshAction
            ) : null
          ) : rendered.definition.id === 'scripts' ? (
            scriptsHeaderAction
          ) : rendered.definition.id === 'hooks' ? (
            hooksHeaderAction
          ) : rendered.definition.id === 'cost' &&
            costActivity &&
            layout === 'stack' ? (
            <Suspense fallback={null}>
              <LazyCostActivityRefreshAction store={costActivity.store} />
            </Suspense>
          ) : undefined,
        dataTestId: SECTION_CONTAINER_TEST_IDS[rendered.definition.id],
        body:
          pairedNeedsUpdate &&
          (rendered.definition.id === 'background-processes' ||
            rendered.definition.id === 'summary') ? (
            <PairedActivityUpdateRow projectId={chromeScope.projectId} />
          ) : rendered.definition.id === 'mcp-servers' && !mcpHasContent ? (
            <NativeBody
              body={
                <PanelSection
                  title={earlyAccessTitle('MCP Servers')}
                  icon={rendered.definition.icon}
                  hasExpandableContent={false}
                  actionOnlyCard
                  actionOnlyLabel="Add MCP server"
                  headerAction={
                    <HeaderActionButton
                      data-testid="activity-mcp-add"
                      disabled={!mcpAddEnabled}
                      onClick={openMcpAdd}
                    >
                      Add MCP server
                    </HeaderActionButton>
                  }
                />
              }
            />
          ) : rendered.definition.id === 'summary' &&
            !sectionHasContent.summary &&
            (pairedReads === 'local' || summaryRefreshEnabled) ? (
            <NativeBody
              body={
                <PanelSection
                  title="Summary"
                  icon={
                    summaryGenerating ? (
                      <RefreshSpinnerIcon spinning size={16} />
                    ) : (
                      rendered.definition.icon
                    )
                  }
                  hasExpandableContent={false}
                  actionOnlyCard
                  actionOnlyLabel={
                    summaryGenerating
                      ? 'Generating summary…'
                      : 'Generate summary'
                  }
                  headerAction={
                    <HeaderActionButton
                      data-testid="activity-summary-generate"
                      disabled={summaryGenerating || !summaryRefreshEnabled}
                      aria-busy={summaryGenerating}
                      onClick={hostActions.onRefreshSummary}
                    >
                      Generate summary
                    </HeaderActionButton>
                  }
                />
              }
            />
          ) : rendered.definition.id === 'hooks' &&
            !sectionHasContent.hooks &&
            onOpenSettingsTab ? (
            <NativeBody
              body={
                <PanelSection
                  title="Hooks"
                  icon={rendered.definition.icon}
                  hasExpandableContent={false}
                  actionOnlyCard
                  actionOnlyLabel="Add hook"
                  headerAction={
                    <HeaderActionButton
                      data-testid="activity-hooks-add"
                      onClick={(): void => onOpenSettingsTab('hooks')}
                    >
                      Add hook
                    </HeaderActionButton>
                  }
                />
              }
            />
          ) : rendered.definition.id === 'summary' ||
            rendered.definition.id === 'todo' ||
            rendered.definition.id === 'scripts' ||
            rendered.definition.id === 'hooks' ||
            rendered.definition.id === 'background-processes' ||
            rendered.definition.id === 'changed-files' ? undefined : (
            rendered.body
          ),
      };
    }
    return result;
  })();
  const extraSections: readonly ActivityPanelExtraSection[] = renderedSections
    .filter((rendered) => EXTRA_SECTION_IDS.has(rendered.definition.id))
    .map((rendered) => ({
      key: rendered.definition.id,
      actionLabel: sectionActionLabels[rendered.definition.id],
      hasContent: sectionHasContent[rendered.definition.id],
      hasAction: sectionHasAction[rendered.definition.id],
      actionCard:
        rendered.definition.id !== 'memory' &&
        sectionHasContent[rendered.definition.id] === false,
      keepBodyMountedWhenCollapsed:
        rendered.definition.id === 'memory' ||
        rendered.definition.id === 'plugins',
      hiddenWhileMounted: rendered.definition.id === 'memory' && memoryEmpty,
      title: earlyAccessTitle(rendered.definition.title),
      icon: rendered.definition.icon,
      subtitle: headerChrome[rendered.definition.id]?.subtitle,
      collapsedIconColor:
        headerChrome[rendered.definition.id]?.collapsedIconColor,
      body: rendered.body,
    }));

  const { order: shownSectionOrder, onChange: handleSectionOrderChange } =
    useActivitySectionOrder(projectId, sectionOrder, (id, nextOrder) => {
      const ids = nextOrder.filter(isActivitySectionId);
      if (isCoworkChatTarget(id)) setWorkSectionOrder(ids);
      else void reorderActivitySections(id, ids);
    });

  if (!selectedWorktree) {
    return <div data-testid="activity-panel" />;
  }

  return (
    <>
      <ActivityActionFailure
        projectId={selectedWorktree.projectId}
        worktreeId={selectedWorktree.worktreeId}
        card={layout === 'card'}
      />
      <SharedActivityPanel
        backgroundTasksSection={backgroundTasksSection}
        workspaceLocalId={selectedWorktree.projectId}
        worktreeLocalId={selectedWorktree.worktreeId}
        selectedChatId={activeChat.activeTabId}
        worktreeSummaries={worktreeSummaries}
        todoLists={todoLists}
        summaryRefreshEnabled={summaryRefreshEnabled}
        summaryGenerating={summaryGenerating}
        summaryGenerationFailed={summaryGenerationFailed}
        scriptsSection={scriptsSection}
        hooksSection={hooksSection}
        changedFilesSection={changedFilesSection}
        hostActions={hostActions}
        hideTabs
        layout={layout}
        {...(cardEmptyTitle === undefined ? {} : { cardEmptyTitle })}
        sectionOverrides={sectionOverrides}
        extraSections={extraSections}
        sectionOrder={shownSectionOrder}
        cardLayoutKind={surface}
        onSectionOrderChange={handleSectionOrderChange}
      />
    </>
  );
}
