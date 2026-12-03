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

/**
 * The minor schema revision `worker.git.worktree.add` serves (protocol rule 5,
 * CAN-4097 L5-1): revision 2 adds worktree create's modes, `startPoint` (with
 * an optional `trackingRef`) and `existingBranch`. A client sends `revision`
 * and a mode only when the runtime advertises it; the daemon refuses both
 * until L8 (CAN-4737). Without a mode the add is revision 1's.
 */
export const WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION = 2;

const WorktreeAddRefSchema = z.string().min(1).max(4096);

/** A target may be reserved but not yet listed by its owning W5 command. */
export const WorkerGitWorktreeAddParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  branch: z.string(),
  backgroundPriority: z.boolean().optional(),
  revision: z.literal(WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION).optional(),
  /** Revision 2: create a new branch from this revision. */
  startPoint: WorktreeAddRefSchema.optional(),
  /** Revision 2, with `startPoint` pinned to a commit: the ref Git creates from. */
  trackingRef: WorktreeAddRefSchema.optional(),
  /** Revision 2: check out the existing `branch`, from one namespace or either. */
  existingBranch: z
    .strictObject({ namespace: z.enum(['local', 'origin']).optional() })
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
      result: z.strictObject({ branch: z.string() }),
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
