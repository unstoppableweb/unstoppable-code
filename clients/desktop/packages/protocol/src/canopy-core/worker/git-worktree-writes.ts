import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { WORKER_GIT_GRANTS } from './git';
import {
  WorkerGitCheckoutScopeSchema,
  WorkerGitRecordedRepositoryScopeSchema,
} from './git-branch-writes';

export const WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION = 5;

const WorktreeAddRefSchema = z.string().min(1).max(4096);

export const WorkerGitWorktreeAddParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  branch: z.string(),
  backgroundPriority: z.boolean().optional(),
  revision: z
    .union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)])
    .optional(),
  startPoint: WorktreeAddRefSchema.optional(),
  trackingRef: WorktreeAddRefSchema.optional(),
  existingBranch: z
    .strictObject({ namespace: z.enum(['local', 'origin']).optional() })
    .optional(),
  expectedCheckoutName: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,255}$/)
    .optional(),
});
export const WorkerGitWorktreeRemoveParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
});
export const WorkerGitWorktreePruneParamsSchema = z.strictObject({
  scope: WorkerGitRecordedRepositoryScopeSchema,
});
export type WorkerGitWorktreeAddParams = z.output<
  typeof WorkerGitWorktreeAddParamsSchema
>;
export type WorkerGitWorktreeRemoveParams = z.output<
  typeof WorkerGitWorktreeRemoveParamsSchema
>;
export type WorkerGitWorktreePruneParams = z.output<
  typeof WorkerGitWorktreePruneParamsSchema
>;
export const WorkerGitWorktreeAddResultSchema = z.strictObject({
  branch: z.string(),
  created: z.boolean().optional(),
  commit: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
});
export type WorkerGitWorktreeAddResult = z.output<
  typeof WorkerGitWorktreeAddResultSchema
>;
export const WorkerGitWorktreeWriteErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.git.worktree.invalidScope',
        'worker.git.worktree.scopeUnsupported',
        'worker.git.worktree.callerRefused',
      ])
      .optional(),
  });
export const WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.worktree.add': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'worker-only',
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.worktreeWrite],
      params: WorkerGitWorktreeAddParamsSchema,
      result: WorkerGitWorktreeAddResultSchema,
      error: WorkerGitWorktreeWriteErrorSchema,
    }),
    'worker.git.worktree.remove': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'worker-only',
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.worktreeWrite],
      params: WorkerGitWorktreeRemoveParamsSchema,
      result: z.strictObject({}),
      error: WorkerGitWorktreeWriteErrorSchema,
    }),
    'worker.git.worktree.prune': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'worker-only',
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.worktreeWrite],
      params: WorkerGitWorktreePruneParamsSchema,
      result: z.strictObject({}),
      error: WorkerGitWorktreeWriteErrorSchema,
    }),
  });
