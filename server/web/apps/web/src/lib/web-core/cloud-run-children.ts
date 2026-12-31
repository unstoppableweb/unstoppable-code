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

export const CLOUD_RUN_CHILD_LEASE_TERMS: DelegationLeaseTerms = {
  binding: 'http',
  signal: 'transport_close',
  renewAfterMs: null,
  ttlMs: null,
};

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

export function cloudRunChildFence(executionId: string): WebCoreLeaseFence {
  return { delegationId: cloudRunDelegationId(executionId), leaseEpoch: 1 };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface CloudRunChildRead {
  readonly view: WorkerPipelineExecutionView;
  readonly contentHash: string | null;
  readonly event: { readonly type: string; readonly payload: CanopyJsonValue };
}

export interface CloudRunChildReport {
  readonly runId: string;
  readonly sourceRuntime: string;
  readonly runEpoch: string;
  readonly cursor?: CanopyStreamCursor;
  readonly sourceEventId: string;
  readonly event: string;
  readonly execution: WorkerPipelineExecution;
  readonly read?: (executionId: string) => Promise<CloudRunChildRead | null>;
  readonly saveTranscripts?: (
    fence: WebCoreLeaseFence,
    executionId: string,
    view: WorkerPipelineExecutionView,
  ) => Promise<void>;
  readonly now: Date;
}

export interface CloudRunChildRecorder {
  record(report: CloudRunChildReport): Promise<void>;
  kept?(executionId: string): Promise<WorkerPipelineExecutionView | null>;
}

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
    start.child.placement === 'parent_host' &&
    start.child.parentExecutionId === parentId &&
    start.child.rootExecutionId === rootId
  );
}

function inParentHost(child: WebCoreOperationView): boolean {
  return cloudRunChildStartOf(child)?.child.placement !== 'own_sandbox';
}

const CHILD_RECORD_WAIT_MS = 15_000;
const CHILD_RECORD_POLL_MS = 250;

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

async function childRun(
  report: CloudRunChildReport,
): Promise<WebCoreOperationView | null> {
  const { execution } = report;
  const parentId = execution.parentExecutionId;
  if (parentId === null || execution.executionId === report.runId) return null;
  const root = await supervisedRun(report.runId);
  if (root === null) return null;
  const rootId = root.record.rootOperationId;
  if (!(await underRun(parentId, root.record.operationId, rootId))) return null;
  const existing = await getWebCoreOperation(execution.executionId);
  if (existing !== null)
    return isChildOf(existing, parentId, rootId) ? existing : null;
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

function childDefinitionPlaceholder(pipelineId: string): string {
  return sha256(`child:${pipelineId}`);
}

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
    if ((await getWebCoreDelegation(delegationId)) === null) throw error;
  }
}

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
  const root = await getWebCoreOperation(report.runId);
  if (root === null || isTerminalOperationStatus(root.record.status)) {
    await endCloudRunChildren(report.runId, report.now);
    return;
  }
  const fence = cloudRunChildFence(executionId);
  const { execution } = report;
  const status = OPERATION_STATUS[execution.status];
  const settled = status === 'paused' || isTerminalOperationStatus(status);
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
    if (isTerminalOperationStatus(status) && read !== null) {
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
    if (error instanceof WebCoreStaleLeaseEpochError) return;
    throw error;
  }
}

const childSaves = new Map<
  string,
  { readonly runId: string; readonly work: Promise<void> }
>();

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

export async function cloudRunChildSavesSettled(runId?: string): Promise<void> {
  const run = runId?.toLowerCase();
  await Promise.all(
    [...childSaves.values()]
      .filter((save) => run === undefined || save.runId === run)
      .map((save) => save.work),
  );
}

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
      log.warn('cloud run child not recorded', {
        operationId: report.runId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  },
};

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
