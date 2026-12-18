import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  CorePullRequestStatusDataSchema,
  CorePullRequestWorktreeStatusSchema,
} from './poller';

/*
 * The pull request poller's event stream (CAN-9912 S3b): what Electron
 * main's GitHub poller (`main/lib/github-poller.ts`) pushes to the window and
 * to its in-process observers today, for core-daemon to push once the poller
 * moves there. Only the launching desktop's proven peer holds the grant.
 * Nothing serves it yet: the daemon module and the desktop route land in
 * later slices, and the `pr_advanced` variant lands with its producer.
 */

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4096);
const BRANCH = z.string().min(1).max(1024);
/** A sweep fingerprint part: JSON of the PR's state, checks and remarks. */
const FINGERPRINT = z.string().max(4_194_304);

const WorktreeTarget = { projectId: ID, worktreeId: ID };

/** A poll's PR status for a worktree (`PrStatusEvent`); null clears it. */
export const CorePullRequestPollerPrStatusEventSchema = z.strictObject({
  type: z.literal('pr_status'),
  ...WorktreeTarget,
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});

/** The worktree row persisted a changed PR status. */
export const CorePullRequestPollerPrStatusPersistedEventSchema = z.strictObject(
  {
    type: z.literal('pr_status_persisted'),
    ...WorktreeTarget,
    status: CorePullRequestWorktreeStatusSchema.nullable(),
  },
);

/** GitHub throttled the poller (`GitHubRateLimitEvent`). */
export const CorePullRequestPollerRateLimitEventSchema = z.strictObject({
  type: z.literal('rate_limit'),
  /** `primary` resumes at `retryAt`; `secondary` after `retryAfterSeconds`. */
  kind: z.enum(['primary', 'secondary']),
  message: TEXT,
  retryAt: z.string().min(1).max(64),
  retryAfterSeconds: z.number().nonnegative().max(1e9),
  resource: z.string().max(256).optional(),
});

export const CorePullRequestPollerDependentBaseBranchUpdateSchema =
  z.strictObject({
    ...WorktreeTarget,
    repoId: ID.optional(),
    previousBaseBranch: BRANCH,
    nextBaseBranch: BRANCH,
    /** Visual parent kept after the operational base branch is retargeted. */
    branchGroupingParentWorktreeId: ID.optional(),
  });

/** Dependent worktrees retargeted after their base branch merged. */
export const CorePullRequestPollerDependentBaseBranchesUpdatedEventSchema =
  z.strictObject({
    type: z.literal('dependent_base_branches_updated'),
    updates: z
      .array(CorePullRequestPollerDependentBaseBranchUpdateSchema)
      // One poll can retarget worktrees across every tracked workspace.
      .max(100_000),
  });

/** A pull request a sweep resolved (`PullRequestSweptEvent`). */
export const CorePullRequestPollerPrSweptEventSchema = z.strictObject({
  type: z.literal('pr_swept'),
  owner: z.string().min(1).max(256),
  repo: z.string().min(1).max(256),
  number: z.number().int().positive().max(1_000_000_000),
  fingerprint: z.strictObject({ status: FINGERPRINT, remarks: FINGERPRINT }),
  status: CorePullRequestStatusDataSchema.optional(),
});

export const CorePullRequestPollerEventSchema = z.discriminatedUnion('type', [
  CorePullRequestPollerPrStatusEventSchema,
  CorePullRequestPollerPrStatusPersistedEventSchema,
  CorePullRequestPollerRateLimitEventSchema,
  CorePullRequestPollerDependentBaseBranchesUpdatedEventSchema,
  CorePullRequestPollerPrSweptEventSchema,
]);
export type CorePullRequestPollerEvent = z.output<
  typeof CorePullRequestPollerEventSchema
>;

const POLLER_EVENTS_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.poller.unavailable',
]);

export const CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.pullRequest.poller.events': defineCanopyStream({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
      error: POLLER_EVENTS_ERROR_SCHEMA,
      // Events are live; a reopened stream replays nothing.
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: ID,
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CorePullRequestPollerEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: POLLER_EVENTS_ERROR_SCHEMA.nullable(),
      }),
    }),
  });
