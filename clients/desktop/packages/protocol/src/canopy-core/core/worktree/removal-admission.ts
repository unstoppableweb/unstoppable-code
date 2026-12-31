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

/*
 * Read-only worktree removal source admission (`worktree:check-removal-admission`,
 * CAN-5333 / CAN-5158 / CAN-9912 L6 row 67): previews whether archiving or
 * deleting one or more listed worktrees can reach their source repositories
 * before the renderer runs its own removal effects. Writes nothing, reserves
 * nothing, and takes no mutation fence; the archive or delete admits again on
 * execution.
 *
 * The wire contract carries only workspace and worktree ids, an optional
 * workspace kind hint, and the admission verdict (with no host paths or
 * credentials).
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS = {
  read: 'core.worktree.removalAdmission.read',
} as const;

export const WORKTREE_REMOVAL_ADMISSION_MAX_IDS = 1_000;

export const WORKTREE_REMOVAL_SOURCE_UNAVAILABLE_MESSAGE =
  "Couldn't verify the worktree's source repositories. Check repository access and retry.";

const ID = z.string().min(1).max(512);

export const CoreWorktreeRemovalAdmissionCheckParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeIds: z.array(ID).max(WORKTREE_REMOVAL_ADMISSION_MAX_IDS),
  expectedKind: z.enum(['single-repo', 'multi-repo']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeRemovalAdmissionCheckParams = z.output<
  typeof CoreWorktreeRemovalAdmissionCheckParamsSchema
>;

export const CoreWorktreeRemovalAdmissionCheckResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('admitted'),
    }),
    z.strictObject({
      status: z.literal('refused'),
      worktreeId: ID,
      reason: z.literal('source-unavailable'),
      message: z.string().min(1).max(1_024),
    }),
  ]);
export type CoreWorktreeRemovalAdmissionCheckResult = z.output<
  typeof CoreWorktreeRemovalAdmissionCheckResultSchema
>;

/** No operation-specific error codes: unreadable sources answer as `refused`. */
const REMOVAL_ADMISSION_ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_WORKTREE_REMOVAL_ADMISSION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.worktree.removalAdmission.check': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS.read],
      params: CoreWorktreeRemovalAdmissionCheckParamsSchema,
      result: CoreWorktreeRemovalAdmissionCheckResultSchema,
      error: REMOVAL_ADMISSION_ERROR_SCHEMA,
    }),
  });
