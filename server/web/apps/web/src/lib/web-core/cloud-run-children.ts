// ---------------------------------------------------------------------------
// A cloud run's child workflows (CAN-6868, plan CP-33).
//
// A `run-pipeline` step starts a child workflow. On a cloud runner the
// child of a run's own target runs in the run's executor, on the run's host
// (part 1); the runner reports each change of it on the run's events stream
// as a `child` item, which `cloud-runner-events.ts` records in the run's log
// and hands here.
//
// A child run is a run. It gets the records a run started by a person gets,
// so its reads, its status and its place in its parent read the same way,
// and a child placed in a sandbox of its own (part 3) differs only in its
// placement and its lease:
//
// - its `core.pipeline.run` operation, whose id is the child's execution id
//   and whose parent is the operation of the execution that started it (the
//   run, or for a grandchild the child that started it);
// - its start operation and its `DelegationRecord` to the cloud runner
//   target, both keyed by its execution id (`cloudRunStartOperationId`,
//   `cloudRunDelegationId`), as a run's;
// - its own event log, which holds each change the runner reported and its
//   detail once it pauses or ends.
//
// The lease. A child of the run's own target runs inside its parent's
// runner incarnation: it has no sandbox, runner or credential of its own,
// and a new incarnation carries it over in its parent's handoff (part 1).
// So its lease is bound to that transport (`signal: 'transport_close'`): it
// is never renewed, never expires by timer and keeps epoch 1. What the
// runner reports about the child arrives on the parent's stream, recorded
// through the parent's lease fence first, so the parent's epoch is what
// keeps a superseded runner's reports out; the child's own fence then only
// guards the child's records. The lease is released when the child ends
// (`child-terminal`), or when its run ends while it hasn't (`executor-lost`).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  CanopyJsonValueSchema,
  isTerminalOperationStatus,
  type CanopyJsonValue,
  type CanopyStreamCursor,
  type DelegationLeaseTerms,
  type OperationStatus,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionStatus,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import {
  CLOUD_RUN_CHILD_CHAIN_MAX,
  cloudRunChildStartOf,
  type CloudRunChildStart,
} from './cloud-run-child-start';
import {
  cloudRunStartChild,
  cloudRunStartDispatch,
} from './cloud-run-placement';
import { reportedView } from './cloud-run-projection';
import {
  cloudRunDelegationId,
  cloudRunStartOperationId,
} from './cloud-run-supervisor-records';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WebCoreRunRecordError,
  WebCoreStaleLeaseEpochError,
  appendWebCoreExecutionEvents,
  createWebCoreOperation,
  getWebCoreDelegation,
  getWebCoreOperation,
  latestWebCoreRunDetail,
  listWebCoreChildRuns,
  pinWebCoreChildRunDefinition,
  prepareWebCoreDelegation,
  releaseWebCoreLease,
  updateWebCoreOperation,
  type WebCoreLeaseFence,
  type WebCoreOperationView,
} from './run-records';

const log = loggerFor('cloud_run_children');

/**
 * The lease of a child that runs in its parent's runner incarnation: bound
 * to that incarnation's transport, never renewed and never expiring.
 */
export const CLOUD_RUN_CHILD_LEASE_TERMS: DelegationLeaseTerms = {
  binding: 'http',
  signal: 'transport_close',
  renewAfterMs: null,
  ttlMs: null,
};

/** An execution's status, as its operation's. */
const OPERATION_STATUS: Readonly<
  Record<WorkerPipelineExecutionStatus, OperationStatus>
> = {
  pending: 'queued',
  running: 'running',
  paused: 'paused',
  success: 'completed',
  failure: 'failed',
  cancelled: 'cancelled',
};

/** The fence of a child's records: its delegation's one epoch. */
export function cloudRunChildFence(executionId: string): WebCoreLeaseFence {
  return { delegationId: cloudRunDelegationId(executionId), leaseEpoch: 1 };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * A child as its runner reads it now: the view, and the event its detail is
 * kept as, already checked against the run's secret values and the event
 * size (`redaction.rejected`, `detail` or `detail.summary`).
 */
export interface CloudRunChildRead {
  readonly view: WorkerPipelineExecutionView;
  /**
   * The child's definition hash, when the read gave one that is a SHA-256
   * and carries none of the run's secret values; checked apart from the
   * view, so a detail the guard refused still pins its definition.
   */
  readonly contentHash: string | null;
  readonly event: { readonly type: string; readonly payload: CanopyJsonValue };
}

export interface CloudRunChildReport {
  /** The run whose stream reported the child. */
  readonly runId: string;
  /** The runner incarnation that reported it: its credential id. */
  readonly sourceRuntime: string;
  /** The web core instance granting the child's lease, as a run's. */
  readonly runEpoch: string;
  /** The item's cursor on the run's stream; absent for a read of the child. */
  readonly cursor?: CanopyStreamCursor;
  /** Its source event id in the child's log, unique to what it reports. */
  readonly sourceEventId: string;
  readonly event: string;
  readonly execution: WorkerPipelineExecution;
  /**
   * Reads the child from the runner; null when it can't. Its definition's
   * hash is pinned from it, and its detail kept once it pauses or ends.
   */
  readonly read?: (executionId: string) => Promise<CloudRunChildRead | null>;
  /**
   * Keeps the transcripts of an ended child's steps as its own artifacts,
   * through the child's fence, before its lease is released. Throws when
   * one could not be kept, so the next read tries again.
   */
  readonly saveTranscripts?: (
    fence: WebCoreLeaseFence,
    executionId: string,
    view: WorkerPipelineExecutionView,
  ) => Promise<void>;
  readonly now: Date;
}

/** Records what the runner reported about one child, in its stream's order. */
export interface CloudRunChildRecorder {
  record(report: CloudRunChildReport): Promise<void>;
  /**
   * The detail a child that has nothing more to record was kept with: it
   * ended and its lease was released once its detail was kept. Null for any
   * other child. Reconciliation reads no such child from its runner again,
   * and walks its children from this detail. Absent: every child is read.
   */
  kept?(executionId: string): Promise<WorkerPipelineExecutionView | null>;
}

/**
 * Whether `run` is a child run the run `rootId` recorded under `parentId`:
 * its kind, its child start, its parent and its root. The runner names the
 * child's id, and is not trusted to name another run's operation, or its
 * own run's, as one of its children.
 */
function isChildOf(
  run: WebCoreOperationView,
  parentId: string,
  rootId: string,
): boolean {
  const start = cloudRunChildStartOf(run);
  return (
    run.record.kind === WEB_CORE_PIPELINE_RUN_KIND &&
    run.record.operationId !== rootId &&
    run.record.parentOperationId === parentId &&
    run.record.rootOperationId === rootId &&
    start !== null &&
    // A child in a sandbox of its own (part 3) is its own supervisor's.
    start.child.placement === 'parent_host' &&
    start.child.parentExecutionId === parentId &&
    start.child.rootExecutionId === rootId
  );
}

/** Whether a recorded child runs in its parent's host (part 2). */
function inParentHost(child: WebCoreOperationView): boolean {
  return cloudRunChildStartOf(child)?.child.placement !== 'own_sandbox';
}

/** How long a child's owner request waits for its child run to be recorded. */
const CHILD_RECORD_WAIT_MS = 15_000;
const CHILD_RECORD_POLL_MS = 250;

/**
 * The run a supervisor runs, when it may record children: a run at its own
 * root, or a delegated child run in a sandbox of its own (part 3), which
 * shares its tree's root with the run that started it.
 */
async function supervisedRun(
  runId: string,
): Promise<WebCoreOperationView | null> {
  const run = await getWebCoreOperation(runId);
  if (run === null || run.record.kind !== WEB_CORE_PIPELINE_RUN_KIND)
    return null;
  if (run.record.rootOperationId === run.record.operationId) return run;
  const start = cloudRunChildStartOf(run);
  return start !== null &&
    start.child.placement === 'own_sandbox' &&
    start.child.rootExecutionId === run.record.rootOperationId
    ? run
    : null;
}

/**
 * Whether `parentId` is the run `runId`, or a child in its host under it
 * at any depth (CAN-6868). Children of a delegated run and of the run that
 * started it share a root, so each is told apart by its chain of parents.
 */
async function underRun(
  parentId: string,
  runId: string,
  rootId: string,
): Promise<boolean> {
  let id = parentId;
  for (let depth = 0; depth < CLOUD_RUN_CHILD_CHAIN_MAX; depth += 1) {
    if (id === runId) return true;
    const parent = await getWebCoreOperation(id);
    const up = parent?.record.parentOperationId ?? null;
    if (parent === null || up === null || !isChildOf(parent, up, rootId))
      return false;
    id = up;
  }
  return false;
}

/**
 * Whether `executionId` names a child run in the host of the run `runId`,
 * at any depth (CAN-6868 part 2b): the web core answers a child's owner
 * requests (its model routes and Ledger attempts) under the child's own id
 * only then. A child's first request can arrive before its report is
 * recorded, so an id with no record yet is read again for a few seconds.
 */
export async function isCloudRunChild(
  runId: string,
  executionId: string,
  options: { readonly waitMs?: number; readonly pollMs?: number } = {},
): Promise<boolean> {
  const id = executionId.toLowerCase();
  if (id === runId.toLowerCase()) return false;
  const run = await supervisedRun(runId.toLowerCase());
  if (run === null) return false;
  const rootId = run.record.rootOperationId;
  const deadline = Date.now() + (options.waitMs ?? CHILD_RECORD_WAIT_MS);
  for (;;) {
    const child = await getWebCoreOperation(id);
    if (child !== null) {
      const parentId = child.record.parentOperationId;
      return (
        parentId !== null &&
        isChildOf(child, parentId, rootId) &&
        (await underRun(parentId, run.record.operationId, rootId))
      );
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) =>
      setTimeout(resolve, options.pollMs ?? CHILD_RECORD_POLL_MS),
    );
  }
}

/**
 * The child's run operation, recorded the first time it is reported; null
 * for a report that names no child of this run.
 */
async function childRun(
  report: CloudRunChildReport,
): Promise<WebCoreOperationView | null> {
  const { execution } = report;
  const parentId = execution.parentExecutionId;
  if (parentId === null || execution.executionId === report.runId) return null;
  // Only a run at its own root, or a delegated run, reports children.
  const root = await supervisedRun(report.runId);
  if (root === null) return null;
  const rootId = root.record.rootOperationId;
  // A grandchild is reported after its parent; one whose parent was never
  // recorded, or that names another run's child, is not this run's.
  if (!(await underRun(parentId, root.record.operationId, rootId))) return null;
  const existing = await getWebCoreOperation(execution.executionId);
  if (existing !== null)
    return isChildOf(existing, parentId, rootId) ? existing : null;
  // Recorded at once, under a placeholder the first guarded read replaces
  // (`pinWebCoreChildRunDefinition`): the child's own requests wait on its
  // record (`isCloudRunChild`), never on a read of the runner.
  const contentHash = childDefinitionPlaceholder(execution.pipelineId);
  const start: CloudRunChildStart = {
    child: {
      parentExecutionId: parentId,
      rootExecutionId: rootId,
      placement: 'parent_host',
    },
    pipelineId: execution.pipelineId,
    runScope: execution.runScope,
    ...(execution.workspaceId === null
      ? {}
      : {
          location: {
            projectId: execution.workspaceId,
            ...(execution.worktreeId === null
              ? {}
              : { worktreeId: execution.worktreeId }),
          },
        }),
  };
  const { operation } = await createWebCoreOperation({
    operationId: execution.executionId,
    kind: WEB_CORE_PIPELINE_RUN_KIND,
    status: 'running',
    parentOperationId: parentId,
    scope: root.record.scope,
    owner: root.record.owner,
    origin: { kind: 'delegation', sourceId: parentId },
    initiatorId: root.initiatorId,
    // Keyed by its parent and execution, so a report replayed after a lost
    // write joins the operation the first recorded.
    receipt: {
      caller: parentId,
      idempotencyKey: execution.executionId,
      fingerprint: sha256(JSON.stringify(start)),
    },
    definition: { contentHash, packageDigest: null },
    startParams: start,
    now: report.now,
  });
  return operation;
}

/** The hash a child run is recorded with until a guarded read pins its own. */
function childDefinitionPlaceholder(pipelineId: string): string {
  return sha256(`child:${pipelineId}`);
}

/** Pins the child's definition once a guarded read gives its hash. */
async function pinChildDefinition(
  child: WebCoreOperationView,
  execution: WorkerPipelineExecution,
  read: CloudRunChildRead | null | undefined,
): Promise<void> {
  const placeholder = childDefinitionPlaceholder(execution.pipelineId);
  const contentHash = read?.contentHash ?? null;
  if (
    contentHash === null ||
    contentHash === placeholder ||
    child.definition?.contentHash !== placeholder
  )
    return;
  await pinWebCoreChildRunDefinition(
    child.record.operationId,
    placeholder,
    contentHash,
  );
}

/** The child's start operation and delegation, as a run's are dispatched. */
async function dispatchChild(
  child: WebCoreOperationView,
  report: CloudRunChildReport,
): Promise<void> {
  const executionId = child.record.operationId;
  const delegationId = cloudRunDelegationId(executionId);
  if ((await getWebCoreDelegation(delegationId)) !== null) return;
  const params = { executionId };
  const { operation: start } = await createWebCoreOperation(
    cloudRunStartChild({
      operationId: executionId,
      owner: child.record.owner,
      executionId,
      params,
      childOperationId: cloudRunStartOperationId(executionId),
      now: report.now,
    }),
  );
  try {
    await prepareWebCoreDelegation({
      ...cloudRunStartDispatch({
        runOperationId: executionId,
        childOperationId: start.record.operationId,
        executionId,
        params,
        runEpoch: report.runEpoch,
        delegationId,
        now: report.now,
      }),
      terms: CLOUD_RUN_CHILD_LEASE_TERMS,
    });
  } catch (error) {
    // A replay finds the delegation the first report recorded.
    if ((await getWebCoreDelegation(delegationId)) === null) throw error;
  }
}

/**
 * Moves the child's operation to `status`, at the revision read: through
 * its own fence, or with none for a child whose delegation was never
 * recorded.
 */
async function recordStatus(
  executionId: string,
  status: OperationStatus,
  error: string | null,
  now: Date,
  fenced = true,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await getWebCoreOperation(executionId);
    if (current === null || isTerminalOperationStatus(current.record.status))
      return false;
    if (current.record.status === status) return false;
    try {
      await updateWebCoreOperation({
        operationId: executionId,
        expectedRevision: current.record.revision,
        status,
        ...(status === 'failed'
          ? {
              error: {
                kind: 'failed_precondition',
                message: error ?? 'The child workflow failed.',
                retry: { kind: 'never' },
              },
            }
          : {}),
        ...(fenced ? { fence: cloudRunChildFence(executionId) } : {}),
        now,
      });
      return true;
    } catch (failure) {
      if (
        failure instanceof WebCoreRunRecordError &&
        failure.code === 'conflict'
      )
        continue;
      throw failure;
    }
  }
  return false;
}

function json(value: unknown): CanopyJsonValue {
  return CanopyJsonValueSchema.parse(value);
}

async function recordChild(report: CloudRunChildReport): Promise<void> {
  const child = await childRun(report);
  if (child === null) return;
  const executionId = child.record.operationId;
  await dispatchChild(child, report);
  // A run's end marks it ended before it lists the children to end, so a
  // child recorded once that began is ended here: none is left unseen.
  const root = await getWebCoreOperation(report.runId);
  if (root === null || isTerminalOperationStatus(root.record.status)) {
    await endCloudRunChildren(report.runId, report.now);
    return;
  }
  const fence = cloudRunChildFence(executionId);
  const { execution } = report;
  const status = OPERATION_STATUS[execution.status];
  const settled = status === 'paused' || isTerminalOperationStatus(status);
  // Read when it settled, for its detail, or while its definition is still
  // the placeholder, to pin it.
  const pinned =
    child.definition?.contentHash !==
    childDefinitionPlaceholder(execution.pipelineId);
  const read = settled || !pinned ? await report.read?.(executionId) : null;
  await pinChildDefinition(child, execution, read);
  try {
    await appendWebCoreExecutionEvents(fence, report.sourceRuntime, [
      {
        sourceEventId: report.sourceEventId,
        type: 'execution',
        payload: json({
          ...(report.cursor === undefined ? {} : { cursor: report.cursor }),
          item: { kind: 'execution', event: report.event, execution },
        }),
        occurredAt: report.now,
      },
      // What it was when it paused or ended, for its reads once no runner
      // holds it, guarded and bounded as the run's own detail is.
      ...(!settled || read === null || read === undefined
        ? []
        : [
            {
              sourceEventId: `${report.sourceEventId}:detail`,
              ...read.event,
              occurredAt: report.now,
            },
          ]),
    ]);
    await recordStatus(executionId, status, execution.error, report.now);
    // Its lease, which admits its detail, is held until the detail is kept:
    // a read that failed is read again from the run's next detail, and the
    // run's end releases what is left.
    if (isTerminalOperationStatus(status) && read !== null) {
      // Its steps' transcripts go before its lease, off the run's report
      // queue, so a slow export never holds back recording another child.
      if (read !== undefined && report.saveTranscripts !== undefined)
        saveThenRelease(
          report.saveTranscripts,
          fence,
          executionId,
          read.view,
          report,
        );
      else await releaseWebCoreLease(fence, 'child-terminal', report.now);
    }
  } catch (error) {
    // A child that ended has nothing more to record.
    if (error instanceof WebCoreStaleLeaseEpochError) return;
    throw error;
  }
}

/** Each ended child's transcript save in flight, by its execution id, with its run. */
const childSaves = new Map<
  string,
  { readonly runId: string; readonly work: Promise<void> }
>();

/**
 * Keeps an ended child's transcripts, then releases its lease; a save that
 * fails holds the lease, so the next read of the run's detail (or the
 * run's own keep) tries again. One save per child at a time.
 */
function saveThenRelease(
  save: NonNullable<CloudRunChildReport['saveTranscripts']>,
  fence: WebCoreLeaseFence,
  executionId: string,
  view: WorkerPipelineExecutionView,
  report: CloudRunChildReport,
): void {
  if (childSaves.has(executionId)) return;
  const work = (async (): Promise<void> => {
    try {
      await save(fence, executionId, view);
      await releaseWebCoreLease(fence, 'child-terminal', report.now);
    } catch (error) {
      if (!(error instanceof WebCoreStaleLeaseEpochError))
        log.warn('cloud run child transcripts not kept', {
          operationId: report.runId,
          error: error instanceof Error ? error.name : 'unknown',
        });
    } finally {
      childSaves.delete(executionId);
    }
  })();
  childSaves.set(executionId, { runId: report.runId.toLowerCase(), work });
}

/**
 * Settles once every child transcript save in flight for the run `runId`
 * has; every run's, without one (tests).
 */
export async function cloudRunChildSavesSettled(runId?: string): Promise<void> {
  const run = runId?.toLowerCase();
  await Promise.all(
    [...childSaves.values()]
      .filter((save) => run === undefined || save.runId === run)
      .map((save) => save.work),
  );
}

/** The web core's child recorder: what it reports is recorded in order. */
export const WEB_CORE_CLOUD_RUN_CHILDREN: CloudRunChildRecorder = {
  async kept(executionId) {
    try {
      const child = await getWebCoreOperation(executionId);
      if (child === null || !isTerminalOperationStatus(child.record.status))
        return null;
      const delegation = await getWebCoreDelegation(
        cloudRunDelegationId(executionId),
      );
      if (delegation !== null && delegation.lease.record.releasedAt === null)
        return null;
      return reportedView(await latestWebCoreRunDetail(executionId));
    } catch {
      return null;
    }
  },
  async record(report) {
    try {
      await recordChild(report);
    } catch (error) {
      // The run's own records stand; the child's are recorded again from
      // its next report.
      log.warn('cloud run child not recorded', {
        operationId: report.runId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  },
};

/**
 * The child runs of a run, at any depth, whose lease is still held: what
 * the run keeps of them (their steps' transcripts) is kept through each
 * one's fence before the run's runner goes (CAN-6868).
 */
export async function cloudRunChildrenHeld(
  operationId: string,
): Promise<
  { readonly executionId: string; readonly fence: WebCoreLeaseFence }[]
> {
  const held: { executionId: string; fence: WebCoreLeaseFence }[] = [];
  for (const child of await listWebCoreChildRuns(operationId)) {
    if (!inParentHost(child)) continue;
    const executionId = child.record.operationId;
    held.push(...(await cloudRunChildrenHeld(executionId)));
    const delegation = await getWebCoreDelegation(
      cloudRunDelegationId(executionId),
    );
    if (delegation !== null && delegation.lease.record.releasedAt === null)
      held.push({ executionId, fence: cloudRunChildFence(executionId) });
  }
  return held;
}

/** A step status as its child's operation status, as the parent recorded it. */
function endedStatusOf(stepStatus: string | undefined): OperationStatus {
  switch (stepStatus) {
    case 'success':
      return 'completed';
    case 'failure':
      return 'failed';
    default:
      return 'cancelled';
  }
}

/**
 * The status each child step of `operationId` last had, by child id, as
 * the run's (or a child's) newest recorded detail holds it.
 */
async function childStepStatuses(
  operationId: string,
): Promise<ReadonlyMap<string, string>> {
  const view = reportedView(await latestWebCoreRunDetail(operationId));
  const statuses = new Map<string, string>();
  for (const job of view?.detail?.jobs ?? [])
    for (const variant of job.variants)
      for (const step of variant.steps)
        if (step.childExecutionId !== null)
          statuses.set(step.childExecutionId, step.status);
  return statuses;
}

/** Cancels a delegated child (part 3) its parent ended without. */
export type CloudRunDelegatedChildCancel = (
  executionId: string,
  parentExecutionId: string,
) => Promise<void>;

async function cancelDelegatedChild(
  executionId: string,
  parentExecutionId: string,
): Promise<void> {
  const { webCoreCloudRunReads } = await import('./cloud-run-reads');
  await (
    await webCoreCloudRunReads()
  ).cancelDelegated({ operationId: executionId, parentExecutionId });
}

/**
 * Ends each child of a run that ended while the child hadn't (CAN-6868):
 * its runner stopped reporting it. A child its parent's recorded detail
 * shows ended ends as that step did; any other is cancelled with its run.
 * Its lease is released `executor-lost`, and a child whose delegation was
 * never recorded is ended without its fence. Grandchildren first. Throws
 * when any child could not be ended, so its caller tries again; a child
 * already ended, or whose lease was already released, counts as ended.
 */
export async function endCloudRunChildren(
  operationId: string,
  now: Date = new Date(),
  cancelDelegated: CloudRunDelegatedChildCancel = cancelDelegatedChild,
): Promise<void> {
  const failures: unknown[] = [];
  const children = await listWebCoreChildRuns(operationId);
  const steps =
    children.length === 0
      ? new Map<string, string>()
      : await childStepStatuses(operationId);
  for (const child of children) {
    // A child in a sandbox of its own ends through its own supervisor:
    // with the request that started it, or, when its parent ended without
    // withdrawing it (a lost runner, a cancel), by a cancel here.
    if (!inParentHost(child)) {
      if (!isTerminalOperationStatus(child.record.status))
        try {
          await cancelDelegated(child.record.operationId, operationId);
        } catch (error) {
          failures.push(error);
        }
      continue;
    }
    const executionId = child.record.operationId;
    try {
      await endCloudRunChildren(executionId, now, cancelDelegated);
    } catch (error) {
      failures.push(error);
    }
    try {
      if (isTerminalOperationStatus(child.record.status)) {
        // Ended, but its detail was never kept: its lease goes with its run.
        const delegation = await getWebCoreDelegation(
          cloudRunDelegationId(executionId),
        );
        if (delegation !== null && delegation.lease.record.releasedAt === null)
          await releaseWebCoreLease(
            cloudRunChildFence(executionId),
            'executor-lost',
            now,
          );
        continue;
      }
      const dispatched =
        (await getWebCoreDelegation(cloudRunDelegationId(executionId))) !==
        null;
      await recordStatus(
        executionId,
        endedStatusOf(steps.get(executionId)),
        null,
        now,
        dispatched,
      );
      if (dispatched)
        await releaseWebCoreLease(
          cloudRunChildFence(executionId),
          'executor-lost',
          now,
        );
    } catch (error) {
      if (error instanceof WebCoreStaleLeaseEpochError) continue;
      failures.push(error);
    }
  }
  if (failures.length > 0)
    throw new Error(
      `${String(failures.length)} child runs of ${operationId} could not be ended.`,
    );
}
