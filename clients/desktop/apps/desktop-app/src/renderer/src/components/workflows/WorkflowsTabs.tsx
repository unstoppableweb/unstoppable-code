import { toAppError } from '@canopy/protocol/app-errors';
import { ErrorBanner } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import { NewWorkflowMenu } from '@canopy/ui-app/workflows';
import { OnboardingTipSlot } from '@canopy/ui-app/onboarding-tips';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import { Button, Tooltip } from '@canopy/ui-shared';
import type { WorkflowsTabId } from '@canopy/ui-shared/lib';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useExecutionFeedStore } from '@/lib/workflows/execution-feed';
import { libraryArchiveFailureMessage } from '@/lib/workflows/library-archive-failure';
import { useChatStore } from '@/stores/chatStore';
import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import { raiseActionFailure } from '@/stores/actionFailureStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { captureWorkflowOwnerSelection } from '../pipeline/pipelineAssistantScope';
import { ArchivedChatsControl } from '../chat/ArchivedChatsControl';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';
import { useDispatchPipelineModal } from '../activity/useDispatchPipelineModal';
import {
  openAutomationRunDestination,
  resolveAutomationRunDestination,
  resolveAvailableAutomationRunDestination,
} from '../automations/resolveAutomationRunDestination';
import type { AutomationsPageBodyApi } from '../pages/AutomationsPage';
import type { PipelinesPageListApi } from '../pages/PipelinesPage';
import { useNowTick } from '../automations/calendar/useNowTick';
import { RefreshSpinner } from '../shared/loading/spinners/RefreshSpinner';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';
import { useWorkflowLibraryRows } from './library/useWorkflowLibraryRows';
import { WorkflowsLibraryTab } from './library/WorkflowsLibraryTab';
import { useWorkflowRunFeed } from './runs/useWorkflowRunFeed';
import { WorkflowsRunsTab } from './runs/WorkflowsRunsTab';
import { WorkflowsScheduleTab } from './schedule/WorkflowsScheduleTab';
import { WorkflowsPageHeader } from './WorkflowsPageHeader';
import { WorkflowsTabPanel } from './WorkflowsTabPanel';

function WorkflowLibraryArchive(): JSX.Element | null {
  const revision = useWorkspaceContextStore((store) => store.state.revision);
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const [attempt, setAttempt] = useState(0);
  const [archive, setArchive] = useState<{
    scopeId: string | null;
    error?: string;
    revision: number;
    accountEpoch: number;
  } | null>(null);

  useEffect(() => {
    const pipelineEditor = window.api?.pipelineEditor;
    if (!pipelineEditor?.resolveWorkflowChatScope) return;
    const selection = captureWorkflowOwnerSelection();
    let mounted = true;
    const stillCurrent = (): boolean => mounted && selection.isCurrent();
    void (async (): Promise<void> => {
      try {
        const { scopeId, archiveMissing, archiveMigrationFailed } =
          await pipelineEditor.resolveWorkflowChatScope({
            locator: { kind: 'legacy_archive' },
            expectedOwner: selection.ownerKey,
          });
        if (!stillCurrent()) return;
        if (archiveMissing) {
          setArchive(null);
          return;
        }
        const hydrated = await useChatStore
          .getState()
          .hydrateChatScopeRevisioned(PIPELINE_EDITOR_PROJECT_ID, scopeId, {
            speculative: true,
            stillCurrent,
          });
        if (!stillCurrent()) return;
        setArchive({
          scopeId: hydrated === 'installed' ? scopeId : null,
          revision,
          accountEpoch,
          ...(archiveMigrationFailed && hydrated === 'installed'
            ? { error: libraryArchiveFailureMessage(archiveMigrationFailed) }
            : {}),
        });
      } catch (error) {
        const unavailable = toAppError(error)?.kind === 'external';
        if (stillCurrent()) {
          setArchive({
            scopeId: null,
            revision,
            accountEpoch,
            ...(unavailable
              ? { error: 'The workflow assistant archive is unavailable.' }
              : {}),
          });
        }
      }
    })();
    return (): void => {
      mounted = false;
    };
  }, [revision, accountEpoch, attempt]);

  if (archive?.revision !== revision || archive.accountEpoch !== accountEpoch)
    return null;
  if (archive.scopeId === null) {
    return (
      <ErrorBanner
        error={
          archive.error ?? 'Couldn’t load archived workflow assistant chats.'
        }
        errorSource="workflows.library.archive"
        onRetry={() => {
          setArchive(null);
          setAttempt((value) => value + 1);
        }}
      />
    );
  }
  return (
    <>
      {archive.error && (
        <ErrorBanner
          error={archive.error}
          errorSource="workflows.library.archive"
          onRetry={() => setAttempt((value) => value + 1)}
        />
      )}
      <ArchivedChatsControl
        key={archive.scopeId}
        scope={{
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: archive.scopeId,
        }}
      />
    </>
  );
}

export interface WorkflowsTabsProps {
  readonly tab: WorkflowsTabId;
  readonly pipelines: PipelinesPageListApi;
  readonly automations: AutomationsPageBodyApi;
}

const TAB_NAMES: Readonly<
  Record<WorkflowsTabId, 'runs' | 'schedule' | 'library'>
> = {
  workflows: 'runs',
  'workflows-schedule': 'schedule',
  'workflows-library': 'library',
};

const TAB_TIPS: Readonly<Record<WorkflowsTabId, readonly OnboardingTipId[]>> = {
  workflows: ['workflows'],
  'workflows-schedule': ['workflows', 'workflows-schedule'],
  'workflows-library': ['workflows'],
};

const TIP_ACTIONS: Partial<Record<OnboardingTipId, () => void>> = {
  'workflows-schedule': (): void =>
    useNavigationStore.getState().navigate('workflows-library'),
};

function showError(message: string): void {
  raiseActionFailure('page:workflows', {
    source: 'workflows-open-run',
    message,
  });
}

async function openAutomationRun(
  run: ScheduledActivityRun,
  onNothingToOpen: (run: ScheduledActivityRun) => boolean,
): Promise<void> {
  const destination = await resolveAvailableAutomationRunDestination(
    resolveAutomationRunDestination(run),
  );
  if (destination.kind === 'none') {
    if (!onNothingToOpen(run)) showError(destination.reason);
    return;
  }
  const result = await openAutomationRunDestination(destination);
  if (!result.ok) showError(result.error);
}

export function WorkflowsTabs({
  tab,
  pipelines,
  automations,
}: WorkflowsTabsProps): JSX.Element {
  const workflowNames = useMemo(
    () =>
      new Map(
        [...pipelines.shared.rows, ...pipelines.pipelines].map(
          (pipeline) => [pipeline.id, pipeline.name] as const,
        ),
      ),
    [pipelines.pipelines, pipelines.shared.rows],
  );
  const feed = useWorkflowRunFeed({
    activities: automations.activities,
    recentRuns: automations.recentRuns,
    scope: automations.scope,
    automationsLoading: automations.loading,
    workflowNames,
  });
  const executions = useExecutionFeedStore((state) => state.executions);
  const now = useNowTick().getTime();
  const library = useWorkflowLibraryRows(
    pipelines,
    automations,
    executions,
    now,
  );

  const scheduleRuns = useMemo(() => {
    const shown = new Set(
      automations.scopedActivities.map((activity) => activity.id),
    );
    const known = new Set(
      automations.activities.map((activity) => activity.id),
    );
    return feed.automationRuns.filter(
      (run) => shown.has(run.activityId) || !known.has(run.activityId),
    );
  }, [
    automations.activities,
    automations.scopedActivities,
    feed.automationRuns,
  ]);

  const { activities: allActivities, beginView } = automations;
  const showRunHistory = useCallback(
    (run: ScheduledActivityRun): boolean => {
      const activity = allActivities.find(
        (candidate) => candidate.id === run.activityId,
      );
      if (!activity) return false;
      beginView(activity);
      return true;
    },
    [allActivities, beginView],
  );

  const selectedWorktree = useChatStore((state) => state.selectedWorktree);
  const { openWorkflowsRunModal, dispatchPipelineModal } =
    useDispatchPipelineModal();
  const runPipeline = useCallback(
    (pipelineId?: string): void => {
      openWorkflowsRunModal({
        ...(pipelineId !== undefined ? { initialPipelineId: pipelineId } : {}),
        ...(selectedWorktree
          ? {
              currentTarget: {
                projectId: selectedWorktree.projectId,
                worktreeId: selectedWorktree.worktreeId,
              },
            }
          : {}),
      });
    },
    [openWorkflowsRunModal, selectedWorktree],
  );

  const { scope } = automations;
  const contextKey =
    scope.context === undefined
      ? 'unscoped'
      : scope.context.kind === 'personal'
        ? 'personal'
        : scope.context.organizationId;
  useEffect(() => {
    useWorkflowsViewStore
      .getState()
      .resetForContext(
        contextKey,
        new Set(scope.projectsInContext.map((project) => project.id)),
      );
  }, [contextKey, scope.projectsInContext]);

  const { endReveal } = automations;
  useEffect(() => {
    if (tab !== 'workflows-library') endReveal();
  }, [endReveal, tab]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop =
      tab === 'workflows' ? useWorkflowsViewStore.getState().runsScrollTop : 0;
  }, [tab]);
  const handleScroll = useCallback((): void => {
    if (tab !== 'workflows' || !scrollRef.current) return;
    useWorkflowsViewStore
      .getState()
      .setRunsScrollTop(scrollRef.current.scrollTop);
  }, [tab]);

  const libraryCount = library.rows.length;
  const libraryReady = library.countReady;
  const runsCount = feed.activeCount;
  const runsReady = !feed.loading;
  const settled = useWorkflowsViewStore(
    (state) => state.settledCounts[contextKey],
  );
  useEffect(() => {
    const store = useWorkflowsViewStore.getState();
    if (libraryReady)
      store.setSettledCount(contextKey, 'library', libraryCount);
    if (runsReady) store.setSettledCount(contextKey, 'runs', runsCount);
  }, [contextKey, libraryCount, libraryReady, runsCount, runsReady]);
  const tabCounts = {
    workflows: runsReady ? runsCount : settled?.runs,
    'workflows-library': libraryReady ? libraryCount : settled?.library,
  };
  const tabCountsLoading = {
    workflows: !runsReady && settled?.runs === undefined,
    'workflows-library': !libraryReady && settled?.library === undefined,
  };

  const runsQuery = useWorkflowsViewStore((state) => state.runsQuery);
  const runsFilters = useWorkflowsViewStore((state) => state.runsFilters);
  const libraryFilters = useWorkflowsViewStore((state) => state.libraryFilters);
  const scheduleProject = useWorkflowsViewStore(
    (state) => state.scheduleProject,
  );
  useCurrentUiStateReporter('workflows.page', {
    tab: TAB_NAMES[tab],
    query:
      tab === 'workflows'
        ? runsQuery
        : tab === 'workflows-library'
          ? libraryFilters.query
          : '',
    filters:
      tab === 'workflows'
        ? {
            status: runsFilters.status ?? '',
            kind: runsFilters.kind ?? '',
            startedBy: runsFilters.starter ?? '',
          }
        : tab === 'workflows-library'
          ? {
              triggers: [...libraryFilters.triggers],
              status: libraryFilters.status ?? '',
              project: libraryFilters.project ?? '',
              source: libraryFilters.source ?? '',
            }
          : { project: scheduleProject ?? '' },
    activeRunCount: feed.activeCount,
    libraryCount: library.rows.length,
  });

  const [refreshing, setRefreshing] = useState(false);
  const { refreshSharedAutomations } = library;
  const refreshLibrary = useCallback((): void => {
    setRefreshing(true);
    void Promise.allSettled([
      pipelines.refresh(),
      pipelines.refreshSharedList(),
      refreshSharedAutomations(),
      useExecutionFeedStore.getState().load(),
    ]).then(() => setRefreshing(false));
  }, [pipelines, refreshSharedAutomations]);

  const newWorkflowButton = (
    <Button
      variant="primary"
      size="compact"
      data-testid="workflows-new-create"
      onClick={pipelines.createNew}
    >
      New workflow
    </Button>
  );
  const newScheduledWorkflow = (
    <NewWorkflowMenu
      onSchedule={automations.beginCreate}
      onBuildPipeline={pipelines.createNew}
    />
  );
  const hasWorkflows = library.rows.length > 0;
  const actions =
    tab === 'workflows' ? (
      newWorkflowButton
    ) : tab === 'workflows-library' ? (
      <>
        <WorkflowLibraryArchive />
        <Tooltip label="Refresh workflows">
          <Button
            variant="secondary"
            size="compact"
            iconOnly
            onClick={refreshLibrary}
            aria-label="Refresh workflows"
            data-testid="workflows-library-refresh"
          >
            <RefreshSpinner spinning={refreshing || pipelines.loading} />
          </Button>
        </Tooltip>
        {newWorkflowButton}
      </>
    ) : (
      newScheduledWorkflow
    );

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="page-scroll-gutter h-full overflow-auto"
      data-testid={`page-workflows-${TAB_NAMES[tab]}`}
    >
      <PageTitlebar />
      <PageContent width="xwide">
        <WorkflowsPageHeader
          actions={actions}
          counts={tabCounts}
          countsLoading={tabCountsLoading}
        />
        <WorkflowsTabPanel>
          {tab !== 'workflows' && (
            <ActionFailureBanner place="page:workflows" inset="content" />
          )}
          <div className="has-[[data-testid=workflows-onboarding-tip]]:pt-4">
            <OnboardingTipSlot
              placement="inline"
              eligible={TAB_TIPS[tab]}
              arrivalKey={tab}
              onAction={TIP_ACTIONS}
              data-testid="workflows-onboarding-tip"
            />
          </div>
          {tab === 'workflows' ? (
            <WorkflowsRunsTab
              feed={feed}
              onRunWorkflow={
                hasWorkflows ? (): void => runPipeline() : undefined
              }
              onNewWorkflow={automations.beginCreate}
              library={library}
            />
          ) : tab === 'workflows-schedule' ? (
            <WorkflowsScheduleTab
              activities={automations.scopedActivities}
              recentRuns={scheduleRuns}
              scope={automations.scope}
              describeAction={automations.describeAction}
              onEdit={automations.beginEdit}
              onOpenRun={(run): void =>
                void openAutomationRun(run, showRunHistory)
              }
              runsInByActivityId={library.runsInByActivityId}
              {...(feed.hasMore
                ? {
                    loadEarlier: {
                      onLoad: feed.loadMore,
                      loading: feed.loadingMore,
                    },
                  }
                : {})}
            />
          ) : (
            <WorkflowsLibraryTab
              data={library}
              pipelines={pipelines}
              automations={automations}
              now={now}
              onRunPipeline={runPipeline}
              newWorkflow={newWorkflowButton}
            />
          )}
        </WorkflowsTabPanel>
      </PageContent>
      {dispatchPipelineModal}
    </div>
  );
}
