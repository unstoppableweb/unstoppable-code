import { MAX_SHARED_CONTAINER_RETAINED_REVISIONS } from '@canopy/protocol/shared-containers';
import { Prisma } from '../../../generated/client';

export type ArtifactReferenceTransaction = Prisma.TransactionClient;
type ArtifactDeletionClient = Pick<
  Prisma.TransactionClient,
  'sharedContainerObjectDeletion'
>;

/**
 * Sole application-level marking primitive. CAN-2547 overlay pruning must keep
 * this ordering: reachability check -> base SHA advance -> overlay recalculation
 * -> Git-backed content removal -> markObjectsForDeletion. A failed
 * reachability check aborts before this function is called.
 */
export async function markObjectsForDeletion(
  tx: ArtifactDeletionClient,
  objectKeys: readonly string[],
  reason:
    | 'STAGED_ARTIFACT_REMOVED'
    | 'RETIRED_REVISION'
    | 'CONTAINER_DELETED'
    | 'OVERLAY_PRUNE',
): Promise<void> {
  if (objectKeys.length === 0) return;
  // Supply both timestamps from the same clock. PostgreSQL CURRENT_TIMESTAMP is
  // pinned to transaction start while Prisma supplies createdAt from Node; a
  // mixture of those clocks can violate the 24-hour eligibility CHECK inside
  // a long-running interactive transaction. Re-marking intentionally restarts
  // the full grace window: it represents a new deletion decision, and deleting
  // earlier based on a stale mark would violate that decision's recovery time.
  const createdAt = new Date();
  const eligibleAfter = new Date(createdAt.getTime() + 24 * 60 * 60 * 1_000);
  const keys = [...new Set(objectKeys)];
  await tx.sharedContainerObjectDeletion.updateMany({
    where: { objectKey: { in: keys }, status: { not: 'LEASED' } },
    data: {
      reason,
      status: 'PENDING',
      attempts: 0,
      transientAttempts: 0,
      firstTransientFailureAt: null,
      createdAt,
      eligibleAfter,
      lockedUntil: null,
      lastError: null,
    },
  });
  await tx.sharedContainerObjectDeletion.createMany({
    data: keys.map((objectKey) => ({
      objectKey,
      reason,
      createdAt,
      eligibleAfter,
    })),
    skipDuplicates: true,
  });
}

/**
 * Remove tombstones for keys a new live revision wants to reuse. Keys with a
 * live lease are reported separately so commit promotes a fresh destination
 * instead of racing an in-flight delete.
 */
export async function rescueObjectKeys(
  tx: ArtifactReferenceTransaction,
  objectKeys: readonly string[],
): Promise<{ reusable: Set<string>; leased: Set<string> }> {
  if (objectKeys.length === 0) {
    return { reusable: new Set(), leased: new Set() };
  }
  const rows = await tx.$queryRaw<
    Array<{ objectKey: string; leased: boolean }>
  >(
    Prisma.sql`
    WITH matching AS (
      SELECT object_key, status
      FROM shared_container_object_deletions
      WHERE object_key = ANY(${objectKeys}::text[])
      FOR UPDATE
    ), deleted AS (
      DELETE FROM shared_container_object_deletions AS deletion
      USING matching
      WHERE deletion.object_key = matching.object_key
        AND matching.status <> 'LEASED'::"SharedContainerObjectDeletionStatus"
      RETURNING deletion.object_key
    )
    SELECT matching.object_key AS "objectKey",
           matching.status = 'LEASED'::"SharedContainerObjectDeletionStatus" AS leased
    FROM matching
  `,
  );
  const leased = new Set(
    rows.filter((row) => row.leased).map((row) => row.objectKey),
  );
  return {
    // A live key normally has no tombstone at all; it is reusable unless the
    // deleted tombstone reported an in-flight lease.
    reusable: new Set(objectKeys.filter((objectKey) => !leased.has(objectKey))),
    leased,
  };
}

/**
 * Keep destination keys out of GC while storage promotion is in flight. A key
 * that has entered LEASED is never reclaimed; the caller must stop rather than
 * race an external delete that PostgreSQL cannot cancel.
 */
export async function reserveObjectKeysForPublication(
  tx: ArtifactReferenceTransaction,
  objectKeys: readonly string[],
): Promise<{ leased: Set<string> }> {
  if (objectKeys.length === 0) return { leased: new Set() };
  const keys = [...new Set(objectKeys)];
  const createdAt = new Date();
  const eligibleAfter = new Date(createdAt.getTime() + 24 * 60 * 60 * 1_000);
  await tx.sharedContainerObjectDeletion.updateMany({
    where: { objectKey: { in: keys }, status: { not: 'LEASED' } },
    data: {
      reason: 'RETIRED_REVISION',
      status: 'PENDING',
      attempts: 0,
      transientAttempts: 0,
      firstTransientFailureAt: null,
      createdAt,
      eligibleAfter,
      lockedUntil: null,
      lastError: null,
    },
  });
  await tx.sharedContainerObjectDeletion.createMany({
    data: keys.map((objectKey) => ({
      objectKey,
      reason: 'RETIRED_REVISION' as const,
      createdAt,
      eligibleAfter,
    })),
    skipDuplicates: true,
  });
  const leasedRows = await tx.sharedContainerObjectDeletion.findMany({
    where: { objectKey: { in: keys }, status: 'LEASED' },
    select: { objectKey: true },
  });
  return { leased: new Set(leasedRows.map((row) => row.objectKey)) };
}

export async function retireRevisions(
  tx: ArtifactReferenceTransaction,
  containerId: number,
  retain = MAX_SHARED_CONTAINER_RETAINED_REVISIONS,
  protectedRevisionIds: readonly number[] = [],
): Promise<number> {
  const liveCount = await tx.sharedContainerRevision.count({
    where: { containerId, retirement: null },
  });
  const overflowCount = Math.max(0, liveCount - retain);
  if (overflowCount === 0) return 0;
  const overflow = await tx.sharedContainerRevision.findMany({
    where: {
      containerId,
      retirement: null,
      ...(protectedRevisionIds.length > 0
        ? { id: { notIn: [...new Set(protectedRevisionIds)] } }
        : {}),
    },
    orderBy: { revision: 'asc' },
    take: overflowCount,
    select: { id: true },
  });
  if (overflow.length === 0) return 0;
  const revisionIds = overflow.map(({ id }) => id);
  await tx.sharedContainerRevisionRetirement.createMany({
    data: revisionIds.map((revisionId) => ({
      revisionId,
      reason: 'RETENTION_LIMIT' as const,
    })),
    skipDuplicates: true,
  });
  await tx.sharedContainerRevisionPackageLink.deleteMany({
    where: { revisionId: { in: revisionIds } },
  });
  // The artifact BEFORE DELETE trigger is the one enqueue point, including
  // retirements and container cascades.
  await tx.sharedContainerArtifact.deleteMany({
    where: { revisionId: { in: revisionIds } },
  });
  return revisionIds.length;
}
