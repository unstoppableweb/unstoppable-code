export type CloneJobPhase =
  | 'starting'
  | 'counting'
  | 'compressing'
  | 'receiving'
  | 'resolving'
  | 'checkout'
  | 'finishing';

export const CLONE_JOB_STATUSES = [
  'running',
  'cancelling',
  'succeeded',
  'failed',
] as const;

export type CloneJobStatus = (typeof CLONE_JOB_STATUSES)[number];

export function isCloneJobStatus(value: unknown): value is CloneJobStatus {
  return CLONE_JOB_STATUSES.some((status) => status === value);
}

export interface CloneJobSnapshot {
  id: string;
  repoName: string;
  remoteUrl: string;
  destinationPath: string | null;
  status: CloneJobStatus;
  phase: CloneJobPhase;
  phasePercent: number | null;
  percent: number;
  processedCount: number | null;
  totalCount: number | null;
  received: string | null;
  throughput: string | null;
  startedAt: number;
  background: boolean;
  cancellable: boolean;
  workspaceId: string | null;
  workspaceName: string | null;
  error: string | null;
}

export interface PortableCloneJob {
  readonly id: string;
  readonly repoName: string;
  readonly workspaceName: string | null;
  readonly workspaceId?: string | null;
  readonly status: CloneJobStatus;
  readonly error: string | null;
  readonly background: boolean;
  readonly cancellable: boolean;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function toPortableCloneJob(value: unknown): PortableCloneJob | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const job: Record<string, unknown> = { ...value };
  const { id, repoName, workspaceName, status, error, background } = job;
  const { cancellable, workspaceId } = job;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof repoName !== 'string' ||
    !isNullableString(workspaceName) ||
    !isCloneJobStatus(status) ||
    !isNullableString(error) ||
    typeof background !== 'boolean' ||
    typeof cancellable !== 'boolean'
  ) {
    return null;
  }
  return {
    id,
    repoName,
    workspaceName,
    ...(typeof workspaceId === 'string' && workspaceId.length > 0
      ? { workspaceId }
      : {}),
    status,
    error,
    background,
    cancellable,
  };
}

export function toPortableCloneJobs(value: unknown): PortableCloneJob[] | null {
  if (!Array.isArray(value)) return null;
  const jobs: PortableCloneJob[] = [];
  for (const entry of value) {
    const job = toPortableCloneJob(entry);
    if (job) jobs.push(job);
  }
  return jobs;
}

export function backgroundCloneJobs<J extends { readonly background: boolean }>(
  jobs: readonly J[],
): J[] {
  return jobs.filter((job) => job.background);
}
