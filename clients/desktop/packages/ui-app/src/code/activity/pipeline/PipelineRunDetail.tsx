'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import {
  AnsiOutput,
  Button,
  ExecutionActionButton,
  Notice,
} from '@canopy/ui-shared/components';
import {
  canRerunExecution,
  canResumeExecution,
  canRetryExecution,
  hasRerunReplayData,
} from '@canopy/ui-shared/lib';
import { RerunIcon, RetryIcon } from '@canopy/ui-shared/icons';
import {
  isPipelineExecutionActiveStatus,
  PipelineRunDagProgressBar,
  type PipelineRunExecutionState,
  type PipelineRunPauseResponse,
  type PipelineRunSummary,
} from './PipelineRunRows';
import {
  buildPipelineRunDetailJobs,
  flattenPipelineRunDetailSteps,
  pipelineRunStepKey,
  type PipelineRunDetailView,
} from './PipelineRunDetailModel';
import { PipelineRunPauseForm } from './PipelineRunPauseForm';
import { PipelineRunBackgroundNotice } from './PipelineRunBackgroundNotice';
import { PipelineRunResumeButton } from './PipelineRunResumeButton';
import { PipelineRunStepTree } from './PipelineRunStepTree';
import { PipelineStepBillingLine } from './PipelineStepBillingLine';
import { Surface } from '@canopy/ui-shared/components';

export interface PipelineRunDetailLog {
  readonly lines: readonly string[];
  readonly truncated?: boolean;
  readonly loading?: boolean;
  readonly onLoadMore?: () => void;
  readonly error?: string;
}

export interface PipelineRunDetailStepSelection {
  readonly job_id: string;
  readonly step_id: string;
}

export interface PipelineRunDetailProps {
  readonly run: PipelineRunDetailView;
  readonly appDependencyApplicable: boolean;
  readonly summary: PipelineRunSummary;
  readonly executionState?: PipelineRunExecutionState;

  readonly selectedStep: PipelineRunDetailStepSelection | null;
  readonly onSelectStep: (selection: PipelineRunDetailStepSelection) => void;
  readonly log: PipelineRunDetailLog;

  readonly layout?: 'overlay' | 'panel';

  readonly onCancel?: (executionId: string) => void;
  readonly onRetry?: (executionId: string) => void;
  readonly onRerun?: (executionId: string) => void;
  readonly onResume?: (
    executionId: string,
    pauseResponses?: readonly PipelineRunPauseResponse[],
  ) => void;

  readonly cancelling?: boolean;
  readonly retrying?: boolean;
  readonly rerunning?: boolean;
  readonly resuming?: boolean;
  readonly mutationPending?: boolean;
  readonly errorMessage?: string;
  readonly onOpenChild?: (executionId: string) => void;
  readonly children?: ReactNode;
}

export function PipelineRunDetail({
  run,
  appDependencyApplicable,
  summary,
  executionState,
  selectedStep,
  onSelectStep,
  log,
  layout = 'overlay',
  onCancel,
  onRetry,
  onRerun,
  onResume,
  cancelling = false,
  retrying = false,
  rerunning = false,
  resuming = false,
  mutationPending = false,
  errorMessage,
  onOpenChild,
  children,
}: PipelineRunDetailProps): JSX.Element {
  const groups = useMemo(
    () => buildPipelineRunDetailJobs(run.jobs),
    [run.jobs],
  );
  const steps = useMemo(() => flattenPipelineRunDetailSteps(groups), [groups]);
  const selectedStepBillingRoute =
    selectedStep === null
      ? undefined
      : steps.find(
          (entry) =>
            entry.job_id === selectedStep.job_id &&
            entry.step.step_id === selectedStep.step_id,
        )?.step.billing_route;
  const checkpoints = run.pending_pauses ?? [];

  const showCancel =
    onCancel !== undefined && isPipelineExecutionActiveStatus(summary.status);
  const canResume = onResume !== undefined && canResumeExecution(summary);
  const showResume = canResume && checkpoints.length === 0;
  const showRetry = onRetry !== undefined && canRetryExecution(summary);
  const showRerun =
    onRerun !== undefined &&
    canRerunExecution(summary) &&
    hasRerunReplayData(executionState);
  const showPauseForm = canResume && checkpoints.length > 0;

  const containerClassName =
    layout === 'overlay'
      ? 'flex h-full min-h-0 flex-col gap-3 px-6 pb-6'
      : 'flex min-h-0 flex-col gap-3';

  return (
    <div className={containerClassName} data-testid="pipeline-run-detail">
      <div className="flex flex-wrap items-center gap-1.5">
        {showCancel && (
          <ExecutionActionButton
            label={cancelling ? 'Stopping…' : 'Stop'}
            ariaLabel="Stop workflow run"
            variant="destructive-chip"
            disabled={mutationPending || cancelling}
            stopKeyDownPropagation={false}
            dataTestId="pipeline-run-detail-cancel"
            onClick={(): void => onCancel(summary.id)}
          />
        )}
        {showResume && (
          <PipelineRunResumeButton
            placement="actions"
            resuming={resuming}
            disabled={mutationPending}
            onResume={(): void => onResume(summary.id)}
          />
        )}
        {showRetry && (
          <ExecutionActionButton
            label={retrying ? 'Trying again…' : 'Try again'}
            icon={<RetryIcon />}
            ariaLabel="Try the run again"
            disabled={mutationPending || retrying}
            stopKeyDownPropagation={false}
            dataTestId="pipeline-run-detail-retry"
            onClick={(): void => onRetry(summary.id)}
          />
        )}
        {showRerun && (
          <ExecutionActionButton
            label={rerunning ? 'Starting…' : 'Start over'}
            icon={<RerunIcon />}
            ariaLabel="Start this run over"
            disabled={mutationPending || rerunning}
            stopKeyDownPropagation={false}
            dataTestId="pipeline-run-detail-rerun"
            onClick={(): void => onRerun(summary.id)}
          />
        )}
      </div>

      {executionState && (
        <PipelineRunDagProgressBar executionState={executionState} />
      )}

      {errorMessage !== undefined && (
        <Notice
          errorSource="pipeline-run-detail-error"
          intent="destructive"
          role="status"
          data-testid="pipeline-run-detail-error"
        >
          {errorMessage}
        </Notice>
      )}

      {children}
      <PipelineRunBackgroundNotice
        appDependencyApplicable={appDependencyApplicable}
        assessment={run.survival}
        status={summary.status}
        pausedAt={run.paused_at}
      />

      {showPauseForm && (
        <PipelineRunPauseForm
          checkpoints={checkpoints}
          submitting={mutationPending || resuming}
          onSubmit={(responses): void => onResume(summary.id, responses)}
        />
      )}

      {steps.length === 0 ? (
        <p
          className="text-xs fg-secondary"
          data-testid="pipeline-run-detail-empty"
        >
          This run has no steps yet.
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
          <Surface
            variant="outline"
            className="flex shrink-0 overflow-hidden md:w-72"
          >
            <div
              className="max-h-[32vh] min-w-0 flex-1 overflow-y-auto md:max-h-none"
              data-testid="pipeline-run-detail-steps"
            >
              <PipelineRunStepTree
                groups={groups}
                selected={selectedStep}
                onSelect={onSelectStep}
                {...(onOpenChild !== undefined && { onOpenChild })}
              />
            </div>
          </Surface>
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-1"
            data-testid="remote-control-pipeline-step-log"
          >
            <PipelineStepBillingLine
              route={selectedStepBillingRoute}
              ownerKind={run.owner_kind}
            />
            <AnsiOutput
              key={
                selectedStep === null
                  ? 'no-step'
                  : pipelineRunStepKey(
                      selectedStep.job_id,
                      selectedStep.step_id,
                    )
              }
              lines={log.lines}
              className="min-h-24 flex-1"
              placeholder={
                log.loading === true
                  ? 'Loading output…'
                  : 'This step has no output yet.'
              }
            />
            {log.truncated === true && (
              <p
                className="text-3xs fg-secondary"
                data-testid="pipeline-run-detail-log-truncated"
              >
                Showing the end of this step&apos;s output.
              </p>
            )}
            {log.error !== undefined && (
              <Notice
                errorSource="pipeline-run-detail-log-error"
                intent="destructive"
                role="status"
                data-testid="pipeline-run-detail-log-error"
              >
                {log.error}
              </Notice>
            )}
            {log.loading === true && log.lines.length > 0 && (
              <p
                className="text-3xs fg-secondary"
                role="status"
                data-testid="pipeline-run-detail-log-loading"
              >
                Loading output…
              </p>
            )}
            {log.onLoadMore !== undefined && (
              <div className="flex justify-start">
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={log.loading === true}
                  data-testid="pipeline-run-detail-log-more"
                  onClick={log.onLoadMore}
                >
                  Load more output
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
