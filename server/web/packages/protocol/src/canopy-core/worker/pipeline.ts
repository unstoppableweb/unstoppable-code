import { z } from 'zod';
import { WorkerPipelineSurvivalAssessmentSchema } from '../pipeline-native-routing';
import {
  ExecutionSecretBindingsSchema,
  WORKER_EXECUTION_SECRET_ERROR_CODES,
} from './execution-secrets';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { boundedRecord } from '../bounded-record';
import { workerPipelineAnswersSchema } from '../pipeline-answers';
import { SIDEBAR_ITEM_GROUP_COLORS } from '../sidebar-values';
import {
  PIPELINE_DEFINITION_SOURCES,
  PipelineRunOwnerSchema,
} from '../pipeline-values';
import {
  WORKER_PIPELINE_HOST_TEXT_MAX,
  WorkerPipelineChatAddressSchema,
  WorkerPipelineChatSendRecordSchema,
  WorkerPipelineHostAttachmentsSchema,
  WorkerPipelineSendHostPathsSchema,
  WorkerPipelinePromptReferenceSchema,
  WorkerPipelineSendSettingsSchema,
} from './pipeline-host-values';
import {
  WORKER_PIPELINE_OWNER_REQUEST_MEMBERS,
  WORKER_PIPELINE_RESERVED_EXECUTION_ID_PREFIX,
  WorkerPipelineOwnerResultSchema,
} from './pipeline-owner-requests';
import {
  WORKER_PIPELINE_STATUS_REASON_KINDS,
  WorkerPipelineExecutionDetailSchema,
} from './pipeline-detail';
import { WorkerPipelinePortableLaunchSchema } from './pipeline-portable-launch';
import {
  ReviewPublishApprovalFactsSchema,
  ReviewPublishPayloadSchema,
  ReviewPublishPullRequestSchema,
  ReviewPublishReviewedHeadSchema,
} from '../core/pullRequest/review-publish';

export const WORKER_PIPELINE_GRANTS = {
  read: 'worker.pipeline.read',
  write: 'worker.pipeline.write',
  host: 'worker.pipeline.host',
} as const;

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const runId = id.refine(
  (value) => !value.startsWith(WORKER_PIPELINE_RESERVED_EXECUTION_ID_PREFIX),
  'The core: prefix is reserved for owner scopes.',
);

export const WORKER_PIPELINE_EXECUTION_STATUSES = [
  'pending',
  'running',
  'paused',
  'success',
  'failure',
  'cancelled',
] as const;

export const WORKER_PIPELINE_TERMINAL_STATUSES = [
  'success',
  'failure',
  'cancelled',
] as const;

export const WORKER_PIPELINE_RUN_SCOPES = [
  'global',
  'directory',
  'worktree',
] as const;

export const WORKER_PIPELINE_DEFINITION_SOURCES = [
  ...PIPELINE_DEFINITION_SOURCES,
  'inline',
] as const;

export const WORKER_PIPELINE_INITIATION_SOURCES = [
  'user',
  'hook',
  'automation',
  'app_advisor',
  'portal',
  'unknown',
] as const;

export const WORKER_PIPELINE_ERROR_MAX_LENGTH = 4096;
export const WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH = 16_384;
export const WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH = 256;
export const WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH = 4096;

export const WorkerPipelineExecutionSchema = z.strictObject({
  executionId: id,
  pipelineId: id,
  name: z.string().max(512),
  status: z.enum(WORKER_PIPELINE_EXECUTION_STATUSES),
  runScope: z.enum(WORKER_PIPELINE_RUN_SCOPES),
  definitionSource: z.enum(WORKER_PIPELINE_DEFINITION_SOURCES),
  owner: PipelineRunOwnerSchema.nullable(),
  workspaceId: id.nullable(),
  worktreeId: id.nullable(),
  parentExecutionId: id.nullable(),
  startedAt: timestamp,
  completedAt: timestamp.nullable(),
  pendingPauseCount: z.number().int().min(0),
  survival: WorkerPipelineSurvivalAssessmentSchema.optional(),
  statusReasonKinds: z
    .array(z.enum(WORKER_PIPELINE_STATUS_REASON_KINDS))
    .min(1)
    .max(WORKER_PIPELINE_STATUS_REASON_KINDS.length)
    .optional(),
  error: z.string().max(WORKER_PIPELINE_ERROR_MAX_LENGTH).nullable(),
});

export const WorkerPipelineExecutionStartParamsSchema = z.strictObject({
  executionId: runId,
  pipelineId: id,
  definitionSource: z.enum(WORKER_PIPELINE_DEFINITION_SOURCES),
  runScope: z.enum(WORKER_PIPELINE_RUN_SCOPES),
  workspaceId: id.nullable(),
  worktreeId: id.nullable(),
  owner: PipelineRunOwnerSchema,
  initiationSource: z.enum(WORKER_PIPELINE_INITIATION_SOURCES),
  secrets: ExecutionSecretBindingsSchema.optional(),
  portableLaunch: WorkerPipelinePortableLaunchSchema.optional(),
});

export const WorkerPipelineExecutionResultSchema = z.strictObject({
  execution: WorkerPipelineExecutionSchema,
});

export const WorkerPipelineExecutionGetParamsSchema = z.strictObject({
  executionId: id,
  detail: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerPipelineExecutionViewSchema = z.strictObject({
  execution: WorkerPipelineExecutionSchema,
  detail: WorkerPipelineExecutionDetailSchema.optional(),
});

export const WorkerPipelineExecutionGetResultSchema =
  WorkerPipelineExecutionViewSchema;

export const WORKER_PIPELINE_LIST_LIMIT_MAX = 100;
export const WORKER_PIPELINE_LIST_LIMIT_DEFAULT = 50;

export const WorkerPipelineExecutionListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.pick({
    workspaceId: true,
    worktreeId: true,
    targetId: true,
  }).optional(),
  owner: PipelineRunOwnerSchema.optional(),
  pipelineId: id.optional(),
  runScopes: z
    .array(z.enum(WORKER_PIPELINE_RUN_SCOPES))
    .min(1)
    .max(WORKER_PIPELINE_RUN_SCOPES.length)
    .optional(),
  statuses: z
    .array(z.enum(WORKER_PIPELINE_EXECUTION_STATUSES))
    .min(1)
    .max(WORKER_PIPELINE_EXECUTION_STATUSES.length)
    .optional(),
  detail: z.literal(true).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.number().int().min(1).max(WORKER_PIPELINE_LIST_LIMIT_MAX).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerPipelineExecutionListResultSchema = z.strictObject({
  executions: z
    .array(WorkerPipelineExecutionViewSchema)
    .max(WORKER_PIPELINE_LIST_LIMIT_MAX),
  nextCursor: z.string().min(1).max(2048).nullable(),
});

export const WORKER_PIPELINE_CANCEL_MODES = ['finalize', 'drain'] as const;

export const WorkerPipelineExecutionCancelParamsSchema = z.strictObject({
  executionId: id,
  mode: z.enum(WORKER_PIPELINE_CANCEL_MODES).optional(),
});

export const WorkerPipelineExecutionEventsParamsSchema = z.strictObject({
  executionId: id,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerPipelineExecutionEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const WorkerPipelineExecutionEventsItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('execution'),
      event: z.string().min(1).max(128),
      execution: WorkerPipelineExecutionSchema,
    }),
    z.strictObject({
      kind: z.literal('output'),
      jobId: id,
      stepId: id,
      attempt: z.number().int().min(0).optional(),
      iteration: z.number().int().min(1).optional(),
      stream: z.enum(['stdout', 'stderr']),
      text: z.string().max(WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH),
      truncated: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal('gap'),
      droppedOutputItems: z.number().int().min(1),
    }),
    z.strictObject({
      kind: z.literal('notification'),
      stepId: id,
      title: z.string().max(WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH),
      body: z.string().max(WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH),
    }),
    z.strictObject({
      kind: z.literal('child'),
      event: z.string().min(1).max(128),
      execution: WorkerPipelineExecutionSchema.refine(
        (execution) => execution.parentExecutionId !== null,
        {
          path: ['parentExecutionId'],
          message: 'A child names the execution that started it.',
        },
      ),
    }),
  ],
);

export const PIPELINE_SANDBOX_WORKER_ERROR_CODES = {
  invalid_sandbox_state: 'worker.pipeline.invalidSandboxState',
  sandbox_state_unavailable: 'worker.pipeline.sandboxStateUnavailable',
  unsafe_sandbox_path: 'worker.pipeline.unsafeSandboxPath',
  sandbox_worktree_required: 'worker.pipeline.sandboxWorktreeRequired',
} as const;

export type PipelineSandboxErrorCode =
  keyof typeof PIPELINE_SANDBOX_WORKER_ERROR_CODES;

export function isPipelineSandboxErrorCode(
  code: unknown,
): code is PipelineSandboxErrorCode {
  return (
    typeof code === 'string' &&
    Object.prototype.hasOwnProperty.call(
      PIPELINE_SANDBOX_WORKER_ERROR_CODES,
      code,
    )
  );
}

export function pipelineSandboxErrorCodeFromWorker(
  code: unknown,
): PipelineSandboxErrorCode | undefined {
  for (const candidate of Object.keys(PIPELINE_SANDBOX_WORKER_ERROR_CODES)) {
    if (
      isPipelineSandboxErrorCode(candidate) &&
      PIPELINE_SANDBOX_WORKER_ERROR_CODES[candidate] === code
    )
      return candidate;
  }
  return undefined;
}

export const WorkerPipelineExecutionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.launchUnavailable',
        'worker.pipeline.startFailed',
        ...Object.values(PIPELINE_SANDBOX_WORKER_ERROR_CODES),
        'worker.pipeline.launchRefused',
        'worker.pipeline.packageRefused',
        'worker.pipeline.packageUnavailable',
        'worker.pipeline.modelStepsUnsupported',
        'worker.pipeline.hostUnavailable',
        'worker.pipeline.hostLost',
        'worker.pipeline.ownerUnavailable',
        ...WORKER_EXECUTION_SECRET_ERROR_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WorkerPipelineExecutionCancelErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.drainTimedOut',
        'worker.pipeline.hostUnavailable',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WorkerPipelineExecutionQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.hostUnavailable',
        'worker.pipeline.hostLost',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerPipelineExecutionListErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.invalidCursor',
        'worker.pipeline.targetUnavailable',
        'worker.pipeline.hostUnavailable',
        'worker.pipeline.hostLost',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerPipelineExecutionEventsErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.hostUnavailable',
        'worker.pipeline.hostLost',
        'worker.pipeline.snapshotRequired',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerPipelineExecutionEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: WorkerPipelineExecutionEventsErrorSchema.nullable(),
  });

const requestId = id;
const statusReasonId = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );

export {
  WORKER_PIPELINE_PAUSE_ANSWER_MAX_LENGTH,
  WORKER_PIPELINE_PAUSE_ANSWERS_MAX_ENTRIES,
} from '../pipeline-answers';

export const WorkerPipelinePauseResponseSchema = z.strictObject({
  checkpointId: id.optional(),
  jobId: id,
  stepId: id,
  answers: workerPipelineAnswersSchema().optional(),
});

export const WORKER_PIPELINE_CONTROL_SOURCES = [
  'user',
  'automation',
  'portal',
] as const;

export const WorkerPipelineExecutionResumeParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  statusReasonIds: z.array(statusReasonId).min(1).max(256).optional(),
  pauseResponses: z
    .array(WorkerPipelinePauseResponseSchema)
    .min(1)
    .max(256)
    .optional(),
  allowStaleNoop: z.boolean().optional(),
  initiationSource: z.enum(WORKER_PIPELINE_CONTROL_SOURCES),
  persistInitiationSource: z.boolean().optional(),
  secrets: ExecutionSecretBindingsSchema.optional(),
});

export const WORKER_PIPELINE_RETRY_MODES = [
  'failed_only',
  'from_start',
] as const;

export const WorkerPipelineExecutionRetryParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  mode: z.enum(WORKER_PIPELINE_RETRY_MODES),
  newExecutionId: id.optional(),
  initiationSource: z.enum(WORKER_PIPELINE_CONTROL_SOURCES).optional(),
  secrets: ExecutionSecretBindingsSchema.optional(),
});

export const WORKER_PIPELINE_MATRIX_RETRY_MODES = [
  'all',
  'failed',
  'variants',
  'expansion',
] as const;

export const WorkerPipelineMatrixJobRetryParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  jobId: id,
  mode: z.enum(WORKER_PIPELINE_MATRIX_RETRY_MODES),
  variantJobIds: z.array(id).min(1).max(1024).optional(),
  secrets: ExecutionSecretBindingsSchema.optional(),
});

export const WorkerPipelineMatrixVariantCancelParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  jobId: id,
  variantJobId: id,
});

export const WORKER_PIPELINE_CONTROL_OUTCOMES = [
  'started',
  'updated',
  'already_running',
  'stale_noop',
] as const;

export const WorkerPipelineControlResultSchema = z.strictObject({
  outcome: z.enum(WORKER_PIPELINE_CONTROL_OUTCOMES),
  execution: WorkerPipelineExecutionSchema,
});

export const WorkerPipelineControlErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.launchUnavailable',
        'worker.pipeline.controlFailed',
        ...Object.values(PIPELINE_SANDBOX_WORKER_ERROR_CODES),
        'worker.pipeline.launchRefused',
        'worker.pipeline.packageRefused',
        'worker.pipeline.hostUnavailable',
        'worker.pipeline.hostLost',
        'worker.pipeline.ownerUnavailable',
        ...WORKER_EXECUTION_SECRET_ERROR_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  },
);

export const WORKER_PIPELINE_SWEEP_MAX = 10_000;

export const WorkerPipelineRecoverySweepParamsSchema = z.strictObject({
  requestId,
  executionIds: z.array(id).max(WORKER_PIPELINE_SWEEP_MAX),
});

export const WorkerPipelineRecoverySweepResultSchema = z.strictObject({
  failureCount: z.number().int().min(0),
});

export const WorkerPipelineRecoveryCheckpointParamsSchema = z.strictObject({
  requestId,
});

export const WorkerPipelineRecoveryCheckpointResultSchema = z.strictObject({
  checkpointedCount: z.number().int().min(0),
});

export const WorkerPipelineRecoveryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['worker.pipeline.checkpointFailed']).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_PIPELINE_CHECKPOINT_DRAIN_MAX_MS = 3_600_000;

export const WorkerPipelineExecutionCheckpointParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  drainMs: z.number().int().min(0).max(WORKER_PIPELINE_CHECKPOINT_DRAIN_MAX_MS),
});

export const WorkerPipelineExecutionCheckpointErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.checkpointFailed',
        'worker.pipeline.hostUnavailable',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024;

export const WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES = 3 * 1024 * 1024;

const base64 = z
  .string()
  .max(Math.ceil(WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const WorkerPipelineDataArchiveSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z.number().int().min(0).max(WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES),
});

const pipelineDataOf = {
  owner: PipelineRunOwnerSchema,
  pipelineId: id,
};

export const WorkerPipelineDataImportParamsSchema = z.strictObject({
  requestId,
  ...pipelineDataOf,
  archive: WorkerPipelineDataArchiveSchema,
  offset: z.number().int().min(0).max(WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES),
  chunk: base64,
});

export const WorkerPipelineDataImportResultSchema = z.strictObject({
  received: z.number().int().min(0).max(WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES),
  complete: z.boolean(),
});

export const WorkerPipelineDataExportParamsSchema = z.strictObject({
  requestId,
  ...pipelineDataOf,
  snapshot: z
    .strictObject({
      sha256: WorkerPipelineDataArchiveSchema.shape.sha256,
      offset: z
        .number()
        .int()
        .min(0)
        .max(WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES),
    })
    .optional(),
});

export const WorkerPipelineDataExportResultSchema = z.strictObject({
  archive: WorkerPipelineDataArchiveSchema,
  offset: z.number().int().min(0).max(WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES),
  chunk: base64,
  complete: z.boolean(),
});

export const WorkerPipelineDataErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'worker.pipeline.dataBusy',
      'worker.pipeline.dataRefused',
      'worker.pipeline.dataSnapshotGone',
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

export const WorkerPipelineHandoffArchiveSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z
    .number()
    .int()
    .min(0)
    .max(WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES),
});

const handoffOffset = z
  .number()
  .int()
  .min(0)
  .max(WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES);

export const WorkerPipelineExecutionHandoffExportParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  snapshot: z
    .strictObject({
      sha256: WorkerPipelineHandoffArchiveSchema.shape.sha256,
      offset: handoffOffset,
    })
    .optional(),
});

export const WorkerPipelineExecutionHandoffExportResultSchema = z.strictObject({
  archive: WorkerPipelineHandoffArchiveSchema,
  offset: handoffOffset,
  chunk: base64,
  complete: z.boolean(),
});

export const WorkerPipelineExecutionHandoffImportParamsSchema = z.strictObject({
  requestId,
  executionId: id,
  archive: WorkerPipelineHandoffArchiveSchema,
  offset: handoffOffset,
  chunk: base64,
});

export const WorkerPipelineExecutionHandoffImportResultSchema = z.strictObject({
  received: handoffOffset,
  complete: z.boolean(),
});

export const WorkerPipelineHandoffErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.handoffBusy',
        'worker.pipeline.handoffRefused',
        'worker.pipeline.handoffSnapshotGone',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  },
);

export const WORKER_PIPELINE_TRANSCRIPT_MAX_BYTES = 64 * 1024 * 1024;

export const WorkerPipelineTranscriptSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z.number().int().min(0).max(WORKER_PIPELINE_TRANSCRIPT_MAX_BYTES),
});

const transcriptOffset = z
  .number()
  .int()
  .min(0)
  .max(WORKER_PIPELINE_TRANSCRIPT_MAX_BYTES);

export const WorkerPipelineExecutionTranscriptExportParamsSchema =
  z.strictObject({
    requestId,
    executionId: id,
    jobId: id,
    stepId: id,
    snapshot: z
      .strictObject({
        sha256: WorkerPipelineTranscriptSchema.shape.sha256,
        offset: transcriptOffset,
      })
      .optional(),
  });

export const WorkerPipelineExecutionTranscriptExportResultSchema =
  z.strictObject({
    transcript: WorkerPipelineTranscriptSchema,
    offset: transcriptOffset,
    chunk: base64,
    complete: z.boolean(),
  });

export const WorkerPipelineTranscriptErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.pipeline.executionNotFound',
        'worker.pipeline.transcriptNotFound',
        'worker.pipeline.transcriptRefused',
        'worker.pipeline.transcriptSnapshotGone',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_PIPELINE_CAPABILITIES_MAX_BYTES = 64 * 1024 * 1024;

export const WORKER_PIPELINE_CAPABILITY_BUNDLES_MAX = 32;

export const WORKER_PIPELINE_CAPABILITY_BLOBS_MAX = 8192;

const capabilitiesOffset = z
  .number()
  .int()
  .min(0)
  .max(WORKER_PIPELINE_CAPABILITIES_MAX_BYTES);

export const WorkerPipelineCapabilityDeliveryRefSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: capabilitiesOffset,
});

export const WorkerPipelineCapabilityDeliverySchema = z.strictObject({
  version: z.literal(1),
  bundles: z
    .array(
      z.strictObject({
        digest: z.string().regex(/^cb:v1:[A-Za-z0-9_-]{43}$/),
        bundle: z.unknown(),
      }),
    )
    .max(WORKER_PIPELINE_CAPABILITY_BUNDLES_MAX),
  blobs: z
    .array(
      z.strictObject({
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        content: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
      }),
    )
    .max(WORKER_PIPELINE_CAPABILITY_BLOBS_MAX),
});

export const WorkerPipelineCapabilitiesImportParamsSchema = z.strictObject({
  requestId,
  delivery: WorkerPipelineCapabilityDeliveryRefSchema,
  offset: capabilitiesOffset,
  chunk: base64,
});

export const WorkerPipelineCapabilitiesImportResultSchema = z.strictObject({
  received: capabilitiesOffset,
  complete: z.boolean(),
});

export const WorkerPipelineCapabilitiesErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['worker.pipeline.capabilitiesRefused']).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_PIPELINE_HOST_ACTIONS = [
  'move-to-group',
  'create-worktree',
  'create-project-entry',
  'create-bot-entry',
  'send-agent-message',
  'wait-for-agent-reply',
  'github-publish-review',
  'browser-actions',
  'run-pipeline',
] as const;

export const WORKER_PIPELINE_HOST_CHILD_DOCUMENT_MAX = 1_048_576;
export const WORKER_PIPELINE_HOST_CHILD_INPUTS_MAX = 256;

export const WorkerPipelineChildTargetSchema = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('worktree'),
    workspaceId: id,
    worktreeId: id,
  }),
  z.strictObject({
    scope: z.literal('directory'),
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (path) =>
          !path.startsWith('/') &&
          !path.includes('\\') &&
          !/^[A-Za-z]:/.test(path) &&
          !path.split('/').includes('..'),
        'A child folder is a path within the run, never a host path.',
      ),
  }),
  z.strictObject({ scope: z.literal('global') }),
]);
export type WorkerPipelineChildTarget = z.output<
  typeof WorkerPipelineChildTargetSchema
>;

export const WORKER_PIPELINE_HOST_FAILURE_REASONS = [
  'not_found',
  'advisor_access_disabled',
  'owner_context_unavailable',
  'validation_failed',
  'target_not_ready',
  'unsupported_action',
  'authorization_conflict',
  'needs_desktop',
  'needs_host',
  'setup_failed',
  'setup_timed_out',
  'turn_failed',
  'reply_timed_out',
  'no_credits',
  'needs_sign_in',
  'navigation_blocked',
  'action_failed',
  'outcome_unknown',
  'approval_required',
  'upload_refused',
] as const;

export const WORKER_PIPELINE_HOST_PATH_OUTPUTS = [
  'path',
  'setup_log_file',
  'setup_results_file',
  'reply_file',
  'screenshots_dir',
] as const;

export const WORKER_PIPELINE_HOST_PATH_OUTPUTS_BY_ACTION: Readonly<
  Partial<
    Record<
      (typeof WORKER_PIPELINE_HOST_ACTIONS)[number],
      readonly (typeof WORKER_PIPELINE_HOST_PATH_OUTPUTS)[number][]
    >
  >
> = Object.freeze({
  'create-worktree': ['path', 'setup_log_file', 'setup_results_file'],
  'wait-for-agent-reply': ['reply_file'],
  'browser-actions': ['screenshots_dir'],
});

export const WORKER_PIPELINE_HOST_FILES_MAX = 16;
export const WORKER_PIPELINE_HOST_FILE_TEXT_MAX = 256 * 1024;

export const WORKER_PIPELINE_HOST_FILE_NAME_PATTERN =
  /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;

export const WorkerPipelineHostFileSchema = z.strictObject({
  output: z
    .enum(['setup_log_file', 'setup_results_file', 'reply_file'])
    .optional(),
  name: z.string().regex(WORKER_PIPELINE_HOST_FILE_NAME_PATTERN),
  text: z.string().max(WORKER_PIPELINE_HOST_FILE_TEXT_MAX),
});

const hostFiles = z
  .array(WorkerPipelineHostFileSchema)
  .min(1)
  .max(WORKER_PIPELINE_HOST_FILES_MAX)
  .refine(
    (files) => new Set(files.map((file) => file.name)).size === files.length,
    'Each file needs its own name.',
  )
  .refine((files) => {
    const outputs = files.flatMap((file) =>
      file.output === undefined ? [] : [file.output],
    );
    return new Set(outputs).size === outputs.length;
  }, 'Each output names one file.');

const hostRequestId = z.string().min(1).max(3072);
const name = z.string().min(1).max(20_000);

export const WORKER_PIPELINE_HOST_OUTPUTS_MAX_ENTRIES = 64;
const hostOutputs = boundedRecord(
  z.record(
    z
      .string()
      .min(1)
      .max(128)
      .regex(
        /^(?!(?:path|setup_log_file|setup_results_file|reply_file|screenshots_dir)$)/,
        {
          message: 'Host paths never cross this boundary.',
        },
      ),
    z.string().max(20_000),
  ),
  WORKER_PIPELINE_HOST_OUTPUTS_MAX_ENTRIES,
  'Too many outputs.',
);

function pathCount(paths: readonly unknown[] | undefined): number | undefined {
  return paths?.length ? paths.length : undefined;
}

export const WorkerPipelineHostActionRequestSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('move-to-group'),
      task: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('project'),
          projectId: id,
          taskId: id,
        }),
        z.strictObject({ kind: z.literal('bot'), botId: id, taskId: id }),
      ]),
      target: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('name'),
          name,
          color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
        }),
        z.strictObject({ kind: z.literal('id'), groupId: id }),
        z.strictObject({ kind: z.literal('remove') }),
      ]),
    }),
    z.strictObject({
      action: z.literal('create-worktree'),
      projectId: id,
      branch: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('default') }),
        z.strictObject({ kind: z.literal('new'), name }),
        z.strictObject({ kind: z.literal('existing'), name }),
      ]),
      baseBranch: name.optional(),
      baseTaskId: id.optional(),
      repair: z.boolean(),
      restoreClaudeMd: z.boolean().optional(),
      setup: z.enum(['skip', 'run', 'run_and_wait']),
      group: name.optional(),
    }),
    z.strictObject({
      action: z.literal('create-project-entry'),
      projectId: id,
      title: z.string().min(1).max(200).optional(),
      group: name.optional(),
    }),
    z.strictObject({
      action: z.literal('create-bot-entry'),
      botId: id,
      title: z.string().min(1).max(200).optional(),
      group: name.optional(),
    }),
    z
      .strictObject({
        action: z.literal('send-agent-message'),
        target: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('project'),
            projectId: id,
            taskId: id,
            chatId: id.optional(),
          }),
          z.strictObject({
            kind: z.literal('bot'),
            botId: id,
            taskId: id,
            chatId: id.optional(),
          }),
        ]),
        text: z.string().min(1).max(WORKER_PIPELINE_HOST_TEXT_MAX),
        mode: z.enum(['queue', 'steer']),
        settings: WorkerPipelineSendSettingsSchema,
        textReferences: z
          .array(WorkerPipelinePromptReferenceSchema)
          .max(1024)
          .optional(),
        attachmentCount: z.number().int().min(1).max(1024).optional(),
        attachmentFiles: WorkerPipelineHostAttachmentsSchema.optional(),
        attachmentPathCount: z.number().int().min(1).max(1024).optional(),
        attachmentPromptContextCount: z
          .number()
          .int()
          .min(1)
          .max(1024)
          .optional(),
        fileReferenceCount: z.number().int().min(1).max(1024).optional(),
        hostPaths: WorkerPipelineSendHostPathsSchema.optional(),
        inputMode: z.enum(['typed', 'voice']).optional(),
        literalText: z.literal(true).optional(),
        replaceEmptyChat: z.literal(true).optional(),
        newChat: z.literal(true).optional(),
      })
      .refine(
        (send) =>
          send.attachmentFiles === undefined ||
          send.attachmentFiles.length === send.attachmentCount,
        'Each attachment carries one copy.',
      )
      .refine(
        ({ hostPaths, ...send }) =>
          hostPaths === undefined ||
          (send.attachmentFiles === undefined &&
            pathCount(hostPaths.attachments) === send.attachmentCount &&
            pathCount(hostPaths.attachmentPaths) === send.attachmentPathCount &&
            pathCount(hostPaths.attachmentPromptContexts) ===
              send.attachmentPromptContextCount &&
            pathCount(hostPaths.fileReferences) === send.fileReferenceCount),
        'The paths match their counts.',
      ),
    z.strictObject({
      action: z.literal('wait-for-agent-reply'),
      chat: WorkerPipelineChatAddressSchema,
      messageId: id.optional(),
      replyTimeoutMinutes: z.number().positive().max(720),
    }),
    z.strictObject({
      action: z.literal('github-publish-review'),
      pr: ReviewPublishPullRequestSchema,
      reviewedHead: ReviewPublishReviewedHeadSchema,
      reviewedUncommitted: z.boolean(),
      payload: ReviewPublishPayloadSchema,
      approvalFacts: ReviewPublishApprovalFactsSchema,
    }),
    z.strictObject({
      action: z.literal('browser-actions'),
      sites: z.array(z.string().min(1).max(2_000)).min(1).max(50),
      actions: z.string().min(2).max(WORKER_PIPELINE_HOST_TEXT_MAX),
      signedOutUrl: z.string().min(1).max(2_000).optional(),
      signedOutLocator: z.string().min(1).max(2_000).optional(),
    }),
    z.strictObject({
      action: z.literal('run-pipeline'),
      childExecutionId: runId,
      pipelineId: id,
      document: z.string().min(1).max(WORKER_PIPELINE_HOST_CHILD_DOCUMENT_MAX),
      inputs: z
        .record(
          z.string().max(256),
          z.string().max(WORKER_PIPELINE_HOST_TEXT_MAX),
        )
        .refine(
          (inputs) =>
            Object.keys(inputs).length <= WORKER_PIPELINE_HOST_CHILD_INPUTS_MAX,
          'Too many child inputs.',
        ),
      target: WorkerPipelineChildTargetSchema,
    }),
    ...WORKER_PIPELINE_OWNER_REQUEST_MEMBERS,
  ],
);

export const WorkerPipelineHostRequestSchema = z.strictObject({
  requestId: hostRequestId,
  executionId: id,
  jobId: id,
  stepId: id,
  childExecutionId: id.nullable(),
  attempt: z.number().int().min(0),
  iteration: z.number().int().min(0),
  owner: PipelineRunOwnerSchema.nullable(),
  deadlineAt: timestamp,
  request: WorkerPipelineHostActionRequestSchema,
});

export const WorkerPipelineHostWithdrawalSchema = z.strictObject({
  withdrawn: z.literal(true),
  executionId: id,
  requestId: hostRequestId,
});

export const WorkerPipelineHostRequestsItemSchema = z.union([
  WorkerPipelineHostRequestSchema,
  WorkerPipelineHostWithdrawalSchema,
]);

export type WorkerPipelineHostWithdrawal = z.output<
  typeof WorkerPipelineHostWithdrawalSchema
>;
export type WorkerPipelineHostRequestsItem = z.output<
  typeof WorkerPipelineHostRequestsItemSchema
>;

export function isWorkerPipelineHostWithdrawal(
  item: WorkerPipelineHostRequestsItem,
): item is WorkerPipelineHostWithdrawal {
  return 'withdrawn' in item;
}

export const WorkerPipelineHostResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('success'),
    outputs: hostOutputs,
    chatSend: WorkerPipelineChatSendRecordSchema.optional(),
    files: hostFiles.optional(),
  }),
  z.strictObject({
    status: z.literal('failure'),
    failureReason: z.enum(WORKER_PIPELINE_HOST_FAILURE_REASONS).nullable(),
    message: z.string().min(1).max(WORKER_PIPELINE_ERROR_MAX_LENGTH),
    outputs: hostOutputs,
    chatSend: WorkerPipelineChatSendRecordSchema.optional(),
    files: hostFiles.optional(),
    creditsRefusal: z
      .strictObject({
        billingOwner: z.string().max(80),
        signInProvider: z.enum(['claude', 'codex', 'either']).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    status: z.literal('paused'),
    pauseId: z.uuid(),
    message: z.string().min(1).max(WORKER_PIPELINE_ERROR_MAX_LENGTH),
    outputs: hostOutputs,
  }),
  z.strictObject({
    status: z.literal('owner'),
    value: WorkerPipelineOwnerResultSchema,
  }),
]);

export const WORKER_PIPELINE_HOST_REQUESTS_MAX_SERVES = 256;

export const WorkerPipelineHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  serves: z
    .array(
      z.strictObject({
        kind: z.string().min(1).max(128),
        revision: z.number().int().min(1).max(1_000_000),
      }),
    )
    .max(WORKER_PIPELINE_HOST_REQUESTS_MAX_SERVES)
    .optional(),
  writerClients: z.array(z.string().min(1).max(256)).min(1).max(8).optional(),
  processId: z.number().int().min(1).max(4_294_967_295).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerPipelineHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const WorkerPipelineHostRequestRespondParamsSchema = z.strictObject({
  executionId: id,
  requestId: hostRequestId,
  result: WorkerPipelineHostResultSchema,
});

export const WorkerPipelineHostRequestRespondResultSchema = z.strictObject({
  executionId: id,
  requestId: hostRequestId,
  outcome: z.enum(['applied', 'already_settled']),
  settledAt: timestamp,
});

export const WorkerPipelineHostRequestErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['worker.pipeline.hostRequestNotFound']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerPipelineHostRequestsEndSchema = CanopyStreamEndSchema.extend(
  { error: WorkerPipelineExecutionQueryErrorSchema.nullable() },
);

export type WorkerPipelineCancelMode =
  (typeof WORKER_PIPELINE_CANCEL_MODES)[number];
export type WorkerPipelineHostActionRequest = z.output<
  typeof WorkerPipelineHostActionRequestSchema
>;
export type WorkerPipelineHostRequest = z.output<
  typeof WorkerPipelineHostRequestSchema
>;
export type WorkerPipelineHostFile = z.output<
  typeof WorkerPipelineHostFileSchema
>;
export type WorkerPipelineHostResult = z.output<
  typeof WorkerPipelineHostResultSchema
>;
export type WorkerPipelineHostRespondResult = z.output<
  typeof WorkerPipelineHostRequestRespondResultSchema
>;

export type WorkerPipelineExecution = z.output<
  typeof WorkerPipelineExecutionSchema
>;
export type WorkerPipelineExecutionStartParams = z.output<
  typeof WorkerPipelineExecutionStartParamsSchema
>;
export type WorkerPipelineExecutionResult = z.output<
  typeof WorkerPipelineExecutionResultSchema
>;
export type WorkerPipelineExecutionGetParams = z.output<
  typeof WorkerPipelineExecutionGetParamsSchema
>;
export type WorkerPipelineExecutionView = z.output<
  typeof WorkerPipelineExecutionViewSchema
>;
export type WorkerPipelineExecutionListParams = z.output<
  typeof WorkerPipelineExecutionListParamsSchema
>;
export type WorkerPipelineExecutionListResult = z.output<
  typeof WorkerPipelineExecutionListResultSchema
>;
export type WorkerPipelineExecutionCancelParams = z.output<
  typeof WorkerPipelineExecutionCancelParamsSchema
>;
export type WorkerPipelineExecutionEventsParams = z.output<
  typeof WorkerPipelineExecutionEventsParamsSchema
>;
export type WorkerPipelineExecutionEventsItem = z.output<
  typeof WorkerPipelineExecutionEventsItemSchema
>;
export type WorkerPipelinePauseResponse = z.output<
  typeof WorkerPipelinePauseResponseSchema
>;
export type WorkerPipelineExecutionResumeParams = z.output<
  typeof WorkerPipelineExecutionResumeParamsSchema
>;
export type WorkerPipelineExecutionRetryParams = z.output<
  typeof WorkerPipelineExecutionRetryParamsSchema
>;
export type WorkerPipelineMatrixJobRetryParams = z.output<
  typeof WorkerPipelineMatrixJobRetryParamsSchema
>;
export type WorkerPipelineMatrixVariantCancelParams = z.output<
  typeof WorkerPipelineMatrixVariantCancelParamsSchema
>;
export type WorkerPipelineControlOutcome =
  (typeof WORKER_PIPELINE_CONTROL_OUTCOMES)[number];
export type WorkerPipelineControlResult = z.output<
  typeof WorkerPipelineControlResultSchema
>;
export type WorkerPipelineRecoverySweepParams = z.output<
  typeof WorkerPipelineRecoverySweepParamsSchema
>;
export type WorkerPipelineRecoverySweepResult = z.output<
  typeof WorkerPipelineRecoverySweepResultSchema
>;
export type WorkerPipelineRecoveryCheckpointResult = z.output<
  typeof WorkerPipelineRecoveryCheckpointResultSchema
>;
export type WorkerPipelineExecutionCheckpointParams = z.output<
  typeof WorkerPipelineExecutionCheckpointParamsSchema
>;
export type WorkerPipelineDataArchive = z.output<
  typeof WorkerPipelineDataArchiveSchema
>;
export type WorkerPipelineDataImportParams = z.output<
  typeof WorkerPipelineDataImportParamsSchema
>;
export type WorkerPipelineDataImportResult = z.output<
  typeof WorkerPipelineDataImportResultSchema
>;
export type WorkerPipelineDataExportParams = z.output<
  typeof WorkerPipelineDataExportParamsSchema
>;
export type WorkerPipelineDataExportResult = z.output<
  typeof WorkerPipelineDataExportResultSchema
>;
export type WorkerPipelineHandoffArchive = z.output<
  typeof WorkerPipelineHandoffArchiveSchema
>;
export type WorkerPipelineExecutionHandoffExportParams = z.output<
  typeof WorkerPipelineExecutionHandoffExportParamsSchema
>;
export type WorkerPipelineExecutionHandoffExportResult = z.output<
  typeof WorkerPipelineExecutionHandoffExportResultSchema
>;
export type WorkerPipelineExecutionHandoffImportParams = z.output<
  typeof WorkerPipelineExecutionHandoffImportParamsSchema
>;
export type WorkerPipelineExecutionHandoffImportResult = z.output<
  typeof WorkerPipelineExecutionHandoffImportResultSchema
>;
export type WorkerPipelineTranscript = z.output<
  typeof WorkerPipelineTranscriptSchema
>;
export type WorkerPipelineExecutionTranscriptExportParams = z.output<
  typeof WorkerPipelineExecutionTranscriptExportParamsSchema
>;
export type WorkerPipelineExecutionTranscriptExportResult = z.output<
  typeof WorkerPipelineExecutionTranscriptExportResultSchema
>;
export type WorkerPipelineCapabilityDeliveryRef = z.output<
  typeof WorkerPipelineCapabilityDeliveryRefSchema
>;
export type WorkerPipelineCapabilityDelivery = z.output<
  typeof WorkerPipelineCapabilityDeliverySchema
>;
export type WorkerPipelineCapabilitiesImportParams = z.output<
  typeof WorkerPipelineCapabilitiesImportParamsSchema
>;
export type WorkerPipelineCapabilitiesImportResult = z.output<
  typeof WorkerPipelineCapabilitiesImportResultSchema
>;
export type WorkerPipelineExecutionStatus =
  (typeof WORKER_PIPELINE_EXECUTION_STATUSES)[number];

export const WORKER_PIPELINE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.pipeline.execution.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionGetParamsSchema,
      result: WorkerPipelineExecutionGetResultSchema,
      error: WorkerPipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_PIPELINE_GRANTS.read],
    }),
    'worker.pipeline.execution.list': defineCanopyQuery({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionListParamsSchema,
      result: WorkerPipelineExecutionListResultSchema,
      error: WorkerPipelineExecutionListErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_PIPELINE_GRANTS.read],
    }),
  },
);

export const WORKER_PIPELINE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.pipeline.execution.start': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionStartParamsSchema,
      result: WorkerPipelineExecutionResultSchema,
      error: WorkerPipelineExecutionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.hostRequest.respond': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineHostRequestRespondParamsSchema,
      result: WorkerPipelineHostRequestRespondResultSchema,
      error: WorkerPipelineHostRequestErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
    }),
    'worker.pipeline.execution.resume': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionResumeParamsSchema,
      result: WorkerPipelineControlResultSchema,
      error: WorkerPipelineControlErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.execution.retry': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionRetryParamsSchema,
      result: WorkerPipelineControlResultSchema,
      error: WorkerPipelineControlErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.matrixJob.retry': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineMatrixJobRetryParamsSchema,
      result: WorkerPipelineControlResultSchema,
      error: WorkerPipelineControlErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.matrixVariant.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineMatrixVariantCancelParamsSchema,
      result: WorkerPipelineControlResultSchema,
      error: WorkerPipelineControlErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.recovery.sweep': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineRecoverySweepParamsSchema,
      result: WorkerPipelineRecoverySweepResultSchema,
      error: WorkerPipelineRecoveryErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
    }),
    'worker.pipeline.recovery.checkpoint': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineRecoveryCheckpointParamsSchema,
      result: WorkerPipelineRecoveryCheckpointResultSchema,
      error: WorkerPipelineRecoveryErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
    }),
    'worker.pipeline.execution.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionCancelParamsSchema,
      result: WorkerPipelineExecutionResultSchema,
      error: WorkerPipelineExecutionCancelErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
  });

export const WORKER_PIPELINE_RUNNER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.pipeline.execution.checkpoint': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionCheckpointParamsSchema,
      result: WorkerPipelineExecutionResultSchema,
      error: WorkerPipelineExecutionCheckpointErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.data.import': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineDataImportParamsSchema,
      result: WorkerPipelineDataImportResultSchema,
      error: WorkerPipelineDataErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.data.export': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineDataExportParamsSchema,
      result: WorkerPipelineDataExportResultSchema,
      error: WorkerPipelineDataErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.execution.handoff.export': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionHandoffExportParamsSchema,
      result: WorkerPipelineExecutionHandoffExportResultSchema,
      error: WorkerPipelineHandoffErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.execution.handoff.import': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionHandoffImportParamsSchema,
      result: WorkerPipelineExecutionHandoffImportResultSchema,
      error: WorkerPipelineHandoffErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.execution.transcript.export': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineExecutionTranscriptExportParamsSchema,
      result: WorkerPipelineExecutionTranscriptExportResultSchema,
      error: WorkerPipelineTranscriptErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
    'worker.pipeline.capabilities.import': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineCapabilitiesImportParamsSchema,
      result: WorkerPipelineCapabilitiesImportResultSchema,
      error: WorkerPipelineCapabilitiesErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_PIPELINE_GRANTS.write],
    }),
  });

export const WORKER_PIPELINE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'worker',
  {
    'worker.pipeline.execution.events': defineCanopyStream({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_PIPELINE_GRANTS.read],
      params: WorkerPipelineExecutionEventsParamsSchema,
      openResult: WorkerPipelineExecutionEventsOpenResultSchema,
      item: WorkerPipelineExecutionEventsItemSchema,
      end: WorkerPipelineExecutionEventsEndSchema,
      error: WorkerPipelineExecutionEventsErrorSchema,
    }),
    'worker.pipeline.hostRequests': defineCanopyStream({
      plane: 'worker',
      domain: 'pipeline',
      version: 68,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
      params: WorkerPipelineHostRequestsParamsSchema,
      openResult: WorkerPipelineHostRequestsOpenResultSchema,
      opensAfterSetup: true,
      item: WorkerPipelineHostRequestsItemSchema,
      end: WorkerPipelineHostRequestsEndSchema,
      error: WorkerPipelineExecutionQueryErrorSchema,
    }),
  },
);
