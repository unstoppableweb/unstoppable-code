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
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES,
  REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES,
} from '../../../remote-control/shell';
import { inherentOperationErrorSchema } from '../shared';

/*
 * The pull request poller's control surface (CAN-9912 S3): the operations
 * Electron main's GitHub poller (`main/lib/github-poller.ts`) exposes to the
 * rest of the desktop, for core-daemon to serve once the poller moves there.
 * Only the launching desktop's proven peer holds the grant. Foreground
 * selection runs independently of the snapshot writer and sweep host.
 *
 * The PR status schemas mirror `@canopy/desktop-shared/types/github`
 * (`WorktreePrStatus` and its parts). They are non-strict objects because
 * `tracked.sync` carries the status a worktree row persisted, which an older
 * build may have written with fields this build no longer knows.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_PULL_REQUEST_POLLER_GRANTS = {
  host: 'core.pullRequest.poller.host',
} as const;

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4096);
const LINK = z.string().max(4096);
const TIMESTAMP = z.string().min(1).max(64);
const COUNT = z.number().int().nonnegative().max(1_000_000_000);

export const CorePullRequestPrStateSchema = z.enum([
  'open',
  'merged',
  'closed',
  'draft',
]);
export const CorePullRequestCheckStatusSchema = z.enum([
  'passing',
  'failing',
  'pending',
  'neutral',
  'none',
]);
export const CorePullRequestReviewStatusSchema = z.enum([
  'approved',
  'changes_requested',
  'pending',
  'none',
]);

export const CorePullRequestCheckDetailSchema = z.object({
  name: TEXT,
  status: CorePullRequestCheckStatusSchema,
  executionState: z
    .enum(REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES)
    .optional(),
  detailsUrl: LINK.nullable(),
});

export const CorePullRequestReviewerSchema = z.object({
  login: TEXT,
  state: z.enum(['approved', 'changes_requested', 'pending']),
});

export const CorePullRequestLabelSchema = z.object({
  name: TEXT,
  color: z.string().max(64),
  description: TEXT.nullable(),
});

export const CorePullRequestMergeQueueStatusSchema = z.object({
  required: z.boolean().optional(),
  inQueue: z.boolean().optional(),
  position: z.number().int().nonnegative().max(1_000_000).nullable().optional(),
  phase: z.enum(REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES).optional(),
  estimatedSecondsToMerge: z.number().nonnegative().max(1e12).optional(),
  observedAt: TIMESTAMP.optional(),
});

/** One repository's pull request, as the poller last verified it. */
export const CorePullRequestStatusDataSchema = z.object({
  prNumber: z.number().int().nonnegative().max(1_000_000_000),
  prUrl: LINK,
  headSha: z.string().max(128).optional(),
  state: CorePullRequestPrStateSchema,
  title: TEXT,
  /** Truncated by the reader to 240 characters. */
  body: TEXT.optional(),
  checkStatus: CorePullRequestCheckStatusSchema,
  checkDetails: z.array(CorePullRequestCheckDetailSchema).max(10_000),
  reviewStatus: CorePullRequestReviewStatusSchema,
  reviewers: z.array(CorePullRequestReviewerSchema).max(10_000),
  labels: z.array(CorePullRequestLabelSchema).max(1000).optional(),
  hasConflicts: z.boolean(),
  mergeable: z.boolean().nullable().optional(),
  mergeableState: z.string().max(64).nullable().optional(),
  commentCount: COUNT,
  unresolvedReviewThreadCount: COUNT.optional(),
  mergeQueue: CorePullRequestMergeQueueStatusSchema.optional(),
  updatedAt: TIMESTAMP,
  openedAt: TIMESTAMP.optional(),
  mergedAt: TIMESTAMP.optional(),
  baseRefName: TEXT.optional(),
  additions: COUNT.optional(),
  deletions: COUNT.optional(),
  changedFiles: COUNT.optional(),
});
export type CorePullRequestStatusData = z.output<
  typeof CorePullRequestStatusDataSchema
>;

export const CorePullRequestRepoStatusSchema = z.object({
  repoId: ID,
  repoName: TEXT,
  /** Null when the branch has no pull request. */
  status: CorePullRequestStatusDataSchema.nullable(),
  /** True only when the provider verified the branch's PR state. */
  prLookupAvailable: z.boolean().optional(),
});

/** A worktree's pull request status, one entry per repository. */
export const CorePullRequestWorktreeStatusSchema = z.object({
  repos: z.array(CorePullRequestRepoStatusSchema).max(500),
  lastCheckedAt: TIMESTAMP,
});
export type CorePullRequestWorktreeStatus = z.output<
  typeof CorePullRequestWorktreeStatusSchema
>;

const TargetFields = { projectId: ID, worktreeId: ID };

export const CorePullRequestPollerRefreshParamsSchema = z.strictObject({
  ...TargetFields,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

/** `status` is null when the worktree is not tracked or has no target. */
export const CorePullRequestPollerRefreshResultSchema = z.strictObject({
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});

/** Both ids, or both null to clear the foreground worktree. */
export const CorePullRequestPollerForegroundSetParamsSchema = z.strictObject({
  projectId: ID.nullable(),
  worktreeId: ID.nullable(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

/** `tracked` is false when nothing is in the foreground afterwards. */
export const CorePullRequestPollerForegroundSetResultSchema = z.strictObject({
  tracked: z.boolean(),
  /** Until the sweep moves, the desktop timer projects this selection only
   * onto the same incarnation of the tracked worktree. */
  foreground: z
    .strictObject({
      ...TargetFields,
      createdAt: TIMESTAMP,
      focusedIntervalMs: z.number().int().positive().max(2_147_483_647),
    })
    .optional(),
});

/** A worktree row the poller tracks, from the caller's workspace list. */
export const CorePullRequestPollerTrackedWorktreeSchema = z.strictObject({
  worktreeId: ID,
  /** Required to start tracking; a different one names a new worktree. */
  createdAt: z.string().min(1).max(128).optional(),
  /** A pre-UUID worktree's storage name. */
  storageKey: ID.optional(),
  /** The status the row persisted, which seeds the poller's cadence. */
  lastKnownPrStatus: CorePullRequestWorktreeStatusSchema.nullable().optional(),
});

/**
 * The complete set of non-cowork workspaces to track. Tracked worktrees not
 * listed stop being tracked, unless their workspace is in
 * `preserveProjectIds`.
 */
export const CorePullRequestPollerTrackedSyncParamsSchema = z.strictObject({
  workspaces: z
    .array(
      z.strictObject({
        projectId: ID,
        worktrees: z
          .array(CorePullRequestPollerTrackedWorktreeSchema)
          .max(10_000),
      }),
    )
    .max(10_000),
  preserveProjectIds: z.array(ID).max(10_000).optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

/** How many worktrees the poller tracks after the sync. */
export const CorePullRequestPollerTrackedSyncResultSchema = z.strictObject({
  tracked: z.number().int().nonnegative().max(100_000_000),
});

export const CorePullRequestPollerHookActiveGetParamsSchema = z.strictObject({
  ...TargetFields,
  /** Workspace repository id. Ignored in a single-repo project. */
  repoId: ID.optional(),
  /** A PR hook trigger name, for example `pr:merged`. */
  triggerName: z.string().min(1).max(128),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/** Whether a configured hook would run for the trigger and is not paused. */
export const CorePullRequestPollerHookActiveGetResultSchema = z.strictObject({
  active: z.boolean(),
});

const POLLER_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.poller.unavailable',
]);

const POLLER_OPERATION = {
  plane: 'core',
  domain: 'pullRequest',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
  error: POLLER_ERROR_SCHEMA,
} as const;

export const CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.poller.hookActive.get': defineCanopyQuery({
      ...POLLER_OPERATION,
      params: CorePullRequestPollerHookActiveGetParamsSchema,
      result: CorePullRequestPollerHookActiveGetResultSchema,
    }),
  });

export const CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Records the outcome in the refresh ledger, where a failure counts
    // once per call, so a replayed refresh is not idempotent.
    'core.pullRequest.poller.refresh': defineCanopyInstruction({
      ...POLLER_OPERATION,
      idempotency: 'none',
      params: CorePullRequestPollerRefreshParamsSchema,
      result: CorePullRequestPollerRefreshResultSchema,
    }),
    'core.pullRequest.poller.foreground.set': defineCanopyInstruction({
      ...POLLER_OPERATION,
      params: CorePullRequestPollerForegroundSetParamsSchema,
      result: CorePullRequestPollerForegroundSetResultSchema,
    }),
    'core.pullRequest.poller.tracked.sync': defineCanopyInstruction({
      ...POLLER_OPERATION,
      params: CorePullRequestPollerTrackedSyncParamsSchema,
      result: CorePullRequestPollerTrackedSyncResultSchema,
    }),
  });
