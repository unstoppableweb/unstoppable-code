import type { ZodType, z } from 'zod';
import {
  WorkerPipelineControlResultSchema,
  WorkerPipelineExecutionGetResultSchema,
  WorkerPipelineExecutionListResultSchema,
  WorkerPipelineExecutionResultSchema,
  type CanopyErrorPayload,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
  type WorkerPipelineExecutionStatus,
  type WorkerPipelineExecutionView,
  type WorkerPipelinePauseResponse,
} from '@canopy/protocol/canopy-core';
import { AgentPortError } from '../../port/environment-port';
import type { AgentJson } from '../../response';
import { sha256Hex } from '../../sha256';

const CLOUD_RUN_LIST_LIMIT_DEFAULT = 20;
const CLOUD_RUN_LIST_LIMIT_MAX = 100;
const CLOUD_RUN_LIST_PAGES_MAX = 5;

export const CLOUD_RUN_RETRY_UNSUPPORTED =
  'Cloud runs cannot be retried here yet. Start the workflow again with pipeline.run.';
export const CLOUD_RUN_MATRIX_RETRY_UNSUPPORTED =
  'The cloud runner does not retry matrix jobs yet.';
export const CLOUD_RUN_VARIANT_CANCEL_UNSUPPORTED =
  'The cloud runner does not cancel matrix variants yet.';
export const CLOUD_RUN_CHAIN_UNSUPPORTED =
  'Cloud runs have no plan file to follow up with.';

export interface CloudRunAccess {
  readonly call: <Result extends ZodType>(
    method: string,
    params: Record<string, unknown>,
    result: Result,
  ) => Promise<z.output<Result>>;
  readonly payloadOf: (error: unknown) => CanopyErrorPayload | null;
  readonly owner?: string;
  readonly reaches: (view: WorkerPipelineExecutionView) => boolean;
  readonly notFoundMessage: (executionId: string) => string;
}

export interface CloudRunListFilters {
  readonly query?: string;
  readonly pipelineId?: string;
  readonly status?: WorkerPipelineExecutionStatus;
  readonly limit?: number;
}

export interface CloudRunResume {
  readonly statusReasonIds?: readonly string[];
  readonly pauseResponses?: readonly WorkerPipelinePauseResponse[];
}

function notFound(access: CloudRunAccess, executionId: string): AgentPortError {
  return new AgentPortError('not_found', access.notFoundMessage(executionId));
}

function refusal(
  access: CloudRunAccess,
  error: unknown,
  executionId: string,
): unknown {
  const payload = access.payloadOf(error);
  if (payload === null) return error;
  const { kind, message } = payload;
  switch (kind) {
    case 'not_found':
    case 'permission_denied':
      return notFound(access, executionId);
    case 'invalid_argument':
      return new AgentPortError('invalid_payload', message);
    case 'failed_precondition':
    case 'conflict':
      return new AgentPortError('invalid_target', message);
    case 'unavailable':
    case 'deadline_exceeded':
    case 'resource_exhausted':
      return new AgentPortError('surface_unavailable', message, true);
    default:
      return new AgentPortError('execution_failed', message);
  }
}

async function called<Result extends ZodType>(
  access: CloudRunAccess,
  executionId: string,
  method: string,
  params: Record<string, unknown>,
  result: Result,
): Promise<z.output<Result>> {
  try {
    return await access.call(method, params, result);
  } catch (error) {
    throw refusal(access, error, executionId);
  }
}

function cloudRunRow(execution: WorkerPipelineExecution): {
  [key: string]: AgentJson;
} {
  return {
    executionId: execution.executionId,
    pipelineId: execution.pipelineId,
    pipelineName: execution.name,
    status: execution.status,
    owner: execution.owner,
    startedAt: execution.startedAt,
    completedAt: execution.completedAt,
    pendingPauseCount: execution.pendingPauseCount,
    error: execution.error,
    location: 'cloud',
  };
}

function cloudRunDetails(
  execution: WorkerPipelineExecution,
  detail: WorkerPipelineExecutionDetail | undefined,
): AgentJson {
  return {
    ...cloudRunRow(execution),
    jobs: (detail?.jobs ?? []).map((job): AgentJson => ({
      jobId: job.jobId,
      name: job.name,
      kind: job.kind,
      status: job.status,
      conclusion: job.conclusion,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      variants: job.variants.map((variant): AgentJson => ({
        variantJobId: variant.jobId,
        name: variant.name,
        status: variant.status,
        conclusion: variant.conclusion,
        matrixJson: JSON.stringify(variant.matrix),
      })),
    })),
    pendingPausesJson: JSON.stringify(detail?.pendingPauses ?? []),
    statusReasonsJson: JSON.stringify(detail?.statusReasons ?? []),
  };
}

function matchesQuery(
  execution: WorkerPipelineExecution,
  query: string | undefined,
): boolean {
  const needle = query?.trim().toLowerCase() ?? '';
  return (
    needle.length === 0 ||
    [execution.name, execution.pipelineId, execution.executionId].some(
      (value) => value.toLowerCase().includes(needle),
    )
  );
}

export async function listCloudRuns(
  access: CloudRunAccess,
  filters: CloudRunListFilters,
): Promise<{ [key: string]: AgentJson }> {
  const limit = Math.min(
    filters.limit ?? CLOUD_RUN_LIST_LIMIT_DEFAULT,
    CLOUD_RUN_LIST_LIMIT_MAX,
  );
  const rows: AgentJson[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (
    let page = 0;
    page < CLOUD_RUN_LIST_PAGES_MAX && rows.length < limit;
    page++
  ) {
    const answer = await called(
      access,
      '',
      'worker.pipeline.execution.list',
      {
        ...(access.owner === undefined ? {} : { owner: access.owner }),
        ...(filters.pipelineId === undefined
          ? {}
          : { pipelineId: filters.pipelineId }),
        ...(filters.status === undefined ? {} : { statuses: [filters.status] }),
        detail: true,
        limit: CLOUD_RUN_LIST_LIMIT_MAX,
        ...(cursor === undefined ? {} : { cursor }),
      },
      WorkerPipelineExecutionListResultSchema,
    );
    const matching = answer.executions.filter(
      (item) =>
        access.reaches(item) && matchesQuery(item.execution, filters.query),
    );
    const room = limit - rows.length;
    for (const item of matching.slice(0, room))
      rows.push(cloudRunRow(item.execution));
    cursor = answer.nextCursor ?? undefined;
    complete = cursor === undefined && matching.length <= room;
    if (cursor === undefined) break;
  }
  return {
    filters: {
      query: filters.query ?? '',
      pipelineId: filters.pipelineId ?? null,
      status: filters.status ?? null,
      limit,
    },
    returned: rows.length,
    complete,
    executions: rows,
  };
}

export async function readCloudRun(
  access: CloudRunAccess,
  executionId: string,
): Promise<WorkerPipelineExecutionView> {
  const view = await called(
    access,
    executionId,
    'worker.pipeline.execution.get',
    { executionId, detail: true },
    WorkerPipelineExecutionGetResultSchema,
  );
  if (!access.reaches(view)) throw notFound(access, executionId);
  return view;
}

export type CloudRunTerminalStatus = 'success' | 'failure' | 'cancelled';

function terminalStatusOf(
  status: WorkerPipelineExecutionStatus,
): CloudRunTerminalStatus | null {
  return status === 'success' || status === 'failure' || status === 'cancelled'
    ? status
    : null;
}

export function cloudRunPauseKey(
  view: WorkerPipelineExecutionView,
): string | null {
  const pausedAt = view.detail?.pausedAt ?? null;
  if (view.execution.status !== 'paused' || pausedAt === null) return null;
  return sha256Hex(JSON.stringify([view.execution.executionId, pausedAt]));
}

export type CloudRunWatchLook =
  | {
      readonly kind: 'paused';
      readonly view: WorkerPipelineExecutionView;
      readonly pauseKey: string;
    }
  | {
      readonly kind: 'ended';
      readonly view: WorkerPipelineExecutionView;
      readonly status: CloudRunTerminalStatus;
    }
  | { readonly kind: 'unwatched' }
  | { readonly kind: 'live' };

export interface CloudRunWatchFilter {
  readonly terminalStatuses: readonly CloudRunTerminalStatus[];
  readonly reported: (executionId: string, pauseKey: string) => boolean;
  readonly armedAt?: string;
}

export function lookAtWatchedCloudRun(
  view: WorkerPipelineExecutionView,
  filter: CloudRunWatchFilter,
): CloudRunWatchLook {
  if (view.execution.status === 'paused' && view.detail?.pausedAt == null)
    return { kind: 'live' };
  const pauseKey = cloudRunPauseKey(view);
  if (pauseKey !== null) {
    const pausedAt = view.detail?.pausedAt ?? null;
    const before =
      filter.armedAt !== undefined &&
      pausedAt !== null &&
      Date.parse(pausedAt) < Date.parse(filter.armedAt);
    return before || filter.reported(view.execution.executionId, pauseKey)
      ? { kind: 'live' }
      : { kind: 'paused', view, pauseKey };
  }
  const status = terminalStatusOf(view.execution.status);
  if (status === null) return { kind: 'live' };
  return filter.terminalStatuses.length === 0 ||
    filter.terminalStatuses.includes(status)
    ? { kind: 'ended', view, status }
    : { kind: 'unwatched' };
}

export function lookAtWatchedCloudRuns(
  views: readonly WorkerPipelineExecutionView[],
  filter: CloudRunWatchFilter,
): CloudRunWatchLook {
  const looks = views.map((view) => lookAtWatchedCloudRun(view, filter));
  return (
    looks.find((look) => look.kind === 'paused') ??
    looks.find((look) => look.kind === 'ended') ?? { kind: 'live' }
  );
}

const CLOUD_RUN_WATCH_PAGES_MAX = 2;

export async function listCloudRunsStartedSince(
  access: CloudRunAccess,
  filters: { readonly since: string; readonly pipelineId?: string },
): Promise<{
  readonly runs: WorkerPipelineExecutionView[];
  readonly complete: boolean;
}> {
  const since = Date.parse(filters.since);
  const runs: WorkerPipelineExecutionView[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < CLOUD_RUN_WATCH_PAGES_MAX; page++) {
    const answer = await called(
      access,
      '',
      'worker.pipeline.execution.list',
      {
        ...(access.owner === undefined ? {} : { owner: access.owner }),
        ...(filters.pipelineId === undefined
          ? {}
          : { pipelineId: filters.pipelineId }),
        detail: true,
        limit: CLOUD_RUN_LIST_LIMIT_MAX,
        ...(cursor === undefined ? {} : { cursor }),
      },
      WorkerPipelineExecutionListResultSchema,
    );
    for (const view of answer.executions) {
      if (Date.parse(view.execution.startedAt) < since)
        return { runs: runs.reverse(), complete: true };
      if (access.reaches(view)) runs.push(view);
    }
    cursor = answer.nextCursor ?? undefined;
    if (cursor === undefined) return { runs: runs.reverse(), complete: true };
  }
  return { runs: runs.reverse(), complete: false };
}

export const CLOUD_RUN_WATCH_TRACKED_MAX = 50;

export async function lookAtLaterCloudRuns(
  access: CloudRunAccess,
  filters: {
    readonly since: string;
    readonly pipelineId?: string;
    readonly tracked: readonly string[];
  },
  filter: CloudRunWatchFilter,
): Promise<{
  readonly look: CloudRunWatchLook;
  readonly tracked: string[];
  readonly inView: string[];
  readonly complete: boolean;
}> {
  const later = await listCloudRunsStartedSince(access, {
    since: filters.since,
    ...(filters.pipelineId === undefined
      ? {}
      : { pipelineId: filters.pipelineId }),
  });
  const listed = new Set(later.runs.map((view) => view.execution.executionId));
  const unlisted = filters.tracked.filter((id) => !listed.has(id));
  const reads = await Promise.allSettled(
    unlisted.map((executionId) => readCloudRun(access, executionId)),
  );
  const views = [...later.runs];
  const unread: string[] = [];
  reads.forEach((read, index) => {
    const executionId = unlisted[index];
    if (read.status === 'fulfilled') views.push(read.value);
    else if (
      executionId !== undefined &&
      (!(read.reason instanceof AgentPortError) ||
        read.reason.code !== 'not_found')
    )
      unread.push(executionId);
  });
  views.sort(
    (left, right) =>
      Date.parse(left.execution.startedAt) -
      Date.parse(right.execution.startedAt),
  );
  return {
    look: lookAtWatchedCloudRuns(views, filter),
    tracked: [
      ...unread,
      ...views
        .filter(
          (view) =>
            terminalStatusOf(view.execution.status) === null ||
            lookAtWatchedCloudRun(view, filter).kind === 'ended',
        )
        .map((view) => view.execution.executionId),
    ].slice(-CLOUD_RUN_WATCH_TRACKED_MAX),
    inView: [...listed, ...unlisted],
    complete: later.complete && unread.length === 0,
  };
}

export async function getCloudRun(
  access: CloudRunAccess,
  executionId: string,
): Promise<AgentJson> {
  const view = await readCloudRun(access, executionId);
  return { execution: cloudRunDetails(view.execution, view.detail) };
}

export async function cancelCloudRun(
  access: CloudRunAccess,
  executionId: string,
  key: string,
): Promise<AgentJson> {
  await readCloudRun(access, executionId);
  const answer = await called(
    access,
    executionId,
    'worker.pipeline.execution.cancel',
    { executionId, _meta: { idempotencyKey: key } },
    WorkerPipelineExecutionResultSchema,
  );
  return { execution: cloudRunRow(answer.execution) };
}

export async function resumeCloudRun(
  access: CloudRunAccess,
  executionId: string,
  resume: CloudRunResume,
  key: string,
  initiationSource: 'automation' | 'portal' = 'automation',
): Promise<AgentJson> {
  await readCloudRun(access, executionId);
  const answer = await called(
    access,
    executionId,
    'worker.pipeline.execution.resume',
    {
      requestId: key,
      executionId,
      ...(resume.statusReasonIds === undefined
        ? {}
        : { statusReasonIds: resume.statusReasonIds }),
      ...(resume.pauseResponses === undefined
        ? {}
        : { pauseResponses: resume.pauseResponses }),
      initiationSource,
      persistInitiationSource: true,
      _meta: { idempotencyKey: key },
    },
    WorkerPipelineControlResultSchema,
  );
  return { outcome: answer.outcome, execution: cloudRunRow(answer.execution) };
}
