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
import { isActivitySectionAllowedForAccess } from '@/lib/shared-containers/panel-allowlist';
import { useWorkspaceAccess } from '@/lib/workspace-access';
import { useActivitySectionRevealStore } from '@/stores/activitySectionRevealStore';
import { useActivityStore } from '@/stores/activityStore';
import { useActivityCardStore } from '@/stores/activityCardStore';
import { requestChangedFilesRefresh } from '@/stores/changedFilesRefreshRuntime';
import {
  useActiveChatTabRenderState,
  useChatStore,
  useWorktreeChatRenderState,
} from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useHooksStore } from '@/stores/hooksStore';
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

/** A section that needs its computer updated first (CAN-7777). */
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

/**
 * Section-container testids the Electron specs assert on. Natively these
 * lived on each section's own root and wrapped the header; with body-only
 * chrome the shared wrapper renders the header, so the wrapper carries the
 * testid and the native root suppresses its copy (see each section's
 * `chrome === 'body-only'` guard).
 */
const SECTION_CONTAINER_TEST_IDS: Partial<Record<ActivitySectionId, string>> = {
  summary: 'activity-summary-section',
  'changed-files': 'changed-files-section',
  plans: 'activity-plans-section',
  cost: 'activity-section-cost',
};

export interface SharedActivityPanelAdapterProps {
  readonly worktreeSelection?: WorktreeSelection | null;
  /** `card` renders the Activity card's overview instead of the rail. */
  readonly layout?: 'stack' | 'card';
  /** Opens a card row's section in its own panel (`card` layout only). */
  readonly onOpenCardSection?: (sectionId: string) => boolean;
  /** Moves Activity from the card to the Side Panel (`card` layout only). */
  readonly onMoveCardToSidePanel?: () => void;
}

export function SharedActivityPanelAdapter({
  worktreeSelection,
  layout = 'stack',
  onOpenCardSection,
  onMoveCardToSidePanel,
}: SharedActivityPanelAdapterProps = {}): JSX.Element {
  useActivityEventSubscriptions();
  const storedSelection = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree =
    worktreeSelection !== undefined ? worktreeSelection : storedSelection;

  // Bots keep no cost. An account that bills every turn to AI
  // Credits (CAN-5028) sees the rail's cost in credits, never USD
  // (DesktopCostCurrencyProvider, CAN-6180).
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

  // The rail's own panel tells whether it is on screen. A rail on screen
  // mounts at once; a hidden one (its group collapsed, or another tab of the
  // group shown) mounts once the browser is idle, after the frames that show
  // the worktree. The Activity card has its own idle mount
  // (`ActivityCardChatLayout`), so it mounts at once here.
  const railShown = usePanelVisible();
  const contentMounted = useHiddenRailContentMounted(
    railShown || layout === 'card',
    selectedWorktree
      ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
      : null,
  );
  if (!contentMounted) {
    // The same empty stand-in a rail with no worktree renders.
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
          onOpenCardSection={onOpenCardSection}
          onMoveCardToSidePanel={onMoveCardToSidePanel}
          mcpScope={{
            projectId: selectedWorktree?.projectId ?? '',
            worktreeId: selectedWorktree?.worktreeId ?? '',
          }}
        />
      ) : (
        <SharedActivityPanelAdapterContents
          worktreeSelection={worktreeSelection}
          layout={layout}
          onOpenCardSection={onOpenCardSection}
          onMoveCardToSidePanel={onMoveCardToSidePanel}
          detectedMcp={null}
        />
      )}
    </CostActivityScopeHost>
  );
}

type LocalMcpModel = ReturnType<typeof useMcpServersActivityModel>;

/**
 * Runs this computer's MCP model for the rail. Mounted only for a scope that
 * serves MCP servers, so a task on another computer runs none of it: no
 * sign-in subscription, discovery or connection reload (CAN-7777).
 */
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

function SharedActivityPanelAdapterContents({
  worktreeSelection,
  layout = 'stack',
  onOpenCardSection,
  onMoveCardToSidePanel,
  detectedMcp,
}: SharedActivityPanelAdapterProps & {
  readonly detectedMcp: LocalMcpModel | null;
}): JSX.Element {
  const access = useWorkspaceAccess();
  // Early access shows section names in sentence case.

  const costActivity = useContext(CostActivityScopeContext);
  const isSharedContainer =
    access.mode === 'read-only' && access.reason === 'shared-container';

  const storedSelection = useChatStore((state) => state.selectedWorktree);
  const selectedWorktree =
    worktreeSelection !== undefined ? worktreeSelection : storedSelection;
  const selectedWorktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;

  // Ordinary worktrees are hydrated by WorktreeManager. A recipient grid is
  // page-like and does not become the app's global worktree selection, so it
  // must explicitly hydrate the standard Changed Files store for its own
  // viewer scope when mounted.
  useEffect(() => {
    if (!isSharedContainer || !selectedWorktree) {
      return;
    }
    void requestChangedFilesRefresh(
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
      { kind: 'automatic' },
    ).catch(() => undefined);
  }, [isSharedContainer, selectedWorktree]);
  const lastOutputWorktreeKeyRef = useRef<string | null>(null);
  // A scope whose client implements only some sections (a cloud chat) never
  // loads the others, so none of its ids reach the local bridge.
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
    if (loadsScripts) {
      void useScriptsStore
        .getState()
        .loadWorktreeRuns(
          selectedWorktree.projectId,
          selectedWorktree.worktreeId,
        )
        .catch(() => undefined);
    }
    if (loadsHooks) {
      void useHooksStore
        .getState()
        .loadWorktreeRuns(
          selectedWorktree.projectId,
          selectedWorktree.worktreeId,
        )
        .catch(() => undefined);
    }
    return (): void => scheduleOutputUnload(selectedWorktreeKey);
  }, [selectedWorktree, selectedWorktreeKey, loadsScripts, loadsHooks]);

  const projectId = selectedWorktree?.projectId ?? null;
  const [memoryState, setMemoryState] = useState<{
    projectId: string | null;
    empty: boolean;
  } | null>(null);
  const onMemoryEmptyChange = useCallback(
    (empty: boolean) => {
      setMemoryState((current) => {
        // Nothing reported for this project yet reads as empty (see
        // `memoryEmpty`), so a first report of "empty" changes nothing and
        // must not render the whole rail again.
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
  // A paired computer that doesn't serve its task's live background tasks
  // or summary yet shows those sections as needing an update (CAN-7777).
  const pairedReads = usePairedActivityReads(chromeScope.projectId);
  const pairedNeedsUpdate = pairedReads === 'update';
  // A paired task whose plans were all dropped still shows that count.
  const plansSkipped = useActivityStore(
    (state) =>
      (state.trackedPlanSkipped[
        `${chromeScope.projectId}/${chromeScope.worktreeId}`
      ] ?? 0) > 0,
  );
  // And one whose plans couldn't be read says so, rather than hiding Plans.
  const plansUnread = usePairedPlansRead(chromeScope) === 'unread';
  const worktreeSummaryEnabled = useActivityStore(
    (state) => state.worktreeSummaryEnabled,
  );
  // A paired task's Refresh runs on its computer, where that computer
  // announces it, whatever this computer's own summary setting (CAN-8903).
  const summaryRefreshable = usePairedSummaryRefresh(chromeScope.projectId);
  const summaryRefreshEnabled =
    pairedReads === 'local' ? worktreeSummaryEnabled : summaryRefreshable;
  usePairedSummaryLoad(chromeScope.projectId, chromeScope.worktreeId);
  // Its pull request, read-only from that computer (CAN-7778).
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
    // Only ordinary todos get the `todo:` prefix: task todos already carry
    // globally unique ids, and the prefix keeps the two lists collision-free
    // when merged (matching the native TodoSection projection).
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
      // A paired task's computer that doesn't announce `summaryRefresh`
      // keeps it read-only: no Refresh, idle or busy (CAN-8903).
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
  // Detection restarts on every switch. Hold the last known answer until it
  // lands so the section neither flashes in empty nor offers "Add MCP server"
  // early; with nothing known yet, assume content. A shared connection
  // already read from the organization layer is content either way.
  // A cloud task's servers come from its web core catalog (CAN-6608).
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
  // headerSubtitle/totalFileCount are already derived from the host model's
  // single label-filter pass and become the shared rail's header chrome.
  const {
    headerAction: changedFilesHeaderAction,
    headerSubtitle: changedFilesHeaderSubtitle,
    totalFileCount: changedFilesTotalFileCount,
    ...changedFilesSection
  } = useChangedFilesSectionHostModel(chromeScope);
  // hasProject/headerAction are desktop-only model fields: the shared rail
  // renders section chrome itself, so strip them before the ActivityPanel
  // prop and merge the pause-all control into this adapter's header chrome.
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
      <div className="flex items-center gap-0.5">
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
    notes: useNotesHeaderChrome(chromeScope.projectId, chromeScope.worktreeId),
    prompts: usePromptsHeaderChrome(
      chromeScope.projectId,
      chromeScope.worktreeId,
    ),
    attachments: useAttachmentsHeaderChrome(chromeScope),
    'workspace-files': useCloudWorkspaceFilesHeaderChrome(
      chromeScope.projectId,
    ),
    terminals: { subtitle: undefined, collapsedIconColor: 'muted' as const },
  } as const;
  const sectionHasContent: Partial<Record<ActivitySectionId, boolean>> = {
    // A paired task's first generation shows too, with no Refresh card.
    summary:
      summary !== undefined ||
      pairedNeedsUpdate ||
      (summaryGenerating && pairedReads !== 'local'),
    'changed-files': changedFilesHeaderHasContent({
      totalCount: changedFilesTotalFileCount ?? 0,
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
    // A paired task's plans are read-only here: no Import (CAN-7777).
    plans: pairedReads === 'local',
    'pipeline-runs': true,
    cost: true,
    scripts: scriptsHeaderAction != null,
    hooks: hooksHeaderAction != null,
    notes: true,
    prompts: true,
    attachments: true,
    // A project the scope can write to offers Add even with no files yet
    // (CAN-7008).
    'workspace-files': scopeCapabilities.cloudWorkspaceFileWrite === true,
    memory: true,
    plugins: true,
  };
  // The shared-container recipient scope reuses this rail: a Cowork share
  // takes the Cowork surface, and the access filter drops every section that
  // only exists to write or to read live local state the replica lacks.
  const surface: ActivitySurface =
    (projectId !== null && isCoworkChatTarget(projectId)) ||
    (access.mode === 'read-only' &&
      access.containerType === 'COWORK_WORK_ENTRY')
      ? 'cowork'
      : 'worktree';
  // CAN-2836: a code worktree's rail that Canopy seeded collapsed reopens
  // itself the first time the worktree produces work; a Cowork rail stays
  // collapsed until the user opens it (CAN-4793). Consumes `sectionHasContent`
  // so the signal and the rendered rail cannot drift, except that a paired
  // task's Plans notices (update needed, plans skipped, not read yet) show in
  // the rail without counting as work (CAN-7777).
  useAutoExpandActivityRail({
    surface,
    sectionHasContent: {
      ...sectionHasContent,
      plans: headerChrome.plans.collapsedIconColor !== 'muted',
    },
  });
  const sectionOrder = useProjectsStore(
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
  const reorderActivitySections = useProjectsStore(
    (state) => state.reorderActivitySections,
  );

  // Read each render: the web core can stop serving a project's workspace
  // files while it's open, and that list's chrome re-renders this adapter, so
  // the sections and the empty card's title follow it (CAN-8887).
  const projectServedOptIn = [...OPT_IN_ACTIVITY_SECTION_IDS]
    .filter((id) => projectServesActivitySection(projectId ?? '', id))
    .join(',');
  const sections = useMemo(
    () =>
      getActivitySectionsForSurface(surface).filter(
        (section) =>
          isActivitySectionAllowedForAccess(section.id, access) &&
          (!OPT_IN_ACTIVITY_SECTION_IDS.has(section.id) ||
            (scopeServesActivitySection(scopeCapabilities, section.id) &&
              projectServedOptIn.split(',').includes(section.id))) &&
          // A credits-only account sees cost in credits (CAN-6180).
          !(
            section.id === 'cost' &&
            typeof projectId === 'string' &&
            isBotProjectId(projectId)
          ),
      ),
    [access, projectId, projectServedOptIn, scopeCapabilities, surface],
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
                          maxRows={layout === 'card' ? 5 : undefined}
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
      useGitHubStore
        .getState()
        .addToast('Open this chat to add an MCP server.', 'error', undefined, {
          forceInApp: true,
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
        });
    }
  };
  // The empty sections whose whole card is one button: the Activity card
  // runs these from the row instead of opening a page holding that button.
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
  // An older paired computer serves no pull request: say so, not "0".
  const pairedPrReads = usePairedPullRequestReads(chromeScope.projectId);
  const prCount = useGitHubStore(
    (state) =>
      state.prStatuses[worktreeKey]?.repos.filter(
        (repo) => repo.status !== null,
      ).length ?? 0,
  );
  // The worktree's line counts, from the same Git stats the sidebar shows.
  const diffStats = useProjectsStore((state) =>
    layout === 'card' ? state.diffStats[worktreeKey] : undefined,
  );
  const hasLineCounts =
    diffStats !== undefined &&
    (diffStats.insertions > 0 || diffStats.deletions > 0);
  // The Activity card's short row states: the row already names the section,
  // so its value is just the number or age. Changes reads `+133 -8`, like the
  // sidebar, once Git has counted the lines.
  const sectionCardValues: Partial<Record<ActivitySectionId, ReactNode>> =
    layout === 'card'
      ? {
          ...(summary
            ? { summary: formatRelativeTime(summary.generatedAt) }
            : {}),
          'changed-files':
            diffStats && hasLineCounts ? (
              <>
                {diffStats.insertions > 0 ? (
                  <span className="fg-success">+{diffStats.insertions}</span>
                ) : null}
                {diffStats.insertions > 0 && diffStats.deletions > 0
                  ? ' '
                  : null}
                {diffStats.deletions > 0 ? (
                  <span className="fg-destructive">-{diffStats.deletions}</span>
                ) : null}
              </>
            ) : (
              String(changedFilesTotalFileCount ?? 0)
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
          ...(costActivity?.hasContent === true
            ? {
                cost: (
                  <Suspense fallback={null}>
                    <LazyCostActivityTotalLabel store={costActivity.store} />
                  </Suspense>
                ),
              }
            : {}),
        }
      : {};
  // The action each empty section's rail card offers. The Activity card names
  // its row with it, so an empty row says what clicking it does.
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
        // The definition title feeds tab labels; the in-panel header for the
        // PR section is plural.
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
        // Container testids the Electron specs assert on: natively they lived
        // on the section's own root and wrapped the header (subtitle). In
        // body-only chrome the header renders in the shared wrapper, so the
        // wrapper must carry the testid; the native root suppresses its copy.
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
            // A paired task's first summary is generated on its computer,
            // where that computer announces `summaryRefresh` (CAN-9640).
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

  // Hiding applies to the card only; the stacked panel lists every section.
  const hiddenCardSections = useActivityCardStore(
    (state) => state.hiddenSections,
  );
  const cardHiddenSections = layout === 'card' ? hiddenCardSections : undefined;
  const setCardSectionHidden = useActivityCardStore(
    (state) => state.setSectionHidden,
  );
  const { order: shownSectionOrder, onChange: handleSectionOrderChange } =
    useActivitySectionOrder(projectId, sectionOrder, (id, nextOrder) => {
      void reorderActivitySections(id, nextOrder.filter(isActivitySectionId));
    });

  if (!selectedWorktree) {
    return <div data-testid="activity-panel" />;
  }

  return (
    <SharedActivityPanel
      backgroundTasksSection={backgroundTasksSection}
      workspaceLocalId={selectedWorktree.projectId}
      worktreeLocalId={selectedWorktree.worktreeId}
      selectedChatId={activeChat.activeTabId}
      worktreeSummaries={worktreeSummaries}
      todoLists={todoLists}
      summaryRefreshEnabled={summaryRefreshEnabled}
      summaryGenerating={summaryGenerating}
      scriptsSection={scriptsSection}
      hooksSection={hooksSection}
      changedFilesSection={changedFilesSection}
      hostActions={hostActions}
      hideTabs
      layout={layout}
      onOpenCardSection={onOpenCardSection}
      {...(onMoveCardToSidePanel === undefined
        ? {}
        : { onMoveCardToSidePanel })}
      cardHiddenSections={cardHiddenSections}
      onCardSectionHiddenChange={
        layout === 'card' ? setCardSectionHidden : undefined
      }
      {...(cardEmptyTitle === undefined ? {} : { cardEmptyTitle })}
      sectionOverrides={sectionOverrides}
      extraSections={extraSections}
      sectionOrder={shownSectionOrder}
      onSectionOrderChange={handleSectionOrderChange}
    />
  );
}
