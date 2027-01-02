import type {
  WorkerPipelineArtifact,
  WorkerPipelineExecution,
  WorkerPipelineExecutionDetail,
  WorkerPipelineExecutionView,
  WorkerPipelineJobDetail,
  WorkerPipelineStepDetail,
} from '@canopy/protocol/canopy-core';
import {
  canRerunExecution,
  canResumeExecution,
  canRetryExecution,
  compactPipelineStatusReasonLabel,
  hasRerunReplayData,
  type PipelineStatusReason,
} from '@canopy/ui-shared/lib';
import type {
  PipelineRunDetailJob,
  PipelineRunDetailPauseCheckpoint,
  PipelineRunDetailStep,
  PipelineRunDetailView,
} from '../../code/activity/pipeline/PipelineRunDetailModel';
import {
  isPipelineExecutionActiveStatus,
  type PipelineRunExecutionState,
  type PipelineRunJobGroup,
  type PipelineRunJobResult,
  type PipelineRunSummary,
} from '../../code/activity/pipeline/PipelineRunRows';
import {
  NO_PROJECT_LABEL,
  workflowRunStatusFromPipeline,
  type WorkflowPipelineRunRow,
  type WorkflowRunAction,
  type WorkflowRunRow,
} from '../workflow-run-model';
import { workflowRunStarterOf } from '../workflow-run-starter';

export function cloudWorkflowRunKey(executionId: string): string {
  return `cloud-run:${executionId}`;
}

export function cloudRunStatusReasons(
  detail: WorkerPipelineExecutionDetail | undefined,
): readonly PipelineStatusReason[] {
  return (detail?.statusReasons ?? []).map((reason) => ({
    id: reason.id,
    kind: reason.kind,
    code: reason.code,
    ...(reason.provider === undefined ? {} : { provider: reason.provider }),
    ...(reason.resetsAt === undefined ? {} : { resets_at: reason.resetsAt }),
    ...(reason.accountScope === undefined
      ? {}
      : { account_scope: reason.accountScope }),
  }));
}

export function cloudRunReport(
  detail: WorkerPipelineExecutionDetail | undefined,
): WorkerPipelineArtifact | undefined {
  const reports = (detail?.artifacts ?? []).filter(
    (artifact) => artifact.kind === 'report',
  );
  return reports.find((artifact) => artifact.jobId === null) ?? reports[0];
}

export function cloudRunSummary(
  view: WorkerPipelineExecutionView,
): PipelineRunSummary {
  const { execution, detail } = view;
  const planId = detail?.plan?.planId ?? undefined;
  const rerunSourceId = detail?.initiation.rerunSourceId ?? undefined;
  return {
    id: execution.executionId,
    pipeline_id: execution.pipelineId,
    pipeline_name: execution.name,
    status: execution.status,
    status_reasons: cloudRunStatusReasons(detail),
    started_at: execution.startedAt,
    ...(planId === undefined ? {} : { planId }),
    ...(detail?.plan?.modified === true ? { plan_modified: true } : {}),
    ...(detail?.plan?.saved === true ? { has_plan: true } : {}),
    ...(cloudRunReport(detail) === undefined ? {} : { has_report: true }),
    ...(rerunSourceId === undefined ? {} : { rerun_source_id: rerunSourceId }),
    ...(execution.parentExecutionId === null
      ? {}
      : { parent_execution_id: execution.parentExecutionId }),
    ...(detail?.hidden === true ? { hidden: true } : {}),
  };
}

function stepResults(
  steps: readonly WorkerPipelineStepDetail[],
): PipelineRunJobResult['steps'] {
  return Object.fromEntries(
    steps.map((step) => [step.stepId, { status: step.status }]),
  );
}

function declaredSteps(
  job: WorkerPipelineJobDetail,
): readonly WorkerPipelineStepDetail[] {
  return job.variants[0]?.steps ?? [];
}

export function cloudRunExecutionState(
  view: WorkerPipelineExecutionView,
): PipelineRunExecutionState | undefined {
  const { detail } = view;
  if (detail === undefined) return undefined;
  const jobs: Record<string, PipelineRunJobResult> = {};
  const groups: Record<string, PipelineRunJobGroup> = {};
  for (const job of detail.jobs) {
    for (const variant of job.variants)
      jobs[variant.jobId] = {
        status: variant.status,
        ...(variant.startedAt === null
          ? {}
          : { started_at: variant.startedAt }),
        ...(variant.completedAt === null
          ? {}
          : { completed_at: variant.completedAt }),
        steps: stepResults(variant.steps),
      };
    groups[job.jobId] = {
      kind: job.kind,
      status: job.status,
      variant_job_ids: job.variants.map((variant) => variant.jobId),
      ...(job.startedAt === null ? {} : { started_at: job.startedAt }),
      ...(job.completedAt === null ? {} : { completed_at: job.completedAt }),
      ...(job.maxParallel === null
        ? {}
        : { resolved_max_parallel: job.maxParallel }),
    };
  }
  const kept = 'kept for a rerun';
  return {
    pipeline_snapshot: {
      jobs: Object.fromEntries(
        detail.jobs.map((job) => [
          job.jobId,
          {
            name: job.name,
            needs: job.needs,
            steps: declaredSteps(job).map((step) => ({ id: step.stepId })),
          },
        ]),
      ),
    },
    jobs,
    job_groups: groups,
    ...(detail.initiation.event === null
      ? {}
      : { event_name: detail.initiation.event }),
    inputs_persisted: detail.rerun.inputsPersisted,
    rerun_context: {
      event_data: {
        ...(detail.rerun.planReadyText
          ? { plan_ready: { plan_text: kept } }
          : {}),
        ...(detail.rerun.taskReadyText
          ? { task_ready: { task_text: kept } }
          : {}),
      },
    },
    status_reasons: cloudRunStatusReasons(detail),
    pending_pauses: cloudRunPendingPauses(detail),
  };
}

const STEP_ENDED: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
]);

function detailStepOf(
  step: WorkerPipelineStepDetail,
  children: Readonly<Record<string, WorkerPipelineExecution>>,
): PipelineRunDetailStep {
  const childId = step.childExecutionId;
  const child = childId === null ? undefined : children[childId];
  return {
    step_id: step.stepId,
    name: step.name,
    status: step.status,
    ...(childId !== null &&
      (child !== undefined || !STEP_ENDED.has(step.status)) && {
        child: {
          execution_id: childId,
          name: child?.name ?? 'Child workflow',
          status: child?.status ?? null,
        },
      }),
  };
}

export function cloudRunPendingPauses(
  detail: WorkerPipelineExecutionDetail | undefined,
): readonly PipelineRunDetailPauseCheckpoint[] {
  return (detail?.pendingPauses ?? []).map((pause) => ({
    id: pause.id,
    kind: pause.kind,
    job_id: pause.jobId,
    logical_job_id: pause.logicalJobId,
    step_id: pause.stepId,
    ...(pause.requestUnavailableReason === undefined
      ? {}
      : { request_unavailable_reason: pause.requestUnavailableReason }),
    ...(pause.request === undefined
      ? {}
      : {
          request: {
            ...(pause.request.title === undefined
              ? {}
              : { title: pause.request.title }),
            ...(pause.request.message === undefined
              ? {}
              : { message: pause.request.message }),
            fields: pause.request.fields,
          },
        }),
  }));
}

export function cloudRunDetailView(
  view: WorkerPipelineExecutionView,
  children: Readonly<Record<string, WorkerPipelineExecution>> = {},
): PipelineRunDetailView {
  const detailStep = (step: WorkerPipelineStepDetail): PipelineRunDetailStep =>
    detailStepOf(step, children);
  const jobs: PipelineRunDetailJob[] = (view.detail?.jobs ?? []).map((job) =>
    job.kind === 'matrix'
      ? {
          job_id: job.jobId,
          name: job.name,
          status: job.status,
          steps: [],
          variants: job.variants.map((variant) => ({
            job_id: variant.jobId,
            name: variant.name,
            status: variant.status,
            steps: variant.steps.map(detailStep),
          })),
        }
      : {
          job_id: job.variants[0]?.jobId ?? job.jobId,
          name: job.name,
          status: job.status,
          steps: declaredSteps(job).map(detailStep),
        },
  );
  return {
    id: view.execution.executionId,
    pipeline_name: view.execution.name,
    jobs,
    pending_pauses: cloudRunPendingPauses(view.detail),
  };
}

export const CLOUD_RUN_RETRIES_IN_PLACE = false;

export function cloudRunActions(
  view: WorkerPipelineExecutionView,
): readonly WorkflowRunAction[] {
  const summary = cloudRunSummary(view);
  const actions: WorkflowRunAction[] = [];
  if (canResumeExecution(summary)) actions.push('respond');
  if (isPipelineExecutionActiveStatus(summary.status)) actions.push('cancel');
  if (CLOUD_RUN_RETRIES_IN_PLACE && canRetryExecution(summary))
    actions.push('retry');
  if (
    canRerunExecution(summary) &&
    hasRerunReplayData(cloudRunExecutionState(view))
  )
    actions.push('rerun');
  return actions;
}

function cloudRunRowDetail(
  view: WorkerPipelineExecutionView,
): string | undefined {
  const { execution, detail } = view;
  if (execution.status === 'paused')
    return compactPipelineStatusReasonLabel(cloudRunStatusReasons(detail));
  if (execution.status === 'failure' && execution.error !== null)
    return execution.error;
  return undefined;
}

const time = (value: string | null): number | undefined => {
  if (value === null) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export function cloudWorkflowRunRow(
  view: WorkerPipelineExecutionView,
): WorkflowPipelineRunRow {
  const { execution, detail } = view;
  const rowDetail = cloudRunRowDetail(view);
  return {
    kind: 'pipeline',
    key: cloudWorkflowRunKey(execution.executionId),
    name: execution.name,
    status: workflowRunStatusFromPipeline(execution.status),
    starter: workflowRunStarterOf({
      initiator: detail?.initiation.initiator,
      event: detail?.initiation.event,
      hook: (detail?.initiation.hook ?? null) !== null,
      automationsAreScheduled: true,
    }),
    location: 'cloud',
    where: NO_PROJECT_LABEL,
    startedAt: time(execution.startedAt),
    endedAt: time(execution.completedAt),
    ...(rowDetail === undefined ? {} : { detail: rowDetail }),
    actions: cloudRunActions(view),
    result: { available: true },
    summary: cloudRunSummary(view),
  };
}

export function cloudExecutionIdOfRow(row: WorkflowRunRow): string | undefined {
  return row.kind === 'pipeline' && row.location === 'cloud'
    ? row.summary.id
    : undefined;
}

export function isListedCloudRun(view: WorkerPipelineExecutionView): boolean {
  return (
    view.execution.parentExecutionId === null && view.detail?.hidden !== true
  );
}
