import { z } from 'zod';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  CanopyStreamCursorSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  PLAN_GRANTS,
  PlanEventsEndSchema,
  PlanEventsOpenResultSchema,
  PlanQueryErrorSchema,
} from './operations';
import { PlanRecordSchema } from './schemas';

export const CORE_PLAN_FILE_PREPARE_CANCEL =
  'core.plan.fileSystemInstruction.prepare.cancel';
export const CORE_PLAN_FILE_MATERIALIZE_CANCEL =
  'core.plan.file.materialize.cancel';

const ID = z.string().min(1).max(512);

export const CORE_PLAN_FILE_INSTRUCTION_PURPOSES = [
  'authored-plan',
  'active-plan',
] as const;
export type CorePlanFileInstructionPurpose =
  (typeof CORE_PLAN_FILE_INSTRUCTION_PURPOSES)[number];

export const CorePlanFileScopeSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
});
export type CorePlanFileScope = z.output<typeof CorePlanFileScopeSchema>;

export const CorePlanPendingSystemInstructionSchema = z.strictObject({
  id: z.string().min(1).max(1_024),
  text: z.string().min(1).max(65_536),
});
export type CorePlanPendingSystemInstruction = z.output<
  typeof CorePlanPendingSystemInstructionSchema
>;

export const CorePlanFilePrepareSystemInstructionParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  planId: ID,
  purpose: z.enum(CORE_PLAN_FILE_INSTRUCTION_PURPOSES).optional(),
  viewedRevisionNumber: z.number().int().min(1).optional(),
  flush: z.boolean().optional(),
  allowWrite: z.boolean().optional(),
  skipEdited: z.boolean().optional(),
  revisionNumber: z.number().int().min(1).optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFilePrepareSystemInstructionParams = z.output<
  typeof CorePlanFilePrepareSystemInstructionParamsSchema
>;

export const CorePlanFilePrepareSystemInstructionResultSchema = z.strictObject({
  instruction: CorePlanPendingSystemInstructionSchema.optional(),
  updatedPlan: PlanRecordSchema.optional(),
});
export type CorePlanFilePrepareSystemInstructionResult = z.output<
  typeof CorePlanFilePrepareSystemInstructionResultSchema
>;

export const CorePlanFileMaterializeParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  planId: ID,
  flush: z.boolean(),
  allowWrite: z.boolean().optional(),
  skipEdited: z.boolean().optional(),
  revisionNumber: z.number().int().min(1).optional(),
  applyEditOnly: z.boolean().optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFileMaterializeParams = z.output<
  typeof CorePlanFileMaterializeParamsSchema
>;

export const CorePlanFileMaterializedMetadataSchema = z.strictObject({
  title: z.string().max(4_096),
  latestRevisionNumber: z.number().int().min(1),
});
export type CorePlanFileMaterializedMetadata = z.output<
  typeof CorePlanFileMaterializedMetadataSchema
>;

export const CorePlanFileMaterializeResultSchema = z.strictObject({
  materialized: CorePlanFileMaterializedMetadataSchema.optional(),
  updatedPlan: PlanRecordSchema.optional(),
});
export type CorePlanFileMaterializeResult = z.output<
  typeof CorePlanFileMaterializeResultSchema
>;

export const CorePlanFileTurnLeaseBeginParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  turnKey: z.string().min(1).max(1_024),
  leaseId: z.string().min(1).max(256),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFileTurnLeaseBeginParams = z.output<
  typeof CorePlanFileTurnLeaseBeginParamsSchema
>;

export const CorePlanFileTurnLeaseBeginResultSchema = z.strictObject({
  active: z.boolean(),
});
export type CorePlanFileTurnLeaseBeginResult = z.output<
  typeof CorePlanFileTurnLeaseBeginResultSchema
>;

export const CorePlanFileTurnLeaseEndParamsSchema = z.strictObject({
  leaseId: z.string().min(1).max(256),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFileTurnLeaseEndParams = z.output<
  typeof CorePlanFileTurnLeaseEndParamsSchema
>;

export const CorePlanFileTurnLeaseEndResultSchema = z.strictObject({
  ended: z.boolean(),
});
export type CorePlanFileTurnLeaseEndResult = z.output<
  typeof CorePlanFileTurnLeaseEndResultSchema
>;

export const CorePlanFileVisibilitySetParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  planId: ID,
  ownerId: z.string().min(1).max(512),
  visible: z.boolean(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFileVisibilitySetParams = z.output<
  typeof CorePlanFileVisibilitySetParamsSchema
>;

export const CorePlanFileVisibilitySetResultSchema = z.strictObject({
  visible: z.boolean(),
});
export type CorePlanFileVisibilitySetResult = z.output<
  typeof CorePlanFileVisibilitySetResultSchema
>;

export const CorePlanFileForgetParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  planId: ID.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePlanFileForgetParams = z.output<
  typeof CorePlanFileForgetParamsSchema
>;

export const CorePlanFileForgetResultSchema = z.strictObject({
  forgotten: z.boolean(),
});
export type CorePlanFileForgetResult = z.output<
  typeof CorePlanFileForgetResultSchema
>;

export const CorePlanFileEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.optional(),
});
export type CorePlanFileEventsParams = z.output<
  typeof CorePlanFileEventsParamsSchema
>;

export const CorePlanFileUpdatedEventSchema = z.strictObject({
  kind: z.literal('plan_updated'),
  projectId: ID,
  worktreeId: ID,
  plan: PlanRecordSchema,
});
export type CorePlanFileUpdatedEvent = z.output<
  typeof CorePlanFileUpdatedEventSchema
>;

export const CorePlanFileEditedEventSchema = z.strictObject({
  kind: z.literal('plan_file_edited'),
  projectId: ID,
  worktreeId: ID,
  planId: ID,
});
export type CorePlanFileEditedEvent = z.output<
  typeof CorePlanFileEditedEventSchema
>;

export const CorePlanFileEventSchema = z.discriminatedUnion('kind', [
  CorePlanFileUpdatedEventSchema,
  CorePlanFileEditedEventSchema,
]);
export type CorePlanFileEvent = z.output<typeof CorePlanFileEventSchema>;

const planFileBase = {
  plane: 'core' as const,
  domain: 'plan' as const,
  version: 1 as const,
  placement: 'core-only' as const,
  requiredGrants: [PLAN_GRANTS.write],
};

export const CORE_PLAN_FILE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.fileSystemInstruction.prepare': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFilePrepareSystemInstructionParamsSchema,
      result: CorePlanFilePrepareSystemInstructionResultSchema,
      error: PlanQueryErrorSchema,
    }),
    'core.plan.file.materialize': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFileMaterializeParamsSchema,
      result: CorePlanFileMaterializeResultSchema,
      error: PlanQueryErrorSchema,
    }),
    'core.plan.file.turnLease.begin': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFileTurnLeaseBeginParamsSchema,
      result: CorePlanFileTurnLeaseBeginResultSchema,
      error: PlanQueryErrorSchema,
    }),
    'core.plan.file.turnLease.end': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFileTurnLeaseEndParamsSchema,
      result: CorePlanFileTurnLeaseEndResultSchema,
      error: PlanQueryErrorSchema,
    }),
    'core.plan.file.visibility.set': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFileVisibilitySetParamsSchema,
      result: CorePlanFileVisibilitySetResultSchema,
      error: PlanQueryErrorSchema,
    }),
    'core.plan.file.forget': defineCanopyInstruction({
      ...planFileBase,
      idempotency: 'none',
      params: CorePlanFileForgetParamsSchema,
      result: CorePlanFileForgetResultSchema,
      error: PlanQueryErrorSchema,
    }),
  });

export const CORE_PLAN_FILE_SYNC_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.plan.file.events': defineCanopyStream({
      ...planFileBase,
      idempotency: 'inherent',
      params: CorePlanFileEventsParamsSchema,
      openResult: PlanEventsOpenResultSchema,
      item: CorePlanFileEventSchema,
      end: PlanEventsEndSchema,
      error: PlanQueryErrorSchema,
    }),
  });
