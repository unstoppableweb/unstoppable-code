import { z } from 'zod';

export const CLOUD_GIT_MESSAGE_MAX_CHARS = 20_000;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const branch = z.string().min(1).max(255);
const idempotencyKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);
const operationId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9-]+$/);
const prNumber = z.number().int().positive().max(2_147_483_647);
const repoId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional();
const operationStep = z.enum(['pull', 'commit', 'push']);
const createOperationStep = z.enum(['pull', 'commit', 'push', 'create']);

export const cloudGitActionBodySchema = z
  .object({
    idempotencyKey,
    expectedBranch: branch,
    expectedHeadSha: sha,
    operationId: operationId.optional(),
    repoId,
  })
  .strict();

export const cloudGitCommitBodySchema = cloudGitActionBodySchema
  .extend({ message: z.string().max(CLOUD_GIT_MESSAGE_MAX_CHARS).optional() })
  .strict();

export const cloudPullRequestActionBodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create_auto'),
      idempotencyKey,
      expectedBaseBranch: branch,
      expectedHeadBranch: branch,
      expectedHeadSha: sha,
      operationId: operationId.optional(),
      operationStep: createOperationStep.optional(),
      repoId,
    })
    .strict(),
  z
    .object({
      action: z.literal('commit'),
      idempotencyKey,
      expectedBranch: branch,
      expectedHeadSha: sha,
      push: z.boolean(),
      pullFirst: z.boolean(),
      message: z.string().min(1).max(CLOUD_GIT_MESSAGE_MAX_CHARS).optional(),
      operationId: operationId.optional(),
      operationStep: operationStep.optional(),
      repoId,
    })
    .strict(),
  z
    .object({
      action: z.literal('merge'),
      expectedPrNumber: prNumber,
      expectedBaseBranch: branch,
      expectedHeadBranch: branch,
      expectedHeadSha: sha,
      repoId,
    })
    .strict(),
  z
    .object({
      action: z.literal('update_base_branch'),
      idempotencyKey,
      operationId: operationId.optional(),
      expectedPrNumber: prNumber,
      baseBranch: branch,
      repoId,
    })
    .strict(),
]);

export const cloudGitCancelBodySchema = z
  .object({ operationId, repoId })
  .strict();

export const cloudPullRequestCreateBodySchema = z
  .object({
    expectedBaseBranch: branch,
    expectedHeadBranch: branch,
    expectedHeadSha: sha,
    repoId,
  })
  .strict();

export const cloudPullRequestRefreshBodySchema = z.object({ repoId }).strict();
