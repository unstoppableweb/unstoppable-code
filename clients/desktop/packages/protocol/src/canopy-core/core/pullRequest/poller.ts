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
import {
  BRANCH_PR_LIMIT,
  PullRequestActivityRowSchema,
} from '../../../pull-requests/activity';
import { inherentOperationErrorSchema } from '../shared';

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

export const CorePullRequestStatusDataSchema = z.object({
  prNumber: z.number().int().nonnegative().max(1_000_000_000),
  prUrl: LINK,
  headSha: z.string().max(128).optional(),
  state: CorePullRequestPrStateSchema,
  title: TEXT,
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
  relatedPullRequests: z
    .array(PullRequestActivityRowSchema)
    .max(BRANCH_PR_LIMIT - 1)
    .optional(),
});
export type CorePullRequestStatusData = z.output<
  typeof CorePullRequestStatusDataSchema
>;

export const CorePullRequestRepoStatusSchema = z.object({
  repoId: ID,
  repoName: TEXT,
  status: CorePullRequestStatusDataSchema.nullable(),
  prLookupAvailable: z.boolean().optional(),
});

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

export const CorePullRequestPollerRefreshResultSchema = z.strictObject({
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});

export const CorePullRequestPollerForegroundSetParamsSchema = z.strictObject({
  projectId: ID.nullable(),
  worktreeId: ID.nullable(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const CorePullRequestPollerForegroundSetResultSchema = z.strictObject({
  tracked: z.boolean(),
  foreground: z
    .strictObject({
      ...TargetFields,
      createdAt: TIMESTAMP,
      focusedIntervalMs: z.number().int().positive().max(2_147_483_647),
    })
    .optional(),
});

export const CorePullRequestPollerTrackedWorktreeSchema = z.strictObject({
  worktreeId: ID,
  createdAt: z.string().min(1).max(128).optional(),
  storageKey: ID.optional(),
  lastKnownPrStatus: CorePullRequestWorktreeStatusSchema.nullable().optional(),
});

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

export const CorePullRequestPollerTrackedSyncResultSchema = z.strictObject({
  tracked: z.number().int().nonnegative().max(100_000_000),
});

export const CorePullRequestPollerHookActiveGetParamsSchema = z.strictObject({
  ...TargetFields,
  repoId: ID.optional(),
  triggerName: z.string().min(1).max(128),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePullRequestPollerHookActiveGetResultSchema = z.strictObject({
  active: z.boolean(),
});

export const CorePullRequestPollerObservedConfirmParamsSchema = z.strictObject({
  ...TargetFields,
  repository: z.string().min(1).max(512),
  number: z.number().int().positive().max(1_000_000_000),
  capturedAt: z.string().min(1).max(64),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const CorePullRequestPollerObservedConfirmResultSchema = z.strictObject({
  confirmed: z.boolean(),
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
    'core.pullRequest.poller.observed.confirm': defineCanopyInstruction({
      ...POLLER_OPERATION,
      params: CorePullRequestPollerObservedConfirmParamsSchema,
      result: CorePullRequestPollerObservedConfirmResultSchema,
    }),
  });
