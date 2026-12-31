import { executionBotModeBlock } from '@canopy/execution-engine/pipelines/bot-mode-block';
import { DesktopBotModeBlockNotice } from '@/components/bots/DesktopBotModeBlockNotice';
import { WorkflowReportRegion } from '@canopy/ui-shared/components';
import {
  gitHubRepositoryOfReviewUrl,
  isReviewApprovalLinkState,
  reviewApprovalReadinessInput,
  useReviewApprovalLink,
  useReviewApprovalReadiness,
} from '@canopy/ui-app/review-approval-link';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  lazy,
  Suspense,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Surface,
  CustomizeBreadcrumbs,
  EmptyState,
  Notice,
} from '@canopy/ui-shared/components';
import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/types/pipeline';
import type { AppAdvisorJson } from '@canopy/desktop-shared/types';
import { executionOwnerKind } from '@canopy/execution-engine/pipelines/step-billing-route';
import type { CostNavigator } from '@canopy/app-core';
import { toPipelineRunDefinitionViewModel } from '@canopy/desktop-shared/pipelines/pipeline-read-detail-adapter';
import {
  GitHubReviewOutcome,
  PipelineRunBackgroundNotice,
  PipelineRunDefinitionUsed,
  githubReviewOutcomeFromJobOutputs,
} from '@canopy/ui-app';
import {
  formatCostTotalIn,
  useCostCurrency,
} from '@canopy/ui-shared/components/cost';
import type { PipelineDetailOwner } from '@/stores/pipelineDetailCoordinator';
import {
  useNavigationStore,
  type PipelineEditDeepLink,
} from '@/stores/navigationStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import type { JobStatus } from '@/lib/pipelineDetailsView';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { buildPipelineDetailUiState } from '@/lib/current-ui-state/pipelineDetailUiState';
import { LoadingSpinner } from '../../shared/loading/spinners/LoadingSpinner';
import {
  usePipelineExecutionActions,
  usePipelineExecutionWatchers,
  type PipelineExecutionActions,
} from '../usePipelineExecutionActions';
import {
  PipelineDetailsNav,
  type PipelineDetailsSelection,
} from './PipelineDetailsNav';
import { PipelineExecutionActionBar } from './PipelineExecutionActionBar';
import {
  PipelineCollapsibleNav,
  PipelineNavToggleZone,
  type PipelineDetailNavigation,
} from './PipelineDetailNavigation';
import {
  usePipelineDetailSession,
  useRetainedSessionValue,
  useSessionWriter,
} from './pipelineDetailSession';
import { PipelineExecutionInlineDetail } from './PipelineExecutionInlineDetail';
import { PipelineJobView } from './PipelineJobView';
import { PipelinePauseResumeContent } from './PipelinePauseResumeContent';
import { PipelineReportView } from './PipelineReportView';
import { PipelineSummaryView } from './PipelineSummaryView';
import {
  usePipelineExecutionDetailData,
  useResolvedPipelineDetailOwner,
} from './usePipelineExecutionDetailData';
import {
  isPipelineDetailsDefinitionSelection,
  type ArchivedPipelineSource,
  type BreadcrumbEntry,
  type PipelineDetailDestination,
  type PipelineExecutionDetailRevealTarget,
  type PipelineExecutionDetailTarget,
} from './pipelineDetailTypes';
import {
  isPipelineDetailsCostSelection,
  usePipelineRunCostPanel,
} from './pipelineRunCostPanelContext';

const LazyPipelineRunCostPreviewCard = lazy(() =>
  import('@canopy/ui-app/cost').then((module) => ({
    default: module.PipelineRunCostPreviewCard,
  })),
);
const LazyPipelineRunCostView = lazy(() =>
  import('@canopy/ui-app/cost').then((module) => ({
    default: module.PipelineRunCostView,
  })),
);

export interface PipelineExecutionDetailHeaderContext {
  title: string;
  activeExecutionId: string;
  state?: ExecutionState;
  summary?: ExecutionSummary;
}

export interface PipelineExecutionDetailProps {
  executionId: string;
  owner?: PipelineDetailOwner | null;
  detailEnabled?: boolean;
  initialTarget?: PipelineExecutionDetailTarget;
  revealTarget?: PipelineExecutionDetailRevealTarget;
  viewStack?: readonly BreadcrumbEntry[];
  onViewStackChange?: (viewStack: BreadcrumbEntry[]) => void;
  selection?: PipelineDetailsSelection;
  onSelectionChange?: (selection: PipelineDetailsSelection) => void;
  statusFilter?: JobStatus | 'all';
  onStatusFilterChange?: (statusFilter: JobStatus | 'all') => void;
  idScope?: string;
  archivedSource?: ArchivedPipelineSource;
  actions?: PipelineExecutionActions;
  onOpenWorker?: (workerId: string) => void;
  onOpenDefinition?: (link: PipelineEditDeepLink) => void;
  onNavigatedAway?: (destination: PipelineDetailDestination) => void;
  viewReportInline?: boolean;
  uiStateKey?: string;
  uiStateMetadata?: Readonly<Record<string, AppAdvisorJson>>;
  renderHeader?: (context: PipelineExecutionDetailHeaderContext) => ReactNode;
  navigation?: PipelineDetailNavigation;
  renderLoadFailed?: () => ReactNode;
  className?: string;
}

function defaultOpenWorker(workerId: string): void {
  useNavigationStore.getState().openWorkers(workerId);
}

function defaultOpenDefinition(link: PipelineEditDeepLink): void {
  useNavigationStore.getState().openPipelineEdit(link);
}

function selectionForTarget(
  target: PipelineExecutionDetailTarget | undefined,
): PipelineDetailsSelection {
  if (target?.entry === 'cost') return { entry: 'cost' };
  if (target?.entry === 'definition') return { entry: 'definition' };
  if (target?.jobId === undefined) return null;
  return target.variantJobId !== undefined
    ? { jobId: target.jobId, variantJobId: target.variantJobId }
    : { jobId: target.jobId };
}

function useControllableState<T>(
  value: T | undefined,
  onChange: ((next: T) => void) | undefined,
  initial: () => T,
): [T, (update: (previous: T) => T) => void] {
  const [local, setLocal] = useState<T>(initial);
  const controlled = value !== undefined;
  const current = controlled ? value : local;
  const currentRef = useRef(current);
  currentRef.current = current;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const controlledRef = useRef(controlled);
  controlledRef.current = controlled;
  const update = useCallback((updater: (previous: T) => T): void => {
    const next = updater(currentRef.current);
    currentRef.current = next;
    if (!controlledRef.current) {
      setLocal(next);
    }
    onChangeRef.current?.(next);
  }, []);
  return [current, update];
}

const EMPTY_STACK: readonly BreadcrumbEntry[] = [];

const REPORT_PIN_SETTLE_MS = 1_000;

const REPORT_PIN_CANCEL_EVENTS = [
  'wheel',
  'touchstart',
  'pointerdown',
  'keydown',
] as const;

function keepReportPinned(
  region: HTMLElement,
  body: HTMLElement | null,
): () => void {
  const view = region.ownerDocument.defaultView;
  if (
    body === null ||
    view === null ||
    typeof view.ResizeObserver !== 'function'
  ) {
    return (): void => undefined;
  }
  let content: HTMLElement = region;
  while (content.parentElement !== null && content.parentElement !== body) {
    content = content.parentElement;
  }
  if (content.parentElement !== body) return (): void => undefined;

  let lastHeight = content.getBoundingClientRect().height;
  const observer = new view.ResizeObserver((): void => {
    const height = content.getBoundingClientRect().height;
    if (height === lastHeight) return;
    lastHeight = height;
    const offset =
      region.getBoundingClientRect().top - body.getBoundingClientRect().top;
    if (Math.abs(offset) > 1) {
      region.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
  });
  observer.observe(content);

  const doc = region.ownerDocument;
  let ended = false;
  const settleTimer: { id?: number } = {};
  const end = (): void => {
    if (ended) return;
    ended = true;
    view.clearTimeout(settleTimer.id);
    observer.disconnect();
    for (const type of REPORT_PIN_CANCEL_EVENTS) {
      doc.removeEventListener(type, end, true);
    }
  };
  settleTimer.id = view.setTimeout(end, REPORT_PIN_SETTLE_MS);
  for (const type of REPORT_PIN_CANCEL_EVENTS) {
    doc.addEventListener(type, end, { capture: true, passive: true });
  }
  return end;
}

const SCROLL_RETAIN_DELAY_MS = 150;

function useRetainedBodyScroll(
  bodyRef: RefObject<HTMLDivElement | null>,
  ready: boolean,
): () => void {
  const session = usePipelineDetailSession();
  const writeSession = useSessionWriter();
  const latestRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const top = latestRef.current;
    if (top === null) return;
    latestRef.current = null;
    writeSession((previous) =>
      previous.scrollTop === top ? previous : { ...previous, scrollTop: top },
    );
  }, [writeSession]);

  useLayoutEffect(() => {
    if (!ready || session === null) return undefined;
    const top = session.read().scrollTop;
    const body = bodyRef.current;
    if (top !== undefined && body !== null) body.scrollTop = top;
    return flush;
  }, [bodyRef, flush, ready, session]);

  return useCallback((): void => {
    const body = bodyRef.current;
    if (session === null || body === null) return;
    latestRef.current = body.scrollTop;
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(flush, SCROLL_RETAIN_DELAY_MS);
  }, [bodyRef, flush, session]);
}

export function PipelineExecutionDetail({
  executionId,
  owner,
  detailEnabled = true,
  initialTarget,
  revealTarget,
  viewStack: viewStackProp,
  onViewStackChange,
  selection: selectionProp,
  onSelectionChange,
  statusFilter: statusFilterProp,
  onStatusFilterChange,
  idScope: idScopeProp,
  archivedSource,
  actions: actionsProp,
  onOpenWorker,
  onOpenDefinition,
  onNavigatedAway,
  viewReportInline = false,
  uiStateKey,
  uiStateMetadata,
  renderHeader,
  navigation,
  renderLoadFailed,
  className,
}: PipelineExecutionDetailProps): JSX.Element {
  const instanceId = useId();
  const idScope = idScopeProp ?? instanceId;
  const archived = archivedSource !== undefined;
  const resolvedOwner = useResolvedPipelineDetailOwner(owner);
  const ownActions = usePipelineExecutionActions();
  const actions = actionsProp ?? ownActions;

  const mountTarget = revealTarget ?? initialTarget;
  const [viewStack, updateViewStack] = useControllableState<
    readonly BreadcrumbEntry[]
  >(
    viewStackProp,
    onViewStackChange === undefined
      ? undefined
      : (next): void => onViewStackChange([...next]),
    () => mountTarget?.viewStack ?? EMPTY_STACK,
  );
  const [selectedJob, updateSelectedJob] =
    useControllableState<PipelineDetailsSelection>(
      selectionProp,
      onSelectionChange,
      () => selectionForTarget(mountTarget),
    );
  const runCost = usePipelineRunCostPanel();
  const costView = runCost?.value ?? null;
  const costCurrency = useCostCurrency();
  const hasCost = costView !== null && costView.run.agentStepCount > 0;
  const costReadPending =
    runCost !== null &&
    costView === null &&
    (runCost.status === 'idle' || runCost.status === 'loading');
  const costUnavailable = runCost === null || (!hasCost && !costReadPending);
  const costEntrySelected = isPipelineDetailsCostSelection(selectedJob);
  const visibleSelection =
    costEntrySelected && costUnavailable ? null : selectedJob;
  const selectedJobTarget =
    selectedJob !== null && 'jobId' in selectedJob ? selectedJob : null;
  useEffect(() => {
    if (costEntrySelected && costUnavailable) {
      updateSelectedJob(() => null);
    }
  }, [costEntrySelected, costUnavailable, updateSelectedJob]);
  const [statusFilter, updateStatusFilter] = useControllableState<
    JobStatus | 'all'
  >(statusFilterProp, onStatusFilterChange, () => 'all');
  const retainedChildSteps = useRetainedSessionValue(
    (session) => session.expandedChildSteps,
  );
  const writeSession = useSessionWriter();
  const [expandedChildSteps, setExpandedChildStepsState] = useState<
    Set<string>
  >(() => new Set(retainedChildSteps ?? []));
  const setExpandedChildSteps = useCallback(
    (next: Set<string>): void => {
      setExpandedChildStepsState(next);
      writeSession((previous) => ({
        ...previous,
        expandedChildSteps: Array.from(next),
      }));
    },
    [writeSession],
  );

  const revealRef = useRef(revealTarget);
  revealRef.current = revealTarget;
  const appliedRevealNonceRef = useRef(revealTarget?.nonce);
  const revealNonce = revealTarget?.nonce;
  useEffect(() => {
    const target = revealRef.current;
    if (
      target === undefined ||
      revealNonce === undefined ||
      appliedRevealNonceRef.current === revealNonce
    ) {
      return;
    }
    appliedRevealNonceRef.current = revealNonce;
    updateViewStack(() => target.viewStack ?? EMPTY_STACK);
    updateSelectedJob(() => selectionForTarget(target));
    updateStatusFilter(() => 'all');
    setExpandedChildSteps(new Set());
  }, [
    revealNonce,
    setExpandedChildSteps,
    updateSelectedJob,
    updateStatusFilter,
    updateViewStack,
  ]);

  const activeExecutionId =
    viewStack.length > 0
      ? viewStack[viewStack.length - 1].executionId
      : executionId;
  const activeExecutionRef = useRef(activeExecutionId);
  activeExecutionRef.current = activeExecutionId;
  const notifyActionNavigation = useCallback(
    (destination: PipelineDetailDestination): void => {
      if (activeExecutionRef.current === activeExecutionId) {
        onNavigatedAway?.(destination);
      }
    },
    [activeExecutionId, onNavigatedAway],
  );

  const {
    summary,
    state,
    loadFailed,
    childSummaries,
    rootSummary,
    rerunSourceSummary,
    advisorSnapshot,
  } = usePipelineExecutionDetailData({
    rootExecutionId: executionId,
    activeExecutionId,
    owner: resolvedOwner,
    enabled: detailEnabled,
    archivedSource,
  });
  const handleAdvisorEvent = usePipelineRunsStore((s) => s.handleAdvisorEvent);

  const pipelineWatchers = usePipelineExecutionWatchers(
    archived
      ? null
      : {
          projectId: summary?.project_id ?? state?.project_id,
          worktreeId: summary?.worktree_id ?? state?.worktree_id,
          executionId: activeExecutionId,
          pipelineId: summary?.pipeline_id ?? state?.pipeline_id,
        },
  );

  useCurrentUiStateReporter(
    uiStateKey ?? null,
    uiStateKey === undefined || archived
      ? null
      : {
          ...buildPipelineDetailUiState({
            executionId: activeExecutionId,
            summary,
            state,
            selectedJobId: selectedJobTarget?.jobId,
          }),
          ...uiStateMetadata,
        },
  );

  const openWorker = useCallback(
    (workerId: string): void => {
      (onOpenWorker ?? defaultOpenWorker)(workerId);
      onNavigatedAway?.('worker');
    },
    [onNavigatedAway, onOpenWorker],
  );
  const openDefinition = useCallback(
    (link: PipelineEditDeepLink): void => {
      (onOpenDefinition ?? defaultOpenDefinition)(link);
      onNavigatedAway?.('definition');
    },
    [onNavigatedAway, onOpenDefinition],
  );

  const selectMatrixVariant = useCallback(
    (variantJobId: string | undefined): void => {
      updateSelectedJob((current) =>
        current === null || !('jobId' in current)
          ? null
          : { jobId: current.jobId, variantJobId },
      );
    },
    [updateSelectedJob],
  );
  const selectJob = useCallback(
    (target: PipelineDetailsSelection): void => {
      updateSelectedJob(() => target);
    },
    [updateSelectedJob],
  );
  const reportRegionRef = useRef<HTMLDivElement | null>(null);
  const [reportRevealRequest, setReportRevealRequest] = useState(0);
  const appliedReportRevealRef = useRef(0);
  const showReportInline = useCallback((): void => {
    updateSelectedJob(() => null);
    setReportRevealRequest((current) => current + 1);
  }, [updateSelectedJob]);
  const navController = navigation?.controller;
  const selectFromNav = useCallback(
    (target: PipelineDetailsSelection): void => {
      selectJob(target);
      navController?.navigate();
    },
    [navController, selectJob],
  );
  const rootExecutionState = usePipelineRunsStore(
    (store) => store.statesById[executionId],
  );
  const costNavigator = useMemo<CostNavigator | undefined>(() => {
    if (runCost === null) return undefined;
    return {
      ...runCost.navigator,
      openPipelineJob: (scope, costExecutionId, jobId): void => {
        if (
          costExecutionId === activeExecutionId ||
          costExecutionId === executionId
        ) {
          if (costExecutionId === executionId) {
            updateViewStack(() => EMPTY_STACK);
          }
          const shownState =
            costExecutionId === activeExecutionId ? state : rootExecutionState;
          const variantGroup = Object.entries(
            shownState?.job_groups ?? {},
          ).find(
            ([groupId, group]) =>
              group.kind === 'matrix' &&
              groupId !== jobId &&
              group.variant_job_ids.includes(jobId),
          );
          selectJob(
            variantGroup === undefined
              ? { jobId }
              : { jobId: variantGroup[0], variantJobId: jobId },
          );
          navController?.navigate();
          return;
        }
        runCost.navigator.openPipelineJob?.(scope, costExecutionId, jobId);
      },
    };
  }, [
    activeExecutionId,
    executionId,
    navController,
    rootExecutionState,
    runCost,
    selectJob,
    state,
    updateViewStack,
  ]);
  const openDefinitionFromNav = useCallback(
    (link: PipelineEditDeepLink): void => {
      navController?.navigate();
      openDefinition(link);
    },
    [navController, openDefinition],
  );
  const navId = `${idScope}-pipeline-jobs`;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const setBodyElement = useCallback(
    (element: HTMLDivElement | null): void => {
      bodyRef.current = element;
      navController?.setContentElement(element);
    },
    [navController],
  );
  const jobOrder = useMemo<string[]>(
    () => Object.keys(state?.pipeline_snapshot.jobs ?? {}),
    [state],
  );
  const githubReview = useMemo(
    () =>
      state
        ? githubReviewOutcomeFromJobOutputs(
            jobOrder.map((jobId) => state.jobs[jobId]?.outputs),
          )
        : null,
    [jobOrder, state],
  );
  const executionContext = state?.execution_context;
  const ownerKind = state ? executionOwnerKind(executionContext) : undefined;
  const reviewApprovalInput = useMemo(
    () =>
      githubReview?.approvalReason === 'requester_not_connected' &&
      githubReview.reviewUrl !== undefined
        ? reviewApprovalReadinessInput(
            executionContext ?? 'personal',
            gitHubRepositoryOfReviewUrl(githubReview.reviewUrl),
          )
        : null,
    [executionContext, githubReview],
  );
  const reviewApprovalReadiness =
    useReviewApprovalReadiness(reviewApprovalInput);
  const reviewApprovalLink = useReviewApprovalLink();
  const reviewNeedsLink =
    reviewApprovalReadiness !== null &&
    isReviewApprovalLinkState(reviewApprovalReadiness.state);
  const definitionSelected = isPipelineDetailsDefinitionSelection(selectedJob);
  const pipelineSnapshot = state?.pipeline_snapshot;
  const definitionUsed = useMemo(
    () =>
      definitionSelected && pipelineSnapshot !== undefined
        ? toPipelineRunDefinitionViewModel(pipelineSnapshot)
        : null,
    [definitionSelected, pipelineSnapshot],
  );

  const expandedChildStepsRef = useRef(expandedChildSteps);
  expandedChildStepsRef.current = expandedChildSteps;
  const toggleChildStep = useCallback(
    (stepInstanceKey: string): void => {
      const next = new Set(expandedChildStepsRef.current);
      if (next.has(stepInstanceKey)) {
        next.delete(stepInstanceKey);
      } else {
        next.add(stepInstanceKey);
      }
      expandedChildStepsRef.current = next;
      setExpandedChildSteps(next);
    },
    [setExpandedChildSteps],
  );

  const renderChildExecution = useCallback(
    (childExecutionId: string): JSX.Element => (
      <div className="pt-1 pl-2">
        <PipelineExecutionInlineDetail
          executionId={childExecutionId}
          owner={resolvedOwner}
          detailEnabled={detailEnabled}
          archivedSource={archivedSource}
          onViewWorker={archived ? undefined : openWorker}
        />
      </div>
    ),
    [archived, archivedSource, detailEnabled, openWorker, resolvedOwner],
  );

  const navigateToBreadcrumb = useCallback(
    (index: number): void => {
      updateViewStack((prev) =>
        index < 0 ? EMPTY_STACK : prev.slice(0, index + 1),
      );
      setExpandedChildSteps(new Set());
    },
    [setExpandedChildSteps, updateViewStack],
  );

  const drillIntoChild = useCallback(
    (childExecutionId: string, label: string): void => {
      updateViewStack((prev) => [
        ...prev,
        { executionId: childExecutionId, label },
      ]);
      updateSelectedJob(() => null);
      setExpandedChildSteps(new Set());
    },
    [setExpandedChildSteps, updateSelectedJob, updateViewStack],
  );

  const [startingAdvisorExecutionId, setStartingAdvisorExecutionId] = useState<
    string | null
  >(null);
  const [advisorStartError, setAdvisorStartError] = useState<string | null>(
    null,
  );
  useEffect(() => {
    setAdvisorStartError(null);
    setStartingAdvisorExecutionId(null);
  }, [activeExecutionId]);

  const runAdvisorForActiveExecution = useCallback(async (): Promise<void> => {
    setAdvisorStartError(null);
    setStartingAdvisorExecutionId(activeExecutionId);
    try {
      const result = await window.pipelines.runAdvisor(activeExecutionId);
      if (!result.success || !result.data) {
        throw new Error(result.error || 'Failed to start Workflow Advisor');
      }
      handleAdvisorEvent({
        executionId: activeExecutionId,
        snapshot: result.data,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      setAdvisorStartError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setStartingAdvisorExecutionId((current) =>
        current === activeExecutionId ? null : current,
      );
    }
  }, [activeExecutionId, handleAdvisorEvent]);

  const title =
    state?.pipeline_snapshot.name ?? summary?.pipeline_name ?? 'Workflow run';
  const rootLabel =
    viewStack.length > 0
      ? (rootSummary?.pipeline_name ?? 'Workflow run')
      : title;

  const handleBodyScroll = useRetainedBodyScroll(bodyRef, state !== undefined);
  const runBotModeBlock =
    state === undefined ? undefined : executionBotModeBlock(state);
  const renderNav = (nav: JSX.Element): ReactNode =>
    navigation === undefined ? (
      nav
    ) : (
      <PipelineCollapsibleNav navigation={navigation}>
        {nav}
      </PipelineCollapsibleNav>
    );

  useEffect((): (() => void) | undefined => {
    if (reportRevealRequest === appliedReportRevealRef.current)
      return undefined;
    appliedReportRevealRef.current = reportRevealRequest;
    const region = reportRegionRef.current;
    if (visibleSelection !== null || region === null) return undefined;
    const reduceMotion =
      region.ownerDocument.defaultView?.matchMedia?.(
        '(prefers-reduced-motion: reduce)',
      ).matches === true;
    region.scrollIntoView({
      block: 'start',
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
    region.focus({ preventScroll: true });
    return keepReportPinned(region, bodyRef.current);
  }, [reportRevealRequest, visibleSelection]);

  const pauseResumeContent =
    archived || state === undefined ? null : (
      <PipelinePauseResumeContent
        executionId={activeExecutionId}
        state={state}
        idScope={idScope}
      />
    );

  return (
    <div
      ref={actionsProp === undefined ? ownActions.dialogAnchorRef : undefined}
      className={className ?? 'flex min-h-0 min-w-0 flex-1 flex-col'}
      data-testid="pipeline-execution-detail"
      data-execution-id={executionId}
      data-active-execution-id={activeExecutionId}
    >
      {renderHeader?.({ title, activeExecutionId, state, summary })}
      {!archived &&
        actions.renderActionError(activeExecutionId, (): void => {
          notifyActionNavigation('chat');
        })}
      {(viewStack.length > 0 || state?.rerun_source_id) && (
        <Surface variant="section" boundary="bottom" className="shrink-0">
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 text-xs">
            {viewStack.length > 0 && (
              <CustomizeBreadcrumbs
                items={[
                  {
                    key: 'root',
                    label: rootLabel,
                    onSelect: () => navigateToBreadcrumb(-1),
                  },
                  ...viewStack.map((entry, index) => ({
                    key: entry.executionId,
                    label: entry.label,
                    onSelect: () => navigateToBreadcrumb(index),
                  })),
                ]}
              />
            )}
            {state?.rerun_source_id && (
              <span className="text-2xs fg-secondary">
                Started over from{' '}
                <span className="font-medium fg-primary/80">
                  {rerunSourceSummary?.pipeline_name ??
                    state.rerun_source_id.slice(0, 8)}
                </span>
              </span>
            )}
          </div>
        </Surface>
      )}

      {!state && loadFailed && renderLoadFailed !== undefined ? (
        renderLoadFailed()
      ) : !state ? (
        <div className="flex min-h-80 flex-1 items-center justify-center gap-3 p-6 text-s fg-secondary">
          {loadFailed ? (
            'Failed to load execution details.'
          ) : (
            <>
              <LoadingSpinner tone="active" />
              Loading execution details…
            </>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {archived ? null : (
            <PipelineExecutionActionBar
              executionId={activeExecutionId}
              state={state}
              summary={summary}
              actions={actions}
              watchers={pipelineWatchers}
              onNavigatedAway={notifyActionNavigation}
              onViewReport={viewReportInline ? showReportInline : undefined}
              leading={
                navigation === undefined ? undefined : (
                  <PipelineNavToggleZone
                    navigation={navigation}
                    navId={navId}
                  />
                )
              }
            />
          )}
          <PipelineRunBackgroundNotice
            appDependencyApplicable
            assessment={state.survival_assessment}
            status={state.status}
            pausedAt={state.paused_at}
          />
          <div className="relative isolate flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden">
            {renderNav(
              <PipelineDetailsNav
                id={navigation === undefined ? undefined : navId}
                state={state}
                jobOrder={jobOrder}
                selected={visibleSelection}
                costEntry={
                  hasCost && costView !== null
                    ? {
                        amount: formatCostTotalIn(
                          costView.run.totals,
                          costCurrency,
                        ),
                      }
                    : undefined
                }
                statusFilter={statusFilter}
                onSelect={selectFromNav}
                onStatusFilter={(s): void => {
                  updateStatusFilter(() => s);
                  if (
                    selectedJobTarget !== null &&
                    s !== 'all' &&
                    state.job_groups[selectedJobTarget.jobId]?.status !== s &&
                    !state.job_groups[
                      selectedJobTarget.jobId
                    ]?.variant_job_ids.some(
                      (physicalId) => state.jobs[physicalId]?.status === s,
                    )
                  ) {
                    updateSelectedJob(() => null);
                  }
                }}
                onOpenDefinition={openDefinitionFromNav}
              />,
            )}
            <div
              ref={setBodyElement}
              tabIndex={navigation === undefined ? undefined : -1}
              onScroll={handleBodyScroll}
              className="min-w-0 flex-1 overflow-y-auto focus:outline-none"
              data-testid="pipeline-execution-detail-body"
            >
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto p-5 pt-4">
                {visibleSelection === null ? (
                  <>
                    {pauseResumeContent}
                    {runBotModeBlock !== undefined && (
                      <DesktopBotModeBlockNotice
                        block={runBotModeBlock}
                        workflowName={state.pipeline_snapshot.name}
                      />
                    )}
                    {state.error && (
                      <Notice
                        errorSource="pipeline-execution-detail"
                        className=""
                        intent="destructive"
                        title="Execution error"
                      >
                        <span className="whitespace-pre-wrap break-words font-mono">
                          {state.error}
                        </span>
                      </Notice>
                    )}
                    <PipelineSummaryView
                      state={state}
                      jobOrder={jobOrder}
                      advisorSnapshot={advisorSnapshot}
                      advisorRunning={
                        startingAdvisorExecutionId === activeExecutionId
                      }
                      onRunAdvisor={() => {
                        void runAdvisorForActiveExecution();
                      }}
                      advisorStartError={advisorStartError}
                      onSelectJob={(jobId): void => selectJob({ jobId })}
                      hideAdvisor={archived}
                      githubReviewSlot={
                        githubReview ? (
                          <div data-testid="pipeline-summary-github-review">
                            <GitHubReviewOutcome
                              {...githubReview}
                              {...(reviewNeedsLink
                                ? {
                                    onLinkGitHub: reviewApprovalLink.link,
                                    linkBusy: reviewApprovalLink.busy,
                                  }
                                : {})}
                            />
                          </div>
                        ) : null
                      }
                      costPreviewSlot={
                        hasCost &&
                        costView !== null &&
                        runCost !== null &&
                        activeExecutionId === executionId ? (
                          <div data-testid="pipeline-summary-cost-preview">
                            <Suspense fallback={null}>
                              <LazyPipelineRunCostPreviewCard
                                client={runCost.client}
                                scope={runCost.scope}
                                executionId={executionId}
                                store={runCost.store}
                                onOpen={(): void =>
                                  selectFromNav({ entry: 'cost' })
                                }
                              />
                            </Suspense>
                          </div>
                        ) : null
                      }
                      reportSlot={
                        <WorkflowReportRegion
                          ref={reportRegionRef}
                          tabIndex={-1}
                          role="region"
                          aria-label="Report"
                          data-testid="pipeline-report-region"
                        >
                          {state.report_outputs ? (
                            <PipelineReportView
                              executionId={activeExecutionId}
                              reportOutputs={state.report_outputs}
                              archivedSource={archivedSource}
                            />
                          ) : (
                            <EmptyState title="No report has been generated for this run yet." />
                          )}
                        </WorkflowReportRegion>
                      }
                    />
                  </>
                ) : isPipelineDetailsDefinitionSelection(visibleSelection) ? (
                  <PipelineRunDefinitionUsed definition={definitionUsed} />
                ) : isPipelineDetailsCostSelection(visibleSelection) ? (
                  runCost !== null && costNavigator !== undefined ? (
                    <div data-testid="pipeline-cost-view">
                      <Suspense fallback={null}>
                        <LazyPipelineRunCostView
                          client={runCost.client}
                          navigator={costNavigator}
                          scope={runCost.scope}
                          executionId={executionId}
                          store={runCost.store}
                        />
                      </Suspense>
                    </div>
                  ) : null
                ) : (
                  <>
                    {pauseResumeContent}
                    <PipelineJobView
                      state={state}
                      jobId={visibleSelection.jobId}
                      executionId={activeExecutionId}
                      childSummaries={childSummaries}
                      expandedChildSteps={expandedChildSteps}
                      onToggleChildStep={toggleChildStep}
                      renderChildExecution={renderChildExecution}
                      onViewWorker={archived ? undefined : openWorker}
                      onDrillIntoChild={drillIntoChild}
                      selectedMatrixVariantId={visibleSelection.variantJobId}
                      onSelectMatrixVariant={selectMatrixVariant}
                      archivedSource={archivedSource}
                      logsEnabled={detailEnabled}
                      ownerKind={ownerKind}
                      stepCosts={
                        hasCost ? (costView?.steps ?? undefined) : undefined
                      }
                    />
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {actionsProp === undefined && !archived ? ownActions.dialogs : null}
    </div>
  );
}
