// ---------------------------------------------------------------------------
// Cloud worktree store (REG-3022). Server-only persistence primitives every
// worktree flow builds on: the idempotent claim, owned reads, locked state
// transitions, sandbox recording and provisioning completion, the
// per-worktree job lease with its guarded writes, the durable execution
// claims that hold the archive/recovery fence, and the bookkeeping of the
// worktree's git control session (intent, publication, cleanup ownership).
//
// Concurrency rules (the cross-task contract):
// - Locks are `SELECT … FOR UPDATE` inside short transactions, taken in the
//   order account admission lock → project (`cloud_workspaces`) → worktree →
//   chat. No lock is ever held across Core or provider I/O.
// - Everything a decision depends on (ownership, parent lifecycle, worktree
//   state, the lease) is re-read under the lock; nothing trusts a snapshot.
// - One job lease per worktree covers provisioning, archive and recovery, so
//   two jobs never own a worktree at once. Every guarded write re-checks the
//   lease token, the attempt, the expected sandbox identity, the sandbox
//   revision and the lifecycle revision under the row lock and returns false
//   on any mismatch: a worker whose lease was taken over publishes nothing.
//   Fencing is by token, not by clock; expiry only permits a takeover.
// - Same-project membership is checked explicitly before any insert: the
//   workspace-repository foreign key is DEFERRABLE INITIALLY DEFERRED, so a
//   foreign id would otherwise fail only at COMMIT.
// - Lifecycle (`archivedAt` / `expiresAt` / `purgedAt`, C1) is written only
//   through its own primitives below, as a compare-and-set on the lifecycle
//   revision the caller read under the locks; each change bumps it, which
//   fences every job guard and expiry selection taken before.
// - The archive job (C2) enters ARCHIVING only through the fence
//   (`establishWorktreeJobLocked`, which moves the lifecycle revision) and
//   leaves it only through its own guarded terminal writes: ARCHIVED
//   (`completeWorktreeArchiveLocked`, which stamps `archivedAt`) or back to
//   READY (`cancelWorktreeArchiveLocked`). Either ends the job's lease and
//   moves the lifecycle revision again, so its old guard holds nothing.
// - Verification and recovery (C3) share the lease. A rebuild starts only
//   through `beginWorktreeRecoveryLocked` (which freezes its source,
//   allocates the next sandbox revision and moves the lifecycle revision),
//   keeps its candidate in `recoveryProgress` while the row keeps its
//   original sandbox, and publishes only through the atomic cutover
//   (`completeWorktreeRecoveryCutoverLocked`) or ends through the cancel
//   (`finishWorktreeRecoveryCancelLocked`); both move the lifecycle revision.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import { isCanonicalUuid, isUuid } from '@/lib/uuid';
import { Prisma, type CloudWorktree } from '../../../generated/client';
import type { ManagedCasResult } from './managed-setters';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from './cloud-errors';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import type { CoreSessionAccountFacts } from './cloud-core-session-start';
import {
  createCloudProvisioningClaim,
  isWorktreeGitSessionClaim,
  readSandboxClaimRevision,
  readWorktreeGitSessionClaimKey,
} from './cloud-provisioning-claim';
import { cloudRepositoryManifestId } from './cloud-repository-contracts';
import { clearCloudWorktreeJobBackoff } from './cloud-worktree-reconcile';
import {
  isGitBranchName,
  normalizeCloudWorktreeLabel,
  type CloudWorktreeCreateRequest,
  type CloudWorktreeErrorCode,
  type CloudWorktreeState,
} from './cloud-worktree-contracts';
import {
  CloudWorktreeError,
  CloudWorktreeParentMovedError,
  cloudWorktreeCombining,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import {
  MAX_WORKTREE_EXECUTION_CLAIMS,
  WORKTREE_EXECUTION_CLAIM_ABANDONED_MS,
  cloudWorktreeRecoveryAdvancing,
  parseCloudWorktreeArchiveProgress,
  parseCloudWorktreeRecoveryProgress,
  parseWorktreeExecutionClaims,
  toStoredWorktreeExecutionClaims,
  worktreeGitSessionIdempotencyKey,
  WorktreeJobGuardError,
  type CloudWorktreeArchiveProgressV1,
  type CloudWorktreeArchiveStep,
  type CloudWorktreeRecoveryProgressV1,
  type CloudWorktreeRecoveryStoredSource,
  type StoredWorktreeExecutionClaim,
  type StoredWorktreeExecutionClaims,
  type WorktreeExecutionClaimKind,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import { retiredResourceMarked } from './cloud-worktree-retired-marks';
import { listCloudWorktreeBranchHoldersLocked } from './cloud-worktree-branch-holders';
import {
  cancelPendingBranchRenamesLocked,
  observedBranchChangeData,
} from './cloud-worktree-branch-rename-record';
import {
  hashCloudWorktreeSpec,
  parseCloudWorktreeArchiveOutcome,
  parseCloudWorktreeCheckpointReceipt,
  parseCloudWorktreeSpec,
  type CloudWorktreeArchiveOutcomeV1,
  type CloudWorktreeCheckpointReceiptV1,
  type CloudWorktreeProvisioningSpecV1,
} from './cloud-worktree-spec';

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/**
 * A worktree's repositories in its own order: the per-worktree `ordinal` (a
 * combined worktree's retained layout, Task 5b), then the project row's, which
 * orders legacy rows written before it (nulls sort last in PostgreSQL).
 */
export const WORKTREE_REPOSITORY_ORDER: Prisma.CloudWorktreeRepositoryOrderByWithRelationInput[] =
  [{ ordinal: 'asc' }, { cloudWorkspaceRepository: { ordinal: 'asc' } }];

/**
 * The include every worktree row read carries (also the listing's). Rows in
 * the worktree's repository order, so `repositories[0]` is the root (REG-3023).
 */
export const WORKTREE_ROW_INCLUDE = {
  // Add repository: the unfinished combine the DTO names (Task 5).
  activeCombine: {
    select: { externalId: true, phase: true, decision: true, errorCode: true },
  },
  repositories: {
    orderBy: WORKTREE_REPOSITORY_ORDER,
    include: {
      cloudWorkspaceRepository: {
        select: {
          externalId: true,
          ownerLogin: true,
          repoName: true,
          subdirectoryName: true,
        },
      },
    },
  },
} as const satisfies Prisma.CloudWorktreeInclude;

const OWNED_WORKTREE_INCLUDE = {
  ...WORKTREE_ROW_INCLUDE,
  cloudWorkspace: {
    select: {
      id: true,
      externalId: true,
      accountId: true,
      executionKind: true,
      archivedAt: true,
      expiresAt: true,
      purgedAt: true,
      lifecycleRevision: true,
      account: { select: { userId: true, coreContextAccountId: true } },
      // The paid boundary before a billable mint or wake (REG-3022 C6).
      ownerOrganization: { select: { id: true, externalId: true } },
    },
  },
} as const satisfies Prisma.CloudWorktreeInclude;

/** A worktree with its repositories and their project-repository identity. */
export type WorktreeRow = Prisma.CloudWorktreeGetPayload<{
  include: typeof WORKTREE_ROW_INCLUDE;
}>;

/** A worktree read for its owner, with the parent project's lifecycle. */
export type OwnedWorktreeRow = Prisma.CloudWorktreeGetPayload<{
  include: typeof OWNED_WORKTREE_INCLUDE;
}>;

/** Fields every guard check reads. */
interface GuardedFields {
  readonly id: number;
  readonly jobLeaseToken: string | null;
  readonly lifecycleRevision: number;
  readonly sandboxRevision: number;
  readonly coreSandboxId: string | null;
  readonly archiveAttempt: number;
  readonly purgedAt: Date | null;
}

function holdsGuard<T extends GuardedFields>(
  row: T | null,
  guard: WorktreeJobGuard,
): row is T {
  return (
    row !== null &&
    row.purgedAt === null &&
    row.id === guard.worktreeId &&
    row.jobLeaseToken === guard.leaseToken &&
    row.lifecycleRevision === guard.lifecycleRevision &&
    row.sandboxRevision === guard.sandboxRevision &&
    row.coreSandboxId === guard.coreSandboxId &&
    row.archiveAttempt === guard.attempt
  );
}

/** The guard as an update filter: a second line behind the locked re-read. */
function guardWhere(guard: WorktreeJobGuard): Prisma.CloudWorktreeWhereInput {
  return {
    id: guard.worktreeId,
    jobLeaseToken: guard.leaseToken,
    lifecycleRevision: guard.lifecycleRevision,
    sandboxRevision: guard.sandboxRevision,
    coreSandboxId: guard.coreSandboxId,
    archiveAttempt: guard.attempt,
    purgedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

/**
 * Row-locks one worktree. Take it after the project lock and before any chat
 * lock; the caller re-reads the row afterwards.
 *
 * A worktree's parent can change (Add repository moves it into another
 * project, Task 5), so a caller that picked its project lock from an
 * unlocked read names that project: the parent is re-read under the row lock
 * and a mismatch throws `CloudWorktreeParentMovedError` (a fresh read and one
 * retry pick the right project lock). `null` is only for a caller that holds
 * no project lock and decides nothing about the parent: a job guard's
 * lifecycle revision, which every move bumps, fences it instead. A missing
 * row is the caller's re-read to answer.
 */
export async function lockCloudWorktree(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  expectedWorkspaceId: number | null,
): Promise<void> {
  const rows: unknown =
    await tx.$queryRaw`SELECT cloud_workspace_id FROM cloud_worktrees WHERE id = ${worktreeId} FOR UPDATE`;
  if (expectedWorkspaceId === null || !Array.isArray(rows)) return;
  const locked: readonly unknown[] = rows;
  const [row] = locked;
  if (typeof row !== 'object' || row === null) return;
  if (Reflect.get(row, 'cloud_workspace_id') !== expectedWorkspaceId) {
    throw new CloudWorktreeParentMovedError();
  }
}

// ---------------------------------------------------------------------------
// Provisioning claims
// ---------------------------------------------------------------------------
//
// `core_provisioning_claims` holds two kinds of token side by side: sandbox
// mints (`sandbox`, one per admitted mint, the purge barrier for the
// deterministic name it may have created) and git control session intents
// (`worktree-git-session`). Its length is never "a sandbox claim is pending":
// read sandbox claims through these accessors.

/**
 * Add repository: throws `cloud-worktree-combining`, naming the combine,
 * while one owns the worktree (`activeCombineId` set from its claim until
 * Core acknowledged the finalize or confirmed the cancel). Every job start
 * and lifecycle change runs it under the worktree lock, so none overlaps a
 * combine's fence or its publication.
 */
export async function assertWorktreeNotCombiningLocked(
  tx: Pick<Prisma.TransactionClient, 'cloudWorktreeCombine'>,
  activeCombineId: number | null,
): Promise<void> {
  if (activeCombineId == null) return;
  const combine = await tx.cloudWorktreeCombine.findUnique({
    where: { id: activeCombineId },
    select: { externalId: true },
  });
  throw cloudWorktreeCombining(combine?.externalId);
}

/**
 * Add repository: the project half of the barrier. Caller holds the project
 * lock. Throws `cloud-worktree-combining` while an unfinished combine names
 * the project as its source or its destination: its lifecycle, and the
 * settings the destination's compatibility key covers, wait for the combine.
 */
export async function assertWorkspaceNotCombining(
  db: Pick<Prisma.TransactionClient, 'cloudWorktreeCombine'>,
  workspaceId: number,
): Promise<void> {
  const combine = await db.cloudWorktreeCombine.findFirst({
    where: {
      OR: [
        { sourceWorkspaceId: workspaceId },
        { destinationWorkspaceId: workspaceId },
      ],
      phase: { notIn: ['FINALIZED', 'CANCELLED'] },
    },
    select: { externalId: true },
    orderBy: { id: 'asc' },
  });
  if (combine !== null) throw cloudWorktreeCombining(combine.externalId);
}

/**
 * Every pending sandbox claim, of any revision. Anything that is not a git
 * session intent counts, an unreadable token included: a barrier with no
 * proof of what it guards is kept, never assumed settled.
 */
export function pendingWorktreeSandboxClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): readonly string[] {
  return row.coreProvisioningClaims.filter(
    (token) => !isWorktreeGitSessionClaim(token),
  );
}

/**
 * The pending sandbox claims admitted for the row's current sandbox
 * revision, oldest first: the mints whose deterministic name
 * `worktree:<id>:r<sandboxRevision>` a create may already have used.
 */
export function currentWorktreeSandboxClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
  readonly sandboxRevision: number;
}): readonly string[] {
  return row.coreProvisioningClaims.filter(
    (token) => readSandboxClaimRevision(token) === row.sandboxRevision,
  );
}

// ---------------------------------------------------------------------------
// Stored JSON
// ---------------------------------------------------------------------------

function specJson(
  spec: CloudWorktreeProvisioningSpecV1,
): Prisma.InputJsonObject {
  return {
    version: spec.version,
    workspaceExternalId: spec.workspaceExternalId,
    templateId: spec.templateId,
    templateRevision: spec.templateRevision,
    ...('compositionHash' in spec
      ? { compositionHash: spec.compositionHash }
      : { manifestCommitSha: spec.manifestCommitSha }),
    workspaceRuntime: spec.workspaceRuntime,
    envPlaintext: { ...spec.envPlaintext },
    ports: spec.ports === null ? null : [...spec.ports],
    mounts: spec.mounts.map((mount) => ({
      workspaceRepositoryExternalId: mount.workspaceRepositoryExternalId,
      templateProjectId: mount.templateProjectId,
      checkout:
        mount.checkout.kind === 'new-branch'
          ? {
              kind: mount.checkout.kind,
              newBranch: mount.checkout.newBranch,
              baseRef: mount.checkout.baseRef,
              baseSha: mount.checkout.baseSha,
            }
          : {
              kind: mount.checkout.kind,
              branchName: mount.checkout.branchName,
              baseRef: mount.checkout.baseRef,
              baseSha: mount.checkout.baseSha,
            },
    })),
  };
}

function createRequestJson(
  request: CloudWorktreeStoredCreateRequest,
): Prisma.InputJsonObject {
  const { checkout } = request;
  return {
    externalId: request.externalId,
    ...(request.label === undefined ? {} : { label: request.label }),
    checkout: {
      kind: checkout.kind,
      ...(checkout.branchName === undefined
        ? {}
        : { branchName: checkout.branchName }),
      ...(checkout.kind === 'new-branch' && checkout.baseBranch !== undefined
        ? { baseBranch: checkout.baseBranch }
        : {}),
    },
    chatDefaults: request.chatDefaults,
  };
}

function progressJson(
  progress: CloudWorktreeArchiveProgressV1,
): Prisma.InputJsonObject {
  const {
    pendingIntent,
    operationIds,
    block,
    safety,
    origin,
    sample,
    checkpoints,
    teardown,
  } = progress;
  return {
    version: progress.version,
    attempt: progress.attempt,
    ...(pendingIntent === undefined
      ? {}
      : {
          pendingIntent: {
            kind: pendingIntent.kind,
            idempotencyKey: pendingIntent.idempotencyKey,
          },
        }),
    ...(operationIds === undefined
      ? {}
      : { operationIds: { ...operationIds } }),
    ...(progress.teardownCommandId === undefined
      ? {}
      : { teardownCommandId: progress.teardownCommandId }),
    ...(progress.gitSessionId === undefined
      ? {}
      : { gitSessionId: progress.gitSessionId }),
    ...(progress.wakeConsent === undefined
      ? {}
      : { wakeConsent: progress.wakeConsent }),
    ...(block === undefined
      ? {}
      : {
          block: {
            code: block.code,
            repositoryId: block.repositoryId,
            message: block.message,
            retryable: block.retryable,
            details: block.details === null ? null : { ...block.details },
            choices: [...block.choices],
          },
        }),
    ...(safety === undefined
      ? {}
      : {
          safety: {
            fenceId: safety.fenceId,
            providerSessionId: safety.providerSessionId,
            sandboxId: safety.sandboxId,
            ...(safety.lfs === undefined ? {} : { lfs: safety.lfs }),
          },
        }),
    ...(origin === undefined
      ? {}
      : {
          origin: {
            lifecycleRevision: origin.lifecycleRevision,
            sandboxRevision: origin.sandboxRevision,
            sandboxId: origin.sandboxId,
          },
        }),
    ...(progress.quiescedAt === undefined
      ? {}
      : { quiescedAt: progress.quiescedAt }),
    ...(sample === undefined
      ? {}
      : {
          sample: {
            generation: sample.generation,
            repositories: Object.fromEntries(
              Object.entries(sample.repositories).map(([id, observed]) => [
                id,
                { headSha: observed.headSha, branch: observed.branch },
              ]),
            ),
          },
        }),
    ...(checkpoints === undefined
      ? {}
      : {
          checkpoints: Object.fromEntries(
            Object.entries(checkpoints).map(([id, checkpoint]) => [
              id,
              {
                sub: checkpoint.sub,
                ...(checkpoint.outcome === undefined
                  ? {}
                  : { outcome: checkpoint.outcome }),
                ...(checkpoint.unknownRetried === undefined
                  ? {}
                  : { unknownRetried: checkpoint.unknownRetried }),
              },
            ]),
          ),
        }),
    ...(progress.resamples === undefined
      ? {}
      : { resamples: progress.resamples }),
    ...(progress.discarded === undefined
      ? {}
      : { discarded: progress.discarded }),
    ...(teardown === undefined
      ? {}
      : {
          teardown: {
            outcome: teardown.outcome,
            ...(teardown.reason === undefined
              ? {}
              : { reason: teardown.reason }),
            exitCode: teardown.exitCode,
          },
        }),
    ...(progress.cancelRequested === undefined
      ? {}
      : { cancelRequested: progress.cancelRequested }),
    ...(progress.nextAttemptAt === undefined
      ? {}
      : { nextAttemptAt: progress.nextAttemptAt }),
  };
}

function archiveOutcomeJson(
  outcome: CloudWorktreeArchiveOutcomeV1,
): Prisma.InputJsonObject {
  return {
    version: outcome.version,
    attempt: outcome.attempt,
    outcome: outcome.outcome,
    code: outcome.code,
    recordedAt: outcome.recordedAt,
    ...(outcome.teardown === undefined
      ? {}
      : {
          teardown: {
            outcome: outcome.teardown.outcome,
            reason: outcome.teardown.reason,
            exitCode: outcome.teardown.exitCode,
          },
        }),
  };
}

function receiptJson(
  receipt: CloudWorktreeCheckpointReceiptV1,
): Prisma.InputJsonObject {
  return {
    version: receipt.version,
    outcome: receipt.outcome,
    operationId: receipt.operationId,
    checkpointSha: receipt.checkpointSha,
    ref: receipt.ref,
    headSha: receipt.headSha,
    branch: receipt.branch,
    sourceSandboxId: receipt.sourceSandboxId,
    generation: receipt.generation,
    recordedAt: receipt.recordedAt,
  };
}

/** The stored JSON of execution claims (shared with the purge store). */
export function claimsJson(
  stored: StoredWorktreeExecutionClaims,
): Prisma.InputJsonObject {
  return {
    version: stored.version,
    claims: stored.claims.map((claim) => ({
      id: claim.id,
      kind: claim.kind,
      sandboxId: claim.sandboxId,
      lifecycleRevision: claim.lifecycleRevision,
      idempotencyKey: claim.idempotencyKey,
      dispatchedAt: claim.dispatchedAt,
      admittedAt: claim.admittedAt,
    })),
  };
}

// ---------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------

/**
 * The first chat's defaults, captured with the create intent before any
 * Core call. The route owns their shape (A8); the store keeps them verbatim.
 */
export type CloudWorktreeChatDefaults = Prisma.InputJsonObject;

export type CloudWorktreeStoredCreateRequest = CloudWorktreeCreateRequest & {
  readonly chatDefaults: CloudWorktreeChatDefaults;
};

export interface CloudWorktreeClaimInput {
  readonly workspaceId: number;
  readonly externalId: string;
  /** SHA-256 hex of the normalized create request. */
  readonly requestHash: string;
  readonly createRequest: CloudWorktreeStoredCreateRequest;
  readonly rootChatExternalId: string;
  /** New Task's first message, written `held` (REG-3094). */
  readonly firstMessage?: Prisma.InputJsonObject;
  readonly label: string | null;
  readonly spec: CloudWorktreeProvisioningSpecV1;
  readonly specHash: string;
  readonly repositories: readonly {
    readonly workspaceRepositoryId: number;
    readonly coreMountId: string;
    readonly checkout: CloudWorktreeProvisioningSpecV1['mounts'][number]['checkout'];
  }[];
}

export type CloudWorktreeClaimResult =
  | { readonly kind: 'created' | 'replayed'; readonly worktree: WorktreeRow }
  | { readonly kind: 'conflict' };

const SHA256_HEX = /^[0-9a-f]{64}$/;
const LABEL_MAX_LENGTH = 256;

function sameCheckout(
  left: CloudWorktreeProvisioningSpecV1['mounts'][number]['checkout'],
  right: CloudWorktreeProvisioningSpecV1['mounts'][number]['checkout'],
): boolean {
  return left.kind === 'new-branch'
    ? right.kind === 'new-branch' &&
        left.newBranch === right.newBranch &&
        left.baseRef === right.baseRef &&
        left.baseSha === right.baseSha
    : right.kind === 'existing-branch' &&
        left.branchName === right.branchName &&
        left.baseRef === right.baseRef &&
        left.baseSha === right.baseSha;
}

/** Programming errors in the claim input: the service owns every value. */
function assertClaimInput(input: CloudWorktreeClaimInput): void {
  if (
    !isCanonicalUuid(input.externalId) ||
    !isCanonicalUuid(input.rootChatExternalId) ||
    input.createRequest.externalId !== input.externalId
  ) {
    throw new Error('Cloud worktree claim ids must be canonical UUIDs.');
  }
  if (!SHA256_HEX.test(input.requestHash)) {
    throw new Error('Cloud worktree request hash must be SHA-256 hex.');
  }
  if (
    input.label !== null &&
    (input.label.length === 0 || input.label.length > LABEL_MAX_LENGTH)
  ) {
    throw new Error('Cloud worktree label is out of range.');
  }
  const stored = parseCloudWorktreeSpec(specJson(input.spec));
  if (
    stored === null ||
    !SHA256_HEX.test(input.specHash) ||
    hashCloudWorktreeSpec(stored) !== input.specHash
  ) {
    throw new Error('Cloud worktree spec hash does not match its spec.');
  }
  // One repository per mount, each matching its mount.
  if (input.repositories.length !== stored.mounts.length) {
    throw new Error('Cloud worktree repositories must match the spec.');
  }
  input.repositories.forEach((repository, index) => {
    const mount = stored.mounts[index];
    if (
      repository.coreMountId !== mount.templateProjectId ||
      !sameCheckout(repository.checkout, mount.checkout)
    ) {
      throw new Error('Cloud worktree repositories must match the spec.');
    }
  });
}

function replayOrConflict(
  row: WorktreeRow,
  workspaceId: number,
  requestHash: string,
): CloudWorktreeClaimResult {
  return row.cloudWorkspaceId === workspaceId &&
    row.createRequestHash === requestHash
    ? { kind: 'replayed', worktree: row }
    : { kind: 'conflict' };
}

async function claimLocked(
  tx: Prisma.TransactionClient,
  input: CloudWorktreeClaimInput,
): Promise<CloudWorktreeClaimResult> {
  await lockCloudWorkspace(tx, input.workspaceId);
  const existing = await tx.cloudWorktree.findUnique({
    where: { externalId: input.externalId },
    include: WORKTREE_ROW_INCLUDE,
  });
  // A replay never re-reads the project or rebuilds anything: the row's
  // spec is the one the first claim froze.
  if (existing !== null) {
    return replayOrConflict(existing, input.workspaceId, input.requestHash);
  }

  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: input.workspaceId },
    select: {
      externalId: true,
      executionKind: true,
      repositoryProvisioningState: true,
      coreSandboxTemplateId: true,
      sandboxTemplateRevision: true,
      manifestCommitSha: true,
      compositionHash: true,
      archivedAt: true,
      purgedAt: true,
    },
  });
  if (
    workspace === null ||
    workspace.purgedAt !== null ||
    workspace.executionKind !== 'REPOSITORY'
  ) {
    throw new CloudNotFoundError('project not found');
  }
  if (workspace.archivedAt !== null) {
    throw new CloudLifecycleConflictError('Restore the project first.');
  }
  if (
    workspace.repositoryProvisioningState !== 'READY' ||
    workspace.sandboxTemplateRevision !== 1 ||
    workspace.coreSandboxTemplateId === null
  ) {
    throw new CloudWorktreeError('cloud-worktree-template-not-ready');
  }
  const { spec } = input;
  if (
    spec.workspaceExternalId !== workspace.externalId ||
    spec.templateId !== workspace.coreSandboxTemplateId ||
    spec.templateRevision !== workspace.sandboxTemplateRevision ||
    ('compositionHash' in spec
      ? spec.compositionHash !== workspace.compositionHash
      : spec.manifestCommitSha !== workspace.manifestCommitSha)
  ) {
    throw new Error('Cloud worktree spec does not match its project.');
  }

  // Same-project membership and the stored mount id, never the caller's.
  const owned = await tx.cloudWorkspaceRepository.findMany({
    where: {
      id: {
        in: input.repositories.map(
          (repository) => repository.workspaceRepositoryId,
        ),
      },
      cloudWorkspaceId: input.workspaceId,
    },
    select: {
      id: true,
      externalId: true,
      coreMountId: true,
      subdirectoryName: true,
      ordinal: true,
    },
  });
  input.repositories.forEach((repository, index) => {
    const row = owned.find(
      (candidate) => candidate.id === repository.workspaceRepositoryId,
    );
    const mount = spec.mounts[index];
    if (
      row === undefined ||
      row.coreMountId === null ||
      row.coreMountId !== repository.coreMountId ||
      row.externalId !== mount.workspaceRepositoryExternalId
    ) {
      throw new CloudNotFoundError('repository not found');
    }
  });

  const rootCheckout = input.repositories[0];
  if (rootCheckout?.checkout.kind === 'existing-branch') {
    const repository = owned.find(
      (candidate) => candidate.id === rootCheckout.workspaceRepositoryId,
    );
    if (repository === undefined) {
      throw new CloudNotFoundError('repository not found');
    }
    const branchHolders = await listCloudWorktreeBranchHoldersLocked(tx, {
      workspaceId: input.workspaceId,
      repositoryExternalId: repository.externalId,
      branchName: rootCheckout.checkout.branchName,
    });
    const existingWorktreeId =
      branchHolders.get(rootCheckout.checkout.branchName) ?? null;
    if (existingWorktreeId !== null) {
      throw new CloudWorktreeError('cloud-worktree-branch-checked-out', {
        details: { existingWorktreeId },
      });
    }
  }

  const chat = await tx.cloudChat.findUnique({
    where: { externalId: input.rootChatExternalId },
    select: { id: true },
  });
  const root = await tx.cloudWorktree.findUnique({
    where: { rootChatExternalId: input.rootChatExternalId },
    select: { id: true },
  });
  if (chat !== null || root !== null) return { kind: 'conflict' };

  const created = await tx.cloudWorktree.create({
    data: {
      externalId: input.externalId,
      cloudWorkspaceId: input.workspaceId,
      label: input.label,
      createRequest: createRequestJson(input.createRequest),
      createRequestHash: input.requestHash,
      rootChatExternalId: input.rootChatExternalId,
      ...(input.firstMessage === undefined
        ? {}
        : { firstMessage: input.firstMessage }),
      provisioningSpec: specJson(spec),
      provisioningSpecHash: input.specHash,
      provisioningSpecVersion: spec.version,
      coreSandboxTemplateId: spec.templateId,
      sandboxTemplateRevision: spec.templateRevision,
    },
    select: { id: true },
  });
  for (const repository of input.repositories) {
    const layout = owned.find(
      (candidate) => candidate.id === repository.workspaceRepositoryId,
    );
    await tx.cloudWorktreeRepository.create({
      data: {
        cloudWorktreeId: created.id,
        cloudWorkspaceRepositoryId: repository.workspaceRepositoryId,
        // The worktree's own layout, which a later combine retains.
        mountPath: layout?.subdirectoryName ?? null,
        ordinal: layout?.ordinal ?? null,
        coreMountId: repository.coreMountId,
        checkoutKind:
          repository.checkout.kind === 'new-branch'
            ? 'NEW_BRANCH'
            : 'EXISTING_BRANCH',
        branchName:
          repository.checkout.kind === 'new-branch'
            ? repository.checkout.newBranch
            : repository.checkout.branchName,
        baseBranch: repository.checkout.baseRef,
        baseSha: repository.checkout.baseSha,
      },
    });
  }
  const worktree = await tx.cloudWorktree.findUnique({
    where: { id: created.id },
    include: WORKTREE_ROW_INCLUDE,
  });
  if (worktree === null) throw new Error('claimed worktree vanished');
  return { kind: 'created', worktree };
}

/**
 * Claims a worktree id for a project under the project lock. An equal
 * request hash under the same id and project replays the stored row (its
 * frozen spec, never `input.spec`); any other reuse of the id, or a root
 * chat id already in use, is a conflict. A project that is gone, archived
 * or not a READY revision-1 repository template creates no row.
 */
export async function claimCloudWorktree(
  input: CloudWorktreeClaimInput,
): Promise<CloudWorktreeClaimResult> {
  assertClaimInput(input);
  try {
    return await prisma.$transaction((tx) => claimLocked(tx, input));
  } catch (error) {
    // A concurrent claim in another project committed the same id or root
    // chat first. Its row is visible now: the retry replays or conflicts.
    if (!isUniqueConstraintError(error)) throw error;
    return prisma.$transaction((tx) => claimLocked(tx, input));
  }
}

/**
 * The replay check a create runs before resolving its base and building a
 * spec: null when the id is unclaimed.
 */
export async function findCloudWorktreeClaim(
  workspaceId: number,
  externalId: string,
  requestHash: string,
): Promise<CloudWorktreeClaimResult | null> {
  if (!isUuid(externalId)) return null;
  const row = await prisma.cloudWorktree.findUnique({
    where: { externalId: externalId.toLowerCase() },
    include: WORKTREE_ROW_INCLUDE,
  });
  return row === null ? null : replayOrConflict(row, workspaceId, requestHash);
}

// ---------------------------------------------------------------------------
// Owned reads
// ---------------------------------------------------------------------------

/**
 * The caller's worktree, or null when it does not exist, belongs to another
 * user, or it or its project is purged. Archived worktrees are returned:
 * the caller decides what an archived worktree permits.
 */
export async function readOwnedWorktreeRow(
  userId: number,
  worktreeExternalId: string,
  db: Pick<Prisma.TransactionClient, 'cloudWorktree'> = prisma,
): Promise<OwnedWorktreeRow | null> {
  if (!isUuid(worktreeExternalId)) return null;
  const row = await db.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId.toLowerCase() },
    include: OWNED_WORKTREE_INCLUDE,
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== userId
  ) {
    return null;
  }
  return row;
}

/** A worktree repository with the project directory its mount sits at. */
export interface WorktreeRepositoryMountRow {
  readonly id: number;
  readonly coreRepoId: string | null;
  readonly subdirectoryName: string;
}

/**
 * A worktree's repositories in the project's order (the root first), each
 * with its `subdirectoryName`: what maps a sandbox mount to its row.
 */
export async function readWorktreeRepositoryMounts(
  worktreeId: number,
): Promise<readonly WorktreeRepositoryMountRow[]> {
  const rows = await prisma.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: worktreeId },
    orderBy: WORKTREE_REPOSITORY_ORDER,
    select: {
      id: true,
      coreRepoId: true,
      mountPath: true,
      cloudWorkspaceRepository: { select: { subdirectoryName: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    coreRepoId: row.coreRepoId,
    // The worktree's retained layout; a legacy row reads its project row.
    subdirectoryName:
      row.mountPath ?? row.cloudWorkspaceRepository.subdirectoryName,
  }));
}

/** A project's worktrees for its owner, oldest first; never purged ones. */
export async function listOwnedWorktrees(
  userId: number,
  workspaceId: number,
  filter: { readonly includeArchived: boolean },
): Promise<readonly WorktreeRow[]> {
  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: { purgedAt: true, account: { select: { userId: true } } },
  });
  if (
    workspace === null ||
    workspace.purgedAt !== null ||
    workspace.account.userId !== userId
  ) {
    return [];
  }
  return prisma.cloudWorktree.findMany({
    where: {
      cloudWorkspaceId: workspaceId,
      purgedAt: null,
      ...(filter.includeArchived ? {} : { archivedAt: null }),
    },
    include: WORKTREE_ROW_INCLUDE,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

/** A metadata edit: no git operation, no lifecycle or job column. */
export interface WorktreeMetadataPatch {
  readonly label?: string | null;
  readonly hidden?: boolean;
  /** The comparison base only; the frozen base SHA and spec never change. */
  readonly baseBranch?: string;
  /** The repository `baseBranch` is for (its manifest or external id). */
  readonly repoId?: string;
  /** Checked under the locks: the aggregate `revision` the caller saw. */
  readonly expectedAggregateRevision?: number;
}

/**
 * Applies a validated metadata patch for the worktree's owner, under the
 * project lock and then the worktree lock, re-reading ownership there, and
 * bumps the DTO revision. The tracked base is written on the repository
 * `repoId` names, which a multi-repository worktree requires (REG-3023:
 * `cloud-worktree-request-invalid` without one); a single-repository
 * worktree's one repository otherwise. False when the worktree does not
 * exist, is not the owner's or is purged, or `repoId` names none of its
 * repositories (the caller answers not found).
 */
export async function updateWorktreeMetadata(
  userId: number,
  worktreeExternalId: string,
  patch: WorktreeMetadataPatch,
): Promise<boolean> {
  if (!isUuid(worktreeExternalId)) return false;
  const target = await prisma.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId.toLowerCase() },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (target === null) return false;
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, target.id, target.cloudWorkspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: target.id },
      include: {
        cloudWorkspace: {
          select: { purgedAt: true, account: { select: { userId: true } } },
        },
      },
    });
    if (
      row === null ||
      row.purgedAt !== null ||
      row.cloudWorkspace.purgedAt !== null ||
      row.cloudWorkspace.account.userId !== userId
    ) {
      return false;
    }
    if (
      patch.expectedAggregateRevision !== undefined &&
      row.revision !== patch.expectedAggregateRevision
    ) {
      throw cloudWorktreeChanged();
    }
    if (patch.baseBranch !== undefined) {
      // The combine rebinds these rows; a label or visibility edit may pass.
      await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
      const repositories = await tx.cloudWorktreeRepository.findMany({
        where: { cloudWorktreeId: row.id },
        select: {
          id: true,
          externalId: true,
          mountPath: true,
          cloudWorkspaceRepository: { select: { subdirectoryName: true } },
        },
      });
      const { repoId } = patch;
      const named =
        repoId === undefined
          ? null
          : repositories.find(
              (repository) =>
                repository.externalId === repoId ||
                cloudRepositoryManifestId(
                  repository.mountPath ??
                    repository.cloudWorkspaceRepository.subdirectoryName,
                  repositories.length,
                ) === repoId,
            );
      if (named === undefined) return false;
      if (named === null && repositories.length > 1) {
        throw new CloudWorktreeError('cloud-worktree-request-invalid');
      }
      await tx.cloudWorktreeRepository.updateMany({
        where: {
          cloudWorktreeId: row.id,
          ...(named === null ? {} : { id: named.id }),
        },
        data: { baseBranch: patch.baseBranch },
      });
    }
    // A label the user changes is their name for the worktree: automatic
    // branch naming stops guessing (REG-3022 C8). The same text again changes
    // nothing. The git branch itself is never renamed here.
    if (patch.label !== undefined && patch.label !== row.label) {
      await cancelPendingBranchRenamesLocked(tx, row.id);
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: row.id, purgedAt: null },
      data: {
        ...(patch.label === undefined ? {} : { label: patch.label }),
        ...(patch.hidden === undefined ? {} : { hidden: patch.hidden }),
        revision: { increment: 1 },
      },
    });
    return updated.count === 1;
  });
}

export interface ManagedWorktreeFields {
  readonly label: string | null;
  readonly hidden: boolean;
  readonly baseBranch: string | null;
  readonly revision: number;
  readonly rootChatExternalId: string | null;
  readonly workspaceExternalId: string;
}

/** Read the owner-visible metadata used by managed compare-and-set callers. */
export async function readManagedWorktreeFields(
  tx: Prisma.TransactionClient,
  input: { readonly userId: number; readonly worktreeExternalId: string },
): Promise<ManagedWorktreeFields | null> {
  if (!isUuid(input.worktreeExternalId)) return null;
  const target = await tx.cloudWorktree.findUnique({
    where: { externalId: input.worktreeExternalId.toLowerCase() },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (target === null) return null;
  await lockCloudWorkspace(tx, target.cloudWorkspaceId);
  await lockCloudWorktree(tx, target.id, target.cloudWorkspaceId);
  return projectManagedWorktreeFieldsLocked(tx, input.userId, target.id);
}

async function projectManagedWorktreeFieldsLocked(
  tx: Prisma.TransactionClient,
  userId: number,
  worktreeId: number,
): Promise<ManagedWorktreeFields | null> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      id: true,
      label: true,
      hidden: true,
      revision: true,
      rootChatExternalId: true,
      purgedAt: true,
      cloudWorkspace: {
        select: {
          externalId: true,
          purgedAt: true,
          account: { select: { userId: true } },
        },
      },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== userId
  ) {
    return null;
  }
  const rootRepository = await tx.cloudWorktreeRepository.findFirst({
    where: { cloudWorktreeId: row.id },
    orderBy: WORKTREE_REPOSITORY_ORDER,
    select: { baseBranch: true },
  });
  return {
    label: row.label,
    hidden: row.hidden,
    baseBranch: rootRepository?.baseBranch ?? null,
    revision: row.revision,
    rootChatExternalId: row.rootChatExternalId,
    workspaceExternalId: row.cloudWorkspace.externalId,
  };
}

/**
 * Compare and set one metadata field using the caller's transaction. Locks
 * follow updateWorktreeMetadata's workspace → worktree order; base branches
 * always target the worktree's root repository.
 */
export async function setManagedWorktreeMetadata(
  tx: Prisma.TransactionClient,
  input:
    | {
        readonly userId: number;
        readonly worktreeExternalId: string;
        readonly field: 'label';
        readonly value: string | null;
        readonly expected: string | null;
      }
    | {
        readonly userId: number;
        readonly worktreeExternalId: string;
        readonly field: 'hidden';
        readonly value: boolean;
        readonly expected: boolean;
      }
    | {
        readonly userId: number;
        readonly worktreeExternalId: string;
        readonly field: 'baseBranch';
        readonly value: string;
        readonly expected: string | null;
      },
): Promise<ManagedCasResult<ManagedWorktreeFields>> {
  if (!isUuid(input.worktreeExternalId)) return { status: 'not_found' };
  let normalizedInput: typeof input = input;
  if (input.field === 'label' && input.value !== null) {
    const label = normalizeCloudWorktreeLabel(input.value);
    if (label === null) {
      throw new CloudWorktreeError('cloud-worktree-request-invalid');
    }
    normalizedInput = { ...input, value: label };
  } else if (input.field === 'hidden' && typeof input.value !== 'boolean') {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  } else if (input.field === 'baseBranch' && !isGitBranchName(input.value)) {
    throw new CloudWorktreeError('cloud-worktree-branch-invalid');
  }

  const target = await tx.cloudWorktree.findUnique({
    where: { externalId: normalizedInput.worktreeExternalId.toLowerCase() },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (target === null) return { status: 'not_found' };
  await lockCloudWorkspace(tx, target.cloudWorkspaceId);
  await lockCloudWorktree(tx, target.id, target.cloudWorkspaceId);
  const row = await tx.cloudWorktree.findUnique({
    where: { id: target.id },
    include: {
      cloudWorkspace: {
        select: { purgedAt: true, account: { select: { userId: true } } },
      },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== normalizedInput.userId
  ) {
    return { status: 'not_found' };
  }
  const current = await projectManagedWorktreeFieldsLocked(
    tx,
    normalizedInput.userId,
    row.id,
  );
  if (current === null) return { status: 'not_found' };
  const currentValue =
    normalizedInput.field === 'label'
      ? current.label
      : normalizedInput.field === 'hidden'
        ? current.hidden
        : current.baseBranch;

  // Idempotent retries win before the stale-snapshot check and do not write.
  if (currentValue === normalizedInput.value) {
    return { status: 'applied', changed: false, value: current };
  }
  if (currentValue !== normalizedInput.expected) {
    return { status: 'conflict', current };
  }

  if (normalizedInput.field === 'baseBranch') {
    await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
    const rootRepository = await tx.cloudWorktreeRepository.findFirst({
      where: { cloudWorktreeId: row.id },
      orderBy: WORKTREE_REPOSITORY_ORDER,
      select: { id: true },
    });
    if (rootRepository === null) return { status: 'not_found' };
    await tx.cloudWorktreeRepository.update({
      where: { id: rootRepository.id },
      data: { baseBranch: normalizedInput.value },
    });
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: row.id, purgedAt: null },
      data: { revision: { increment: 1 } },
    });
    if (updated.count !== 1) return { status: 'not_found' };
    return {
      status: 'applied',
      changed: true,
      value: {
        ...current,
        baseBranch: normalizedInput.value,
        revision: current.revision + 1,
      },
    };
  }

  if (normalizedInput.field === 'label') {
    await cancelPendingBranchRenamesLocked(tx, row.id);
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: row.id, purgedAt: null },
      data: {
        label: normalizedInput.value,
        revision: { increment: 1 },
      },
    });
    if (updated.count !== 1) return { status: 'not_found' };
    return {
      status: 'applied',
      changed: true,
      value: {
        ...current,
        label: normalizedInput.value,
        revision: current.revision + 1,
      },
    };
  }
  const updated = await tx.cloudWorktree.updateMany({
    where: { id: row.id, purgedAt: null },
    data: {
      hidden: normalizedInput.value,
      revision: { increment: 1 },
    },
  });
  if (updated.count !== 1) return { status: 'not_found' };
  return {
    status: 'applied',
    changed: true,
    value: {
      ...current,
      hidden: normalizedInput.value,
      revision: current.revision + 1,
    },
  };
}

// ---------------------------------------------------------------------------
// Root slot
// ---------------------------------------------------------------------------

/**
 * Caller holds the project lock (and, from the lifecycle service, the
 * worktree lock). A worktree holds one task (REG-3022): a root chat may take
 * it only while no other live (unarchived) root does. Until the worktree's
 * create has made its first chat, the slot is reserved for the root that
 * create names (`rootChatExternalId`, R23): any other root is refused even
 * while the slot is free (a tab opened between READY publication and the
 * first chat), so the create's own first chat always finds its slot. Once
 * that chat exists (live, archived or purged) the reservation is spent, and a
 * worktree whose chats were all closed can take a new root (D2), or have a
 * closed one restored (R23b). A root still provisioning (PENDING) or one
 * whose provisioning failed holds the slot too, until its own retry settles
 * it or the reconciler retires it. Of two simultaneous claims (or restores)
 * the project lock lets one win.
 */
export async function assertWorktreeRootSlotLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  chatExternalId: string,
): Promise<void> {
  const worktree = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { rootChatExternalId: true },
  });
  if (worktree === null) throw new CloudNotFoundError('worktree not found');
  if (worktree.rootChatExternalId !== chatExternalId) {
    // Spent only by the reserved chat itself, bound to this worktree.
    const reserved = await tx.cloudChat.findUnique({
      where: { externalId: worktree.rootChatExternalId },
      select: { cloudWorktreeId: true },
    });
    if (reserved?.cloudWorktreeId !== worktreeId) {
      throw new CloudWorktreeError('cloud-worktree-task-exists');
    }
  }
  const root = await tx.cloudChat.findFirst({
    where: {
      cloudWorktreeId: worktreeId,
      taskChatExternalId: null,
      archivedAt: null,
      purgedAt: null,
    },
    select: { id: true },
  });
  if (root !== null) throw new CloudWorktreeError('cloud-worktree-task-exists');
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
//
// The lifecycle service (C1) decides every change of a worktree's retained
// lifecycle and writes it only through these primitives, under the project
// lock and then the worktree lock. Each is a compare-and-set on the lifecycle
// revision the caller read there and bumps it with the DTO revision: a job
// guard, an execution claim or an expiry selection taken before the change
// can no longer write, admit or tombstone.

/** One lifecycle write: the archive and retention columns, nothing else. */
export interface WorktreeLifecycleWrite {
  /** The lifecycle revision the caller read under the worktree lock. */
  readonly expectedLifecycleRevision: number;
  readonly archivedAt: Date | null;
  /** The retention deadline; only on an archived row. */
  readonly expiresAt: Date | null;
  /**
   * The explicit cancel of an unfinished setup (D5): retains a worktree the
   * archive job never archived, with no checkpoint, and clears the job lease
   * so the provisioning job it fenced holds nothing.
   */
  readonly cancelSetup?: boolean;
}

/**
 * Caller holds the project lock and then the worktree lock. Writes the
 * worktree's `archivedAt` / `expiresAt` for the lifecycle revision the caller
 * read, bumping the lifecycle and DTO revisions. Only the archive job's
 * outcome (ARCHIVED) or an explicit cancel of an unfinished setup takes an
 * active worktree into retention; a cancel only does that. False (nothing
 * written) for a purged row, a running archive or recovery job, a stale
 * revision or a write the row's state does not allow. Throws for an expiry
 * without an archive.
 *
 * Restoring a setup cancelled while CREATING lands it FAILED
 * (`cloud-worktree-provisioning-failed`): only the explicit retry resumes it,
 * and that retry moves to a new sandbox revision whenever the old one may
 * hold a sandbox (a recorded one, or a pending mint), so a sandbox the cancel
 * stopped and retired is never replayed by name and adopted back.
 */
export async function writeWorktreeLifecycleLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  write: WorktreeLifecycleWrite,
): Promise<boolean> {
  if (write.expiresAt !== null && write.archivedAt === null) {
    throw new Error('A worktree expires only while it is archived.');
  }
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      state: true,
      archivedAt: true,
      purgedAt: true,
      lifecycleRevision: true,
      recoveryProgress: true,
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.lifecycleRevision !== write.expectedLifecycleRevision ||
    row.state === 'ARCHIVING'
  ) {
    return false;
  }
  const retaining = row.archivedAt === null && write.archivedAt !== null;
  const cancelSetup = write.cancelSetup === true;
  if (
    (retaining && row.recoveryProgress !== null) ||
    (retaining && row.state !== 'ARCHIVED' && !cancelSetup) ||
    (cancelSetup && (!retaining || row.state === 'ARCHIVED'))
  ) {
    return false;
  }
  const restoringCancelledCreate =
    row.archivedAt !== null &&
    write.archivedAt === null &&
    row.state === 'CREATING';
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      id: worktreeId,
      state: row.state,
      purgedAt: null,
      lifecycleRevision: write.expectedLifecycleRevision,
    },
    data: {
      archivedAt: write.archivedAt,
      expiresAt: write.expiresAt,
      ...(cancelSetup ? { jobLeaseToken: null, jobLeaseExpiresAt: null } : {}),
      ...(restoringCancelledCreate
        ? {
            state: 'FAILED',
            stateErrorCode: 'cloud-worktree-provisioning-failed',
            stateErrorMessage: 'setup-cancelled',
          }
        : {}),
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/**
 * Caller holds the project lock and then the worktree lock. The irreversible
 * tombstone of one retained worktree: `purgedAt`, only for the lifecycle
 * revision the caller read (a restore or any other change since wins). Every
 * guard fails from here on; the Core resources it still names (sandboxes,
 * sessions, pending claims) stay on the row for the purge (C4). The caller
 * tombstones the worktree's chats in the same transaction.
 */
export async function tombstoneWorktreeLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  input: { readonly expectedLifecycleRevision: number; readonly now: Date },
): Promise<boolean> {
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      id: worktreeId,
      archivedAt: { not: null },
      purgedAt: null,
      lifecycleRevision: input.expectedLifecycleRevision,
    },
    data: {
      purgedAt: input.now,
      // A purged worktree keeps no first message text (REG-3094).
      firstMessage: Prisma.DbNull,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/**
 * Caller holds the project lock of a project being purged. Locks every one of
 * its worktrees (id order, after the project: the contract order) and
 * tombstones each one that is not already, archiving any still live. The
 * caller tombstones the project's chats in the same transaction.
 */
export async function tombstoneProjectWorktreesLocked(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  now: Date,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM cloud_worktrees WHERE cloud_workspace_id = ${workspaceId} ORDER BY id FOR UPDATE`;
  await tx.cloudWorktree.updateMany({
    where: { cloudWorkspaceId: workspaceId, archivedAt: null, purgedAt: null },
    data: { archivedAt: now },
  });
  await tx.cloudWorktree.updateMany({
    where: { cloudWorkspaceId: workspaceId, purgedAt: null },
    data: {
      purgedAt: now,
      firstMessage: Prisma.DbNull,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
}

// ---------------------------------------------------------------------------
// Job-owned state transitions
// ---------------------------------------------------------------------------
//
// A state transition is either made by the job that holds the worktree's
// lease (`transitionWorktreeStateLocked`, guarded: the guard is re-checked
// under the caller's lock and is part of the update's filter), or it
// establishes a job from a state no job owns while no unexpired lease exists
// (`establishWorktreeJobLocked`, which takes the lease in the same write).
// Neither writes a fenced column: the archive step and progress, the lease,
// the sandbox and its mints, the execution and provisioning claims, the git
// session, the revisions and the lifecycle columns each have a dedicated
// guarded primitive.
//
// One state write is neither: the lifecycle columns' own primitive
// (`writeWorktreeLifecycleLocked`) lands a setup that was cancelled while
// CREATING in FAILED when it is restored, fenced by the lifecycle revision
// the caller read and with no job running (the cancel cleared the lease), so
// only the explicit retry resumes it.

/** The only columns a state transition writes besides `state`/`revision`. */
const WORKTREE_TRANSITION_COLUMNS = [
  'stateErrorCode',
  'stateErrorMessage',
  'provisioningProgress',
  'recoveryProgress',
  'sandboxRecoveryNeededAt',
  'sandboxRecoveryErrorCode',
  'lastProviderSessionId',
  'lastActivityAt',
] as const;

/** What a state transition may write alongside the new state. */
export type WorktreeTransitionData = Pick<
  Prisma.CloudWorktreeUpdateManyMutationInput,
  (typeof WORKTREE_TRANSITION_COLUMNS)[number]
>;

/** Throws for any key outside the allowlist (a fenced column, or `state`). */
function assertTransitionData(data: WorktreeTransitionData): void {
  for (const key of Object.keys(data)) {
    if (!WORKTREE_TRANSITION_COLUMNS.some((column) => column === key)) {
      throw new Error(
        `A worktree state transition cannot write ${key}; use its guarded primitive.`,
      );
    }
  }
}

/** States a job owns: provisioning (CREATING) and the archive (ARCHIVING). */
const JOB_STATES: readonly CloudWorktreeState[] = ['CREATING', 'ARCHIVING'];

/** States only a job reaches, never an establishing transition. */
const JOB_OUTCOME_STATES: readonly CloudWorktreeState[] = [
  'FAILED',
  'ARCHIVED',
];

const GUARDED_FIELDS_SELECT = {
  id: true,
  jobLeaseToken: true,
  lifecycleRevision: true,
  sandboxRevision: true,
  coreSandboxId: true,
  archiveAttempt: true,
  purgedAt: true,
} as const satisfies Prisma.CloudWorktreeSelect;

/**
 * Caller holds the worktree lock. Whether `guard` still holds: same lease
 * token, attempt, sandbox, sandbox revision and lifecycle revision, and the
 * worktree is not purged. Compose it with the caller's own guarded writes in
 * the same transaction so a terminal acknowledgement cannot be published by
 * a worker whose lease was taken over.
 */
export async function holdsWorktreeJobGuardLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
): Promise<boolean> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
    select: GUARDED_FIELDS_SELECT,
  });
  return holdsGuard(row, guard);
}

/**
 * Caller holds the worktree lock. The lease holder's state transition: moves
 * `state` to `to` only from one of `from` and only while `guard` holds,
 * re-checked under the lock and enforced again in the update's filter;
 * applies `data` (allowlisted) and bumps the DTO revision. False otherwise.
 * ARCHIVING is entered only through `establishWorktreeJobLocked` and ARCHIVED
 * only through the archive job's terminal write
 * (`completeWorktreeArchiveLocked`), which stamps `archivedAt`. Throws for
 * either, or for a fenced column in `data`.
 */
export async function transitionWorktreeStateLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  from: readonly CloudWorktreeState[],
  to: CloudWorktreeState,
  data: WorktreeTransitionData = {},
): Promise<boolean> {
  assertTransitionData(data);
  if (to === 'ARCHIVING') {
    throw new Error(
      'A worktree enters ARCHIVING only through establishWorktreeJobLocked.',
    );
  }
  if (to === 'ARCHIVED') {
    throw new Error(
      'A worktree reaches ARCHIVED only through completeWorktreeArchiveLocked.',
    );
  }
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (!holdsGuard(row, guard) || !from.includes(row.state)) return false;
  const updated = await tx.cloudWorktree.updateMany({
    where: { ...guardWhere(guard), state: { in: [...from] } },
    data: { ...data, state: to, revision: { increment: 1 } },
  });
  return updated.count === 1;
}

/**
 * Caller holds the project lock and then the worktree lock. Establishes a
 * job: moves a worktree no job owns (not CREATING or ARCHIVING, no recovery
 * running) from one of `from` to `to`, only while no unexpired lease exists
 * at `now`, and takes the lease in the same write. Entering ARCHIVING is the
 * archive fence: a new `archiveAttempt`, step FENCED and that attempt's
 * initial progress (the revisions it was raised at, and the user's consent
 * to wake a sleeping sandbox when given), set here and nowhere else. The
 * fence is a lifecycle change (C2): it moves the lifecycle revision, so every
 * guard, admitted claim snapshot and lifecycle request taken before it is
 * stale; the returned guard carries the new revision. A provisioning or recovery
 * job is not started in an archived project, nor on a retained worktree (its
 * own `archivedAt` set: a cancelled setup is never restarted behind its
 * cancel, C1); the archive fence is. Returns
 * the lease token and the holder's guard, or null when refused. Throws for a
 * target only a job reaches (FAILED, ARCHIVED) or a fenced column in `data`,
 * and `cloud-worktree-combining` while a combine owns the worktree.
 */
export async function establishWorktreeJobLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  input: {
    readonly from: readonly CloudWorktreeState[];
    readonly to: CloudWorktreeState;
    readonly now: Date;
    readonly ttlMs: number;
    readonly data?: WorktreeTransitionData;
    /** ARCHIVING only: what the user consented to when starting it. */
    readonly archive?: { readonly wakeConsent?: boolean };
  },
): Promise<{
  readonly token: string;
  readonly guard: WorktreeJobGuard;
} | null> {
  const { from, to, now, ttlMs, data = {} } = input;
  if (input.archive !== undefined && to !== 'ARCHIVING') {
    throw new Error('Archive options only start an archive job.');
  }
  assertTransitionData(data);
  assertTtl(ttlMs);
  if (JOB_OUTCOME_STATES.includes(to)) {
    throw new Error(`Only a job moves a worktree to ${to}.`);
  }
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: {
      cloudWorkspace: { select: { archivedAt: true, purgedAt: true } },
    },
  });
  if (row !== null)
    await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    !from.includes(row.state) ||
    JOB_STATES.includes(row.state) ||
    row.recoveryProgress !== null ||
    ((row.cloudWorkspace.archivedAt !== null || row.archivedAt !== null) &&
      to !== 'ARCHIVING') ||
    (row.jobLeaseToken !== null &&
      row.jobLeaseExpiresAt !== null &&
      row.jobLeaseExpiresAt.getTime() > now.getTime())
  ) {
    return null;
  }
  const token = randomUUID();
  const archiving = to === 'ARCHIVING';
  const attempt = archiving ? row.archiveAttempt + 1 : row.archiveAttempt;
  const lifecycleRevision = archiving
    ? row.lifecycleRevision + 1
    : row.lifecycleRevision;
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      id: worktreeId,
      state: row.state,
      purgedAt: null,
      archiveAttempt: row.archiveAttempt,
      jobLeaseToken: row.jobLeaseToken,
      lifecycleRevision: row.lifecycleRevision,
    },
    data: {
      ...data,
      state: to,
      jobLeaseToken: token,
      jobLeaseExpiresAt: new Date(now.getTime() + ttlMs),
      ...(archiving
        ? {
            archiveAttempt: attempt,
            archiveStep: 'FENCED',
            archiveProgress: progressJson({
              version: 1,
              attempt,
              origin: {
                lifecycleRevision: row.lifecycleRevision,
                sandboxRevision: row.sandboxRevision,
                sandboxId: row.coreSandboxId,
              },
              ...(input.archive?.wakeConsent === true
                ? { wakeConsent: true }
                : {}),
            }),
            lifecycleRevision: { increment: 1 },
          }
        : {}),
      revision: { increment: 1 },
    },
  });
  if (updated.count !== 1) return null;
  return {
    token,
    guard: {
      worktreeId,
      leaseToken: token,
      lifecycleRevision,
      sandboxRevision: row.sandboxRevision,
      coreSandboxId: row.coreSandboxId,
      attempt,
    },
  };
}

// ---------------------------------------------------------------------------
// Provisioning publication
// ---------------------------------------------------------------------------

/**
 * Caller holds the worktree lock. Records the sandbox a provisioning claim
 * created, compare-and-set from null, for the lease holder whose guard has
 * no sandbox yet and whose admission token is still on the row. The parent
 * lifecycle is deliberately not checked: a sandbox that exists must be
 * recorded so cleanup can find it, and completion refuses to publish it.
 * A sandbox already in `retiredCoreSandboxIds` is never adopted back as the
 * current one: it is stopped or queued for purge (a cancelled setup's
 * in-flight create, C1), and the caller's cleanup already owns it. Nor is
 * one the sweep marked for deletion (C5, R69), even once it left that list.
 * The caller's guard afterwards is `{ ...guard, coreSandboxId }`.
 */
export async function recordWorktreeSandboxLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  coreSandboxId: string,
  provisioningToken: string,
  guard: WorktreeJobGuard,
): Promise<boolean> {
  if (guard.worktreeId !== worktreeId || guard.coreSandboxId !== null) {
    return false;
  }
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.coreSandboxId !== null ||
    row.retiredCoreSandboxIds.includes(coreSandboxId) ||
    retiredResourceMarked(row, { kind: 'sandbox', id: coreSandboxId }) ||
    !row.coreProvisioningClaims.includes(provisioningToken)
  ) {
    return false;
  }
  // One sandbox maps to exactly one worktree; checked first so a duplicate
  // refuses cleanly instead of aborting the caller's transaction.
  const holder = await tx.cloudWorktree.findUnique({
    where: { coreSandboxId },
    select: { id: true },
  });
  if (holder !== null) return false;
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      ...guardWhere(guard),
      coreProvisioningClaims: { has: provisioningToken },
    },
    data: { coreSandboxId, revision: { increment: 1 } },
  });
  return updated.count === 1;
}

/**
 * Caller holds the project and worktree locks. Settles the provisioning
 * claim `token` once its sandbox is recorded, only for the current lease,
 * attempt, revisions and recorded sandbox, and only while neither the
 * worktree nor its project is archived or purged: a superseded worker, or
 * one whose worktree was deleted meanwhile, cannot finalize. Settles the
 * exact token only; an older claim stays as the purge barrier for the
 * sandbox name it may have created.
 */
export async function completeWorktreeProvisioningLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  token: string,
  guard: WorktreeJobGuard,
): Promise<boolean> {
  if (guard.worktreeId !== worktreeId || guard.coreSandboxId === null) {
    return false;
  }
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.archivedAt !== null ||
    !row.coreProvisioningClaims.includes(token)
  ) {
    return false;
  }
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: row.cloudWorkspaceId },
    select: { archivedAt: true, purgedAt: true },
  });
  if (
    workspace === null ||
    workspace.archivedAt !== null ||
    workspace.purgedAt !== null
  ) {
    return false;
  }
  const updated = await tx.cloudWorktree.updateMany({
    where: { ...guardWhere(guard), archivedAt: null },
    data: {
      coreProvisioningClaims: row.coreProvisioningClaims.filter(
        (claim) => claim !== token,
      ),
    },
  });
  return updated.count === 1;
}

/** The checkout columns a provisioning or recovery job writes. */
const WORKTREE_CHECKOUT_COLUMNS = [
  'checkoutState',
  'checkoutErrorCode',
  'checkoutErrorMessage',
  'headSha',
  'branchName',
  'upstreamRef',
] as const;

/** What a job may write on one of its worktree's repositories. */
export type WorktreeCheckoutData = Pick<
  Prisma.CloudWorktreeRepositoryUpdateManyMutationInput,
  (typeof WORKTREE_CHECKOUT_COLUMNS)[number]
>;

/**
 * Caller holds the worktree lock. The lease holder's write of one
 * repository's observed checkout (state, error, HEAD, branch, upstream):
 * only for a repository of the guard's worktree and only while `guard`
 * holds, re-checked under the lock; bumps the DTO revision. False otherwise.
 * The frozen base and the comparison base are not checkout columns. Throws
 * for any other column in `data`.
 */
export async function recordWorktreeCheckoutLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  worktreeRepositoryId: number,
  data: WorktreeCheckoutData,
): Promise<boolean> {
  for (const key of Object.keys(data)) {
    if (!WORKTREE_CHECKOUT_COLUMNS.some((column) => column === key)) {
      throw new Error(`A worktree checkout write cannot write ${key}.`);
    }
  }
  if (!(await holdsWorktreeJobGuardLocked(tx, guard))) return false;
  const repository = await tx.cloudWorktreeRepository.findUnique({
    where: { id: worktreeRepositoryId },
    select: { cloudWorktreeId: true },
  });
  if (repository === null || repository.cloudWorktreeId !== guard.worktreeId) {
    return false;
  }
  await tx.cloudWorktreeRepository.updateMany({
    where: { id: worktreeRepositoryId, cloudWorktreeId: guard.worktreeId },
    data,
  });
  const bumped = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: { revision: { increment: 1 } },
  });
  return bumped.count === 1;
}

/**
 * Caller holds the worktree lock. The lease holder's record of the mount the
 * guard's sandbox serves one repository under: the sandbox's own
 * `projectMounts[].externalId`, which Core's session git routes resolve a
 * `repoId` against (never the template project id, `coreMountId`). Only for
 * a repository of the guard's worktree, only while `guard` holds with a
 * recorded sandbox, re-checked under the lock; bumps the DTO revision. False
 * otherwise. Provisioning records it when it reads the sandbox; recovery
 * records the rebuilt sandbox's mount at cutover.
 */
export async function recordWorktreeRepositoryMountLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  worktreeRepositoryId: number,
  coreRepoId: string,
): Promise<boolean> {
  if (guard.coreSandboxId === null) return false;
  if (!(await holdsWorktreeJobGuardLocked(tx, guard))) return false;
  const updated = await tx.cloudWorktreeRepository.updateMany({
    where: { id: worktreeRepositoryId, cloudWorktreeId: guard.worktreeId },
    data: { coreRepoId },
  });
  if (updated.count !== 1) return false;
  const bumped = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: { revision: { increment: 1 } },
  });
  return bumped.count === 1;
}

/**
 * Takes cleanup ownership of a Core sandbox discovered under the worktree's
 * deterministic name that the row cannot hold as its current sandbox (a
 * create answered after the guard was lost, or a stranger found under the
 * name): records it in `retiredCoreSandboxIds`, which purge deletes. Like
 * `retireWorktreeGitSession`, deliberately not guarded by the lease: a
 * sandbox that exists must stay reachable even when the worker that found it
 * lost its lease. Never retires the sandbox the row currently holds (true:
 * already owned). False when no row can own it any more (gone, or its Core
 * resources already purged): the caller deletes the sandbox itself.
 */
export async function retainWorktreeSandboxForCleanup(
  worktreeId: number,
  sandboxId: string,
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return false;
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: {
        coreSandboxId: true,
        retiredCoreSandboxIds: true,
        corePurgedAt: true,
      },
    });
    if (row === null || row.corePurgedAt !== null) return false;
    if (
      row.coreSandboxId === sandboxId ||
      row.retiredCoreSandboxIds.includes(sandboxId)
    ) {
      return true;
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId, corePurgedAt: null },
      data: {
        retiredCoreSandboxIds: [...row.retiredCoreSandboxIds, sandboxId],
      },
    });
    return updated.count === 1;
  });
}

/**
 * Caller holds the worktree lock. Starts a rebuild: retires the current
 * sandbox and git session, forgets its mount ids (`coreRepoId`), bumps the
 * sandbox revision (the next Core name `worktree:<id>:r<n>`), and moves the
 * current admitted mint into `sandboxMintHistory` so the account budget
 * keeps counting it. History keeps every entry inside `windowMs`; outside
 * it, only settled entries are pruned (the current claim is unsettled while
 * it has no sandbox and a provisioning token is still pending). Refused
 * (null) for a stale guard or while any execution claim is unsettled.
 * Returns the caller's new guard.
 */
export async function allocateWorktreeSandboxRevisionLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  now: Date,
  windowMs: number,
): Promise<WorktreeJobGuard | null> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (!holdsGuard(row, guard)) return null;
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  if (claims === null || claims.length > 0) return null;

  const windowStart = now.getTime() - windowMs;
  const history = row.sandboxMintHistory.filter(
    (mintedAt) => mintedAt.getTime() >= windowStart,
  );
  const current = row.sandboxMintedAt;
  // Only a sandbox claim keeps the mint unsettled: a pending git session
  // intent is a separate Core call that does not hold the capacity clock.
  const currentSettled =
    row.coreSandboxId !== null ||
    pendingWorktreeSandboxClaims(row).length === 0;
  if (
    current !== null &&
    (current.getTime() >= windowStart || !currentSettled)
  ) {
    history.push(current);
  }
  const retire = (ids: readonly string[], id: string | null): string[] =>
    id === null || ids.includes(id) ? [...ids] : [...ids, id];

  const updated = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: {
      sandboxRevision: { increment: 1 },
      coreSandboxId: null,
      sandboxMintedAt: null,
      sandboxMintHistory: history,
      retiredCoreSandboxIds: retire(
        row.retiredCoreSandboxIds,
        row.coreSandboxId,
      ),
      gitCoreSessionId: null,
      retiredCoreSessionIds: retire(
        row.retiredCoreSessionIds,
        row.gitCoreSessionId,
      ),
      lastProviderSessionId: null,
      revision: { increment: 1 },
    },
  });
  if (updated.count !== 1) return null;
  // The retired sandbox's mount ids name nothing on the next sandbox: its
  // git `repoId` is unknown until the job reads that sandbox.
  await tx.cloudWorktreeRepository.updateMany({
    where: { cloudWorktreeId: guard.worktreeId },
    data: { coreRepoId: null },
  });
  return {
    ...guard,
    sandboxRevision: guard.sandboxRevision + 1,
    coreSandboxId: null,
  };
}

// ---------------------------------------------------------------------------
// Job lease
// ---------------------------------------------------------------------------

/** Throws for a lease TTL that is not a positive integer (shared with the purge store). */
export function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('A worktree job lease needs a positive TTL.');
  }
}

/**
 * Takes the worktree's one job lease (provisioning, archive and recovery
 * share it) when it is free or expired at `now`. Returns the token and the
 * guard snapshot the holder must pass to every guarded write, or when the
 * current lease ends. A takeover leaves the persisted progress in place for
 * the new holder to reconcile.
 *
 * A retained worktree (`archivedAt` set: archived by its job, or its setup
 * cancelled) holds no job: `cloud-worktree-archived`, decided under the row
 * lock, so a request that read the row before a cancel committed cannot take
 * a fresh lease after it (C1). The archive job is unaffected: it runs while
 * `archivedAt` is still null and stamps it only at ARCHIVED, when it ends.
 * Nor does a worktree a combine owns: `cloud-worktree-combining`.
 */
export async function acquireWorktreeJobLease(
  worktreeId: number,
  now: Date,
  ttlMs: number,
  claim?:
    | 'manual-create'
    | {
        readonly userId: number;
        readonly worktreeExternalId: string;
        readonly expectedArchiveAttempt: number;
        readonly expectedRevision: number;
        readonly expectedAggregateRevision?: number;
      },
): Promise<
  | {
      readonly token: string;
      readonly guard: WorktreeJobGuard;
      readonly retryToken: string | null;
    }
  | { readonly busyUntil: Date }
> {
  assertTtl(ttlMs);
  return prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ retryToken: string | null }[]>`
      SELECT provisioning_progress #>> '{sweep,retryToken}' AS "retryToken"
      FROM cloud_worktrees WHERE id = ${worktreeId} FOR UPDATE`;
    if (claim !== undefined && claim !== 'manual-create') {
      const expected = claim;
      const owned = await readOwnedWorktreeRow(
        expected.userId,
        expected.worktreeExternalId,
        tx,
      );
      if (owned === null || owned.id !== worktreeId)
        throw new CloudNotFoundError('worktree not found');
      const progress = parseCloudWorktreeArchiveProgress(owned.archiveProgress);
      if (
        owned.state !== 'ARCHIVING' ||
        owned.archivedAt !== null ||
        owned.archiveAttempt !== expected.expectedArchiveAttempt ||
        owned.lifecycleRevision !== expected.expectedRevision ||
        (expected.expectedAggregateRevision !== undefined &&
          owned.revision !== expected.expectedAggregateRevision) ||
        progress === null ||
        progress.block !== undefined ||
        progress.cancelRequested === true
      ) {
        throw new CloudWorktreeError('cloud-worktree-changed');
      }
    }
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: {
        purgedAt: true,
        archivedAt: true,
        jobLeaseToken: true,
        jobLeaseExpiresAt: true,
        lifecycleRevision: true,
        sandboxRevision: true,
        coreSandboxId: true,
        archiveAttempt: true,
        activeCombineId: true,
      },
    });
    if (row === null || row.purgedAt !== null) {
      throw new CloudNotFoundError('worktree not found');
    }
    if (row.archivedAt !== null) {
      throw new CloudWorktreeError('cloud-worktree-archived');
    }
    await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
    if (
      row.jobLeaseToken !== null &&
      row.jobLeaseExpiresAt !== null &&
      row.jobLeaseExpiresAt.getTime() > now.getTime()
    ) {
      return { busyUntil: row.jobLeaseExpiresAt };
    }
    const token = randomUUID();
    await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        jobLeaseToken: token,
        jobLeaseExpiresAt: new Date(now.getTime() + ttlMs),
      },
    });
    return {
      token,
      retryToken:
        claim === 'manual-create'
          ? await clearCloudWorktreeJobBackoff(tx, worktreeId)
          : (locked?.retryToken ?? null),
      guard: {
        worktreeId,
        leaseToken: token,
        lifecycleRevision: row.lifecycleRevision,
        sandboxRevision: row.sandboxRevision,
        coreSandboxId: row.coreSandboxId,
        attempt: row.archiveAttempt,
      },
    };
  });
}

/** Extends the lease while `token` still holds it; false after a takeover. */
export async function renewWorktreeJobLease(
  worktreeId: number,
  token: string,
  now: Date,
  ttlMs: number,
): Promise<boolean> {
  assertTtl(ttlMs);
  const updated = await prisma.cloudWorktree.updateMany({
    where: { id: worktreeId, jobLeaseToken: token, purgedAt: null },
    data: { jobLeaseExpiresAt: new Date(now.getTime() + ttlMs) },
  });
  return updated.count === 1;
}

/** Releases the lease while `token` still holds it. */
export async function releaseWorktreeJobLease(
  worktreeId: number,
  token: string,
): Promise<boolean> {
  const updated = await prisma.cloudWorktree.updateMany({
    where: { id: worktreeId, jobLeaseToken: token },
    data: { jobLeaseToken: null, jobLeaseExpiresAt: null },
  });
  return updated.count === 1;
}

// ---------------------------------------------------------------------------
// Guarded archive writes
// ---------------------------------------------------------------------------

/**
 * Writes the archive job's step and progress for the guard's attempt while
 * the worktree is ARCHIVING. Any step past FENCED also requires every
 * execution claim to have settled: an operation admitted before the fence
 * holds the archive at FENCED. False on any guard mismatch. Throws for a
 * progress that does not parse or belongs to another attempt.
 */
export async function writeWorktreeArchiveProgress(
  guard: WorktreeJobGuard,
  step: CloudWorktreeArchiveStep,
  progress: CloudWorktreeArchiveProgressV1,
): Promise<boolean> {
  const parsed = validProgress(progress, guard);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (!holdsGuard(row, guard) || row.state !== 'ARCHIVING') return false;
    if (step !== 'FENCED') {
      const claims = parseWorktreeExecutionClaims(row.executionClaims);
      if (claims === null || claims.length > 0) return false;
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: { ...guardWhere(guard), state: 'ARCHIVING' },
      data: {
        archiveStep: step,
        archiveProgress: progressJson(parsed),
        revision: { increment: 1 },
      },
    });
    return updated.count === 1;
  });
}

/** A progress the store may persist for the guard's attempt; throws otherwise. */
function validProgress(
  progress: CloudWorktreeArchiveProgressV1,
  guard: WorktreeJobGuard,
): CloudWorktreeArchiveProgressV1 {
  const parsed = parseCloudWorktreeArchiveProgress(progressJson(progress));
  if (parsed === null) {
    throw new Error('Cloud worktree archive progress is invalid.');
  }
  if (parsed.attempt !== guard.attempt) {
    throw new Error(
      'Cloud worktree archive progress belongs to another attempt.',
    );
  }
  return parsed;
}

/**
 * Records one repository's checkpoint receipt for the guard's attempt, in
 * the same transaction that re-checks the lease, the attempt, the CHECKPOINTING
 * step, the repository's membership and that the receipt names the guard's
 * sandbox. Never an unguarded update. With the receipt (C2), the same write
 * records this attempt's `lastArchiveOutcome` (CHECKPOINTED) and, when given,
 * the job's progress, so a crash cannot separate the three. Throws for an
 * invalid receipt or progress.
 *
 * The receipt's branch is what the checkout was on when it was saved, so the
 * same write records it as the repository's branch (FS-M1) and ends any
 * automatic rename: one in flight at archive time is reconciled from the
 * receipt, and a branch someone changed by hand (no rename in flight) locks
 * automatic naming, as a verification's observation does. A detached HEAD
 * keeps the recorded branch.
 */
export async function recordCheckpointReceipt(
  worktreeRepositoryId: number,
  receipt: CloudWorktreeCheckpointReceiptV1,
  guard: WorktreeJobGuard,
  progress?: CloudWorktreeArchiveProgressV1,
): Promise<boolean> {
  const parsed = parseCloudWorktreeCheckpointReceipt(receiptJson(receipt));
  if (parsed === null) {
    throw new Error('Cloud worktree checkpoint receipt is invalid.');
  }
  const nextProgress =
    progress === undefined ? undefined : validProgress(progress, guard);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (
      !holdsGuard(row, guard) ||
      row.state !== 'ARCHIVING' ||
      row.archiveStep !== 'CHECKPOINTING' ||
      guard.coreSandboxId === null ||
      parsed.sourceSandboxId !== guard.coreSandboxId
    ) {
      return false;
    }
    const repository = await tx.cloudWorktreeRepository.findUnique({
      where: { id: worktreeRepositoryId },
      select: {
        cloudWorktreeId: true,
        branchName: true,
        branchNameLockedReason: true,
        pendingBranchRename: true,
      },
    });
    if (
      repository === null ||
      repository.cloudWorktreeId !== guard.worktreeId
    ) {
      return false;
    }
    const savedBranch =
      parsed.branch !== null && parsed.branch.length <= 255
        ? parsed.branch
        : null;
    await tx.cloudWorktreeRepository.updateMany({
      where: { id: worktreeRepositoryId, cloudWorktreeId: guard.worktreeId },
      data: {
        ...observedBranchChangeData(repository, savedBranch),
        branchName: savedBranch ?? repository.branchName,
        pendingBranchRename: Prisma.DbNull,
        lastCheckpointReceipt: receiptJson(parsed),
        lastCheckpointAt: new Date(parsed.recordedAt),
        lastArchiveOutcome: archiveOutcomeJson({
          version: 1,
          attempt: guard.attempt,
          outcome: 'CHECKPOINTED',
          code: null,
          recordedAt: parsed.recordedAt,
        }),
      },
    });
    const bumped = await tx.cloudWorktree.updateMany({
      where: { ...guardWhere(guard), state: 'ARCHIVING' },
      data: {
        ...(nextProgress === undefined
          ? {}
          : { archiveProgress: progressJson(nextProgress) }),
        revision: { increment: 1 },
      },
    });
    return bumped.count === 1;
  });
}

/**
 * Records the user's explicit discard of an attempt (C2): `lastArchiveOutcome`
 * SKIPPED_BY_USER on each named repository of the guard's worktree (with the
 * block it answered), never touching its last successful receipt, together
 * with the job's progress and step, in one transaction that re-checks the
 * guard and the ARCHIVING state. False on any mismatch.
 */
export async function recordWorktreeArchiveDiscard(
  guard: WorktreeJobGuard,
  input: {
    readonly step: CloudWorktreeArchiveStep;
    readonly progress: CloudWorktreeArchiveProgressV1;
    readonly skipped: readonly {
      readonly worktreeRepositoryId: number;
      readonly code: CloudWorktreeErrorCode;
    }[];
    readonly recordedAt: Date;
  },
): Promise<boolean> {
  const progress = validProgress(input.progress, guard);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (!holdsGuard(row, guard) || row.state !== 'ARCHIVING') return false;
    for (const skip of input.skipped) {
      const updated = await tx.cloudWorktreeRepository.updateMany({
        where: {
          id: skip.worktreeRepositoryId,
          cloudWorktreeId: guard.worktreeId,
        },
        data: {
          lastArchiveOutcome: archiveOutcomeJson({
            version: 1,
            attempt: guard.attempt,
            outcome: 'SKIPPED_BY_USER',
            code: skip.code,
            recordedAt: input.recordedAt.toISOString(),
          }),
        },
      });
      if (updated.count !== 1) {
        throw new Error('A discarded repository must belong to the worktree.');
      }
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: { ...guardWhere(guard), state: 'ARCHIVING' },
      data: {
        archiveStep: input.step,
        archiveProgress: progressJson(progress),
        revision: { increment: 1 },
      },
    });
    return updated.count === 1;
  });
}

/**
 * Nothing of the attempt is outstanding: no external call whose intent is
 * recorded, no checkpoint operation still unsettled, and no fence held. A
 * cancel and a new attempt wait for this; while cleanup is pending the archive
 * fence stays.
 */
function archiveSettled(progress: CloudWorktreeArchiveProgressV1): boolean {
  return (
    progress.pendingIntent === undefined &&
    Object.keys(progress.operationIds ?? {}).length === 0 &&
    progress.safety === undefined
  );
}

/** The archive steps a cancel may still un-fence: none after teardown. */
const CANCELLABLE_ARCHIVE_STEPS: readonly CloudWorktreeArchiveStep[] = [
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
];

/**
 * Caller holds the project lock and then the worktree lock. The archive
 * job's terminal write (C2): STOPPING → ARCHIVED for the guard (lease token,
 * attempt, lifecycle and sandbox revisions, the current sandbox), only once
 * every execution claim has settled and the attempt's progress reads.
 * Stamps `archivedAt` (retained, with no expiry), clears the archive step,
 * progress and lease, and moves the lifecycle and DTO revisions, so the
 * finished job's guard holds nothing. The attempt's teardown outcome, which
 * lived in the progress, is copied onto each repository's outcome of this
 * attempt in the same transaction, so a teardown warning outlives the job
 * (ruling R55). False on any mismatch.
 */
export async function completeWorktreeArchiveLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  now: Date,
): Promise<boolean> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.state !== 'ARCHIVING' ||
    row.archiveStep !== 'STOPPING' ||
    row.archivedAt !== null
  ) {
    return false;
  }
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  const progress = parseCloudWorktreeArchiveProgress(row.archiveProgress);
  if (
    claims === null ||
    claims.length > 0 ||
    progress === null ||
    progress.attempt !== guard.attempt
  ) {
    return false;
  }
  const { teardown } = progress;
  if (teardown !== undefined) {
    const repositories = await tx.cloudWorktreeRepository.findMany({
      where: { cloudWorktreeId: guard.worktreeId },
      select: { id: true, lastArchiveOutcome: true },
    });
    for (const repository of repositories) {
      const outcome = parseCloudWorktreeArchiveOutcome(
        repository.lastArchiveOutcome,
      );
      if (outcome === null || outcome.attempt !== guard.attempt) continue;
      await tx.cloudWorktreeRepository.updateMany({
        where: { id: repository.id, cloudWorktreeId: guard.worktreeId },
        data: {
          lastArchiveOutcome: archiveOutcomeJson({
            ...outcome,
            teardown: {
              outcome: teardown.outcome,
              reason: teardown.reason ?? null,
              exitCode: teardown.exitCode,
            },
          }),
        },
      });
    }
  }
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      ...guardWhere(guard),
      state: 'ARCHIVING',
      archiveStep: 'STOPPING',
      archivedAt: null,
    },
    data: {
      state: 'ARCHIVED',
      archivedAt: now,
      expiresAt: null,
      archiveStep: null,
      archiveProgress: Prisma.DbNull,
      jobLeaseToken: null,
      jobLeaseExpiresAt: null,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/**
 * Caller holds the project lock and then the worktree lock. The explicit
 * cancel of an archive (C2): ARCHIVING → READY for the guard, only before
 * teardown (FENCED, CHECKPOINTING or CHECKPOINT_BLOCKED) and only once
 * nothing of the attempt is outstanding (`archiveSettled`). Clears the step,
 * progress and lease and moves the lifecycle and DTO revisions, so the job
 * it ends, and any worker whose lease expired, can neither write nor stop.
 * False otherwise.
 */
export async function cancelWorktreeArchiveLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
): Promise<boolean> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.state !== 'ARCHIVING' ||
    row.archiveStep === null ||
    !CANCELLABLE_ARCHIVE_STEPS.includes(row.archiveStep)
  ) {
    return false;
  }
  const progress = parseCloudWorktreeArchiveProgress(row.archiveProgress);
  if (
    progress === null ||
    progress.attempt !== guard.attempt ||
    !archiveSettled(progress)
  ) {
    return false;
  }
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      ...guardWhere(guard),
      state: 'ARCHIVING',
      archiveStep: row.archiveStep,
    },
    data: {
      state: 'READY',
      archiveStep: null,
      archiveProgress: Prisma.DbNull,
      jobLeaseToken: null,
      jobLeaseExpiresAt: null,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/**
 * Caller holds the worktree lock. The user's retry of a blocked archive (C2):
 * a new attempt, only from CHECKPOINT_BLOCKED once nothing of the old one is
 * outstanding (`archiveSettled`). New checkpoint keys follow from the new
 * attempt, so no receipt or operation of the old one can stand for current
 * changes. The fence's origin carries over; the old attempt's wake consent
 * does not (FF-2): a retry is asked for again, so its own consent is the
 * caller's, read at that request through the spend gate (CAN-6981). Without
 * it a retry that meets a sleeping sandbox blocks for the wake choice again.
 * The step goes back to FENCED. Returns the holder's new guard, or null.
 */
export async function restartWorktreeArchiveAttemptLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  options: { readonly wakeConsent?: boolean } = {},
): Promise<WorktreeJobGuard | null> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.state !== 'ARCHIVING' ||
    row.archiveStep !== 'CHECKPOINT_BLOCKED'
  ) {
    return null;
  }
  const progress = parseCloudWorktreeArchiveProgress(row.archiveProgress);
  if (
    progress === null ||
    progress.attempt !== guard.attempt ||
    !archiveSettled(progress)
  ) {
    return null;
  }
  const attempt = guard.attempt + 1;
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      ...guardWhere(guard),
      state: 'ARCHIVING',
      archiveStep: 'CHECKPOINT_BLOCKED',
    },
    data: {
      archiveAttempt: attempt,
      archiveStep: 'FENCED',
      archiveProgress: progressJson({
        version: 1,
        attempt,
        ...(progress.origin === undefined ? {} : { origin: progress.origin }),
        ...(options.wakeConsent === true ? { wakeConsent: true } : {}),
      }),
      revision: { increment: 1 },
    },
  });
  return updated.count === 1 ? { ...guard, attempt } : null;
}

// ---------------------------------------------------------------------------
// Verification and recovery (C3)
// ---------------------------------------------------------------------------
//
// A worktree's sandbox is verified by a short job under the one lease: a
// confirmed loss sets the sticky marker (`sandboxRecoveryNeededAt`, never
// cleared here), a healthy checkout records what it observed and lets a
// restored worktree (still ARCHIVED from its archive) execute again.
//
// A rebuild (recovery) is the same mutually exclusive lease (D10). It
// freezes its source and allocates the next sandbox revision before any Core
// call; its candidate sandbox and maintenance session live in
// `recoveryProgress` while the row keeps its original sandbox, git session
// and mounts, so a failed or cancelled candidate never changes anything a
// chat is bound to. Only the cutover swaps them, in one transaction.

/** Plain JSON for a `Json` column, validated before (no undefined, no class). */
function toInputJson(value: unknown): Prisma.InputJsonValue {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.map((item) => (item === null ? null : toInputJson(item)));
  }
  if (typeof value === 'object' && value !== null) {
    const object: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      object[key] = entry === null ? null : toInputJson(entry);
    }
    return object;
  }
  throw new Error('Cloud worktree JSON holds a value JSON cannot.');
}

/** A recovery progress the store may persist; throws otherwise. */
function validRecoveryProgress(
  progress: CloudWorktreeRecoveryProgressV1,
): CloudWorktreeRecoveryProgressV1 {
  const parsed = parseCloudWorktreeRecoveryProgress(toInputJson(progress));
  if (parsed === null) {
    throw new Error('Cloud worktree recovery progress is invalid.');
  }
  return parsed;
}

/** `ids` plus each new non-null id, in order, once (shared with the purge store). */
export function withAdded(
  ids: readonly string[],
  added: readonly (string | null | undefined)[],
): string[] {
  const next = [...ids];
  for (const id of added) {
    if (id !== null && id !== undefined && !next.includes(id)) next.push(id);
  }
  return next;
}

/** States a verified or recovered worktree may be in (its VM, not lifecycle). */
const RECOVERABLE_STATES: readonly CloudWorktreeState[] = ['READY', 'ARCHIVED'];

/**
 * Caller holds the worktree lock. Records a confirmed loss of the guard's
 * sandbox: the sticky marker with Core's code, never moved once set (a later
 * probe keeps the first time and code), and a DTO revision. Only for an
 * active READY or restored (ARCHIVED) worktree whose guard holds. False
 * otherwise.
 */
export async function recordWorktreeSandboxLossLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  input: { readonly code: string; readonly now: Date },
): Promise<boolean> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (
    !holdsGuard(row, guard) ||
    row.archivedAt !== null ||
    !RECOVERABLE_STATES.includes(row.state)
  ) {
    return false;
  }
  if (row.sandboxRecoveryNeededAt !== null) return true;
  const updated = await tx.cloudWorktree.updateMany({
    where: { ...guardWhere(guard), sandboxRecoveryNeededAt: null },
    data: {
      sandboxRecoveryNeededAt: input.now,
      sandboxRecoveryErrorCode: input.code.slice(0, 64),
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/** One repository's healthy checkout, as a verification observed it. */
export interface WorktreeObservedCheckout {
  readonly worktreeRepositoryId: number;
  readonly headSha: string;
  /** Null for a detached HEAD: the branch the worktree records stays. */
  readonly branchName: string | null;
  readonly upstreamRef: string | null;
}

/**
 * Caller holds the project lock and then the worktree lock. Records a healthy
 * verification of the guard's sandbox: the generation it was observed on, and
 * each repository's actual HEAD, branch and upstream (a branch the user
 * switched to is metadata, never grounds to rebuild). A restored worktree
 * (ARCHIVED from its archive, no longer retained) becomes READY again. Only
 * for an active worktree with no loss marker and no recovery, in a live
 * project, while the guard holds. False otherwise.
 */
export async function recordWorktreeSandboxVerifiedLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  input: {
    readonly generation: string;
    readonly checkouts: readonly WorktreeObservedCheckout[];
  },
): Promise<boolean> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
    include: {
      cloudWorkspace: { select: { archivedAt: true, purgedAt: true } },
      repositories: {
        select: {
          id: true,
          branchName: true,
          branchNameLockedReason: true,
          pendingBranchRename: true,
        },
      },
    },
  });
  if (
    !holdsGuard(row, guard) ||
    guard.coreSandboxId === null ||
    row.archivedAt !== null ||
    row.cloudWorkspace.archivedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.sandboxRecoveryNeededAt !== null ||
    row.recoveryProgress !== null ||
    !RECOVERABLE_STATES.includes(row.state)
  ) {
    return false;
  }
  for (const checkout of input.checkouts) {
    const repository = row.repositories.find(
      (candidate) => candidate.id === checkout.worktreeRepositoryId,
    );
    if (repository === undefined) return false;
    const observedBranch =
      checkout.branchName !== null && checkout.branchName.length <= 255
        ? checkout.branchName
        : null;
    const updated = await tx.cloudWorktreeRepository.updateMany({
      where: { id: repository.id, cloudWorktreeId: guard.worktreeId },
      data: {
        // A branch changed by hand locks automatic naming (REG-3022 C8).
        ...observedBranchChangeData(repository, observedBranch),
        checkoutState: 'READY',
        checkoutErrorCode: null,
        checkoutErrorMessage: null,
        headSha: checkout.headSha,
        branchName: observedBranch ?? repository.branchName,
        upstreamRef:
          checkout.upstreamRef !== null && checkout.upstreamRef.length <= 512
            ? checkout.upstreamRef
            : null,
      },
    });
    if (updated.count !== 1) return false;
  }
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      ...guardWhere(guard),
      archivedAt: null,
      sandboxRecoveryNeededAt: null,
      state: row.state,
    },
    data: {
      state: 'READY',
      stateErrorCode: null,
      stateErrorMessage: null,
      lastProviderSessionId: input.generation,
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

/** Why a recovery could not start (the service maps each to a typed error). */
export type WorktreeRecoveryStartRefusal =
  | 'not-found'
  | 'archived'
  | 'stale-revision'
  | 'in-progress'
  | 'not-needed'
  | 'not-recoverable'
  | 'busy'
  /** A send admitted on the lost sandbox may still post to its old session. */
  | 'sends-in-flight';

export type WorktreeRecoveryStart =
  | {
      readonly kind: 'started';
      readonly token: string;
      readonly guard: WorktreeJobGuard;
    }
  | {
      readonly kind: 'refused';
      readonly reason: WorktreeRecoveryStartRefusal;
      /** For `busy` on another job: when its lease expires. */
      readonly busyUntil?: Date;
    };

/**
 * Caller holds the project lock and then the worktree lock. Starts a rebuild
 * for the worktree's owner at the lifecycle revision the caller saw: only an
 * active worktree (and project) whose loss is confirmed (the sticky marker),
 * READY or restored, with no recovery running, no unexpired lease (busy),
 * readable claims (busy) and no live execution claim but setup
 * (sends-in-flight). In one
 * write it takes the lease, freezes `source`, allocates the candidate's
 * sandbox revision (the row's `sandboxRevision` moves to it, so a later
 * attempt can never reuse a name) and moves the lifecycle and DTO revisions,
 * fencing every guard, claim snapshot and lifecycle request taken before. The
 * row keeps its sandbox, git session and mounts until the cutover.
 */
export async function beginWorktreeRecoveryLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  input: {
    readonly userId: number;
    readonly expectedLifecycleRevision: number;
    readonly source: CloudWorktreeRecoveryStoredSource;
    readonly now: Date;
    readonly ttlMs: number;
  },
): Promise<WorktreeRecoveryStart> {
  assertTtl(input.ttlMs);
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: {
      cloudWorkspace: {
        select: {
          archivedAt: true,
          purgedAt: true,
          account: { select: { userId: true } },
        },
      },
    },
  });
  const refuse = (
    reason: WorktreeRecoveryStartRefusal,
    busyUntil?: Date,
  ): WorktreeRecoveryStart => ({
    kind: 'refused',
    reason,
    ...(busyUntil === undefined ? {} : { busyUntil }),
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== input.userId
  ) {
    return refuse('not-found');
  }
  await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
  if (row.archivedAt !== null || row.cloudWorkspace.archivedAt !== null) {
    return refuse('archived');
  }
  if (row.recoveryProgress !== null) return refuse('in-progress');
  if (row.lifecycleRevision !== input.expectedLifecycleRevision) {
    return refuse('stale-revision');
  }
  if (row.sandboxRecoveryNeededAt === null) return refuse('not-needed');
  if (!RECOVERABLE_STATES.includes(row.state)) return refuse('not-recoverable');
  if (
    row.jobLeaseToken !== null &&
    row.jobLeaseExpiresAt !== null &&
    row.jobLeaseExpiresAt.getTime() > input.now.getTime()
  ) {
    return refuse('busy', row.jobLeaseExpiresAt);
  }
  // A send admitted on the lost sandbox may still post to its old session;
  // after the cutover its resend would run again on the new one (REG-3119).
  // Leaked claims lapse; setup claims never settle on a lost sandbox.
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  if (claims === null) return refuse('busy');
  // shortcut: a send whose claim leaked or outlived 10 min no longer holds the
  // rebuild, so a late Core post could still double-run; tighten if claims get
  // heartbeats or Core gets a session-supersede gate.
  const liveAfter = input.now.getTime() - WORKTREE_EXECUTION_CLAIM_ABANDONED_MS;
  if (
    claims.some(
      (claim) =>
        claim.kind !== 'setup' && Date.parse(claim.admittedAt) > liveAfter,
    )
  ) {
    return refuse('sends-in-flight');
  }
  const revision = row.sandboxRevision + 1;
  const progress = validRecoveryProgress({
    version: 1,
    attempt: 1,
    source: input.source,
    origin: {
      lifecycleRevision: row.lifecycleRevision,
      sandboxRevision: row.sandboxRevision,
      sandboxId: row.coreSandboxId,
    },
    candidate: { revision },
  });
  const token = randomUUID();
  const updated = await tx.cloudWorktree.updateMany({
    where: {
      id: worktreeId,
      purgedAt: null,
      archivedAt: null,
      state: row.state,
      jobLeaseToken: row.jobLeaseToken,
      lifecycleRevision: row.lifecycleRevision,
      sandboxRevision: row.sandboxRevision,
      coreSandboxId: row.coreSandboxId,
    },
    data: {
      jobLeaseToken: token,
      jobLeaseExpiresAt: new Date(input.now.getTime() + input.ttlMs),
      recoveryProgress: toInputJson(progress),
      sandboxRevision: revision,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  if (updated.count !== 1) return refuse('in-progress');
  return {
    kind: 'started',
    token,
    guard: {
      worktreeId,
      leaseToken: token,
      lifecycleRevision: row.lifecycleRevision + 1,
      sandboxRevision: revision,
      coreSandboxId: row.coreSandboxId,
      attempt: row.archiveAttempt,
    },
  };
}

/** The recovery a guard's row holds, under the worktree lock; null if none. */
async function readHeldRecoveryLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
): Promise<{
  readonly row: CloudWorktree;
  readonly progress: CloudWorktreeRecoveryProgressV1;
} | null> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (!holdsGuard(row, guard) || row.recoveryProgress === null) return null;
  const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  if (progress === null) {
    throw new Error('Cloud worktree recovery progress is unreadable.');
  }
  if (progress.candidate.revision !== guard.sandboxRevision) return null;
  return { row, progress };
}

/** What a guarded recovery write may change besides the progress. */
export interface WorktreeRecoveryWriteChanges {
  /** Intent claims (a candidate mint, a maintenance session) to record. */
  readonly addClaims?: readonly string[];
  /** Claims the write settles. */
  readonly settleClaims?: readonly string[];
  /** Candidate resources handed to cleanup (purge deletes them). */
  readonly retireSandboxIds?: readonly string[];
  readonly retireSessionIds?: readonly string[];
}

/**
 * Writes the recovery job's progress for the guard (lease, attempt,
 * revisions, the original sandbox) under the worktree lock, with the claim
 * and cleanup changes it names in the same write. A cancel the user asked for
 * meanwhile is never overwritten: the stored request is carried into the new
 * progress. False on any guard mismatch. Throws for a progress that does not
 * parse or belongs to another candidate.
 */
export async function writeWorktreeRecoveryProgress(
  guard: WorktreeJobGuard,
  progress: CloudWorktreeRecoveryProgressV1,
  changes: WorktreeRecoveryWriteChanges = {},
): Promise<boolean> {
  const parsed = validRecoveryProgress(progress);
  if (parsed.candidate.revision !== guard.sandboxRevision) {
    throw new Error(
      'Cloud worktree recovery progress names another candidate.',
    );
  }
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    const held = await readHeldRecoveryLocked(tx, guard);
    if (held === null) return false;
    const { row } = held;
    const next: CloudWorktreeRecoveryProgressV1 =
      held.progress.cancelRequested === true
        ? {
            ...parsed,
            cancelRequested: true,
            cancelRequestedAt:
              held.progress.cancelRequestedAt ?? parsed.cancelRequestedAt,
          }
        : parsed;
    const settled = new Set(changes.settleClaims ?? []);
    const claims = withAdded(
      row.coreProvisioningClaims.filter((claim) => !settled.has(claim)),
      changes.addClaims ?? [],
    );
    const updated = await tx.cloudWorktree.updateMany({
      where: guardWhere(guard),
      data: {
        recoveryProgress: toInputJson(next),
        coreProvisioningClaims: claims,
        ...(changes.retireSandboxIds === undefined
          ? {}
          : {
              retiredCoreSandboxIds: withAdded(
                row.retiredCoreSandboxIds,
                changes.retireSandboxIds.filter(
                  (id) => id !== row.coreSandboxId,
                ),
              ),
            }),
        ...(changes.retireSessionIds === undefined
          ? {}
          : {
              retiredCoreSessionIds: withAdded(
                row.retiredCoreSessionIds,
                changes.retireSessionIds.filter(
                  (id) => id !== row.gitCoreSessionId,
                ),
              ),
            }),
        revision: { increment: 1 },
      },
    });
    return updated.count === 1;
  });
}

/** Reads the guard's recovery progress; null once the guard no longer holds. */
export async function readWorktreeRecoveryProgress(
  guard: WorktreeJobGuard,
): Promise<CloudWorktreeRecoveryProgressV1 | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
  });
  if (!holdsGuard(row, guard) || row.recoveryProgress === null) return null;
  const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  if (progress === null) {
    throw new Error('Cloud worktree recovery progress is unreadable.');
  }
  return progress.candidate.revision === guard.sandboxRevision
    ? progress
    : null;
}

/**
 * The durable cancel intent of a running recovery (C3), for the worktree's
 * owner at the lifecycle revision the caller saw, under the project lock and
 * then the worktree lock. No lease is needed: the job's own writes carry the
 * request forward, and the cutover refuses once it is recorded, so a stale
 * worker's cutover cannot race it. `not-running` when no recovery runs.
 */
export async function requestWorktreeRecoveryCancel(input: {
  readonly userId: number;
  readonly worktreeId: number;
  readonly expectedLifecycleRevision: number;
  readonly now?: Date;
}): Promise<'requested' | 'not-running' | 'stale-revision' | 'not-found'> {
  const workspaceId = await readWorktreeWorkspaceId(input.worktreeId);
  if (workspaceId === null) return 'not-found';
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, input.worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      include: {
        cloudWorkspace: {
          select: { purgedAt: true, account: { select: { userId: true } } },
        },
      },
    });
    if (
      row === null ||
      row.purgedAt !== null ||
      row.cloudWorkspace.purgedAt !== null ||
      row.cloudWorkspace.account.userId !== input.userId
    ) {
      return 'not-found';
    }
    if (row.recoveryProgress === null) return 'not-running';
    if (row.lifecycleRevision !== input.expectedLifecycleRevision) {
      return 'stale-revision';
    }
    const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
    if (progress === null) {
      throw new Error('Cloud worktree recovery progress is unreadable.');
    }
    if (progress.cancelRequested === true) return 'requested';
    const updated = await tx.cloudWorktree.updateMany({
      where: {
        id: row.id,
        purgedAt: null,
        lifecycleRevision: row.lifecycleRevision,
      },
      data: {
        recoveryProgress: toInputJson({
          ...progress,
          cancelRequested: true,
          cancelRequestedAt: (input.now ?? new Date()).toISOString(),
        }),
        revision: { increment: 1 },
      },
    });
    return updated.count === 1 ? 'requested' : 'stale-revision';
  });
}

/** A restore whose operation was dispatched and has not settled. */
function restoreUnsettled(progress: CloudWorktreeRecoveryProgressV1): boolean {
  return (
    progress.pendingIntent?.kind === 'restore' ||
    Object.values(progress.restores ?? {}).some(
      (restore) =>
        restore.operationId !== undefined && restore.outcome === undefined,
    )
  );
}

/** The candidate's resources, for cleanup ownership. */
function candidateResources(progress: CloudWorktreeRecoveryProgressV1): {
  readonly sandboxIds: readonly string[];
  readonly sessionIds: readonly string[];
} {
  const { sandboxId, maintenanceSessionId } = progress.candidate;
  return {
    sandboxIds: sandboxId === undefined ? [] : [sandboxId],
    sessionIds:
      maintenanceSessionId === undefined ? [] : [maintenanceSessionId],
  };
}

/**
 * Caller holds the worktree lock. The user's retry of a blocked recovery: a
 * new attempt on a new candidate, only when the block offers retry and no
 * restore is outstanding. The old candidate and its maintenance session are
 * handed to cleanup (`retired*`) in the same write and the next sandbox
 * revision is allocated, so a half-restored tree is never restored again
 * under a fresh key and its name is never reused. The frozen source carries
 * over. Returns the holder's new guard and the retired resources (the caller
 * stops the sandbox, best effort), or null.
 */
export async function restartWorktreeRecoveryAttemptLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
): Promise<{
  readonly guard: WorktreeJobGuard;
  readonly retiredSandboxIds: readonly string[];
} | null> {
  const held = await readHeldRecoveryLocked(tx, guard);
  if (held === null) return null;
  const { row, progress } = held;
  if (
    progress.block === undefined ||
    !progress.block.choices.includes('retry') ||
    progress.cancelRequested === true ||
    restoreUnsettled(progress)
  ) {
    return null;
  }
  const retired = candidateResources(progress);
  const revision = guard.sandboxRevision + 1;
  const next = validRecoveryProgress({
    version: 1,
    attempt: progress.attempt + 1,
    source: progress.source,
    origin: progress.origin,
    candidate: { revision },
  });
  const updated = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: {
      recoveryProgress: toInputJson(next),
      sandboxRevision: revision,
      retiredCoreSandboxIds: withAdded(
        row.retiredCoreSandboxIds,
        retired.sandboxIds,
      ),
      retiredCoreSessionIds: withAdded(
        row.retiredCoreSessionIds,
        retired.sessionIds,
      ),
      revision: { increment: 1 },
    },
  });
  if (updated.count !== 1) return null;
  return {
    guard: { ...guard, sandboxRevision: revision },
    retiredSandboxIds: retired.sandboxIds,
  };
}

/**
 * Caller holds the project lock and then the worktree lock. Ends a recovery
 * the user cancelled, once no restore is outstanding: the candidate and its
 * maintenance session go to cleanup, the progress and the lease are cleared
 * and the lifecycle and DTO revisions move. The loss marker stays (the
 * worktree still needs recovery); the allocated sandbox revision is kept, so
 * the next recovery takes a higher one. Returns the retired sandbox ids (the
 * caller stops them, best effort), or null on any mismatch.
 */
export async function finishWorktreeRecoveryCancelLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
): Promise<{ readonly retiredSandboxIds: readonly string[] } | null> {
  const held = await readHeldRecoveryLocked(tx, guard);
  if (held === null) return null;
  const { row, progress } = held;
  if (
    progress.cancelRequested !== true ||
    restoreUnsettled(progress) ||
    progress.pendingIntent?.kind === 'create' ||
    progress.pendingIntent?.kind === 'session'
  ) {
    return null;
  }
  const retired = candidateResources(progress);
  const updated = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: {
      recoveryProgress: Prisma.DbNull,
      jobLeaseToken: null,
      jobLeaseExpiresAt: null,
      retiredCoreSandboxIds: withAdded(
        row.retiredCoreSandboxIds,
        retired.sandboxIds,
      ),
      retiredCoreSessionIds: withAdded(
        row.retiredCoreSessionIds,
        retired.sessionIds,
      ),
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1 ? { retiredSandboxIds: retired.sandboxIds } : null;
}

/** One repository as the cutover publishes it. */
export interface WorktreeRecoveryCutoverRepository {
  readonly worktreeRepositoryId: number;
  /** The candidate's own mount: the new git `repoId`. */
  readonly coreRepoId: string;
  readonly headSha: string;
  /** Null for a detached HEAD: the recorded branch stays. */
  readonly branchName: string | null;
  readonly upstreamRef: string | null;
}

/**
 * Caller holds the project lock and then the worktree lock. The atomic
 * cutover of a verified rebuild. Re-reads, under the locks: the parent's and
 * the worktree's lifecycle (never published to an archived or purged one),
 * the job's lease, attempt and revisions, the ORIGINAL sandbox the guard was
 * taken on, and the recovery progress (no cancel requested, the candidate
 * and maintenance session named, every repository verified). Then, in one
 * transaction: the candidate becomes `coreSandboxId` and its maintenance
 * session `gitCoreSessionId`; the original sandbox and control session are
 * retired (purge deletes them); each repository's mount (`coreRepoId`, through
 * `recordWorktreeRepositoryMountLocked`) and actual checkout are recorded; the
 * worktree is READY with the marker, the progress and the lease cleared, and
 * the lifecycle and DTO revisions move. No chat is rebound here: each chat
 * rehomes its own session lazily afterwards. Returns the retired ids (the
 * caller deletes them, best effort) or null on any mismatch, publishing
 * nothing.
 */
export async function completeWorktreeRecoveryCutoverLocked(
  tx: Prisma.TransactionClient,
  guard: WorktreeJobGuard,
  input: {
    readonly candidateSandboxId: string;
    readonly maintenanceSessionId: string;
    readonly generation: string;
    readonly repositories: readonly WorktreeRecoveryCutoverRepository[];
  },
): Promise<{
  readonly retiredSandboxId: string | null;
  readonly retiredSessionId: string | null;
} | null> {
  const held = await readHeldRecoveryLocked(tx, guard);
  if (held === null) return null;
  const { row, progress } = held;
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: row.cloudWorkspaceId },
    select: { archivedAt: true, purgedAt: true },
  });
  const verified = progress.verified;
  if (
    workspace === null ||
    workspace.archivedAt !== null ||
    workspace.purgedAt !== null ||
    row.archivedAt !== null ||
    !RECOVERABLE_STATES.includes(row.state) ||
    progress.cancelRequested === true ||
    progress.block !== undefined ||
    progress.candidate.sandboxId !== input.candidateSandboxId ||
    progress.candidate.maintenanceSessionId !== input.maintenanceSessionId ||
    verified === undefined ||
    verified.generation !== input.generation ||
    input.repositories.length === 0 ||
    // A candidate the sweep marked for deletion is never cut over (C5, R69).
    retiredResourceMarked(row, {
      kind: 'sandbox',
      id: input.candidateSandboxId,
    }) ||
    retiredResourceMarked(row, {
      kind: 'session',
      id: input.maintenanceSessionId,
    })
  ) {
    return null;
  }
  const repositories = await tx.cloudWorktreeRepository.findMany({
    where: { cloudWorktreeId: row.id },
    select: { id: true, branchName: true },
    orderBy: WORKTREE_REPOSITORY_ORDER,
  });
  if (
    repositories.length !== input.repositories.length ||
    !repositories.every((repository) =>
      input.repositories.some(
        (published) => published.worktreeRepositoryId === repository.id,
      ),
    )
  ) {
    return null;
  }
  // One sandbox maps to exactly one worktree: refuse cleanly, not at COMMIT.
  const holder = await tx.cloudWorktree.findUnique({
    where: { coreSandboxId: input.candidateSandboxId },
    select: { id: true },
  });
  if (holder !== null) return null;
  // A base or pushed-branch rebuild leaves the checkout on its recovery
  // branch. An unlabeled worktree is titled by its root repository's
  // branch, so it keeps the name the user knew as its label.
  const [named] = repositories;
  const observed = input.repositories.find(
    (repository) => repository.worktreeRepositoryId === named?.id,
  )?.branchName;
  const keptTitle =
    row.label === null &&
    named !== undefined &&
    observed != null &&
    observed.length <= 255 &&
    observed !== named.branchName
      ? named.branchName
      : null;
  const retiredSandboxId = row.coreSandboxId;
  const retiredSessionId =
    row.gitCoreSessionId === input.maintenanceSessionId
      ? null
      : row.gitCoreSessionId;
  const swapped = await tx.cloudWorktree.updateMany({
    where: guardWhere(guard),
    data: {
      coreSandboxId: input.candidateSandboxId,
      gitCoreSessionId: input.maintenanceSessionId,
      retiredCoreSandboxIds: withAdded(
        row.retiredCoreSandboxIds.filter(
          (id) => id !== input.candidateSandboxId,
        ),
        [retiredSandboxId],
      ),
      retiredCoreSessionIds: withAdded(
        row.retiredCoreSessionIds.filter(
          (id) => id !== input.maintenanceSessionId,
        ),
        [retiredSessionId],
      ),
    },
  });
  if (swapped.count !== 1) return null;
  const current: WorktreeJobGuard = {
    ...guard,
    coreSandboxId: input.candidateSandboxId,
  };
  for (const repository of input.repositories) {
    if (
      !(await recordWorktreeRepositoryMountLocked(
        tx,
        current,
        repository.worktreeRepositoryId,
        repository.coreRepoId,
      )) ||
      !(await recordWorktreeCheckoutLocked(
        tx,
        current,
        repository.worktreeRepositoryId,
        {
          checkoutState: 'READY',
          checkoutErrorCode: null,
          checkoutErrorMessage: null,
          headSha: repository.headSha,
          ...(repository.branchName !== null &&
          repository.branchName.length <= 255
            ? { branchName: repository.branchName }
            : {}),
          upstreamRef:
            repository.upstreamRef !== null &&
            repository.upstreamRef.length <= 512
              ? repository.upstreamRef
              : null,
        },
      ))
    ) {
      // Rolls the whole cutover back: nothing is published half-way.
      throw new WorktreeJobGuardError();
    }
  }
  const provisioning =
    row.provisioningProgress !== null &&
    typeof row.provisioningProgress === 'object' &&
    !Array.isArray(row.provisioningProgress)
      ? row.provisioningProgress
      : {};
  const sweep =
    provisioning.sweep !== null &&
    typeof provisioning.sweep === 'object' &&
    !Array.isArray(provisioning.sweep)
      ? { ...provisioning.sweep }
      : {};
  delete sweep.jobsBackoff;
  const finished = await tx.cloudWorktree.updateMany({
    where: guardWhere(current),
    data: {
      state: 'READY',
      stateErrorCode: null,
      stateErrorMessage: null,
      sandboxRecoveryNeededAt: null,
      sandboxRecoveryErrorCode: null,
      recoveryProgress: Prisma.DbNull,
      lastProviderSessionId: input.generation,
      ...(keptTitle === null ? {} : { label: keptTitle }),
      provisioningProgress: {
        ...provisioning,
        sweep: { ...sweep, retryToken: randomUUID() },
        repositorySetups:
          progress.candidate.repositorySetups === undefined
            ? null
            : Object.fromEntries(
                Object.entries(progress.candidate.repositorySetups).map(
                  ([id, setup]) => [id, setup === null ? null : { ...setup }],
                ),
              ),
        setup:
          progress.candidate.setup == null
            ? null
            : { ...progress.candidate.setup },
        setupBinding: {
          sandboxId: input.candidateSandboxId,
          sandboxRevision: guard.sandboxRevision,
        },
        setupAttempt: null,
      },
      jobLeaseToken: null,
      jobLeaseExpiresAt: null,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  if (finished.count !== 1) throw new WorktreeJobGuardError();
  return { retiredSandboxId, retiredSessionId };
}

// ---------------------------------------------------------------------------
// Execution claims
// ---------------------------------------------------------------------------

export interface WorktreeExecutionClaimRequest {
  readonly userId: number;
  readonly worktreeId: number;
  readonly kind: WorktreeExecutionClaimKind;
  /** The sandbox the handler resolved and will dispatch to. */
  readonly sandboxId: string;
  /** The worktree lifecycle revision the handler's snapshot read. */
  readonly lifecycleRevision: number;
  /** The Core idempotency key of the operation. */
  readonly idempotencyKey: string;
  readonly now: Date;
}

export type WorktreeExecutionClaimRefusal =
  | 'not-found'
  | 'creating'
  | 'failed'
  | 'archiving'
  | 'archived'
  | 'recovery-needed'
  | 'recovery-in-progress'
  /** An Add repository combine owns the worktree until Core acknowledges it. */
  | 'combining'
  | 'stale-lifecycle'
  | 'stale-sandbox'
  | 'claims-full'
  | 'claims-unreadable';

export type WorktreeExecutionClaimAdmission =
  | {
      /** A new claim this request owns and must settle. */
      readonly kind: 'admitted';
      readonly claim: StoredWorktreeExecutionClaim;
    }
  | {
      /**
       * A retry of an operation another request admitted (same kind, Core
       * idempotency key and sandbox), still unsettled. The retry rides that
       * claim and leaves settling it to its owner.
       */
      readonly kind: 'replayed';
      readonly claim: StoredWorktreeExecutionClaim;
    }
  | {
      readonly kind: 'refused';
      readonly reason: WorktreeExecutionClaimRefusal;
      /** For `combining`: the combine's operation id, to poll or cancel it. */
      readonly operationId?: string;
    };

function refused(
  reason: WorktreeExecutionClaimRefusal,
  operationId?: string,
): WorktreeExecutionClaimAdmission {
  return operationId === undefined
    ? { kind: 'refused', reason }
    : { kind: 'refused', reason, operationId };
}

/**
 * Caller holds the project lock and then the worktree lock (A6 composes this
 * with its chat lock). Admits one operation against the worktree's current
 * sandbox and lifecycle revision, re-reading ownership, the parent project
 * and the worktree state under the locks: a handler's stale snapshot cannot
 * pass a fence or a restore that committed after it read.
 *
 * A retry finds its own unsettled claim (same kind, idempotency key and
 * sandbox) before any state fence and rides it (`replayed`): the fence is
 * already waiting for that claim, and Core dedupes the operation by the same
 * key, so the retry adds no work behind the fence (REG-3022 R22). Once the
 * claim has settled, a retry is a new operation and the fences apply.
 *
 * Admission also reaps what a handler that died left behind (FF-6): a claim
 * admitted `WORKTREE_EXECUTION_CLAIM_ABANDONED_MS` or longer before `now`,
 * and one on a sandbox the worktree no longer runs (a sandbox changes only
 * while no claim is live, bar a lost sandbox's setup, which never settles
 * there, so only a leaked claim can name an older one). Neither counts against the claim limit, and an admission writes
 * them away, so leaked claims never keep a READY worktree from admitting
 * work. A retry still rides its own claim, as above.
 */
export async function admitWorktreeExecutionClaimLocked(
  tx: Prisma.TransactionClient,
  request: WorktreeExecutionClaimRequest,
): Promise<WorktreeExecutionClaimAdmission> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: request.worktreeId },
    include: {
      cloudWorkspace: {
        select: {
          archivedAt: true,
          purgedAt: true,
          account: { select: { userId: true } },
        },
      },
      activeCombine: { select: { externalId: true } },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== request.userId
  ) {
    return refused('not-found');
  }
  const stored = parseWorktreeExecutionClaims(row.executionClaims);
  const replayed = stored?.find(
    (claim) =>
      claim.kind === request.kind &&
      claim.idempotencyKey === request.idempotencyKey &&
      claim.sandboxId === request.sandboxId,
  );
  if (replayed !== undefined) return { kind: 'replayed', claim: replayed };
  // The combine's barrier, kept until Core acknowledged its finalize or
  // confirmed its cancel, independent of any lease expiry.
  if (row.activeCombineId != null) {
    return refused('combining', row.activeCombine?.externalId);
  }
  if (
    row.cloudWorkspace.archivedAt !== null ||
    row.archivedAt !== null ||
    row.state === 'ARCHIVED'
  ) {
    return refused('archived');
  }
  if (row.state === 'ARCHIVING') return refused('archiving');
  if (row.state === 'CREATING') return refused('creating');
  if (row.state === 'FAILED') return refused('failed');
  if (row.recoveryProgress !== null) {
    return refused(
      cloudWorktreeRecoveryAdvancing(row.recoveryProgress)
        ? 'recovery-in-progress'
        : 'recovery-needed',
    );
  }
  if (row.sandboxRecoveryNeededAt !== null) return refused('recovery-needed');
  if (row.lifecycleRevision !== request.lifecycleRevision) {
    return refused('stale-lifecycle');
  }
  if (row.coreSandboxId === null || row.coreSandboxId !== request.sandboxId) {
    return refused('stale-sandbox');
  }
  if (stored === null) return refused('claims-unreadable');
  const abandonedBefore =
    request.now.getTime() - WORKTREE_EXECUTION_CLAIM_ABANDONED_MS;
  const claims = stored.filter(
    (claim) =>
      Date.parse(claim.admittedAt) > abandonedBefore &&
      claim.sandboxId === row.coreSandboxId,
  );
  if (claims.length >= MAX_WORKTREE_EXECUTION_CLAIMS) {
    return refused('claims-full');
  }
  const claim: StoredWorktreeExecutionClaim = {
    id: randomUUID(),
    kind: request.kind,
    sandboxId: request.sandboxId,
    lifecycleRevision: request.lifecycleRevision,
    idempotencyKey: request.idempotencyKey,
    dispatchedAt: null,
    admittedAt: request.now.toISOString(),
  };
  await tx.cloudWorktree.updateMany({
    where: { id: row.id },
    data: {
      executionClaims: claimsJson(
        toStoredWorktreeExecutionClaims([...claims, claim]),
      ),
    },
  });
  return { kind: 'admitted', claim };
}

/** Admits a claim in its own transaction, locking the project, then the worktree. */
export async function admitWorktreeExecutionClaim(
  request: WorktreeExecutionClaimRequest,
): Promise<WorktreeExecutionClaimAdmission> {
  // This unlocked read only picks the lock; the worktree lock re-checks
  // the parent (a move throws CloudWorktreeParentMovedError).
  const target = await prisma.cloudWorktree.findUnique({
    where: { id: request.worktreeId },
    select: { cloudWorkspaceId: true },
  });
  if (target === null) return refused('not-found');
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, request.worktreeId, target.cloudWorkspaceId);
    return admitWorktreeExecutionClaimLocked(tx, request);
  });
}

/**
 * Rewrites one worktree's claims under its lock. `change` returns null when
 * the claim it targets is gone (false); unreadable claims throw.
 */
async function updateClaims(
  worktreeId: number,
  change: (
    claims: readonly StoredWorktreeExecutionClaim[],
  ) => readonly StoredWorktreeExecutionClaim[] | null,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { executionClaims: true },
    });
    if (row === null) return false;
    const claims = parseWorktreeExecutionClaims(row.executionClaims);
    if (claims === null) {
      throw new Error('Cloud worktree execution claims are unreadable.');
    }
    const next = change(claims);
    if (next === null) return false;
    await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        executionClaims: claimsJson(toStoredWorktreeExecutionClaims(next)),
      },
    });
    return true;
  });
}

/**
 * Records that the claim's operation was sent to Core (idempotent: the first
 * time sticks). False once the claim has settled.
 */
export async function markWorktreeExecutionClaimDispatched(
  worktreeId: number,
  claimId: string,
  now: Date,
): Promise<boolean> {
  return updateClaims(worktreeId, (claims) =>
    claims.some((claim) => claim.id === claimId)
      ? claims.map((claim) =>
          claim.id === claimId && claim.dispatchedAt === null
            ? { ...claim, dispatchedAt: now.toISOString() }
            : claim,
        )
      : null,
  );
}

/** Settles (removes) one claim; false when it has already settled. */
export async function settleWorktreeExecutionClaim(
  worktreeId: number,
  claimId: string,
): Promise<boolean> {
  return updateClaims(worktreeId, (claims) =>
    claims.some((claim) => claim.id === claimId)
      ? claims.filter((claim) => claim.id !== claimId)
      : null,
  );
}

/**
 * Reaps the execution claims an archive fence would otherwise wait on forever
 * (C2): a handler that died between admission and settle leaves its claim
 * behind. Under the worktree lock, for the guard of an ARCHIVING worktree
 * only, removes every claim admitted at least `ttlMs` before `now`, a bound
 * well past any request's own Core timeouts. A live handler whose claim was
 * reaped finds it gone when it marks its dispatch or settles, and its
 * re-admission meets the fence. Returns what was reaped and how many claims
 * remain, or null when the guard no longer holds. Throws for unreadable claims
 * (they keep the fence shut).
 */
export async function reapAbandonedWorktreeExecutionClaims(
  guard: WorktreeJobGuard,
  input: { readonly now: Date; readonly ttlMs: number },
): Promise<{
  readonly reaped: readonly StoredWorktreeExecutionClaim[];
  readonly remaining: number;
} | null> {
  assertTtl(input.ttlMs);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, guard.worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (!holdsGuard(row, guard) || row.state !== 'ARCHIVING') return null;
    const claims = parseWorktreeExecutionClaims(row.executionClaims);
    if (claims === null) {
      throw new Error('Cloud worktree execution claims are unreadable.');
    }
    const cutoff = input.now.getTime() - input.ttlMs;
    const reaped = claims.filter(
      (claim) => Date.parse(claim.admittedAt) <= cutoff,
    );
    if (reaped.length === 0) return { reaped, remaining: claims.length };
    const kept = claims.filter((claim) => !reaped.includes(claim));
    const updated = await tx.cloudWorktree.updateMany({
      where: { ...guardWhere(guard), state: 'ARCHIVING' },
      data: {
        executionClaims: claimsJson(toStoredWorktreeExecutionClaims(kept)),
      },
    });
    if (updated.count !== 1) return null;
    return { reaped, remaining: kept.length };
  });
}

/** Every unsettled claim on the worktree, oldest first. */
export async function listUnsettledWorktreeExecutionClaims(
  worktreeId: number,
): Promise<readonly StoredWorktreeExecutionClaim[]> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { executionClaims: true },
  });
  if (row === null) return [];
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  if (claims === null) {
    throw new Error('Cloud worktree execution claims are unreadable.');
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Git control session
// ---------------------------------------------------------------------------
//
// The worktree owns one Core agent session, attached to its exact sandbox,
// for git status, checkpoint and restore when no chat tab is open. The
// writes below keep its lifecycle in the row:
//
// - Intent: before the Core start, a `worktree-git-session` claim carrying
//   the idempotency key joins `coreProvisioningClaims` (the array is both the
//   purge barrier and the durable recovery queue). A lost response, a crash,
//   or a purge can always find the session again by that key.
// - Publication: the returned id becomes `gitCoreSessionId` only for the
//   current guard, and settles the intent in the same write.
// - Cleanup ownership: an id that cannot be published joins
//   `retiredCoreSessionIds`, which purge deletes. Recording it needs no lease:
//   like a recorded sandbox, a session that exists must be findable even by a
//   worker whose guard went stale.

/** Why the git control session cannot be started or published. */
export type WorktreeGitSessionRefusal =
  | 'not-found'
  | 'stale-guard'
  | 'no-sandbox'
  | 'not-startable'
  | 'account-unavailable';

/** What the Core start is billed under, read under the locks. */
export interface WorktreeGitSessionStartFacts {
  readonly coreContextAccountId: string;
  readonly account: CoreSessionAccountFacts;
  readonly owner: {
    readonly billingOwnerEmail: string;
    readonly billingOwnerExternalId: string;
  };
}

export type WorktreeGitSessionIntent =
  | {
      readonly kind: 'existing';
      readonly sessionId: string;
      readonly sandboxId: string;
    }
  | {
      readonly kind: 'recorded';
      /** The intent claim, settled on publication or release. */
      readonly token: string;
      /** `worktree-git:<externalId>:r<sandboxRevision>`. */
      readonly key: string;
      /** An earlier attempt may already have started the session under this key. */
      readonly replayed: boolean;
      readonly sandboxId: string;
      readonly facts: WorktreeGitSessionStartFacts;
    }
  | { readonly kind: 'refused'; readonly reason: WorktreeGitSessionRefusal };

export type WorktreeGitSessionPublication =
  | { readonly kind: 'published' }
  /** The row already held another session; this one was retired. */
  | { readonly kind: 'superseded'; readonly sessionId: string }
  /** The guard no longer holds; nothing was published. */
  | { readonly kind: 'lost' };

/** A git control session exists to serve these states (the archive job included). */
const GIT_SESSION_STATES: readonly CloudWorktreeState[] = [
  'CREATING',
  'READY',
  'ARCHIVING',
];

function refusedGitSession(
  reason: WorktreeGitSessionRefusal,
): WorktreeGitSessionIntent {
  return { kind: 'refused', reason };
}

/**
 * Null when a session may be started or published for `worktree` under
 * `workspace`. Lifecycle comes from `archivedAt`, independently of `state`: a
 * worktree the user archived or trashed may still read READY or CREATING until
 * the archive fence lands, and a fresh lease does not change that. So an
 * archived worktree, like an archived project, only lets the archive job
 * itself (ARCHIVING) through; a purged one is gone.
 */
function gitSessionLifecycleRefusal(
  worktree: {
    readonly state: CloudWorktreeState;
    readonly archivedAt: Date | null;
    readonly purgedAt: Date | null;
  },
  workspace: {
    readonly archivedAt: Date | null;
    readonly purgedAt: Date | null;
  } | null,
): WorktreeGitSessionRefusal | null {
  if (
    worktree.purgedAt !== null ||
    workspace === null ||
    workspace.purgedAt !== null
  ) {
    return 'not-found';
  }
  if (!GIT_SESSION_STATES.includes(worktree.state)) return 'not-startable';
  if (
    (worktree.archivedAt !== null || workspace.archivedAt !== null) &&
    worktree.state !== 'ARCHIVING'
  ) {
    return 'not-startable';
  }
  return null;
}

/** Only picks the project lock; the worktree lock re-checks the parent. */
export async function readWorktreeWorkspaceId(
  worktreeId: number,
): Promise<number | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { cloudWorkspaceId: true },
  });
  return row === null ? null : row.cloudWorkspaceId;
}

async function readGitSessionStartFacts(
  tx: Prisma.TransactionClient,
  accountId: number,
): Promise<WorktreeGitSessionStartFacts | null> {
  const account = await tx.cloudAccount.findUnique({
    where: { id: accountId },
    select: {
      externalId: true,
      userId: true,
      coreContextAccountId: true,
      coreBillingProfileId: true,
    },
  });
  // Both Core ids are written together by the account's settle.
  if (
    account === null ||
    account.coreContextAccountId === '' ||
    account.coreBillingProfileId === ''
  ) {
    return null;
  }
  const owner = await tx.user.findUnique({
    where: { id: account.userId },
    select: { externalId: true, email: true },
  });
  if (owner === null) return null;
  return {
    coreContextAccountId: account.coreContextAccountId,
    account: {
      coreBillingProfileId: account.coreBillingProfileId,
      accountExternalId: account.externalId,
    },
    owner: {
      billingOwnerEmail: owner.email,
      billingOwnerExternalId: owner.externalId,
    },
  };
}

/**
 * Verifies the guard against the row (lease token, attempt, lifecycle and
 * sandbox revisions, the exact sandbox, not purged) and that it names a
 * sandbox. Throws `WorktreeJobGuardError` otherwise. The check every internal
 * job path runs immediately before it dispatches to Core; it is not a
 * request authorization (jobs have no caller). Fencing is by token, not by
 * clock, so an expired but untaken lease still passes.
 */
export async function assertWorktreeJobGuardHeld(
  guard: WorktreeJobGuard,
): Promise<void> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
    select: GUARDED_FIELDS_SELECT,
  });
  if (!holdsGuard(row, guard) || guard.coreSandboxId === null) {
    throw new WorktreeJobGuardError();
  }
}

/**
 * Whether the guard's archive attempt is still the worktree's live one,
 * whoever holds its lease now: ARCHIVING on the same attempt, lifecycle
 * revision and sandbox, not purged. False once it was cancelled, retried,
 * finished or purged.
 */
export async function isWorktreeArchiveAttemptLive(
  guard: WorktreeJobGuard,
): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: guard.worktreeId },
    select: { ...GUARDED_FIELDS_SELECT, state: true },
  });
  return (
    row !== null &&
    row.purgedAt === null &&
    row.state === 'ARCHIVING' &&
    row.archiveAttempt === guard.attempt &&
    row.lifecycleRevision === guard.lifecycleRevision &&
    row.coreSandboxId === guard.coreSandboxId
  );
}

/**
 * The recovery job's check immediately before it dispatches to Core (C3):
 * the guard holds (lease token, attempt, revisions, the original sandbox, not
 * purged) and the row's recovery progress still names the guard's candidate
 * revision (and, when given, the candidate sandbox). Throws
 * `WorktreeJobGuardError` otherwise. Like `assertWorktreeJobGuardHeld`, it is
 * the authorization of an internal job path, not of a request.
 */
export async function assertWorktreeRecoveryGuardHeld(
  guard: WorktreeJobGuard,
  candidateSandboxId?: string,
): Promise<void> {
  const progress = await readWorktreeRecoveryProgress(guard);
  if (
    progress === null ||
    (candidateSandboxId !== undefined &&
      progress.candidate.sandboxId !== candidateSandboxId)
  ) {
    throw new WorktreeJobGuardError();
  }
}

/**
 * What a worktree-owned Core session start is billed under (the account's
 * Core tenancy and the owner), read for the worktree's project; null while
 * the account is not settled.
 */
export async function readWorktreeSessionStartFacts(
  worktreeId: number,
): Promise<WorktreeGitSessionStartFacts | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { cloudWorkspace: { select: { accountId: true } } },
  });
  if (row === null) return null;
  return readGitSessionStartFacts(prisma, row.cloudWorkspace.accountId);
}

/**
 * The worktree's recorded git control session and the sandbox it is attached
 * to, or null. A plain read: it never creates, wakes or calls Core.
 */
export async function readWorktreeGitSessionIds(worktreeId: number): Promise<{
  readonly sessionId: string;
  readonly sandboxId: string;
} | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { gitCoreSessionId: true, coreSandboxId: true, purgedAt: true },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.gitCoreSessionId === null ||
    row.coreSandboxId === null
  ) {
    return null;
  }
  return { sessionId: row.gitCoreSessionId, sandboxId: row.coreSandboxId };
}

/**
 * Persists the git control session intent for the guard's sandbox revision
 * before any Core call, under the project and then the worktree lock, for the
 * current guard only. Returns the recorded session when one is already
 * published (nothing to start), the intent claim and what the start is
 * billed under, or the reason it must not start. An intent already recorded
 * for the same key is reused, so a retry never queues a second claim.
 */
export async function recordWorktreeGitSessionIntent(
  guard: WorktreeJobGuard,
): Promise<WorktreeGitSessionIntent> {
  const workspaceId = await readWorktreeWorkspaceId(guard.worktreeId);
  if (workspaceId === null) return refusedGitSession('not-found');
  return prisma.$transaction(async (tx): Promise<WorktreeGitSessionIntent> => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, guard.worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (row === null || row.purgedAt !== null) {
      return refusedGitSession('not-found');
    }
    if (!holdsGuard(row, guard)) return refusedGitSession('stale-guard');
    if (row.coreSandboxId === null) return refusedGitSession('no-sandbox');
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: row.cloudWorkspaceId },
      select: { archivedAt: true, purgedAt: true, accountId: true },
    });
    const lifecycle = gitSessionLifecycleRefusal(row, workspace);
    if (workspace === null || lifecycle !== null) {
      return refusedGitSession(lifecycle ?? 'not-found');
    }
    if (row.gitCoreSessionId !== null) {
      return {
        kind: 'existing',
        sessionId: row.gitCoreSessionId,
        sandboxId: row.coreSandboxId,
      };
    }
    const facts = await readGitSessionStartFacts(tx, workspace.accountId);
    if (facts === null) return refusedGitSession('account-unavailable');

    const key = worktreeGitSessionIdempotencyKey(
      row.externalId,
      row.sandboxRevision,
    );
    const recorded = row.coreProvisioningClaims.find(
      (claim) => readWorktreeGitSessionClaimKey(claim) === key,
    );
    const token =
      recorded ??
      createCloudProvisioningClaim({
        kind: 'worktree-git-session',
        key,
      });
    if (recorded === undefined) {
      const updated = await tx.cloudWorktree.updateMany({
        where: guardWhere(guard),
        data: { coreProvisioningClaims: { push: token } },
      });
      if (updated.count !== 1) return refusedGitSession('stale-guard');
    }
    return {
      kind: 'recorded',
      token,
      key,
      replayed: recorded !== undefined,
      sandboxId: row.coreSandboxId,
      facts,
    };
  });
}

/**
 * Publishes the session Core returned as `gitCoreSessionId` and settles its
 * intent, only for the current guard, a live parent and a worktree state that
 * still wants a session (the project, then the worktree lock). A session
 * recorded earlier as retired is adopted back: the same key names the same
 * sandbox revision; never one marked for deletion (C5), which is `lost`. A
 * row that already holds another session keeps it and retires this one.
 * `lost` means nothing was published: the caller must hand the id to
 * `retireWorktreeGitSession`.
 */
export async function publishWorktreeGitSession(
  guard: WorktreeJobGuard,
  token: string,
  sessionId: string,
): Promise<WorktreeGitSessionPublication> {
  const workspaceId = await readWorktreeWorkspaceId(guard.worktreeId);
  if (workspaceId === null) return { kind: 'lost' };
  return prisma.$transaction(
    async (tx): Promise<WorktreeGitSessionPublication> => {
      await lockCloudWorkspace(tx, workspaceId);
      await lockCloudWorktree(tx, guard.worktreeId, workspaceId);
      const row = await tx.cloudWorktree.findUnique({
        where: { id: guard.worktreeId },
      });
      if (!holdsGuard(row, guard) || row.coreSandboxId === null) {
        return { kind: 'lost' };
      }
      const workspace = await tx.cloudWorkspace.findUnique({
        where: { id: row.cloudWorkspaceId },
        select: { archivedAt: true, purgedAt: true },
      });
      if (gitSessionLifecycleRefusal(row, workspace) !== null) {
        return { kind: 'lost' };
      }
      const settled = row.coreProvisioningClaims.filter(
        (claim) => claim !== token,
      );
      const write = async (
        data: Prisma.CloudWorktreeUpdateManyMutationInput,
      ): Promise<boolean> => {
        const updated = await tx.cloudWorktree.updateMany({
          where: guardWhere(guard),
          data,
        });
        return updated.count === 1;
      };
      if (row.gitCoreSessionId === sessionId) {
        return (await write({ coreProvisioningClaims: settled }))
          ? { kind: 'published' }
          : { kind: 'lost' };
      }
      if (row.gitCoreSessionId !== null) {
        const retired = row.retiredCoreSessionIds.includes(sessionId)
          ? row.retiredCoreSessionIds
          : [...row.retiredCoreSessionIds, sessionId];
        return (await write({
          retiredCoreSessionIds: retired,
          coreProvisioningClaims: settled,
        }))
          ? { kind: 'superseded', sessionId: row.gitCoreSessionId }
          : { kind: 'lost' };
      }
      // A session the sweep marked for deletion is never adopted back (C5,
      // R69): the caller hands it to cleanup ownership instead.
      if (retiredResourceMarked(row, { kind: 'session', id: sessionId })) {
        return { kind: 'lost' };
      }
      return (await write({
        gitCoreSessionId: sessionId,
        retiredCoreSessionIds: row.retiredCoreSessionIds.filter(
          (retired) => retired !== sessionId,
        ),
        coreProvisioningClaims: settled,
      }))
        ? { kind: 'published' }
        : { kind: 'lost' };
    },
  );
}

/**
 * Takes cleanup ownership of a Core session that must not be published (the
 * guard was lost, or the row holds another session): records it in
 * `retiredCoreSessionIds` and settles its intent. Deliberately not guarded by
 * the lease, because the worker that created the session may be exactly the
 * one whose lease was taken over. Never retires the session the row currently
 * holds. False when no row can own the cleanup (the worktree is gone or its
 * Core resources are already purged): the caller deletes the session itself.
 */
export async function retireWorktreeGitSession(
  worktreeId: number,
  sessionId: string,
  token: string,
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return false;
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
    });
    if (row === null || row.corePurgedAt !== null) return false;
    if (row.gitCoreSessionId === sessionId) return true;
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId, corePurgedAt: null },
      data: {
        retiredCoreSessionIds: row.retiredCoreSessionIds.includes(sessionId)
          ? row.retiredCoreSessionIds
          : [...row.retiredCoreSessionIds, sessionId],
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => claim !== token,
        ),
      },
    });
    return updated.count === 1;
  });
}

/**
 * Settles an intent whose Core start was definitively refused (nothing was
 * created under its key), only for the current guard: a stale worker leaves
 * it for the new holder, who reuses the same claim. False on a mismatch.
 */
export async function releaseWorktreeGitSessionIntent(
  guard: WorktreeJobGuard,
  token: string,
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(guard.worktreeId);
  if (workspaceId === null) return false;
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, guard.worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
    });
    if (!holdsGuard(row, guard)) return false;
    const updated = await tx.cloudWorktree.updateMany({
      where: guardWhere(guard),
      data: {
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => claim !== token,
        ),
      },
    });
    return updated.count === 1;
  });
}
