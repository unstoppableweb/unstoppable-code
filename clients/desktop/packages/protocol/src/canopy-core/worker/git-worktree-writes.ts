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
 * and a mode only when the runtime advertises it. Revision 3 (CAN-9221) adds
 * `expectedCheckoutName`, a checkout name the host compares with the one its
 * records give. The daemon serves both. Without a mode the add is revision 1's.
 * Revision 4 (CAN-10536) answers `created`: whether this add made the branch
 * it checked out, so a cancelled create deletes only a branch it made.
 * Revision 5 (CAN-10710) answers `commit` with a made branch: the commit the
 * add made it at, so a cancel deletes the branch only while it is still there.
 */
export const WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION = 5;

const WorktreeAddRefSchema = z.string().min(1).max(4096);

/** A target may be reserved but not yet listed by its owning W5 command. */
export const WorkerGitWorktreeAddParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  branch: z.string(),
  backgroundPriority: z.boolean().optional(),
  revision: z
    .union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)])
    .optional(),
  /** Revision 2: create a new branch from this revision. */
  startPoint: WorktreeAddRefSchema.optional(),
  /** Revision 2, with `startPoint` pinned to a commit: the ref Git creates from. */
  trackingRef: WorktreeAddRefSchema.optional(),
  /** Revision 2: check out the existing `branch`, from one namespace or either. */
  existingBranch: z
    .strictObject({ namespace: z.enum(['local', 'origin']).optional() })
    .optional(),
  /**
   * Revision 3 or later (CAN-9221): the checkout folder name the caller computed, one
   * path segment under the checkout-name rule (no separator, no `..`). The
   * host refuses an add whose recorded checkout name differs. It names no
   * host path.
   */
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
/**
 * The branch the checkout holds. Revision 4 (CAN-10536): `created` is true
 * when this add made that branch (`worktree add -b`), false when it checked
 * out a branch that already existed. It is answered only to a request that
 * sent revision 4; a caller that reads no `created` must treat the branch as
 * not made by the add.
 *
 * Revision 5 (CAN-10710): `commit` is the full object id the add made the
 * branch at, its start point read just before the add. It comes only with
 * `created: true`, only to a request that sent revision 5, and is absent
 * when the host could not read it. A caller deletes the branch only while it
 * still points there (`worker.git.branch.delete` `forceAtTip`), so a start
 * point that moved before the add makes the delete keep the branch.
 */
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
