import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyRetryDirectiveSchema,
} from '../errors';
import {
  OperationKindSchema,
  OperationStatusSchema,
} from '../core/operation/schemas';
import { WORKER_GIT_GRANTS } from './git';
import {
  WorkerGitCheckoutScopeSchema,
  WorkerGitExpectedHeadSchema,
  WorkerGitObjectIdSchema,
} from './git-branch-writes';
import { WORKER_GIT_PATHS_MAX_ITEMS } from './git-changes';

const WorkerGitSyncRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[3],
]);

export const WORKER_GIT_FETCH_ERROR_CODES = [
  'worker.git.fetch.invalidScope',
  'worker.git.fetch.scopeUnsupported',
  'worker.git.fetch.callerRefused',
] as const;

export type WorkerGitFetchErrorCode =
  (typeof WORKER_GIT_FETCH_ERROR_CODES)[number];

export const WorkerGitFetchParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  prune: z.boolean(),
});

export type WorkerGitFetchParams = z.output<typeof WorkerGitFetchParamsSchema>;

export const WorkerGitFetchResultSchema = z.strictObject({
  remote: z.literal('origin'),
  pruned: z.boolean(),
});

export type WorkerGitFetchResult = z.output<typeof WorkerGitFetchResultSchema>;

export const WorkerGitFetchErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_FETCH_ERROR_CODES).optional(),
  retry: WorkerGitSyncRetryDirectiveSchema,
});

export const WORKER_GIT_PULL_ERROR_CODES = [
  'worker.git.pull.invalidScope',
  'worker.git.pull.scopeUnsupported',
  'worker.git.pull.callerRefused',
  'worker.git.pull.headChanged',
] as const;

export type WorkerGitPullErrorCode =
  (typeof WORKER_GIT_PULL_ERROR_CODES)[number];

export const WORKER_GIT_PULL_STRATEGIES = ['fast-forward', 'rebase'] as const;

export type WorkerGitPullStrategy = (typeof WORKER_GIT_PULL_STRATEGIES)[number];

export const WorkerGitPullParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  branch: z.string(),
  strategy: z.enum(WORKER_GIT_PULL_STRATEGIES),
  expected: WorkerGitExpectedHeadSchema.optional(),
  expectedHeadSha: z.string().optional(),
});

export type WorkerGitPullParams = z.output<typeof WorkerGitPullParamsSchema>;

export const WORKER_GIT_PULL_CONFLICTS = ['rebase', 'autostash'] as const;

export type WorkerGitPullConflict = (typeof WORKER_GIT_PULL_CONFLICTS)[number];

export const WorkerGitPullResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('pulled') }),
  z.strictObject({
    outcome: z.literal('conflict'),
    conflict: z.enum(WORKER_GIT_PULL_CONFLICTS),
  }),
]);

export type WorkerGitPullResult = z.output<typeof WorkerGitPullResultSchema>;

export const WorkerGitPullErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_PULL_ERROR_CODES).optional(),
  retry: WorkerGitSyncRetryDirectiveSchema,
});

export const WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.fetch': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitFetchParamsSchema,
      result: WorkerGitFetchResultSchema,
      error: WorkerGitFetchErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.pull': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitPullParamsSchema,
      result: WorkerGitPullResultSchema,
      error: WorkerGitPullErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });

export const WORKER_GIT_COMMIT_ERROR_CODES = [
  'worker.git.commit.invalidScope',
  'worker.git.commit.scopeUnsupported',
  'worker.git.commit.callerRefused',
  'worker.git.commit.headChanged',
  'worker.git.commit.nothingToCommit',
] as const;

export type WorkerGitCommitErrorCode =
  (typeof WORKER_GIT_COMMIT_ERROR_CODES)[number];

export const WORKER_GIT_COMMIT_SCHEMA_REVISION = 2;

export const WorkerGitCommitParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  message: z.string().max(100_000).optional(),
  paths: z.array(z.string()).max(WORKER_GIT_PATHS_MAX_ITEMS).optional(),
  expectedHeadSha: z.string(),
  expected: WorkerGitExpectedHeadSchema.optional(),
  amend: z.boolean().optional(),
  sign: z.boolean().optional(),
  revision: z.literal(WORKER_GIT_COMMIT_SCHEMA_REVISION).optional(),
});

export type WorkerGitCommitParams = z.output<
  typeof WorkerGitCommitParamsSchema
>;

export const WorkerGitOperationHandleSchema = z.strictObject({
  operationId: z.string().min(1).max(512),
  kind: OperationKindSchema,
  status: OperationStatusSchema,
});

export type WorkerGitOperationHandle = z.output<
  typeof WorkerGitOperationHandleSchema
>;

export const WorkerGitCommitResultSchema =
  WorkerGitOperationHandleSchema.extend({
    headSha: WorkerGitObjectIdSchema.optional(),
  });

export type WorkerGitCommitResult = z.output<
  typeof WorkerGitCommitResultSchema
>;

export const WorkerGitCommitErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_COMMIT_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const WORKER_GIT_PUSH_ERROR_CODES = [
  'worker.git.push.invalidScope',
  'worker.git.push.scopeUnsupported',
  'worker.git.push.callerRefused',
  'worker.git.push.headChanged',
  'worker.git.push.remoteChanged',
  'worker.git.push.rejected',
] as const;

export type WorkerGitPushErrorCode =
  (typeof WORKER_GIT_PUSH_ERROR_CODES)[number];

export const WorkerGitPushParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  remote: z.string(),
  branch: z.string(),
  expectedLocalHeadSha: z.string(),
  expectedRemoteHeadSha: z.string().nullable().optional(),
  setUpstream: z.boolean().optional(),
});

export type WorkerGitPushParams = z.output<typeof WorkerGitPushParamsSchema>;

export const WorkerGitPushErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_PUSH_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.commit': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCommitParamsSchema,
      result: WorkerGitCommitResultSchema,
      error: WorkerGitCommitErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.push': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitPushParamsSchema,
      result: WorkerGitOperationHandleSchema,
      error: WorkerGitPushErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });
