import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const MUTATION_FENCE_GRANTS = {
  publish: 'core.mutationFence.publish',
} as const;

const ID = z.string().min(1).max(512);
export const MUTATION_FENCE_RESERVED_WORKSPACE_IDS: ReadonlySet<string> =
  new Set(['shared-container-viewer', 'plan-explore-chat', 'code-review-chat']);

export const MUTATION_FENCE_MAX_TARGETS = 1024;

export const MUTATION_FENCE_HOLDS = [
  'splitLock',
  'archive',
  'autoDelete',
  'dataCleanup',
] as const;
export type MutationFenceHold = (typeof MUTATION_FENCE_HOLDS)[number];

export const CoreMutationFenceTargetSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  hold: z.enum(MUTATION_FENCE_HOLDS),
});

export type CoreMutationFenceTarget = z.output<
  typeof CoreMutationFenceTargetSchema
>;

const TARGETS = z
  .array(CoreMutationFenceTargetSchema)
  .max(MUTATION_FENCE_MAX_TARGETS);
const EPOCH = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION = 2;
export const CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION = 3;
export const CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION =
  CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION;

export const CORE_MUTATION_FENCE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.mutationFence.publish': CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
};
const REVISION = z
  .literal([
    CORE_MUTATION_FENCE_WRITES_SCHEMA_REVISION,
    CORE_MUTATION_FENCE_DATA_CLEANUP_SCHEMA_REVISION,
  ])
  .optional();

export const CoreMutationFencePublishParamsSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('snapshot'),
      epoch: EPOCH,
      fenced: TARGETS,
      revision: REVISION,
    }),
    z.strictObject({
      kind: z.literal('change'),
      epoch: EPOCH,
      fenced: TARGETS,
      released: TARGETS,
      revision: REVISION,
    }),
  ],
);

export type CoreMutationFencePublishParams = z.output<
  typeof CoreMutationFencePublishParamsSchema
>;

const AT = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const CoreMutationFenceWriteSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  at: AT,
});

export type CoreMutationFenceWrite = z.output<
  typeof CoreMutationFenceWriteSchema
>;

export const CoreMutationFencePublishResultSchema = z.strictObject({
  acknowledged: z.literal(true),
  epoch: EPOCH,
  writes: z
    .array(CoreMutationFenceWriteSchema)
    .max(MUTATION_FENCE_MAX_TARGETS)
    .optional(),
});

export type CoreMutationFencePublishResult = z.output<
  typeof CoreMutationFencePublishResultSchema
>;

export const CORE_MUTATION_FENCE_ERROR_CODES = [
  'core.mutationFence.staleEpoch',
  'core.mutationFence.unresolved',
  'core.mutationFence.busy',
] as const;

export const CoreMutationFencePublishErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_MUTATION_FENCE_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.mutationFence.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'mutationFence',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MUTATION_FENCE_GRANTS.publish],
      params: CoreMutationFencePublishParamsSchema,
      result: CoreMutationFencePublishResultSchema,
      error: CoreMutationFencePublishErrorSchema,
    }),
  });

export const CoreMutationFenceActivityParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreMutationFenceActivityOpenResultSchema = z.strictObject({
  subscriptionId: ID,
  acceptedCursor: z.null(),
});

export const CoreMutationFenceActivityItemSchema = CoreMutationFenceWriteSchema;

export type CoreMutationFenceActivityItem = z.output<
  typeof CoreMutationFenceActivityItemSchema
>;

export const CoreMutationFenceActivityErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.never().optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CoreMutationFenceActivityEndSchema = CanopyStreamEndSchema.extend({
  error: CoreMutationFenceActivityErrorSchema.nullable(),
});

export const CORE_MUTATION_FENCE_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.mutationFence.activity': defineCanopyStream({
      plane: 'core',
      domain: 'mutationFence',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MUTATION_FENCE_GRANTS.publish],
      params: CoreMutationFenceActivityParamsSchema,
      openResult: CoreMutationFenceActivityOpenResultSchema,
      item: CoreMutationFenceActivityItemSchema,
      end: CoreMutationFenceActivityEndSchema,
      error: CoreMutationFenceActivityErrorSchema,
    }),
  });
