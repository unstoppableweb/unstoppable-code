import type {
  JsonValue,
  RemoteControlPipelinePauseCheckpoint,
  RemoteControlPipelinePauseInputField,
  RemoteControlPipelineRunJob,
  RemoteControlPipelineRunStatusReason,
  RemoteControlPipelineRunStep,
  RemoteControlPipelineRunVariant,
  RemoteControlPipelineStepBillingRoute,
  RemoteControlPipelineSummary,
} from '@canopy/protocol/remote-control/shell';
import type { WorkerPipelineSurvivalAssessment } from '@canopy/protocol/canopy-core';
import { WorkerPipelineSurvivalAssessmentSchema } from '@canopy/protocol/canopy-core';

export function projectRemoteControlPipelineSurvival(
  value: unknown,
): WorkerPipelineSurvivalAssessment | undefined {
  if (typeof value !== 'object' || value === null || !('survival' in value))
    return undefined;
  return WorkerPipelineSurvivalAssessmentSchema.safeParse(value.survival).data;
}
import type {
  PipelineRunDetailJob,
  PipelineRunDetailPauseCheckpoint,
  PipelineRunDetailPauseField,
  PipelineRunDetailStep,
  PipelineRunDetailVariant,
  PipelineRunDetailView,
  PipelineRunExecutionState,
  PipelineRunJobDefinition,
  PipelineRunJobGroup,
  PipelineRunJobResult,
  PipelineRunStatus,
  PipelineRunSummary,
} from '@canopy/ui-app';

const PIPELINE_STEP_OUTPUT_TAIL_MAX_BYTES = 2 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  return typeof value[key] === 'string' ? value[key] : undefined;
}

function readNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  return typeof value[key] === 'number' ? value[key] : undefined;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  return typeof value[key] === 'boolean' ? value[key] : undefined;
}

function clampOutputTail(value: string | undefined): string | undefined {
  if (
    value === undefined ||
    value.length <= PIPELINE_STEP_OUTPUT_TAIL_MAX_BYTES
  ) {
    return value;
  }
  return value.slice(-PIPELINE_STEP_OUTPUT_TAIL_MAX_BYTES);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  return (
    isRecord(value) && Object.values(value).every((entry) => isJsonValue(entry))
  );
}

function projectMatrixValues(value: unknown): Record<string, JsonValue> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, JsonValue] =>
      isJsonValue(entry[1]),
    ),
  );
}

function readBillingRoute(
  value: Record<string, unknown>,
): RemoteControlPipelineStepBillingRoute | undefined {
  const route = readString(value, 'billingRoute');
  return route === 'ai_credits' ||
    route === 'model_gateway' ||
    route === 'account_proxy'
    ? route
    : undefined;
}

/**
 * A run's owner kind from the wire (CAN-7256). Anything but the two literals
 * reads as unknown, and older desktops send none.
 */
export function projectRemoteControlPipelineOwnerKind(
  value: unknown,
): 'personal' | 'organization' | undefined {
  if (!isRecord(value)) return undefined;
  const ownerKind = readString(value, 'ownerKind');
  return ownerKind === 'personal' || ownerKind === 'organization'
    ? ownerKind
    : undefined;
}

function projectSteps(value: unknown): RemoteControlPipelineRunStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rawStep) => {
    if (!isRecord(rawStep)) return [];
    const stepId = readString(rawStep, 'stepId') ?? readString(rawStep, 'id');
    if (!stepId) return [];
    const billingRoute = readBillingRoute(rawStep);
    return [
      {
        stepId,
        name: readString(rawStep, 'name') ?? stepId,
        status: readString(rawStep, 'status') ?? 'queued',
        attempt: readNumber(rawStep, 'attempt'),
        iteration: readNumber(rawStep, 'iteration'),
        outputTail: clampOutputTail(readString(rawStep, 'outputTail')),
        ...(billingRoute ? { billingRoute } : {}),
      },
    ];
  });
}

function projectVariants(
  value: unknown,
): RemoteControlPipelineRunVariant[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((rawVariant) => {
    if (!isRecord(rawVariant)) return [];
    const jobId = readString(rawVariant, 'jobId');
    if (!jobId) return [];
    return [
      {
        jobId,
        name: readString(rawVariant, 'name') ?? jobId,
        status: readString(rawVariant, 'status') ?? 'queued',
        matrix: projectMatrixValues(rawVariant.matrix),
        steps: projectSteps(rawVariant.steps),
      },
    ];
  });
}

function projectExpansion(
  value: Record<string, unknown>,
): RemoteControlPipelineRunJob['expansion'] {
  const expansion = readString(value, 'expansion');
  return expansion === 'pending' ||
    expansion === 'expanded' ||
    expansion === 'failure'
    ? expansion
    : undefined;
}

/**
 * Read a job's dependency ids. An absent (or non-array) value reads as
 * `undefined` so clients keep the single-tier fallback for older desktops; an
 * empty array is preserved, because "this job has no dependencies" is real
 * information the tier computation needs.
 */
function projectNeeds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** Project the canonical pipeline job payload before it reaches UI state. */
export function projectRemoteControlPipelineRunJobs(
  value: unknown,
): RemoteControlPipelineRunJob[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.jobs)) return undefined;
  return value.jobs.flatMap((rawJob) => {
    if (!isRecord(rawJob)) return [];
    const jobId = readString(rawJob, 'jobId') ?? readString(rawJob, 'id');
    if (!jobId) return [];
    const variants = projectVariants(rawJob.variants);
    const expansion = projectExpansion(rawJob);
    const expansionError = readString(rawJob, 'expansionError');
    const needs = projectNeeds(rawJob.needs);
    return [
      {
        jobId,
        name: readString(rawJob, 'name') ?? jobId,
        status: readString(rawJob, 'status') ?? 'queued',
        ...(needs ? { needs } : {}),
        steps: projectSteps(rawJob.steps),
        ...(variants ? { variants } : {}),
        ...(expansion ? { expansion } : {}),
        ...(expansionError ? { expansionError } : {}),
      },
    ];
  });
}

export function projectRemoteControlPipelineRunStatusReasons(
  value: unknown,
): RemoteControlPipelineRunStatusReason[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.statusReasons)) return undefined;
  return value.statusReasons.flatMap((rawReason) => {
    if (!isRecord(rawReason)) return [];
    const id = readString(rawReason, 'id');
    const kind = readString(rawReason, 'kind');
    const code = readString(rawReason, 'code');
    if (!id || !kind || !code) return [];
    return [
      {
        id,
        kind,
        code,
        ...(readString(rawReason, 'provider')
          ? { provider: readString(rawReason, 'provider') }
          : {}),
        ...(readString(rawReason, 'resetsAt')
          ? { resetsAt: readString(rawReason, 'resetsAt') }
          : {}),
      },
    ];
  });
}

function projectPauseInputFields(
  value: unknown,
): RemoteControlPipelinePauseInputField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((rawField) => {
    if (!isRecord(rawField)) return [];
    const key = readString(rawField, 'key');
    const label = readString(rawField, 'label');
    const type = readString(rawField, 'type');
    if (
      !key ||
      !label ||
      (type !== 'string' &&
        type !== 'boolean' &&
        type !== 'number' &&
        type !== 'choice')
    ) {
      return [];
    }
    const rawDefault = rawField.default;
    const defaultValue =
      typeof rawDefault === 'string' ||
      typeof rawDefault === 'number' ||
      typeof rawDefault === 'boolean'
        ? rawDefault
        : undefined;
    const options = projectNeeds(rawField.options);
    return [
      {
        key,
        label,
        type,
        ...(readString(rawField, 'description')
          ? { description: readString(rawField, 'description') }
          : {}),
        ...(readBoolean(rawField, 'required') === undefined
          ? {}
          : { required: readBoolean(rawField, 'required') }),
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
        ...(options === undefined ? {} : { options }),
        ...(readNumber(rawField, 'min') === undefined
          ? {}
          : { min: readNumber(rawField, 'min') }),
        ...(readNumber(rawField, 'max') === undefined
          ? {}
          : { max: readNumber(rawField, 'max') }),
        ...(readBoolean(rawField, 'multiline') === undefined
          ? {}
          : { multiline: readBoolean(rawField, 'multiline') }),
      },
    ];
  });
}

export function projectRemoteControlPipelinePendingPauses(
  value: unknown,
): RemoteControlPipelinePauseCheckpoint[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.pendingPauses)) return undefined;
  return value.pendingPauses.flatMap((rawCheckpoint) => {
    if (!isRecord(rawCheckpoint)) return [];
    const id = readString(rawCheckpoint, 'id');
    const kind = readString(rawCheckpoint, 'kind');
    const jobId = readString(rawCheckpoint, 'jobId');
    const logicalJobId = readString(rawCheckpoint, 'logicalJobId');
    const stepId = readString(rawCheckpoint, 'stepId');
    if (
      !id ||
      (kind !== 'input' && kind !== 'action') ||
      !jobId ||
      !logicalJobId ||
      !stepId
    ) {
      return [];
    }
    const rawRequest = rawCheckpoint.request;
    const requestUnavailableReason = readString(
      rawCheckpoint,
      'requestUnavailableReason',
    );
    const fields = isRecord(rawRequest)
      ? projectPauseInputFields(rawRequest.fields)
      : undefined;
    return [
      {
        id,
        kind,
        jobId,
        logicalJobId,
        stepId,
        ...(requestUnavailableReason === 'too_large'
          ? { requestUnavailableReason }
          : {}),
        ...(isRecord(rawRequest) && fields !== undefined
          ? {
              request: {
                ...(readString(rawRequest, 'title')
                  ? { title: readString(rawRequest, 'title') }
                  : {}),
                ...(readString(rawRequest, 'message')
                  ? { message: readString(rawRequest, 'message') }
                  : {}),
                fields,
              },
            }
          : {}),
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// Shared pipeline-run row adapter (CAN-2865)
//
// `@canopy/ui-app`'s pipeline run rows are modelled on the desktop executor's
// snake_case `ExecutionSummary` / `ExecutionState`. The portal carries the
// camelCase, browser-safe `RemoteControlPipelineRun` projection instead. This is the
// bridge between the two, so the web portal renders the SAME rows the desktop
// does rather than a reduced twin.
//
// Fields the portal genuinely does not carry (`has_plan`, `has_report`,
// `planId`, `rerun_source_id`) are deliberately left absent: the
// shared rows gate their plan/report/lineage affordances on exactly those
// flags, so omitting them hides controls the browser cannot back. This is
// the point, rather than rendering them permanently disabled.
// ---------------------------------------------------------------------------

/** The portal run fields this adapter reads. Structural on purpose. */
export interface RemoteControlPipelineRunLike {
  readonly survival?: WorkerPipelineSurvivalAssessment;
  readonly pausedAt?: string;
  readonly ownerKind?: 'personal' | 'organization';
  readonly localId?: string;
  readonly pipelineLocalId?: string;
  readonly pipelineId?: string;
  readonly pipelineName?: string;
  readonly status: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly parentExecutionId?: string;
  readonly hidden?: boolean;
  readonly worktreeLocalId?: string;
  readonly workspaceLocalId?: string;
  readonly jobs?: readonly RemoteControlPipelineRunJob[];
  readonly statusReasons?: readonly RemoteControlPipelineRunStatusReason[];
  readonly pendingPauses?: readonly RemoteControlPipelinePauseCheckpoint[];
}

/**
 * Portal run status -> the six-state union the shared rows switch on.
 * Unknown/legacy statuses read as `pending` rather than being dropped: a run
 * the browser cannot classify is still a run the user started.
 */
export function toPipelineRunRowStatus(status: string): PipelineRunStatus {
  switch (status) {
    case 'running':
    case 'restarting':
      return 'running';
    case 'paused':
      return 'paused';
    case 'success':
    case 'succeeded':
    case 'completed':
      return 'success';
    case 'failure':
    case 'failed':
    case 'timed_out':
      return 'failure';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

/** Stable row id for a portal run. */
export function pipelineRunRowId(run: RemoteControlPipelineRunLike): string {
  return run.localId ?? run.pipelineLocalId ?? run.pipelineName ?? '';
}

/** Build the shared `PipelineRunSummary` for one portal run. */
export function toPipelineRunSummary(
  run: RemoteControlPipelineRunLike,
): PipelineRunSummary {
  return {
    id: pipelineRunRowId(run),
    pipeline_id: run.pipelineId ?? run.pipelineLocalId ?? '',
    pipeline_name: run.pipelineName ?? run.pipelineLocalId ?? 'Workflow',
    status: toPipelineRunRowStatus(run.status),
    // The portal carries no structured pause/failure reasons yet; an empty
    // list renders no reason chip, which is honest.
    status_reasons: (run.statusReasons ?? []).map((reason) => ({
      id: reason.id,
      kind: reason.kind,
      code: reason.code,
      ...(reason.provider ? { provider: reason.provider } : {}),
      ...(reason.resetsAt ? { resets_at: reason.resetsAt } : {}),
    })),
    started_at: run.startedAt ?? '',
    ...(run.workspaceLocalId ? { project_id: run.workspaceLocalId } : {}),
    ...(run.worktreeLocalId ? { worktree_id: run.worktreeLocalId } : {}),
    ...(run.parentExecutionId
      ? { parent_execution_id: run.parentExecutionId }
      : {}),
    ...(run.hidden !== undefined ? { hidden: run.hidden } : {}),
    // `trigger_source` is intentionally omitted. The shared badge is a HOOK
    // badge and reads `hook_label` / `triggered_at`, neither of which the
    // portal's coarse `triggerSource` string carries. Synthesizing them would
    // put a blank badge on every hook-triggered run.
  };
}

function stepStatusRecord(
  steps: readonly RemoteControlPipelineRunStep[],
): Record<string, { readonly status: string }> {
  const record: Record<string, { readonly status: string }> = {};
  for (const step of steps) {
    record[step.stepId] = { status: step.status };
  }
  return record;
}

/**
 * Build the shared `PipelineRunExecutionState` from a portal run's jobs
 * skeleton, so the DAG progress bar renders on web exactly as on desktop.
 *
 * Always returns a state, even for a run with no jobs skeleton (the shared
 * DAG bar collapses itself to an empty element when there are no tiers). That
 * matters beyond the bar: the rows read the ABSENCE of a state as "this run
 * definitely has no rerun replay data" and disable Start over on the strength
 * of it. The portal never carries `inputs_persisted` / `rerun_context`, so
 * web does not know that, and must not claim it. The desktop fails the
 * command closed if the run genuinely cannot replay.
 */
export function toPipelineRunExecutionState(
  run: RemoteControlPipelineRunLike,
): PipelineRunExecutionState {
  const jobs = run.jobs ?? [];
  const snapshotJobs: Record<string, PipelineRunJobDefinition> = {};
  const jobResults: Record<string, PipelineRunJobResult> = {};
  const jobGroups: Record<string, PipelineRunJobGroup> = {};
  for (const job of jobs) {
    snapshotJobs[job.jobId] = {
      name: job.name,
      needs: [...(job.needs ?? [])],
      steps: job.steps.map((step) => ({ id: step.stepId })),
    };
    jobResults[job.jobId] = {
      status: job.status,
      steps: stepStatusRecord(job.steps),
    };
    const variants = job.variants ?? [];
    jobGroups[job.jobId] =
      variants.length > 0
        ? {
            kind: 'matrix',
            status: job.status,
            variant_job_ids: variants.map((variant) => variant.jobId),
          }
        : { kind: 'single', status: job.status, variant_job_ids: [job.jobId] };
    for (const variant of variants) {
      jobResults[variant.jobId] = {
        status: variant.status,
        steps: stepStatusRecord(variant.steps),
      };
    }
  }
  return {
    pipeline_snapshot: { jobs: snapshotJobs },
    jobs: jobResults,
    job_groups: jobGroups,
    ...(run.statusReasons && run.statusReasons.length > 0
      ? {
          status_reasons: run.statusReasons.map((reason) => ({
            id: reason.id,
            kind: reason.kind,
            code: reason.code,
            ...(reason.provider ? { provider: reason.provider } : {}),
            ...(reason.resetsAt ? { resets_at: reason.resetsAt } : {}),
          })),
        }
      : {}),
    ...(run.pendingPauses && run.pendingPauses.length > 0
      ? {
          pending_pauses: run.pendingPauses.map((checkpoint) => ({
            id: checkpoint.id,
            kind: checkpoint.kind,
            job_id: checkpoint.jobId,
            logical_job_id: checkpoint.logicalJobId,
            step_id: checkpoint.stepId,
            ...(checkpoint.request ? { request: checkpoint.request } : {}),
          })),
        }
      : {}),
  };
}

/**
 * Build the shared `PipelineRunDetailView` from a portal run entity.
 *
 * A sibling of {@link toPipelineRunExecutionState}: camelCase wire shape ->
 * the snake_case view model `packages/ui-app` renders. Structural narrowing
 * only — no `as` casts, and every optional field is omitted rather than
 * defaulted so the shared surface can tell "absent" from "empty".
 */
export function toPipelineRunDetailView(
  run: RemoteControlPipelineRunLike,
): PipelineRunDetailView {
  const jobs: PipelineRunDetailJob[] = (run.jobs ?? []).map((job) => ({
    job_id: job.jobId,
    name: job.name,
    status: job.status,
    steps: job.steps.map(toPipelineRunDetailStep),
    ...(job.variants && job.variants.length > 0
      ? {
          variants: job.variants.map(
            (
              variant: RemoteControlPipelineRunVariant,
            ): PipelineRunDetailVariant => ({
              job_id: variant.jobId,
              name: variant.name,
              status: variant.status,
              steps: variant.steps.map(toPipelineRunDetailStep),
            }),
          ),
        }
      : {}),
  }));

  const pendingPauses: PipelineRunDetailPauseCheckpoint[] = (
    run.pendingPauses ?? []
  ).map((checkpoint) => ({
    id: checkpoint.id,
    kind: checkpoint.kind,
    job_id: checkpoint.jobId,
    logical_job_id: checkpoint.logicalJobId,
    step_id: checkpoint.stepId,
    ...(checkpoint.requestUnavailableReason
      ? { request_unavailable_reason: checkpoint.requestUnavailableReason }
      : {}),
    ...(checkpoint.request
      ? {
          request: {
            ...(checkpoint.request.title
              ? { title: checkpoint.request.title }
              : {}),
            ...(checkpoint.request.message
              ? { message: checkpoint.request.message }
              : {}),
            fields: checkpoint.request.fields.map(
              toPipelineRunDetailPauseField,
            ),
          },
        }
      : {}),
  }));

  return {
    id: pipelineRunRowId(run),
    pipeline_name: run.pipelineName ?? run.pipelineLocalId ?? 'Workflow',
    jobs,
    survival: run.survival,
    paused_at: run.pausedAt,
    ...(run.ownerKind !== undefined ? { owner_kind: run.ownerKind } : {}),
    ...(pendingPauses.length > 0 ? { pending_pauses: pendingPauses } : {}),
  };
}

function toPipelineRunDetailStep(
  step: RemoteControlPipelineRunStep,
): PipelineRunDetailStep {
  return {
    step_id: step.stepId,
    name: step.name,
    status: step.status,
    ...(step.outputTail !== undefined ? { output_tail: step.outputTail } : {}),
    ...(step.billingRoute !== undefined
      ? { billing_route: step.billingRoute }
      : {}),
  };
}

function toPipelineRunDetailPauseField(
  field: RemoteControlPipelinePauseInputField,
): PipelineRunDetailPauseField {
  return {
    key: field.key,
    label: field.label,
    type: field.type,
    ...(field.description !== undefined
      ? { description: field.description }
      : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.options !== undefined ? { options: [...field.options] } : {}),
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
    ...(field.multiline !== undefined ? { multiline: field.multiline } : {}),
  };
}

/**
 * The pipelines the paired desktop flags as owned by one of its automations
 * (CAN-4551). Each folds into its automation, which the Portal does not list.
 */
export function automationOwnedPipelineIds(
  pipelines: readonly RemoteControlPipelineSummary[],
): ReadonlySet<string> {
  return new Set(
    pipelines.flatMap((pipeline) =>
      pipeline.ownedByAutomation ? [pipeline.pipelineId] : [],
    ),
  );
}
