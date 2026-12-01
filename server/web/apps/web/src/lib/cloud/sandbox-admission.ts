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

/**
 * One account-wide budget of fresh sandboxes covers Cowork project mints and
 * worktree mints alike (REG-3022). Every admission takes this advisory lock
 * first, then the project lock, then the worktree lock.
 */
async function lockAccountAdmission(
  tx: Prisma.TransactionClient,
  accountId: number,
): Promise<void> {
  const lockKey = `cloud-sandbox-admission:${accountId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

const worktreeMintRowsSchema = z.array(z.object({ mintedAt: z.date() }));

/**
 * The account's held mints inside the window, oldest first, at most `limit`:
 * every Cowork project's `sandboxMintedAt`, every worktree's current
 * `sandboxMintedAt` and every prior revision in its `sandboxMintHistory`,
 * scoped through the project's account. `exclude` drops only the caller's
 * own already-counted current claim (so a retry is not refused by itself);
 * a worktree's prior revisions are never excluded.
 */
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
    // `id` breaks ties a shared millisecond would leave to the planner.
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

/** Seconds until the oldest held mint leaves the window. */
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

/** Serialize account admission, count durable in-flight claims (Cowork and
 * worktree mints alike), then claim the workspace in one short transaction.
 * Provider calls happen after it commits.
 */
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

/** Only call after proving this attempt never created a sandbox. Its admission
 * timestamp and token must retire together so a crash cannot lose absence proof.
 */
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

/**
 * The worktree twin of `claimWorkspaceSandboxAdmission`, under the same
 * account lock and budget. Only a candidate claims: a live worktree in a
 * live project of this account, CREATING or READY, with no current sandbox
 * and no fresh claim. A worktree that still has its old sandbox (a recovery
 * that has not allocated a new revision) is no candidate and keeps its mint.
 * Its own current claim is excluded from the count; its prior revisions are
 * not. The claim names the sandbox revision it was admitted for, so a later
 * attempt replays exactly the deterministic name this claim may have created
 * (and a rebuild never mistakes it for its own). Provider calls happen after
 * this commits.
 */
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
    // Only picks the project lock; the worktree lock re-checks the parent.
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

/**
 * Only call after proving this attempt never created a sandbox. Clears the
 * admission stamp only for the exact matching candidate claim (no sandbox
 * recorded, same stamp, token still held), then retires the exact token. A
 * worktree's recorded sandbox or prior-revision history is never erased.
 */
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

/**
 * The recovery twin of `claimWorktreeSandboxAdmission` (REG-3022 C3), under
 * the same account lock and budget, for the recovery job holding `guard`
 * (re-checked under the worktree lock): one mint for the candidate revision
 * the recovery allocated (`guard.sandboxRevision`). The worktree still holds
 * its original sandbox, whose mint keeps counting: the current admission
 * stamp moves into `sandboxMintHistory` (inside the window, or while it is
 * still unsettled) instead of being overwritten, so no earlier mint is ever
 * erased. Nothing is claimed twice for one revision: a claim already pending
 * for it is answered as `replay`. Provider calls happen after this commits.
 */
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
    // The original sandbox's mint (or a retired candidate's) keeps counting.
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

/**
 * Only call for a freshly claimed recovery candidate proven never created.
 * The row still names its original sandbox: match the recovery guard and
 * candidate revision instead of requiring an empty current sandbox. Release
 * the exact candidate's stamp and token together; a takeover, recorded
 * candidate or different admission keeps both. Earlier mints stay in history.
 * A replay may already have dispatched and must never use this release.
 */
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
