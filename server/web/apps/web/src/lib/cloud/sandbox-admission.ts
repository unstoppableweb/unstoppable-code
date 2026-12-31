import { z } from 'zod';
import type { Prisma } from '../../../generated/client';
import {
  createCloudProvisioningClaim,
  readSandboxClaimRevision,
} from './cloud-provisioning-claim';
import {
  completeCloudProvisioningLocked,
  lockCloudWorkspace,
} from './cloud-lifecycle-service';
import {
  parseCloudWorktreeRecoveryProgress,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  holdsWorktreeJobGuardLocked,
  lockCloudWorktree,
} from './cloud-worktree-store';
import { prisma } from '@/lib/prisma';

async function lockAccountAdmission(
  tx: Prisma.TransactionClient,
  accountId: number,
): Promise<void> {
  const lockKey = `cloud-sandbox-admission:${accountId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

const worktreeMintRowsSchema = z.array(z.object({ mintedAt: z.date() }));

export async function countHeldSandboxMints(
  tx: Prisma.TransactionClient,
  accountId: number,
  claimedAt: Date,
  windowMs: number,
  limit: number,
  exclude: { readonly workspaceId?: number; readonly worktreeId?: number },
): Promise<readonly { mintedAt: Date }[]> {
  const windowStart = new Date(claimedAt.getTime() - windowMs);
  const workspaces = await tx.cloudWorkspace.findMany({
    where: {
      accountId,
      ...(exclude.workspaceId === undefined
        ? {}
        : { id: { not: exclude.workspaceId } }),
      sandboxMintedAt: { gte: windowStart },
    },
    select: { id: true, sandboxMintedAt: true },
    orderBy: [{ sandboxMintedAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });
  const excludedWorktreeId = exclude.worktreeId ?? null;
  const worktrees = worktreeMintRowsSchema.parse(
    await tx.$queryRaw`
      SELECT mints.minted_at AS "mintedAt" FROM (
        SELECT wt.sandbox_minted_at AS minted_at
          FROM cloud_worktrees wt
          JOIN cloud_workspaces ws ON ws.id = wt.cloud_workspace_id
         WHERE ws.account_id = ${accountId}
           AND wt.sandbox_minted_at >= ${windowStart}
           AND wt.id IS DISTINCT FROM ${excludedWorktreeId}::int
        UNION ALL
        SELECT history.minted_at
          FROM cloud_worktrees wt
          JOIN cloud_workspaces ws ON ws.id = wt.cloud_workspace_id
          CROSS JOIN LATERAL unnest(wt.sandbox_mint_history) AS history(minted_at)
         WHERE ws.account_id = ${accountId}
           AND history.minted_at >= ${windowStart}
      ) AS mints
      ORDER BY mints.minted_at ASC
      LIMIT ${limit}`,
  );
  return [
    ...workspaces.flatMap((row) =>
      row.sandboxMintedAt === null ? [] : [{ mintedAt: row.sandboxMintedAt }],
    ),
    ...worktrees,
  ]
    .sort((left, right) => left.mintedAt.getTime() - right.mintedAt.getTime())
    .slice(0, limit);
}

function retryAfterSecondsFor(
  held: readonly { mintedAt: Date }[],
  claimedAt: Date,
  windowMs: number,
): number {
  const oldest = held[0]?.mintedAt ?? claimedAt;
  return Math.max(
    1,
    Math.ceil((oldest.getTime() + windowMs - claimedAt.getTime()) / 1000),
  );
}

export async function claimWorkspaceSandboxAdmission(input: {
  accountId: number;
  workspaceId: number;
  claimedAt: Date;
  limit: number;
  windowMs: number;
  staleMs: number;
}): Promise<{
  claimed: boolean;
  retryAfterSeconds?: number;
  provisioningToken?: string;
}> {
  return prisma.$transaction(async (tx) => {
    await lockAccountAdmission(tx, input.accountId);
    await lockCloudWorkspace(tx, input.workspaceId);
    const held = await countHeldSandboxMints(
      tx,
      input.accountId,
      input.claimedAt,
      input.windowMs,
      input.limit,
      { workspaceId: input.workspaceId },
    );
    if (held.length >= input.limit) {
      return {
        claimed: false,
        retryAfterSeconds: retryAfterSecondsFor(
          held,
          input.claimedAt,
          input.windowMs,
        ),
      };
    }
    const provisioningToken = createCloudProvisioningClaim({ kind: 'sandbox' });
    const result = await tx.cloudWorkspace.updateMany({
      where: {
        id: input.workspaceId,
        accountId: input.accountId,
        coreSandboxId: null,
        archivedAt: null,
        purgedAt: null,
        OR: [
          { sandboxMintedAt: null },
          {
            sandboxMintedAt: {
              lt: new Date(input.claimedAt.getTime() - input.staleMs),
            },
          },
        ],
      },
      data: {
        sandboxMintedAt: input.claimedAt,
        coreProvisioningClaims: { push: provisioningToken },
      },
    });
    return {
      claimed: result.count === 1,
      ...(result.count === 1 ? { provisioningToken } : {}),
    };
  });
}

export async function releaseRejectedWorkspaceSandboxAdmission(input: {
  workspaceId: number;
  provisioningToken: string;
  claimedAt: Date;
}): Promise<void> {
  await prisma.$transaction(async (tx): Promise<void> => {
    await lockCloudWorkspace(tx, input.workspaceId);
    await tx.cloudWorkspace.updateMany({
      where: {
        id: input.workspaceId,
        coreSandboxId: null,
        sandboxMintedAt: input.claimedAt,
        coreProvisioningClaims: { has: input.provisioningToken },
      },
      data: { sandboxMintedAt: null },
    });
    await completeCloudProvisioningLocked(
      tx,
      input.workspaceId,
      input.provisioningToken,
    );
  });
}

export async function claimWorktreeSandboxAdmission(input: {
  accountId: number;
  worktreeId: number;
  claimedAt: Date;
  limit: number;
  windowMs: number;
  staleMs: number;
}): Promise<{
  claimed: boolean;
  retryAfterSeconds?: number;
  provisioningToken?: string;
}> {
  return prisma.$transaction(async (tx) => {
    await lockAccountAdmission(tx, input.accountId);
    const target = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      select: { cloudWorkspaceId: true },
    });
    if (target === null) return { claimed: false };
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, input.worktreeId, target.cloudWorkspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      select: {
        state: true,
        coreSandboxId: true,
        sandboxMintedAt: true,
        sandboxRevision: true,
        archivedAt: true,
        purgedAt: true,
        cloudWorkspace: {
          select: { accountId: true, archivedAt: true, purgedAt: true },
        },
      },
    });
    const staleBefore = input.claimedAt.getTime() - input.staleMs;
    if (
      row === null ||
      row.cloudWorkspace.accountId !== input.accountId ||
      row.cloudWorkspace.archivedAt !== null ||
      row.cloudWorkspace.purgedAt !== null ||
      row.archivedAt !== null ||
      row.purgedAt !== null ||
      (row.state !== 'CREATING' && row.state !== 'READY') ||
      row.coreSandboxId !== null ||
      (row.sandboxMintedAt !== null &&
        row.sandboxMintedAt.getTime() >= staleBefore)
    ) {
      return { claimed: false };
    }
    const held = await countHeldSandboxMints(
      tx,
      input.accountId,
      input.claimedAt,
      input.windowMs,
      input.limit,
      { worktreeId: input.worktreeId },
    );
    if (held.length >= input.limit) {
      return {
        claimed: false,
        retryAfterSeconds: retryAfterSecondsFor(
          held,
          input.claimedAt,
          input.windowMs,
        ),
      };
    }
    const provisioningToken = createCloudProvisioningClaim({
      kind: 'sandbox',
      revision: row.sandboxRevision,
    });
    const result = await tx.cloudWorktree.updateMany({
      where: {
        id: input.worktreeId,
        coreSandboxId: null,
        sandboxRevision: row.sandboxRevision,
        archivedAt: null,
        purgedAt: null,
        state: { in: ['CREATING', 'READY'] },
        OR: [
          { sandboxMintedAt: null },
          { sandboxMintedAt: { lt: new Date(staleBefore) } },
        ],
      },
      data: {
        sandboxMintedAt: input.claimedAt,
        coreProvisioningClaims: { push: provisioningToken },
      },
    });
    return {
      claimed: result.count === 1,
      ...(result.count === 1 ? { provisioningToken } : {}),
    };
  });
}

export async function releaseRejectedWorktreeSandboxAdmission(input: {
  worktreeId: number;
  provisioningToken: string;
  claimedAt: Date;
}): Promise<void> {
  await prisma.$transaction(async (tx): Promise<void> => {
    const target = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      select: { cloudWorkspaceId: true },
    });
    if (target === null) return;
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, input.worktreeId, target.cloudWorkspaceId);
    await tx.cloudWorktree.updateMany({
      where: {
        id: input.worktreeId,
        coreSandboxId: null,
        sandboxMintedAt: input.claimedAt,
        coreProvisioningClaims: { has: input.provisioningToken },
      },
      data: { sandboxMintedAt: null },
    });
    const row = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      select: { coreProvisioningClaims: true },
    });
    if (
      row === null ||
      !row.coreProvisioningClaims.includes(input.provisioningToken)
    ) {
      return;
    }
    await tx.cloudWorktree.updateMany({
      where: { id: input.worktreeId },
      data: {
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => claim !== input.provisioningToken,
        ),
      },
    });
  });
}

export async function claimWorktreeRecoveryAdmission(input: {
  accountId: number;
  guard: WorktreeJobGuard;
  claimedAt: Date;
  limit: number;
  windowMs: number;
}): Promise<
  | { readonly kind: 'claimed'; readonly provisioningToken: string }
  | { readonly kind: 'replay'; readonly provisioningToken: string }
  | { readonly kind: 'capacity'; readonly retryAfterSeconds: number }
  | { readonly kind: 'lost' }
> {
  const { guard } = input;
  return prisma.$transaction(async (tx) => {
    await lockAccountAdmission(tx, input.accountId);
    const target = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
      select: { cloudWorkspaceId: true },
    });
    if (target === null) return { kind: 'lost' as const };
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, guard.worktreeId, target.cloudWorkspaceId);
    if (!(await holdsWorktreeJobGuardLocked(tx, guard))) {
      return { kind: 'lost' as const };
    }
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
      select: {
        sandboxMintedAt: true,
        sandboxMintHistory: true,
        coreSandboxId: true,
        coreProvisioningClaims: true,
        recoveryProgress: true,
        archivedAt: true,
        cloudWorkspace: {
          select: { accountId: true, archivedAt: true, purgedAt: true },
        },
      },
    });
    const progress =
      row === null
        ? null
        : parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
    if (
      row === null ||
      progress === null ||
      progress.candidate.revision !== guard.sandboxRevision ||
      progress.candidate.sandboxId !== undefined ||
      row.archivedAt !== null ||
      row.cloudWorkspace.accountId !== input.accountId ||
      row.cloudWorkspace.archivedAt !== null ||
      row.cloudWorkspace.purgedAt !== null
    ) {
      return { kind: 'lost' as const };
    }
    const pending = row.coreProvisioningClaims.find(
      (token) => readSandboxClaimRevision(token) === guard.sandboxRevision,
    );
    if (pending !== undefined) {
      return { kind: 'replay' as const, provisioningToken: pending };
    }
    const held = await countHeldSandboxMints(
      tx,
      input.accountId,
      input.claimedAt,
      input.windowMs,
      input.limit,
      {},
    );
    if (held.length >= input.limit) {
      return {
        kind: 'capacity' as const,
        retryAfterSeconds: retryAfterSecondsFor(
          held,
          input.claimedAt,
          input.windowMs,
        ),
      };
    }
    const windowStart = input.claimedAt.getTime() - input.windowMs;
    const history = row.sandboxMintHistory.filter(
      (mintedAt) => mintedAt.getTime() >= windowStart,
    );
    const current = row.sandboxMintedAt;
    if (current !== null && current.getTime() >= windowStart) {
      history.push(current);
    }
    const provisioningToken = createCloudProvisioningClaim({
      kind: 'sandbox',
      revision: guard.sandboxRevision,
    });
    const updated = await tx.cloudWorktree.updateMany({
      where: {
        id: guard.worktreeId,
        jobLeaseToken: guard.leaseToken,
        sandboxRevision: guard.sandboxRevision,
        lifecycleRevision: guard.lifecycleRevision,
        coreSandboxId: guard.coreSandboxId,
        purgedAt: null,
      },
      data: {
        sandboxMintedAt: input.claimedAt,
        sandboxMintHistory: history,
        coreProvisioningClaims: [
          ...row.coreProvisioningClaims,
          provisioningToken,
        ],
      },
    });
    return updated.count === 1
      ? { kind: 'claimed' as const, provisioningToken }
      : { kind: 'lost' as const };
  });
}

export async function releaseRejectedWorktreeRecoveryAdmission(input: {
  guard: WorktreeJobGuard;
  provisioningToken: string;
  claimedAt: Date;
}): Promise<void> {
  const { guard } = input;
  if (
    readSandboxClaimRevision(input.provisioningToken) !== guard.sandboxRevision
  ) {
    return;
  }
  await prisma.$transaction(async (tx): Promise<void> => {
    const target = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
      select: { cloudWorkspaceId: true },
    });
    if (target === null) return;
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, guard.worktreeId, target.cloudWorkspaceId);
    if (!(await holdsWorktreeJobGuardLocked(tx, guard))) return;
    const row = await tx.cloudWorktree.findUnique({
      where: { id: guard.worktreeId },
      select: {
        recoveryProgress: true,
        coreProvisioningClaims: true,
        sandboxMintedAt: true,
      },
    });
    const progress =
      row === null
        ? null
        : parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
    if (
      row === null ||
      progress === null ||
      progress.candidate.revision !== guard.sandboxRevision ||
      progress.candidate.sandboxId !== undefined ||
      row.sandboxMintedAt?.getTime() !== input.claimedAt.getTime() ||
      !row.coreProvisioningClaims.includes(input.provisioningToken)
    ) {
      return;
    }
    await tx.cloudWorktree.updateMany({
      where: {
        id: guard.worktreeId,
        jobLeaseToken: guard.leaseToken,
        sandboxRevision: guard.sandboxRevision,
        lifecycleRevision: guard.lifecycleRevision,
        archiveAttempt: guard.attempt,
        coreSandboxId: guard.coreSandboxId,
        purgedAt: null,
        sandboxMintedAt: input.claimedAt,
        coreProvisioningClaims: { has: input.provisioningToken },
      },
      data: {
        sandboxMintedAt: null,
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => claim !== input.provisioningToken,
        ),
      },
    });
  });
}
