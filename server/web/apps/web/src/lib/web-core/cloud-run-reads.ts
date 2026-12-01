// ---------------------------------------------------------------------------
// Cloud run reads, live events and cancel through the web core (CAN-6214,
// plan CP-21).
//
// A cloud run is a `core.pipeline.run` operation (CAN-6169) whose execution
// id is its operation id. The web core serves it to its clients as desktop
// serves a local run:
//
// - `worker.pipeline.execution.get` and `.list`, with the detail projection
//   (CAN-6117): the run's operation merged with its runner's newest report
//   (`cloud-run-projection.ts`). A runner this pod holds answers `get` live;
//   otherwise the recorded reports do.
// - `worker.pipeline.execution.events`: the run's recorded event log
//   (CAN-6162), live over the web core connection push (CAN-4155). A stream
//   opens with a snapshot of the run, sends each recorded item once, wakes
//   on every recorded change (`cloud-run-watch.ts`) and ends after the run
//   ends. Output text comes back from the step log chunks it was stored in.
// - `worker.pipeline.execution.cancel` and `core.operation.get` / `.cancel`:
//   a run on a runner this pod holds is cancelled there; a run nothing was
//   dispatched for is cancelled at once, atomically against a dispatch, and
//   frees its admission slot; any other keeps the request on its operation
//   for the supervisor (CP-19), and reports `requested`.
// - `core.pipeline.execution.stepLog.read` and `.artifact.read`: a step's
//   full log by line index, and a stored report's bytes by offset, from the
//   run storage (CAN-6170).
//
// Every call reads the run for the signed-in caller: their own Personal
// run, or a run of an organization they belong to now, as the replay fence
// decides it (`decideRunControl`). Any other run is not found. Everything
// is behind the cloud pipelines flag.
// ---------------------------------------------------------------------------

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

/** The records and storage cloud run reads use; the run records by default. */
export interface CloudRunReadStore {
  getRun(operationId: string): Promise<WebCoreOperationView | null>;
  listRuns(query: {
    readonly owners: readonly OperationOwner[];
    readonly statuses?: readonly OperationStatus[];
    readonly definitionId?: string;
    readonly after?: WebCoreRunListPosition;
    readonly limit: number;
  }): Promise<WebCoreOperationView[]>;
  /** The newest `execution`, `refresh` or `detail` event; null when none. */
  latestReport(
    operationId: string,
  ): Promise<WebCoreExecutionEventRecord | null>;
  /** The newest `refresh` or `detail` event that carries a detail. */
  latestDetail(
    operationId: string,
  ): Promise<WebCoreExecutionEventRecord | null>;
  /** The run's newest event, for where a new stream starts. */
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
  /**
   * The run's `job` children, oldest first, each with whether its log holds
   * the step under `jobId`: read-only job variants' own runs (CAN-7046).
   */
  jobChildren(query: {
    readonly parentOperationId: string;
    readonly jobId: string;
    readonly stepId: string;
  }): Promise<
    { readonly view: WebCoreOperationView; readonly holdsStep: boolean }[]
  >;
  /** The job ids the run's log holds the step under, at most `limit`. */
  stepLogJobIds(query: {
    readonly operationId: string;
    readonly stepId: string;
    readonly limit: number;
  }): Promise<string[]>;
  /** The run's stored reports, newest of each kind, job and step. */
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
  /** Ends a run nothing was dispatched for, atomically against a dispatch. */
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
  /** Frees an ended run's admission slot and admits the next waiting runs. */
  readonly release: (operationId: string) => Promise<unknown>;
  readonly watch: (operationId: string) => CloudRunWatcher;
  /**
   * Whether the user belongs to the organization now. A stream outlives the
   * request that opened it, so its session's memberships go stale; a stream
   * of an organization's run asks this before it sends anything.
   */
  readonly member: (userId: number, organizationId: string) => Promise<boolean>;
  /** Wakes this pod's streams of a run after a change it made. */
  readonly wake: (operationId: string) => void;
  /**
   * Wakes the run's supervision (CAN-6619) once a cancel is recorded, so a
   * run with no runner here is torn down without waiting for its timer.
   */
  readonly wakeSupervisor?: (operationId: string) => Promise<void>;
  readonly now: () => Date;
  /** How long a call to a runner may take before the records answer. */
  readonly runnerTimeoutMs: number;
}

const unavailable = (): WebCoreError =>
  refuse('capability_unavailable', "Cloud runs aren't available.");

function executionNotFound(): WebCoreError {
  return refuse('not_found', 'This run was not found.', {
    code: 'worker.pipeline.executionNotFound',
  });
}

/** The account facts the owner policy reads, from a web core session. */
function accountOf(session: WebCoreSession): CloudRunAccount {
  return {
    principalId: session.principalId,
    userExternalId: session.user.externalId,
    organizationExternalIds: session.user.organizationExternalIds,
    organizationTeamExternalIds: session.user.organizationTeamExternalIds,
    personalOrganizationExternalId: session.user.personalOrganizationExternalId,
  };
}

/** The cursor epoch of a run's events stream: its log, not a runner's journal. */
export function cloudRunEventsEpoch(operationId: string): string {
  return `web-core-run:${operationId}`;
}

/**
 * Cursor positions per recorded event. An event at log sequence `s` is sent
 * at `s * SLOTS`; snapshots and changes the web core made itself, which have
 * no event, take the free positions above the last one sent.
 */
export const CLOUD_RUN_EVENTS_SLOTS = 1024;
const MAX_IN_FLIGHT = 256;
/** How long a stream trusts an organization membership it checked. */
const MEMBERSHIP_RECHECK_MS = 1_000;
const EVENTS_PAGE = 200;
/** Step log chunks a stream or read keeps parsed. */
const CHUNKS_KEPT = 16;

function snapshotRequired(message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    code: 'worker.pipeline.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'worker.pipeline.execution.get' },
  });
}

/** Races a runner call against the timeout; null when it lost or failed. */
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

/**
 * How far apart `job` children's step log index bases are (CAN-7046): past
 * any index a child's own log can hold (a 32-bit column).
 */
const JOB_CHILD_INDEX_STRIDE = 2 ** 31;

/**
 * Where a `job` child's step log indexes start (CAN-7046): the whole seconds
 * from its run's start to when it was recorded, times the stride. Its record
 * never changes, so the base never moves, and a variant sent again after a
 * withdrawal is recorded later, so its newer attempt's indexes follow the
 * older one's. A run's eight-hour cap keeps every base a safe integer.
 */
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

/**
 * The run whose log holds a step (CAN-7046): its entries under `jobId`, at
 * `offset` past their own indexes, and whether every run that may still
 * write the step has ended.
 */
interface StepLogSource {
  readonly run: WebCoreOperationView;
  readonly jobId: string;
  readonly offset: number;
  readonly settled: boolean;
}

/** A read-only job variant's own run (CAN-6892): its start names its job. */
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
  /**
   * The run, once the caller may read it; null otherwise. Refused while the
   * flag is off.
   */
  run(
    session: WebCoreSession,
    operationId: string,
  ): Promise<WebCoreOperationView | null>;
  /** The run's operation record, or null when the caller can't read it. */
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
  /**
   * Cancels any cloud run for an administrator (CAN-6377), as `cancel` does
   * for its owner; null when no such run exists.
   */
  adminCancel(request: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly requestedBy: string;
    readonly reason: string;
  }): Promise<{
    readonly run: WebCoreOperationView;
    readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
  } | null>;
  /**
   * Cancels a delegated child run (CAN-6868 part 3) of `parentExecutionId`,
   * as `cancel` does for its owner, recording its parent as who asked: one
   * whose parent ended without withdrawing it, or whose step ended. Null
   * when no such child of that parent (and host run) exists, so no other
   * run is ever cancelled this way.
   */
  cancelDelegated(request: {
    readonly operationId: string;
    readonly parentExecutionId: string;
    /** When given, the run whose host must have raised the child. */
    readonly hostExecutionId?: string;
    /** Why: its parent ended (the default), or the step that started it. */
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

/** The execution statuses a list filter names, as run operation statuses. */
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

/** A bounded cache of parsed step log chunks, by artifact id. */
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

/** The stored line an output event names; null when it names none. */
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

  /** The run, once the caller may read it; null otherwise. */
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

  /**
   * Where a step's log is kept (CAN-7046). A read-only job's variant that
   * ran as a `job` child of the run (CAN-6892) keeps its steps' output in
   * that child's log, under the variant's job id. A run whose own log holds
   * nothing for the step reads the newest job child whose log holds it: a
   * variant sent again after a withdrawal runs in a newer child, and its
   * newest attempt is the one shown, while an older attempt's log stays on
   * its own run. Each child's indexes start at a base of its own, from when
   * it was recorded, so a reader paging an older attempt's log goes on into
   * a newer one from its first line, and no index ever moves. A job child names the variant's job by its parent's
   * logical id, so it reads its log under the variant's own job id, the one
   * job its log holds the step under.
   */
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
    // A job child that hasn't ended may still write the step.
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

  /** The run from its records: its operation and its runner's reports. */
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

  /** The owners whose runs the caller may list, narrowed by `filter`. */
  function visibleOwners(
    session: WebCoreSession,
    filter: string | undefined,
  ): OperationOwner[] {
    const organizations = session.user.organizationExternalIds.map((id) =>
      id.toLowerCase(),
    );
    const all: OperationOwner[] = [
      { kind: 'principal', id: session.principalId },
      ...organizations.map(
        (id): OperationOwner => ({ kind: 'organization', id }),
      ),
    ];
    if (filter === undefined) return all;
    if (filter === 'personal') return all.slice(0, 1);
    const organization = filter.slice('org:'.length);
    return organizations.includes(organization)
      ? [{ kind: 'organization', id: organization }]
      : [];
  }

  /** Writes a change at the revision read, reading again on a conflict. */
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

  /**
   * Ends a live run as its runner reported it, keeping its cancellation, and
   * frees its slot. A failed run keeps the runner's error, as desktop's run
   * operation records a failure.
   */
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

  /**
   * Records the cancellation on the run before anyone is asked to stop it:
   * at the caller's revision when it named one (a change since is a
   * conflict), else at the revision it reads. A request already recorded
   * stands.
   */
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
    // With the flag off there is no cloud run to find, as for a read.
    if (!(await deps.enabled(session))) return null;
    const found = await readable(session, request.operationId);
    if (found === null) return null;
    return cancelRun(found, {
      ...request,
      requestedBy: session.principalId,
      defaultReason: 'Cancelled by the user.',
    });
  }

  /**
   * An administrator's cancel (CAN-6377): the same cancel as the owner's,
   * for any cloud run, whatever its owner and the rollout flag, with the
   * administrator recorded as who asked.
   */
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
    // A child run in its parent's host has no runner of its own to stop:
    // it ends with the run that started it (CAN-6868).
    if (cloudRunChildStartOf(found)?.child.placement === 'parent_host')
      throw refuse(
        'failed_precondition',
        'This run was started by another run. Cancel the run that started it.',
        { retry: { kind: 'never' } },
      );
    if (isTerminalOperationStatus(found.record.status)) {
      // A cancel that ended the run but lost its release frees the slot now.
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
      // No runner here: a run nothing was dispatched for ends now, under a
      // lock a dispatch takes too, so the two never both win.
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
    // The request is on the run before anyone is asked to stop it, so
    // whoever holds the run (this pod's runner, or CP-19) finds it.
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

  /** One recorded event as a stream item; null for one it doesn't send. */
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
          // History as the runner reported it, under the run's identity.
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
        // Output that carried a secret value was never stored.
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
      // A run in a project or worktree (CAN-6672) is listed for its place;
      // like the statuses, these are kept from each page as projected.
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
      // A live run's status is its runner's, which may already be any
      // status: query every live operation with the matching ended ones,
      // then keep the runs whose projected status matches.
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
      // One past the most a read returns, so it can tell more remain.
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
          // A run that hasn't ended may still send a variant to a new child.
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
      /**
       * Rechecks an organization run's membership against the records, at
       * most once a second: removal from the organization ends the stream.
       */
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
      /**
       * The next free position for an item no event recorded: above the
       * last one sent, below the next event's. Null once the band is full.
       */
      const own = (): CanopyStreamCursor | null => {
        const next = last + 1;
        return next % CLOUD_RUN_EVENTS_SLOTS === 0 ? null : at(next);
      };
      // Registered before the first read, so no change in between is missed.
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
              // A resume can't tell what the client holds: it opens with a
              // snapshot, as a new stream does.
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
          // A change the web core made itself, such as a cancel before any
          // runner took the run, has no event: send the run as it stands.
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
            // Events may have committed between the log read and the read
            // that saw the run end: send them before the stream ends.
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

/** Runs a keyed cancel once per key, replaying its outcome. */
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
/** The production reads: the run records, private storage and this pod's runners. */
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
      // A run of an organization the user can see now: never a Personal or
      // deleted one.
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
/** Loaded on first use: the records and storage bring the persistence layer. */
export function webCoreCloudRunReads(): Promise<CloudRunReads> {
  production ??= productionReads();
  return production;
}

/**
 * The run operations a `CloudRunReads` serves, keyed as
 * `CORE_PIPELINE_CLOUD_RUN_OPERATIONS` names them; the flag gate is the
 * caller's (`cloud-pipeline-runs.ts`).
 */
export function cloudRunReadOperations(
  reads: () => Promise<CloudRunReads>,
  /** Runs a keyed cancel once per key; the web core's keyed store by default. */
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
        // A replayed key answers from the keyed store without the run: the
        // caller must still reach the run now.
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
