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
import { CorePullRequestPollerPrStateReadParamsSchema } from './poller-state';
import { CoreHookActionSchema } from '../initiatedWork/sources';

/*
 * The pull request poller's event stream (CAN-9912 S3b): what Electron
 * main's GitHub poller (`main/lib/github-poller.ts`) pushes to the window and
 * to its in-process observers today, for core-daemon to push once the poller
 * moves there. Only the launching desktop's proven peer holds the grant.
 * core-daemon's poller module serves it (S3f); the desktop route lands in S4.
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

/** A hook firing's ledger outcome; `duplicate` names the run recorded before. */
export const CorePullRequestPollerHookAcceptanceSchema = z.strictObject({
  triggerName: z.string().min(1).max(128),
  status: z.enum(['accepted', 'duplicate', 'stopped', 'keyReused']),
  operationId: ID.optional(),
  code: z.string().min(1).max(128).optional(),
});

/**
 * The committed snapshot an advance fired from, by reference: the snapshot
 * itself (comments, reviews, checks) can outgrow one stream frame. Main
 * reads it (`prState.read`) and compares `capturedAt`; a newer snapshot means
 * a later advance supersedes this one.
 */
export const CorePullRequestPollerSnapshotRefSchema = z.strictObject({
  capturedAt: z.string().min(1).max(64),
  repository: z.string().min(1).max(512),
  number: z.number().int().positive().max(1_000_000_000),
  headSha: z.string().max(128),
  state: z.enum(['open', 'closed', 'merged', 'draft']),
});

/**
 * A repository's PR snapshot advanced and fired configured hooks: the ledger
 * already recorded each firing (`acceptances`). Main runs them with the
 * actions resolved for this read, tells its hook watchers, and projects the
 * snapshot paths itself: no host path crosses.
 */
export const CorePullRequestPollerPrAdvancedEventSchema = z.strictObject({
  type: z.literal('pr_advanced'),
  ...WorktreeTarget,
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: ID.optional(),
  repoName: z.string().min(1).max(512),
  repoStorageKey:
    CorePullRequestPollerPrStateReadParamsSchema.shape.repoStorageKey,
  /** Every trigger the advance fired, in hook catalog order. */
  triggers: z.array(z.string().min(1).max(128)).max(64),
  /** The configured actions of each fired trigger, as this read resolved them. */
  actionsByTrigger: z.record(
    z.string().min(1).max(128),
    z.array(CoreHookActionSchema).max(64),
  ),
  /**
   * The fired triggers' hook keys this worktree pauses, as the watchers are
   * told; never the worktree's whole pause set, so at most one per trigger.
   */
  pausedHookKeys: z.array(z.string().min(1).max(1024)).max(64),
  timeoutSeconds: z.number().int().nonnegative().max(1e9),
  acceptances: z.array(CorePullRequestPollerHookAcceptanceSchema).max(64),
  snapshot: CorePullRequestPollerSnapshotRefSchema,
});

/**
 * Hook runs the ledger accepted for an advance whose read stopped standing
 * (the GitHub identity or the worktree changed) before dispatch. It names
 * only the accepted operations: main starts each from its ledger record,
 * as its hook recovery does, and tells no watcher. No PR data crosses.
 */
export const CorePullRequestPollerPrHooksAcceptedEventSchema = z.strictObject({
  type: z.literal('pr_hooks_accepted'),
  ...WorktreeTarget,
  operationIds: z.array(ID).min(1).max(64),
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

// Stream opens identify a method, without a negotiated operation version.
export const CorePullRequestPollerEventV2Schema = z.discriminatedUnion('type', [
  ...CorePullRequestPollerEventSchema.options,
  CorePullRequestPollerPrAdvancedEventSchema,
  CorePullRequestPollerPrHooksAcceptedEventSchema,
]);
export type CorePullRequestPollerEventV2 = z.output<
  typeof CorePullRequestPollerEventV2Schema
>;

const POLLER_EVENTS_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.poller.unavailable',
]);

const pollerStream = {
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
  end: CanopyStreamEndSchema.extend({
    error: POLLER_EVENTS_ERROR_SCHEMA.nullable(),
  }),
} as const;

export const CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.pullRequest.poller.events': defineCanopyStream({
      ...pollerStream,
      item: CorePullRequestPollerEventSchema,
    }),
    'core.pullRequest.poller.eventsV2': defineCanopyStream({
      ...pollerStream,
      item: CorePullRequestPollerEventV2Schema,
    }),
  });
