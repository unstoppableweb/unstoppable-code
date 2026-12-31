import {
  BRANCH_PR_LIMIT,
  PullRequestActivityRowSchema,
} from '../../../pull-requests/activity';
import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

export const CORE_PULL_REQUEST_GRANTS = {
  read: 'core.pullRequest.read',
  write: 'core.pullRequest.write',
  lifecycleWrite: 'core.pullRequest.lifecycle.write',
} as const;

const OpaqueIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('Stable opaque identifier.');
const GitObjectIdSchema = z.string().regex(/^[a-fA-F0-9]{7,64}$/);
const TimestampSchema = z.iso
  .datetime({ offset: true })
  .describe('RFC 3339 timestamp with an offset.');

export const CORE_PULL_REQUEST_STATES = ['open', 'closed', 'merged'] as const;
export type CorePullRequestState = (typeof CORE_PULL_REQUEST_STATES)[number];

export const CorePullRequestCheckSchema = z.strictObject({
  checkId: OpaqueIdSchema,
  name: z.string().max(512),
  status: z.enum(['queued', 'in_progress', 'completed']),
  conclusion: z
    .enum([
      'success',
      'failure',
      'cancelled',
      'timed_out',
      'action_required',
      'neutral',
      'skipped',
    ])
    .nullable(),
  url: z.string().max(8192).nullable(),
  completedAt: TimestampSchema.nullable(),
});

export type CorePullRequestCheck = z.output<typeof CorePullRequestCheckSchema>;

export const CorePullRequestSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  integrationId: OpaqueIdSchema,
  repositoryId: OpaqueIdSchema,
  number: z.number().int().min(1),
  title: z.string().max(1024),
  body: z.string().max(200_000),
  url: z.string().max(8192),
  state: z.enum(CORE_PULL_REQUEST_STATES),
  draft: z.boolean(),
  baseBranch: z.string().max(512),
  baseSha: GitObjectIdSchema.nullable(),
  headBranch: z.string().max(512),
  headSha: GitObjectIdSchema,
  mergeable: z.enum(['unknown', 'mergeable', 'conflicting']),
  reviewDecision: z.enum([
    'none',
    'review_required',
    'approved',
    'changes_requested',
  ]),
  checks: z.array(CorePullRequestCheckSchema),
  reviewThreadCount: z.number().int().min(0),
  unresolvedReviewThreadCount: z.number().int().min(0),
  commentCount: z.number().int().min(0),
  updatedAt: TimestampSchema,
  revision: z.number().int().min(0),
  created: z.boolean().optional(),
});

export type CorePullRequest = z.output<typeof CorePullRequestSchema>;

export const CorePullRequestGetParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  refresh: z.boolean(),
  forMerge: z.boolean().optional(),
});

export type CorePullRequestGetParams = z.output<
  typeof CorePullRequestGetParamsSchema
>;

export const CorePullRequestListParamsSchema = z.strictObject({
  integrationId: OpaqueIdSchema.nullable(),
  repositoryId: OpaqueIdSchema.nullable(),
  states: z
    .array(z.enum(CORE_PULL_REQUEST_STATES))
    .max(CORE_PULL_REQUEST_STATES.length),
  cursor: OpaqueIdSchema.nullable(),
  query: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(200),
});

export type CorePullRequestListParams = z.output<
  typeof CorePullRequestListParamsSchema
>;

export const CorePullRequestListResultSchema = z.strictObject({
  pullRequests: z.array(CorePullRequestSchema),
  nextCursor: OpaqueIdSchema.nullable(),
});

export type CorePullRequestListResult = z.output<
  typeof CorePullRequestListResultSchema
>;

export const CorePullRequestCreateParamsSchema = z.strictObject({
  integrationId: OpaqueIdSchema,
  repositoryId: OpaqueIdSchema,
  title: z.string().min(1).max(1024).optional(),
  body: z.string().max(200_000).optional(),
  baseBranch: z.string().max(512),
  headBranch: z.string().max(512),
  expectedHeadSha: GitObjectIdSchema,
  draft: z.boolean(),
});

export type CorePullRequestCreateParams = z.output<
  typeof CorePullRequestCreateParamsSchema
>;

export const CorePullRequestPatchSchema = z.strictObject({
  title: z.string().min(1).max(1024).nullable(),
  body: z.string().max(200_000).nullable(),
  baseBranch: z.string().max(512).nullable(),
  draft: z.boolean().nullable(),
});

export type CorePullRequestPatch = z.output<typeof CorePullRequestPatchSchema>;

export const CorePullRequestUpdateParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  expectedRevision: z.number().int().min(0),
  patch: CorePullRequestPatchSchema,
});

export type CorePullRequestUpdateParams = z.output<
  typeof CorePullRequestUpdateParamsSchema
>;

export const CORE_PULL_REQUEST_MERGE_STRATEGIES = [
  'merge',
  'squash',
  'rebase',
] as const;

export const CorePullRequestMergeParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  expectedRevision: z.number().int().min(0),
  expectedHeadSha: GitObjectIdSchema,
  strategy: z.enum(CORE_PULL_REQUEST_MERGE_STRATEGIES).optional(),
  expectedBaseBranch: z.string().max(512).optional(),
  expectedHeadBranch: z.string().max(512).optional(),
});

export type CorePullRequestMergeParams = z.output<
  typeof CorePullRequestMergeParamsSchema
>;

export const CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION = 3;

export const CorePullRequestRefreshParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.pick({
    workspaceId: true,
    worktreeId: true,
    authorityId: true,
    targetId: true,
  }).required({ workspaceId: true, worktreeId: true }),
  repoId: OpaqueIdSchema.optional(),
  revision: z
    .union([z.literal(2), z.literal(CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION)])
    .optional(),
});

export type CorePullRequestRefreshParams = z.output<
  typeof CorePullRequestRefreshParamsSchema
>;

export const CorePullRequestRefreshSummarySchema = z.strictObject({
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  relatedPullRequests: z
    .array(PullRequestActivityRowSchema)
    .max(BRANCH_PR_LIMIT - 1)
    .optional(),
  number: z.number().int().min(1),
  url: z.string().max(8192),
  state: z.enum(CORE_PULL_REQUEST_STATES),
  draft: z.boolean(),
  title: z.string().max(1024),
  checkStatus: z.enum(['passing', 'failing', 'pending', 'neutral', 'none']),
  checks: z.array(
    z.strictObject({
      name: z.string().max(512),
      status: z.enum(['success', 'failure', 'pending', 'neutral']),
      url: z.string().max(8192).nullable(),
      executionState: z
        .enum([
          'queued',
          'running',
          'success',
          'failure',
          'cancelled',
          'timed_out',
          'skipped',
          'action_required',
          'neutral',
        ])
        .optional(),
    }),
  ),
  reviewDecision: CorePullRequestSchema.shape.reviewDecision,
  hasConflicts: z.boolean(),
  mergeReady: z.boolean(),
  unresolvedReviewThreadCount: z.number().int().min(0).nullable(),
  revision: CorePullRequestSchema.shape.revision,
  baseBranch: z.string().max(512).optional(),
  labels: z
    .array(
      z.strictObject({
        name: z.string().max(512),
        color: z.string().max(64),
        description: z.string().max(4096).nullable(),
      }),
    )
    .optional(),
  commentCount: z.number().int().min(0).optional(),
  updatedAt: TimestampSchema.optional(),
});

export const CorePullRequestRefreshRepositorySchema = z.strictObject({
  repositoryId: OpaqueIdSchema,
  repoId: OpaqueIdSchema.optional(),
  repoName: z.string().max(512),
  available: z.boolean(),
  pullRequestId: OpaqueIdSchema.nullable(),
  pullRequest: CorePullRequestRefreshSummarySchema.nullable(),
  baseBranch: z.string().max(512).nullable(),
  headBranch: z.string().max(512),
  headSha: GitObjectIdSchema.nullable(),
  prHeadSha: GitObjectIdSchema.nullable(),
  dirty: z.boolean(),
  ahead: z.number().int().min(0).nullable(),
  behind: z.number().int().min(0).nullable(),
  published: z.boolean(),
  commitsAheadOfBase: z.boolean().nullable(),
  canCreate: z.boolean(),
  createBlockedReason: z
    .enum([
      'pr_open',
      'pr_status_unavailable',
      'no_remote',
      'detached_head',
      'base_branch',
      'no_changes',
      'needs_pull',
      'worktree_asleep',
    ])
    .optional(),
  canMerge: z.boolean(),
  mergeBlockedReason: z
    .enum([
      'no_pr',
      'draft',
      'conflicts',
      'checks_failing',
      'checks_pending',
      'review_pending',
      'local_changes',
      'other_repo_changes',
      'not_ready',
    ])
    .optional(),
  mergeWarning: z.boolean(),
});

export const CorePullRequestRefreshResultSchema = z.strictObject({
  repositories: z.array(CorePullRequestRefreshRepositorySchema).min(1),
  refreshedAt: TimestampSchema,
  checkout: z
    .strictObject({
      branch: z.string().max(512).nullable(),
      upstream: z.string().max(1024).nullable(),
    })
    .nullable()
    .optional(),
});

export type CorePullRequestRefreshResult = z.output<
  typeof CorePullRequestRefreshResultSchema
>;

export const CorePullRequestAlignBaseParamsSchema = z.strictObject({
  repositoryId: OpaqueIdSchema,
  expectedPrNumber: z.number().int().min(1),
  baseBranch: z.string().min(1).max(512),
});

export type CorePullRequestAlignBaseParams = z.output<
  typeof CorePullRequestAlignBaseParamsSchema
>;

export const CorePullRequestAlignBaseResultSchema = z.strictObject({
  refresh: CorePullRequestRefreshResultSchema.nullable(),
});

export type CorePullRequestAlignBaseResult = z.output<
  typeof CorePullRequestAlignBaseResultSchema
>;

const CORE_PULL_REQUEST_READ_CODES = [
  'core.pullRequest.invalidId',
  'core.pullRequest.integrationUnavailable',
  'core.pullRequest.repositoryUnavailable',
  'core.pullRequest.notAuthenticated',
] as const;

export const CORE_PULL_REQUEST_GET_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.notFound',
] as const;

export const CORE_PULL_REQUEST_LIST_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.list.invalidFilter',
  'core.pullRequest.list.scopeUnsupported',
] as const;

export const CORE_PULL_REQUEST_CREATE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.create.invalidBranch',
  'core.pullRequest.create.headMissing',
  'core.pullRequest.create.headMismatch',
  'core.pullRequest.create.baseRejected',
  'core.pullRequest.projectionUnavailable',
  'core.pullRequest.noCredential',
  'core.pullRequest.idempotencyKeyReused',
] as const;

export const CORE_PULL_REQUEST_UPDATE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.notFound',
  'core.pullRequest.update.invalidPatch',
  'core.pullRequest.update.draftUnsupported',
  'core.pullRequest.update.revisionConflict',
  'core.pullRequest.update.baseRejected',
  'core.pullRequest.projectionUnavailable',
  'core.pullRequest.noCredential',
  'core.pullRequest.idempotencyKeyReused',
] as const;

export const CORE_PULL_REQUEST_MERGE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.notFound',
  'core.pullRequest.merge.headMismatch',
  'core.pullRequest.merge.revisionConflict',
  'core.pullRequest.merge.notMergeable',
  'core.pullRequest.merge.mergeQueueRequired',
  'core.pullRequest.projectionUnavailable',
  'core.pullRequest.idempotencyKeyReused',
] as const;

export const CORE_PULL_REQUEST_REFRESH_ERROR_CODES = [
  'core.pullRequest.repositoryUnavailable',
  'core.pullRequest.notAuthenticated',
] as const;

export const CORE_PULL_REQUEST_ALIGN_BASE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_READ_CODES,
  'core.pullRequest.alignBase.baseMismatch',
  'core.pullRequest.idempotencyKeyReused',
] as const;

export const CORE_PULL_REQUEST_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pullRequest.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestGetParamsSchema,
      result: CorePullRequestSchema,
      error: inherentOperationErrorSchema(CORE_PULL_REQUEST_GET_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
    'core.pullRequest.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestListParamsSchema,
      result: CorePullRequestListResultSchema,
      error: inherentOperationErrorSchema(CORE_PULL_REQUEST_LIST_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
  },
);

export const CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestCreateParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(CORE_PULL_REQUEST_CREATE_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: ['core.pullRequest.lifecycle.write'],
    }),
    'core.pullRequest.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestUpdateParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(CORE_PULL_REQUEST_UPDATE_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: ['core.pullRequest.lifecycle.write'],
    }),
  });

export const CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.merge': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestMergeParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(CORE_PULL_REQUEST_MERGE_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: ['core.pullRequest.lifecycle.write'],
    }),
  });

export const CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestRefreshParamsSchema,
      result: CorePullRequestRefreshResultSchema,
      error: inherentOperationErrorSchema(
        CORE_PULL_REQUEST_REFRESH_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.write'],
    }),
  });

export const CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.alignBase': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestAlignBaseParamsSchema,
      result: CorePullRequestAlignBaseResultSchema,
      error: keyedOperationErrorSchema(
        CORE_PULL_REQUEST_ALIGN_BASE_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: ['core.pullRequest.write'],
    }),
  });

export const CorePullRequestCloseParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  expectedRevision: z.number().int().min(0),
});
export type CorePullRequestCloseParams = z.output<
  typeof CorePullRequestCloseParamsSchema
>;

export const CorePullRequestReopenParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  expectedRevision: z.number().int().min(0),
});
export type CorePullRequestReopenParams = z.output<
  typeof CorePullRequestReopenParamsSchema
>;

export const CorePullRequestLabelsReplaceParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  labels: z.array(z.string().min(1).max(512)).max(100),
});
export type CorePullRequestLabelsReplaceParams = z.output<
  typeof CorePullRequestLabelsReplaceParamsSchema
>;

export const CorePullRequestReviewersRequestParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  reviewers: z.array(z.string().min(1).max(100)).max(15),
});
export type CorePullRequestReviewersRequestParams = z.output<
  typeof CorePullRequestReviewersRequestParamsSchema
>;

const CORE_PULL_REQUEST_LIFECYCLE_BASE_CODES = [
  'core.pullRequest.invalidId',
  'core.pullRequest.repositoryUnavailable',
  'core.pullRequest.notAuthenticated',
  'core.pullRequest.notFound',
  'core.pullRequest.projectionUnavailable',
  'core.pullRequest.noCredential',
  'core.pullRequest.idempotencyKeyReused',
] as const;

export const CORE_PULL_REQUEST_CLOSE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_LIFECYCLE_BASE_CODES,
  'core.pullRequest.close.revisionConflict',
] as const;

export const CORE_PULL_REQUEST_REOPEN_ERROR_CODES = [
  ...CORE_PULL_REQUEST_LIFECYCLE_BASE_CODES,
  'core.pullRequest.reopen.revisionConflict',
] as const;

export const CORE_PULL_REQUEST_LABELS_REPLACE_ERROR_CODES = [
  ...CORE_PULL_REQUEST_LIFECYCLE_BASE_CODES,
] as const;

export const CORE_PULL_REQUEST_REVIEWERS_REQUEST_ERROR_CODES = [
  ...CORE_PULL_REQUEST_LIFECYCLE_BASE_CODES,
] as const;

export const CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.close': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestCloseParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(CORE_PULL_REQUEST_CLOSE_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: [CORE_PULL_REQUEST_GRANTS.lifecycleWrite],
    }),
    'core.pullRequest.reopen': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestReopenParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(CORE_PULL_REQUEST_REOPEN_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: [CORE_PULL_REQUEST_GRANTS.lifecycleWrite],
    }),
  });

export const CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.labels.replace': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestLabelsReplaceParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(
        CORE_PULL_REQUEST_LABELS_REPLACE_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: [CORE_PULL_REQUEST_GRANTS.write],
    }),
    'core.pullRequest.reviewers.request': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestReviewersRequestParamsSchema,
      result: CorePullRequestSchema,
      error: keyedOperationErrorSchema(
        CORE_PULL_REQUEST_REVIEWERS_REQUEST_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: [CORE_PULL_REQUEST_GRANTS.write],
    }),
  });
export * from './picker';
export * from './reference-preview';
