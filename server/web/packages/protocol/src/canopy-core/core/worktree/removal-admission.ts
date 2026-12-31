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

export const CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS = {
  read: 'core.worktree.removalAdmission.read',
} as const;

export const WORKTREE_REMOVAL_ADMISSION_MAX_IDS = 1_000;

export const WORKTREE_REMOVAL_SOURCE_UNAVAILABLE_MESSAGE =
  "Couldn't archive or delete this worktree because its source repositories couldn't be checked. Check repository access and try again.";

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
