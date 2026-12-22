import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

const jobId = z.string().min(1).max(512);

export const CORE_CLONE_JOB_GRANTS = {
  read: 'core.cloneJob.read',
  write: 'core.cloneJob.write',
} as const;

export const CORE_CLONE_JOB_ERROR_CODES = [
  'core.cloneJob.alreadyRunning',
  'core.cloneJob.daemonUnavailable',
] as const;

export type CoreCloneJobErrorCode = (typeof CORE_CLONE_JOB_ERROR_CODES)[number];

const CoreCloneJobQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_CLONE_JOB_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const CoreCloneJobInstructionErrorSchema = inherentOperationErrorSchema(
  CORE_CLONE_JOB_ERROR_CODES,
);

export const CORE_CLONE_JOB_LIST_MAX = 200;

export const CoreCloneJobProgressPhaseSchema = z.enum([
  'counting',
  'compressing',
  'receiving',
  'resolving',
  'checkout',
]);
export type CoreCloneJobProgressPhase = z.output<
  typeof CoreCloneJobProgressPhaseSchema
>;

export const CoreCloneJobPhaseSchema = z.enum([
  'starting',
  'counting',
  'compressing',
  'receiving',
  'resolving',
  'checkout',
  'finishing',
]);
export type CoreCloneJobPhase = z.output<typeof CoreCloneJobPhaseSchema>;

export const CoreCloneJobStatusSchema = z.enum([
  'running',
  'cancelling',
  'succeeded',
  'failed',
]);
export type CoreCloneJobStatus = z.output<typeof CoreCloneJobStatusSchema>;

/**
 * In-memory snapshot of an Add-project clone job owned by core-daemon
 * (`clone-jobs:*`, CAN-9912). Served exclusively to the launching desktop's
 * proven peer; remote controllers receive the credential- and path-free
 * `PortableCloneJob` projection.
 */
export const CoreCloneJobSnapshotSchema = z.strictObject({
  id: jobId,
  repoName: z.string().min(1).max(512),
  remoteUrl: z.string().max(4096),
  destinationPath: z.string().max(4096).nullable(),
  status: CoreCloneJobStatusSchema,
  phase: CoreCloneJobPhaseSchema,
  phasePercent: z.number().min(0).max(100).nullable(),
  percent: z.number().min(0).max(100),
  processedCount: z.number().int().nonnegative().nullable(),
  totalCount: z.number().int().nonnegative().nullable(),
  received: z.string().max(128).nullable(),
  throughput: z.string().max(128).nullable(),
  startedAt: z.number().int().nonnegative(),
  background: z.boolean(),
  cancellable: z.boolean(),
  workspaceId: z.string().min(1).max(512).nullable(),
  workspaceName: z.string().max(1024).nullable(),
  error: z.string().max(8192).nullable(),
});
export type CoreCloneJobSnapshot = z.output<typeof CoreCloneJobSnapshotSchema>;

export const CoreCloneJobListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreCloneJobListParams = z.output<
  typeof CoreCloneJobListParamsSchema
>;

export const CoreCloneJobListResultSchema = z.strictObject({
  jobs: z.array(CoreCloneJobSnapshotSchema).max(CORE_CLONE_JOB_LIST_MAX),
});
export type CoreCloneJobListResult = z.output<
  typeof CoreCloneJobListResultSchema
>;

export const CoreCloneJobBackgroundParamsSchema = z.strictObject({
  jobId,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreCloneJobBackgroundParams = z.output<
  typeof CoreCloneJobBackgroundParamsSchema
>;

export const CoreCloneJobBackgroundResultSchema = z.strictObject({
  backgrounded: z.boolean(),
});
export type CoreCloneJobBackgroundResult = z.output<
  typeof CoreCloneJobBackgroundResultSchema
>;

export const CoreCloneJobCancelParamsSchema = z.strictObject({
  jobId,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreCloneJobCancelParams = z.output<
  typeof CoreCloneJobCancelParamsSchema
>;

export const CoreCloneJobCancelResultSchema = z.strictObject({
  cancelled: z.literal(true),
});
export type CoreCloneJobCancelResult = z.output<
  typeof CoreCloneJobCancelResultSchema
>;

export const CoreCloneJobDismissParamsSchema = z.strictObject({
  jobId,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreCloneJobDismissParams = z.output<
  typeof CoreCloneJobDismissParamsSchema
>;

export const CoreCloneJobDismissResultSchema = z.strictObject({
  dismissed: z.boolean(),
});
export type CoreCloneJobDismissResult = z.output<
  typeof CoreCloneJobDismissResultSchema
>;

export const CoreCloneJobReportParamsSchema = z.discriminatedUnion('event', [
  z.strictObject({
    event: z.literal('start'),
    jobId,
    remoteUrl: z.string().max(4096),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('destination'),
    jobId,
    destinationPath: z.string().min(1).max(4096),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('progress'),
    jobId,
    phase: CoreCloneJobProgressPhaseSchema,
    percent: z.number().min(0).max(100).nullable(),
    processed: z.number().int().nonnegative().nullable(),
    total: z.number().int().nonnegative().nullable(),
    received: z.string().max(128).nullable(),
    throughput: z.string().max(128).nullable(),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('finishing'),
    jobId,
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('succeed'),
    jobId,
    workspaceId: z.string().min(1).max(512),
    workspaceName: z.string().max(1024),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('cancel_settled'),
    jobId,
    cleanupError: z.string().max(8192).optional(),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    event: z.literal('fail'),
    jobId,
    error: z.string().max(8192),
    _meta: CanopyRequestMetadataSchema.optional(),
  }),
]);
export type CoreCloneJobReportParams = z.output<
  typeof CoreCloneJobReportParamsSchema
>;

export const CoreCloneJobReportResultSchema = z.strictObject({
  accepted: z.boolean(),
  status: CoreCloneJobStatusSchema.nullable(),
  background: z.boolean(),
  cancelRequested: z.boolean(),
});
export type CoreCloneJobReportResult = z.output<
  typeof CoreCloneJobReportResultSchema
>;

export const CoreCloneJobEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreCloneJobEventsParams = z.output<
  typeof CoreCloneJobEventsParamsSchema
>;

export const CoreCloneJobEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreCloneJobEventsItemSchema = z.strictObject({
  jobs: z.array(CoreCloneJobSnapshotSchema).max(CORE_CLONE_JOB_LIST_MAX),
});
export type CoreCloneJobEventsItem = z.output<
  typeof CoreCloneJobEventsItemSchema
>;

export const CoreCloneJobEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreCloneJobQueryErrorSchema.nullable(),
});

const common = {
  plane: 'core' as const,
  domain: 'cloneJob' as const,
  version: 1,
  placement: 'core-only' as const,
  idempotency: 'inherent' as const,
};

/** Daemon-only clone-job list query. */
export const CORE_CLONE_JOB_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.cloneJob.list': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.read],
      params: CoreCloneJobListParamsSchema,
      result: CoreCloneJobListResultSchema,
      error: CoreCloneJobQueryErrorSchema,
    }),
  },
);

/** Daemon-only clone-job control instructions. */
export const CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.cloneJob.background': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.write],
      params: CoreCloneJobBackgroundParamsSchema,
      result: CoreCloneJobBackgroundResultSchema,
      error: CoreCloneJobInstructionErrorSchema,
    }),
    'core.cloneJob.cancel': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.write],
      params: CoreCloneJobCancelParamsSchema,
      result: CoreCloneJobCancelResultSchema,
      error: CoreCloneJobInstructionErrorSchema,
    }),
    'core.cloneJob.dismiss': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.write],
      params: CoreCloneJobDismissParamsSchema,
      result: CoreCloneJobDismissResultSchema,
      error: CoreCloneJobInstructionErrorSchema,
    }),
    'core.cloneJob.report': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.write],
      params: CoreCloneJobReportParamsSchema,
      result: CoreCloneJobReportResultSchema,
      error: CoreCloneJobInstructionErrorSchema,
    }),
  });

/** Daemon-only event stream bridging `clone-jobs:changed`. */
export const CORE_CLONE_JOB_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.cloneJob.events': defineCanopyStream({
      ...common,
      requiredGrants: [CORE_CLONE_JOB_GRANTS.read],
      params: CoreCloneJobEventsParamsSchema,
      openResult: CoreCloneJobEventsOpenResultSchema,
      item: CoreCloneJobEventsItemSchema,
      end: CoreCloneJobEventsEndSchema,
      error: CoreCloneJobQueryErrorSchema,
    }),
  },
);
