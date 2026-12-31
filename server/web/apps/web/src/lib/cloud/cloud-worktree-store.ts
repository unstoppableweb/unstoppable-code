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

export const WORKTREE_REPOSITORY_ORDER: Prisma.CloudWorktreeRepositoryOrderByWithRelationInput[] =
  [{ ordinal: 'asc' }, { cloudWorkspaceRepository: { ordinal: 'asc' } }];

export const WORKTREE_ROW_INCLUDE = {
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
      ownerOrganization: { select: { id: true, externalId: true } },
    },
  },
} as const satisfies Prisma.CloudWorktreeInclude;

export type WorktreeRow = Prisma.CloudWorktreeGetPayload<{
  include: typeof WORKTREE_ROW_INCLUDE;
}>;

export type OwnedWorktreeRow = Prisma.CloudWorktreeGetPayload<{
  include: typeof OWNED_WORKTREE_INCLUDE;
}>;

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

export function pendingWorktreeSandboxClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): readonly string[] {
  return row.coreProvisioningClaims.filter(
    (token) => !isWorktreeGitSessionClaim(token),
  );
}

export function currentWorktreeSandboxClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
  readonly sandboxRevision: number;
}): readonly string[] {
  return row.coreProvisioningClaims.filter(
    (token) => readSandboxClaimRevision(token) === row.sandboxRevision,
  );
}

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

export type CloudWorktreeChatDefaults = Prisma.InputJsonObject;

export type CloudWorktreeStoredCreateRequest = CloudWorktreeCreateRequest & {
  readonly chatDefaults: CloudWorktreeChatDefaults;
};

export interface CloudWorktreeClaimInput {
  readonly workspaceId: number;
  readonly externalId: string;
  readonly requestHash: string;
  readonly createRequest: CloudWorktreeStoredCreateRequest;
  readonly rootChatExternalId: string;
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

export async function claimCloudWorktree(
  input: CloudWorktreeClaimInput,
): Promise<CloudWorktreeClaimResult> {
  assertClaimInput(input);
  try {
    return await prisma.$transaction((tx) => claimLocked(tx, input));
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    return prisma.$transaction((tx) => claimLocked(tx, input));
  }
}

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

export interface WorktreeRepositoryMountRow {
  readonly id: number;
  readonly coreRepoId: string | null;
  readonly subdirectoryName: string;
}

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
    subdirectoryName:
      row.mountPath ?? row.cloudWorkspaceRepository.subdirectoryName,
  }));
}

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

export interface WorktreeMetadataPatch {
  readonly label?: string | null;
  readonly hidden?: boolean;
  readonly baseBranch?: string;
  readonly repoId?: string;
  readonly expectedAggregateRevision?: number;
}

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

export interface WorktreeLifecycleWrite {
  readonly expectedLifecycleRevision: number;
  readonly archivedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly cancelSetup?: boolean;
}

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
      firstMessage: Prisma.DbNull,
      lifecycleRevision: { increment: 1 },
      revision: { increment: 1 },
    },
  });
  return updated.count === 1;
}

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

export type WorktreeTransitionData = Pick<
  Prisma.CloudWorktreeUpdateManyMutationInput,
  (typeof WORKTREE_TRANSITION_COLUMNS)[number]
>;

function assertTransitionData(data: WorktreeTransitionData): void {
  for (const key of Object.keys(data)) {
    if (!WORKTREE_TRANSITION_COLUMNS.some((column) => column === key)) {
      throw new Error(
        `A worktree state transition cannot write ${key}; use its guarded primitive.`,
      );
    }
  }
}

const JOB_STATES: readonly CloudWorktreeState[] = ['CREATING', 'ARCHIVING'];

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

export async function establishWorktreeJobLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  input: {
    readonly from: readonly CloudWorktreeState[];
    readonly to: CloudWorktreeState;
    readonly now: Date;
    readonly ttlMs: number;
    readonly data?: WorktreeTransitionData;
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

const WORKTREE_CHECKOUT_COLUMNS = [
  'checkoutState',
  'checkoutErrorCode',
  'checkoutErrorMessage',
  'headSha',
  'branchName',
  'upstreamRef',
] as const;

export type WorktreeCheckoutData = Pick<
  Prisma.CloudWorktreeRepositoryUpdateManyMutationInput,
  (typeof WORKTREE_CHECKOUT_COLUMNS)[number]
>;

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

export function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('A worktree job lease needs a positive TTL.');
  }
}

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

function archiveSettled(progress: CloudWorktreeArchiveProgressV1): boolean {
  return (
    progress.pendingIntent === undefined &&
    Object.keys(progress.operationIds ?? {}).length === 0 &&
    progress.safety === undefined
  );
}

const CANCELLABLE_ARCHIVE_STEPS: readonly CloudWorktreeArchiveStep[] = [
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
];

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

function validRecoveryProgress(
  progress: CloudWorktreeRecoveryProgressV1,
): CloudWorktreeRecoveryProgressV1 {
  const parsed = parseCloudWorktreeRecoveryProgress(toInputJson(progress));
  if (parsed === null) {
    throw new Error('Cloud worktree recovery progress is invalid.');
  }
  return parsed;
}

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

const RECOVERABLE_STATES: readonly CloudWorktreeState[] = ['READY', 'ARCHIVED'];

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

export interface WorktreeObservedCheckout {
  readonly worktreeRepositoryId: number;
  readonly headSha: string;
  readonly branchName: string | null;
  readonly upstreamRef: string | null;
}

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

export type WorktreeRecoveryStartRefusal =
  | 'not-found'
  | 'archived'
  | 'stale-revision'
  | 'in-progress'
  | 'not-needed'
  | 'not-recoverable'
  | 'busy'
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
      readonly busyUntil?: Date;
    };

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
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  if (claims === null) return refuse('busy');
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

export interface WorktreeRecoveryWriteChanges {
  readonly addClaims?: readonly string[];
  readonly settleClaims?: readonly string[];
  readonly retireSandboxIds?: readonly string[];
  readonly retireSessionIds?: readonly string[];
}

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

function restoreUnsettled(progress: CloudWorktreeRecoveryProgressV1): boolean {
  return (
    progress.pendingIntent?.kind === 'restore' ||
    Object.values(progress.restores ?? {}).some(
      (restore) =>
        restore.operationId !== undefined && restore.outcome === undefined,
    )
  );
}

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

export interface WorktreeRecoveryCutoverRepository {
  readonly worktreeRepositoryId: number;
  readonly coreRepoId: string;
  readonly headSha: string;
  readonly branchName: string | null;
  readonly upstreamRef: string | null;
}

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
  const holder = await tx.cloudWorktree.findUnique({
    where: { coreSandboxId: input.candidateSandboxId },
    select: { id: true },
  });
  if (holder !== null) return null;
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

export interface WorktreeExecutionClaimRequest {
  readonly userId: number;
  readonly worktreeId: number;
  readonly kind: WorktreeExecutionClaimKind;
  readonly sandboxId: string;
  readonly lifecycleRevision: number;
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
  | 'combining'
  | 'stale-lifecycle'
  | 'stale-sandbox'
  | 'claims-full'
  | 'claims-unreadable';

export type WorktreeExecutionClaimAdmission =
  | {
      readonly kind: 'admitted';
      readonly claim: StoredWorktreeExecutionClaim;
    }
  | {
      readonly kind: 'replayed';
      readonly claim: StoredWorktreeExecutionClaim;
    }
  | {
      readonly kind: 'refused';
      readonly reason: WorktreeExecutionClaimRefusal;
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

export async function admitWorktreeExecutionClaim(
  request: WorktreeExecutionClaimRequest,
): Promise<WorktreeExecutionClaimAdmission> {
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

export type WorktreeGitSessionRefusal =
  | 'not-found'
  | 'stale-guard'
  | 'no-sandbox'
  | 'not-startable'
  | 'account-unavailable';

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
      readonly token: string;
      readonly key: string;
      readonly replayed: boolean;
      readonly sandboxId: string;
      readonly facts: WorktreeGitSessionStartFacts;
    }
  | { readonly kind: 'refused'; readonly reason: WorktreeGitSessionRefusal };

export type WorktreeGitSessionPublication =
  | { readonly kind: 'published' }
  | { readonly kind: 'superseded'; readonly sessionId: string }
  | { readonly kind: 'lost' };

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
