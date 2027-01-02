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

export const CorePullRequestWorktreeStatusReadResultSchema = z.strictObject({
  status: CorePullRequestWorktreeStatusSchema.nullable(),
});
export type CorePullRequestWorktreeStatusReadResult = z.output<
  typeof CorePullRequestWorktreeStatusReadResultSchema
>;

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
