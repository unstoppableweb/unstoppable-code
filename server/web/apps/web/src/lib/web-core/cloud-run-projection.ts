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

const RunStartSchema = z.object({
  definitionId: z.string().min(1).max(512),
  source: z.enum(['shared', 'curated', 'project', 'user']),
  eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS),
  event: z.object({ name: z.enum(['plan_ready', 'task_ready']) }).optional(),
  document: z.string(),
  scheduleId: z.string().min(1).max(512).optional(),
  rerunSourceId: z.string().min(1).max(512).optional(),
  agentOrigin: CloudRunAgentChatSchema.optional(),
  callerChat: CloudRunAgentChatSchema.optional(),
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

export function cloudRunExecution(
  run: WebCoreOperationView,
  reported: WorkerPipelineExecution | null,
  options: { readonly history?: true; readonly live?: true } = {},
): WorkerPipelineExecution {
  const { record } = run;
  const start = cloudRunStartOf(run);
  const child = cloudRunChildStartOf(run);
  const ended =
    options.history !== true && isTerminalOperationStatus(record.status);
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

function unreported(
  job: WorkerPipelineJobDetail,
  status: OperationStatus,
): WorkerPipelineJobDetail {
  if (!isTerminalOperationStatus(status)) return job;
  const ended = status === 'cancelled' ? 'cancelled' : 'skipped';
  return { ...job, status: ended, conclusion: ended, outcome: ended };
}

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
    ...(start?.agentOrigin === undefined && start?.callerChat === undefined
      ? {}
      : { initiation: { ...base.initiation, ...cloudRunInitiation(start) } }),
    definition: {
      contentHash: run.definition?.contentHash ?? null,
      revision: null,
      packageDigest: run.definition?.packageDigest ?? null,
    },
    artifacts: [...artifacts.values()],
    ...(execution.status === 'paused'
      ? {}
      : { pendingPauses: [], statusReasons: [] }),
  };
  return WorkerPipelineExecutionDetailSchema.parse({
    ...detail,
    revision: digest({ execution, detail }),
  });
}
