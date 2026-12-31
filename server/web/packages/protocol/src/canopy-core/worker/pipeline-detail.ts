import { z } from 'zod';

import { CanopyJsonValueSchema } from '../errors';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);

export const WORKER_PIPELINE_DETAIL_NAME_MAX_LENGTH = 512;
export const WORKER_PIPELINE_DETAIL_MODEL_MAX_LENGTH = 512;
export const WORKER_PIPELINE_DETAIL_ITEMS_MAX = 1024;
export const WORKER_PIPELINE_DETAIL_PAUSES_MAX = 256;
export const WORKER_PIPELINE_PAUSE_REQUESTS_MAX_BYTES = 256 * 1024;
export const WORKER_PIPELINE_MATRIX_VALUES_MAX_BYTES = 16 * 1024;

export const WORKER_PIPELINE_JOB_STATUSES = [
  'pending',
  'queued',
  'waiting_for_capacity',
  'running',
  'restarting',
  'paused',
  'success',
  'failure',
  'cancelled',
  'skipped',
] as const;

export const WORKER_PIPELINE_STEP_STATUSES = [
  'pending',
  'waiting_for_capacity',
  'running',
  'paused',
  'success',
  'failure',
  'cancelled',
  'skipped',
] as const;

export const WORKER_PIPELINE_STEP_CONCLUSIONS = [
  'success',
  'failure',
  'cancelled',
  'skipped',
] as const;

export const WORKER_PIPELINE_STATUS_REASON_KINDS = [
  'provider_sign_in',
  'app_shutdown',
  'owner_lost',
  'host_rollover',
  'core_lost',
  'input_required',
  'action_paused',
  'provider_authentication_required',
  'provider_usage_limit',
  'provider_temporarily_unavailable',
] as const;

export const WORKER_PIPELINE_STATUS_REASON_CODES = [
  'provider_sign_in',
  'app_shutdown',
  'owner_lost',
  'host_rollover',
  'core_lost',
  'input_requested',
  'action_requested_pause',
  'authentication_failed',
  'unauthorized',
  'oauth_organization_forbidden',
  'http_401',
  'rate_limit',
  'usage_limit_exceeded',
  'credits_depleted',
  'http_429',
  'model_capacity',
  'server_overloaded',
  'internal_server_error',
  'http_5xx',
  'connection_failed',
  'stream_disconnected',
  'provider_timeout',
] as const;

export const WORKER_PIPELINE_AGENT_PROVIDERS = [
  'antigravity',
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
] as const;

export const WORKER_PIPELINE_AGENT_HARNESSES = [
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
] as const;

export const WORKER_PIPELINE_TRIGGER_EVENTS = [
  'dispatch',
  'plan_ready',
  'task_ready',
  'workflow',
] as const;

const conclusion = z.enum(WORKER_PIPELINE_STEP_CONCLUSIONS).nullable();

export const WorkerPipelineStepAgentSchema = z.strictObject({
  provider: z.enum(WORKER_PIPELINE_AGENT_PROVIDERS).nullable(),
  harness: z.enum(WORKER_PIPELINE_AGENT_HARNESSES).nullable(),
  model: z.string().max(WORKER_PIPELINE_DETAIL_MODEL_MAX_LENGTH).nullable(),
});

export const WorkerPipelineStepDetailSchema = z.strictObject({
  stepId: id,
  name: z.string().max(WORKER_PIPELINE_DETAIL_NAME_MAX_LENGTH),
  status: z.enum(WORKER_PIPELINE_STEP_STATUSES),
  conclusion,
  outcome: conclusion,
  startedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().max(4096).nullable(),
  recoveryCount: count,
  childExecutionId: id.nullable(),
  agent: WorkerPipelineStepAgentSchema.nullable(),
});

export const WorkerPipelineVariantDetailSchema = z.strictObject({
  jobId: id,
  name: z.string().max(WORKER_PIPELINE_DETAIL_NAME_MAX_LENGTH),
  status: z.enum(WORKER_PIPELINE_JOB_STATUSES),
  conclusion,
  outcome: conclusion,
  startedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  attempt: count,
  iteration: z.number().int().min(1),
  matrix: z.record(z.string().max(256), CanopyJsonValueSchema).nullable(),
  steps: z
    .array(WorkerPipelineStepDetailSchema)
    .max(WORKER_PIPELINE_DETAIL_ITEMS_MAX),
});

export const WorkerPipelineJobDetailSchema = z.strictObject({
  jobId: id,
  name: z.string().max(WORKER_PIPELINE_DETAIL_NAME_MAX_LENGTH),
  kind: z.enum(['single', 'matrix']),
  status: z.enum(WORKER_PIPELINE_JOB_STATUSES),
  conclusion,
  outcome: conclusion,
  needs: z.array(id).max(WORKER_PIPELINE_DETAIL_ITEMS_MAX),
  expansion: z.enum(['pending', 'expanded', 'failure']),
  expansionError: z.string().max(4096).nullable(),
  startedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  maxParallel: z.number().int().min(1).nullable(),
  variants: z
    .array(WorkerPipelineVariantDetailSchema)
    .max(WORKER_PIPELINE_DETAIL_ITEMS_MAX),
});

export const WorkerPipelinePauseFieldSchema = z.strictObject({
  key: z.string().min(1).max(256),
  label: z.string().max(4096),
  type: z.enum(['string', 'boolean', 'number', 'choice']),
  description: z.string().max(16_384).optional(),
  required: z.boolean().optional(),
  default: z
    .union([z.string().max(65_536), z.number(), z.boolean()])
    .optional(),
  options: z.array(z.string().max(4096)).max(1024).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  multiline: z.boolean().optional(),
});

export const WorkerPipelinePauseRequestSchema = z.strictObject({
  title: z.string().max(4096).optional(),
  message: z.string().max(65_536).optional(),
  fields: z.array(WorkerPipelinePauseFieldSchema).max(256),
});

export const WorkerPipelinePauseDetailSchema = z.strictObject({
  id,
  kind: z.enum(['input', 'action']),
  jobId: id,
  logicalJobId: id,
  stepId: id,
  attempt: count,
  iteration: count,
  detectedAt: timestamp,
  request: WorkerPipelinePauseRequestSchema.optional(),
  requestUnavailableReason: z.literal('too_large').optional(),
});

export const WorkerPipelineStatusReasonSchema = z.strictObject({
  id,
  kind: z.enum(WORKER_PIPELINE_STATUS_REASON_KINDS),
  code: z.enum(WORKER_PIPELINE_STATUS_REASON_CODES),
  provider: z.enum(WORKER_PIPELINE_AGENT_PROVIDERS).optional(),
  harness: z.enum(WORKER_PIPELINE_AGENT_HARNESSES).optional(),
  accountScope: z.enum(['native', 'ai_credits', 'local']).optional(),
  model: z.string().max(WORKER_PIPELINE_DETAIL_MODEL_MAX_LENGTH).optional(),
  detectedAt: timestamp,
  resetsAt: timestamp.optional(),
  autoResumeSuppressed: z.literal(true).optional(),
  source: z.strictObject({
    jobId: id,
    stepId: id,
    attempt: count,
    iteration: count,
    childExecutionId: id.optional(),
    childReasonId: id.optional(),
  }),
});

export const WorkerPipelineArtifactSchema = z.strictObject({
  kind: z.enum(['report', 'report_json']),
  jobId: id.nullable(),
  stepId: id.nullable(),
});

const chatAddress = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
});

export const WorkerPipelineInitiatorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('hook') }),
  z.strictObject({ kind: z.literal('portal') }),
  z.strictObject({
    kind: z.literal('automation'),
    automationId: id,
    automationName: z.string().max(512).optional(),
  }),
  z.strictObject({
    kind: z.literal('app_advisor'),
    chat: chatAddress.optional(),
  }),
  z.strictObject({ kind: z.literal('agent'), chat: chatAddress }),
]);

export const WorkerPipelineHookTriggerSchema = z.strictObject({
  hookKey: z.string().min(1).max(2048),
  hookLabel: z.string().max(512),
  triggerName: z.string().min(1).max(256),
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: id.optional(),
  repoName: z.string().max(512).optional(),
  actionIndex: count,
  triggeredAt: timestamp,
});

export const WorkerPipelineExecutionDetailSchema = z.strictObject({
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  definition: z.strictObject({
    contentHash: z.string().min(1).max(512).nullable(),
    revision: count.nullable(),
    packageDigest: z.string().min(1).max(512).nullable(),
  }),
  initiation: z.strictObject({
    source: z.enum([
      'user',
      'hook',
      'automation',
      'app_advisor',
      'portal',
      'unknown',
    ]),
    initiator: WorkerPipelineInitiatorSchema.nullable(),
    hook: WorkerPipelineHookTriggerSchema.nullable(),
    event: z.enum(WORKER_PIPELINE_TRIGGER_EVENTS).nullable(),
    rerunSourceId: id.nullable(),
    parentStep: z
      .strictObject({ stepId: id, attempt: count, iteration: count })
      .nullable(),
  }),
  rerun: z.strictObject({
    inputsPersisted: z.boolean(),
    planReadyText: z.boolean(),
    taskReadyText: z.boolean(),
  }),
  hidden: z.boolean(),
  pausedAt: timestamp.nullable(),
  pausedMs: count,
  plan: z
    .strictObject({
      planId: id.nullable(),
      saved: z.boolean(),
      modified: z.boolean(),
    })
    .nullable(),
  artifacts: z
    .array(WorkerPipelineArtifactSchema)
    .max(WORKER_PIPELINE_DETAIL_ITEMS_MAX),
  jobs: z
    .array(WorkerPipelineJobDetailSchema)
    .max(WORKER_PIPELINE_DETAIL_ITEMS_MAX),
  pendingPauses: z
    .array(WorkerPipelinePauseDetailSchema)
    .max(WORKER_PIPELINE_DETAIL_PAUSES_MAX),
  statusReasons: z
    .array(WorkerPipelineStatusReasonSchema)
    .max(WORKER_PIPELINE_DETAIL_PAUSES_MAX),
});

export type WorkerPipelineExecutionDetail = z.output<
  typeof WorkerPipelineExecutionDetailSchema
>;
export type WorkerPipelineJobDetail = z.output<
  typeof WorkerPipelineJobDetailSchema
>;
export type WorkerPipelineVariantDetail = z.output<
  typeof WorkerPipelineVariantDetailSchema
>;
export type WorkerPipelineStepDetail = z.output<
  typeof WorkerPipelineStepDetailSchema
>;
export type WorkerPipelinePauseDetail = z.output<
  typeof WorkerPipelinePauseDetailSchema
>;
export type WorkerPipelinePauseRequest = z.output<
  typeof WorkerPipelinePauseRequestSchema
>;
export type WorkerPipelineStatusReason = z.output<
  typeof WorkerPipelineStatusReasonSchema
>;
export type WorkerPipelineArtifact = z.output<
  typeof WorkerPipelineArtifactSchema
>;
