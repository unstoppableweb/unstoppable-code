import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

/*
 * The legacy pull request split map (`workspace_split_maps`, CAN-9912 row 21,
 * `github:split-pr-get-map`): `<data>/workspaces/{}/split-maps/{}.json`, one
 * per worktree, written by Electron main's split executor
 * (`lib/split-pr-persistence.ts`). core-daemon only reads it; main stays the
 * single writer until the split executor moves (CAN-4737). The durable split
 * workflow `core.pullRequest.split.get` (keyed by `splitId`) is a different,
 * still proposed operation; this one reads the legacy map as it is on disk.
 *
 * The map carries pull request numbers, URLs, branch names and file paths
 * inside the repository. It carries no host paths, remote credentials or
 * tokens.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_PULL_REQUEST_SPLIT_MAP_GRANTS = {
  read: 'core.pullRequest.splitMap.read',
} as const;

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4_096);
const LONG_TEXT = z.string().max(262_144);
const URL_TEXT = z.string().max(2_048);
const BRANCH = z.string().max(1_024);
const PATH = z.string().max(4_096);
const TIMESTAMP = z.string().max(128);
const INDEX = z.number().int().nonnegative().max(1_000_000);
const PR_NUMBER = z.number().int().nonnegative().max(2_147_483_647);
const LIST_BOUND = 10_000;

const ChildChangeSchema = z.strictObject({
  file: PATH,
  hunks: z.union([
    z.literal('all'),
    z.array(z.number().int().nonnegative().max(1_000_000)).max(LIST_BOUND),
  ]),
});

const RenameSchema = z.strictObject({ from: PATH, to: PATH });

export const CorePullRequestSplitMapChildSchema = z.strictObject({
  index: INDEX,
  title: TEXT,
  type: z.enum(['refactor', 'feature']),
  branchName: BRANCH,
  baseBranch: BRANCH,
  dependsOn: z.array(INDEX).max(LIST_BOUND),
  changes: z.array(ChildChangeSchema).max(LIST_BOUND),
  renames: z.array(RenameSchema).max(LIST_BOUND).optional(),
  worktreeId: ID.optional(),
  prNumber: PR_NUMBER.optional(),
  prUrl: URL_TEXT.optional(),
  carveCommitSha: z.string().max(128).optional(),
  verifyStatus: z.enum(['pending', 'green', 'red', 'skipped']).optional(),
  prBodyBase: LONG_TEXT.optional(),
  prTitleGenerated: TEXT.optional(),
});

export const CorePullRequestSplitMapSchema = z.strictObject({
  version: z.literal(1),
  originalPrNumber: PR_NUMBER,
  originalPrUrl: URL_TEXT,
  originalBaseBranch: BRANCH,
  originalHeadBranch: BRANCH,
  originalHeadSha: z.string().max(128),
  originalPrTitle: TEXT.optional(),
  integrationBranch: BRANCH,
  integrationPrNumber: PR_NUMBER.optional(),
  integrationPrUrl: URL_TEXT.optional(),
  originalWorktreeId: z.string().max(512),
  children: z.array(CorePullRequestSplitMapChildSchema).max(LIST_BOUND),
  buildTestCommand: TEXT.optional(),
  planFingerprint: z.string().max(256).optional(),
  status: z.enum(['planning', 'executing', 'completed', 'failed', 'cancelled']),
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  retargetedDependentPrs: z
    .array(
      z.strictObject({
        prNumber: PR_NUMBER,
        prUrl: URL_TEXT,
        headBranch: BRANCH,
      }),
    )
    .max(LIST_BOUND)
    .optional(),
});
export type CorePullRequestSplitMap = z.output<
  typeof CorePullRequestSplitMapSchema
>;

export const CorePullRequestSplitMapReadParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitMapReadParams = z.output<
  typeof CorePullRequestSplitMapReadParamsSchema
>;

/**
 * `map` is null when the worktree has no split map, or its file is missing,
 * unreadable, malformed or not a version 1 map (the legacy reader's rule).
 */
export const CorePullRequestSplitMapReadResultSchema = z.strictObject({
  map: CorePullRequestSplitMapSchema.nullable(),
});
export type CorePullRequestSplitMapReadResult = z.output<
  typeof CorePullRequestSplitMapReadResultSchema
>;

/** No operation-specific codes: a read that cannot answer reads as null. */
const SPLIT_MAP_ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.splitMap.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read],
      params: CorePullRequestSplitMapReadParamsSchema,
      result: CorePullRequestSplitMapReadResultSchema,
      error: SPLIT_MAP_ERROR_SCHEMA,
    }),
  });
