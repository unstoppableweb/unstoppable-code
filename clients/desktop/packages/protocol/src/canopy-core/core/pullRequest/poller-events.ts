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
import {
  CorePullRequestPollerPrStateReadParamsSchema,
  PersistedPrSnapshotFileV1Schema,
} from './poller-state';
import { CoreHookActionSchema } from '../initiatedWork/sources';

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4096);
const BRANCH = z.string().min(1).max(1024);
const FINGERPRINT = z.string().max(4_194_304);

const WorktreeTarget = { projectId: ID, worktreeId: ID };

export const CorePullRequestPollerPrStatusEventSchema = z.strictObject({
  type: z.literal('pr_status'),
  ...WorktreeTarget,
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});

export const CorePullRequestPollerPrStatusPersistedEventSchema = z.strictObject(
  {
    type: z.literal('pr_status_persisted'),
    ...WorktreeTarget,
    status: CorePullRequestWorktreeStatusSchema.nullable(),
  },
);

export const CorePullRequestPollerRateLimitEventSchema = z.strictObject({
  type: z.literal('rate_limit'),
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
    branchGroupingParentWorktreeId: ID.optional(),
  });

export const CorePullRequestPollerDependentBaseBranchesUpdatedEventSchema =
  z.strictObject({
    type: z.literal('dependent_base_branches_updated'),
    updates: z
      .array(CorePullRequestPollerDependentBaseBranchUpdateSchema)
      .max(100_000),
  });

export const CorePullRequestPollerPrSweptEventSchema = z.strictObject({
  type: z.literal('pr_swept'),
  owner: z.string().min(1).max(256),
  repo: z.string().min(1).max(256),
  number: z.number().int().positive().max(1_000_000_000),
  fingerprint: z.strictObject({ status: FINGERPRINT, remarks: FINGERPRINT }),
  status: CorePullRequestStatusDataSchema.optional(),
});

export const CorePullRequestPollerHookAcceptanceSchema = z.strictObject({
  triggerName: z.string().min(1).max(128),
  status: z.enum(['accepted', 'duplicate', 'stopped', 'keyReused']),
  operationId: ID.optional(),
  code: z.string().min(1).max(128).optional(),
});

export const CorePullRequestPollerSnapshotRefSchema = z.strictObject({
  capturedAt: z.string().min(1).max(64),
  repository: z.string().min(1).max(512),
  number: z.number().int().positive().max(1_000_000_000),
  headSha: z.string().max(128),
  state: z.enum(['open', 'closed', 'merged', 'draft']),
});

export const CorePullRequestPollerPrAdvancedEventSchema = z.strictObject({
  type: z.literal('pr_advanced'),
  ...WorktreeTarget,
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: ID.optional(),
  repoName: z.string().min(1).max(512),
  repoStorageKey:
    CorePullRequestPollerPrStateReadParamsSchema.shape.repoStorageKey,
  triggers: z.array(z.string().min(1).max(128)).max(64),
  actionsByTrigger: z.record(
    z.string().min(1).max(128),
    z.array(CoreHookActionSchema).max(64),
  ),
  pausedHookKeys: z.array(z.string().min(1).max(1024)).max(64),
  timeoutSeconds: z.number().int().nonnegative().max(1e9),
  acceptances: z.array(CorePullRequestPollerHookAcceptanceSchema).max(64),
  snapshot: CorePullRequestPollerSnapshotRefSchema,
});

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

export const CorePullRequestPollerEventV2Schema = z.discriminatedUnion('type', [
  ...CorePullRequestPollerEventSchema.options,
  CorePullRequestPollerPrAdvancedEventSchema,
  CorePullRequestPollerPrHooksAcceptedEventSchema,
]);
export type CorePullRequestPollerEventV2 = z.output<
  typeof CorePullRequestPollerEventV2Schema
>;

export const CORE_PULL_REQUEST_POLLER_OWNER_REVISION = 3;

export const CorePullRequestPollerPrObservedEventSchema = z.strictObject({
  type: z.literal('pr_observed'),
  ...WorktreeTarget,
  triggers: z.array(z.string().min(1).max(128)).max(64),
  previousCapturedAt: z.string().min(1).max(64).nullable(),
  previousSnapshot: PersistedPrSnapshotFileV1Schema.nullable(),
  currentSnapshot: PersistedPrSnapshotFileV1Schema,
});
export type CorePullRequestPollerPrObservedEvent = z.output<
  typeof CorePullRequestPollerPrObservedEventSchema
>;

export const CorePullRequestPollerMergedUsageEventSchema = z.strictObject({
  type: z.literal('pr_merged_usage'),
  event: z.strictObject({
    version: z.literal(1),
    id: z.string().min(1).max(2048),
    type: z.literal('worktree_pr_merged'),
    timestamp: z.string().min(1).max(64),
    workspaceId: ID,
    worktreeId: ID,
    repoId: ID,
    repoLabel: TEXT,
    prNumber: z.number().int().positive().max(1_000_000_000),
    prUrl: TEXT,
    mergedAt: z.string().min(1).max(64),
    repos: z
      .array(
        z.strictObject({
          workspaceId: ID,
          worktreeId: ID.optional(),
          repoId: ID,
          repoLabel: TEXT,
        }),
      )
      .max(500),
  }),
});
export type CorePullRequestPollerMergedUsageEvent = z.output<
  typeof CorePullRequestPollerMergedUsageEventSchema
>;

export const CorePullRequestPollerOwnerEventSchema = z.discriminatedUnion(
  'type',
  [
    ...CorePullRequestPollerEventV2Schema.options,
    CorePullRequestPollerPrObservedEventSchema,
    CorePullRequestPollerMergedUsageEventSchema,
  ],
);
export type CorePullRequestPollerOwnerEvent = z.output<
  typeof CorePullRequestPollerOwnerEventSchema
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
      version: 2,
      params: pollerStream.params.extend({
        revision: z
          .number()
          .int()
          .min(1)
          .max(CORE_PULL_REQUEST_POLLER_OWNER_REVISION)
          .optional(),
      }),
      item: CorePullRequestPollerOwnerEventSchema,
    }),
  });
