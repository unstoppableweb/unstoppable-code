import { z } from 'zod';
import {
  GITHUB_ITEM_NUMBER_MAX,
  GITHUB_OWNER_PATTERN,
  GITHUB_REPOSITORY_PATTERN,
} from '../../../reference-previews';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * CAN-9912: transcript GitHub reference previews, read by the core under its
 * own GitHub lease. Expected outcomes (signed out, not found, rate limited)
 * are results in the reference-preview statuses, never errors; the shapes
 * are the desktop's `@canopy/protocol/reference-previews` types.
 */

const Owner = z.string().regex(GITHUB_OWNER_PATTERN);
const Repository = z.string().regex(GITHUB_REPOSITORY_PATTERN);
const Scope = z.string().min(1).max(256);
const Text = (max: number): z.ZodString => z.string().max(max);
const Timestamp = z.string().min(1).max(64);
const Url = z.string().min(1).max(2_048);

export const CorePullRequestReferencePreviewScopeParamsSchema = z.strictObject(
  {},
);

export const CorePullRequestReferencePreviewScopeResultSchema = z.strictObject({
  scope: Scope.nullable(),
  retryAfterMs: z.number().nonnegative().optional(),
});

export const CorePullRequestReferencePreviewOriginParamsSchema = z.strictObject(
  {
    origin: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('worktree'),
        projectId: z.string().min(1).max(256),
        worktreeId: z.string().min(1).max(256),
      }),
      z.strictObject({ kind: z.literal('cowork') }),
    ]),
  },
);

export const CorePullRequestReferencePreviewOriginResultSchema = z.strictObject(
  {
    repository: z
      .strictObject({ owner: Owner, repository: Repository })
      .nullable(),
  },
);

export const CorePullRequestReferencePreviewReadParamsSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('repository'),
      owner: Owner,
      repository: Repository,
    }),
    z.strictObject({
      kind: z.literal('item'),
      owner: Owner,
      repository: Repository,
      number: z.number().int().min(1).max(GITHUB_ITEM_NUMBER_MAX),
    }),
  ]),
});

const Count = z.number().int().nonnegative();

const GitHubItemPreviewSchema = z.strictObject({
  kind: z.literal('item'),
  owner: Owner,
  repository: Repository,
  number: z.number().int().min(1).max(GITHUB_ITEM_NUMBER_MAX),
  itemType: z.enum(['pull', 'issue']),
  title: Text(4_096),
  url: Url,
  description: Text(4_096).nullable(),
  state: z.enum(['open', 'closed', 'merged']),
  draft: z.boolean(),
  author: Text(1_024).nullable(),
  authorAvatarUrl: Url.nullable().optional(),
  updatedAt: Timestamp,
  pull: z
    .strictObject({
      additions: Count,
      deletions: Count,
      changedFiles: Count,
      mergeable: z.enum(['mergeable', 'conflicting', 'unknown']),
      checks: z.enum(['passing', 'failing', 'pending', 'none']),
      reviewDecision: z.enum(['approved', 'changes_requested']).nullable(),
      inMergeQueue: z.boolean(),
    })
    .optional(),
});

const GitHubRepositoryPreviewSchema = z.strictObject({
  kind: z.literal('repository'),
  owner: Owner,
  repository: Repository,
  fullName: Text(1_024),
  url: Url,
  description: Text(4_096).nullable(),
  private: z.boolean(),
  archived: z.boolean(),
  updatedAt: Timestamp,
});

export const CorePullRequestReferencePreviewReadResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      scope: Scope,
      preview: z.discriminatedUnion('kind', [
        GitHubItemPreviewSchema,
        GitHubRepositoryPreviewSchema,
      ]),
      fetchedAt: z.number().nonnegative().optional(),
    }),
    z.strictObject({ status: z.literal('disconnected') }),
    z.strictObject({ status: z.literal('unavailable'), scope: Scope }),
    z.strictObject({
      status: z.literal('rate-limited'),
      retryAfterMs: z.number().nonnegative().nullable(),
    }),
    z.strictObject({ status: z.literal('failed') }),
  ]);

export type CorePullRequestReferencePreviewOriginParams = z.output<
  typeof CorePullRequestReferencePreviewOriginParamsSchema
>;
export type CorePullRequestReferencePreviewReadParams = z.output<
  typeof CorePullRequestReferencePreviewReadParamsSchema
>;

const REFERENCE_PREVIEW_ERROR = inherentOperationErrorSchema([
  'core.pullRequest.notAuthenticated',
]);

export const CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.referencePreview.scope': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestReferencePreviewScopeParamsSchema,
      result: CorePullRequestReferencePreviewScopeResultSchema,
      error: REFERENCE_PREVIEW_ERROR,
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
    'core.pullRequest.referencePreview.origin': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestReferencePreviewOriginParamsSchema,
      result: CorePullRequestReferencePreviewOriginResultSchema,
      error: REFERENCE_PREVIEW_ERROR,
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
    'core.pullRequest.referencePreview.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestReferencePreviewReadParamsSchema,
      result: CorePullRequestReferencePreviewReadResultSchema,
      error: REFERENCE_PREVIEW_ERROR,
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
  });
