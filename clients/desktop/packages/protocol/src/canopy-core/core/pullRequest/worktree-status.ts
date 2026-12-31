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
import { CorePullRequestWorktreeStatusSchema } from './poller';

/*
 * Live read-only pull request status for one worktree (CAN-9912 L6 row 16,
 * `github:get-pr-state`): resolves the worktree's single-repo checkout or
 * multi-repo entries, reads each repository's current branch and origin
 * remote, and queries GitHub through core-daemon's PR tracking reader.
 *
 * Read-only: writes neither `github_pr_state` nor `worktree_list`. Only the
 * launching desktop's proven peer holds the grant; Electron main attaches
 * its ephemeral in-memory creation and merge progress feeds before returning
 * the projected Remote Control state.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS = {
  read: 'core.pullRequest.worktreeStatus.read',
} as const;

const ID = z.string().min(1).max(512);

export const CorePullRequestWorktreeStatusReadParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePullRequestWorktreeStatusReadParams = z.output<
  typeof CorePullRequestWorktreeStatusReadParamsSchema
>;

/**
 * `status` is null when the workspace is non-code (e.g. cowork), a multi-repo
 * worktree lists no repositories, or a single-repo checkout has no readable
 * branch. Individual repository lookup failures leave `status: null` and
 * `prLookupAvailable: false`, matching Electron main's `fetchPrStatusForWorktree`.
 */
export const CorePullRequestWorktreeStatusReadResultSchema = z.strictObject({
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});
export type CorePullRequestWorktreeStatusReadResult = z.output<
  typeof CorePullRequestWorktreeStatusReadResultSchema
>;

/** No operation-specific codes: per-repo lookup failures yield null status. */
const WORKTREE_STATUS_ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_PULL_REQUEST_WORKTREE_STATUS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.worktreeStatus.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS.read],
      params: CorePullRequestWorktreeStatusReadParamsSchema,
      result: CorePullRequestWorktreeStatusReadResultSchema,
      error: WORKTREE_STATUS_ERROR_SCHEMA,
    }),
  });
