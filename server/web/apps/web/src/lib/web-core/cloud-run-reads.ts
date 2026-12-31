import 'server-only';
import { z } from 'zod';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
  CORE_PIPELINE_STEP_LOG_READ_LIMIT_DEFAULT,
  CORE_PIPELINE_STEP_LOG_READ_TEXT_MAX,
  CORE_PIPELINE_ARTIFACT_READ_LENGTH_MAX,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_LIST_LIMIT_DEFAULT,
  WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  isTerminalOperationStatus,
  type CanopyStreamCursor,
  type CorePipelineArtifactReadParams,
  type CorePipelineArtifactReadResult,
  type CorePipelineStepLogEntry,
  type CorePipelineStepLogReadParams,
  type CorePipelineStepLogReadResult,
  type OperationCancellation,
  type OperationOwner,
  type OperationRecord,
  type OperationStatus,
  type WorkerPipelineArtifact,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionEventsItem,
  type WorkerPipelineExecutionListParams,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionStatus,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  WEB_CORE_KEYED_META,
  WebCoreError,
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  unservedScope,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';
import {
  decideRunControl,
  type CloudRunAccount,
} from './cloud-run-owner-policy';
import {
  CLOUD_RUN_EXECUTION_STATUS,
  cloudRunDetail,
  cloudRunExecution,
  reportedView,
} from './cloud-run-projection';
import { cloudRunChildStartOf } from './cloud-run-child-start';
import type { CloudRunWatcher } from './cloud-run-watch';
import type { CloudRunRunners } from './cloud-runner-registry';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WebCoreRunRecordError,
  type WebCoreExecutionArtifactRecord,
  type WebCoreExecutionEventRecord,
  type WebCoreOperationUpdate,
  type WebCoreOperationView,
  type WebCoreRunListPosition,
} from './run-records';

export interface CloudRunReadStore {
  getRun(operationId: string): Promise<WebCoreOperationView | null>;
  listRuns(query: {
    readonly owners: readonly OperationOwner[];
    readonly statuses?: readonly OperationStatus[];
    readonly definitionId?: string;
    readonly after?: WebCoreRunListPosition;
    readonly limit: number;
  }): Promise<WebCoreOperationView[]>;
  latestReport(
    operationId: string,
  ): Promise<WebCoreExecutionEventRecord | null>;
  latestDetail(
    operationId: string,
  ): Promise<WebCoreExecutionEventRecord | null>;
  lastEvent(operationId: string): Promise<WebCoreExecutionEventRecord | null>;
  events(
    operationId: string,
    afterSequence: bigint,
    limit: number,
  ): Promise<WebCoreExecutionEventRecord[]>;
  stepLog(query: {
    readonly operationId: string;
    readonly jobId: string;
    readonly stepId: string;
    readonly fromIndex: number;
    readonly limit: number;
  }): Promise<WebCoreExecutionEventRecord[]>;
  jobChildren(query: {
    readonly parentOperationId: string;
    readonly jobId: string;
    readonly stepId: string;
  }): Promise<
    { readonly view: WebCoreOperationView; readonly holdsStep: boolean }[]
  >;
  stepLogJobIds(query: {
    readonly operationId: string;
    readonly stepId: string;
    readonly limit: number;
  }): Promise<string[]>;
  reports(operationId: string): Promise<WorkerPipelineArtifact[]>;
  artifact(
    operationId: string,
    artifactId: string,
  ): Promise<WebCoreExecutionArtifactRecord | null>;
  findArtifact(query: {
    readonly operationId: string;
    readonly kind: string;
    readonly jobId: string | null;
    readonly stepId: string | null;
  }): Promise<WebCoreExecutionArtifactRecord | null>;
  readObject(objectKey: string): Promise<Uint8Array>;
  update(input: WebCoreOperationUpdate): Promise<WebCoreOperationView>;
  cancelUndispatched(input: {
    readonly operationId: string;
    readonly cancellation: OperationCancellation;
    readonly expectedRevision?: number;
    readonly now: Date;
  }): Promise<{
    readonly outcome: 'cancelled' | 'dispatched' | 'ended' | 'changed';
    readonly operation: WebCoreOperationView;
  } | null>;
}

export interface CloudRunReadDeps {
  readonly store: CloudRunReadStore;
  readonly runners: CloudRunRunners;
  readonly enabled: (session: WebCoreSession) => Promise<boolean>;
  readonly release: (operationId: string) => Promise<unknown>;
  readonly watch: (operationId: string) => CloudRunWatcher;
  readonly member: (userId: number, organizationId: string) => Promise<boolean>;
  readonly wake: (operationId: string) => void;
  readonly wakeSupervisor?: (operationId: string) => Promise<void>;
  readonly now: () => Date;
  readonly runnerTimeoutMs: number;
}

const unavailable = (): WebCoreError =>
  refuse('capability_unavailable', "Cloud runs aren't available.");

function executionNotFound(): WebCoreError {
  return refuse('not_found', 'This run was not found.', {
    code: 'worker.pipeline.executionNotFound',
  });
}

function accountOf(session: WebCoreSession): CloudRunAccount {
  return {
    principalId: session.principalId,
    userExternalId: session.user.externalId,
    organizationExternalIds: session.user.organizationExternalIds,
    organizationTeamExternalIds: session.user.organizationTeamExternalIds,
    personalOrganizationExternalId: session.user.personalOrganizationExternalId,
  };
}

export function cloudRunEventsEpoch(operationId: string): string {
  return `web-core-run:${operationId}`;
}

export const CLOUD_RUN_EVENTS_SLOTS = 1024;
const MAX_IN_FLIGHT = 256;
const MEMBERSHIP_RECHECK_MS = 1_000;
const EVENTS_PAGE = 200;
const CHUNKS_KEPT = 16;

function snapshotRequired(message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.pipeline.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'worker.pipeline.execution.get' },
  });
}

async function fromRunner<T>(
  timeoutMs: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await Promise.race([
      call(controller.signal),
      new Promise<null>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(null), {
          once: true,
        }),
      ),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const LogLineSchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  text: z.string().max(WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH),
  truncated: z.boolean(),
  attempt: z.number().int().min(0).optional(),
  iteration: z.number().int().min(1).optional(),
});
type LogLine = z.output<typeof LogLineSchema>;

const JOB_CHILD_INDEX_STRIDE = 2 ** 31;

function jobChildIndexBase(
  run: WebCoreOperationView,
  child: WebCoreOperationView,
): number {
  const seconds = Math.floor(
    (Date.parse(child.record.createdAt) - Date.parse(run.record.createdAt)) /
      1000,
  );
  return Math.max(0, seconds) * JOB_CHILD_INDEX_STRIDE;
}

interface StepLogSource {
  readonly run: WebCoreOperationView;
  readonly jobId: string;
  readonly offset: number;
  readonly settled: boolean;
}

const JobChildStartSchema = z.object({
  child: z.object({ kind: z.literal('job') }),
  isolatedJob: z.object({ logicalJobId: z.string() }),
});

const LogReferenceSchema = z.object({
  log: z.object({
    artifactId: z.string().min(1),
    line: z.number().int().min(0),
  }),
});

const RecordedItemSchema = z.object({ item: z.unknown() });
const RejectedSchema = z.object({ kind: z.string() });

export interface CloudRunReads {
  get(
    session: WebCoreSession,
    params: { readonly executionId: string; readonly detail?: true },
  ): Promise<WorkerPipelineExecutionView>;
  list(
    session: WebCoreSession,
    params: WorkerPipelineExecutionListParams,
  ): Promise<WorkerPipelineExecutionListResult>;
  stepLog(
    session: WebCoreSession,
    params: CorePipelineStepLogReadParams,
  ): Promise<CorePipelineStepLogReadResult>;
  artifact(
    session: WebCoreSession,
    params: CorePipelineArtifactReadParams,
  ): Promise<CorePipelineArtifactReadResult>;
  run(
    session: WebCoreSession,
    operationId: string,
  ): Promise<WebCoreOperationView | null>;
  operation(
    session: WebCoreSession,
    operationId: string,
  ): Promise<OperationRecord | null>;
  cancel(
    session: WebCoreSession,
    request: {
      readonly operationId: string;
      readonly idempotencyKey: string;
      readonly reason?: string;
      readonly expectedRevision?: number;
    },
  ): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null>;
  adminCancel(request: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly requestedBy: string;
    readonly reason: string;
  }): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null>;
  cancelDelegated(request: {
    readonly operationId: string;
    readonly parentExecutionId: string;
    readonly hostExecutionId?: string;
    readonly why?: 'parent-ended' | 'step-ended';
  }): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null>;
  view(
    run: WebCoreOperationView,
    detail: boolean,
  ): Promise<WorkerPipelineExecutionView>;
  openEvents(
    session: WebCoreSession,
    params: {
      readonly executionId: string;
      readonly cursor?: CanopyStreamCursor | null;
    },
  ): Promise<WebCoreStreamStart>;
  events(context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
    readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  }): AsyncGenerator<WebCoreStreamFrame>;
}

const OPERATION_STATUS_OF: Readonly<
  Record<WorkerPipelineExecutionStatus, OperationStatus>
> = {
  pending: 'queued',
  running: 'running',
  paused: 'paused',
  success: 'completed',
  failure: 'failed',
  cancelled: 'cancelled',
};
const LIVE_OPERATION_STATUSES: readonly OperationStatus[] = [
  'queued',
  'running',
  'paused',
];

const ListCursorSchema = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  operationId: z.uuid(),
});

function encodeListCursor(run: WebCoreOperationView): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: run.record.createdAt,
      operationId: run.record.operationId,
    }),
    'utf8',
  ).toString('base64url');
}

function decodeListCursor(cursor: string): WebCoreRunListPosition | null {
  try {
    const parsed = ListCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return parsed.success
      ? {
          createdAt: new Date(parsed.data.createdAt),
          operationId: parsed.data.operationId,
        }
      : null;
  } catch {
    return null;
  }
}

function chunkCache(
  store: CloudRunReadStore,
): (operationId: string, artifactId: string) => Promise<LogLine[] | null> {
  const chunks = new Map<string, LogLine[] | null>();
  return async (operationId, artifactId) => {
    const kept = chunks.get(artifactId);
    if (kept !== undefined) return kept;
    const artifact = await store.artifact(operationId, artifactId);
    let lines: LogLine[] | null = null;
    if (artifact !== null && artifact.kind === 'step_log') {
      const text = Buffer.from(await store.readObject(artifact.objectKey))
        .toString('utf8')
        .split('\n')
        .filter((line) => line.length > 0);
      lines = text.map((line) => {
        const parsed = LogLineSchema.safeParse(JSON.parse(line));
        return parsed.success
          ? parsed.data
          : { stream: 'stdout', text: '', truncated: true };
      });
    }
    if (chunks.size >= CHUNKS_KEPT) {
      const oldest = chunks.keys().next();
      if (oldest.done !== true) chunks.delete(oldest.value);
    }
    chunks.set(artifactId, lines);
    return lines;
  };
}

async function lineOf(
  event: WebCoreExecutionEventRecord,
  operationId: string,
  chunk: ReturnType<typeof chunkCache>,
): Promise<LogLine | null> {
  const reference = LogReferenceSchema.safeParse(event.payload);
  if (!reference.success) return null;
  const lines = await chunk(operationId, reference.data.log.artifactId);
  return lines?.[reference.data.log.line] ?? null;
}

export function createCloudRunReads(deps: CloudRunReadDeps): CloudRunReads {
  const { store } = deps;

  async function readable(
    session: WebCoreSession,
    operationId: string,
  ): Promise<WebCoreOperationView | null> {
    const run = await store.getRun(operationId);
    if (run === null || run.record.kind !== WEB_CORE_PIPELINE_RUN_KIND)
      return null;
    return decideRunControl(run.record.owner, accountOf(session)).allow
      ? run
      : null;
  }

  async function stepLogSource(
    session: WebCoreSession,
    run: WebCoreOperationView,
    jobId: string,
    stepId: string,
  ): Promise<StepLogSource> {
    const operationId = run.record.operationId;
    const own = await store.stepLog({
      operationId,
      jobId,
      stepId,
      fromIndex: 0,
      limit: 1,
    });
    if (own.length > 0) return { run, jobId, offset: 0, settled: true };
    const children = await store.jobChildren({
      parentOperationId: operationId,
      jobId,
      stepId,
    });
    const settled = children.every(({ view }) =>
      isTerminalOperationStatus(view.record.status),
    );
    for (const { view, holdsStep } of [...children].reverse())
      if (
        holdsStep &&
        decideRunControl(view.record.owner, accountOf(session)).allow
      )
        return {
          run: view,
          jobId,
          offset: jobChildIndexBase(run, view),
          settled,
        };
    const variant = JobChildStartSchema.safeParse(run.startParams);
    if (variant.success && variant.data.isolatedJob.logicalJobId === jobId) {
      const jobIds = await store.stepLogJobIds({
        operationId,
        stepId,
        limit: 2,
      });
      const [only] = jobIds;
      if (jobIds.length === 1 && only !== undefined)
        return { run, jobId: only, offset: 0, settled: true };
    }
    return { run, jobId, offset: 0, settled };
  }

  async function run(
    session: WebCoreSession,
    operationId: string,
  ): Promise<WebCoreOperationView> {
    if (!(await deps.enabled(session))) throw unavailable();
    const found = await readable(session, operationId);
    if (found === null) throw executionNotFound();
    return found;
  }

  async function recorded(
    found: WebCoreOperationView,
    detail: boolean,
  ): Promise<WorkerPipelineExecutionView> {
    const id = found.record.operationId;
    const report = reportedView(await store.latestReport(id));
    const execution = cloudRunExecution(found, report?.execution ?? null);
    if (!detail) return { execution };
    const reportedDetail =
      report?.detail ?? reportedView(await store.latestDetail(id))?.detail;
    return {
      execution,
      detail: cloudRunDetail(
        found,
        execution,
        reportedDetail ?? null,
        await store.reports(id),
      ),
    };
  }

  async function view(
    found: WebCoreOperationView,
    detail: boolean,
  ): Promise<WorkerPipelineExecutionView> {
    const id = found.record.operationId;
    const runner = isTerminalOperationStatus(found.record.status)
      ? null
      : deps.runners.runnerOf(id);
    const live =
      runner === null
        ? null
        : await fromRunner(deps.runnerTimeoutMs, (signal) =>
            runner.get(id, signal, detail ? { detail: true } : {}),
          );
    if (live === null) return recorded(found, detail);
    const execution = cloudRunExecution(found, live.execution, { live: true });
    if (!detail) return { execution };
    return {
      execution,
      detail: cloudRunDetail(
        found,
        execution,
        live.detail ?? null,
        await store.reports(id),
      ),
    };
  }

  function visibleOwners(
    session: WebCoreSession,
    filter: string | undefined,
  ): OperationOwner[] {
    const organizations = session.user.organizationExternalIds.map((id) =>
      id.toLowerCase(),
    );
    const all: OperationOwner[] = [
      { kind: 'principal', id: session.principalId },
      ...organizations.map((id): OperationOwner => ({
        kind: 'organization',
        id,
      })),
    ];
    if (filter === undefined) return all;
    if (filter === 'personal') return all.slice(0, 1);
    const organization = filter.slice('org:'.length);
    return organizations.includes(organization)
      ? [{ kind: 'organization', id: organization }]
      : [];
  }

  async function change(
    operationId: string,
    next: (
      current: WebCoreOperationView,
    ) => Omit<
      WebCoreOperationUpdate,
      'operationId' | 'expectedRevision'
    > | null,
  ): Promise<WebCoreOperationView | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await store.getRun(operationId);
      if (current === null) return null;
      const update = next(current);
      if (update === null) return current;
      try {
        const updated = await store.update({
          ...update,
          operationId,
          expectedRevision: current.record.revision,
          now: deps.now(),
        });
        deps.wake(operationId);
        return updated;
      } catch (error) {
        if (error instanceof WebCoreRunRecordError && error.code === 'conflict')
          continue;
        throw error;
      }
    }
    throw refuse('unavailable', 'The run is changing. Try again.', {
      retry: { kind: 'same_idempotency_key', delayMs: 250 },
    });
  }

  async function end(
    operationId: string,
    reported: WorkerPipelineExecution,
    cancellation: OperationCancellation | null,
  ): Promise<WebCoreOperationView | null> {
    const status =
      reported.status === 'success'
        ? 'completed'
        : reported.status === 'failure'
          ? 'failed'
          : 'cancelled';
    const ended = await change(operationId, (current) =>
      isTerminalOperationStatus(current.record.status)
        ? null
        : {
            status,
            statusReason: null,
            ...(status === 'failed'
              ? {
                  error: {
                    kind: 'failed_precondition',
                    message: reported.error ?? 'The workflow run failed.',
                    retry: { kind: 'never' },
                  },
                }
              : {}),
            ...(cancellation === null ? {} : { cancellation }),
          },
    );
    await deps.release(operationId);
    return ended;
  }

  function revisionConflict(currentRevision: number): WebCoreError {
    return refuse('conflict', 'The operation changed. Reread and retry.', {
      code: 'core.operation.revisionConflict',
      details: { reason: 'REVISION_CONFLICT', currentRevision },
      retry: { kind: 'after_refresh', resource: 'core.operation.get' },
    });
  }

  async function recordCancellation(
    operationId: string,
    cancellation: OperationCancellation,
    expectedRevision: number | undefined,
  ): Promise<WebCoreOperationView | null> {
    if (expectedRevision === undefined)
      return change(operationId, (current) =>
        isTerminalOperationStatus(current.record.status) ||
        current.record.cancellation !== null
          ? null
          : { status: current.record.status, cancellation },
      );
    const current = await store.getRun(operationId);
    if (current === null) return null;
    if (current.record.revision !== expectedRevision)
      throw revisionConflict(current.record.revision);
    if (current.record.cancellation !== null) return current;
    try {
      const recorded = await store.update({
        operationId,
        expectedRevision,
        status: current.record.status,
        cancellation,
        now: deps.now(),
      });
      deps.wake(operationId);
      return recorded;
    } catch (error) {
      if (error instanceof WebCoreRunRecordError && error.code === 'conflict') {
        const now = await store.getRun(operationId);
        throw revisionConflict(now?.record.revision ?? expectedRevision);
      }
      throw error;
    }
  }

  async function cancel(
    session: WebCoreSession,
    request: {
      readonly operationId: string;
      readonly idempotencyKey: string;
      readonly reason?: string;
      readonly expectedRevision?: number;
    },
  ): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null> {
    if (!(await deps.enabled(session))) return null;
    const found = await readable(session, request.operationId);
    if (found === null) return null;
    return cancelRun(found, {
      ...request,
      requestedBy: session.principalId,
      defaultReason: 'Cancelled by the user.',
    });
  }

  async function adminCancel(request: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly requestedBy: string;
    readonly reason: string;
  }): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null> {
    const found = await store.getRun(request.operationId);
    if (found === null || found.record.kind !== WEB_CORE_PIPELINE_RUN_KIND)
      return null;
    return cancelRun(found, { ...request, defaultReason: request.reason });
  }

  async function cancelDelegated(request: {
    readonly operationId: string;
    readonly parentExecutionId: string;
    readonly hostExecutionId?: string;
    readonly why?: 'parent-ended' | 'step-ended';
  }): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null> {
    const found = await store.getRun(request.operationId);
    const start = found === null ? null : cloudRunChildStartOf(found);
    if (
      found === null ||
      found.record.kind !== WEB_CORE_PIPELINE_RUN_KIND ||
      start?.child.placement !== 'own_sandbox' ||
      found.record.parentOperationId?.toLowerCase() !==
        request.parentExecutionId.toLowerCase() ||
      (request.hostExecutionId !== undefined &&
        start.child.hostExecutionId?.toLowerCase() !==
          request.hostExecutionId.toLowerCase())
    )
      return null;
    const why = request.why ?? 'parent-ended';
    return cancelRun(found, {
      idempotencyKey: `${why}:${request.operationId}`,
      requestedBy: request.parentExecutionId,
      defaultReason:
        why === 'parent-ended'
          ? 'The run that started it ended.'
          : 'The step that started it ended.',
    });
  }

  async function cancelRun(
    found: WebCoreOperationView,
    request: {
      readonly idempotencyKey: string;
      readonly reason?: string;
      readonly expectedRevision?: number;
      readonly requestedBy: string;
      readonly defaultReason: string;
    },
  ): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null> {
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== found.record.revision
    )
      throw revisionConflict(found.record.revision);
    const id = found.record.operationId;
    if (cloudRunChildStartOf(found)?.child.placement === 'parent_host')
      throw refuse(
        'failed_precondition',
        'This run was started by another run. Cancel the run that started it.',
        { retry: { kind: 'never' } },
      );
    if (isTerminalOperationStatus(found.record.status)) {
      await deps.release(id);
      return { run: found, outcome: 'already-terminal' };
    }
    const cancellation: OperationCancellation = found.record.cancellation ?? {
      requestedAt: deps.now().toISOString(),
      requestedBy: request.requestedBy,
      reason: request.reason ?? request.defaultReason,
    };
    const runner = deps.runners.runnerOf(id);
    if (runner === null) {
      const undispatched = await store.cancelUndispatched({
        operationId: id,
        cancellation,
        ...(request.expectedRevision === undefined
          ? {}
          : { expectedRevision: request.expectedRevision }),
        now: deps.now(),
      });
      if (undispatched === null) return null;
      if (undispatched.outcome === 'changed')
        throw revisionConflict(undispatched.operation.record.revision);
      if (undispatched.outcome !== 'dispatched') {
        if (undispatched.outcome === 'cancelled') deps.wake(id);
        await deps.release(id);
        return {
          run: undispatched.operation,
          outcome:
            undispatched.outcome === 'cancelled'
              ? 'cancelled'
              : 'already-terminal',
        };
      }
    }
    const requested = await recordCancellation(
      id,
      cancellation,
      request.expectedRevision,
    );
    if (requested === null) return null;
    await deps.wakeSupervisor?.(id).catch(() => undefined);
    if (runner !== null) {
      const answered = await fromRunner(deps.runnerTimeoutMs, () =>
        runner.cancel(id, `cancel:${request.idempotencyKey}`),
      );
      const reported = answered?.execution;
      if (
        reported?.status === 'cancelled' ||
        reported?.status === 'success' ||
        reported?.status === 'failure'
      ) {
        const ended = await end(id, reported, cancellation);
        return ended === null
          ? null
          : {
              run: ended,
              outcome:
                ended.record.status === 'cancelled'
                  ? 'cancelled'
                  : 'already-terminal',
            };
      }
    }
    return {
      run: requested,
      outcome: isTerminalOperationStatus(requested.record.status)
        ? requested.record.status === 'cancelled'
          ? 'cancelled'
          : 'already-terminal'
        : 'requested',
    };
  }

  async function itemOf(
    found: WebCoreOperationView,
    event: WebCoreExecutionEventRecord,
    chunk: ReturnType<typeof chunkCache>,
  ): Promise<WorkerPipelineExecutionEventsItem | null> {
    switch (event.type) {
      case 'execution':
      case 'refresh':
      case 'refresh.summary': {
        const reported = reportedView(event);
        if (reported === null) return null;
        return {
          kind: 'execution',
          event:
            event.type !== 'execution'
              ? 'refresh'
              : (z
                  .object({ item: z.object({ event: z.string() }) })
                  .safeParse(event.payload).data?.item.event ?? 'updated'),
          execution: cloudRunExecution(found, reported.execution, {
            history: true,
          }),
        };
      }
      case 'output': {
        const recordedItem = RecordedItemSchema.safeParse(event.payload);
        const ids = z
          .object({ jobId: z.string().min(1), stepId: z.string().min(1) })
          .safeParse(recordedItem.data?.item);
        const line = await lineOf(event, found.record.operationId, chunk);
        if (!ids.success || line === null)
          return { kind: 'gap', droppedOutputItems: 1 };
        return {
          kind: 'output',
          jobId: ids.data.jobId,
          stepId: ids.data.stepId,
          ...(line.attempt === undefined ? {} : { attempt: line.attempt }),
          ...(line.iteration === undefined
            ? {}
            : { iteration: line.iteration }),
          stream: line.stream,
          text: line.text,
          truncated: line.truncated,
        };
      }
      case 'gap':
      case 'notification': {
        const recordedItem = RecordedItemSchema.safeParse(event.payload);
        if (!recordedItem.success) return null;
        const item = z
          .discriminatedUnion('kind', [
            z.object({
              kind: z.literal('gap'),
              droppedOutputItems: z.number().int().min(1),
            }),
            z.object({
              kind: z.literal('notification'),
              stepId: z.string().min(1).max(512),
              title: z.string(),
              body: z.string(),
            }),
          ])
          .safeParse(recordedItem.data.item);
        return item.success ? item.data : null;
      }
      case 'redaction.rejected': {
        const rejected = RejectedSchema.safeParse(event.payload);
        return rejected.data?.kind === 'output'
          ? { kind: 'gap', droppedOutputItems: 1 }
          : null;
      }
      default:
        return null;
    }
  }

  return {
    async get(session, params) {
      return view(
        await run(session, params.executionId),
        params.detail === true,
      );
    },

    async list(session, params) {
      if (!(await deps.enabled(session))) throw unavailable();
      const unserved = unservedScope(session, params.scope, [
        'workspaceId',
        'worktreeId',
        'targetId',
      ]);
      if (unserved !== null) throw unserved;
      if (
        params.scope?.targetId !== undefined &&
        params.scope.targetId !== CLOUD_PIPELINE_RUN_TARGET_ID
      )
        throw refuse(
          'capability_unavailable',
          'This core lists only its cloud runs.',
          { code: 'worker.pipeline.targetUnavailable' },
        );
      const after =
        params.cursor === undefined
          ? undefined
          : decodeListCursor(params.cursor);
      if (after === null)
        throw refuse('invalid_argument', 'The list cursor is not valid.', {
          code: 'worker.pipeline.invalidCursor',
        });
      const inPlace = (execution: {
        readonly runScope: string;
        readonly workspaceId: string | null;
        readonly worktreeId: string | null;
      }): boolean =>
        (params.runScopes === undefined ||
          params.runScopes.some((scope) => scope === execution.runScope)) &&
        (params.scope?.workspaceId === undefined ||
          params.scope.workspaceId.toLowerCase() === execution.workspaceId) &&
        (params.scope?.worktreeId === undefined ||
          params.scope.worktreeId.toLowerCase() === execution.worktreeId);
      const owners = visibleOwners(session, params.owner);
      const limit = params.limit ?? WORKER_PIPELINE_LIST_LIMIT_DEFAULT;
      const wanted =
        params.statuses === undefined ? null : new Set(params.statuses);
      const statuses =
        params.statuses === undefined
          ? undefined
          : [
              ...new Set([
                ...LIVE_OPERATION_STATUSES,
                ...params.statuses.map((status) => OPERATION_STATUS_OF[status]),
              ]),
            ];
      const page = await store.listRuns({
        owners,
        ...(statuses === undefined ? {} : { statuses }),
        ...(params.pipelineId === undefined
          ? {}
          : { definitionId: params.pipelineId }),
        ...(after === undefined ? {} : { after }),
        limit: limit + 1,
      });
      const shown = page.slice(0, limit);
      const views = await Promise.all(
        shown.map((found) => recorded(found, params.detail === true)),
      );
      const last = shown.at(-1);
      return {
        executions: views.filter(
          (entry) =>
            (wanted === null || wanted.has(entry.execution.status)) &&
            inPlace(entry.execution),
        ),
        nextCursor:
          page.length > limit && last !== undefined
            ? encodeListCursor(last)
            : null,
      };
    },

    async stepLog(session, params) {
      if (!(await deps.enabled(session))) throw unavailable();
      const run = await readable(session, params.executionId);
      if (run === null)
        throw refuse('not_found', 'This run was not found.', {
          code: 'core.pipeline.executionNotFound',
        });
      const fromIndex = params.fromIndex ?? 0;
      const limit = params.limit ?? CORE_PIPELINE_STEP_LOG_READ_LIMIT_DEFAULT;
      const source = await stepLogSource(
        session,
        run,
        params.jobId,
        params.stepId,
      );
      const operationId = source.run.record.operationId;
      const events = (
        await store.stepLog({
          operationId,
          jobId: source.jobId,
          stepId: params.stepId,
          fromIndex: Math.max(0, fromIndex - source.offset),
          limit: limit + 1,
        })
      ).flatMap((event) =>
        event.stepLogIndex === null
          ? []
          : [{ event, index: source.offset + event.stepLogIndex }],
      );
      const chunk = chunkCache(store);
      const entries: CorePipelineStepLogEntry[] = [];
      let nextIndex = fromIndex;
      let textLength = 0;
      let stopped = false;
      for (const { event, index } of events.slice(0, limit)) {
        const line = await lineOf(event, operationId, chunk);
        if (line !== null) {
          if (
            entries.length > 0 &&
            textLength + line.text.length > CORE_PIPELINE_STEP_LOG_READ_TEXT_MAX
          ) {
            stopped = true;
            break;
          }
          textLength += line.text.length;
          entries.push({
            index,
            stream: line.stream,
            text: line.text,
            truncated: line.truncated,
            ...(line.attempt === undefined ? {} : { attempt: line.attempt }),
            ...(line.iteration === undefined
              ? {}
              : { iteration: line.iteration }),
          });
        }
        nextIndex = index + 1;
      }
      return {
        entries,
        nextIndex,
        complete:
          !stopped &&
          events.length <= limit &&
          isTerminalOperationStatus(run.record.status) &&
          isTerminalOperationStatus(source.run.record.status) &&
          source.settled,
      };
    },

    async artifact(session, params) {
      if (!(await deps.enabled(session))) throw unavailable();
      const found = await readable(session, params.executionId);
      if (found === null)
        throw refuse('not_found', 'This run was not found.', {
          code: 'core.pipeline.executionNotFound',
        });
      const artifact = await store.findArtifact({
        operationId: found.record.operationId,
        kind: params.artifact.kind,
        jobId: params.artifact.jobId,
        stepId: params.artifact.stepId,
      });
      if (artifact === null)
        throw refuse('not_found', 'This run saved no such report.', {
          code: 'core.pipeline.artifactNotFound',
        });
      const sizeBytes = Number(artifact.byteSize);
      const offset = params.offset ?? 0;
      if (offset > sizeBytes)
        throw refuse('invalid_argument', 'The offset is past the end.');
      const bytes = await store.readObject(artifact.objectKey);
      const length = params.length ?? CORE_PIPELINE_ARTIFACT_READ_LENGTH_MAX;
      const slice = bytes.subarray(offset, offset + length);
      return {
        artifact: params.artifact,
        contentType: artifact.contentType,
        sizeBytes,
        sha256: artifact.sha256,
        offset,
        data: Buffer.from(slice).toString('base64'),
        eof: offset + slice.byteLength >= sizeBytes,
      };
    },

    async operation(session, operationId) {
      if (!(await deps.enabled(session))) return null;
      return (await readable(session, operationId))?.record ?? null;
    },

    async run(session, operationId) {
      if (!(await deps.enabled(session))) throw unavailable();
      return readable(session, operationId);
    },

    cancel,
    adminCancel,
    cancelDelegated,

    view,

    async openEvents(session, params) {
      const found = await run(session, params.executionId);
      const id = found.record.operationId;
      const epoch = cloudRunEventsEpoch(id);
      const cursor = params.cursor ?? null;
      if (cursor !== null) {
        if (cursor.daemonEpoch !== epoch)
          throw snapshotRequired('The cursor is not a position of this run.');
        return {
          from: cursor,
          acceptedCursor: cursor,
          maxInFlight: MAX_IN_FLIGHT,
        };
      }
      const last = (await store.lastEvent(id))?.sequence ?? BigInt(0);
      const from = {
        daemonEpoch: epoch,
        sequence: Number(last) * CLOUD_RUN_EVENTS_SLOTS,
      };
      return {
        from,
        acceptedCursor: null,
        maxInFlight: MAX_IN_FLIGHT,
        first: {
          kind: 'item',
          cursor: { daemonEpoch: epoch, sequence: from.sequence + 1 },
          itemId: `snapshot:${String(from.sequence + 1)}`,
          occurredAt: deps.now().toISOString(),
          item: {
            kind: 'execution',
            event: 'snapshot',
            execution: (await view(found, false)).execution,
          },
        },
      };
    },

    events: async function* events(context) {
      const params = z
        .object({ executionId: z.string().min(1) })
        .safeParse(context.params);
      if (!params.success)
        throw refuse('internal', 'The subscription params are unreadable.');
      const { session, signal } = context;
      const operationId = params.data.executionId;
      const epoch = cloudRunEventsEpoch(operationId.toLowerCase());
      const chunk = chunkCache(store);
      let checkedAt = Number.NEGATIVE_INFINITY;
      const stillMember = async (owner: OperationOwner): Promise<boolean> => {
        if (owner.kind !== 'organization') return true;
        const now = deps.now().getTime();
        if (now - checkedAt < MEMBERSHIP_RECHECK_MS) return true;
        const member = await deps.member(session.user.id, owner.id);
        if (member) checkedAt = now;
        return member;
      };
      let owner: OperationOwner | null = null;
      const ready = async (): Promise<void> => {
        if (owner !== null && !(await stillMember(owner)))
          throw executionNotFound();
      };
      let last = context.first?.cursor.sequence ?? context.from.sequence;
      let logged = BigInt(
        Math.floor(context.from.sequence / CLOUD_RUN_EVENTS_SLOTS),
      );
      let sent: string | null = null;
      const at = (sequence: number): CanopyStreamCursor => ({
        daemonEpoch: epoch,
        sequence,
      });
      const own = (): CanopyStreamCursor | null => {
        const next = last + 1;
        return next % CLOUD_RUN_EVENTS_SLOTS === 0 ? null : at(next);
      };
      const watch = deps.watch(operationId);
      try {
        for (let opened = true; !signal.aborted; opened = false) {
          if (!(await deps.enabled(session))) {
            yield {
              kind: 'end',
              outcome: 'error',
              error: unavailable().payload,
            };
            return;
          }
          const found = await readable(session, operationId);
          if (found === null || !(await stillMember(found.record.owner))) {
            yield {
              kind: 'end',
              outcome: 'error',
              error: executionNotFound().payload,
            };
            return;
          }
          owner = found.record.owner;
          if (opened) {
            if (context.first !== undefined) {
              const snapshot = z
                .object({ execution: z.unknown() })
                .safeParse(context.first.item);
              sent = stableStringify(snapshot.data?.execution ?? null);
              yield { ...context.first, ready };
            } else {
              const cursor = own();
              if (cursor === null) {
                yield {
                  kind: 'end',
                  outcome: 'error',
                  error: snapshotRequired('Too many changes to place.').payload,
                };
                return;
              }
              const execution = (await view(found, false)).execution;
              sent = stableStringify(execution);
              last = cursor.sequence;
              yield {
                kind: 'item',
                cursor,
                itemId: `snapshot:${String(cursor.sequence)}`,
                occurredAt: deps.now().toISOString(),
                item: { kind: 'execution', event: 'snapshot', execution },
                ready,
              };
            }
          }
          let page: WebCoreExecutionEventRecord[];
          let read = 0;
          do {
            page = await store.events(
              found.record.operationId,
              logged,
              EVENTS_PAGE,
            );
            read += page.length;
            for (const event of page) {
              logged = event.sequence;
              let item: WorkerPipelineExecutionEventsItem | null;
              try {
                item = await itemOf(found, event, chunk);
              } catch {
                yield {
                  kind: 'end',
                  outcome: 'error',
                  error: refuse(
                    'unavailable',
                    "Couldn't read the run's output. Reopen the stream.",
                    {
                      retry: { kind: 'same_request', delayMs: 1_000 },
                    },
                  ).payload,
                };
                return;
              }
              const sequence = Number(event.sequence) * CLOUD_RUN_EVENTS_SLOTS;
              if (item === null || sequence <= last) continue;
              last = sequence;
              if (item.kind === 'execution')
                sent = stableStringify(item.execution);
              yield {
                kind: 'item',
                cursor: at(sequence),
                itemId: `event:${String(event.sequence)}`,
                occurredAt: event.occurredAt,
                item,
                ready,
              };
            }
          } while (page.length === EVENTS_PAGE && !signal.aborted);
          const now = await store.getRun(found.record.operationId);
          if (now === null) return;
          const current = (await view(now, false)).execution;
          const stands = stableStringify(current);
          if (stands !== sent) {
            const cursor = own();
            if (cursor === null) {
              yield {
                kind: 'end',
                outcome: 'error',
                error: snapshotRequired('Too many changes to place.').payload,
              };
              return;
            }
            last = cursor.sequence;
            sent = stands;
            yield {
              kind: 'item',
              cursor,
              itemId: `run:${String(now.record.revision)}:${String(cursor.sequence)}`,
              occurredAt: now.record.updatedAt,
              item: { kind: 'execution', event: 'updated', execution: current },
              ready,
            };
          }
          if (isTerminalOperationStatus(now.record.status) && read === 0) {
            const late = await store.events(
              found.record.operationId,
              logged,
              1,
            );
            if (late.length > 0) continue;
            yield { kind: 'end', outcome: 'completed', error: null };
            return;
          }
          if (read === 0) await watch.next(signal);
        }
      } finally {
        watch.close();
      }
    },
  };
}

const CANCEL =
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.execution.cancel'];

export type CloudRunKeyed = (
  session: WebCoreSession,
  key: string,
  params: unknown,
  run: () => Promise<{ execution: WorkerPipelineExecution }>,
) => Promise<{ execution: WorkerPipelineExecution }>;

const withWebCoreIdempotency: CloudRunKeyed = async (
  session,
  key,
  params,
  run,
) =>
  (await import('@/lib/web-core/idempotency')).withIdempotency(
    session,
    { name: 'worker.pipeline.execution.cancel', result: CANCEL.result },
    key,
    params,
    run,
  );

const READS = CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS;
async function productionReads(): Promise<CloudRunReads> {
  const [records, storage, service, watch, registry, flag] = await Promise.all([
    import('@/lib/web-core/run-records'),
    import('@/lib/uploads/private-object-storage'),
    import('@/lib/web-core/cloud-run-service'),
    import('@/lib/web-core/cloud-run-watch'),
    import('@/lib/web-core/cloud-runner-registry'),
    import('@/lib/web-core/cloud-pipeline-flag'),
  ]);
  return createCloudRunReads({
    store: {
      getRun: records.getWebCoreOperation,
      listRuns: records.listWebCoreRunOperations,
      latestReport: records.latestWebCoreRunReport,
      latestDetail: records.latestWebCoreRunDetail,
      lastEvent: records.lastWebCoreExecutionEvent,
      events: records.listWebCoreExecutionEvents,
      stepLog: records.listWebCoreStepLogEvents,
      jobChildren: records.listWebCoreJobChildren,
      stepLogJobIds: records.listWebCoreStepLogJobIds,
      reports: records.listWebCoreRunReports,
      artifact: records.getWebCoreExecutionArtifact,
      findArtifact: records.findWebCoreExecutionArtifact,
      readObject: storage.readPrivateObject,
      update: records.updateWebCoreOperation,
      cancelUndispatched: records.cancelUndispatchedWebCoreRun,
    },
    runners: registry.WEB_CORE_CLOUD_RUN_RUNNERS,
    enabled: flag.cloudPipelineRunsEnabled,
    release: (operationId) =>
      service.webCoreCloudRunService.release(operationId),
    watch: watch.watchCloudRun,
    member: async (userId, organizationId) => {
      const [{ prisma }, { visibleMembershipWhere }] = await Promise.all([
        import('@/lib/prisma'),
        import('@/lib/teams/personal-organization'),
      ]);
      return (
        (await prisma.organizationUser.count({
          where: {
            AND: [
              visibleMembershipWhere(userId),
              { organization: { externalId: organizationId } },
            ],
          },
        })) > 0
      );
    },
    wake: watch.wakeCloudRun,
    wakeSupervisor: async (operationId) => {
      const { wakeCloudRunSupervision } =
        await import('@/lib/web-core/cloud-run-supervision-store');
      await wakeCloudRunSupervision(operationId);
    },
    now: () => new Date(),
    runnerTimeoutMs: 10_000,
  });
}

let production: Promise<CloudRunReads> | null = null;
export function webCoreCloudRunReads(): Promise<CloudRunReads> {
  production ??= productionReads();
  return production;
}

export function cloudRunReadOperations(
  reads: () => Promise<CloudRunReads>,
  keyed: CloudRunKeyed = withWebCoreIdempotency,
): {
  readonly 'worker.pipeline.execution.get': WebCoreDomainOperation;
  readonly 'worker.pipeline.execution.list': WebCoreDomainOperation;
  readonly 'worker.pipeline.execution.events': WebCoreDomainOperation;
  readonly 'worker.pipeline.execution.cancel': WebCoreDomainOperation;
  readonly 'core.pipeline.execution.stepLog.read': WebCoreDomainOperation;
  readonly 'core.pipeline.execution.artifact.read': WebCoreDomainOperation;
} {
  return {
    'worker.pipeline.execution.get': defineWebCoreOperation(
      'worker.pipeline.execution.get',
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
      async ({ session, params }) =>
        (await reads()).get(session, {
          executionId: params.executionId,
          ...(params.detail === true ? { detail: true } : {}),
        }),
    ),
    'worker.pipeline.execution.list': defineWebCoreOperation(
      'worker.pipeline.execution.list',
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
      async ({ session, params }) => (await reads()).list(session, params),
    ),
    'worker.pipeline.execution.events': defineWebCoreStream(
      'worker.pipeline.execution.events',
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
      async ({ session, params }) =>
        (await reads()).openEvents(session, {
          executionId: params.executionId,
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        }),
      async function* frames(context) {
        yield* (await reads()).events(context);
      },
    ),
    'worker.pipeline.execution.cancel': defineWebCoreOperation(
      'worker.pipeline.execution.cancel',
      { ...CANCEL, params: CANCEL.params.extend(WEB_CORE_KEYED_META) },
      async ({ session, params }) => {
        const service = await reads();
        const { _meta, ...args } = params;
        const run = async (): Promise<{
          execution: WorkerPipelineExecution;
        }> => {
          const cancelled = await service.cancel(session, {
            operationId: args.executionId,
            idempotencyKey: _meta.idempotencyKey,
          });
          if (cancelled === null) throw executionNotFound();
          return {
            execution: (await service.view(cancelled.run, false)).execution,
          };
        };
        const answer = await keyed(session, _meta.idempotencyKey, args, run);
        if ((await service.run(session, args.executionId)) === null)
          throw executionNotFound();
        return answer;
      },
    ),
    'core.pipeline.execution.stepLog.read': defineWebCoreOperation(
      'core.pipeline.execution.stepLog.read',
      READS['core.pipeline.execution.stepLog.read'],
      async ({ session, params }) => (await reads()).stepLog(session, params),
    ),
    'core.pipeline.execution.artifact.read': defineWebCoreOperation(
      'core.pipeline.execution.artifact.read',
      READS['core.pipeline.execution.artifact.read'],
      async ({ session, params }) => (await reads()).artifact(session, params),
    ),
  };
}
