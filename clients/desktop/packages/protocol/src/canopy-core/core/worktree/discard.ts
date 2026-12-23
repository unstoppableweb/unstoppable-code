import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { ProjectDeletionDiscardDescriptionSchema } from '../../../remote-control/shell/project-deletion-discard-schemas';
import {
  WorktreeDiscardDescriptionSchema,
  WorktreeDiscardResultSchema,
} from '../../../remote-control/shell/worktree-discard-schemas';

/*
 * CAN-9912 L6 (`worktree:discard-describe`, `workspace:delete-discard-describe`,
 * `worktree:discard`): user-only worktree discard description, project deletion
 * discard description, and confirmed worktree discard execution on core-daemon.
 *
 * Dedicated desktop-peer-only grants (`core.worktree.discard.describe` and
 * `core.worktree.discard.execute`) keep these operations restricted to the
 * launching desktop's proven peer; renderers, agents, MCP, CLI clients, and
 * unproven peers never hold them.
 */

export const CORE_WORKTREE_DISCARD_GRANTS = {
  describe: 'core.worktree.discard.describe',
  execute: 'core.worktree.discard.execute',
} as const;

const id = z.string().min(1).max(512);

const inFlightOperationIds = z.array(id).max(500).optional();

export const CoreWorktreeDiscardDescribeParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  retainedArchives: z.boolean().optional(),
  ignoreInterruptedDeletion: z.boolean().optional(),
  inFlightOperationIds,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeDiscardDescribeParams = z.output<
  typeof CoreWorktreeDiscardDescribeParamsSchema
>;

export const CoreWorktreeDiscardDescribeResultSchema =
  WorktreeDiscardDescriptionSchema;
export type CoreWorktreeDiscardDescribeResult = z.output<
  typeof CoreWorktreeDiscardDescribeResultSchema
>;

export const CoreWorkspaceDeleteDiscardDescribeParamsSchema = z.strictObject({
  workspaceId: id,
  retainedArchives: z.boolean().optional(),
  inFlightOperationIds,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkspaceDeleteDiscardDescribeParams = z.output<
  typeof CoreWorkspaceDeleteDiscardDescribeParamsSchema
>;

export const CoreWorkspaceDeleteDiscardDescribeResultSchema =
  ProjectDeletionDiscardDescriptionSchema;
export type CoreWorkspaceDeleteDiscardDescribeResult = z.output<
  typeof CoreWorkspaceDeleteDiscardDescribeResultSchema
>;

export const CoreWorktreeDiscardParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  confirmation: z.string().min(1).max(256),
  retainedArchives: z.boolean().optional(),
  inFlightOperationIds,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeDiscardParams = z.output<
  typeof CoreWorktreeDiscardParamsSchema
>;

export const CoreWorktreeDiscardResultSchema = WorktreeDiscardResultSchema;
export type CoreWorktreeDiscardResult = z.output<
  typeof CoreWorktreeDiscardResultSchema
>;

export const CoreWorktreeDiscardErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_WORKTREE_DISCARD_DESCRIBE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.discard.describe': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_WORKTREE_DISCARD_GRANTS.describe],
      params: CoreWorktreeDiscardDescribeParamsSchema,
      result: CoreWorktreeDiscardDescribeResultSchema,
      error: CoreWorktreeDiscardErrorSchema,
    }),
    'core.workspace.delete.discard.describe': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_WORKTREE_DISCARD_GRANTS.describe],
      params: CoreWorkspaceDeleteDiscardDescribeParamsSchema,
      result: CoreWorkspaceDeleteDiscardDescribeResultSchema,
      error: CoreWorktreeDiscardErrorSchema,
    }),
  });

export const CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.discard': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_WORKTREE_DISCARD_GRANTS.execute],
      params: CoreWorktreeDiscardParamsSchema,
      result: CoreWorktreeDiscardResultSchema,
      error: CoreWorktreeDiscardErrorSchema,
    }),
  });

export const CORE_WORKTREE_DISCARD_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    ...CORE_WORKTREE_DISCARD_DESCRIBE_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKTREE_DISCARD_EXECUTE_INSTRUCTION_DEFINITIONS,
  });
