import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
} from '../errors';
import { WORKER_GIT_GRANTS } from './git';

export const WorkerGitCheckoutScopeSchema = CanopyWorkspaceScopeSchema.pick({
  workspaceId: true,
  worktreeId: true,
  repoId: true,
  authorityId: true,
  targetId: true,
}).required({ workspaceId: true, worktreeId: true });

export type WorkerGitCheckoutScope = z.output<
  typeof WorkerGitCheckoutScopeSchema
>;

export const WorkerGitExpectedHeadSchema = z.strictObject({
  branch: z.string().min(1),
});

const WorkerGitWriteRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[3],
]);

export const WORKER_GIT_CHECKOUT_ERROR_CODES = [
  'worker.git.checkout.invalidScope',
  'worker.git.checkout.scopeUnsupported',
  'worker.git.checkout.callerRefused',
  'worker.git.checkout.uncommittedChanges',
  'worker.git.checkout.branchOccupied',
  'worker.git.checkout.branchNotFound',
  'worker.git.checkout.headChanged',
] as const;

export type WorkerGitCheckoutErrorCode =
  (typeof WORKER_GIT_CHECKOUT_ERROR_CODES)[number];

export const WorkerGitCheckoutParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  branch: z.string(),
  remote: z.boolean().optional(),
  expected: WorkerGitExpectedHeadSchema.optional(),
});

export type WorkerGitCheckoutParams = z.output<
  typeof WorkerGitCheckoutParamsSchema
>;

export const WorkerGitCheckoutResultSchema = z.strictObject({
  branch: z.string(),
});

export type WorkerGitCheckoutResult = z.output<
  typeof WorkerGitCheckoutResultSchema
>;

export const WorkerGitCheckoutErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_CHECKOUT_ERROR_CODES).optional(),
  retry: WorkerGitWriteRetryDirectiveSchema,
});

export const WORKER_GIT_BRANCH_CREATE_ERROR_CODES = [
  'worker.git.branch.invalidScope',
  'worker.git.branch.scopeUnsupported',
  'worker.git.branch.callerRefused',
  'worker.git.branch.uncommittedChanges',
  'worker.git.branch.invalidName',
  'worker.git.branch.invalidStartPoint',
  'worker.git.branch.headChanged',
  'worker.git.branch.creationIncomplete',
] as const;

export type WorkerGitBranchCreateErrorCode =
  (typeof WORKER_GIT_BRANCH_CREATE_ERROR_CODES)[number];

export const WorkerGitBranchStartPointSchema = z.strictObject({
  branch: z.string(),
  remote: z.boolean(),
  source: z.literal('catalog').optional(),
});

export const WorkerGitBranchCreateParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  name: z.string(),
  startPoint: WorkerGitBranchStartPointSchema,
  expected: WorkerGitExpectedHeadSchema.optional(),
});

export type WorkerGitBranchCreateParams = z.output<
  typeof WorkerGitBranchCreateParamsSchema
>;

export const WorkerGitBranchCreateResultSchema = z.strictObject({
  branch: z.string(),
  warning: z
    .strictObject({
      code: z.literal('checkout-command-failed'),
      upstream: z.enum(['configured', 'partial', 'unset']),
    })
    .optional(),
});

export type WorkerGitBranchCreateResult = z.output<
  typeof WorkerGitBranchCreateResultSchema
>;

export const WorkerGitBranchCreateErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(WORKER_GIT_BRANCH_CREATE_ERROR_CODES).optional(),
    retry: WorkerGitWriteRetryDirectiveSchema,
  },
);

export const WORKER_GIT_BRANCH_RENAME_ERROR_CODES = [
  'worker.git.branch.invalidScope',
  'worker.git.branch.scopeUnsupported',
  'worker.git.branch.callerRefused',
  'worker.git.branch.invalidName',
  'worker.git.branch.nameUnavailable',
  'worker.git.branch.headChanged',
] as const;

export type WorkerGitBranchRenameErrorCode =
  (typeof WORKER_GIT_BRANCH_RENAME_ERROR_CODES)[number];

export const WorkerGitBranchRenameParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  name: z.string(),
  expected: WorkerGitExpectedHeadSchema.optional(),
});

export type WorkerGitBranchRenameParams = z.output<
  typeof WorkerGitBranchRenameParamsSchema
>;

export const WorkerGitBranchRenameResultSchema = z.strictObject({
  branch: z.string(),
});

export type WorkerGitBranchRenameResult = z.output<
  typeof WorkerGitBranchRenameResultSchema
>;

export const WorkerGitBranchRenameErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(WORKER_GIT_BRANCH_RENAME_ERROR_CODES).optional(),
    retry: WorkerGitWriteRetryDirectiveSchema,
  },
);

export const WorkerGitRecordedRepositoryScopeSchema =
  CanopyWorkspaceScopeSchema.pick({
    workspaceId: true,
    repoId: true,
    authorityId: true,
    targetId: true,
  }).required({ workspaceId: true });

export type WorkerGitRecordedRepositoryScope = z.output<
  typeof WorkerGitRecordedRepositoryScopeSchema
>;

export const WORKER_GIT_BRANCH_DELETE_ERROR_CODES = [
  'worker.git.branch.invalidScope',
  'worker.git.branch.scopeUnsupported',
  'worker.git.branch.callerRefused',
  'worker.git.branch.invalidName',
  'worker.git.branch.checkedOut',
  'worker.git.branch.protected',
  'worker.git.branch.headChanged',
] as const;

export type WorkerGitBranchDeleteErrorCode =
  (typeof WORKER_GIT_BRANCH_DELETE_ERROR_CODES)[number];

export const WorkerGitObjectIdSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const WorkerGitBranchDeletionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('merged') }),
  z.strictObject({ kind: z.literal('force') }),
  z.strictObject({ kind: z.literal('tip'), tip: WorkerGitObjectIdSchema }),
  z.strictObject({
    kind: z.literal('forceAtTip'),
    tip: WorkerGitObjectIdSchema,
  }),
]);

export type WorkerGitBranchDeletion = z.output<
  typeof WorkerGitBranchDeletionSchema
>;

export const WorkerGitBranchDeleteParamsSchema = z.strictObject({
  scope: WorkerGitRecordedRepositoryScopeSchema,
  branch: z.string(),
  deletion: WorkerGitBranchDeletionSchema,
});

export type WorkerGitBranchDeleteParams = z.output<
  typeof WorkerGitBranchDeleteParamsSchema
>;

export const WorkerGitBranchDeleteResultSchema = z.strictObject({
  branch: z.string(),
});

export type WorkerGitBranchDeleteResult = z.output<
  typeof WorkerGitBranchDeleteResultSchema
>;

export const WorkerGitBranchDeleteErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(WORKER_GIT_BRANCH_DELETE_ERROR_CODES).optional(),
    retry: WorkerGitWriteRetryDirectiveSchema,
  },
);

export const WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.checkout': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutParamsSchema,
      result: WorkerGitCheckoutResultSchema,
      error: WorkerGitCheckoutErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.branch.create': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitBranchCreateParamsSchema,
      result: WorkerGitBranchCreateResultSchema,
      error: WorkerGitBranchCreateErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });

export const WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.branch.rename': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitBranchRenameParamsSchema,
      result: WorkerGitBranchRenameResultSchema,
      error: WorkerGitBranchRenameErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.branch.delete': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitBranchDeleteParamsSchema,
      result: WorkerGitBranchDeleteResultSchema,
      error: WorkerGitBranchDeleteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });
