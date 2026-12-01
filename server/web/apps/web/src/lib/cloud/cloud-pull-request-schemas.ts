// Request bodies of the cloud pull request and git action routes (REG-3025).
import { z } from 'zod';

/** The longest commit message a git action takes. */
export const CLOUD_GIT_MESSAGE_MAX_CHARS = 20_000;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const branch = z.string().min(1).max(255);
/** Client-generated per click; a retry resends it. */
const idempotencyKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);
/** Core's operation id from a `pending` answer, sent back on a resend. */
const operationId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9-]+$/);
const prNumber = z.number().int().positive().max(2_147_483_647);
/**
 * The repository a request acts on (REG-3023): a multi-repo worktree's
 * root or canopy.json id, or the repository's own id. Required when the
 * worktree has more than one repository.
 */
const repoId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional();
/** On a resend: the chain step it continues (following `operationId`, or
 * starting it at a step boundary). */
const operationStep = z.enum(['pull', 'commit', 'push']);
/** Create PR's chain also ends in its own create step. */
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
      /** The caller's commit message; absent, the server writes one. */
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

/** Opening a pull request (`pr/create`): what the user saw. */
export const cloudPullRequestCreateBodySchema = z
  .object({
    expectedBaseBranch: branch,
    expectedHeadBranch: branch,
    expectedHeadSha: sha,
    repoId,
  })
  .strict();

/** `pr/refresh`: every repository, or the one `repoId` names. */
export const cloudPullRequestRefreshBodySchema = z.object({ repoId }).strict();
