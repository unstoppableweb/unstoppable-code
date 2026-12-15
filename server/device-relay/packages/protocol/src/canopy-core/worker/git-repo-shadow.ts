import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { WORKER_GIT_GRANTS } from './git';
import { WorkerGitRecordedRepositoryScopeSchema } from './git-branch-writes';

/** The most shadow keys one reconcile reports as reaped. */
export const WORKER_GIT_REPO_SHADOW_MAX_REAPED = 1_000;

export const WORKER_GIT_REPO_SHADOW_ERROR_CODES = [
  'worker.git.repoShadow.invalidScope',
  'worker.git.repoShadow.scopeUnsupported',
  'worker.git.repoShadow.callerRefused',
  'worker.git.repoShadow.noDefaultBranch',
  'worker.git.repoShadow.fetchFailed',
] as const;

export type WorkerGitRepoShadowErrorCode =
  (typeof WORKER_GIT_REPO_SHADOW_ERROR_CODES)[number];

export const WorkerGitRepoShadowErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_REPO_SHADOW_ERROR_CODES).optional(),
});

/**
 * Why a foreground caller needs the shadow. The daemon owns every freshness
 * and failure-cache decision: `discovery` retries a cached missing default
 * branch once after the remote's HEAD answers, and `health` always probes past
 * the failure cache. No caller supplies a path, an age or a callback.
 */
export const WorkerGitRepoShadowPurposeSchema = z.enum([
  'discovery',
  'index',
  'health',
]);
export type WorkerGitRepoShadowPurpose = z.output<
  typeof WorkerGitRepoShadowPurposeSchema
>;

export const WorkerGitCheckoutRepoShadowEnsureParamsSchema = z.strictObject({
  scope: WorkerGitRecordedRepositoryScopeSchema,
  purpose: WorkerGitRepoShadowPurposeSchema,
});
export type WorkerGitRepoShadowEnsureParams = z.output<
  typeof WorkerGitCheckoutRepoShadowEnsureParamsSchema
>;

/** A detached checkout succeeded from local origin refs after fetch failed. */
const staleSchema = z.strictObject({
  reason: z.literal('fetchFailed'),
  cause: z.enum(['authFailed', 'originUnavailable', 'exitStatus', 'timeout']),
  exitCode: z.number().int().optional(),
});
export type WorkerGitRepoShadowStale = z.output<typeof staleSchema>;

export const WorkerGitCheckoutRepoShadowEnsureResultSchema =
  z.discriminatedUnion('outcome', [
    z.strictObject({
      outcome: z.literal('ready'),
      checkoutPath: z.string().min(1).max(4_096),
      defaultBranch: z.string().min(1).max(256),
      lastSyncAt: z.string().min(1).max(64),
      stale: staleSchema.optional(),
    }),
    /** Discovery only: the remote names no HEAD, so there is no baseline. */
    z.strictObject({ outcome: z.literal('noDefaultBranch') }),
  ]);
export type WorkerGitRepoShadowEnsureResult = z.output<
  typeof WorkerGitCheckoutRepoShadowEnsureResultSchema
>;

/**
 * `baselineRead`: refresh stale or missing shadows of the recorded workspace
 * source repositories. `workspaceDeleted`: reap shadows no recorded workspace
 * references any more, after their pins end.
 */
export const WorkerGitRepoShadowReconcileParamsSchema = z.strictObject({
  reason: z.enum(['baselineRead', 'workspaceDeleted']),
});

export const WorkerGitRepoShadowReconcileResultSchema = z.strictObject({
  /** Opaque shadow directory keys whose checkout and metadata were removed. */
  reapedShadowKeys: z
    .array(z.string().regex(/^[0-9a-f]{16}$/))
    .max(WORKER_GIT_REPO_SHADOW_MAX_REAPED),
});

/**
 * The repository shadow single writer on the core daemon (CAN-9912): every
 * shadow checkout, its metadata and its Git worktree registration change only
 * there, over recorded repository identities. Code Graph builds hold a shadow
 * through the owner-only `core.repoShadow.pin.*` instead.
 */
export const WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.git.checkout.repoShadow.ensure': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitCheckoutRepoShadowEnsureParamsSchema,
      result: WorkerGitCheckoutRepoShadowEnsureResultSchema,
      error: WorkerGitRepoShadowErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
    'worker.git.checkout.repoShadow.reconcile': defineCanopyInstruction({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitRepoShadowReconcileParamsSchema,
      result: WorkerGitRepoShadowReconcileResultSchema,
      error: WorkerGitRepoShadowErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_GIT_GRANTS.write],
    }),
  });
