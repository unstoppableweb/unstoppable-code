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
  /**
   * `core.pullRequest.{create,update,merge}` only, apart from `write` so that
   * holding it never admits refresh, align base, split or review publishing
   * (CAN-4109 E1). The daemon grants it to the launching desktop's peer.
   */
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

/** The full pull-request projection returned by get/list and PR writes. */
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
  /**
   * Only on a `core.pullRequest.create` answer, and only when that core sent
   * the create itself (CAN-9827). Absent when it adopted the head branch's
   * open pull request, replayed a key, or does not say.
   */
  created: z.boolean().optional(),
});

export type CorePullRequest = z.output<typeof CorePullRequestSchema>;

export const CorePullRequestGetParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
  refresh: z.boolean(),
  /** Restrict daemon preflight to the credential available to merge. */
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
  /** Absent, a core that can write one generates the title and body. */
  title: z.string().min(1).max(1024).optional(),
  /** Absent with a title, the body is empty. */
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
  /** The projection's `revision` the caller read; any other refuses the merge. */
  expectedRevision: z.number().int().min(0),
  expectedHeadSha: GitObjectIdSchema,
  /** Absent, the repository's preferred method. */
  strategy: z.enum(CORE_PULL_REQUEST_MERGE_STRATEGIES).optional(),
  /** The base and head branches the caller saw; another refuses the merge. */
  expectedBaseBranch: z.string().max(512).optional(),
  expectedHeadBranch: z.string().max(512).optional(),
});

export type CorePullRequestMergeParams = z.output<
  typeof CorePullRequestMergeParamsSchema
>;

/**
 * The minor schema revision `core.pullRequest.refresh` serves (protocol rule
 * 5, CAN-6093): revision 2 adds what the cloud pull request panel shows that
 * revision 1 leaves out. Revision 3 adds branch PRs and per-PR line counts. A client asks for it with `revision` only when the
 * runtime advertises it; a client that does not ask gets revision 1 output.
 */
export const CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION = 3;

export const CorePullRequestRefreshParamsSchema = z.strictObject({
  /** The caller's worktree. */
  scope: CanopyWorkspaceScopeSchema.pick({
    workspaceId: true,
    worktreeId: true,
    authorityId: true,
    targetId: true,
  }).required({ workspaceId: true, worktreeId: true }),
  /**
   * One repository, as a Git checkout scope names it. Absent, every
   * repository of the worktree.
   */
  repoId: OpaqueIdSchema.optional(),
  /** Ask only for a revision advertised by the runtime. */
  revision: z
    .union([z.literal(2), z.literal(CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION)])
    .optional(),
});

export type CorePullRequestRefreshParams = z.output<
  typeof CorePullRequestRefreshParamsSchema
>;

/**
 * The pull request a refresh found, as the refresh read it: the summary the
 * pull request actions show, not the full `core.pullRequest.get` projection.
 */
export const CorePullRequestRefreshSummarySchema = z.strictObject({
  /** Revision 3. Only the primary PR is actionable. */
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  relatedPullRequests: z
    .array(PullRequestActivityRowSchema)
    .max(BRANCH_PR_LIMIT - 1)
    .optional(),
  number: z.number().int().min(1),
  url: z.string().max(8192),
  state: z.enum(CORE_PULL_REQUEST_STATES),
  /** An open draft. */
  draft: z.boolean(),
  title: z.string().max(1024),
  /** Every check of the head together; `none` without checks. */
  checkStatus: z.enum(['passing', 'failing', 'pending', 'neutral', 'none']),
  checks: z.array(
    z.strictObject({
      name: z.string().max(512),
      status: z.enum(['success', 'failure', 'pending', 'neutral']),
      url: z.string().max(8192).nullable(),
      /** Revision 2: GitHub's finer state; absent when unrecognized. */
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
  /** GitHub's checks, reviews and mergeability all allow a merge. */
  mergeReady: z.boolean(),
  /** Null when the review threads could not be read. */
  unresolvedReviewThreadCount: z.number().int().min(0).nullable(),
  /** As `core.pullRequest.get` projects it; merge sends it back. */
  revision: CorePullRequestSchema.shape.revision,
  /** Revision 2: the pull request's base branch on GitHub. */
  baseBranch: z.string().max(512).optional(),
  /** Revision 2: its labels, in GitHub's order. */
  labels: z
    .array(
      z.strictObject({
        name: z.string().max(512),
        /** Hex without `#`; empty when GitHub gave none. */
        color: z.string().max(64),
        description: z.string().max(4096).nullable(),
      }),
    )
    .optional(),
  /** Revision 2: conversation and review comments together. */
  commentCount: z.number().int().min(0).optional(),
  /** Revision 2: GitHub's last update, as GitHub wrote it. */
  updatedAt: TimestampSchema.optional(),
});

/** One repository's pull request and action eligibility, the root first. */
export const CorePullRequestRefreshRepositorySchema = z.strictObject({
  repositoryId: OpaqueIdSchema,
  /**
   * Revision 2: the id a Git checkout scope names this repository by (its
   * checkout id in a multi-repository worktree), which `repoId` takes.
   */
  repoId: OpaqueIdSchema.optional(),
  /** The name the repository shows in a multi-repository worktree. */
  repoName: z.string().max(512),
  /** False when this repository could not be read; the others still answer. */
  available: z.boolean(),
  /**
   * The pull request found for the branch (the open one, else the newest)
   * and recorded; `core.pullRequest.get` reads it in full. Null with none.
   */
  pullRequestId: OpaqueIdSchema.nullable(),
  /** Null exactly when `pullRequestId` is. */
  pullRequest: CorePullRequestRefreshSummarySchema.nullable(),
  /** The tracked base a new pull request targets; null when unresolved. */
  baseBranch: z.string().max(512).nullable(),
  headBranch: z.string().max(512),
  /**
   * The head eligibility was decided from (with the sandbox asleep, the open
   * pull request's); null when unreadable. Create sends it back.
   */
  headSha: GitObjectIdSchema.nullable(),
  /** The open pull request's head on GitHub, which merge sends back. */
  prHeadSha: GitObjectIdSchema.nullable(),
  /** Uncommitted changes; false when the checkout could not be read. */
  dirty: z.boolean(),
  /** Commits not on the upstream; null without an upstream or a read. */
  ahead: z.number().int().min(0).nullable(),
  /** Upstream commits not in the head; null without an upstream or a read. */
  behind: z.number().int().min(0).nullable(),
  /** The branch has an upstream. */
  published: z.boolean(),
  /** The branch has commits its base does not; null when unknown. */
  commitsAheadOfBase: z.boolean().nullable(),
  canCreate: z.boolean(),
  /** Set exactly when `canCreate` is false. */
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
  /** Set exactly when `canMerge` is false. */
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
  /** Merge is offered with a warning: unresolved or unknown review threads. */
  mergeWarning: z.boolean(),
});

export const CorePullRequestRefreshResultSchema = z.strictObject({
  repositories: z.array(CorePullRequestRefreshRepositorySchema).min(1),
  refreshedAt: TimestampSchema,
  /**
   * Revision 2: the first repository's checkout as sampled, without waking:
   * its branch (null when detached) and upstream (null without one). Null
   * when it could not be sampled.
   */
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

/**
 * Align base (the cloud panel's "Align base branch with PR?"): the worktree
 * repository adopts the base its open pull request targets. The pull
 * request is never retargeted and nothing is rebased. The caller fetches
 * first (`worker.git.fetch`).
 */
export const CorePullRequestAlignBaseParamsSchema = z.strictObject({
  /** A repository a refresh listed; re-resolved for the caller each call. */
  repositoryId: OpaqueIdSchema,
  /** The open pull request whose base the repository adopts. */
  expectedPrNumber: z.number().int().min(1),
  /** The base the caller saw on it; another base refuses the call. */
  baseBranch: z.string().min(1).max(512),
});

export type CorePullRequestAlignBaseParams = z.output<
  typeof CorePullRequestAlignBaseParamsSchema
>;

export const CorePullRequestAlignBaseResultSchema = z.strictObject({
  /**
   * The worktree as `core.pullRequest.refresh` revision 2 answers it, after
   * the base was recorded; null when that read failed (the base is still
   * recorded, and a refresh shows it).
   */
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
  // CAN-9827: the core holds no GitHub credential; nothing was sent.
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
  // CAN-9827: the core holds no GitHub credential; nothing was sent.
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

/** Pull request reads, served by the desktop dispatcher (CAN-4109). */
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

/** Pull request create and update, served by the desktop dispatcher (CAN-4109). */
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

/**
 * Composed for the web core (CAN-5714) and desktop dispatcher (CAN-4728).
 * The packaged daemon does not register merge before GitHub enablement.
 */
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

/**
 * Served by the web core only (CAN-6115): the cloud Git panel's refresh. The
 * desktop dispatcher does not compose it, so it answers
 * `capability_unavailable`. Inherent: each call records what it then reads.
 */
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

/**
 * Served by the web core only (CAN-6093): the cloud Git panel's Align base.
 * The desktop dispatcher does not compose it, so it answers
 * `capability_unavailable`; desktop aligns its base locally.
 */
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

// ---------------------------------------------------------------------------
// CAN-9912: PR lifecycle (close/reopen) and metadata (labels/reviewers) writes
// ---------------------------------------------------------------------------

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
  // CAN-9912: the daemon vault has no stored GitHub credential; nothing was sent.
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

/** close and reopen: require `lifecycleWrite`. */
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

/** labels.replace and reviewers.request: require `write`. */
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
export * from './reference-preview';
