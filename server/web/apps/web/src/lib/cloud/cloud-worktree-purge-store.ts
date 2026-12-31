import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  parseCloudProvisioningClaim,
  readSandboxClaimRevision,
  readWorktreeGitSessionClaimKey,
} from './cloud-provisioning-claim';
import {
  parseCloudWorktreeArchiveProgress,
  parseCloudWorktreeRecoveryProgress,
  parseWorktreeExecutionClaims,
  recoverySourceReceipt,
  toStoredWorktreeExecutionClaims,
  type CloudWorktreeRecoveryProgressV1,
  type StoredWorktreeExecutionClaim,
} from './cloud-worktree-jobs';
import {
  parseCloudWorktreeCheckpointReceipt,
  worktreeSandboxName,
} from './cloud-worktree-spec';
import {
  assertTtl,
  claimsJson,
  lockCloudWorktree,
  pendingWorktreeSandboxClaims,
  readWorktreeWorkspaceId,
  withAdded,
} from './cloud-worktree-store';

export const WORKTREE_PURGE_QUIET_WINDOW_MS = 5 * 60_000;

export const CLOUD_TRASH_PURGE_LEASE_MS = 60_000;

export interface WorktreePurgeRepository {
  readonly id: number;
  readonly providerRepoId: string;
  readonly refSandboxIds: readonly string[];
  readonly checkpointRefCleanup: Prisma.JsonValue | null;
}

export interface WorktreePurgeInventory {
  readonly worktreeId: number;
  readonly externalId: string;
  readonly workspaceId: number;
  readonly lifecycleRevision: number;
  readonly purgedAt: Date;
  readonly corePurgedAt: Date | null;
  readonly coreContextAccountId: string;
  readonly ownerUserId: number;
  readonly sandboxIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly sandboxClaims: readonly {
    readonly token: string;
    readonly revision: number | null;
  }[];
  readonly sessionIntents: readonly {
    readonly token: string;
    readonly key: string;
  }[];
  readonly executionClaims: readonly StoredWorktreeExecutionClaim[] | null;
  readonly chatsPending: number;
  readonly unreadableProgress: boolean;
  readonly repositories: readonly WorktreePurgeRepository[];
}

function pendingPurgeClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): {
  readonly sandboxClaims: readonly {
    readonly token: string;
    readonly revision: number | null;
  }[];
  readonly sessionIntents: readonly {
    readonly token: string;
    readonly key: string;
  }[];
} {
  return {
    sandboxClaims: pendingWorktreeSandboxClaims(row).map((token) => ({
      token,
      revision: readSandboxClaimRevision(token),
    })),
    sessionIntents: row.coreProvisioningClaims.flatMap((token) => {
      const key = readWorktreeGitSessionClaimKey(token);
      return key === null ? [] : [{ token, key }];
    }),
  };
}

function hasPendingPurgeClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): boolean {
  const pending = pendingPurgeClaims(row);
  return pending.sandboxClaims.length > 0 || pending.sessionIntents.length > 0;
}

interface PurgeOwnedRow {
  readonly coreSandboxId: string | null;
  readonly retiredCoreSandboxIds: readonly string[];
  readonly gitCoreSessionId: string | null;
  readonly retiredCoreSessionIds: readonly string[];
  readonly recoveryProgress: Prisma.JsonValue | null;
  readonly archiveProgress: Prisma.JsonValue | null;
}

function purgeOwnedResources(row: PurgeOwnedRow): {
  readonly sandboxIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly recovery: CloudWorktreeRecoveryProgressV1 | null;
  readonly unreadableProgress: boolean;
} {
  const recovery =
    row.recoveryProgress === null
      ? null
      : parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  const archive =
    row.archiveProgress === null
      ? null
      : parseCloudWorktreeArchiveProgress(row.archiveProgress);
  return {
    sandboxIds: withAdded(
      [],
      [
        row.coreSandboxId,
        ...row.retiredCoreSandboxIds,
        recovery?.candidate.sandboxId,
      ],
    ),
    sessionIds: withAdded(
      [],
      [
        row.gitCoreSessionId,
        ...row.retiredCoreSessionIds,
        recovery?.candidate.maintenanceSessionId,
        archive?.gitSessionId,
      ],
    ),
    recovery,
    unreadableProgress:
      (row.recoveryProgress !== null && recovery === null) ||
      (row.archiveProgress !== null && archive === null),
  };
}

export async function readWorktreePurgeInventory(
  worktreeId: number,
): Promise<WorktreePurgeInventory | null> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return null;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      include: {
        cloudWorkspace: {
          select: {
            account: { select: { userId: true, coreContextAccountId: true } },
          },
        },
        repositories: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            externalId: true,
            lastCheckpointReceipt: true,
            checkpointRefCleanup: true,
            cloudWorkspaceRepository: { select: { providerRepoId: true } },
          },
        },
      },
    });
    if (row === null || row.purgedAt === null) return null;
    const owned = purgeOwnedResources(row);
    const chatsPending = await tx.cloudChat.count({
      where: {
        cloudWorktreeId: row.id,
        OR: [
          { corePurgedAt: null },
          { coreSessionHistory: { some: { corePurgedAt: null } } },
        ],
      },
    });
    const frozen = owned.recovery?.source;
    return {
      worktreeId: row.id,
      externalId: row.externalId,
      workspaceId: row.cloudWorkspaceId,
      lifecycleRevision: row.lifecycleRevision,
      purgedAt: row.purgedAt,
      corePurgedAt: row.corePurgedAt,
      coreContextAccountId: row.cloudWorkspace.account.coreContextAccountId,
      ownerUserId: row.cloudWorkspace.account.userId,
      sandboxIds: owned.sandboxIds,
      sessionIds: owned.sessionIds,
      ...pendingPurgeClaims(row),
      executionClaims: parseWorktreeExecutionClaims(row.executionClaims),
      chatsPending,
      unreadableProgress: owned.unreadableProgress,
      repositories: row.repositories.map((repository) => ({
        id: repository.id,
        providerRepoId: repository.cloudWorkspaceRepository.providerRepoId,
        refSandboxIds: withAdded(
          [],
          [
            parseCloudWorktreeCheckpointReceipt(
              repository.lastCheckpointReceipt,
            )?.sourceSandboxId,
            frozen === undefined
              ? undefined
              : recoverySourceReceipt(frozen, repository.externalId)
                  ?.sourceSandboxId,
            ...owned.sandboxIds,
          ],
        ),
        checkpointRefCleanup: repository.checkpointRefCleanup,
      })),
    };
  });
}

export interface WorktreePurgeResolution {
  readonly retireSandboxIds: readonly string[];
  readonly retireSessionIds: readonly string[];
  readonly settleClaims: readonly string[];
  readonly absentClaims: readonly string[];
}

export const PURGE_BARRIER_ABSENT_OUTCOME = 'absent-after-quiet-window';

export interface WorktreePurgeBarrierRecordV1 {
  readonly kind: 'sandbox' | 'session' | 'chat-session' | 'unreadable';
  readonly name: string | null;
  readonly outcome: typeof PURGE_BARRIER_ABSENT_OUTCOME;
  readonly settledAt: string;
}

const MAX_PURGE_BARRIER_RECORDS = 64;

function barrierRecord(
  token: string,
  worktreeExternalId: string,
  now: Date,
): WorktreePurgeBarrierRecordV1 {
  const claim = parseCloudProvisioningClaim(token);
  const common = {
    outcome: PURGE_BARRIER_ABSENT_OUTCOME,
    settledAt: now.toISOString(),
  } as const;
  if (claim?.kind === 'worktree-git-session') {
    return { kind: 'session', name: claim.key, ...common };
  }
  if (claim?.kind === 'sandbox' && claim.revision !== undefined) {
    return {
      kind: 'sandbox',
      name: worktreeSandboxName(worktreeExternalId, claim.revision),
      ...common,
    };
  }
  return { kind: 'unreadable', name: null, ...common };
}

function withPurgeBarrierRecords(
  progress: Prisma.JsonValue | null,
  records: readonly WorktreePurgeBarrierRecordV1[],
): Prisma.InputJsonObject {
  const object: Prisma.JsonObject =
    typeof progress === 'object' &&
    progress !== null &&
    !Array.isArray(progress)
      ? progress
      : {};
  const kept = object.purgeBarriers;
  const previous: Prisma.JsonArray = Array.isArray(kept) ? kept : [];
  const appended: (Prisma.InputJsonValue | null)[] = [
    ...previous,
    ...records.map((record): Prisma.InputJsonObject => ({
      kind: record.kind,
      name: record.name,
      outcome: record.outcome,
      settledAt: record.settledAt,
    })),
  ].slice(-MAX_PURGE_BARRIER_RECORDS);
  return { ...object, purgeBarriers: appended };
}

export async function recordWorktreePurgeResolution(
  worktreeId: number,
  resolution: WorktreePurgeResolution,
  judgement: { readonly fence: WorktreePurgeFence; readonly now: Date },
): Promise<{
  readonly recorded: boolean;
  readonly settledAbsent: readonly string[];
}> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return { recorded: false, settledAbsent: [] };
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
    });
    if (row === null || row.purgedAt === null || row.corePurgedAt !== null) {
      return { recorded: false, settledAbsent: [] };
    }
    const judged =
      row.corePurgeLeaseExpiresAt?.getTime() ===
        judgement.fence.lease.getTime() &&
      row.lifecycleRevision === judgement.fence.lifecycleRevision &&
      judgement.now.getTime() - row.purgedAt.getTime() >
        WORKTREE_PURGE_QUIET_WINDOW_MS;
    const settledAbsent = judged
      ? resolution.absentClaims.filter((token) =>
          row.coreProvisioningClaims.includes(token),
        )
      : [];
    const settled = new Set([...resolution.settleClaims, ...settledAbsent]);
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId, purgedAt: { not: null }, corePurgedAt: null },
      data: {
        retiredCoreSandboxIds: withAdded(
          row.retiredCoreSandboxIds,
          resolution.retireSandboxIds.filter((id) => id !== row.coreSandboxId),
        ),
        retiredCoreSessionIds: withAdded(
          row.retiredCoreSessionIds,
          resolution.retireSessionIds.filter(
            (id) => id !== row.gitCoreSessionId,
          ),
        ),
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => !settled.has(claim),
        ),
        ...(settledAbsent.length === 0
          ? {}
          : {
              provisioningProgress: withPurgeBarrierRecords(
                row.provisioningProgress,
                settledAbsent.map((token) =>
                  barrierRecord(token, row.externalId, judgement.now),
                ),
              ),
            }),
      },
    });
    const recorded = updated.count === 1;
    return { recorded, settledAbsent: recorded ? settledAbsent : [] };
  });
}

export async function settleAbsentWorktreeChatClaims(input: {
  readonly chatId: number;
  readonly tokens: readonly string[];
  readonly now: Date;
}): Promise<readonly string[]> {
  if (input.tokens.length === 0) return [];
  const target = await prisma.cloudChat.findUnique({
    where: { id: input.chatId },
    select: { workspaceId: true, cloudWorktreeId: true },
  });
  const worktreeId = target?.cloudWorktreeId ?? null;
  if (target === null || worktreeId === null) return [];
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, target.workspaceId);
    await lockCloudWorktree(tx, worktreeId, target.workspaceId);
    const chat = await tx.cloudChat.findUnique({
      where: { id: input.chatId },
      select: {
        id: true,
        workspaceId: true,
        cloudWorktreeId: true,
        purgedAt: true,
      },
    });
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: target.workspaceId },
      select: { coreProvisioningClaims: true },
    });
    const worktree = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { provisioningProgress: true },
    });
    if (
      chat === null ||
      workspace === null ||
      worktree === null ||
      chat.cloudWorktreeId !== worktreeId ||
      chat.purgedAt === null ||
      input.now.getTime() - chat.purgedAt.getTime() <=
        WORKTREE_PURGE_QUIET_WINDOW_MS
    ) {
      return [];
    }
    const settled = input.tokens.filter((token) => {
      const claim = parseCloudProvisioningClaim(token);
      return (
        workspace.coreProvisioningClaims.includes(token) &&
        claim?.kind === 'session' &&
        claim.chatId === chat.id
      );
    });
    if (settled.length === 0) return [];
    await tx.cloudWorkspace.update({
      where: { id: target.workspaceId },
      data: {
        coreProvisioningClaims: workspace.coreProvisioningClaims.filter(
          (token) => !settled.includes(token),
        ),
      },
    });
    await tx.cloudWorktree.update({
      where: { id: worktreeId },
      data: {
        provisioningProgress: withPurgeBarrierRecords(
          worktree.provisioningProgress,
          settled.map((token): WorktreePurgeBarrierRecordV1 => ({
            kind: 'chat-session',
            name: readSessionClaimKey(token),
            outcome: PURGE_BARRIER_ABSENT_OUTCOME,
            settledAt: input.now.toISOString(),
          })),
        ),
      },
    });
    return settled;
  });
}

function readSessionClaimKey(token: string): string | null {
  const claim = parseCloudProvisioningClaim(token);
  return claim?.kind === 'session' ? claim.key : null;
}

export async function reapPurgedWorktreeExecutionClaims(
  worktreeId: number,
  input: { readonly now: Date; readonly ttlMs: number },
): Promise<{ readonly remaining: number } | null> {
  assertTtl(input.ttlMs);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { purgedAt: true, executionClaims: true },
    });
    if (row === null || row.purgedAt === null) return null;
    const claims = parseWorktreeExecutionClaims(row.executionClaims);
    if (claims === null) return null;
    const cutoff = input.now.getTime() - input.ttlMs;
    const kept = claims.filter(
      (claim) => Date.parse(claim.admittedAt) > cutoff,
    );
    if (kept.length !== claims.length) {
      await tx.cloudWorktree.updateMany({
        where: { id: worktreeId, purgedAt: { not: null } },
        data: {
          executionClaims: claimsJson(toStoredWorktreeExecutionClaims(kept)),
        },
      });
    }
    return { remaining: kept.length };
  });
}

export interface WorktreePurgeFence {
  readonly worktreeId: number;
  readonly lease: Date;
  readonly lifecycleRevision: number;
}

export interface WorktreePurgePassRecord {
  readonly completed?: {
    readonly sandboxIds: readonly string[];
    readonly sessionIds: readonly string[];
  };
  readonly coreDeleteRequestedAt?: Date;
  readonly refJournals?: ReadonlyMap<number, Prisma.InputJsonObject>;
  readonly nextAttemptAt: Date | null;
  readonly release: boolean;
  readonly renewLeaseUntil?: Date;
}

function completionHolds(
  row: PurgeOwnedRow & {
    readonly coreProvisioningClaims: readonly string[];
    readonly executionClaims: Prisma.JsonValue | null;
  },
  completed: NonNullable<WorktreePurgePassRecord['completed']>,
): boolean {
  const owned = purgeOwnedResources(row);
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  return (
    !owned.unreadableProgress &&
    !hasPendingPurgeClaims(row) &&
    claims !== null &&
    claims.length === 0 &&
    owned.sandboxIds.every((id) => completed.sandboxIds.includes(id)) &&
    owned.sessionIds.every((id) => completed.sessionIds.includes(id))
  );
}

function leaseWrite(record: WorktreePurgePassRecord): {
  readonly corePurgeLeaseExpiresAt?: Date | null;
} {
  if (record.release) return { corePurgeLeaseExpiresAt: null };
  return record.renewLeaseUntil === undefined
    ? {}
    : { corePurgeLeaseExpiresAt: record.renewLeaseUntil };
}

export async function recordWorktreePurgePass(
  fence: WorktreePurgeFence,
  record: WorktreePurgePassRecord,
  now: Date,
): Promise<{
  readonly recorded: boolean;
  readonly purged: boolean;
  readonly lease: Date | null;
}> {
  const lost = { recorded: false, purged: false, lease: null } as const;
  const workspaceId = await readWorktreeWorkspaceId(fence.worktreeId);
  if (workspaceId === null) return lost;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, fence.worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: fence.worktreeId },
    });
    if (
      row === null ||
      row.purgedAt === null ||
      row.lifecycleRevision !== fence.lifecycleRevision ||
      row.corePurgeLeaseExpiresAt?.getTime() !== fence.lease.getTime()
    ) {
      return lost;
    }
    const purged =
      record.completed !== undefined &&
      row.corePurgedAt === null &&
      completionHolds(row, record.completed);
    for (const [repositoryId, journal] of record.refJournals ?? []) {
      await tx.cloudWorktreeRepository.updateMany({
        where: { id: repositoryId, cloudWorktreeId: fence.worktreeId },
        data: { checkpointRefCleanup: journal },
      });
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: {
        id: fence.worktreeId,
        purgedAt: { not: null },
        lifecycleRevision: fence.lifecycleRevision,
        corePurgeLeaseExpiresAt: fence.lease,
      },
      data: {
        ...(purged ? { corePurgedAt: now } : {}),
        ...(record.coreDeleteRequestedAt !== undefined &&
        row.coreDeleteRequestedAt === null
          ? { coreDeleteRequestedAt: record.coreDeleteRequestedAt }
          : {}),
        corePurgeNextAttemptAt:
          record.completed !== undefined && !purged && row.corePurgedAt === null
            ? null
            : record.nextAttemptAt,
        ...leaseWrite(record),
      },
    });
    if (updated.count !== 1) return lost;
    return {
      recorded: true,
      purged,
      lease: record.release ? null : (record.renewLeaseUntil ?? fence.lease),
    };
  });
}

export async function recordLateWorktreeResourceForPurge(
  worktreeId: number,
  resource: { readonly sandboxId: string } | { readonly sessionId: string },
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return false;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
    });
    if (row === null) return false;
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        ...('sandboxId' in resource
          ? {
              retiredCoreSandboxIds: withAdded(row.retiredCoreSandboxIds, [
                resource.sandboxId,
              ]),
            }
          : {
              retiredCoreSessionIds: withAdded(row.retiredCoreSessionIds, [
                resource.sessionId,
              ]),
            }),
        ...(row.corePurgedAt === null
          ? {}
          : {
              corePurgedAt: null,
              corePurgeNextAttemptAt: null,
              corePurgeLeaseExpiresAt: null,
            }),
      },
    });
    return updated.count === 1;
  });
}
