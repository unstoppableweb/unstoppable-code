import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  inherentOperationErrorSchema,
} from '../shared';

export const CORE_PULL_REQUEST_SPLIT_MAP_GRANTS = {
  read: 'core.pullRequest.splitMap.read',
  write: 'core.pullRequest.splitMap.write',
} as const;

export const CORE_PULL_REQUEST_SPLIT_MAP_FILE_MAX_BYTES = 8 * 1024 * 1024;

export const CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION = 2;

export const CORE_PULL_REQUEST_SPLIT_MAP_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.pullRequest.splitMap.read':
    CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
};

export const CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES = {
  incompatibleCheckpoint: 'core.pullRequest.splitMap.incompatibleCheckpoint',
  unavailable: 'core.pullRequest.splitMap.unavailable',
} as const;

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4_096);
const LONG_TEXT = z.string().max(262_144);
const URL_TEXT = z.string().max(2_048);
const BRANCH = z.string().max(1_024);
const PATH = z.string().max(4_096);
const TIMESTAMP = z.string().max(128);
const INDEX = z.number().int().nonnegative().max(1_000_000);
const PR_NUMBER = z.number().int().nonnegative().max(2_147_483_647);
const LIST_BOUND = 10_000;

const ChildChangeSchema = z.strictObject({
  file: PATH,
  hunks: z.union([
    z.literal('all'),
    z.array(z.number().int().nonnegative().max(1_000_000)).max(LIST_BOUND),
  ]),
});

const RenameSchema = z.strictObject({ from: PATH, to: PATH });

export const CorePullRequestSplitMapChildSchema = z.strictObject({
  index: INDEX,
  title: TEXT,
  type: z.enum(['refactor', 'feature']),
  branchName: BRANCH,
  baseBranch: BRANCH,
  dependsOn: z.array(INDEX).max(LIST_BOUND),
  changes: z.array(ChildChangeSchema).max(LIST_BOUND),
  renames: z.array(RenameSchema).max(LIST_BOUND).optional(),
  worktreeId: ID.optional(),
  prNumber: PR_NUMBER.optional(),
  prUrl: URL_TEXT.optional(),
  carveCommitSha: z.string().max(128).optional(),
  verifyStatus: z.enum(['pending', 'green', 'red', 'skipped']).optional(),
  prBodyBase: LONG_TEXT.optional(),
  prTitleGenerated: TEXT.optional(),
});

export const CorePullRequestSplitMapSchema = z.strictObject({
  version: z.literal(1),
  originalPrNumber: PR_NUMBER,
  originalPrUrl: URL_TEXT,
  originalBaseBranch: BRANCH,
  originalHeadBranch: BRANCH,
  originalHeadSha: z.string().max(128),
  originalPrTitle: TEXT.optional(),
  integrationBranch: BRANCH,
  integrationPrNumber: PR_NUMBER.optional(),
  integrationPrUrl: URL_TEXT.optional(),
  originalWorktreeId: z.string().max(512),
  children: z.array(CorePullRequestSplitMapChildSchema).max(LIST_BOUND),
  buildTestCommand: LONG_TEXT.optional(),
  planFingerprint: z.string().max(256).optional(),
  status: z.enum(['planning', 'executing', 'completed', 'failed', 'cancelled']),
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  retargetedDependentPrs: z
    .array(
      z.strictObject({
        prNumber: PR_NUMBER,
        prUrl: URL_TEXT,
        headBranch: BRANCH,
      }),
    )
    .max(LIST_BOUND)
    .optional(),
});
export type CorePullRequestSplitMap = z.output<
  typeof CorePullRequestSplitMapSchema
>;

export const CorePullRequestSplitMapReadParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitMapReadParams = z.output<
  typeof CorePullRequestSplitMapReadParamsSchema
>;

export const CorePullRequestSplitMapReadResultSchema = z.strictObject({
  map: CorePullRequestSplitMapSchema.nullable(),
});
export type CorePullRequestSplitMapReadResult = z.output<
  typeof CorePullRequestSplitMapReadResultSchema
>;

export const CorePullRequestSplitMapWriteParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  map: CorePullRequestSplitMapSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitMapWriteParams = z.output<
  typeof CorePullRequestSplitMapWriteParamsSchema
>;

export const CorePullRequestSplitMapWriteResultSchema = z.strictObject({
  written: z.literal(true),
});
export type CorePullRequestSplitMapWriteResult = z.output<
  typeof CorePullRequestSplitMapWriteResultSchema
>;

export const CorePullRequestSplitMapDeleteParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitMapDeleteParams = z.output<
  typeof CorePullRequestSplitMapDeleteParamsSchema
>;

export const CorePullRequestSplitMapDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
});
export type CorePullRequestSplitMapDeleteResult = z.output<
  typeof CorePullRequestSplitMapDeleteResultSchema
>;

const SPLIT_MAP_ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.incompatibleCheckpoint])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const SPLIT_MAP_WRITE_ERROR_SCHEMA = inherentOperationErrorSchema([
  CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.incompatibleCheckpoint,
  CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.unavailable,
]);

export const CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.splitMap.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read],
      params: CorePullRequestSplitMapReadParamsSchema,
      result: CorePullRequestSplitMapReadResultSchema,
      error: SPLIT_MAP_ERROR_SCHEMA,
    }),
  });

export const CORE_PULL_REQUEST_SPLIT_MAP_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.splitMap.write': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write],
      params: CorePullRequestSplitMapWriteParamsSchema,
      result: CorePullRequestSplitMapWriteResultSchema,
      error: SPLIT_MAP_WRITE_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitMap.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write],
      params: CorePullRequestSplitMapDeleteParamsSchema,
      result: CorePullRequestSplitMapDeleteResultSchema,
      error: SPLIT_MAP_WRITE_ERROR_SCHEMA,
    }),
  });
