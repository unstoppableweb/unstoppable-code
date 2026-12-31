import type {
  ExecutionState,
  JobResult,
  PipelineAdvisorHealthStatus,
  PipelineAdvisorSnapshot,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';

export type JobStatus = Exclude<JobResult['status'], 'waiting_for_capacity'>;

export function presentedJobStatus(
  status: JobResult['status'] | undefined,
): JobStatus | undefined {
  return status === 'waiting_for_capacity' ? 'queued' : status;
}

export const JOB_STATUS_ORDER = [
  'queued',
  'pending',
  'running',
  'restarting',
  'paused',
  'success',
  'failure',
  'cancelled',
  'skipped',
] as const satisfies readonly JobStatus[];

type AllJobStatusesCovered = [JobStatus] extends [
  (typeof JOB_STATUS_ORDER)[number],
]
  ? true
  : never;
const _allJobStatusesCovered: AllJobStatusesCovered = true;
void _allJobStatusesCovered;

export interface JobStatusCount {
  status: JobStatus;
  count: number;
}

export function getPresentJobStatuses(state: ExecutionState): JobStatusCount[] {
  const counts = new Map<JobStatus, number>();
  for (const job of Object.values(state.jobs)) {
    const status = presentedJobStatus(job.status) ?? 'pending';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  for (const group of Object.values(state.job_groups ?? {})) {
    if (group.expansion === 'failure') {
      counts.set('failure', (counts.get('failure') ?? 0) + 1);
    }
  }
  const result: JobStatusCount[] = [];
  for (const status of JOB_STATUS_ORDER) {
    const count = counts.get(status);
    if (count !== undefined) {
      result.push({ status, count });
    }
  }
  return result;
}

const PROMOTE_ADVISOR_HEALTH: ReadonlySet<PipelineAdvisorHealthStatus> =
  new Set(['watch', 'degraded', 'blocked'] as const);

export function shouldPromoteAdvisor(
  snapshot: PipelineAdvisorSnapshot | undefined,
): boolean {
  const health = snapshot?.latestReport?.health?.status;
  if (health === undefined) {
    return false;
  }
  return PROMOTE_ADVISOR_HEALTH.has(health);
}

function stringifyEventInputValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return String(value);
  }
  return JSON.stringify(value);
}

export function buildEventInputs(
  state: ExecutionState,
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(state.inputs)) {
    result[key] = stringifyEventInputValue(value);
  }

  if (state.event_data?.plan_ready) {
    result['plan_path'] = state.event_data.plan_ready.plan_path;
  }

  if (state.event_data?.task_ready) {
    result['task_path'] = state.event_data.task_ready.task_path;
    result['plan_path'] = state.event_data.task_ready.plan_path;
  }

  return result;
}

export function isStepDefaultExpanded(
  stepResult: StepResult | undefined,
): boolean {
  return stepResult?.status === 'running';
}
