import { z } from 'zod';
import { defineCanopyInstruction } from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

const id = z.string().min(1).max(512);
const nonBlankText = z.string().min(1).max(512).regex(/\S/);

export const CoreWorktreeRepoAddParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  repoId: id,
  branchNameOverride: nonBlankText.optional(),
});
export type CoreWorktreeRepoAddParams = z.output<
  typeof CoreWorktreeRepoAddParamsSchema
>;

export const CoreWorktreeRepoAddResultSchema = z.strictObject({
  branchName: z.string().min(1).max(512),
});
export type CoreWorktreeRepoAddResult = z.output<
  typeof CoreWorktreeRepoAddResultSchema
>;

export const CoreWorktreeRepoRemoveParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  repoId: id,
});
export type CoreWorktreeRepoRemoveParams = z.output<
  typeof CoreWorktreeRepoRemoveParamsSchema
>;

export const CoreWorktreeRepoRemoveResultSchema = z.strictObject({
  folderRemoved: z.boolean(),
  keptReason: z.string().min(1).max(512).optional(),
  branchDeleted: z.string().min(1).max(512).optional(),
});
export type CoreWorktreeRepoRemoveResult = z.output<
  typeof CoreWorktreeRepoRemoveResultSchema
>;

export const CORE_WORKTREE_REPO_MEMBERSHIP_ERROR_CODES = [
  'core.worktree.repo.callerRefused',
  'core.worktree.repo.notFound',
  'core.worktree.repo.alreadyExists',
  'core.worktree.repo.inUse',
  'core.worktree.repo.invalidState',
] as const;

export const CoreWorktreeRepoMembershipErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKTREE_REPO_MEMBERSHIP_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

/**
 * Multi-repo worktree member checkout add and remove operations hosted on
 * `core-daemon` for the launching desktop's proven peer (CAN-9912).
 */
export const CORE_WORKTREE_REPO_MEMBERSHIP_INSTRUCTIONS = {
  'core.worktree.repo.add': defineCanopyInstruction({
    plane: 'core',
    domain: 'worktree',
    version: 1,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: ['core.worktree.write'],
    params: CoreWorktreeRepoAddParamsSchema,
    result: CoreWorktreeRepoAddResultSchema,
    error: CoreWorktreeRepoMembershipErrorSchema,
  }),
  'core.worktree.repo.remove': defineCanopyInstruction({
    plane: 'core',
    domain: 'worktree',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.worktree.write'],
    params: CoreWorktreeRepoRemoveParamsSchema,
    result: CoreWorktreeRepoRemoveResultSchema,
    error: CoreWorktreeRepoMembershipErrorSchema,
  }),
};
