import { z } from 'zod';

import type * as Mirrors from '../../../github-pr-state';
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
import { inherentOperationErrorSchema } from '../shared';

/*
 * The pull request poller's per-repository PR snapshot state
 * (`github_pr_state`, CAN-9912): read the current snapshot, delete a
 * repository's state, and settle an interrupted advance. Electron main still
 * writes this store; these operations are declared for the S4 cutover, which
 * routes `github-pr-hook-state.ts` here. Host paths never cross: main keeps
 * projecting the current and previous snapshot paths locally.
 */

/**
 * Only the launching desktop's proven peer holds it. The poller's other
 * operations require the same value.
 */
export const CORE_PULL_REQUEST_POLLER_STATE_GRANTS = {
  host: 'core.pullRequest.poller.host',
} as const;

const ID = z.string().min(1).max(512);
/**
 * One storage directory name: `project-root`, `__workspace_root__` or a
 * workspace repository id. The daemon joins it into a path, so it is one
 * segment: no separator, control or Windows-reserved character, and no
 * trailing dot or space (which also rules out `.` and `..`). Windows device
 * names are left to the serving handler's path containment. The pattern
 * alone carries the rule, so the published JSON Schema enforces it too.
 */
const REPO_STORAGE_KEY = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\:*?"<>|\p{Cc}]*[^/\\:*?"<>|\p{Cc}. ]$/u);

const text = z.string();
const nullableText = z.string().nullable();
const count = z.number().int().nonnegative();

/*
 * The snapshot file as stored. Objects are not strict: the file guard reads
 * loosely and another build may add fields, which strip instead of failing.
 */
const MergeQueuePhaseSchema = z.enum([
  'queued',
  'awaiting_checks',
  'mergeable',
  'locked',
  'unmergeable',
  'unknown',
]);

const MergeQueueMembershipSchema = z.object({
  inQueue: z.boolean(),
  entryId: nullableText,
  phase: MergeQueuePhaseSchema.optional(),
  enqueuedAt: nullableText,
  position: count.nullable(),
});

const MergeQueueTimelineEventSchema = z.object({
  type: z.enum(['added', 'removed']),
  id: text,
  createdAt: text,
  reason: nullableText.optional(),
});

const MergeQueueHistorySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('complete'),
    filteredCount: count,
    firstIndex: count,
    events: z.array(MergeQueueTimelineEventSchema),
  }),
  z.object({ status: z.literal('unavailable') }),
]);

const MergeQueueCursorSchema = z.object({
  count,
  lastEventId: nullableText,
});

const MergeQueuePendingExitSchema = z.object({
  heldFor: z.enum(['merged_reason', 'confirm']),
  entryId: nullableText,
  observedAt: text,
  samples: count,
  removedAt: nullableText,
  reason: nullableText,
  removals: count.optional(),
});

const MergeQueueEnteredRecordSchema = z.object({
  entryId: nullableText,
  enqueuedAt: nullableText,
  phase: MergeQueuePhaseSchema,
  position: count.nullable(),
  reentry: z.boolean(),
  observedAt: text,
});

const MergeQueueRemovedRecordSchema = z.object({
  entryId: nullableText,
  removedAt: nullableText,
  reason: nullableText,
  evidence: z.enum(['timeline', 'entry_changed', 'membership']),
  requeued: z.boolean(),
  removals: count.optional(),
  observedAt: text,
});

const MergeQueueSnapshotSchema = z.object({
  required: z.boolean(),
  membership: MergeQueueMembershipSchema,
  history: MergeQueueHistorySchema.optional(),
  cursor: MergeQueueCursorSchema.optional(),
  pendingExit: MergeQueuePendingExitSchema.optional(),
  lastEntered: MergeQueueEnteredRecordSchema.optional(),
  lastRemoved: MergeQueueRemovedRecordSchema.optional(),
});

const ActorSchema = z.object({
  login: text,
  id: z.number().int().nullable(),
  nodeId: nullableText,
  htmlUrl: nullableText,
  apiUrl: nullableText,
});

const LabelSchema = z.object({
  id: z.number().int(),
  nodeId: nullableText,
  name: text,
  color: text,
  description: nullableText,
});

/** Fields every GitHub comment and review snapshot carries. */
const GitHubItemFields = {
  id: z.number().int(),
  nodeId: nullableText,
  htmlUrl: nullableText,
  apiUrl: nullableText,
  author: ActorSchema.nullable(),
  body: text,
};

const IssueCommentSchema = z.object({
  ...GitHubItemFields,
  authorAssociation: nullableText,
  createdAt: text,
  updatedAt: text,
});

const ReviewSchema = z.object({
  ...GitHubItemFields,
  state: text,
  commitId: nullableText,
  submittedAt: nullableText,
});

const nullableInt = z.number().int().nullable();

const ReviewCommentSchema = z.object({
  ...GitHubItemFields,
  pullRequestReviewId: nullableInt,
  inReplyToId: nullableInt,
  authorAssociation: nullableText,
  path: text,
  commitId: nullableText,
  originalCommitId: nullableText,
  diffHunk: nullableText,
  line: nullableInt,
  originalLine: nullableInt,
  startLine: nullableInt,
  originalStartLine: nullableInt,
  side: nullableText,
  startSide: nullableText,
  createdAt: text,
  updatedAt: text,
});

const CheckSchema = z.object({
  id: z.number().int(),
  name: text,
  appSlug: nullableText,
  appName: nullableText,
  status: z.enum(['passing', 'failing', 'pending', 'neutral', 'none']),
  rawStatus: text,
  conclusion: nullableText,
  detailsUrl: nullableText,
  startedAt: nullableText,
  completedAt: nullableText,
});

const MergeConflictSchema = z.object({
  hasConflicts: z.boolean(),
  mergeable: z.boolean().nullable(),
  mergeableState: nullableText,
});

export const PersistedPrSnapshotFileV1Schema = z.object({
  version: z.literal(1),
  provider: z.literal('github'),
  capturedAt: text,
  credentialScope: text.optional(),
  includesComments: z.boolean(),
  includesReviews: z.boolean(),
  includesReviewComments: z.boolean(),
  repository: z.object({ owner: text, name: text, fullName: text }),
  branch: z.object({
    currentName: text,
    headRefName: text,
    baseRefName: text,
    headSha: text,
    baseSha: nullableText,
  }),
  pr: z.object({
    id: z.number().int(),
    number: z.number().int(),
    nodeId: nullableText,
    htmlUrl: text,
    apiUrl: nullableText,
    state: z.enum(['open', 'closed', 'merged', 'draft']),
    isDraft: z.boolean(),
    title: text,
    body: text,
    author: ActorSchema.nullable(),
    createdAt: text,
    updatedAt: text,
    mergedAt: nullableText,
    closedAt: nullableText,
    mergeCommitSha: nullableText,
    mergedBy: ActorSchema.nullable(),
    isCrossRepository: z.boolean(),
    labels: z.array(LabelSchema),
    assignees: z.array(ActorSchema),
    requestedReviewers: z.array(ActorSchema),
  }),
  issueComments: z.array(IssueCommentSchema),
  reviews: z.array(ReviewSchema),
  reviewComments: z.array(ReviewCommentSchema),
  checks: z.object({ headSha: text, items: z.array(CheckSchema) }).optional(),
  mergeConflicts: MergeConflictSchema.optional(),
  mergeQueue: MergeQueueSnapshotSchema.optional(),
});

// The schema's output and the `github_pr_state` mirror must stay mutually
// assignable with the same keys at every depth, so adding, dropping or
// retyping any field (optional ones too) fails type checking. `keyof` on a
// union sees only shared keys, so the one object union (merge-queue history)
// is also compared branch by branch.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Keys<T> = keyof NonNullable<T>;
type SameKeys<A, B> =
  NonNullable<A> extends readonly (infer ItemA)[]
    ? NonNullable<B> extends readonly (infer ItemB)[]
      ? SameKeys<ItemA, ItemB>
      : false
    : NonNullable<A> extends object
      ? Same<Keys<A>, Keys<B>> extends true
        ? {
            [K in Keys<A>]-?: SameKeys<
              NonNullable<A>[K],
              NonNullable<B>[K & Keys<B>]
            >;
          }[Keys<A>] extends true
          ? true
          : false
        : false
      : true;
type SnapshotOutput = z.output<typeof PersistedPrSnapshotFileV1Schema>;
type HistoryBranch<T, S> = Extract<T, { status: S }>;
type HistoryOutput = z.output<typeof MergeQueueHistorySchema>;
const snapshotMatchesMirror: [
  Same<SnapshotOutput, Mirrors.PersistedPrSnapshotFileV1>,
  SameKeys<SnapshotOutput, Mirrors.PersistedPrSnapshotFileV1>,
  SameKeys<
    HistoryBranch<HistoryOutput, 'complete'>,
    HistoryBranch<Mirrors.PrMergeQueueHistory, 'complete'>
  >,
  SameKeys<
    HistoryBranch<HistoryOutput, 'unavailable'>,
    HistoryBranch<Mirrors.PrMergeQueueHistory, 'unavailable'>
  >,
] = [true, true, true, true];
void snapshotMatchesMirror;

const PrStateTargetFields = {
  projectId: ID,
  worktreeId: ID,
  repoStorageKey: REPO_STORAGE_KEY,
};

export const CorePullRequestPollerPrStateReadParamsSchema = z.strictObject({
  ...PrStateTargetFields,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/** `snapshot` is null when the repository has none or its file is unreadable. */
export const CorePullRequestPollerPrStateReadResultSchema = z.strictObject({
  snapshot: PersistedPrSnapshotFileV1Schema.nullable(),
});

export const CorePullRequestPollerPrStateMutateParamsSchema = z.strictObject({
  ...PrStateTargetFields,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

/** The state is gone (or was never there); removal is forced. */
export const CorePullRequestPollerPrStateDeleteResultSchema = z.strictObject({
  deleted: z.literal(true),
});

/** Any interrupted advance is promoted or discarded. */
export const CorePullRequestPollerPrStateSettleResultSchema = z.strictObject({
  settled: z.literal(true),
});

const PR_STATE_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.poller.prState.unavailable',
]);

const prStateOperation = {
  plane: 'core',
  domain: 'pullRequest',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CORE_PULL_REQUEST_POLLER_STATE_GRANTS.host],
  error: PR_STATE_ERROR_SCHEMA,
} as const;

export const CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.poller.prState.read': defineCanopyQuery({
      ...prStateOperation,
      params: CorePullRequestPollerPrStateReadParamsSchema,
      result: CorePullRequestPollerPrStateReadResultSchema,
    }),
  });

export const CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.poller.prState.delete': defineCanopyInstruction({
      ...prStateOperation,
      params: CorePullRequestPollerPrStateMutateParamsSchema,
      result: CorePullRequestPollerPrStateDeleteResultSchema,
    }),
    'core.pullRequest.poller.prState.settle': defineCanopyInstruction({
      ...prStateOperation,
      params: CorePullRequestPollerPrStateMutateParamsSchema,
      result: CorePullRequestPollerPrStateSettleResultSchema,
    }),
  });
