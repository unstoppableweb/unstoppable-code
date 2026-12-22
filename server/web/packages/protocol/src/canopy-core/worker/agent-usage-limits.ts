import { z } from 'zod';
import {
  USAGE_LIMITS_MAX_ACCOUNTS,
  UsageLimitAccountSchema,
  UsageLimitBucketSchema,
  UsageLimitsSnapshotSchema,
  UsageLimitSourceStatusSchema,
  UsageLimitWindowSchema,
} from '../../provider-usage/usage-limits';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { CanopyRequestMetadataSchema } from '../common';
import { WORKER_AGENT_GRANTS } from './agent-helpers';

const id = z.string().min(1).max(512);
/** One desktop app run; a new run never reads a previous run's snapshot. */
const publisherId = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Held only by the launching desktop's proven peer to publish passive snapshots. */
export const WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT =
  'worker.agent.usageLimits.publish' as const;

export const WORKER_AGENT_USAGE_LIMITS_CODES = {
  /** A publish older than, or differing at, the held revision. */
  revisionConflict: 'worker.agent.usageLimitsRevisionConflict',
} as const;

export const WorkerAgentUsageLimitsGetParamsSchema = z.strictObject({
  scope: z.strictObject({
    authorityId: id.optional(),
    targetId: id.optional(),
  }),
});
export type WorkerAgentUsageLimitsGetParams = z.output<
  typeof WorkerAgentUsageLimitsGetParamsSchema
>;
export const WorkerAgentUsageLimitsGetResultSchema = UsageLimitsSnapshotSchema;
export type WorkerAgentUsageLimitsGetResult = z.output<
  typeof WorkerAgentUsageLimitsGetResultSchema
>;
export const WorkerAgentUsageLimitsGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    // This query has no operation-specific error codes; callers branch on kind.
    code: z.never().optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

/** Bounded wire bounds for the published snapshot's nested lists. */
export const USAGE_LIMITS_MAX_BUCKETS_PER_ACCOUNT = 64;
export const USAGE_LIMITS_MAX_WINDOWS_PER_BUCKET = 16;
export const USAGE_LIMITS_MAX_SOURCES = 32;

const PublishedUsageLimitBucketSchema = UsageLimitBucketSchema.extend({
  windows: z
    .array(UsageLimitWindowSchema)
    .max(USAGE_LIMITS_MAX_WINDOWS_PER_BUCKET),
});

const PublishedUsageLimitAccountSchema = UsageLimitAccountSchema.extend({
  limits: z
    .array(PublishedUsageLimitBucketSchema)
    .max(USAGE_LIMITS_MAX_BUCKETS_PER_ACCOUNT),
});

export const WorkerAgentUsageLimitsPublishedSnapshotSchema =
  UsageLimitsSnapshotSchema.extend({
    accounts: z
      .array(PublishedUsageLimitAccountSchema)
      .max(USAGE_LIMITS_MAX_ACCOUNTS),
    sources: z
      .array(UsageLimitSourceStatusSchema)
      .max(USAGE_LIMITS_MAX_SOURCES),
  });

export const WorkerAgentUsageLimitsSnapshotStateSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('present'),
      snapshot: WorkerAgentUsageLimitsPublishedSnapshotSchema,
    }),
    z.strictObject({
      kind: z.literal('absent'),
      /** Why main has no passive snapshot to publish for this revision. */
      reason: z.enum(['invalidated', 'unavailable']),
    }),
  ],
);
export type WorkerAgentUsageLimitsSnapshotState = z.output<
  typeof WorkerAgentUsageLimitsSnapshotStateSchema
>;

export const WorkerAgentUsageLimitsSnapshotPublishParamsSchema = z.strictObject(
  {
    publisherId,
    revision,
    state: WorkerAgentUsageLimitsSnapshotStateSchema,
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export type WorkerAgentUsageLimitsSnapshotPublishParams = z.input<
  typeof WorkerAgentUsageLimitsSnapshotPublishParamsSchema
>;
export const WorkerAgentUsageLimitsSnapshotPublishResultSchema = z.strictObject(
  { publisherId, revision },
);
export type WorkerAgentUsageLimitsSnapshotPublishResult = z.output<
  typeof WorkerAgentUsageLimitsSnapshotPublishResultSchema
>;
export const WorkerAgentUsageLimitsSnapshotPublishErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .literal(WORKER_AGENT_USAGE_LIMITS_CODES.revisionConflict)
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.agent.usageLimits.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      params: WorkerAgentUsageLimitsGetParamsSchema,
      result: WorkerAgentUsageLimitsGetResultSchema,
      error: WorkerAgentUsageLimitsGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.usageRead],
    }),
  });

export const WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.usageLimits.snapshot.publish': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT],
      // Republishing a held revision with the same state is accepted again.
      idempotency: 'inherent',
      params: WorkerAgentUsageLimitsSnapshotPublishParamsSchema,
      result: WorkerAgentUsageLimitsSnapshotPublishResultSchema,
      error: WorkerAgentUsageLimitsSnapshotPublishErrorSchema,
    }),
  });

export const WORKER_AGENT_USAGE_LIMITS_OPERATIONS = [
  'worker.agent.usageLimits.get',
  'worker.agent.usageLimits.snapshot.publish',
] as const;
