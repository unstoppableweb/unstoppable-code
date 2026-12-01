'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  buildPipelineRunDetailJobs,
  flattenPipelineRunDetailSteps,
  PipelineRunDetail,
  PipelineRunsSectionBody,
  pipelineRunStatusBadge,
  type PipelineRunBreadcrumbEntry,
  type PipelineRunDetailStepSelection,
  type PipelineRunExecutionState,
  type PipelineRunPauseResponse,
  type PipelineRunSummary,
} from '@canopy/ui-app';
import {
  Badge,
  Button,
  DialogModal,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { buildExecutionTree } from '@canopy/ui-shared/lib';
import type { RemoteControlPipelinePauseResponse } from '@canopy/protocol/remote-control/shell';
import {
  pipelineRunRowId,
  toPipelineRunDetailView,
  toPipelineRunExecutionState,
  toPipelineRunSummary,
} from '@/lib/remote-control/pipeline-projection';
import {
  buildPipelineCancelCommand,
  buildPipelineExecutionGetCommand,
  buildPipelineLogRequestCommand,
  buildPipelineRerunCommand,
  buildPipelineResumeCommand,
  buildPipelineRetryCommand,
} from './pipeline-commands';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlPipelineRunEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

type SendCommand = NonNullable<RemoteControlPanelProps['onSendCommand']>;

interface StepSelection {
  readonly runId: string;
  readonly jobId?: string;
  readonly stepId?: string;
}

type PipelineActionKind = 'cancel' | 'resume' | 'retry' | 'rerun';

interface PendingPipelineAction {
  readonly kind: PipelineActionKind;
  readonly runId: string;
  readonly commandId?: string;
}

function pipelineActionKey(kind: PipelineActionKind, runId: string): string {
  return `${kind}:${runId}`;
}

export interface RemoteControlPipelineRunsSectionProps {
  readonly state: RemoteControlSessionShellState;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly onSendCommand: SendCommand;
}

/** Newest first, so an in-flight run is always the first row. */
export function selectPipelineRunsForWorktree(
  state: Pick<RemoteControlSessionShellState, 'pipelineRuns'>,
  workspaceLocalId: string,
  worktreeLocalId: string,
): RemoteControlPipelineRunEntity[] {
  return state.pipelineRuns
    .filter(
      (run) =>
        run.workspaceLocalId === workspaceLocalId &&
        run.worktreeLocalId === worktreeLocalId,
    )
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
}

/**
 * Web host body for the shared `pipeline-runs` activity section (CAN-2865).
 *
 * Rendered through `ActivityPanel`'s `sectionOverrides` seam, the same seam
 * the desktop renderer uses, so the browser gets the desktop's run rows
 * (status pill, DAG progress, Cancel / Resume / Retry / Start over) instead of
 * the reduced read-only projection it fell through to before.
 *
 * Only installed when the host's `pipelines` capability is `execute`; a
 * read-only host falls through to ActivityPanel's built-in projection section
 * rather than rendering controls that do nothing.
 *
 * Known gap, stated rather than silent: the portal has no queue projection, so
 * queued and pending runs are not shown here. A run appears once the executor
 * has started it.
 */
export function RemoteControlPipelineRunsSection({
  state,
  workspaceLocalId,
  worktreeLocalId,
  onSendCommand,
}: RemoteControlPipelineRunsSectionProps): JSX.Element | null {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [pendingActions, setPendingActions] = useState<
    Readonly<Record<string, PendingPipelineAction>>
  >(() => ({}));
  const pendingRunIdsRef = useRef(new Set<string>());
  const [commandError, setCommandError] = useState<string | null>(null);
  const [detailSelection, setDetailSelection] = useState<StepSelection | null>(
    null,
  );
  const [hiddenExpanded, setHiddenExpanded] = useState(false);

  const runs = useMemo(
    () =>
      selectPipelineRunsForWorktree(state, workspaceLocalId, worktreeLocalId),
    [state, workspaceLocalId, worktreeLocalId],
  );

  const target = useMemo(
    () => ({ workspaceLocalId, worktreeLocalId }),
    [workspaceLocalId, worktreeLocalId],
  );

  const pendingActionValues = Object.values(pendingActions);
  const mutatingPendingIds = new Set(
    pendingActionValues.map((action) => action.runId),
  );
  const cancellingId =
    pendingActionValues.find((action) => action.kind === 'cancel')?.runId ??
    null;
  const resumingId =
    pendingActionValues.find((action) => action.kind === 'resume')?.runId ??
    null;
  const retryingIds = new Set(
    pendingActionValues
      .filter((action) => action.kind === 'retry')
      .map((action) => action.runId),
  );
  const rerunningIds = new Set(
    pendingActionValues
      .filter((action) => action.kind === 'rerun')
      .map((action) => action.runId),
  );

  useEffect(() => {
    const completedIds = new Set(state.completedCommandIds);
    const pipelineEventIds = new Set(
      runs.flatMap((run) => (run.commandId ? [run.commandId] : [])),
    );
    const completedActions = Object.entries(pendingActions).filter(
      ([, action]) =>
        action.commandId !== undefined &&
        (completedIds.has(action.commandId) ||
          pipelineEventIds.has(action.commandId)),
    );
    if (completedActions.length === 0) return;

    const streamedError = completedActions
      .map(([, action]) =>
        action.commandId
          ? state.failedCommandErrors[action.commandId]
          : undefined,
      )
      .find((message) => message !== undefined);
    if (streamedError !== undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the event stream is the terminal action acknowledgement
      setCommandError(streamedError);
    }
    setPendingActions((current) => {
      const next = { ...current };
      for (const [key, completed] of completedActions) {
        if (next[key]?.commandId === completed.commandId) {
          pendingRunIdsRef.current.delete(completed.runId);
          delete next[key];
        }
      }
      return next;
    });
  }, [
    pendingActions,
    runs,
    state.completedCommandIds,
    state.failedCommandErrors,
  ]);

  const { visibleRoots, hiddenRoots, statesById, summaryLookup } =
    useMemo(() => {
      const summaries = runs.map((run) => toPipelineRunSummary(run));
      const states: Record<string, PipelineRunExecutionState> = {};
      const lookup: Record<string, PipelineRunSummary> = {};
      for (const run of runs) {
        const id = pipelineRunRowId(run);
        states[id] = toPipelineRunExecutionState(run);
      }
      for (const summary of summaries) lookup[summary.id] = summary;
      const tree = buildExecutionTree(summaries);
      return {
        visibleRoots: tree.filter((node) => node.summary.hidden !== true),
        hiddenRoots: tree.filter((node) => node.summary.hidden === true),
        statesById: states,
        summaryLookup: lookup,
      };
    }, [runs]);

  /**
   * Every control here is fire-and-forget and reconciles through
   * `portal.pipeline.event`. Submission failures can still populate `error`;
   * execution state changes arrive on the event stream.
   */
  const send = useCallback(
    (request: Parameters<SendCommand>[0]): Promise<void> =>
      onSendCommand(request).then(
        (result) => {
          setCommandError(result.error ?? null);
        },
        (error: unknown) => {
          setCommandError(
            error instanceof Error ? error.message : 'Something went wrong.',
          );
        },
      ),
    [onSendCommand],
  );

  const dispatchAction = useCallback(
    (
      kind: PipelineActionKind,
      runId: string,
      request: Parameters<SendCommand>[0],
    ): void => {
      if (pendingRunIdsRef.current.has(runId)) return;
      pendingRunIdsRef.current.add(runId);
      const key = pipelineActionKey(kind, runId);
      setCommandError(null);
      setPendingActions((current) => ({
        ...current,
        [key]: { kind, runId },
      }));
      void onSendCommand(request).then(
        (result) => {
          if (result.error !== undefined) {
            setCommandError(result.error);
            pendingRunIdsRef.current.delete(runId);
            setPendingActions((current) => {
              const next = { ...current };
              delete next[key];
              return next;
            });
            return;
          }
          setPendingActions((current) =>
            current[key]
              ? {
                  ...current,
                  [key]: { kind, runId, commandId: result.commandId },
                }
              : current,
          );
        },
        (error: unknown) => {
          setCommandError(
            error instanceof Error ? error.message : 'Something went wrong.',
          );
          pendingRunIdsRef.current.delete(runId);
          setPendingActions((current) => {
            const next = { ...current };
            delete next[key];
            return next;
          });
        },
      );
    },
    [onSendCommand],
  );

  const handleCancel = useCallback(
    (id: string): void => {
      dispatchAction('cancel', id, buildPipelineCancelCommand(id, target));
    },
    [dispatchAction, target],
  );

  const handleResume = useCallback(
    (
      id: string,
      pauseResponses?: readonly PipelineRunPauseResponse[],
    ): void => {
      const responses: RemoteControlPipelinePauseResponse[] = (
        pauseResponses ?? []
      ).map((response) => ({
        checkpointId: response.checkpoint_id,
        jobId: response.job_id,
        stepId: response.step_id,
        ...(response.answers ? { answers: { ...response.answers } } : {}),
      }));
      dispatchAction(
        'resume',
        id,
        buildPipelineResumeCommand(id, target, responses),
      );
    },
    [dispatchAction, target],
  );

  const handleRetry = useCallback(
    (id: string): void => {
      dispatchAction('retry', id, buildPipelineRetryCommand(id, target));
    },
    [dispatchAction, target],
  );

  const handleRerun = useCallback(
    (id: string): void => {
      dispatchAction('rerun', id, buildPipelineRerunCommand(id, target));
    },
    [dispatchAction, target],
  );

  /**
   * The browser has no run-detail route yet, so opening a run refreshes it:
   * `execution.get` re-reads the desktop's execution state and the desktop
   * re-upserts the row through `portal.pipeline.event`. Clicking a specific
   * job additionally pulls that job's newest step log tail so the step status
   * the row draws is backed by a fresh read rather than a stale cache.
   */
  const handleOpenDetail = useCallback(
    (
      rootId: string,
      viewStack: readonly PipelineRunBreadcrumbEntry[],
      jobId?: string,
    ): void => {
      const runId = viewStack[viewStack.length - 1]?.executionId ?? rootId;
      setDetailSelection({ runId, ...(jobId ? { jobId } : {}) });
      void send(buildPipelineExecutionGetCommand(runId, target));
    },
    [send, target],
  );

  const detailRun =
    detailSelection === null
      ? undefined
      : runs.find((entry) => pipelineRunRowId(entry) === detailSelection.runId);

  const handleToggleExpand = useCallback((id: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const noop = useCallback((): void => undefined, []);

  if (runs.length === 0) {
    return (
      <p
        className="text-xs fg-secondary"
        data-testid="activity-pipeline-runs-empty"
      >
        No workflow runs.
      </p>
    );
  }

  return (
    <div data-testid="remote-control-pipeline-runs">
      <PipelineRunsSectionBody
        actionFeedback={
          <ErrorBanner
            errorSource="remote-control-pipeline-runs-error"
            className=""
            error={commandError}
            onDismiss={() => setCommandError(null)}
            testId="remote-control-pipeline-runs-error"
          />
        }
        layout="card"
        visibleRoots={visibleRoots}
        hiddenRoots={hiddenRoots}
        hiddenExpanded={hiddenExpanded}
        onHiddenExpandedChange={setHiddenExpanded}
        runRowProps={{
          expandedIds,
          onToggleExpand: handleToggleExpand,
          statesById,
          cancellingId,
          resumingId,
          onOpenDetail: handleOpenDetail,
          onCancel: handleCancel,
          onResume: handleResume,
          onRetry: handleRetry,
          onRerun: handleRerun,
          // Plan, report, lineage and App Advisor follow-ups have no portal
          // command behind them. The shared rows gate the first three on
          // summary flags this adapter never sets, and `onDebugFailure` is
          // omitted entirely so no Debug chip renders.
          onChatFollowUp: noop,
          onReportChatFollowUp: noop,
          onViewReport: noop,
          onPipelineFollowUp: noop,
          onOpenPlan: noop,
          onOpenSource: noop,
          chatFollowUpDisabled: true,
          retryingIds,
          rerunningIds,
          mutatingPendingIds,
          debuggingFailureId: null,
          summaryLookup,
          parentChain: [],
        }}
      />
      {detailRun !== undefined && detailSelection !== null && (
        // Unmount-on-close is the primary reset now that the detail is an
        // overlay; the key stays as the belt-and-braces path for a
        // programmatic selection change while it is already open.
        <RemoteControlPipelineRunDetailOverlay
          key={`${detailRun.localId}:${detailSelection.jobId ?? ''}`}
          run={detailRun}
          summary={summaryLookup[detailSelection.runId]}
          executionState={statesById[detailSelection.runId]}
          initialJobId={detailSelection.jobId}
          target={target}
          send={send}
          errorMessage={commandError ?? undefined}
          cancelling={cancellingId === detailSelection.runId}
          resuming={resumingId === detailSelection.runId}
          retrying={retryingIds.has(detailSelection.runId)}
          rerunning={rerunningIds.has(detailSelection.runId)}
          mutationPending={mutatingPendingIds.has(detailSelection.runId)}
          onCancel={handleCancel}
          onResume={handleResume}
          // Retry and Start over create a NEW execution. The overlay is pinned
          // to `detailSelection.runId` and would otherwise sit on a run that
          // just went terminal, so both close it. Cancel and Resume do not —
          // you want to watch the status change.
          onRetry={(id): void => {
            handleRetry(id);
            setDetailSelection(null);
          }}
          onRerun={(id): void => {
            handleRerun(id);
            setDetailSelection(null);
          }}
          onClose={(): void => setDetailSelection(null)}
        />
      )}
    </div>
  );
}

interface RemoteControlPipelineRunDetailOverlayProps {
  readonly run: RemoteControlPipelineRunEntity;
  readonly summary?: PipelineRunSummary;
  readonly executionState?: PipelineRunExecutionState;
  readonly initialJobId?: string;
  readonly target: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  };
  readonly send: (request: Parameters<SendCommand>[0]) => Promise<void>;
  readonly errorMessage?: string;
  readonly cancelling: boolean;
  readonly resuming: boolean;
  readonly retrying: boolean;
  readonly rerunning: boolean;
  readonly mutationPending: boolean;
  readonly onCancel: (id: string) => void;
  readonly onResume: (
    id: string,
    pauseResponses?: readonly PipelineRunPauseResponse[],
  ) => void;
  readonly onRetry: (id: string) => void;
  readonly onRerun: (id: string) => void;
  readonly onClose: () => void;
}

/**
 * Full-viewport host for the shared `PipelineRunDetail` (CAN-3020).
 *
 * The detail used to render inline inside the Activity rail, where a
 * VIEWPORT-width breakpoint governed a CONTAINER roughly 28% of the viewport
 * wide — so the log pane collapsed to an unreadable ribbon at any normal
 * desktop window. Once the surface is the viewport, the two widths are the
 * same number and the breakpoint is correct by construction.
 *
 * `DialogModal` portals to `<body>`, so this stays local to the section and
 * costs no prop threading through either of its two mount points.
 */
function RemoteControlPipelineRunDetailOverlay({
  run,
  summary,
  executionState,
  initialJobId,
  target,
  send,
  errorMessage,
  cancelling,
  resuming,
  retrying,
  rerunning,
  mutationPending,
  onCancel,
  onResume,
  onRetry,
  onRerun,
  onClose,
}: RemoteControlPipelineRunDetailOverlayProps): JSX.Element {
  const detailView = useMemo(() => toPipelineRunDetailView(run), [run]);
  const steps = useMemo(
    () =>
      flattenPipelineRunDetailSteps(
        buildPipelineRunDetailJobs(detailView.jobs),
      ),
    [detailView.jobs],
  );
  const initialStep =
    steps.find((entry) => entry.job_id === initialJobId) ?? steps[0];
  const [selectedStep, setSelectedStep] =
    useState<PipelineRunDetailStepSelection | null>(
      initialStep
        ? { job_id: initialStep.job_id, step_id: initialStep.step.step_id }
        : null,
    );

  const selected = steps.find(
    (entry) =>
      entry.job_id === selectedStep?.job_id &&
      entry.step.step_id === selectedStep.step_id,
  );

  // The browser receives only a bounded ~2 KB tail per step, so splitting it
  // is the whole log transport today. The prop is a line array so a wider
  // transport drops in without a breaking change.
  const logLines = useMemo(
    () => (selected?.step.output_tail ?? '').split('\n'),
    [selected],
  );

  const handleSelectStep = useCallback(
    (selection: PipelineRunDetailStepSelection): void => {
      setSelectedStep(selection);
      void send(
        buildPipelineLogRequestCommand(
          run.localId,
          selection.job_id,
          selection.step_id,
          target,
        ),
      );
    },
    [run.localId, send, target],
  );

  // The row's own summary when the section has one (it always should — both
  // are keyed by `pipelineRunRowId`). The fallback runs the SAME projection
  // rather than a hand-rolled subset: the shared action guards read this
  // whole shape, so a divergent copy would gate the overlay's chips
  // differently from the row that opened it.
  const effectiveSummary: PipelineRunSummary =
    summary ?? toPipelineRunSummary(run);

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      // The full size fills the phone viewport in both axes and sizes to its
      // content from `sm` up; `maxHeight` lifts the default cap so it can.
      maxWidth="full"
      maxHeight="100%"
      // Load-bearing: the default scrolling body wrapper would make the whole
      // dialog one scroller and defeat the independently scrolling log pane.
      scrollableBody={false}
      showCloseButton={false}
      trapFocus
      closeOnEscape
      dataTestId="remote-control-pipeline-run-detail"
      title={
        <span className="flex items-center gap-2">
          <span className="truncate">{effectiveSummary.pipeline_name}</span>
          <Badge {...pipelineRunStatusBadge(effectiveSummary.status)}>
            {effectiveSummary.status}
          </Badge>
        </span>
      }
      subtitle={`Run ${run.localId}`}
      topRightActions={
        <Button
          variant="ghost"
          size="compact"
          data-testid="remote-control-pipeline-run-detail-close"
          onClick={onClose}
        >
          Close
        </Button>
      }
    >
      <PipelineRunDetail
        run={detailView}
        appDependencyApplicable
        summary={effectiveSummary}
        executionState={executionState}
        selectedStep={selectedStep}
        onSelectStep={handleSelectStep}
        log={{ lines: logLines }}
        layout="overlay"
        {...(errorMessage !== undefined ? { errorMessage } : {})}
        cancelling={cancelling}
        resuming={resuming}
        retrying={retrying}
        rerunning={rerunning}
        mutationPending={mutationPending}
        onCancel={onCancel}
        onResume={onResume}
        onRetry={onRetry}
        onRerun={onRerun}
      />
    </DialogModal>
  );
}
