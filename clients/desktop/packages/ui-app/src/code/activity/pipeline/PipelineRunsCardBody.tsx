'use client';

import type { JSX } from 'react';
import {
  ActivityCardGroup,
  ActivityCardIconAction,
  ActivityCardItem,
  ActivityCardResumeAction,
  ActivityCardRetryAction,
  ActivityCardShowMore,
  ActivityCardState,
  ActivityCardStopAction,
  StatusGlyph,
} from '@canopy/ui-shared/components';
import {
  canRetryExecution,
  compactPipelineStatusReasonLabel,
  runStatusGlyphState,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import type {
  PipelineRunExecutionState,
  PipelineRunSummary,
} from './PipelineRunRows';
import type { PipelineRunsSectionBodyProps } from './PipelineRunsSectionBody';

const FINISHED_JOB_STATUSES = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
]);

/** `3/7`: the run's finished jobs over all of them, or null before it loads. */
function jobProgress(
  state: PipelineRunExecutionState | undefined,
): string | null {
  if (state === undefined) return null;
  const jobIds = Object.keys(state.pipeline_snapshot.jobs);
  if (jobIds.length === 0) return null;
  const finished = jobIds.filter((jobId) => {
    const group = state.job_groups[jobId];
    const status =
      group?.status ?? state.jobs[group?.variant_job_ids[0] ?? jobId]?.status;
    return status !== undefined && FINISHED_JOB_STATUSES.has(status);
  }).length;
  return `${finished}/${jobIds.length}`;
}

function DismissAction({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <ActivityCardIconAction label={label} onClick={onClick}>
      <CloseIcon />
    </ActivityCardIconAction>
  );
}

/**
 * The Activity card's form of Workflow runs: one row per run, its state on
 * the left, a quiet fact (`3/7`, `Needs input`) and Stop, Resume or Try
 * again on the right. A row opens the run; sub-workflows open from it.
 */
export function PipelineRunsCardBody({
  actionFeedback,
  queuedExecutions = [],
  failedQueuedExecutions = [],
  pendingExecutions = [],
  failedPendingExecutions = [],
  visibleRoots,
  hiddenRoots,
  hiddenExpanded,
  onHiddenExpandedChange,
  onCancelQueuedExecution,
  onDismissFailedQueuedExecution,
  onCancelPendingExecution,
  onDismissFailedPendingExecution,
  onRetryFailedPendingExecution,
  runRowProps,
}: PipelineRunsSectionBodyProps): JSX.Element | null {
  const {
    statesById,
    cancellingId,
    resumingId,
    retryingIds,
    mutatingPendingIds,
    onOpenDetail,
    onCancel,
    onResume,
    onRetry,
  } = runRowProps;

  const runRow = (summary: PipelineRunSummary): JSX.Element => {
    const state = statesById[summary.id];
    const inputRequested =
      state?.pending_pauses?.some(
        (checkpoint) => checkpoint.kind === 'input',
      ) === true;
    const glyph: StatusGlyphState | null =
      summary.status === 'paused'
        ? 'paused'
        : runStatusGlyphState(summary.status);
    const mutationPending = mutatingPendingIds?.has(summary.id) === true;
    // The card offers Stop only while a run runs: a queued or paused run
    // stops from its detail, so its row stays quiet.
    const canStop = onCancel !== undefined && summary.status === 'running';
    const canResume =
      onResume !== undefined &&
      summary.status === 'paused' &&
      state !== undefined &&
      !inputRequested;
    const canRetry = onRetry !== undefined && canRetryExecution(summary);
    const progress = summary.status === 'running' ? jobProgress(state) : null;
    const fact = inputRequested ? (
      <ActivityCardState tone="warning">Needs input</ActivityCardState>
    ) : summary.status === 'paused' ? (
      <ActivityCardState>
        {compactPipelineStatusReasonLabel(
          state?.status_reasons ?? summary.status_reasons,
        )}
      </ActivityCardState>
    ) : progress !== null ? (
      <ActivityCardState>{progress}</ActivityCardState>
    ) : undefined;
    return (
      <ActivityCardItem
        key={summary.id}
        testId={`pipeline-run-card-${summary.id}`}
        icon={glyph === null ? undefined : <StatusGlyph state={glyph} />}
        label={summary.pipeline_name}
        title={summary.pipeline_name}
        onClick={(): void => onOpenDetail(summary.id, [])}
        actions={
          canResume || canStop || canRetry ? (
            <>
              {canResume && (
                <ActivityCardResumeAction
                  disabled={mutationPending || resumingId === summary.id}
                  testId={`pipeline-run-resume-${summary.id}`}
                  onClick={(): void => onResume(summary.id)}
                />
              )}
              {canStop && (
                <ActivityCardStopAction
                  label="Stop workflow run"
                  disabled={mutationPending || cancellingId === summary.id}
                  testId={`pipeline-run-cancel-${summary.id}`}
                  onClick={(): void => onCancel(summary.id)}
                />
              )}
              {canRetry && (
                <ActivityCardRetryAction
                  disabled={mutationPending || retryingIds.has(summary.id)}
                  testId={`pipeline-run-retry-${summary.id}`}
                  onClick={(): void => onRetry(summary.id)}
                />
              )}
            </>
          ) : undefined
        }
      >
        {fact}
      </ActivityCardItem>
    );
  };

  const items: JSX.Element[] = [
    ...queuedExecutions.map((entry) => (
      <ActivityCardItem
        key={`queued-${entry.queueId}`}
        icon={<StatusGlyph state="queued" />}
        label={entry.pipelineName}
        title="Queued: waiting for active workflow runs to finish"
        actions={
          onCancelQueuedExecution ? (
            <ActivityCardStopAction
              label="Cancel queued workflow"
              onClick={(): void => onCancelQueuedExecution(entry.queueId)}
            />
          ) : undefined
        }
      />
    )),
    ...failedQueuedExecutions.map((entry) => (
      <ActivityCardItem
        key={`failed-queued-${entry.queueId}`}
        icon={<StatusGlyph state="failed" />}
        label={entry.pipelineName}
        title={`Queue failed: ${entry.error}`}
        actions={
          onDismissFailedQueuedExecution ? (
            <DismissAction
              label="Dismiss failed queued workflow"
              onClick={(): void =>
                onDismissFailedQueuedExecution(entry.queueId)
              }
            />
          ) : undefined
        }
      >
        <ActivityCardState tone="warning">Queue failed</ActivityCardState>
      </ActivityCardItem>
    )),
    ...pendingExecutions.map((entry) => (
      <ActivityCardItem
        key={`pending-${entry.localId}`}
        icon={<StatusGlyph state="queued" />}
        label={entry.pipelineName}
        title="Queued: waiting for setup"
        actions={
          onCancelPendingExecution ? (
            <ActivityCardStopAction
              label="Cancel queued workflow"
              onClick={(): void => onCancelPendingExecution(entry.localId)}
            />
          ) : undefined
        }
      />
    )),
    ...failedPendingExecutions.map((entry) => (
      <ActivityCardItem
        key={`failed-pending-${entry.localId}`}
        icon={<StatusGlyph state="failed" />}
        label={entry.pipelineName}
        title={`Queue failed: ${entry.error}`}
        actions={
          <>
            {onRetryFailedPendingExecution !== undefined &&
              entry.retryable !== false && (
                <ActivityCardRetryAction
                  label={`Try again for ${entry.pipelineName}`}
                  onClick={(): void =>
                    onRetryFailedPendingExecution(entry.localId)
                  }
                />
              )}
            {onDismissFailedPendingExecution !== undefined && (
              <DismissAction
                label="Dismiss failed queued workflow"
                onClick={(): void =>
                  onDismissFailedPendingExecution(entry.localId)
                }
              />
            )}
          </>
        }
      >
        <ActivityCardState tone="warning">Queue failed</ActivityCardState>
      </ActivityCardItem>
    )),
    ...visibleRoots.map((node) => runRow(node.summary)),
  ];

  if (items.length === 0 && hiddenRoots.length === 0 && !actionFeedback) {
    return null;
  }

  return (
    <div className="flex flex-col">
      {actionFeedback}
      <div className="contents" data-testid="pipeline-runs-primary-list">
        {items}
      </div>
      {hiddenRoots.length > 0 &&
        (hiddenExpanded ? (
          <>
            <ActivityCardGroup>Dismissed</ActivityCardGroup>
            {hiddenRoots.map((node) => runRow(node.summary))}
          </>
        ) : (
          <ActivityCardShowMore
            testId="pipeline-hidden"
            onClick={(): void => onHiddenExpandedChange(true)}
          >
            {`Dismissed (${hiddenRoots.length})`}
          </ActivityCardShowMore>
        ))}
    </div>
  );
}
