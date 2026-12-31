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

/** The most paired turn start trees one turn ref may end (CAN-9223). */
export const WORKER_GIT_TURN_REF_MAX_PAIR_START_TREES = 1_000;

/** Maximum number of repo-relative paths per checkout path restore/remove call. */
export const WORKER_GIT_CHECKOUT_MAX_PATHS = 512;

/** Maximum unified diff patch length accepted by `worker.git.patch.apply` (4 MiB UTF-16 ceiling). */
export const WORKER_GIT_PATCH_MAX_CHARS = 4 * 1024 * 1024;

/** Maximum length of a single repo-relative path accepted by checkout writes. */
export const WORKER_GIT_MAX_RELATIVE_PATH_LENGTH = 4_096;

/** Maximum length of a revision or ref name accepted by checkout writes. */
export const WORKER_GIT_MAX_REF_LENGTH = 256;

/** Maximum length of a remote URL accepted by `worker.git.remote.attach`. */
export const WORKER_GIT_MAX_REMOTE_URL_LENGTH = 2_048;

/**
 * Validates a repository-relative path: non-empty, no NUL, no absolute prefix,
 * no Windows drive prefix, no `..` traversal segment, and never `.git` itself
 * or a path inside `.git/`.
 */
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

/**
 * Validates a Git ref or revision name: non-empty, bounded, no NUL, no leading
 * `-` (option injection), no control characters or whitespace.
 */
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

/**
 * Validates a remote URL for `worker.git.remote.attach`: non-empty, bounded,
 * no NUL, no leading `-`, no control characters or whitespace.
 */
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

/**
 * `worker.git.checkout.file.revert` revision 2 (CAN-9912): the request may
 * name the paired Remote Control device it was sent for.
 */
export const WORKER_GIT_CHECKOUT_FILE_REVERT_SCHEMA_REVISION = 2;

/** The bridge client instance Electron main mints for a paired controller. */
export const WORKER_GIT_REMOTE_BRIDGE_CLIENT_INSTANCE =
  /^remote-bridge:[1-9][0-9]{0,9}$/u;

/**
 * The paired controller a routed file revert was sent for (CAN-9912). Main
 * fills it from the IPC sender it resolved to that device's bridge, never
 * from renderer input. The daemon admits it only from a session holding
 * `WORKER_GIT_GRANTS.bridgeOrigin`, so the paired write keeps its sender.
 * It names a caller and carries no grants.
 */
export const WorkerGitRemoteDeviceOriginSchema = z.strictObject({
  kind: z.literal('remoteDevice'),
  /** The paired controller device: printable ASCII, as pairing mints it. */
  deviceId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[\x21-\x7e]+$/u),
  /** The bridge's client instance, `remote-bridge:<id>`. */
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
  /** Revision 2: the paired controller this revert was sent for. */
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
  /** Start trees of the captured turns this tree ends: a pair ref each (CAN-8806). */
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

/**
 * Remaining portable Git write and cancellation operations served on the core
 * daemon over recorded workspace/worktree scopes (CAN-9912).
 */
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
