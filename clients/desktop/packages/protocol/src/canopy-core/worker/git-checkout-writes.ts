import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
} from '../errors';
import { WORKER_GIT_GRANTS } from './git';
import {
  WorkerGitCheckoutScopeSchema,
  WorkerGitObjectIdSchema,
  WorkerGitRecordedRepositoryScopeSchema,
} from './git-branch-writes';

export const WORKER_GIT_TURN_REF_MAX_PAIR_START_TREES = 1_000;

export const WORKER_GIT_CHECKOUT_MAX_PATHS = 512;

export const WORKER_GIT_PATCH_MAX_CHARS = 4 * 1024 * 1024;

export const WORKER_GIT_MAX_RELATIVE_PATH_LENGTH = 4_096;

export const WORKER_GIT_MAX_REF_LENGTH = 256;

export const WORKER_GIT_MAX_REMOTE_URL_LENGTH = 2_048;

export function isSafeWorkerGitRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > WORKER_GIT_MAX_RELATIVE_PATH_LENGTH ||
    value.includes('\0') ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value)
  )
    return false;
  const segments = value.split(/[\\/]/);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === '' || segment === '.' || segment === '..') return false;
    if (/^\.git[.\s]*$/i.test(segment) || /^git~\d+$/i.test(segment))
      return false;
  }
  return true;
}

export function isSafeWorkerGitRevision(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > WORKER_GIT_MAX_REF_LENGTH ||
    value.startsWith('-')
  )
    return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

export function isSafeWorkerGitRemoteUrl(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > WORKER_GIT_MAX_REMOTE_URL_LENGTH ||
    value.startsWith('-') ||
    /^[A-Za-z0-9+.-]+::/.test(value)
  )
    return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

export const WorkerGitRelativePathSchema = z
  .string()
  .min(1)
  .max(WORKER_GIT_MAX_RELATIVE_PATH_LENGTH)
  .refine(isSafeWorkerGitRelativePath, 'Invalid repository-relative path.');

export const WorkerGitRevisionRefSchema = z
  .string()
  .min(1)
  .max(WORKER_GIT_MAX_REF_LENGTH)
  .refine(isSafeWorkerGitRevision, 'Invalid Git revision or ref name.');

export const WorkerGitRemoteUrlSchema = z
  .string()
  .min(1)
  .max(WORKER_GIT_MAX_REMOTE_URL_LENGTH)
  .refine(isSafeWorkerGitRemoteUrl, 'Invalid remote URL.');

export const WorkerGitCheckoutFileStatusSchema = z.enum([
  'untracked',
  'added',
  'copied',
  'renamed',
  'modified',
  'deleted',
  'type-changed',
  'unmerged',
]);
export type WorkerGitCheckoutFileStatus = z.output<
  typeof WorkerGitCheckoutFileStatusSchema
>;

const WorkerGitCheckoutWriteRetryDirectiveSchema = z.discriminatedUnion(
  'kind',
  [
    CanopyRetryDirectiveSchema.options[0],
    CanopyRetryDirectiveSchema.options[3],
  ],
);

export const WORKER_GIT_CHECKOUT_WRITE_ERROR_CODES = [
  'worker.git.checkoutWrite.invalidScope',
  'worker.git.checkoutWrite.scopeUnsupported',
  'worker.git.checkoutWrite.callerRefused',
  'worker.git.checkoutWrite.invalidPath',
  'worker.git.checkoutWrite.invalidRef',
  'worker.git.checkoutWrite.remoteAlreadyExists',
  'worker.git.checkoutWrite.patchRejected',
] as const;

export type WorkerGitCheckoutWriteErrorCode =
  (typeof WORKER_GIT_CHECKOUT_WRITE_ERROR_CODES)[number];

export const WorkerGitCheckoutWriteErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_GIT_CHECKOUT_WRITE_ERROR_CODES).optional(),
    retry: WorkerGitCheckoutWriteRetryDirectiveSchema,
  });

export const WorkerGitCheckoutWriteEmptyResultSchema = z.strictObject({});
export type WorkerGitCheckoutWriteEmptyResult = z.output<
  typeof WorkerGitCheckoutWriteEmptyResultSchema
>;

export const WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION = 2;

export const WORKER_GIT_REMOTE_BRIDGE_CLIENT_INSTANCE =
  /^remote-bridge:[1-9][0-9]{0,9}$/u;

export const WorkerGitRemoteDeviceOriginSchema = z.strictObject({
  kind: z.literal('remoteDevice'),
  deviceId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[\x21-\x7e]+$/u),
  clientInstanceId: z
    .string()
    .max(64)
    .regex(WORKER_GIT_REMOTE_BRIDGE_CLIENT_INSTANCE),
});
export type WorkerGitRemoteDeviceOrigin = z.output<
  typeof WorkerGitRemoteDeviceOriginSchema
>;

export const WorkerGitCheckoutFileRevertParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  filePath: WorkerGitRelativePathSchema,
  status: WorkerGitCheckoutFileStatusSchema,
  previousPath: WorkerGitRelativePathSchema.optional(),
  origin: WorkerGitRemoteDeviceOriginSchema.optional(),
});
export type WorkerGitCheckoutFileRevertParams = z.output<
  typeof WorkerGitCheckoutFileRevertParamsSchema
>;

export const WorkerGitCheckoutSnapshotRestoreParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  treeSha: WorkerGitObjectIdSchema,
  headCommitSha: WorkerGitObjectIdSchema.optional(),
});
export type WorkerGitCheckoutSnapshotRestoreParams = z.output<
  typeof WorkerGitCheckoutSnapshotRestoreParamsSchema
>;

export const WorkerGitCheckoutTurnRefPersistParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  treeSha: WorkerGitObjectIdSchema,
  pairStartTrees: z
    .array(WorkerGitObjectIdSchema)
    .max(WORKER_GIT_TURN_REF_MAX_PAIR_START_TREES)
    .optional(),
});
export type WorkerGitCheckoutTurnRefPersistParams = z.output<
  typeof WorkerGitCheckoutTurnRefPersistParamsSchema
>;

export const WorkerGitCheckoutResetParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  ref: WorkerGitRevisionRefSchema,
  disableHooks: z.boolean().optional(),
});
export type WorkerGitCheckoutResetParams = z.output<
  typeof WorkerGitCheckoutResetParamsSchema
>;

export const WorkerGitCheckoutCleanParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  disableHooks: z.boolean().optional(),
});
export type WorkerGitCheckoutCleanParams = z.output<
  typeof WorkerGitCheckoutCleanParamsSchema
>;

export const WorkerGitCheckoutPathsRestoreParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  ref: WorkerGitRevisionRefSchema,
  paths: z
    .array(WorkerGitRelativePathSchema)
    .min(1)
    .max(WORKER_GIT_CHECKOUT_MAX_PATHS),
});
export type WorkerGitCheckoutPathsRestoreParams = z.output<
  typeof WorkerGitCheckoutPathsRestoreParamsSchema
>;

export const WorkerGitCheckoutPathsRemoveParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  paths: z
    .array(WorkerGitRelativePathSchema)
    .min(1)
    .max(WORKER_GIT_CHECKOUT_MAX_PATHS),
});
export type WorkerGitCheckoutPathsRemoveParams = z.output<
  typeof WorkerGitCheckoutPathsRemoveParamsSchema
>;

export const WorkerGitPatchApplyModeSchema = z.enum(['index', 'three-way']);
export type WorkerGitPatchApplyMode = z.output<
  typeof WorkerGitPatchApplyModeSchema
>;

export const WorkerGitPatchApplyParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  patch: z
    .string()
    .min(1)
    .max(WORKER_GIT_PATCH_MAX_CHARS)
    .refine((value) => !value.includes('\0'), 'Patch must not contain NUL.'),
  mode: WorkerGitPatchApplyModeSchema,
  unidiffZero: z.boolean().optional(),
});
export type WorkerGitPatchApplyParams = z.output<
  typeof WorkerGitPatchApplyParamsSchema
>;

export const WorkerGitPatchApplyResultSchema = z.strictObject({
  appliedWithConflicts: z.boolean(),
});
export type WorkerGitPatchApplyResult = z.output<
  typeof WorkerGitPatchApplyResultSchema
>;

export const WorkerGitRemoteAttachParamsSchema = z.strictObject({
  scope: WorkerGitRecordedRepositoryScopeSchema,
  remoteUrl: WorkerGitRemoteUrlSchema,
});
export type WorkerGitRemoteAttachParams = z.output<
  typeof WorkerGitRemoteAttachParamsSchema
>;

export const WorkerGitActionCancelParamsSchema = z.strictObject({
  scope: WorkerGitCheckoutScopeSchema,
  operationId: z.string().min(1).max(512),
});
export type WorkerGitActionCancelParams = z.output<
  typeof WorkerGitActionCancelParamsSchema
>;

export const WorkerGitActionCancelReasonSchema = z.enum([
  'cancel_requested',
  'not_active',
  'refreshing',
]);
export type WorkerGitActionCancelReason = z.output<
  typeof WorkerGitActionCancelReasonSchema
>;

export const WorkerGitActionCancelResultSchema = z.strictObject({
  accepted: z.boolean(),
  reason: WorkerGitActionCancelReasonSchema,
});
export type WorkerGitActionCancelResult = z.output<
  typeof WorkerGitActionCancelResultSchema
>;

export const WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.checkout.file.revert': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutFileRevertParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.snapshot.restore': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutSnapshotRestoreParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.turnRef.persist': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutTurnRefPersistParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.reset': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutResetParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.clean': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutCleanParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.paths.restore': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutPathsRestoreParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.paths.remove': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutPathsRemoveParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.patch.apply': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitPatchApplyParamsSchema,
      result: WorkerGitPatchApplyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.remote.attach': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitRemoteAttachParamsSchema,
      result: WorkerGitCheckoutWriteEmptyResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.action.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitActionCancelParamsSchema,
      result: WorkerGitActionCancelResultSchema,
      error: WorkerGitCheckoutWriteErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });
