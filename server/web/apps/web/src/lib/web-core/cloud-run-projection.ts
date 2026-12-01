// ---------------------------------------------------------------------------
// A cloud run as `worker.pipeline.execution.*` reports it (CAN-6214, plan
// CP-21): the run's `core.pipeline.run` operation, merged with what its
// runner last reported.
//
// The web core is the run's only durable writer (ADR 31), so the operation
// decides whether the run has ended: once it is terminal, its status, end
// time and error win over anything the runner reported. While it is live,
// the runner's newest report decides, since the runner is what runs it; a
// run no runner reported yet is `pending` (queued) or as its operation says.
// The detail is the runner's newest recorded one, or, before it reported
// any, the jobs its pinned definition declares, none of them started.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CLOUD_PIPELINE_RUN_EVENTS,
  PipelineRunOwnerSchema,
  WORKER_PIPELINE_ERROR_MAX_LENGTH,
  WorkerPipelineArtifactSchema,
  WorkerPipelineExecutionDetailSchema,
  WorkerPipelineExecutionEventsItemSchema,
  WorkerPipelineExecutionViewSchema,
  isTerminalOperationStatus,
  type OperationStatus,
  type WorkerPipelineArtifact,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
  type WorkerPipelineExecutionStatus,
  type WorkerPipelineExecutionView,
  type WorkerPipelineJobDetail,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  getJobOrder,
  normalizeNeeds,
  parsePipelineText,
} from '@canopy/pipeline-interop';
import { runOwnerOf } from './cloud-run-owner-policy';
import { cloudRunChildStartOf } from './cloud-run-child-start';
import {
  CloudRunAgentChatSchema,
  cloudRunInitiation,
} from './cloud-run-agent-chat';
import type {
  WebCoreExecutionEventRecord,
  WebCoreOperationView,
} from './run-records';

/** A run operation's status, as an execution's. */
export const CLOUD_RUN_EXECUTION_STATUS: Readonly<
  Record<OperationStatus, WorkerPipelineExecutionStatus>
> = {
  queued: 'pending',
  running: 'running',
  paused: 'paused',
  completed: 'success',
  failed: 'failure',
  cancelled: 'cancelled',
};

/** What the projection reads of a run's accepted start (`cloud-run-service.ts`). */
const RunStartSchema = z.object({
  definitionId: z.string().min(1).max(512),
  source: z.enum(['shared', 'curated', 'project', 'user']),
  eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS),
  /** A plan or task run's pinned text, which a rerun starts from again (CAN-6327). */
  event: z.object({ name: z.enum(['plan_ready', 'task_ready']) }).optional(),
  document: z.string(),
  scheduleId: z.string().min(1).max(512).optional(),
  rerunSourceId: z.string().min(1).max(512).optional(),
  agentOrigin: CloudRunAgentChatSchema.optional(),
  callerChat: CloudRunAgentChatSchema.optional(),
  /** Runs recorded before CAN-6672 are global and name no location. */
  runScope: z.enum(['global', 'directory', 'worktree']).optional(),
  location: z
    .object({
      projectId: z.string().min(1).max(512),
      worktreeId: z.string().min(1).max(512).optional(),
    })
    .optional(),
});
type RunStart = z.output<typeof RunStartSchema>;

export function cloudRunStartOf(run: WebCoreOperationView): RunStart | null {
  const parsed = RunStartSchema.safeParse(run.startParams);
  return parsed.success ? parsed.data : null;
}

/** Parsed definitions by content hash, so a list parses each once. */
const parsedDocuments = new Map<
  string,
  { readonly name: string; readonly jobs: WorkerPipelineJobDetail[] } | null
>();
const PARSED_DOCUMENTS_MAX = 256;

function documentOf(
  run: WebCoreOperationView,
  start: RunStart,
): { readonly name: string; readonly jobs: WorkerPipelineJobDetail[] } | null {
  const key = run.definition?.contentHash ?? run.record.operationId;
  const cached = parsedDocuments.get(key);
  if (cached !== undefined) return cached;
  let parsed: {
    readonly name: string;
    readonly jobs: WorkerPipelineJobDetail[];
  } | null;
  try {
    const pipeline = parsePipelineText(start.document);
    parsed = {
      name: pipeline.name.slice(0, 512),
      jobs: getJobOrder(pipeline).flatMap((jobId) => {
        const job = pipeline.jobs[jobId];
        if (job === undefined) return [];
        return [
          {
            jobId,
            name: (job.name ?? jobId).slice(0, 512),
            kind: job.strategy?.matrix === undefined ? 'single' : 'matrix',
            status: 'pending',
            conclusion: null,
            outcome: null,
            needs: normalizeNeeds(job.needs),
            expansion:
              job.strategy?.matrix === undefined ? 'expanded' : 'pending',
            expansionError: null,
            startedAt: null,
            completedAt: null,
            maxParallel: null,
            variants: [],
          },
        ];
      }),
    };
  } catch {
    parsed = null;
  }
  if (parsedDocuments.size >= PARSED_DOCUMENTS_MAX) parsedDocuments.clear();
  parsedDocuments.set(key, parsed);
  return parsed;
}

const ReportedExecutionSchema = z.union([
  z.object({ item: WorkerPipelineExecutionEventsItemSchema }),
  z.object({ view: WorkerPipelineExecutionViewSchema }),
]);

/**
 * The run as a recorded `execution`, `refresh` or `detail` event reports it,
 * or as one about to be recorded does.
 */
export function reportedView(
  event: Pick<WebCoreExecutionEventRecord, 'payload'> | null,
): WorkerPipelineExecutionView | null {
  if (event === null) return null;
  const parsed = ReportedExecutionSchema.safeParse(event.payload);
  if (!parsed.success) return null;
  if ('view' in parsed.data) return parsed.data.view;
  return parsed.data.item.kind === 'execution'
    ? { execution: parsed.data.item.execution }
    : null;
}

/**
 * The run's summary: its operation's identity and pin, with the runner's
 * report while the operation is live.
 */
export function cloudRunExecution(
  run: WebCoreOperationView,
  reported: WorkerPipelineExecution | null,
  /**
   * `history`: the report as it was, for a recorded item replayed in order.
   * `live`: the report is the attached runner's answer just now.
   */
  options: { readonly history?: true; readonly live?: true } = {},
): WorkerPipelineExecution {
  const { record } = run;
  const start = cloudRunStartOf(run);
  // A child workflow's run names its own workflow, place and parent (CAN-6868).
  // A delegated child's full start carries the same child fields.
  const child = cloudRunChildStartOf(run);
  const ended =
    options.history !== true && isTerminalOperationStatus(record.status);
  // The supervisor records a pause it decided (a lost host, a lost owner, a
  // spent budget, a released checkout) and moves the record back to running
  // before it resumes the run (CAN-6919). A paused record therefore wins over
  // a stored report that isn't paused: that report came from a runner that
  // is gone. An attached runner's answer just now is the run's state.
  const supervisorPaused =
    options.history !== true &&
    options.live !== true &&
    record.status === 'paused' &&
    reported !== null &&
    reported.status !== 'paused';
  const live = ended || supervisorPaused ? null : reported;
  const status =
    live === null ? CLOUD_RUN_EXECUTION_STATUS[record.status] : live.status;
  const owner = PipelineRunOwnerSchema.safeParse(runOwnerOf(record.owner));
  // An ended run's own error, else the last one its runner reported.
  const error = ended
    ? (record.error?.message ?? reported?.error ?? null)
    : (live?.error ?? record.error?.message ?? null);
  return {
    executionId: record.operationId,
    pipelineId: child?.pipelineId ?? start?.definitionId ?? record.operationId,
    name:
      reported?.name ??
      (start === null ? null : documentOf(run, start)?.name) ??
      child?.pipelineId ??
      start?.definitionId ??
      'Workflow',
    status,
    runScope: start?.runScope ?? child?.runScope ?? 'global',
    definitionSource: start?.source ?? 'inline',
    owner: owner.success ? owner.data : null,
    // The project a folder or worktree run executes in, as desktop names a
    // run's project (CAN-6672).
    workspaceId:
      start?.location?.projectId ?? child?.location?.projectId ?? null,
    worktreeId:
      start?.location?.worktreeId ?? child?.location?.worktreeId ?? null,
    parentExecutionId: child?.child.parentExecutionId ?? null,
    startedAt: record.createdAt,
    completedAt: ended
      ? (record.completedAt ?? record.updatedAt)
      : (live?.completedAt ?? null),
    pendingPauseCount: status === 'paused' ? (live?.pendingPauseCount ?? 0) : 0,
    ...(status === 'paused' && live?.statusReasonKinds !== undefined
      ? { statusReasonKinds: live.statusReasonKinds }
      : {}),
    error:
      error === null ? null : error.slice(0, WORKER_PIPELINE_ERROR_MAX_LENGTH),
  };
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/** A job of a run that ended before its runner reported it. */
function unreported(
  job: WorkerPipelineJobDetail,
  status: OperationStatus,
): WorkerPipelineJobDetail {
  if (!isTerminalOperationStatus(status)) return job;
  const ended = status === 'cancelled' ? 'cancelled' : 'skipped';
  return { ...job, status: ended, conclusion: ended, outcome: ended };
}

/**
 * The run's detail: the runner's newest one, else the jobs its definition
 * declares. The artifacts are the runner's and every report the run stored,
 * so a report stays readable after the runner is gone. The revision covers
 * the summary it is served with.
 */
export function cloudRunDetail(
  run: WebCoreOperationView,
  execution: WorkerPipelineExecution,
  reported: WorkerPipelineExecutionDetail | null,
  stored: readonly WorkerPipelineArtifact[],
): WorkerPipelineExecutionDetail {
  const start = cloudRunStartOf(run);
  const artifactKey = (artifact: WorkerPipelineArtifact): string =>
    `${artifact.kind}\u0000${artifact.jobId ?? ''}\u0000${artifact.stepId ?? ''}`;
  const artifacts = new Map<string, WorkerPipelineArtifact>();
  for (const artifact of [...(reported?.artifacts ?? []), ...stored])
    if (WorkerPipelineArtifactSchema.safeParse(artifact).success)
      artifacts.set(artifactKey(artifact), artifact);
  const { revision: _reportedRevision, ...base } = reported ?? {
    revision: '',
    definition: { contentHash: null, revision: null, packageDigest: null },
    initiation: {
      ...cloudRunInitiation(start),
      hook: null,
      event: start?.eventName ?? null,
      rerunSourceId: start?.rerunSourceId ?? null,
      parentStep: null,
    },
    rerun: {
      inputsPersisted: true,
      planReadyText: start?.event?.name === 'plan_ready',
      taskReadyText: start?.event?.name === 'task_ready',
    },
    hidden: false,
    pausedAt: null,
    pausedMs: 0,
    plan: null,
    artifacts: [],
    jobs:
      (start === null ? null : documentOf(run, start))?.jobs.map((job) =>
        unreported(job, run.record.status),
      ) ?? [],
    pendingPauses: [],
    statusReasons: [],
  };
  const detail: Omit<WorkerPipelineExecutionDetail, 'revision'> = {
    ...base,
    // The agent chat the web core recorded started the run, whatever the
    // runner's launch says (CAN-6339).
    ...(start?.agentOrigin === undefined && start?.callerChat === undefined
      ? {}
      : { initiation: { ...base.initiation, ...cloudRunInitiation(start) } }),
    // The pin the web core recorded is the run's, whatever the runner says.
    definition: {
      contentHash: run.definition?.contentHash ?? null,
      revision: null,
      packageDigest: run.definition?.packageDigest ?? null,
    },
    artifacts: [...artifacts.values()],
    // A run that ended keeps no pending pause.
    ...(execution.status === 'paused'
      ? {}
      : { pendingPauses: [], statusReasons: [] }),
  };
  return WorkerPipelineExecutionDetailSchema.parse({
    ...detail,
    revision: digest({ execution, detail }),
  });
}
