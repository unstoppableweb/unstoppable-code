import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  memoryRetentionCutoff,
  memoryRetentionFloor,
} from './retention-policy';
import { tombstoneMemoryScopes } from './purge-store';
import { lockMemoryScopeById, type LockedMemoryScope } from './scope-store';
import { pruneMemoryUsageCounters } from './usage-store';

/*
 * The retention sweep (CAN-5183, contract section 14.2), one scope per
 * transaction under its lock. With F the oldest revision kept and C the
 * cutoff 180 days back:
 *
 * - revisions below F go;
 * - document versions removed at or before F go (no kept revision shows them);
 * - a note closed by a revision goes once that revision goes;
 * - a note closed without one (tombstoned, superseded, withheld) goes once it
 *   closed before C, since no revision lists it;
 * - feed entries go with their record, and any entry older than C goes;
 *   `feedPrunedThroughSeq` rises to the highest sequence removed, so a
 *   lagging cursor before it takes a snapshot;
 * - usage counters go once their document or note is no longer current or
 *   pending;
 * - a project scope whose project row is gone is stamped orphaned, and goes
 *   180 days after the stamp.
 *
 * The memory worker runs it daily (PR 5 or PR 8); this module only applies it.
 */

const RETENTION_TRANSACTION = { maxWait: 10_000, timeout: 120_000 } as const;

export interface MemoryRetentionResult {
  readonly revisions: number;
  readonly documentVersions: number;
  readonly notes: number;
  readonly changes: number;
  readonly usageCounters: number;
  readonly scopePurged: boolean;
}

const NOTHING_SWEPT: MemoryRetentionResult = {
  revisions: 0,
  documentVersions: 0,
  notes: 0,
  changes: 0,
  usageCounters: 0,
  scopePurged: false,
};

/** Stamps or clears an orphaned project scope; true once it is purged. */
async function sweepOrphan(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  now: Date,
  cutoff: Date,
): Promise<boolean> {
  if (scope.kind !== 'PROJECT') return false;
  const row = await tx.memoryScope.findUnique({
    where: { id: scope.id },
    select: { trackedWorkspaceId: true, orphanedAt: true },
  });
  if (row === null) return false;
  if (row.trackedWorkspaceId !== null) {
    if (row.orphanedAt !== null) {
      await tx.memoryScope.update({
        where: { id: scope.id },
        data: { orphanedAt: null },
      });
    }
    return false;
  }
  if (row.orphanedAt === null) {
    await tx.memoryScope.update({
      where: { id: scope.id },
      data: { orphanedAt: now },
    });
    return false;
  }
  if (row.orphanedAt.getTime() >= cutoff.getTime()) return false;
  await tombstoneMemoryScopes(tx, scope.userId, [scope.externalId], now);
  await tx.memoryScope.delete({ where: { id: scope.id } });
  return true;
}

async function sweepLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  now: Date,
): Promise<MemoryRetentionResult> {
  const cutoff = memoryRetentionCutoff(now);
  if (await sweepOrphan(tx, scope, now, cutoff)) {
    return { ...NOTHING_SWEPT, scopePurged: true };
  }
  const memoryScopeId = scope.id;
  const oldestRecent = await tx.memoryRevision.findFirst({
    where: { memoryScopeId, committedAt: { gte: cutoff } },
    orderBy: { revision: 'asc' },
    select: { revision: true },
  });
  const floor = memoryRetentionFloor({
    currentRevision: scope.revision,
    oldestRecentRevision: oldestRecent?.revision ?? null,
  });
  const closedNotes: Prisma.MemoryNoteWhereInput = {
    OR: [
      { consumedInRevision: { lt: floor } },
      {
        consumedInRevision: null,
        state: { not: 'PENDING' },
        closedAt: { lt: cutoff },
      },
    ],
  };
  const notes = { memoryScopeId, ...closedNotes };
  const revisions = { memoryScopeId, revision: { lt: floor } };
  const versions = { memoryScopeId, revisionRemoved: { lte: floor } };
  const changes: Prisma.MemoryChangeWhereInput = {
    memoryScopeId,
    OR: [
      { createdAt: { lt: cutoff } },
      { memoryNote: { is: closedNotes } },
      { memoryRevision: { is: { revision: { lt: floor } } } },
    ],
  };
  const removedChanges = await tx.memoryChange.aggregate({
    where: changes,
    _count: { _all: true },
    _max: { seq: true },
  });
  const noteBytes = await tx.memoryNote.aggregate({
    where: notes,
    _sum: { bodyBytes: true },
  });
  const versionBytes = await tx.memoryDocumentVersion.aggregate({
    where: versions,
    _sum: { contentBytes: true },
  });
  await tx.memoryChange.deleteMany({
    where: { memoryScopeId, createdAt: { lt: cutoff } },
  });
  const deletedNotes = await tx.memoryNote.deleteMany({ where: notes });
  const deletedRevisions = await tx.memoryRevision.deleteMany({
    where: revisions,
  });
  const deletedVersions = await tx.memoryDocumentVersion.deleteMany({
    where: versions,
  });
  const usageCounters = await pruneMemoryUsageCounters(tx, memoryScopeId);
  const prunedThrough = removedChanges._max.seq;
  await tx.memoryScope.update({
    where: { id: memoryScopeId },
    data: {
      storedBytes: {
        decrement:
          (noteBytes._sum.bodyBytes ?? 0) +
          (versionBytes._sum.contentBytes ?? 0),
      },
      ...(prunedThrough !== null && prunedThrough > scope.feedPrunedThroughSeq
        ? { feedPrunedThroughSeq: prunedThrough }
        : {}),
    },
  });
  return {
    revisions: deletedRevisions.count,
    documentVersions: deletedVersions.count,
    notes: deletedNotes.count,
    changes: removedChanges._count._all,
    usageCounters,
    scopePurged: false,
  };
}

/** Applies retention to one scope; null when the scope no longer exists. */
export async function sweepMemoryScopeRetention(input: {
  readonly scopeRowId: number;
  readonly now?: Date;
}): Promise<MemoryRetentionResult | null> {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const scope = await lockMemoryScopeById(tx, input.scopeRowId);
    return scope === null ? null : sweepLocked(tx, scope, now);
  }, RETENTION_TRANSACTION);
}

/** Scope row IDs after `afterId`, in order, for a sweep to page through. */
export async function listMemoryScopesForRetention(input: {
  readonly afterId: number;
  readonly limit: number;
}): Promise<number[]> {
  const rows = await prisma.memoryScope.findMany({
    where: { id: { gt: input.afterId } },
    orderBy: { id: 'asc' },
    take: input.limit,
    select: { id: true },
  });
  return rows.map((row) => row.id);
}
