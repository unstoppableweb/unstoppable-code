import {
  FEED_ITEM_TYPES,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  type FeedItem,
} from '@canopy/protocol';
import { z } from 'zod';
import { canonicalUuidSchema } from './common';

export const ACTIVITY_PAGE_DEFAULT_LIMIT = 50;
export const ACTIVITY_PAGE_MAX_LIMIT = 100;
export const ACTIVITY_WINDOW_MAX = 50;

const MAX_ITEM_ID_LENGTH = 768;
const MAX_CHAT_ID_LENGTH = 512;
const activityPrefixTypes = [
  'pr_opened',
  'pr_merged',
  'plan_approved',
  'plan_shared',
  'plan_updated',
  'run_shared',
  'worktree_started',
  'worktree_updated',
  'pipeline_run',
  'run_failed',
] as const;
const CANONICAL_UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const ACTIVITY_ITEM_ID_PATTERN = new RegExp(
  `^(?:(?:${activityPrefixPattern()}):${CANONICAL_UUID_PATTERN}|session:${CANONICAL_UUID_PATTERN}:[\\s\\S]{1,${MAX_CHAT_ID_LENGTH}})(?![\\s\\S])`,
);

function activityPrefixPattern(): string {
  return activityPrefixTypes.join('|');
}

/** Feed item ids stay in their native, scoped composite form. */
export function isActivityItemId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ITEM_ID_LENGTH) return false;
  return ACTIVITY_ITEM_ID_PATTERN.test(value);
}

export const activityItemIdSchema = z
  .string()
  .min(1)
  .max(MAX_ITEM_ID_LENGTH)
  .regex(ACTIVITY_ITEM_ID_PATTERN);

export const orgActivityListInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
  teamId: canonicalUuidSchema.optional(),
  types: z
    .array(z.enum(FEED_ITEM_TYPES))
    .max(FEED_ITEM_TYPES.length)
    .optional(),
  q: z.string().trim().max(256).optional(),
  actorId: canonicalUuidSchema.optional(),
  limit: z.number().int().min(1).max(ACTIVITY_PAGE_MAX_LIMIT).optional(),
  cursor: canonicalUuidSchema.nullable().optional(),
});

export const orgActivityItemGetInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
  teamId: canonicalUuidSchema.optional(),
  itemId: activityItemIdSchema,
  before: z.number().int().min(1).max(ACTIVITY_WINDOW_MAX).optional(),
  after: z.number().int().min(1).max(ACTIVITY_WINDOW_MAX).optional(),
});

const activityActorSchema = z.strictObject({
  userId: z.string().min(1).max(64),
  displayName: z.string().max(128).nullable(),
});

const activityBaseSchema = {
  id: z.string().min(1).max(MAX_ITEM_ID_LENGTH),
  occurredAt: z.iso.datetime(),
  actor: activityActorSchema,
  worktreeId: canonicalUuidSchema.nullable(),
};

const activityFeedItemSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('pr_opened'),
    repoName: z.string().max(256),
    prNumber: z.number().int().positive(),
    prUrl: z.string().max(2048),
    title: z.string().max(512),
    branchName: z.string().max(256).nullable(),
    checkStatus: z.string().max(128),
    reviewStatus: z.string().max(128),
    hasConflicts: z.boolean(),
    commentCount: z.number().int().nonnegative(),
    summary: z.string().max(1024).nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('pr_merged'),
    repoName: z.string().max(256),
    prNumber: z.number().int().positive(),
    prUrl: z.string().max(2048),
    title: z.string().max(512),
    branchName: z.string().max(256).nullable(),
    summary: z.string().max(1024).nullable(),
    additions: z.number().int().nonnegative().nullable(),
    deletions: z.number().int().nonnegative().nullable(),
    changedFiles: z.number().int().nonnegative().nullable(),
    totalCostUsd: z.number().finite().nonnegative().nullable(),
    totalTokens: z.number().int().nonnegative().nullable(),
    models: z.array(z.string().max(128)).max(8),
    planId: canonicalUuidSchema.nullable(),
    sharedPlanId: canonicalUuidSchema.nullable(),
    planTitle: z.string().max(512).nullable(),
    runUrl: z.string().max(2048).nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('plan_approved'),
    planId: canonicalUuidSchema,
    title: z.string().max(512),
    reviewStatus: z.string().max(128).nullable(),
    planVersion: z.number().int().positive().nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('plan_shared'),
    sharedPlanId: canonicalUuidSchema,
    title: z.string().max(512),
    shareScope: z.string().max(64),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('plan_updated'),
    sharedPlanId: canonicalUuidSchema,
    title: z.string().max(512),
    shareScope: z.string().max(64),
    remoteRevisionNumber: z.number().int().nonnegative().nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('run_shared'),
    sharedRunId: canonicalUuidSchema,
    title: z.string().max(512),
    shareScope: z.string().max(64),
    status: z.string().max(128),
    turnCount: z.number().int().nonnegative(),
    toolUseCount: z.number().int().nonnegative(),
    model: z.string().max(128).nullable(),
    totalCostUsd: z.number().finite().nonnegative().nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('worktree_started'),
    branchName: z.string().max(256),
    workspaceName: z.string().max(256).nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('worktree_updated'),
    branchName: z.string().max(256),
    summary: z.string().max(1024).nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('agent_session'),
    clientChatId: z.string().min(1).max(MAX_CHAT_ID_LENGTH),
    turnCount: z.number().int().nonnegative(),
    latestStatus: z.string().max(128),
    latestModel: z.string().max(128).nullable(),
    totalCostUsd: z.number().finite().nonnegative().nullable(),
    toolUseCount: z.number().int().nonnegative().nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('pipeline_run'),
    pipelineId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
    pipelineName: z.string().max(256),
    status: z.string().max(128),
    startedAt: z.iso.datetime(),
    completedAt: z.iso.datetime().nullable(),
    runDurationMs: z.number().int().nonnegative().nullable(),
    jobCount: z.number().int().nonnegative().nullable(),
    stepCount: z.number().int().nonnegative().nullable(),
    agentStepCount: z.number().int().nonnegative().nullable(),
    retryCount: z.number().int().nonnegative().nullable(),
  }),
  z.strictObject({
    ...activityBaseSchema,
    type: z.literal('run_failed'),
    clientChatId: z.string().max(MAX_CHAT_ID_LENGTH).nullable(),
    label: z.string().max(256),
    status: z.string().max(128),
    model: z.string().max(128).nullable(),
    notificationWorthy: z.literal(true),
  }),
]);

export type ActivityFeedItem = z.infer<typeof activityFeedItemSchema>;

export const orgActivityListOutputSchema = z.strictObject({
  items: z.array(activityFeedItemSchema).max(ACTIVITY_PAGE_MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
});

export const orgActivityItemGetOutputSchema = z.strictObject({
  anchor: activityFeedItemSchema,
  newer: z.array(activityFeedItemSchema).max(ACTIVITY_WINDOW_MAX),
  older: z.array(activityFeedItemSchema).max(ACTIVITY_WINDOW_MAX),
  forwardCursor: canonicalUuidSchema.nullable(),
  backwardCursor: canonicalUuidSchema.nullable(),
});

function boundedText(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function boundedNullableText(
  value: string | null,
  maxLength: number,
): string | null {
  return value === null ? null : boundedText(value, maxLength);
}

/** Explicitly projects the browser Feed DTO; unrecognized/server-only fields never leave. */
export function projectActivityFeedItem(
  item: FeedItem,
  origin: string,
): ActivityFeedItem {
  const base = {
    id: boundedText(item.id, MAX_ITEM_ID_LENGTH),
    occurredAt: item.occurredAt,
    actor: {
      userId: boundedText(item.actor.userId, 64),
      displayName: boundedNullableText(item.actor.displayName, 128),
    },
    worktreeId: item.worktreeId,
  };

  switch (item.type) {
    case 'pr_opened':
      return {
        ...base,
        type: item.type,
        repoName: boundedText(item.repoName, 256),
        prNumber: item.prNumber,
        prUrl: boundedText(item.prUrl, 2048),
        title: boundedText(item.title, 512),
        branchName: boundedNullableText(item.branchName, 256),
        checkStatus: boundedText(item.checkStatus, 128),
        reviewStatus: boundedText(item.reviewStatus, 128),
        hasConflicts: item.hasConflicts,
        commentCount: item.commentCount,
        summary: boundedNullableText(item.summary, 1024),
      };
    case 'pr_merged':
      return {
        ...base,
        type: item.type,
        repoName: boundedText(item.repoName, 256),
        prNumber: item.prNumber,
        prUrl: boundedText(item.prUrl, 2048),
        title: boundedText(item.title, 512),
        branchName: boundedNullableText(item.branchName, 256),
        summary: boundedNullableText(item.summary, 1024),
        additions: item.additions,
        deletions: item.deletions,
        changedFiles: item.changedFiles,
        totalCostUsd: item.totalCostUsd,
        totalTokens: item.totalTokens,
        models: item.models.slice(0, 8).map((model) => boundedText(model, 128)),
        planId: item.planId,
        sharedPlanId: item.sharedPlanId,
        planTitle: boundedNullableText(item.planTitle, 512),
        runUrl: boundedNullableText(
          item.runUrl === null ? null : new URL(item.runUrl, origin).href,
          2048,
        ),
      };
    case 'plan_approved':
      return {
        ...base,
        type: item.type,
        planId: item.planId,
        title: boundedText(item.title, 512),
        reviewStatus: boundedNullableText(item.reviewStatus, 128),
        planVersion: item.planVersion,
      };
    case 'plan_shared':
      return {
        ...base,
        type: item.type,
        sharedPlanId: item.sharedPlanId,
        title: boundedText(item.title, 512),
        shareScope: boundedText(item.shareScope, 64),
      };
    case 'plan_updated':
      return {
        ...base,
        type: item.type,
        sharedPlanId: item.sharedPlanId,
        title: boundedText(item.title, 512),
        shareScope: boundedText(item.shareScope, 64),
        remoteRevisionNumber: item.remoteRevisionNumber,
      };
    case 'run_shared':
      return {
        ...base,
        type: item.type,
        sharedRunId: item.sharedRunId,
        title: boundedText(item.title, 512),
        shareScope: boundedText(item.shareScope, 64),
        status: boundedText(item.status, 128),
        turnCount: item.turnCount,
        toolUseCount: item.toolUseCount,
        model: boundedNullableText(item.model, 128),
        totalCostUsd: item.totalCostUsd,
      };
    case 'worktree_started':
      return {
        ...base,
        type: item.type,
        branchName: boundedText(item.branchName, 256),
        workspaceName: boundedNullableText(item.workspaceName, 256),
      };
    case 'worktree_updated':
      return {
        ...base,
        type: item.type,
        branchName: boundedText(item.branchName, 256),
        summary: boundedNullableText(item.summary, 1024),
      };
    case 'agent_session':
      return {
        ...base,
        type: item.type,
        clientChatId: boundedText(item.clientChatId, MAX_CHAT_ID_LENGTH),
        turnCount: item.turnCount,
        latestStatus: boundedText(item.latestStatus, 128),
        latestModel: boundedNullableText(item.latestModel, 128),
        totalCostUsd: item.totalCostUsd,
        toolUseCount: item.toolUseCount,
      };
    case 'pipeline_run':
      return {
        ...base,
        type: item.type,
        pipelineId: item.pipelineId,
        pipelineName: boundedText(item.pipelineName, 256),
        status: boundedText(item.status, 128),
        startedAt: item.startedAt,
        completedAt: item.completedAt,
        runDurationMs: item.runDurationMs,
        jobCount: item.jobCount,
        stepCount: item.stepCount,
        agentStepCount: item.agentStepCount,
        retryCount: item.retryCount,
      };
    case 'run_failed':
      return {
        ...base,
        type: item.type,
        clientChatId: boundedNullableText(
          item.clientChatId,
          MAX_CHAT_ID_LENGTH,
        ),
        label: boundedText(item.label, 256),
        status: boundedText(item.status, 128),
        model: boundedNullableText(item.model, 128),
        notificationWorthy: item.notificationWorthy,
      };
  }
}
