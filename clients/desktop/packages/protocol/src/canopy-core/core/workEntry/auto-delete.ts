import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_WORK_ENTRY_AUTO_DELETE_GRANTS = {
  read: 'core.workEntry.autoDelete.read',
  write: 'core.workEntry.autoDelete.write',
} as const;

export const WORK_ENTRY_AUTO_DELETE_MERGED_HEAD_PATTERN =
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const WORK_ENTRY_AUTO_DELETE_MAX_ARMS = 10_000;

export const WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES = 50_000;

const WorkEntryAutoDeleteIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

const WorkEntryAutoDeleteIsoTimestampSchema = z.iso
  .datetime({ offset: true })
  .max(64);

const WorkEntryAutoDeleteBranchPinSchema = z.strictObject({
  repoId: z.string().max(512),
  branchName: z.string().max(1024).nullable(),
});

const WorkEntryAutoDeleteArmedBySchema = z.strictObject({
  chatId: WorkEntryAutoDeleteIdSchema,
  projectId: z.string().min(1).max(512).optional(),
  worktreeId: z.string().min(1).max(512).optional(),
});

const WorkEntryAutoDeleteIdentitySchema = z.strictObject({
  createdAt: WorkEntryAutoDeleteIsoTimestampSchema,
  branchName: z.string().max(1024).optional(),
  uuid: z.string().max(512).optional(),
});

const workEntryAutoDeleteArmBaseFields = {
  targetId: WorkEntryAutoDeleteIdSchema,
  targetKind: z.enum(['worktree', 'work-entry']),
  mode: z.enum(['delete', 'archive']),
  teardown: z.enum(['error', 'force']),
  unmergedLocalBranchDelete: z.enum(['ask', 'error', 'force']),
  state: z.enum(['armed', 'awaiting-branch-confirmation']),
  armedAt: WorkEntryAutoDeleteIsoTimestampSchema,
  identity: WorkEntryAutoDeleteIdentitySchema,
  confirmationId: z.uuid().optional(),
  forceBranchPins: z
    .array(WorkEntryAutoDeleteBranchPinSchema)
    .max(256)
    .optional(),
  branchConfirmation: z
    .array(WorkEntryAutoDeleteBranchPinSchema)
    .max(256)
    .optional(),
  unmergedBranches: z.array(z.string().max(1024)).max(256).optional(),
  branchAnswer: z.enum(['delete-branch', 'keep-branch']).optional(),
};

export const WorkEntryAutoDeleteArmSchema = z.union([
  z.strictObject({
    ...workEntryAutoDeleteArmBaseFields,
    armedBy: WorkEntryAutoDeleteArmedBySchema,
  }),
  z.strictObject({
    ...workEntryAutoDeleteArmBaseFields,
    mergedHead: z.string().regex(WORK_ENTRY_AUTO_DELETE_MERGED_HEAD_PATTERN),
  }),
]);
export type CoreWorkEntryAutoDeleteArm = z.output<
  typeof WorkEntryAutoDeleteArmSchema
>;

export const WorkEntryAutoDeleteArchiveOnMergeRecordsSchema = z.strictObject({
  version: z.literal(1),
  since: WorkEntryAutoDeleteIsoTimestampSchema,
  handled: z
    .array(z.string().min(1).max(2048))
    .max(WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES),
});
export type CoreWorkEntryAutoDeleteArchiveOnMergeRecords = z.output<
  typeof WorkEntryAutoDeleteArchiveOnMergeRecordsSchema
>;

export const CoreWorkEntryAutoDeleteListParamsSchema = z.strictObject({
  workspaceId: WorkEntryAutoDeleteIdSchema,
  checkBotStorage: z.boolean().optional(),
  includeLegacyOversize: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkEntryAutoDeleteListParams = z.output<
  typeof CoreWorkEntryAutoDeleteListParamsSchema
>;

export const CoreWorkEntryAutoDeleteListResultSchema = z.strictObject({
  arms: z.array(WorkEntryAutoDeleteArmSchema),
  legacyOversize: z
    .strictObject({
      count: z.number().int().min(1).max(WORK_ENTRY_AUTO_DELETE_MAX_ARMS),
      targetIds: z
        .array(WorkEntryAutoDeleteIdSchema)
        .max(WORK_ENTRY_AUTO_DELETE_MAX_ARMS),
    })
    .optional(),
});
export type CoreWorkEntryAutoDeleteListResult = z.output<
  typeof CoreWorkEntryAutoDeleteListResultSchema
>;

export const WorkEntryAutoDeleteRequestIdSchema = z.string().uuid();

export const CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION = 2;

const WorkEntryAutoDeleteExpectedMarkSchema = z.strictObject({
  armedAt: WorkEntryAutoDeleteIsoTimestampSchema,
  mergedHead: z
    .string()
    .regex(WORK_ENTRY_AUTO_DELETE_MERGED_HEAD_PATTERN)
    .optional(),
});
export type CoreWorkEntryAutoDeleteExpectedMark = z.output<
  typeof WorkEntryAutoDeleteExpectedMarkSchema
>;

const storedMarkDiffers = z.literal(true).optional();

export const CoreWorkEntryAutoDeleteSetParamsSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      mode: z.literal('replace-workspace'),
      workspaceId: WorkEntryAutoDeleteIdSchema,
      arms: z
        .array(WorkEntryAutoDeleteArmSchema)
        .max(WORK_ENTRY_AUTO_DELETE_MAX_ARMS),
      requestId: WorkEntryAutoDeleteRequestIdSchema.optional(),
    }),
    z.strictObject({
      mode: z.literal('upsert'),
      workspaceId: WorkEntryAutoDeleteIdSchema,
      targetId: WorkEntryAutoDeleteIdSchema,
      arm: WorkEntryAutoDeleteArmSchema,
      expected: WorkEntryAutoDeleteExpectedMarkSchema.optional(),
      requestId: WorkEntryAutoDeleteRequestIdSchema.optional(),
    }),
  ],
);
export type CoreWorkEntryAutoDeleteSetParams = z.output<
  typeof CoreWorkEntryAutoDeleteSetParamsSchema
>;

export const CoreWorkEntryAutoDeleteSetResultSchema = z.strictObject({
  arms: z.array(WorkEntryAutoDeleteArmSchema),
  storedMarkDiffers,
});
export type CoreWorkEntryAutoDeleteSetResult = z.output<
  typeof CoreWorkEntryAutoDeleteSetResultSchema
>;

export const CoreWorkEntryAutoDeleteDisarmParamsSchema = z.strictObject({
  workspaceId: WorkEntryAutoDeleteIdSchema,
  targetId: WorkEntryAutoDeleteIdSchema,
  expected: WorkEntryAutoDeleteExpectedMarkSchema.optional(),
  requestId: WorkEntryAutoDeleteRequestIdSchema.optional(),
});
export type CoreWorkEntryAutoDeleteDisarmParams = z.output<
  typeof CoreWorkEntryAutoDeleteDisarmParamsSchema
>;

export const CoreWorkEntryAutoDeleteDisarmResultSchema = z.strictObject({
  disarmed: z.boolean(),
  previousArm: WorkEntryAutoDeleteArmSchema.nullable(),
  storedMarkDiffers,
});
export type CoreWorkEntryAutoDeleteDisarmResult = z.output<
  typeof CoreWorkEntryAutoDeleteDisarmResultSchema
>;

export const CoreWorkEntryAutoDeleteRecordMergeAndArmParamsSchema =
  z.strictObject({
    workspaceId: WorkEntryAutoDeleteIdSchema,
    targetId: WorkEntryAutoDeleteIdSchema,
    mergeKey: z.string().min(1).max(2048),
    since: WorkEntryAutoDeleteIsoTimestampSchema,
    dropHandled: z
      .array(z.string().min(1).max(2048))
      .max(WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES),
    arm: WorkEntryAutoDeleteArmSchema.optional(),
  });
export type CoreWorkEntryAutoDeleteRecordMergeAndArmParams = z.output<
  typeof CoreWorkEntryAutoDeleteRecordMergeAndArmParamsSchema
>;

export const CoreWorkEntryAutoDeleteRecordMergeAndArmResultSchema =
  z.strictObject({
    status: z.enum(['recorded', 'already-handled']),
    armed: z.boolean(),
  });
export type CoreWorkEntryAutoDeleteRecordMergeAndArmResult = z.output<
  typeof CoreWorkEntryAutoDeleteRecordMergeAndArmResultSchema
>;

export const CoreWorkEntryAutoDeleteResolveBranchParamsSchema = z.strictObject({
  workspaceId: WorkEntryAutoDeleteIdSchema,
  targetId: WorkEntryAutoDeleteIdSchema,
  answer: z.enum(['delete-branch', 'keep-branch', 'disarm']),
  confirmationId: z.string().min(1).max(128).optional(),
  requestId: WorkEntryAutoDeleteRequestIdSchema.optional(),
});
export type CoreWorkEntryAutoDeleteResolveBranchParams = z.output<
  typeof CoreWorkEntryAutoDeleteResolveBranchParamsSchema
>;

export const CoreWorkEntryAutoDeleteResolveBranchResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('disarmed'),
      previousArm: WorkEntryAutoDeleteArmSchema.nullable(),
    }),
    z.strictObject({
      status: z.literal('resolved'),
      arm: WorkEntryAutoDeleteArmSchema,
    }),
    z.strictObject({
      status: z.literal('confirmation-changed'),
      legacyReset: z.boolean(),
    }),
    z.strictObject({
      status: z.literal('noop'),
    }),
  ]);
export type CoreWorkEntryAutoDeleteResolveBranchResult = z.output<
  typeof CoreWorkEntryAutoDeleteResolveBranchResultSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeGetParamsSchema =
  z.strictObject({
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeGetParams = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeGetParamsSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeGetResultSchema =
  z.strictObject({
    records: WorkEntryAutoDeleteArchiveOnMergeRecordsSchema.nullable(),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeGetResult = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeGetResultSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeSetParamsSchema =
  z.strictObject({
    since: WorkEntryAutoDeleteIsoTimestampSchema,
    handled: z
      .array(z.string().min(1).max(2048))
      .max(WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeSetParams = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeSetParamsSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeSetResultSchema =
  z.strictObject({
    records: WorkEntryAutoDeleteArchiveOnMergeRecordsSchema,
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeSetResult = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeSetResultSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeArmParamsSchema =
  z.strictObject({
    workspaceId: WorkEntryAutoDeleteIdSchema,
    worktreeId: WorkEntryAutoDeleteIdSchema,
    mergedHead: z.string().regex(WORK_ENTRY_AUTO_DELETE_MERGED_HEAD_PATTERN),
    mergedAt: WorkEntryAutoDeleteIsoTimestampSchema,
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeArmParams = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeArmParamsSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeArmResultSchema =
  z.strictObject({
    armed: z.boolean(),
    targetId: WorkEntryAutoDeleteIdSchema.nullable(),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeArmResult = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeArmResultSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeListArmedParamsSchema =
  z.strictObject({
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeListArmedParams = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeListArmedParamsSchema
>;

export const CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResultSchema =
  z.strictObject({
    armed: z
      .array(
        z.strictObject({
          workspaceId: WorkEntryAutoDeleteIdSchema,
          targetId: WorkEntryAutoDeleteIdSchema,
        }),
      )
      .max(WORK_ENTRY_AUTO_DELETE_MAX_ARMS),
  });
export type CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResult = z.output<
  typeof CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResultSchema
>;

export const CoreWorkEntryAutoDeleteCancelParamsSchema = z.strictObject({
  requestId: WorkEntryAutoDeleteRequestIdSchema,
});
export type CoreWorkEntryAutoDeleteCancelParams = z.output<
  typeof CoreWorkEntryAutoDeleteCancelParamsSchema
>;

export const CoreWorkEntryAutoDeleteCancelResultSchema = z.strictObject({
  cancelled: z.boolean(),
});
export type CoreWorkEntryAutoDeleteCancelResult = z.output<
  typeof CoreWorkEntryAutoDeleteCancelResultSchema
>;

export const CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES = {
  callerRefused: 'core.workEntry.autoDelete.callerRefused',
  botStorageUnavailable: 'core.workEntry.autoDelete.botStorageUnavailable',
  cancelledBeforeCommit: 'core.workEntry.autoDelete.cancelledBeforeCommit',
  handledMergeLimit: 'core.workEntry.autoDelete.handledMergeLimit',
} as const;

const common = {
  plane: 'core',
  domain: 'workEntry',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  error: inherentOperationErrorSchema([
    CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.callerRefused,
    CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
  ]),
} as const;

const queryError = inherentOperationErrorSchema([
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.callerRefused,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.cancelledBeforeCommit,
]);

const mutationError = inherentOperationErrorSchema([
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.callerRefused,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.cancelledBeforeCommit,
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.handledMergeLimit,
  CANOPY_OUTCOME_UNKNOWN_CODE,
]);

export const CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workEntry.autoDelete.list': defineCanopyQuery({
      ...common,
      error: queryError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read],
      params: CoreWorkEntryAutoDeleteListParamsSchema,
      result: CoreWorkEntryAutoDeleteListResultSchema,
    }),
    'core.workEntry.autoDelete.archiveOnMerge.get': defineCanopyQuery({
      ...common,
      error: queryError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read],
      params: CoreWorkEntryAutoDeleteArchiveOnMergeGetParamsSchema,
      result: CoreWorkEntryAutoDeleteArchiveOnMergeGetResultSchema,
    }),
    'core.workEntry.autoDelete.archiveOnMerge.listArmed': defineCanopyQuery({
      ...common,
      error: queryError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read],
      params: CoreWorkEntryAutoDeleteArchiveOnMergeListArmedParamsSchema,
      result: CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResultSchema,
    }),
  });

export const CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workEntry.autoDelete.set': defineCanopyInstruction({
      ...common,
      error: mutationError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteSetParamsSchema,
      result: CoreWorkEntryAutoDeleteSetResultSchema,
    }),
    'core.workEntry.autoDelete.disarm': defineCanopyInstruction({
      ...common,
      error: mutationError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteDisarmParamsSchema,
      result: CoreWorkEntryAutoDeleteDisarmResultSchema,
    }),
    'core.workEntry.autoDelete.resolveBranch': defineCanopyInstruction({
      ...common,
      error: mutationError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteResolveBranchParamsSchema,
      result: CoreWorkEntryAutoDeleteResolveBranchResultSchema,
    }),
    'core.workEntry.autoDelete.archiveOnMerge.set': defineCanopyInstruction({
      ...common,
      error: mutationError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteArchiveOnMergeSetParamsSchema,
      result: CoreWorkEntryAutoDeleteArchiveOnMergeSetResultSchema,
    }),
    'core.workEntry.autoDelete.archiveOnMerge.arm': defineCanopyInstruction({
      ...common,
      error: mutationError,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteArchiveOnMergeArmParamsSchema,
      result: CoreWorkEntryAutoDeleteArchiveOnMergeArmResultSchema,
    }),
    'core.workEntry.autoDelete.recordMergeAndArm': defineCanopyInstruction({
      ...common,
      error: inherentOperationErrorSchema([
        CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.callerRefused,
        CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable,
        CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.cancelledBeforeCommit,
        CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.handledMergeLimit,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteRecordMergeAndArmParamsSchema,
      result: CoreWorkEntryAutoDeleteRecordMergeAndArmResultSchema,
    }),
    'core.workEntry.autoDelete.cancel': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write],
      params: CoreWorkEntryAutoDeleteCancelParamsSchema,
      result: CoreWorkEntryAutoDeleteCancelResultSchema,
    }),
  });
