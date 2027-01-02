import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { WORKER_GIT_GRANTS } from './git';

export const WORKER_GIT_WORKTREE_HEALTH_CODES = [
  'missing-worktree-path',
  'missing-git-metadata',
  'invalid-git-worktree',
  'missing-repository',
  'git-error',
  'unreadable',
] as const;

export type WorkerGitWorktreeHealthCode =
  (typeof WORKER_GIT_WORKTREE_HEALTH_CODES)[number];

export const WORKER_GIT_WORKTREE_HEALTH_ERROR_CODES = [
  'worker.git.worktree.invalidScope',
  'worker.git.worktree.scopeUnsupported',
] as const;

export const WorkerGitWorktreeHealthScopeSchema =
  CanopyWorkspaceScopeSchema.pick({
    workspaceId: true,
    worktreeId: true,
    authorityId: true,
    targetId: true,
  }).required({ workspaceId: true, worktreeId: true });

export const WorkerGitWorktreeHealthGetParamsSchema = z.strictObject({
  scope: WorkerGitWorktreeHealthScopeSchema,
});

export type WorkerGitWorktreeHealthGetParams = z.output<
  typeof WorkerGitWorktreeHealthGetParamsSchema
>;

export const WorkerGitWorktreeRepositoryIssueSchema = z.strictObject({
  repoId: z.string(),
  code: z.enum(WORKER_GIT_WORKTREE_HEALTH_CODES),
});

export const WorkerGitWorktreeHealthIssueSchema = z.strictObject({
  code: z.enum(WORKER_GIT_WORKTREE_HEALTH_CODES),
  checkedAt: z.iso.datetime({ offset: true }),
  repoIssues: z.array(WorkerGitWorktreeRepositoryIssueSchema).nullable(),
});

export const WorkerGitWorktreeHealthGetResultSchema = z.discriminatedUnion(
  'healthy',
  [
    z.strictObject({ healthy: z.literal(true) }),
    z.strictObject({
      healthy: z.literal(false),
      issue: WorkerGitWorktreeHealthIssueSchema,
    }),
  ],
);

export type WorkerGitWorktreeHealthGetResult = z.output<
  typeof WorkerGitWorktreeHealthGetResultSchema
>;

export const WorkerGitWorktreeHealthGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_GIT_WORKTREE_HEALTH_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_GIT_WORKTREE_HEALTH_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.git.worktree.health.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitWorktreeHealthGetParamsSchema,
      result: WorkerGitWorktreeHealthGetResultSchema,
      error: WorkerGitWorktreeHealthGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_GIT_GRANTS.read],
    }),
  });
