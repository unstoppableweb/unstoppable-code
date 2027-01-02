import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

const id = z.string().min(1).max(512);

export const WORKER_GIT_PATHS_MAX_ITEMS = 10_000;

export const WorkerGitStatusGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  repoId: id,
});

export type WorkerGitStatusGetParams = z.output<
  typeof WorkerGitStatusGetParamsSchema
>;

export const WORKER_GIT_FILE_STATUSES = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'untracked',
  'conflicted',
] as const;

export const WorkerGitStatusGetResultSchema = z
  .object({
    repoId: id,
    branch: z.string(),
    headSha: z.string(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    files: z.array(
      z
        .object({
          path: z.string(),
          status: z.enum(WORKER_GIT_FILE_STATUSES),
          staged: z.boolean(),
        })
        .catchall(CanopyJsonValueSchema),
    ),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerGitStatusGetResult = z.output<
  typeof WorkerGitStatusGetResultSchema
>;

export const WorkerGitStatusGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'worker.git.status.invalidState',
      'worker.git.status.revisionConflict',
      'worker.git.status.notFound',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_GIT_DIFF_SCHEMA_REVISION = 2;

export const WORKER_GIT_DIFF_READS_REVISION = 3;

export const WorkerGitDiffGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  repoId: id,
  base: z.string().optional(),
  head: z.string(),
  paths: z.array(z.string()).max(WORKER_GIT_PATHS_MAX_ITEMS).optional(),
  contextLines: z.number().int().min(0).max(100).optional(),
  revision: z
    .union([
      z.literal(WORKER_GIT_DIFF_SCHEMA_REVISION),
      z.literal(WORKER_GIT_DIFF_READS_REVISION),
    ])
    .optional(),
});

export type WorkerGitDiffGetParams = z.output<
  typeof WorkerGitDiffGetParamsSchema
>;

export const WORKER_GIT_DIFF_FILE_STATUSES = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type_changed',
  'untracked',
  'unmerged',
  'unknown',
] as const;

export type WorkerGitDiffFileStatus =
  (typeof WORKER_GIT_DIFF_FILE_STATUSES)[number];

export const WORKER_GIT_DIFF_MAX_PATCH_LENGTH = 8_000_000;

export const WorkerGitDiffFileSchema = z
  .object({
    path: z.string(),
    previousPath: z.string().nullable(),
    status: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    patch: z.string().max(WORKER_GIT_DIFF_MAX_PATCH_LENGTH).nullable(),
    binary: z.boolean().optional(),
    staged: z.boolean().optional(),
    counted: z.literal(false).optional(),
    patchTruncated: z.literal(true).optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerGitDiffFile = z.output<typeof WorkerGitDiffFileSchema>;

const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const WORKER_GIT_DIFF_MAX_UNTRACKED_ESTIMATES = 200;

export const WorkerGitDiffReadSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    fields: z.array(z.string()),
    overCap: z.literal(true).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    exitCode: z.number().int().nullable(),
  }),
]);

export type WorkerGitDiffRead = z.output<typeof WorkerGitDiffReadSchema>;

export const WorkerGitDiffReadsSchema = z.strictObject({
  nameStatus: WorkerGitDiffReadSchema,
  numstat: WorkerGitDiffReadSchema,
  untracked: WorkerGitDiffReadSchema.nullable(),
  unmerged: WorkerGitDiffReadSchema.nullable(),
  untrackedEstimates: z
    .array(
      z.strictObject({
        insertions: z.number().int().nonnegative(),
        binary: z.boolean(),
        confined: z.literal(true).optional(),
      }),
    )
    .max(WORKER_GIT_DIFF_MAX_UNTRACKED_ESTIMATES),
});

export type WorkerGitDiffReads = z.output<typeof WorkerGitDiffReadsSchema>;

export const WorkerGitDiffGetResultSchema = z
  .object({
    files: z.array(WorkerGitDiffFileSchema),
    truncated: z.boolean(),
    repoId: id.optional(),
    headSha: objectId.optional(),
    base: z.string().nullable().optional(),
    mergeBaseSha: objectId.nullable().optional(),
    filesTruncated: z.boolean().optional(),
    reads: WorkerGitDiffReadsSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerGitDiffGetResult = z.output<
  typeof WorkerGitDiffGetResultSchema
>;

export const WORKER_GIT_DIFF_ERROR_CODES = [
  'worker.git.diff.invalidState',
  'worker.git.diff.revisionConflict',
  'worker.git.diff.notFound',
  'worker.git.diff.invalidScope',
  'worker.git.diff.scopeUnsupported',
  'worker.git.diff.invalidRange',
  'worker.git.diff.objectMissing',
] as const;

export const WorkerGitDiffGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_DIFF_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_GIT_DIFF_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.git.diff.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitDiffGetParamsSchema,
      result: WorkerGitDiffGetResultSchema,
      error: WorkerGitDiffGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
  },
);

export const WORKER_GIT_STATUS_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.git.status.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitStatusGetParamsSchema,
      result: WorkerGitStatusGetResultSchema,
      error: WorkerGitStatusGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
  },
);

export const WORKER_GIT_CHANGE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    ...WORKER_GIT_STATUS_QUERY_DEFINITIONS,
    ...WORKER_GIT_DIFF_QUERY_DEFINITIONS,
  },
);
